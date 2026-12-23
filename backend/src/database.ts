export type ChatMessage = {
    role: "user" | "assistant";
    content: string;
};

// Find or create a customer
export async function getOrCreateCustomer(
    db: D1Database,
    phoneNumber: string
): Promise<string> {
    await db.prepare(`
        INSERT INTO customers (id, phone_number)
        VALUES (?, ?)
        ON CONFLICT(phone_number) DO NOTHING
    `).bind(
        crypto.randomUUID(),
        phoneNumber
    ).run();

    const customer = await db.prepare(`
        SELECT id FROM customers
        WHERE phone_number = ?
    `).bind(phoneNumber).first<{ id: string }>();

    if (!customer) {
        throw new Error("Unable to retrieve customer");
    }

    return customer.id;
}

// Find or create an active conversation
export async function getOrCreateConversation(
    db: D1Database,
    customerId: string
): Promise<string> {
    await db.prepare(`
        INSERT INTO conversations (id, customer_id, status)
        VALUES (?, ?, 'active')
        ON CONFLICT DO NOTHING
    `).bind(
        crypto.randomUUID(),
        customerId
    ).run();

    const conversation = await db.prepare(`
        SELECT id FROM conversations
        WHERE customer_id = ?
        AND status = 'active'
    `).bind(customerId).first<{ id: string }>();

    if (!conversation) {
        throw new Error("Unable to retrieve conversation");
    }

    return conversation.id;
}

// Retrieve recent conversation history
export async function getChatHistory(
    db: D1Database,
    conversationId: string
): Promise<ChatMessage[]> {
    const result = await db.prepare(`
        SELECT role, content
        FROM messages
        WHERE conversation_id = ?
        ORDER BY id DESC
        LIMIT 10
    `).bind(conversationId).all<ChatMessage>();

    return result.results.reverse();
}

// Save a completed conversation turn
export async function saveChatTurn(
    db: D1Database,
    conversationId: string,
    userMessage: string,
    assistantMessage: string
): Promise<void> {
    await db.batch([
        db.prepare(`
            INSERT INTO messages
            (conversation_id, role, content)
            VALUES (?, 'user', ?)
        `).bind(conversationId, userMessage),

        db.prepare(`
            INSERT INTO messages
            (conversation_id, role, content)
            VALUES (?, 'assistant', ?)
        `).bind(conversationId, assistantMessage),

        db.prepare(`
            UPDATE conversations
            SET updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
        `).bind(conversationId)
    ]);
}