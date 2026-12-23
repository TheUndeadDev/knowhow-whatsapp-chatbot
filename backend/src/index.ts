import {
    getWorkshops,
    getStudioInfo,
} from "./catalogue";

import {
    processCustomerMessage,
} from "./conversation";

import {
    verifyWebhook,
    handleWebhook,
} from "./whatsapp";

import type { WhatsAppEnv } from "./whatsapp";

import { runBookingTests } from "./booking-test";

import {
    runBookingConcurrencyTests,
} from "./booking-concurrency-test";

import {
    runBookingIntentTests,
} from "./booking-intent-test";

import {
    runBookingIntentEdgeTests,
} from "./booking-intent-edge-test";

import { runReservationChangeTests } from "./reservation-change-test";

interface Env extends WhatsAppEnv {
    CHAT_API_KEY: string;
}

export default {
    async fetch(
        request: Request,
        env: Env,
        ctx: ExecutionContext
    ): Promise<Response> {

        const url = new URL(request.url);

        // ==========================================
        // WHATSAPP WEBHOOK
        // ==========================================

        if (url.pathname === "/webhook") {

            if (request.method === "GET") {
                return verifyWebhook(request, env);
            }

            if (request.method === "POST") {
                return await handleWebhook(
                    request,
                    env,
                    ctx
                );
            }

            return Response.json(
                { error: "Method not allowed" },
                { status: 405 }
            );
        }

        // ==========================================
        // DEVELOPMENT BOOKING TEST ENDPOINTS
        // ==========================================

        if (
            url.pathname === "/test/bookings" ||
            url.pathname === "/test/bookings/concurrency" ||
            url.pathname === "/test/bookings/intents" ||
            url.pathname === "/test/bookings/intents/edge" ||
            url.pathname === "/test/reservations/changes"
        ) {

            if (
                url.hostname !==
                "knowhow-whatsapp-chatbot-dev.adityansujay.workers.dev"
            ) {
                return Response.json(
                    { error: "Endpoint not found" },
                    { status: 404 }
                );
            }

            if (request.method !== "POST") {
                return Response.json(
                    { error: "Method not allowed" },
                    { status: 405 }
                );
            }

            const apiKey =
                request.headers.get("X-API-Key");

            if (
                !env.CHAT_API_KEY ||
                apiKey !== env.CHAT_API_KEY
            ) {
                return Response.json(
                    {
                        success: false,
                        error: "Unauthorized",
                    },
                    { status: 401 }
                );
            }

            try {

                switch (url.pathname) {

                    case "/test/reservations/changes":
                        return await runReservationChangeTests(
                            env.DB
                        );

                    case "/test/bookings/concurrency":
                        return await runBookingConcurrencyTests(
                            env.DB
                        );

                    case "/test/bookings/intents":
                        return await runBookingIntentTests(
                            env.DB
                        );

                    case "/test/bookings/intents/edge":
                        return await runBookingIntentEdgeTests(
                            env.DB
                        );

                    default:
                        return await runBookingTests(
                            env.DB
                        );
                }

            } catch (error) {

                console.error(
                    "Booking test execution failed:",
                    error
                );

                return Response.json(
                    {
                        success: false,
                        error: "Booking test execution failed",
                    },
                    { status: 500 }
                );
            }
        }

        // ==========================================
        // AUTHENTICATED CHAT ENDPOINT
        // ==========================================

        if (url.pathname === "/chat") {

            if (request.method !== "POST") {
                return Response.json(
                    { error: "Method not allowed" },
                    { status: 405 }
                );
            }

            const apiKey =
                request.headers.get("X-API-Key");

            if (
                !env.CHAT_API_KEY ||
                apiKey !== env.CHAT_API_KEY
            ) {
                return Response.json(
                    {
                        success: false,
                        error: "Unauthorized",
                    },
                    { status: 401 }
                );
            }

            let body: {
                message?: string;
                phone_number?: string;
            };

            try {

                const payload = await request.json();

                if (
                    !payload ||
                    typeof payload !== "object" ||
                    Array.isArray(payload)
                ) {
                    throw new Error("INVALID_BODY");
                }

                body = payload as {
                    message?: string;
                    phone_number?: string;
                };

            } catch {

                return Response.json(
                    {
                        success: false,
                        error: "Invalid JSON request body",
                    },
                    { status: 400 }
                );
            }

            // Validate incoming message.

            if (
                typeof body.message !== "string" ||
                !body.message.trim() ||
                body.message.length > 2000
            ) {
                return Response.json(
                    {
                        success: false,
                        error: "Invalid message",
                    },
                    { status: 400 }
                );
            }

            // Validate phone number.

            if (
                typeof body.phone_number !== "string" ||
                !/^\+?[1-9]\d{7,14}$/.test(
                    body.phone_number.trim()
                )
            ) {
                return Response.json(
                    {
                        success: false,
                        error: "Invalid phone number",
                    },
                    { status: 400 }
                );
            }

            try {

                // All customer conversation processing
                // now goes through the shared handler.

                const result =
                    await processCustomerMessage(
                        env.AI,
                        env.DB,
                        body.phone_number,
                        body.message
                    );

                return Response.json(result);

            } catch (error) {

                console.error(
                    "Customer conversation processing failed:",
                    error
                );

                return Response.json(
                    {
                        success: false,
                        error: "Unable to process message",
                    },
                    { status: 500 }
                );
            }
        }

        // ==========================================
        // PUBLIC READ-ONLY ENDPOINTS
        // ==========================================

        if (request.method !== "GET") {
            return Response.json(
                { error: "Method not allowed" },
                { status: 405 }
            );
        }

        try {

            // Health endpoint.

            if (url.pathname === "/") {

                return Response.json({
                    status: "online",
                    service: "Know How WhatsApp Chatbot",
                    version: "1.6.0-dev",
                });
            }

            // Studio information.

            if (url.pathname === "/studio") {

                const studio = await getStudioInfo(
                    env.DB
                );

                return Response.json(studio);
            }

            // Workshop catalogue.

            if (url.pathname === "/catalogue") {

                const workshops = await getWorkshops(
                    env.DB
                );

                return Response.json({
                    total: workshops.length,
                    workshops,
                });
            }

            // Budget-based recommendations.

            if (url.pathname === "/recommend") {

                const budget = Number(
                    url.searchParams.get("budget")
                    ?? 1000
                );

                const people = Number(
                    url.searchParams.get("people")
                    ?? 1
                );

                const budgetPaise =
                    Math.round(budget * 100);

                if (
                    !Number.isFinite(budget) ||
                    budget <= 0 ||
                    !Number.isSafeInteger(budgetPaise) ||
                    !Number.isSafeInteger(people) ||
                    people <= 0 ||
                    people > 10000
                ) {
                    return Response.json(
                        {
                            error:
                                "Invalid budget or participant count",
                        },
                        { status: 400 }
                    );
                }

                const workshops = await getWorkshops(
                    env.DB
                );

                const recommendations = workshops
                    .filter(
                        workshop =>
                            workshop.pricePaise * people
                            <= budgetPaise
                    )
                    .map(workshop => ({
                        ...workshop,
                        participants: people,
                        totalPrice:
                            (workshop.pricePaise * people)
                            / 100,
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

        } catch (error) {

            console.error("API error:", error);

            return Response.json(
                {
                    success: false,
                    error: "Internal server error",
                },
                { status: 500 }
            );
        }
    },
};
