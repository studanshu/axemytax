import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { listDrafts, projectDraftList, saveDraft } from "../src/api/llpDraft.ts";
import {
  createSaveUploadCoordinator, ensurePartnerSavedBeforeUpload, restoreEdits,
} from "../src/api/llpDraftEdits.ts";
import {
  identitySlots, panField, partnerFields, partnerReviewFields,
} from "../src/assets/data/LLPApplication/staging.ts";

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const record = (value, sourceName = "manual") => ({ value, source: sourceName, revision: 1 });
const uuid = (n) => `123e4567-e89b-42d3-a456-42661417400${n}`;

// Upload section visibility: every partner card, whatever its state.
test("identity documents render on every partner card, not only saved designated partners", () => {
  const editor = source("src/pages/LLPApplication/DraftEditor.tsx");
  // The designated/saved gate that hid the section is gone entirely.
  assert.doesNotMatch(editor, /canUpload/);
  assert.doesNotMatch(editor, /hasSlots/);
  // Slots render inside the partner map with no role/saved condition, and
  // review renders for every partner too.
  assert.match(editor, /identitySlots\.map\(\(slot\) => \(/);
  assert.match(editor, /<IdentityUpload user=\{user\} draftId=\{id\} partnerId=\{partner\.id\}/);
  assert.match(editor, /\{reviewing && \(\s*<IdentityReview/);
  assert.doesNotMatch(editor, /hidden=\{reviewing &&/);
  // A just-added partner is part of the rendered partners list (pending
  // add with empty saved fields), so its card — documents included —
  // exists before any save.
  assert.match(editor, /change\.op === "add" && !draftPartnerIds\.has\(change\.id\) \? \[\{ id: change\.id, fields: \{\} \}\]/);
  // Role is not consulted for document visibility: changing role no
  // longer clears document selections either.
  assert.doesNotMatch(editor, /value !== "designatedPartner" \? \{\}/);
  // Unsaved partners do not fetch slot status (the backend does not know
  // them yet); the slot still offers choose/upload.
  const upload = source("src/pages/LLPApplication/IdentityUpload.tsx");
  assert.match(upload, /enabled: savedPartner && !uploading/);
  assert.match(upload, /savedPartner && \(!current \|\| status\.isError\)/);
  const review = source("src/pages/LLPApplication/IdentityReview.tsx");
  assert.match(review, /enabled: savedPartner/);
  assert.match(review, /copy\.reviewNoDocuments/);
});

test("each partner gets all four typed document slots", () => {
  assert.deepEqual(identitySlots.map((slot) => slot.type),
    ["pan", "masked-aadhaar", "epic", "passport"]);
});

// Manual PAN removed; PAN is document-derived and read-only.
test("partner inputs ask name, father's name, DOB and capital — never manual PAN", () => {
  assert.deepEqual(partnerFields.map((field) => field.key),
    ["name", "fatherName", "dateOfBirth", "capitalContribution"]);
  assert.equal(panField.key, "panNumber");
  // Review still covers PAN so document suggestions/conflicts/confirm work.
  assert.deepEqual(partnerReviewFields.map((field) => field.key),
    ["name", "fatherName", "dateOfBirth", "panNumber"]);
  const editor = source("src/pages/LLPApplication/DraftEditor.tsx");
  // Read-only PAN display only when a value exists (saved or selected).
  assert.match(editor, /panValue \? \(/);
  assert.match(editor, /label=\{panField\.label\} value=\{panValue\} disabled/);
  assert.match(editor, /copy\.panFromDocument/);
  const review = source("src/pages/LLPApplication/IdentityReview.tsx");
  assert.match(review, /partnerReviewFields\.flatMap/);
});

test("a retained manual PAN edit never enters the save payload; PAN acceptance does", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ revision: 2 }));
  const user = { getIdToken: async () => "token" };
  const draft = {
    id: "app", revision: 1, fields: {},
    partners: [{ id: "p1", fields: { panNumber: record("ABCDE1234F", "confirmed") } }],
  };
  await saveDraft(user, draft, {
    fields: {},
    partners: [
      { id: "p1", op: "edit", fields: { panNumber: "ZZZZZ9999Z", name: "New Name" } },
      { id: "p2", op: "add", fields: { role: "partner", panNumber: "ZZZZZ9999Z", name: "Added" } },
      {
        id: "p3", op: "edit", fields: {},
        identityAcceptances: {
          panNumber: { type: "pan", jobId: "job-1", sequence: 1, value: "ABCDE1234F" },
        },
      },
    ],
  });
  const payload = JSON.parse(fetch.mock.calls[0].arguments[1].body);
  assert.deepEqual(payload.partners[0].fields, { name: "New Name" });
  assert.deepEqual(payload.partners[1].fields, { role: "partner", name: "Added" });
  assert.deepEqual(payload.partners[2].identityAcceptances,
    { panNumber: { type: "pan", jobId: "job-1", sequence: 1 } });
  assert.doesNotMatch(JSON.stringify(payload), /ZZZZZ9999Z/);
});

// Silent save before first upload: sequence, failure, concurrency.
test("auto-save runs before the first upload only for unsaved partners", async () => {
  const order = [];
  const save = async () => { order.push("save"); return true; };
  const upload = async (partnerId) => {
    const ready = await ensurePartnerSavedBeforeUpload({
      partnerId, savedPartnerIds: ["saved-1"], save,
    });
    if (ready) order.push(`upload:${partnerId}`);
    return ready;
  };
  assert.equal(await upload("saved-1"), true);
  assert.deepEqual(order, ["upload:saved-1"]); // no save for a saved partner
  assert.equal(await upload("new-1"), true);
  assert.deepEqual(order, ["upload:saved-1", "save", "upload:new-1"]);
});

test("a failed silent save aborts the upload and releases the gate for retry", async () => {
  const coordinator = createSaveUploadCoordinator();
  let attempts = 0;
  const order = [];
  const tryUpload = async () => {
    const ready = await ensurePartnerSavedBeforeUpload({
      partnerId: "new-1",
      savedPartnerIds: [],
      save: () => coordinator.runSave(async () => {
        attempts += 1;
        order.push(`save:${attempts}`);
        return attempts > 1; // first save fails, retry succeeds
      }),
    });
    if (ready) order.push("upload");
    return ready;
  };
  assert.equal(await tryUpload(), false);
  assert.deepEqual(order, ["save:1"]); // upload never started
  assert.equal(coordinator.saveBusy, false);
  assert.equal(await tryUpload(), true);
  assert.deepEqual(order, ["save:1", "save:2", "upload"]);
});

test("concurrent slot uploads join one silent save, never parallel PATCHes", async () => {
  const coordinator = createSaveUploadCoordinator();
  let saves = 0;
  let release;
  const save = () => coordinator.runSave(async () => {
    saves += 1;
    await new Promise((resolve) => { release = resolve; });
    return true;
  });
  const first = ensurePartnerSavedBeforeUpload(
    { partnerId: "new-1", savedPartnerIds: [], save });
  const second = ensurePartnerSavedBeforeUpload(
    { partnerId: "new-1", savedPartnerIds: [], save });
  const third = ensurePartnerSavedBeforeUpload(
    { partnerId: "new-2", savedPartnerIds: [], save });
  release();
  assert.deepEqual(await Promise.all([first, second, third]), [true, true, true]);
  assert.equal(saves, 1);
});

test("editor wiring: silent save shares the manual save path and surfaces failure", () => {
  const editor = source("src/pages/LLPApplication/DraftEditor.tsx");
  // One performSave for Save button (not silent) and auto-save (silent),
  // both through the shared save/upload coordinator.
  assert.match(editor, /coordinatorRef\.current\.runSave\(\s*\(\) => performSave\(retainedRef\.current\.edits, false\)\)/);
  assert.match(editor, /performSave\(retainedRef\.current\.edits, true\)/);
  // Upload execution runs inside the same coordinator, so a save and a
  // PUT never overlap in either order (B2), and the editor verifies the
  // partner actually landed in the draft after the silent save.
  assert.match(editor, /coordinatorRef\.current\.runUpload\(task\)/);
  assert.match(editor, /draftRef\.current\?\.partners\.some/);
  assert.match(editor, /copy\.autoSaveFailed/);
  // The slot aborts on a failed silent save and keeps the chosen file.
  const upload = source("src/pages/LLPApplication/IdentityUpload.tsx");
  assert.match(upload, /if \(!\(await onBeforeUpload\(\)\)\) \{/);
  assert.match(upload, /setError\(copy\.autoSaveFailed\)/);
  // After the silent save the slot reads its sequence from the backend
  // before uploading (an unsaved partner had no status to read).
  assert.match(upload, /slotStatus = await getSlot\(user, slot\)/);
  // Same-tick double click cannot start two sends for one slot.
  assert.match(upload, /sendingRef\.current/);
});

test("auto-save adoption preserves retained-edits conflict protection (B3)", () => {
  // The silent save adopts the fresh draft as the retained base with
  // edits cleared, exactly like a manual save; edits made afterwards
  // against that base still three-way rebase on reopen.
  const editor = source("src/pages/LLPApplication/DraftEditor.tsx");
  assert.match(editor, /setRetained\(\{ edits: emptyEdits\(\), base: fresh \}\)/);
  const base = {
    id: "app", status: "draft", revision: 2, fields: {},
    partners: [{ id: "p1", generation: 0, fields: { name: record("Saved Name") } }],
  };
  const retained = {
    base,
    edits: { fields: {}, partners: [{ id: "p1", op: "edit", fields: { name: "Mine" } }] },
  };
  const fresh = {
    ...base, revision: 3,
    partners: [{ id: "p1", generation: 0, fields: { name: record("Newer Name") } }],
  };
  const restored = restoreEdits(fresh, retained);
  assert.deepEqual(restored.edits.partners, []);
  assert.equal(restored.conflicts.length, 1);
  assert.equal(restored.conflicts[0].pendingValue, "Mine");
});

// Saved-drafts list contract.
test("listDrafts calls the list endpoint with bounded limit and cursor", async (t) => {
  // Exact backend shape (axemytax-api PR #10): createdAt-desc order is
  // preserved as sent; a short page with a nextCursor is not the end.
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    applications: [
      {
        id: uuid(1), type: "llp-incorporation", status: "draft", revision: 4,
        createdAt: "2026-12-28T10:00:00.000Z", updatedAt: "2026-12-29T10:00:00.000Z",
        extra: "dropped",
      },
      {
        id: uuid(2), type: "llp-incorporation", status: "submitted", revision: 9,
        createdAt: "2026-12-27T10:00:00.000Z", updatedAt: 1767000000000,
      },
    ],
    nextCursor: "cursor-abc",
  }));
  const user = { getIdToken: async () => "token" };
  const page = await listDrafts(user, { limit: 500, cursor: "cursor-xyz" });
  const [path] = fetch.mock.calls[0].arguments;
  assert.equal(path, "/api/applications?limit=50&cursor=cursor-xyz");
  assert.deepEqual(page, {
    applications: [
      {
        id: uuid(1), type: "llp-incorporation", status: "draft", revision: 4,
        createdAt: "2026-12-28T10:00:00.000Z", updatedAt: "2026-12-29T10:00:00.000Z",
      },
      {
        id: uuid(2), type: "llp-incorporation", status: "submitted", revision: 9,
        createdAt: "2026-12-27T10:00:00.000Z",
        updatedAt: new Date(1767000000000).toISOString(),
      },
    ],
    nextCursor: "cursor-abc",
  });
  await listDrafts(user);
  assert.equal(fetch.mock.calls[1].arguments[0], "/api/applications?limit=20");
});

test("draft list projection is tolerant on shape, strict on identity", () => {
  // Empty list, null cursor, missing optional fields.
  assert.deepEqual(projectDraftList({ applications: [], nextCursor: null }),
    { applications: [] });
  // Short page (revoked entries filtered) still carries nextCursor.
  assert.deepEqual(
    projectDraftList({ applications: [{ id: uuid(3) }], nextCursor: "more" }),
    { applications: [{ id: uuid(3) }], nextCursor: "more" });
  assert.deepEqual(
    projectDraftList({ applications: [{ id: uuid(3), updatedAt: "not-a-date" }] }),
    { applications: [{ id: uuid(3) }] });
  for (const bad of [
    null,
    {},
    { applications: "nope" },
    { applications: [{ id: "not-a-uuid" }] },
    { applications: [{ id: uuid(1) }, { id: uuid(1) }] },
    { applications: [{ id: uuid(1), status: 42 }] },
    { applications: [{ id: uuid(1), revision: -1 }] },
    { applications: [], nextCursor: 42 },
    { applications: Array.from({ length: 101 }, (_, i) => ({ id: uuid(i % 10) })) },
  ]) {
    assert.throws(() => projectDraftList(bad), { status: 502 });
  }
});

test("homepage auto-loads saved drafts with resume, empty, loading and error states", () => {
  const index = source("src/pages/LLPApplication/index.tsx");
  const list = source("src/pages/LLPApplication/SavedDraftsList.tsx");
  assert.match(list, /listDrafts\(user\)/);
  assert.match(list, /copy\.loadingDrafts/);
  assert.match(list, /copy\.noDrafts/);
  assert.match(list, /copy\.draftsFailed/);
  assert.match(list, /copy\.retryDrafts/);
  assert.match(list, /onClick=\{\(\) => onOpen\(summary\.id\)\}/);
  assert.match(list, /copy\.lastUpdated\(new Date\(summary\.updatedAt\)\.toLocaleString\(\)\)/);
  assert.match(list, /listDrafts\(user, \{ cursor: nextCursor \}\)/);
  // Load-more is offered whenever nextCursor exists, even after a short
  // page, and a list 404 (unauthenticated per contract) maps to re-sign-in.
  // Load more renders whenever a cursor exists, independent of the
  // returned row count (empty page + cursor is not "no drafts").
  assert.match(list, /\{summaries !== undefined && nextCursor && \(/);
  assert.match(list, /summaries\.length === 0 && !nextCursor/);
  assert.match(list, /failure\.status === 404/);
  // The list loads only on the homepage, not while a draft is open (the
  // editor branch returns first, so returning remounts and refetches),
  // and the manual link/ID form remains as the secondary path below it.
  assert.match(index, /<SavedDraftsList user=\{user\} creating=\{creating\} onOpen=\{open\} \/>/);
  assert.ok(index.indexOf("<SavedDraftsList") < index.indexOf("copy.reopen"));
  assert.match(index, /copy\.draftLink/);
});
