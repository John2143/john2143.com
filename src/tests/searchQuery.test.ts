import assert from "node:assert/strict";
import { test } from "node:test";
import {
    SEARCH_MODES, SEARCH_PAGE_SIZE, SUGGEST_SIZE, ackOps, importFailures, isSearchable, parseSearchParams,
    planSync, toSearchDoc, withSearchTouch, type IndexedDoc, type SearchParams,
} from "../juush/searchQuery.js";

const visible: IndexedDoc = { _id: "abc_1-X", filename: "holiday.png", keyid: 1, uploaddate: new Date(1_700_000_000_500), mimetype: "image/png", modifiers: {} };

test("isSearchable: only visible, non-deleted, named uploads with a clean id", () => {
    assert.equal(isSearchable(visible), true);
    assert.equal(isSearchable({ ...visible, modifiers: undefined }), true);
    assert.equal(isSearchable({ ...visible, modifiers: { hidden: true } }), false);
    // The gallery treats any value of modifiers.hidden as hidden.
    assert.equal(isSearchable({ ...visible, modifiers: { hidden: false } }), false);
    assert.equal(isSearchable({ ...visible, mimetype: "deleted" }), false);
    assert.equal(isSearchable({ ...visible, filename: "" }), false);
    assert.equal(isSearchable({ ...visible, filename: undefined }), false);
    assert.equal(isSearchable({ ...visible, _id: "a,b" }), false);
    assert.equal(isSearchable({ ...visible, _id: "x".repeat(65) }), false);
});

test("toSearchDoc: seconds timestamp, owner only when it is a user id", () => {
    assert.deepEqual(toSearchDoc(visible), { id: "abc_1-X", filename: "holiday.png", owner: 1, uploaded: 1_700_000_000 });
    assert.deepEqual(toSearchDoc({ ...visible, keyid: null }), { id: "abc_1-X", filename: "holiday.png", uploaded: 1_700_000_000 });
    assert.equal(toSearchDoc({ ...visible, uploaddate: undefined }).uploaded, 0);
});

test("withSearchTouch: merges into $set/$inc and keeps other operators", () => {
    assert.deepEqual(withSearchTouch({}), { $inc: { searchRev: 1 }, $set: { searchPending: true } });
    assert.deepEqual(
        withSearchTouch({ $set: { filename: "a" }, $inc: { downloads: 1 }, $unset: { "modifiers.hidden": 1 } }),
        { $set: { filename: "a", searchPending: true }, $inc: { downloads: 1, searchRev: 1 }, $unset: { "modifiers.hidden": 1 } },
    );
});

test("parseSearchParams: errors", () => {
    assert.deepEqual(parseSearchParams({}, "search"), { error: "q must be 1-100 characters" });
    assert.deepEqual(parseSearchParams({ q: "   " }, "search"), { error: "q must be 1-100 characters" });
    assert.deepEqual(parseSearchParams({ q: "a".repeat(101) }, "search"), { error: "q must be 1-100 characters" });
    assert.deepEqual(parseSearchParams({ q: "*" }, "search"), { error: "q must contain a letter or digit" });
    assert.deepEqual(parseSearchParams({ q: "a", owner: "x" }, "search"), { error: "owner must be a user id" });
    assert.deepEqual(parseSearchParams({ q: "a", owner: "-1" }, "search"), { error: "owner must be a user id" });
    assert.deepEqual(parseSearchParams({ q: "a", page: "40" }, "search"), { error: "page must be 0-39" });
    assert.deepEqual(parseSearchParams({ q: "a", page: "-1" }, "search"), { error: "page must be 0-39" });
    assert.deepEqual(parseSearchParams({ q: "a", mode: "vector" }, "search"), { error: "unknown search mode" });
});

test("parseSearchParams: values", () => {
    assert.deepEqual(parseSearchParams({ q: "  holi ", owner: "2", page: "3", mode: "filename" }, "search"),
        { mode: "filename", q: "holi", owner: 2, page: 3, limit: SEARCH_PAGE_SIZE });
    assert.deepEqual(parseSearchParams({ q: "é" }, "search"), { mode: "filename", q: "é", owner: undefined, page: 0, limit: SEARCH_PAGE_SIZE });
    // Suggestions are always the first page.
    assert.deepEqual(parseSearchParams({ q: "holi", page: "5" }, "suggest"), { mode: "filename", q: "holi", owner: undefined, page: 0, limit: SUGGEST_SIZE });
    assert.equal(SUGGEST_SIZE, 8);
});

test("SEARCH_MODES.filename: 1-based page, owner filter only when asked", () => {
    const p: SearchParams = { mode: "filename", q: "holi", page: 0, limit: 25 };
    const base = SEARCH_MODES.filename(p);
    assert.equal(base.page, "1");
    assert.equal(base.per_page, "25");
    assert.equal(base.infix, "always");
    assert.equal(base.query_by, "filename");
    assert.equal("filter_by" in base, false);
    const scoped = SEARCH_MODES.filename({ ...p, page: 2, owner: 7 });
    assert.equal(scoped.page, "3");
    assert.equal(scoped.filter_by, "owner:=7");
});

test("planSync: upserts the searchable, deletes the rest with indexable ids", () => {
    const { upserts, deleteIds } = planSync([
        visible,
        { ...visible, _id: "hid", modifiers: { hidden: true } },
        { ...visible, _id: "del", mimetype: "deleted" },
        { ...visible, _id: "bad id" },
    ]);
    assert.deepEqual(upserts.map(d => d._id), ["abc_1-X"]);
    assert.deepEqual(deleteIds, ["hid", "del"]);
});

test("ackOps: clear when unchanged, re-flag when changed", () => {
    const ops = ackOps([{ ...visible, searchRev: 4 }, { ...visible, _id: "old" }]);
    assert.equal(ops.length, 4);
    assert.deepEqual(ops[0], { updateOne: { filter: { _id: "abc_1-X", searchRev: 4 }, update: { $unset: { searchPending: "" } } } });
    assert.deepEqual(ops[1], { updateOne: { filter: { _id: "abc_1-X", searchRev: { $ne: 4 } }, update: { $set: { searchPending: true } } } });
    // A row flagged before searchRev existed matches on null (missing field).
    assert.deepEqual(ops[2].updateOne.filter, { _id: "old", searchRev: null });
    assert.deepEqual(ops[3].updateOne.filter, { _id: "old", searchRev: { $ne: null } });
});

test("importFailures: maps failing lines to ids", () => {
    const body = ['{"success":true}', '{"success":false,"error":"Field `uploaded` must be an int64."}', "garbage"].join("\n");
    assert.deepEqual(importFailures(body, ["a", "b", "c"]), [
        { id: "b", error: "Field `uploaded` must be an int64." },
        { id: "c", error: "unparseable reply: garbage" },
    ]);
    assert.deepEqual(importFailures('{"success":true}', ["a"]), []);
});
