/**
 * Filename search on Typesense. MongoDB stays the source of truth: writes that change
 * what is searchable flag the row (withSearchTouch), and the syncer on the web pods
 * copies flagged rows to the collection. Every run also makes sure the collection
 * exists; creating it queues every searchable upload, which is the backfill and the
 * rebuild path.
 */
import { serverLog } from "../logger.js";
import { TYPESENSE_API_KEY, TYPESENSE_URL } from "../const.js";
import * as U from "./util.js";
import { RECONCILE_MS } from "./reconcile.js";
import {
    SEARCHABLE_FILTER, SEARCH_COLLECTION, SEARCH_DELETE_CHUNK, SEARCH_MODES, SEARCH_SCHEMA, SEARCH_SYNC_BATCH,
    ackOps, importFailures, planSync, toSearchDoc, withSearchTouch,
    type IndexedDoc, type SearchParams,
} from "./searchQuery.js";

export class SearchUnavailable extends Error {}

export const searchEnabled = (): boolean => !!(TYPESENSE_URL && TYPESENSE_API_KEY);

interface TsRequest { query?: Record<string, string>; body?: string; contentType?: string; timeoutMs: number }

async function ts(method: string, path: string, { query, body, contentType, timeoutMs }: TsRequest): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = { "X-TYPESENSE-API-KEY": TYPESENSE_API_KEY };
    if (body !== undefined && contentType) headers["Content-Type"] = contentType;
    const qs = query ? "?" + new URLSearchParams(query) : "";
    const res = await fetch(TYPESENSE_URL + path + qs, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, text: await res.text() };
}

function describe(r: { status: number; text: string }): string {
    return `HTTP ${r.status}: ${r.text.slice(0, 200)}`;
}

interface SearchHit { document: { id: string }; highlight?: { filename?: { matched_tokens?: string[] } } }

function isSearchReply(v: unknown): v is { found: number; hits: SearchHit[] } {
    if (!v || typeof v !== "object" || !("found" in v) || !("hits" in v)) return false;
    return typeof v.found === "number" && Array.isArray(v.hits)
        && v.hits.every(h => typeof h?.document?.id === "string");
}

export async function searchUploads(p: SearchParams): Promise<{ ids: string[]; matched: Record<string, string[]>; hasMore: boolean }> {
    let reply: unknown;
    try {
        const r = await ts("GET", `/collections/${SEARCH_COLLECTION}/documents/search`, { query: SEARCH_MODES[p.mode](p), timeoutMs: 2000 });
        if (r.status !== 200) throw new Error(describe(r));
        reply = JSON.parse(r.text);
    } catch (e) {
        throw new SearchUnavailable((e as Error).message);
    }
    if (!isSearchReply(reply)) throw new SearchUnavailable("unexpected search reply");
    const ids: string[] = [];
    const matched: Record<string, string[]> = {};
    for (const h of reply.hits) {
        ids.push(h.document.id);
        const tokens = h.highlight?.filename?.matched_tokens;
        matched[h.document.id] = Array.isArray(tokens) ? tokens.filter(t => typeof t === "string") : [];
    }
    return { ids, matched, hasMore: reply.found > (p.page + 1) * p.limit };
}

async function ensureCollection(): Promise<void> {
    const got = await ts("GET", `/collections/${SEARCH_COLLECTION}`, { timeoutMs: 10_000 });
    if (got.status === 200) return;
    if (got.status !== 404) throw new Error(`collection check failed: ${describe(got)}`);
    const created = await ts("POST", "/collections", { body: JSON.stringify(SEARCH_SCHEMA), contentType: "application/json", timeoutMs: 10_000 });
    if (created.status === 409) return; // another pod created it
    if (created.status < 200 || created.status >= 300) throw new Error(`collection create failed: ${describe(created)}`);
    const queued = await U.query.index.updateMany(SEARCHABLE_FILTER, withSearchTouch({}));
    serverLog(`Search sync: created ${SEARCH_COLLECTION}, queued ${queued.modifiedCount} uploads`);
}

async function deleteDocs(ids: string[]): Promise<void> {
    for (let i = 0; i < ids.length; i += SEARCH_DELETE_CHUNK) {
        const chunk = ids.slice(i, i + SEARCH_DELETE_CHUNK);
        const r = await ts("DELETE", `/collections/${SEARCH_COLLECTION}/documents`, { query: { filter_by: `id:[${chunk.join(",")}]` }, timeoutMs: 10_000 });
        if (r.status !== 200) throw new Error(`delete failed: ${describe(r)}`);
    }
}

async function syncOnce(): Promise<{ total: number; indexed: number; removed: number }> {
    const docs: IndexedDoc[] = await U.query.index.find(
        { searchPending: true },
        { projection: { filename: 1, keyid: 1, uploaddate: 1, mimetype: 1, modifiers: 1, searchRev: 1 } },
    ).limit(SEARCH_SYNC_BATCH).toArray();
    if (docs.length === 0) return { total: 0, indexed: 0, removed: 0 };

    const { upserts, deleteIds } = planSync(docs);
    if (upserts.length > 0) {
        const r = await ts("POST", `/collections/${SEARCH_COLLECTION}/documents/import`, {
            query: { action: "upsert" },
            body: upserts.map(d => JSON.stringify(toSearchDoc(d))).join("\n"),
            contentType: "text/plain",
            timeoutMs: 60_000,
        });
        if (r.status !== 200) throw new Error(`import failed: ${describe(r)}`);
        // A rejected row is acknowledged like the others so it cannot block the queue.
        for (const f of importFailures(r.text, upserts.map(d => d._id))) {
            serverLog(`Search sync: ${f.id} rejected: ${f.error}`);
        }
    }
    await deleteDocs(deleteIds);
    await U.query.index.bulkWrite(ackOps(docs), { ordered: false });
    return { total: docs.length, indexed: upserts.length, removed: deleteIds.length };
}

let started = false;
let running = false;
let again = false;
let indexEnsured = false;

async function run(): Promise<void> {
    if (running) { again = true; return; }
    running = true;
    try {
        if (!indexEnsured) {
            indexEnsured = true;
            try {
                await U.query.index.createIndex({ searchPending: 1 }, { partialFilterExpression: { searchPending: true } });
            } catch (e) {
                serverLog(`Search sync: createIndex failed (continuing without it): ${(e as Error).message}`);
            }
        }
        // One cheap GET per run; it also notices a lost collection when nothing is pending.
        await ensureCollection();
        let indexed = 0, removed = 0, total: number;
        do {
            again = false;
            const r = await syncOnce();
            total = r.total; indexed += r.indexed; removed += r.removed;
        } while (total === SEARCH_SYNC_BATCH || again);
        if (indexed + removed > 0) serverLog(`Search sync: ${indexed} indexed, ${removed} removed`);
    } catch (e) {
        // Nothing was acknowledged, so the next run retries.
        serverLog(`Search sync: tick failed: ${(e as Error).message}`);
    } finally {
        running = false;
    }
}

export function startSearchSync(): void {
    if (!searchEnabled()) return;
    started = true;
    void run();
    setInterval(() => void run(), RECONCILE_MS);
}

export function kickSearchSync(): void {
    if (!started) return;
    setTimeout(() => void run(), 0);
}

// Read-repair from the result guard: rows that are no longer searchable are synced
// again, and index entries without a row are removed. Never throws.
export async function repairSearchIndex(staleIds: string[], missingIds: string[]): Promise<void> {
    try {
        if (staleIds.length > 0) {
            await U.query.index.updateMany({ _id: { $in: staleIds } }, withSearchTouch({}));
            kickSearchSync();
        }
        if (missingIds.length > 0) await deleteDocs(missingIds);
    } catch (e) {
        serverLog(`Search sync: repair failed: ${(e as Error).message}`);
    }
}
