/**
 * Filename search: what may be indexed, the Typesense query per mode, and the sync
 * bookkeeping. No imports, so the unit tests can load it without util.ts's MongoClient.
 */

// A schema change is a new collection name; the syncer creates and fills it.
export const SEARCH_COLLECTION = "juush_uploads_v1";
export const SEARCH_SCHEMA = {
    name: SEARCH_COLLECTION,
    fields: [
        { name: "filename", type: "string", infix: true },
        { name: "owner", type: "int64", optional: true },
        { name: "uploaded", type: "int64" },
    ],
    default_sorting_field: "uploaded",
    // The default tokenizer drops these without splitting, so `a_b` would be one token.
    token_separators: ["-", "_", ".", "(", ")", "[", "]"],
};
export const SEARCH_SYNC_BATCH = 500;
export const SEARCH_DELETE_CHUNK = 50;
export const SEARCH_PAGE_SIZE = 25;
export const SUGGEST_SIZE = 8;
export const SEARCH_MAX_PAGE = 39;

export type SearchMode = "filename";
export type SearchKind = "search" | "suggest";
export interface SearchParams { mode: SearchMode; q: string; owner?: number; page: number; limit: number }
// A MongoDB update document: operator -> { field: value }.
export type UpdateDoc = Record<string, Record<string, unknown>>;
export interface AckOp {
    updateOne: { filter: Record<string, unknown>; update: UpdateDoc };
}
export interface IndexedDoc {
    _id: string; filename?: string; keyid?: number | null; uploaddate?: Date;
    mimetype?: string; modifiers?: { hidden?: boolean }; searchRev?: number;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Every upload that may be in the index (the backfill query).
export const SEARCHABLE_FILTER = { "modifiers.hidden": { $exists: false }, mimetype: { $ne: "deleted" } };

// The one definition of "may be in the index"; the syncer and the result guard both use it.
export function isSearchable(doc: IndexedDoc): boolean {
    return doc.mimetype !== "deleted"
        && doc.modifiers?.hidden === undefined
        && typeof doc.filename === "string" && doc.filename.length > 0
        && ID_RE.test(doc._id);
}

export function toSearchDoc(doc: IndexedDoc): { id: string; filename: string; owner?: number; uploaded: number } {
    return {
        id: doc._id,
        filename: doc.filename as string,
        ...(Number.isSafeInteger(doc.keyid) ? { owner: doc.keyid as number } : {}),
        uploaded: Math.floor((doc.uploaddate?.getTime() ?? 0) / 1000),
    };
}

// Marks a row for the syncer in the same single-document update that changes it.
export function withSearchTouch(update: UpdateDoc): UpdateDoc {
    return {
        ...update,
        $inc: { ...update.$inc, searchRev: 1 },
        $set: { ...update.$set, searchPending: true },
    };
}

export function parseSearchParams(
    raw: { q?: string; owner?: string; page?: string; mode?: string },
    kind: SearchKind,
): SearchParams | { error: string } {
    const q = (raw.q ?? "").trim();
    if (q.length < 1 || q.length > 100) return { error: "q must be 1-100 characters" };
    // Also rules out Typesense's match-all `*`.
    if (!/[\p{L}\p{N}]/u.test(q)) return { error: "q must contain a letter or digit" };
    let owner: number | undefined;
    if (raw.owner !== undefined) {
        if (!/^\d{1,15}$/.test(raw.owner)) return { error: "owner must be a user id" };
        owner = Number(raw.owner);
    }
    let page = 0;
    if (raw.page !== undefined) {
        if (!/^\d{1,2}$/.test(raw.page) || Number(raw.page) > SEARCH_MAX_PAGE) return { error: "page must be 0-39" };
        page = Number(raw.page);
    }
    if (raw.mode !== undefined && raw.mode !== "filename") return { error: "unknown search mode" };
    if (kind === "suggest") return { mode: "filename", q, owner, page: 0, limit: SUGGEST_SIZE };
    return { mode: "filename", q, owner, page, limit: SEARCH_PAGE_SIZE };
}

// Typesense search parameters per mode. A vector or hybrid mode is a new entry here
// and a new field in a new collection.
export const SEARCH_MODES: Record<SearchMode, (p: SearchParams) => Record<string, string>> = {
    filename: (p) => ({
        q: p.q, query_by: "filename", prefix: "true", infix: "always",
        num_typos: "1", min_len_1typo: "5",
        enable_typos_for_numerical_tokens: "false",
        enable_typos_for_alpha_numerical_tokens: "false",
        drop_tokens_threshold: "0",
        sort_by: "_text_match:desc,uploaded:desc",
        per_page: String(p.limit), page: String(p.page + 1),
        include_fields: "id", highlight_fields: "filename", enable_highlight_v1: "false",
        search_cutoff_ms: "500",
        ...(p.owner !== undefined ? { filter_by: `owner:=${p.owner}` } : {}),
    }),
};

export function planSync(docs: IndexedDoc[]): { upserts: IndexedDoc[]; deleteIds: string[] } {
    const upserts: IndexedDoc[] = [];
    const deleteIds: string[] = [];
    for (const doc of docs) {
        if (isSearchable(doc)) upserts.push(doc);
        // An id that fails the pattern was never indexed.
        else if (ID_RE.test(doc._id)) deleteIds.push(doc._id);
    }
    return { upserts, deleteIds };
}

// Clears the flag only if the row is unchanged since it was read; a row changed in the
// meantime is flagged again, even if another pod's syncer already cleared it.
export function ackOps(docs: IndexedDoc[]): AckOp[] {
    return docs.flatMap(doc => {
        const rev = doc.searchRev ?? null;
        return [
            { updateOne: { filter: { _id: doc._id, searchRev: rev }, update: { $unset: { searchPending: "" } } } },
            { updateOne: { filter: { _id: doc._id, searchRev: { $ne: rev } }, update: { $set: { searchPending: true } } } },
        ];
    });
}

// The import endpoint answers 200 with one JSON line per document.
export function importFailures(body: string, ids: string[]): { id: string; error: string }[] {
    const failures: { id: string; error: string }[] = [];
    body.split("\n").forEach((line, i) => {
        if (i >= ids.length) return;
        let result: unknown;
        try { result = JSON.parse(line); } catch { result = { error: `unparseable reply: ${line}` }; }
        const r = (result && typeof result === "object" ? result : {}) as { success?: unknown; error?: unknown };
        if (r.success !== true) failures.push({ id: ids[i], error: String(r.error ?? "unknown error") });
    });
    return failures;
}
