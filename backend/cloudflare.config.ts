
import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with {
    type: "cf-worker"
};

export default defineConfig({
    worker: {
        name: "knowhow-whatsapp-chatbot-dev",

        compatibilityDate: "2026-12-17",

        entrypoint,

        observability: {
            enabled: true,
            logs: {
                enabled: true,
            },
            traces: {
                enabled: true,
                headSamplingRate: 0.05,
            },
            issues: {
                enabled: true,
            },
        },

        env: {
            AI: bindings.ai(),

            DB: bindings.d1({
                id: "c3f9efe0-0a14-48be-8f10-4ee8b3034941",
            }),
        },
    },
});
