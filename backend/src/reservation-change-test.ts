import { createBooking, getBooking } from './booking';
import { checkAvailability, getStudioDate } from './availability';
import { createReservationChange, getReservationChange, getActiveReservationChange, acceptReservationChange, rejectReservationChange } from './reservation-change';

export async function runReservationChangeTests(db: D1Database): Promise<Response> {
    const results: { test: string; passed: boolean; details: unknown }[] = [];
    const a = crypto.randomUUID(), b = crypto.randomUUID();
    const ca = crypto.randomUUID(), cb = crypto.randomUUID();
    const date = getStudioDate(new Date(Date.now() + 9 * 86400000));
    const nextDate = getStudioDate(new Date(Date.now() + 10 * 86400000));
    const record = (test: string, passed: boolean, details: unknown = null) => results.push({test, passed, details});
    const requireSuccess = <T extends {success: boolean}>(r: T): Extract<T, {success: true}> => {
        if (!r.success) throw new Error(JSON.stringify(r));
        return r as Extract<T, {success: true}>;
    };
    const seats = async (day = date, time = '15:00') => {
        const r = await checkAvailability(db, day, 1);
        if (!r.success || !Array.isArray(r.slots)) throw new Error("TEST_AVAILABILITY_FAILED");
        return r.slots.find(s => s.startTime === time)?.availableSeats ?? -1;
    };
    const book = async (customerId = a, participants = 4) => requireSuccess(await createBooking(db, {customerId, bookingDate: date, startTime: '15:00', items: [{workshopId: 5, participants}], idempotencyKey: crypto.randomUUID()})).booking;
    const workshop = await db.prepare('SELECT id, price_paise FROM workshops WHERE id=6 AND is_active=1').first<{id:number;price_paise:number}>();
    try {
        if (!workshop || await seats() !== 20 || await seats(nextDate, '13:00') !== 20) throw new Error('TEST_SLOT_OR_CATALOGUE_UNAVAILABLE');
        await db.batch([db.prepare('INSERT INTO customers(id,phone_number) VALUES(?,?)').bind(a,`test-${a}`),db.prepare('INSERT INTO customers(id,phone_number) VALUES(?,?)').bind(b,`test-${b}`),db.prepare('INSERT INTO conversations(id,customer_id) VALUES(?,?)').bind(ca,a),db.prepare('INSERT INTO conversations(id,customer_id) VALUES(?,?)').bind(cb,b)]);
        const original = await book();
        const base = {customerId:a,conversationId:ca,bookingReference:original.reference};
        const read = async () => requireSuccess(await getBooking(db,a,original.reference)).booking;
        const modify = async (participants:number, workshopId=5, bookingDate=date, startTime='15:00') => requireSuccess(await createReservationChange(db,{...base,actionType:'modify',bookingDate,startTime,items:[{workshopId,participants}]})).proposal;
        const approve = (code:string) => acceptReservationChange(db,a,ca,code);
        const p = await modify(8);
        record('Modification proposal creation',p.status==='pending' && p.expectedRevision===original.revision,p);
        const active = await getActiveReservationChange(db,a,ca,original.reference);
        record('Original unchanged before approval',JSON.stringify(await read())===JSON.stringify(original) && await seats()===16 && active.proposals.some(x=>x.id===p.id));
        requireSuccess(await approve(p.confirmationCode));
        const changed = await read();
        record('Participant count modification',changed.totalParticipants===8 && changed.revision===original.revision+1 && changed.items[0]?.participants===8,changed);
        const p2=await modify(8,6); requireSuccess(await approve(p2.confirmationCode));
        const repriced=await read();
        record('Workshop modification and repricing',repriced.items.length===1 && repriced.items[0]?.workshopId===6 && repriced.totalAmount===8*workshop.price_paise/100,repriced);
        const p3=await modify(8,6,nextDate,'13:00'); requireSuccess(await approve(p3.confirmationCode));
        const moved=await read();
        record('Date and time modification',moved.date===nextDate && moved.startTime==='13:00' && await seats()===20 && await seats(nextDate,'13:00')===12,moved);
        record('Booking reference preservation',moved.reference===original.reference && moved.id===original.id);
        record('Original expiry preservation',moved.expiresAt===original.expiresAt);
        const full=await modify(20,6,nextDate,'13:00'); requireSuccess(await approve(full.confirmationCode));
        record('Capacity exclusion of original reservation',(await read()).totalParticipants===20 && await seats(nextDate,'13:00')===0);
        const blocker=await book(b,16);
        const unavailable=await createReservationChange(db,{...base,actionType:'modify',bookingDate:date,startTime:'15:00',items:[{workshopId:5,participants:5}]});
        record('Insufficient capacity rejection',!unavailable.success && unavailable.error==='SLOT_UNAVAILABLE',unavailable);
        const candidate=await modify(4,5,date);
        const unauthorized=await acceptReservationChange(db,b,cb,candidate.confirmationCode);
        record('Unauthorized customer rejection',!unauthorized.success && unauthorized.error==='CHANGE_NOT_FOUND',unauthorized);
        requireSuccess(await approve(candidate.confirmationCode)); const once=await read();
        const repeat=await approve(candidate.confirmationCode);
        record('Duplicate approval protection',repeat.success && JSON.stringify(await read())===JSON.stringify(once),repeat);
        const old=await modify(3); const replacement=await modify(2);
        const oldResult=await approve(old.confirmationCode);
        record('Superseded proposal protection',!oldResult.success && (await read()).revision===once.revision,oldResult);
        requireSuccess(await rejectReservationChange(db,a,ca,replacement.confirmationCode));
        const expiryCode=crypto.randomUUID().replace(/-/g,'').slice(0,12).toUpperCase();
        await db.prepare("INSERT INTO reservation_change_intents(id,booking_id,customer_id,conversation_id,confirmation_code,action_type,expected_revision,expires_at) VALUES(?,?,?,?,?,'cancel',?,?)").bind(crypto.randomUUID(),original.id,a,ca,expiryCode,once.revision,new Date(Date.now()+3000).toISOString()).run();
        await new Promise<void>(resolve=>setTimeout(resolve,4000));
        const expired=await approve(expiryCode);
        record('Expired proposal rejection',!expired.success && (await read()).revision===once.revision,expired);
        const stale=await modify(2);
        await db.prepare('UPDATE bookings SET revision=revision+1 WHERE id=? AND customer_id=?').bind(original.id,a).run();
        const staleResult=await approve(stale.confirmationCode);
        record('Stale revision protection',!staleResult.success && (await read()).revision===once.revision+1,staleResult);
        // Use an isolated workshop so price testing never changes the real catalogue.
        const tempName=`Reservation Test ${a}`;
        const temp=await db.prepare("INSERT INTO workshops(name,description,price_paise,duration_minutes,tags,is_active) VALUES(?,?,50000,120,'[]',1) RETURNING id").bind(tempName,'Synthetic test workshop').first<{id:number}>();
        if (!temp) throw new Error('TEST_WORKSHOP_CREATION_FAILED');
        const priced=await modify(2,temp.id);
        await db.prepare('UPDATE workshops SET price_paise=60000 WHERE id=?').bind(temp.id).run();
        const beforePrice=await read(); const priceResult=await approve(priced.confirmationCode);
        record('Changed workshop price rejection',!priceResult.success && JSON.stringify(await read())===JSON.stringify(beforePrice),priceResult);
        const payProposal=await modify(2); const paymentId=crypto.randomUUID();
        await db.prepare("INSERT INTO payments(id,booking_id,provider,amount_paise,currency,status) VALUES(?,?,'test',?,'INR','pending')").bind(paymentId,original.id,beforePrice.totalAmount*100).run();
        const paymentResult=await approve(payProposal.confirmationCode);
        record('Payment status protection',!paymentResult.success && JSON.stringify(await read())===JSON.stringify(beforePrice),paymentResult);
        await db.prepare('DELETE FROM payments WHERE id=?').bind(paymentId).run();
        const declined=await modify(2); requireSuccess(await rejectReservationChange(db,a,ca,declined.confirmationCode));
        record('Declined modification',!(await approve(declined.confirmationCode)).success && JSON.stringify(await read())===JSON.stringify(beforePrice));
        const race=await modify(2); const beforeRace=await read();
        const pair=await Promise.all([approve(race.confirmationCode),approve(race.confirmationCode)]);
        record('Concurrent modification protection',pair.some(x=>x.success) && (await read()).revision===beforeRace.revision+1 && (await read()).totalParticipants===2,pair);
        const rollback=await modify(3); const beforeRollback=await read(); let aborted=false;
        try { await db.batch([db.prepare("UPDATE reservation_change_intents SET status='processing' WHERE id=?").bind(rollback.id),db.prepare('UPDATE bookings SET revision=revision+1,total_participants=3 WHERE id=?').bind(original.id),db.prepare('UPDATE booking_items SET subtotal_paise=-1 WHERE booking_id=?').bind(original.id)]); } catch { aborted=true; }
        const afterRollback=await getReservationChange(db,a,ca,rollback.confirmationCode);
        record('Atomic transaction rollback',aborted && JSON.stringify(await read())===JSON.stringify(beforeRollback) && afterRollback.success && afterRollback.proposal.status==='pending');
        const cancellation=requireSuccess(await createReservationChange(db,{...base,actionType:'cancel'})).proposal;
        const beforeCancel=await read(); requireSuccess(await approve(cancellation.confirmationCode)); const cancelled=await read();
        record('Cancellation proposal and approval',beforeCancel.status==='pending_payment' && cancelled.status==='cancelled' && cancelled.revision===beforeCancel.revision+1 && await seats()===4,cancelled);
        // The competing reservation remains untouched.
        const other=requireSuccess(await getBooking(db,b,blocker.reference)).booking;
        if(other.totalParticipants!==16 || other.status!=='pending_payment') throw new Error('COMPETING_RESERVATION_CHANGED');
    } catch(error) { record('Test execution',false,String(error)); }
    finally {
        await db.batch([
            db.prepare('DELETE FROM reservation_change_intents WHERE customer_id IN (?,?)').bind(a,b),
            db.prepare('DELETE FROM payments WHERE booking_id IN (SELECT id FROM bookings WHERE customer_id IN (?,?))').bind(a,b),
            db.prepare('DELETE FROM booking_items WHERE booking_id IN (SELECT id FROM bookings WHERE customer_id IN (?,?))').bind(a,b),
            db.prepare('DELETE FROM bookings WHERE customer_id IN (?,?)').bind(a,b),
            db.prepare('DELETE FROM conversations WHERE customer_id IN (?,?)').bind(a,b),
            db.prepare('DELETE FROM customers WHERE id IN (?,?)').bind(a,b),
            db.prepare('DELETE FROM workshops WHERE name=?').bind(`Reservation Test ${a}`)
        ]);
    }
    const passed=results.filter(r=>r.passed).length;
    return Response.json({success:passed===20 && results.length===20,totalTests:20,executedTests:results.length,passed,failed:results.length-passed,bookingDate:date,results});
}
