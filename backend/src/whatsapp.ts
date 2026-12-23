
import { generateReply } from "./agent";

import {
    getOrCreateCustomer,
    getOrCreateConversation,
    getChatHistory,
    saveChatTurn,
} from "./database";

const GRAPH_API_VERSION = "v25.0";

export interface WhatsAppEnv {
    AI: Ai;
    DB: D1Database;
    WHATSAPP_ACCESS_TOKEN: string;
    WHATSAPP_PHONE_NUMBER_ID: string;
    WHATSAPP_BUSINESS_ACCOUNT_ID: string;
    WHATSAPP_VERIFY_TOKEN: string;
    META_APP_SECRET: string;
}

type IncomingMessage = {
    from: string;
    id: string;
    timestamp: string;
    type: string;
    text?: {
        body: string;
    };
};

type WebhookPayload = {
    object?: string;
    entry?: {
        id: string;
        changes?: {
            field: string;
            value: {
                metadata?: {
                    phone_number_id: string;
                };
                messages?: IncomingMessage[];
            };
        }[];
    }[];
};

type SendMessageResponse = {
    messages?: {
        id: string;
    }[];
};

// Verify initial Meta webhook registration.
export function verifyWebhook(
    request: Request,
    env: WhatsAppEnv
): Response {
    const url = new URL(request.url);

    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get(
        "hub.verify_token"
    );
    const challenge = url.searchParams.get(
        "hub.challenge"
    );

    if (
        mode === "subscribe" &&
        env.WHATSAPP_VERIFY_TOKEN &&
        token === env.WHATSAPP_VERIFY_TOKEN &&
        challenge !== null
    ) {
        return new Response(challenge, {
            status: 200,
            headers: {
                "Content-Type": "text/plain",
            },
        });
    }

    return new Response("Forbidden", {
        status: 403,
    });
}

// Authenticate incoming webhook payloads.
async function verifySignature(
    body: ArrayBuffer,
    signature: string | null,
    secret: string
): Promise<boolean> {
    if (
        !secret ||
        !signature ||
        !/^sha256=[a-fA-F0-9]{64}$/.test(signature)
    ) {
        return false;
    }

    const encoder = new TextEncoder();

    const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        {
            name: "HMAC",
            hash: "SHA-256",
        },
        false,
        ["verify"]
    );

    const hex = signature.slice(7);

    const bytes = new Uint8Array(
        hex.match(/.{2}/g)!.map(
            value => parseInt(value, 16)
        )
    );

    return await crypto.subtle.verify(
        "HMAC",
        key,
        bytes,
        body
    );
}

// Send a text response through WhatsApp.
export async function sendWhatsAppMessage(
    env: WhatsAppEnv,
    recipient: string,
    message: string
): Promise<string> {
    if (
        !env.WHATSAPP_ACCESS_TOKEN ||
        !env.WHATSAPP_PHONE_NUMBER_ID
    ) {
        throw new Error(
            "WhatsApp credentials are missing"
        );
    }

    const endpoint =
        `https://graph.facebook.com/` +
        `${GRAPH_API_VERSION}/` +
        `${env.WHATSAPP_PHONE_NUMBER_ID}/messages`;

    const response = await fetch(endpoint, {
        method: "POST",
        headers: {
            Authorization:
                `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: recipient,
            type: "text",
            text: {
                preview_url: false,
                body: message.slice(0, 4096),
            },
        }),
        signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
        throw new Error(
            `WhatsApp API returned ${response.status}`
        );
    }

    const result =
        await response.json() as SendMessageResponse;

    const messageId = result.messages?.[0]?.id;

    if (!messageId) {
        throw new Error(
            "WhatsApp did not return a message ID"
        );
    }

    return messageId;
}

// Atomically claim a message for processing.
async function claimMessage(
    db: D1Database,
    message: IncomingMessage
): Promise<boolean> {
    const result = await db.prepare(`
        INSERT INTO whatsapp_messages (
            message_id,
            customer_phone,
            message_type,
            status
        )
        VALUES (?, ?, ?, 'processing')
        ON CONFLICT(message_id) DO NOTHING
    `).bind(
        message.id,
        message.from,
        message.type
    ).run();

    return result.meta.changes === 1;
}

// Mark successful processing.
async function markProcessed(
    db: D1Database,
    messageId: string,
    replyMessageId: string
): Promise<void> {
    await db.prepare(`
        UPDATE whatsapp_messages
        SET
            status = 'processed',
            reply_message_id = ?,
            processed_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP,
            error_message = NULL
        WHERE message_id = ?
    `).bind(
        replyMessageId,
        messageId
    ).run();
}

// Record failures for investigation.
async function markFailed(
    db: D1Database,
    messageId: string,
    errorMessage: string
): Promise<void> {
    await db.prepare(`
        UPDATE whatsapp_messages
        SET
            status = 'failed',
            error_message = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE message_id = ?
    `).bind(
        errorMessage.slice(0, 500),
        messageId
    ).run();
}

// Process one incoming customer message.
async function processMessage(
    env: WhatsAppEnv,
    message: IncomingMessage
): Promise<void> {
    if (
        typeof message.id !== "string" ||
        !message.id ||
        typeof message.from !== "string" ||
        !/^[1-9]\d{7,14}$/.test(message.from)
    ) {
        return;
    }

    const claimed = await claimMessage(
        env.DB,
        message
    );

    if (!claimed) {
        console.log("Duplicate webhook ignored");
        return;
    }

    try {
        if (
            message.type !== "text" ||
            typeof message.text?.body !== "string" ||
            !message.text.body.trim()
        ) {
            const replyId =
                await sendWhatsAppMessage(
                    env,
                    message.from,
                    "Please send me a text message so I can help you with our workshops. 😊"
                );

            await markProcessed(
                env.DB,
                message.id,
                replyId
            );

            return;
        }

        const userMessage =
            message.text.body.trim();

        if (userMessage.length > 2000) {
            const replyId =
                await sendWhatsAppMessage(
                    env,
                    message.from,
                    "Could you send me a shorter message, please?"
                );

            await markProcessed(
                env.DB,
                message.id,
                replyId
            );

            return;
        }

        const customerId =
            await getOrCreateCustomer(
                env.DB,
                message.from
            );

        const conversationId =
            await getOrCreateConversation(
                env.DB,
                customerId
            );

        const history =
            await getChatHistory(
                env.DB,
                conversationId
            );

        const result = await generateReply(
            env.AI,
            env.DB,
            userMessage,
            history
        );

        const reply = result.reply
            .replace(/\*\*([^*]+)\*\*/g, "*$1*")
            .slice(0, 4096);

        const replyMessageId =
            await sendWhatsAppMessage(
                env,
                message.from,
                reply
            );

        await markProcessed(
            env.DB,
            message.id,
            replyMessageId
        );

        await saveChatTurn(
            env.DB,
            conversationId,
            userMessage,
            reply
        );

        console.log(
            "WhatsApp message processed successfully"
        );

    } catch (error) {
        const errorMessage =
            error instanceof Error
                ? error.message
                : "Unknown processing error";

        await env.DB.prepare(`
            UPDATE whatsapp_messages
            SET
                status = 'failed',
                error_message = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE message_id = ?
            AND status = 'processing'
        `).bind(
            errorMessage.slice(0, 500),
            message.id
        ).run();

        console.error(
            "WhatsApp message processing failed"
        );
    }
}

// Process verified webhook events.
async function processWebhookPayload(
    env: WhatsAppEnv,
    payload: WebhookPayload
): Promise<void> {
    if (
        payload.object !==
        "whatsapp_business_account"
    ) {
        return;
    }

    for (const entry of payload.entry ?? []) {
        if (
            entry.id !==
            env.WHATSAPP_BUSINESS_ACCOUNT_ID
        ) {
            continue;
        }

        for (const change of entry.changes ?? []) {
            if (change.field !== "messages") {
                continue;
            }

            const value = change.value;

            if (
                value.metadata?.phone_number_id !==
                env.WHATSAPP_PHONE_NUMBER_ID
            ) {
                continue;
            }

            // Delivery status events contain no
            // incoming messages and are ignored.
            for (const message of value.messages ?? []) {
                await processMessage(
                    env,
                    message
                );
            }
        }
    }
}

// Receive and authenticate webhook requests.
export async function handleWebhook(
    request: Request,
    env: WhatsAppEnv,
    ctx: ExecutionContext
): Promise<Response> {
    const rawBody = await request.arrayBuffer();

    const signature = request.headers.get(
        "X-Hub-Signature-256"
    );

    const valid = await verifySignature(
        rawBody,
        signature,
        env.META_APP_SECRET
    );

    if (!valid) {
        return new Response(
            "Invalid signature",
            { status: 401 }
        );
    }

    let payload: WebhookPayload;

    try {
        payload = JSON.parse(
            new TextDecoder().decode(rawBody)
        ) as WebhookPayload;

    } catch {
        return new Response(
            "Invalid JSON",
            { status: 400 }
        );
    }

    // Acknowledge Meta immediately while the
    // AI response is generated asynchronously.
    ctx.waitUntil(
        processWebhookPayload(env, payload)
            .catch(() => {
                console.error(
                    "Webhook background processing failed"
                );
            })
    );

    return new Response("EVENT_RECEIVED", {
        status: 200,
    });
}
