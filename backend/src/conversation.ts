import { generateReply } from "./agent";

import {
    getOrCreateCustomer,
    getOrCreateConversation,
    getChatHistory,
    saveChatTurn,
} from "./database";

import {
    handleBookingActionMessage,
} from "./booking-action";

export async function processCustomerMessage(
    ai: Ai,
    db: D1Database,
    phoneNumber: string,
    message: string
) {
    const start = Date.now();

    const normalizedPhone = phoneNumber
        .trim()
        .replace(/^\+/, "");

    const normalizedMessage = message.trim();

    // ==========================================
    // INPUT VALIDATION
    // ==========================================

    if (!/^[1-9]\d{7,14}$/.test(normalizedPhone)) {
        throw new Error("INVALID_PHONE_NUMBER");
    }

    if (
        !normalizedMessage ||
        normalizedMessage.length > 2000
    ) {
        throw new Error("INVALID_MESSAGE");
    }

    // ==========================================
    // CUSTOMER AND CONVERSATION CONTEXT
    // ==========================================

    const customerId = await getOrCreateCustomer(
        db,
        normalizedPhone
    );

    const conversationId =
        await getOrCreateConversation(
            db,
            customerId
        );

    const history = await getChatHistory(
        db,
        conversationId
    );

    // ==========================================
    // TRUSTED BOOKING ACTION
    // ==========================================

    const bookingAction =
        await handleBookingActionMessage(
            db,
            customerId,
            conversationId,
            normalizedMessage
        );

    if (bookingAction.handled) {
        await saveChatTurn(
            db,
            conversationId,
            normalizedMessage,
            bookingAction.reply
        );

        return {
            success: true,
            customer_id: customerId,
            conversation_id: conversationId,
            reply: bookingAction.reply,
            response_type: "booking_action" as const,
            action_success: bookingAction.success,
            action_error: bookingAction.error ?? null,
            booking_reference:
                bookingAction.bookingReference ?? null,
            booking_status:
                bookingAction.bookingStatus ?? null,
            proposal: null,
            actionable_proposal: null,
            model: null,
            history_messages: history.length,
            usage: null,
            latency_ms: Date.now() - start,
        };
    }

    // ==========================================
    // AGENTIC CONVERSATION
    // ==========================================

    const result = await generateReply(
        ai,
        db,
        normalizedMessage,
        history,
        {
            customerId,
            conversationId,
        }
    );

    // ==========================================
    // PERSIST CONVERSATION HISTORY
    // ==========================================

    await saveChatTurn(
        db,
        conversationId,
        normalizedMessage,
        result.reply
    );

    // ==========================================
    // STRUCTURED RESPONSE
    // ==========================================

    return {
        success: true,
        customer_id: customerId,
        conversation_id: conversationId,
        reply: result.reply,

        response_type: result.proposal
            ? "booking_proposal" as const
            : "agent" as const,

        action_success: null,
        action_error: null,
        booking_reference: null,
        booking_status: null,

        proposal: result.proposal,
        actionable_proposal: result.actionableProposal ?? null,

        model: result.model,
        history_messages: history.length,
        usage: result.usage,
        latency_ms: Date.now() - start,
    };
}
