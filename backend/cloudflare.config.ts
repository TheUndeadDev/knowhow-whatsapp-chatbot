import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
    worker: {
        name: "knowhow-whatsapp-chatbot-dev",
        compatibilityDate: "2026-12-17",
        entrypoint,
        observability: {
            enabled: true,
            logs: { enabled: true },
            traces: { enabled: true, headSamplingRate: 0.05 },
            issues: { enabled: true },
        },
        env: {
            AI: bindings.ai(),
            DB: bindings.d1({
                id: "83e0af46-e137-48ad-a770-a00c6ea534e0",
            }),
        },
    },
});