import { workshops, studio } from "./catalogue";
import { generateReply } from "./agent";
import {
    getOrCreateCustomer,
    getOrCreateConversation,
    getChatHistory,
    saveChatTurn,
} from "./database";

interface Env {
    AI: Ai;
    DB: D1Database;
    CHAT_API_KEY: string;
}

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const url = new URL(request.url);

        // AI Chat endpoint
        if (url.pathname === "/chat" && request.method === "POST") {

            // API key authentication
            const apiKey = request.headers.get("X-API-Key");

            if (!env.CHAT_API_KEY || apiKey !== env.CHAT_API_KEY) {
                return Response.json(
                    {
                        success: false,
                        error: "Unauthorized",
                    },
                    { status: 401 }
                );
            }

            try {
                const body = await request.json() as {
                    message?: string;
                    phone_number?: string;
                };

                // Validate message
                if (
                    typeof body.message !== "string" ||
                    !body.message.trim() ||
                    body.message.length > 2000
                ) {
                    return Response.json(
                        { error: "Invalid message" },
                        { status: 400 }
                    );
                }

                // Validate customer phone number
                if (
                    typeof body.phone_number !== "string" ||
                    !/^\+?[1-9]\d{7,14}$/.test(body.phone_number.trim())
                ) {
                    return Response.json(
                        { error: "Invalid phone number" },
                        { status: 400 }
                    );
                }

                const start = Date.now();

                const message = body.message.trim();
                const phoneNumber = body.phone_number
                    .trim()
                    .replace(/^\+/, "");

                // Identify customer
                const customerId = await getOrCreateCustomer(
                    env.DB,
                    phoneNumber
                );

                // Retrieve active conversation
                const conversationId = await getOrCreateConversation(
                    env.DB,
                    customerId
                );

                // Retrieve previous messages
                const history = await getChatHistory(
                    env.DB,
                    conversationId
                );

                // Generate context-aware AI response
                const result = await generateReply(
                    env.AI,
                    message,
                    history
                );

                // Store user message and AI response
                await saveChatTurn(
                    env.DB,
                    conversationId,
                    message,
                    result.reply
                );

                return Response.json({
                    success: true,
                    customer_id: customerId,
                    conversation_id: conversationId,
                    reply: result.reply,
                    model: result.model,
                    history_messages: history.length,
                    usage: result.usage,
                    latency_ms: Date.now() - start,
                });

            } catch (error) {
                console.error("Chat error:", error);

                return Response.json(
                    {
                        success: false,
                        error: "Unable to generate response",
                    },
                    { status: 500 }
                );
            }
        }

        if (request.method !== "GET") {
            return Response.json(
                { error: "Method not allowed" },
                { status: 405 }
            );
        }

        // Health check
        if (url.pathname === "/") {
            return Response.json({
                status: "online",
                service: "Know How WhatsApp Chatbot",
                version: "1.1.0",
            });
        }

        // Studio information
        if (url.pathname === "/studio") {
            return Response.json(studio);
        }

        // Workshop catalogue
        if (url.pathname === "/catalogue") {
            return Response.json({
                total: workshops.length,
                workshops,
            });
        }

        // Budget-based recommendations
        if (url.pathname === "/recommend") {
            const budget = Number(
                url.searchParams.get("budget") ?? 1000
            );

            const people = Number(
                url.searchParams.get("people") ?? 1
            );

            if (
                !Number.isFinite(budget) ||
                budget <= 0 ||
                !Number.isSafeInteger(people) ||
                people <= 0
            ) {
                return Response.json(
                    { error: "Invalid budget or participant count" },
                    { status: 400 }
                );
            }

            const recommendations = workshops
                .filter(w => w.price * people <= budget)
                .map(w => ({
                    ...w,
                    participants: people,
                    totalPrice: w.price * people,
                }));

            return Response.json({
                budget,
                people,
                total: recommendations.length,
                recommendations,
            });
        }

        return Response.json(
            { error: "Endpoint not found" },
            { status: 404 }
        );
    },
};