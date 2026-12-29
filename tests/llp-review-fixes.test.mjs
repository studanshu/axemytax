import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  getDraft, getSlot, isAuthError, LlpApiError, projectDraft,
  projectSubmissionProblems, saveDraft, slotPollIntervalMs,
} from "../src/api/llpDraft.ts";
import {
  applyFieldEdit, hasUnsavedWork, partnerUploadBusy, rebaseEdits,
  saveBlockedByUploads, submitBlockedByUploads,
} from "../src/api/llpDraftEdits.ts";
import { anchorLeavesDraft, shouldBlockNavigation } from "../src/api/llpNavigationGuard.ts";

const record = (value, source = "manual") => ({ value, source, revision: 1 });
const draftWith = (fields, partners = []) => ({ fields, partners });
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// B1: SPA navigation guard decision table + wiring.
test("B1 anchor guard blocks only navigation away from the draft while unsaved", () => {
  const here = "https://example.test/llp-application#draft-1";
  assert.equal(anchorLeavesDraft(here, { href: "https://example.test/about" }), true);
  assert.equal(anchorLeavesDraft(here, { href: "https://example.test/llp-application#draft-2" }), true);
  assert.equal(anchorLeavesDraft(here, { href: here }), false);
  assert.equal(anchorLeavesDraft(here, { href: "https://other.test/x" }), true);
  assert.equal(anchorLeavesDraft(here, { href: "https://example.test/about", target: "_blank" }), false);
  assert.equal(shouldBlockNavigation(true, true), true);
  assert.equal(shouldBlockNavigation(false, true), false);
  const editor = source("src/pages/LLPApplication/DraftEditor.tsx");
  assert.match(editor, /addEventListener\("popstate"/);
  assert.match(editor, /addEventListener\("click", onClick, true\)/);
  assert.match(editor, /hasUnsavedWork\(edits, uploads\)/);
  assert.match(source("src/pages/LLPApplication/index.tsx"), /addEventListener\("hashchange"/);
});

// B2: upload registry predicates.
test("B2 unresolved uploads block submit/remove; save blocks while uploading or removing", () => {
  const uploading = { "partner-1:pan": "uploading" };
  const unresolved = { "partner-1:pan": "unresolved" };
  assert.equal(submitBlockedByUploads(uploading), true);
  assert.equal(submitBlockedByUploads(unresolved), true);
  assert.equal(submitBlockedByUploads({}), false);
  assert.equal(partnerUploadBusy(unresolved, "partner-1"), true);
  assert.equal(partnerUploadBusy(unresolved, "partner-2"), false);
  const edit = { fields: { proposedName: "X" }, partners: [] };
  const remove = { fields: {}, partners: [{ id: "partner-1", op: "remove" }] };
  assert.equal(saveBlockedByUploads(edit, uploading), true);
  assert.equal(saveBlockedByUploads(edit, unresolved), false);
  assert.equal(saveBlockedByUploads(remove, unresolved), true);
  assert.equal(hasUnsavedWork({ fields: {}, partners: [] }, unresolved), true);
  assert.match(source("src/pages/LLPApplication/IdentityUpload.tsx"), /onActivityChange\(activityKey/);
});

// B3: three-way rebase conflicts are explicit, never silent overwrites.
test("B3 same-field divergence conflicts and drops the pending edit from saveable edits", () => {
  const base = draftWith({ proposedName: record("Base LLP") });
  const latest = draftWith({ proposedName: record("Newer LLP") });
  const pending = { fields: { proposedName: "My LLP" }, partners: [] };
  const result = rebaseEdits(latest, pending, base);
  assert.deepEqual(result.edits, { fields: {}, partners: [] });
  assert.deepEqual(result.conflicts, [{
    kind: "field", partnerId: undefined, key: "proposedName",
    pendingValue: "My LLP", savedValue: "Newer LLP",
  }]);
  // No divergence since base: the pending edit survives.
  assert.deepEqual(rebaseEdits(base, pending, base).edits.fields, { proposedName: "My LLP" });
  assert.deepEqual(rebaseEdits(base, pending, base).conflicts, []);
  // Pending value already saved by the other writer: applied, not a conflict.
  const applied = rebaseEdits(draftWith({ proposedName: record("My LLP") }), pending, base);
  assert.deepEqual(applied.edits.fields, {});
  assert.deepEqual(applied.conflicts, []);
});

test("B3 pending remove conflicts when the partner changed since base", () => {
  const partner = (name) => ({ id: "p1", fields: { name: record(name) } });
  const pending = { fields: {}, partners: [{ id: "p1", op: "remove" }] };
  const changed = rebaseEdits(draftWith({}, [partner("Edited")]), pending, draftWith({}, [partner("Base")]));
  assert.deepEqual(changed.edits.partners, []);
  assert.deepEqual(changed.conflicts, [{ kind: "remove", partnerId: "p1" }]);
  const unchanged = rebaseEdits(draftWith({}, [partner("Base")]), pending, draftWith({}, [partner("Base")]));
  assert.deepEqual(unchanged.edits.partners, [{ id: "p1", op: "remove" }]);
  assert.deepEqual(unchanged.conflicts, []);
});

// M1: no-op edits never downgrade provenance, at edit time, rebase, or payload.
test("M1 restating a confirmed value is dropped everywhere", async (t) => {
  const saved = { name: record("Confirmed Name", "confirmed") };
  assert.deepEqual(applyFieldEdit({}, saved, "name", " Confirmed Name "), {});
  assert.deepEqual(applyFieldEdit({ name: "Other" }, saved, "name", "Confirmed Name"), {});
  assert.deepEqual(applyFieldEdit({}, saved, "name", "Different"), { name: "Different" });
  assert.deepEqual(applyFieldEdit({}, { panNumber: record("ABCDE1234F", "confirmed") },
    "panNumber", "abcde1234f"), {});
  const rebased = rebaseEdits(
    draftWith({}, [{ id: "p1", fields: saved }]),
    { fields: {}, partners: [{ id: "p1", op: "edit", fields: { name: "Confirmed Name" } }] },
    draftWith({}, [{ id: "p1", fields: saved }]),
  );
  assert.deepEqual(rebased.edits.partners, []);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ revision: 2 }));
  await saveDraft({ getIdToken: async () => "token" },
    { id: "app", revision: 1, fields: saved, partners: [{ id: "p1", fields: saved }] },
    { fields: { name: "Confirmed Name" },
      partners: [{ id: "p1", op: "edit", fields: { name: "Confirmed Name", fatherName: "New" } }] });
  assert.deepEqual(JSON.parse(fetch.mock.calls[0].arguments[1].body), {
    revision: 1, fields: {},
    partners: [{ id: "p1", op: "edit", fields: { fatherName: "New" } }],
  });
});

// B4: polling policy — active and transient-error polling with bounded backoff.
test("B4 slot polling continues past errors and slow jobs, honouring 429", () => {
  const poll = (over) => slotPollIntervalMs(
    { status: "processing", failureCount: 0, attempts: 0, ...over });
  assert.equal(poll({}), 5_000);
  assert.equal(poll({ attempts: 100 }), 30_000); // slow job: still polling, backed off
  assert.equal(poll({ status: "review" }), false);
  assert.equal(poll({ status: "failed" }), false);
  assert.equal(poll({ failureCount: 1, errorStatus: 500 }), 5_000);
  assert.equal(poll({ failureCount: 3, errorStatus: 500 }), 20_000);
  assert.equal(poll({ failureCount: 9, errorStatus: 503 }), 30_000);
  assert.equal(poll({ failureCount: 1, errorStatus: 429, retryAfter: 120 }), 120_000);
  assert.equal(poll({ failureCount: 1, errorStatus: 429 }), 60_000);
  assert.equal(poll({ failureCount: 1, errorStatus: 401 }), false);
  assert.match(source("src/pages/LLPApplication/IdentityReview.tsx"), /slotPollIntervalMs/);
  assert.doesNotMatch(source("src/pages/LLPApplication/IdentityUpload.tsx"), /pollWindow/);
});

// M3: draft projection validation and submission-problem projection.
test("M3 malformed draft payloads fail closed instead of white-screening", async (t) => {
  const id = "123e4567-e89b-42d3-a456-426614174000";
  const valid = {
    id, status: "draft", revision: 3, extra: "dropped",
    fields: { proposedName: record("Example LLP") },
    partners: [{ id: "p1", generation: 0, fields: { role: record("partner") } }],
  };
  const projected = projectDraft(valid, id);
  assert.equal(projected.extra, undefined);
  assert.equal(projected.partners[0].fields.role.value, "partner");
  for (const bad of [
    { ...valid, fields: [] },
    { ...valid, fields: { proposedName: { value: 42, source: "manual", revision: 1 } } },
    { ...valid, partners: [null] },
    { ...valid, partners: [{ id: "p1", generation: 0 }] },
    { ...valid, partners: [{ id: "p1", generation: 0, fields: {} }, { id: "p1", generation: 0, fields: {} }] },
    { ...valid, revision: -1 },
    { ...valid, submittedAt: "not-a-date" },
    { ...valid, id: "other" },
  ]) {
    assert.throws(() => projectDraft(bad, id), { status: 502 });
  }
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ...valid, partners: [{ id: "p1", generation: 0, fields: "broken" }] }));
  await assert.rejects(getDraft({ getIdToken: async () => "token" }, id), { status: 502 });
  assert.deepEqual(projectSubmissionProblems({
    missingFields: ["proposedName"], needsDesignatedPartners: true,
    incompletePartners: [{ id: "p1", missingFields: ["name"] }],
  }), {
    missingFields: ["proposedName"], needsDesignatedPartners: true,
    incompletePartners: [{ id: "p1", missingFields: ["name"] }],
  });
  assert.equal(projectSubmissionProblems({ missingFields: [42], incompletePartners: [] }), undefined);
  assert.equal(projectSubmissionProblems({ missingFields: [], incompletePartners: [{ id: 1 }] }), undefined);
  assert.match(source("src/pages/LLPApplication/index.tsx"), /DraftErrorBoundary/);
  assert.match(source("src/pages/LLPApplication/DraftEditor.tsx"), /unknownProblems/);
});

// M4: auth failures map to re-sign-in; marker cleared on sign-out.
test("M4 401/403 and token failure are auth errors; sign-out clears the pending marker", async (t) => {
  assert.equal(isAuthError(new LlpApiError(401, "x")), true);
  assert.equal(isAuthError(new LlpApiError(403, "x")), true);
  assert.equal(isAuthError(new LlpApiError(404, "x")), false);
  assert.equal(isAuthError(new Error("x")), false);
  const id = "123e4567-e89b-42d3-a456-426614174000";
  await assert.rejects(
    getDraft({ getIdToken: async () => { throw new Error("revoked"); } }, id),
    { status: 401, code: "session_expired" },
  );
  t.mock.method(globalThis, "fetch", async () => new Response(
    JSON.stringify({ error: "rate_limited" }),
    { status: 429, headers: { "Retry-After": "90", "Content-Type": "application/json" } },
  ));
  await assert.rejects(
    getSlot({ getIdToken: async () => "token" }, { draftId: id, partnerId: "p1", type: "pan" }),
    (failure) => failure.status === 429 && failure.retryAfterSeconds === 90,
  );
  const index = source("src/pages/LLPApplication/index.tsx");
  assert.match(index, /clearPendingDraft\(user\.uid\)/);
  assert.match(index, /clearPendingDraft\(previousUid\)/);
  assert.match(source("src/pages/LLPApplication/DraftEditor.tsx"), /copy\.signInAgain/);
});

// B3 recurrence (close/reopen): retained edits must never pair with a fresh
// revision without the same three-way rebase reload() runs. The retained
// record carries the base draft the edits were made against; every restore
// path (close/reopen, hash flip, draft switch A->B->A, remount) goes through
// restoreEdits, and a missing base fails closed instead of rebasing blind.
test("B3 close/reopen: stale retained edit conflicts, save payload excludes it", async (t) => {
  const { restoreEdits } = await import("../src/api/llpDraftEdits.ts");
  const base = { id: "app", status: "draft", revision: 1,
    fields: { proposedName: record("Base LLP"), mainObjects: record("Base objects") },
    partners: [] };
  // Unsaved edits made against revision 1, then the draft is closed: the
  // parent retains edits + base above the unmounted editor.
  const retained = { base, edits: {
    fields: { proposedName: "My LLP", mainObjects: "My objects" }, partners: [],
  } };
  // Another session saves a newer proposedName (revision 2); reopening loads it.
  const fresh = { ...base, revision: 2,
    fields: { proposedName: record("Newer LLP"), mainObjects: record("Base objects") } };
  const restored = restoreEdits(fresh, retained);
  assert.deepEqual(restored.conflicts, [{
    kind: "field", partnerId: undefined, key: "proposedName",
    pendingValue: "My LLP", savedValue: "Newer LLP",
  }]);
  // The non-diverged sibling edit survives; the stale one is not saveable.
  assert.deepEqual(restored.edits.fields, { mainObjects: "My objects" });
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ revision: 3 }));
  await saveDraft({ getIdToken: async () => "token" }, fresh, restored.edits);
  const payload = JSON.parse(fetch.mock.calls[0].arguments[1].body);
  assert.equal(payload.revision, 2);
  assert.deepEqual(payload.fields, { mainObjects: "My objects" });
  // No divergence since base: reopening restores the edits untouched.
  const clean = restoreEdits(base, retained);
  assert.deepEqual(clean.conflicts, []);
  assert.deepEqual(clean.edits.fields, retained.edits.fields);
});

test("B3 restore sibling paths: partner divergence, absent-in-base, missing base", async () => {
  const { restoreEdits } = await import("../src/api/llpDraftEdits.ts");
  const partner = (name) => ({ id: "p1", generation: 0, fields: { name: record(name) } });
  const base = draftWith({}, [partner("Base")]);
  // Partner field diverged while closed.
  const diverged = restoreEdits(draftWith({}, [partner("Newer")]), { base, edits: {
    fields: {}, partners: [{ id: "p1", op: "edit", fields: { name: "Mine" } }],
  } });
  assert.deepEqual(diverged.edits.partners, []);
  assert.deepEqual(diverged.conflicts, [{
    kind: "field", partnerId: "p1", key: "name", pendingValue: "Mine", savedValue: "Newer",
  }]);
  // Pending remove of a partner that changed while closed.
  const removed = restoreEdits(draftWith({}, [partner("Newer")]), { base, edits: {
    fields: {}, partners: [{ id: "p1", op: "remove" }],
  } });
  assert.deepEqual(removed.edits.partners, []);
  assert.deepEqual(removed.conflicts, [{ kind: "remove", partnerId: "p1" }]);
  // Partner absent from base (appeared after the edits were made): an edit or
  // remove aimed at it cannot be proven safe, so it conflicts, never applies.
  for (const change of [
    { id: "p1", op: "edit", fields: { name: "Mine" } },
    { id: "p1", op: "remove" },
    { id: "p1", op: "add", fields: { name: "Mine" } },
  ]) {
    const result = restoreEdits(draftWith({}, [partner("Newer")]),
      { base: draftWith({}), edits: { fields: {}, partners: [change] } });
    assert.deepEqual(result.edits.partners, [], change.op);
    assert.equal(result.conflicts.length, 1, change.op);
  }
  // A genuinely new partner add (not in the fresh draft) still restores.
  const added = restoreEdits(draftWith({}), { base: draftWith({}), edits: {
    fields: {}, partners: [{ id: "p9", op: "add", fields: { name: "New" } }],
  } });
  assert.deepEqual(added.edits.partners, [{ id: "p9", op: "add", fields: { name: "New" } }]);
  assert.deepEqual(added.conflicts, []);
  // Missing base fails closed: field/remove conflicts, acceptance re-review,
  // nothing saveable against the fresh revision.
  const noBase = restoreEdits(draftWith({ proposedName: record("Newer LLP") }, [partner("Newer")]), {
    edits: {
      fields: { proposedName: "My LLP" },
      partners: [
        { id: "p1", op: "remove" },
        { id: "p2", op: "edit", fields: {}, identityAcceptances: {
          name: { type: "pan", jobId: "job", sequence: 1, value: "Candidate" } } },
      ],
    },
  });
  assert.deepEqual(noBase.edits, { fields: {}, partners: [] });
  assert.equal(noBase.conflicts.length, 2);
  assert.equal(noBase.reviewAgain, true);
  // Draft switch A->B->A: each draft's retained record restores only against
  // its own base; B's edits never pair with A's fresh revision.
  const retainedById = {
    a: { base: draftWith({ proposedName: record("A base") }),
      edits: { fields: { proposedName: "A mine" }, partners: [] } },
    b: { base: draftWith({ proposedName: record("B base") }),
      edits: { fields: { proposedName: "B mine" }, partners: [] } },
  };
  const backToA = restoreEdits(draftWith({ proposedName: record("A newer") }), retainedById.a);
  assert.deepEqual(backToA.edits.fields, {});
  assert.equal(backToA.conflicts[0].pendingValue, "A mine");
  const backToB = restoreEdits(draftWith({ proposedName: record("B base") }), retainedById.b);
  assert.deepEqual(backToB.edits.fields, { proposedName: "B mine" });
  assert.deepEqual(backToB.conflicts, []);
});

test("B3 restore wiring: every fresh-draft pairing rebases retained edits", () => {
  const editor = source("src/pages/LLPApplication/DraftEditor.tsx");
  const index = source("src/pages/LLPApplication/index.tsx");
  // Parent retains edits together with their base, keyed by draft; the whole
  // retained map dies with the account (key=user.uid), so sign-out/in and
  // account switch A->B->A cannot resurrect another session's edits.
  assert.match(index, /retainedById/);
  assert.match(index, /key=\{user\.uid\}/);
  // setRetained identity is stable per draft, or the editor load effect
  // (which depends on it) would refetch on every render.
  assert.match(index, /const setRetained = useCallback\(/);
  // Initial load (close/reopen, hash flip, remount, draft switch) restores
  // through the same three-way rebase as reload, surfacing conflicts.
  assert.match(editor, /restoreEdits\(data,/);
  assert.match(editor, /setConflicts\(/);
  // Reload falls back to the retained base when the current draft was
  // cleared (denied), instead of rebasing without a base.
  assert.match(editor, /draft \?\? retained\.base/);
  // No blind pairing remains: the initial load must not set the fresh draft
  // while leaving retained edits untouched.
  assert.doesNotMatch(editor, /\(data\) => \{ if \(active\) setDraft\(data\); \}/);
});
