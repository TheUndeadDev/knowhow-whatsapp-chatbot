import { getBooking, type BookingItemInput } from './booking';
import { getWorkshops } from './catalogue';
import { checkAvailability } from './availability';

type Item = { workshopId: number; workshopName: string; participants: number; unitPricePaise: number; subtotalPaise: number };
type Details = { bookingDate: string; startTime: string; endTime: string; totalParticipants: number; totalAmountPaise: number; notes: string | null; items: Item[] };
type Row = { id: string; booking_id: string; customer_id: string; conversation_id: string; confirmation_code: string; action_type: 'modify' | 'cancel'; expected_revision: number; proposed_details_json: string | null; status: string; expires_at: string; booking_reference: string };
export type ReservationChangeInput = { customerId: string; conversationId: string; bookingReference: string } & ({ actionType: 'cancel' } | { actionType: 'modify'; bookingDate: string; startTime: string; items: BookingItemInput[]; notes?: string });
const fail = (error: string, message: string) => ({ success: false as const, error, message });
const select = `SELECT i.*, b.booking_reference FROM reservation_change_intents i JOIN bookings b ON b.id=i.booking_id`;
function format(row: Row) {
    return { id: row.id, bookingReference: row.booking_reference, confirmationCode: row.confirmation_code, actionType: row.action_type, expectedRevision: row.expected_revision, status: row.status === 'pending' && Date.parse(row.expires_at) <= Date.now() ? 'expired' : row.status, expiresAt: row.expires_at, proposedDetails: row.proposed_details_json ? JSON.parse(row.proposed_details_json) as Details : null };
}
async function find(db: D1Database, customerId: string, conversationId: string, code: string) {
    return db.prepare(`${select} WHERE i.customer_id=? AND i.conversation_id=? AND i.confirmation_code=?`).bind(customerId, conversationId, code.trim().toUpperCase()).first<Row>();
}
export async function getReservationChange(db: D1Database, customerId: string, conversationId: string, code: string) {
    const row = await find(db, customerId, conversationId, code);
    return row ? { success: true as const, proposal: format(row) } : fail('CHANGE_NOT_FOUND', 'Change proposal not found.');
}
export async function getActiveReservationChange(db: D1Database, customerId: string, conversationId: string, bookingReference?: string) {
    const rows = await db.prepare(`${select} WHERE i.customer_id=? AND i.conversation_id=? AND i.status='pending' AND datetime(i.expires_at)>CURRENT_TIMESTAMP AND b.revision=i.expected_revision AND b.status='pending_payment' AND datetime(b.expires_at)>CURRENT_TIMESTAMP AND (? IS NULL OR b.booking_reference=?) ORDER BY i.created_at DESC`).bind(customerId, conversationId, bookingReference ?? null, bookingReference ?? null).all<Row>();
    return { success: true as const, proposals: rows.results.map(format) };
}
export async function createReservationChange(db: D1Database, input: ReservationChangeInput) {
    if (!input.customerId || !input.conversationId || typeof input.bookingReference !== 'string' || !/^KH-[A-F0-9]{16}$/i.test(input.bookingReference.trim()) || !['modify','cancel'].includes(input.actionType)) return fail('INVALID_REQUEST','Invalid change request.');
    const original = await getBooking(db,input.customerId,input.bookingReference);
    if (!original.success) return original;
    const booking = original.booking;
    if (booking.status !== 'pending_payment' || !booking.expiresAt) return fail('RESERVATION_CHANGE_NOT_ALLOWED','Only active unpaid reservations can be changed.');
    const eligible = await db.prepare(`SELECT b.customer_notes FROM bookings b JOIN conversations c ON c.id=? WHERE b.id=? AND b.customer_id=? AND c.customer_id=b.customer_id AND c.status='active' AND b.revision=? AND b.status='pending_payment' AND datetime(b.expires_at)>CURRENT_TIMESTAMP AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.booking_id=b.id AND p.status IN ('pending','processing','paid','refunded'))`).bind(input.conversationId,booking.id,input.customerId,booking.revision).first<{customer_notes:string|null}>();
    if (!eligible) return fail('RESERVATION_CHANGE_NOT_ALLOWED','This reservation cannot be changed.');
    let details: Details | null = null;
    if (input.actionType === 'modify') {
        if (typeof input.bookingDate !== 'string' || typeof input.startTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.startTime) || !Array.isArray(input.items) || input.items.length < 1 || input.items.length > 50 || (input.notes !== undefined && (typeof input.notes !== 'string' || input.notes.length > 1000))) return fail('INVALID_REQUEST','Invalid modification details.');
        const counts = new Map<number,number>();
        for (const item of input.items) {
            if (!item || !Number.isSafeInteger(item.workshopId) || item.workshopId <= 0 || !Number.isSafeInteger(item.participants) || item.participants <= 0 || item.participants > 10000) return fail('INVALID_ITEM','Invalid workshop or participant count.');
            counts.set(item.workshopId,(counts.get(item.workshopId) ?? 0)+item.participants);
        }
        const catalogue = await getWorkshops(db);
        const items: Item[] = [];
        for (const [id,participants] of counts) {
            const w = catalogue.find(x=>x.id===id);
            if (!w) return fail('WORKSHOP_NOT_FOUND','A selected workshop is unavailable.');
            const subtotalPaise = w.pricePaise*participants;
            if (!Number.isSafeInteger(subtotalPaise) || subtotalPaise < 0) return fail('INVALID_PRICE','Invalid workshop price.');
            items.push({workshopId:id,workshopName:w.name,participants,unitPricePaise:w.pricePaise,subtotalPaise});
        }
        items.sort((a,b)=>a.workshopId-b.workshopId);
        const totalParticipants = items.reduce((s,x)=>s+x.participants,0);
        const totalAmountPaise = items.reduce((s,x)=>s+x.subtotalPaise,0);
        if (!Number.isSafeInteger(totalAmountPaise) || totalAmountPaise <= 0) return fail('INVALID_TOTAL','Invalid reservation total.');
        const availability = await checkAvailability(db,input.bookingDate,totalParticipants,{bookingId:booking.id,customerId:input.customerId});
        const slot = availability.success && Array.isArray(availability.slots) ? availability.slots.find(s=>s.startTime===input.startTime && s.available) : undefined;
        if (!slot) return fail('SLOT_UNAVAILABLE','The requested slot is unavailable.');
        details = {bookingDate:input.bookingDate,startTime:slot.startTime,endTime:slot.endTime,totalParticipants,totalAmountPaise,notes:input.notes ?? eligible.customer_notes,items};
    }
    const setting = await db.prepare(`SELECT value FROM studio_settings WHERE key='reservation_change_expiry_minutes'`).first<{value:string}>();
    const minutes = Number(setting?.value);
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440) return fail('INVALID_SETTINGS','Change settings are unavailable.');
    const deadline = Math.min(Date.parse(booking.expiresAt),Date.now()+minutes*60000,details ? Date.parse(`${details.bookingDate}T${details.startTime}:00+05:30`) : Infinity);
    // Do not shorten or extend the original reservation expiry during modification.
    if (details && Date.parse(booking.expiresAt)>Date.parse(`${details.bookingDate}T${details.startTime}:00+05:30`)) return fail('INVALID_SLOT','The requested slot begins before the existing hold expires.');
    if (!Number.isFinite(deadline) || deadline<=Date.now()) return fail('CHANGE_EXPIRED','The reservation has expired.');
    const id=crypto.randomUUID(), code=crypto.randomUUID().replace(/-/g,'').slice(0,12).toUpperCase();
    try {
        await db.batch([
            db.prepare(`UPDATE reservation_change_intents SET status=CASE WHEN datetime(expires_at)<=CURRENT_TIMESTAMP THEN 'expired' ELSE 'superseded' END, updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND customer_id=? AND status='pending'`).bind(booking.id,input.customerId),
            db.prepare(`INSERT INTO reservation_change_intents(id,booking_id,customer_id,conversation_id,confirmation_code,action_type,expected_revision,proposed_details_json,expires_at) VALUES(?,?,?,?,?,?,?,?,?)`).bind(id,booking.id,input.customerId,input.conversationId,code,input.actionType,booking.revision,details ? JSON.stringify(details) : null,new Date(deadline).toISOString())
        ]);
    } catch { return fail('CHANGE_CREATION_FAILED','The reservation changed or is no longer eligible. Please check it again.'); }
    return getReservationChange(db,input.customerId,input.conversationId,code);
}
export async function rejectReservationChange(db: D1Database, customerId: string, conversationId: string, code: string) {
    const row=await find(db,customerId,conversationId,code);
    if (!row) return fail('CHANGE_NOT_FOUND','Change proposal not found.');
    if (row.status==='rejected') return {success:true as const,proposal:format(row)};
    const result=await db.prepare(`UPDATE reservation_change_intents SET status='rejected',updated_at=CURRENT_TIMESTAMP WHERE id=? AND customer_id=? AND conversation_id=? AND status='pending' AND datetime(expires_at)>CURRENT_TIMESTAMP`).bind(row.id,customerId,conversationId).run();
    if (result.meta.changes!==1) return fail('CHANGE_NOT_ACTIVE','This change proposal is no longer active.');
    return getReservationChange(db,customerId,conversationId,code);
}
export async function acceptReservationChange(db: D1Database, customerId: string, conversationId: string, code: string) {
    const row=await find(db,customerId,conversationId,code);
    if (!row) return fail('CHANGE_NOT_FOUND','Change proposal not found.');
    const accepted = async () => ({success:true as const,proposal:format({...row,status:'accepted'}),currentReservation:await getBooking(db,customerId,row.booking_reference)});
    if (row.status==='accepted') return accepted();
    if (row.status!=='pending' || Date.parse(row.expires_at)<=Date.now()) return fail('CHANGE_NOT_ACTIVE','This change proposal is no longer active.');
    const details=row.proposed_details_json ? JSON.parse(row.proposed_details_json) as Details : null;
    if (row.action_type==='modify') {
        if (!details) return fail('INVALID_CHANGE','Modification details are missing.');
        const availability=await checkAvailability(db,details.bookingDate,details.totalParticipants,{bookingId:row.booking_id,customerId});
        if (!availability.success || !Array.isArray(availability.slots) || !availability.slots.some(s=>s.available && s.startTime===details.startTime && s.endTime===details.endTime)) return fail('SLOT_UNAVAILABLE','The revised slot is no longer available.');
    }
    // An unconditional status assignment on the exact intent invokes the claim trigger even on stale status.
    // If another request already accepted it, the terminal trigger aborts this entire batch.
    const statements: D1PreparedStatement[]=[db.prepare(`UPDATE reservation_change_intents SET status='processing',updated_at=CURRENT_TIMESTAMP WHERE id=? AND customer_id=? AND conversation_id=?`).bind(row.id,customerId,conversationId)];
    const guard=`id=? AND customer_id=? AND revision=? AND status='pending_payment' AND datetime(expires_at)>CURRENT_TIMESTAMP AND EXISTS (SELECT 1 FROM reservation_change_intents i WHERE i.id=? AND i.booking_id=bookings.id AND i.status='processing')`;
    if (row.action_type==='cancel') {
        statements.push(db.prepare(`UPDATE bookings SET status='cancelled',cancelled_at=CURRENT_TIMESTAMP,cancellation_reason='Customer requested',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE ${guard}`).bind(row.booking_id,customerId,row.expected_revision,row.id));
    } else if (details) {
        statements.push(db.prepare(`UPDATE bookings SET booking_date=?,start_time=?,end_time=?,total_participants=?,total_amount_paise=?,customer_notes=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE ${guard}`).bind(details.bookingDate,details.startTime,details.endTime,details.totalParticipants,details.totalAmountPaise,details.notes,row.booking_id,customerId,row.expected_revision,row.id));
        statements.push(db.prepare(`DELETE FROM booking_items WHERE booking_id=? AND EXISTS (SELECT 1 FROM bookings b JOIN reservation_change_intents i ON i.booking_id=b.id WHERE b.id=booking_items.booking_id AND b.customer_id=? AND b.revision=? AND i.id=? AND i.status='processing')`).bind(row.booking_id,customerId,row.expected_revision+1,row.id));
        for (const item of details.items) statements.push(db.prepare(`INSERT INTO booking_items(id,booking_id,workshop_id,workshop_name,participants,unit_price_paise,subtotal_paise) SELECT ?,b.id,?,?,?,?,? FROM bookings b JOIN reservation_change_intents i ON i.booking_id=b.id WHERE b.id=? AND b.customer_id=? AND b.revision=? AND i.id=? AND i.status='processing'`).bind(crypto.randomUUID(),item.workshopId,item.workshopName,item.participants,item.unitPricePaise,item.subtotalPaise,row.booking_id,customerId,row.expected_revision+1,row.id));
    }
    statements.push(db.prepare(`UPDATE reservation_change_intents SET status='accepted',accepted_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND customer_id=? AND conversation_id=?`).bind(row.id,customerId,conversationId));
    try { await db.batch(statements); } catch (error) {
        const latest=await find(db,customerId,conversationId,code);
        if (latest?.status==='accepted') return accepted();
        const reason=String(error);
        if (reason.includes('INSUFFICIENT_CAPACITY')) return fail('INSUFFICIENT_CAPACITY','The revised slot no longer has enough seats.');
        if (reason.includes('WORKSHOP_PRICE_CHANGED')) return fail('WORKSHOP_PRICE_CHANGED','Workshop pricing or availability changed. Request a new proposal.');
        return fail('CHANGE_NOT_APPLIED','The change could not be applied. Please check your current reservation.');
    }
    const latest=await find(db,customerId,conversationId,code);
    if (latest?.status!=='accepted') return fail('CHANGE_NOT_APPLIED','The change could not be verified.');
    return accepted();
}
