/**
 * webhook-oneshot.ts — 1Shot operation-status webhook receiver.
 *
 * A tiny HTTP server (node's built-in `http` — no Express/Bun dependency to add)
 * exposing a single endpoint:
 *
 *     POST /webhook/oneshot
 *
 * 1Shot POSTs operation-status updates here (set as `destinationUrl` on submit).
 * We:
 *   1. verify the signature header against ONESHOT_WEBHOOK_SECRET (401 on mismatch),
 *   2. append the payload + a receive timestamp to out/oneshot-events.log,
 *   3. respond 200.
 *
 * SPRINT 2 SCOPE: log only. Sprint 3+ routes these events into the existing
 * monitor → Discord pipeline.
 *
 * The request handler is exported (`handleWebhook`) so it can be unit-tested
 * without binding a socket; `startServer()` / the bottom `main` block only run
 * when the file is invoked directly.
 *
 * Run:  npm run webhook-oneshot         (PORT defaults to 8388)
 */

import {createServer, type IncomingMessage, type ServerResponse} from "node:http";
import {appendFileSync, mkdirSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {verifyWebhookSignature, DEFAULT_WEBHOOK_SIG_HEADER, type OneshotWebhookPayload} from "./lib/oneshot.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const WEBHOOK_PATH = "/webhook/oneshot";

/** Where received events are appended (git-ignored; out/* is never committed). */
export function eventsLogPath(): string {
    return join(__dirname, "out", "oneshot-events.log");
}

export type WebhookResult = {
    status: number;
    body: string;
    /** The parsed payload, when accepted — exposed for tests. */
    payload?: OneshotWebhookPayload;
};

/**
 * Pure handler: given the raw request body + the signature header value, decide
 * the response and (on success) append the event to the log. `appendImpl` is
 * injectable so tests can assert what would be written without touching disk.
 */
export function handleWebhook(
    rawBody: string,
    signatureHeader: string | undefined | null,
    opts: {secret?: string; nowIso?: string; appendImpl?: (line: string) => void} = {},
): WebhookResult {
    const secret = opts.secret ?? process.env.ONESHOT_WEBHOOK_SECRET ?? "";
    if (!secret) {
        return {status: 500, body: JSON.stringify({error: "ONESHOT_WEBHOOK_SECRET not configured"})};
    }
    if (!verifyWebhookSignature(rawBody, signatureHeader, secret)) {
        return {status: 401, body: JSON.stringify({error: "invalid signature"})};
    }
    let payload: OneshotWebhookPayload;
    try {
        payload = JSON.parse(rawBody) as OneshotWebhookPayload;
    } catch {
        return {status: 400, body: JSON.stringify({error: "invalid JSON body"})};
    }
    const receivedAt = opts.nowIso ?? new Date().toISOString();
    const line = JSON.stringify({receivedAt, ...payload}) + "\n";
    const append = opts.appendImpl ?? defaultAppend;
    append(line);
    return {status: 200, body: JSON.stringify({ok: true, taskId: payload.taskId}), payload};
}

function defaultAppend(line: string): void {
    const path = eventsLogPath();
    mkdirSync(dirname(path), {recursive: true});
    appendFileSync(path, line);
}

/** Read a full request body as a UTF-8 string (with a sane size cap). */
function readBody(req: IncomingMessage, maxBytes = 1_000_000): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (c: Buffer) => {
            size += c.length;
            if (size > maxBytes) {
                reject(new Error("body too large"));
                req.destroy();
                return;
            }
            chunks.push(c);
        });
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", reject);
    });
}

async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST" || req.url !== WEBHOOK_PATH) {
        res.writeHead(404, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "not found"}));
        return;
    }
    const sigHeaderName = (process.env.ONESHOT_WEBHOOK_SIG_HEADER ?? DEFAULT_WEBHOOK_SIG_HEADER).toLowerCase();
    try {
        const rawBody = await readBody(req);
        const sig = req.headers[sigHeaderName];
        const result = handleWebhook(rawBody, Array.isArray(sig) ? sig[0] : sig);
        if (result.status === 200 && result.payload) {
            console.log(`[${new Date().toISOString()}] ✓ webhook taskId=${result.payload.taskId} status=${result.payload.status}`);
        } else if (result.status !== 200) {
            console.warn(`[${new Date().toISOString()}] ✗ webhook ${result.status}: ${result.body}`);
        }
        res.writeHead(result.status, {"Content-Type": "application/json"});
        res.end(result.body);
    } catch (e) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: (e as Error).message}));
    }
}

export function startServer(port = Number(process.env.PORT ?? 8388)) {
    const server = createServer((req, res) => {
        void onRequest(req, res);
    });
    server.listen(port, () => {
        console.log(`cache. 1Shot webhook receiver listening on :${port}${WEBHOOK_PATH}`);
        console.log(`  events → ${eventsLogPath()}`);
        if (!process.env.ONESHOT_WEBHOOK_SECRET) {
            console.warn("  ⚠ ONESHOT_WEBHOOK_SECRET unset — all requests will 500 until configured.");
        }
    });
    return server;
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
    startServer();
}
