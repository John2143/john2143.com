import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const url = (path) => new URL(path, import.meta.url).href;

// startdb() assigns util.ts's `export let` bindings well after import. The OTel loader
// hook must not hide those assignments from importers. minio_client stands in for
// `query`: it is assigned the same way but needs no database.
test("exports assigned after startup stay visible with telemetry on", async () => {
    const script = `
        const U = await import(${JSON.stringify(url("../juush/util.js"))});
        await new Promise(r => setTimeout(r, 300));
        U.startdb().catch(() => {});
        process.stdout.write("minio_client=" + typeof U.minio_client);
        process.exit(0);
    `;
    const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--import", url("../telemetry.js"), "--input-type=module", "-e", script],
        {
            env: {
                ...process.env,
                OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
                S3_ENDPOINT_URL: "",
                MINIO_ENDPOINT_URL: "http://127.0.0.1:1",
                DB: "mongodb://127.0.0.1:1/",
            },
        },
    );
    assert.match(stdout, /minio_client=object$/);
});
