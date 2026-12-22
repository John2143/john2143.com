// Loaded with --import before the server. No-op unless OTLP export is configured.
import { register } from "node:module";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { MongoDBInstrumentation } from "@opentelemetry/instrumentation-mongodb";

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    // Wrap only what the instrumentations below patch. A wrapped module's exports are
    // copies that stop updating ~60ms after import, so wrapping our own code freezes
    // `export let` bindings such as util.ts `query` at undefined.
    register("@opentelemetry/instrumentation/hook.mjs", import.meta.url, {
        data: { include: ["http", "https", "mongodb"] },
    });
    const sdk = new NodeSDK({
        traceExporter: new OTLPTraceExporter(),
        instrumentations: [
            new HttpInstrumentation({
                ignoreIncomingRequestHook: (req) =>
                    ["/health", "/ready"].includes((req.url ?? "").split("?")[0]),
            }),
            new MongoDBInstrumentation(),
        ],
    });
    sdk.start();
    process.once("SIGTERM", () => {
        sdk.shutdown().catch(() => {});
    });
}
