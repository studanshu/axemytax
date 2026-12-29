import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { projectDraft, projectDraftList } from "../src/api/llpDraft.ts";
import {
  createSaveUploadCoordinator, hasUnsavedWork, partnerUploadBusy,
  saveBlockedByUploads, submitBlockedByUploads,
} from "../src/api/llpDraftEdits.ts";

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const uuid = (n) => `123e4567-e89b-42d3-a456-42661417400${n}`;
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

/**
 * Overlap detector: a save and an upload execution must never be inside
 * their critical sections at the same time, in either order. Uploads
 * may overlap each other.
 */
function tracker() {
  const state = { saveActive: false, uploadsActive: 0, overlaps: [], order: [] };
  return {
    state,
    saveTask: (name, gate) => async () => {
      if (state.uploadsActive > 0) state.overlaps.push(`${name} during upload`);
      state.saveActive = true;
      state.order.push(`${name}:start`);
      await gate.promise;
      state.order.push(`${name}:end`);
      state.saveActive = false;
      return true;
    },
    uploadTask: (name, gate) => async () => {
      if (state.saveActive) state.overlaps.push(`${name} during save`);
      state.uploadsActive += 1;
      state.order.push(`${name}:start`);
      try {
        await gate.promise;
      } finally {
        state.order.push(`${name}:end`);
        state.uploadsActive -= 1;
      }
      return name;
    },
  };
}

// P2a, order 1: an existing partner's upload clicked during another
// partner's auto-save queues behind the save instead of PUTting mid-save.
test("upload during a save queues and runs after it, never overlapping", async () => {
  const coordinator = createSaveUploadCoordinator();
  const { state, saveTask, uploadTask } = tracker();
  const saveGate = deferred();
  const uploadGate = deferred();
  const save = coordinator.runSave(saveTask("auto-save", saveGate));
  await tick();
  const upload = coordinator.runUpload(uploadTask("existing-partner-upload", uploadGate));
  await tick();
  assert.deepEqual(state.order, ["auto-save:start"]); // PUT has not started
  saveGate.resolve();
  await tick();
  assert.deepEqual(state.order,
    ["auto-save:start", "auto-save:end", "existing-partner-upload:start"]);
  uploadGate.resolve();
  assert.equal(await save, true);
  assert.equal(await upload, "existing-partner-upload");
  assert.deepEqual(state.overlaps, []);
});

// P2a, order 2: a save requested while PUTs are sending waits for all
// of them, and an upload requested after the save queues behind it
// (writer preference — the save cannot starve).
test("save during uploads waits for every PUT; later uploads queue behind it", async () => {
  const coordinator = createSaveUploadCoordinator();
  const { state, saveTask, uploadTask } = tracker();
  const firstGate = deferred();
  const secondGate = deferred();
  const saveGate = deferred();
  const lateGate = deferred();
  const first = coordinator.runUpload(uploadTask("upload-1", firstGate));
  const second = coordinator.runUpload(uploadTask("upload-2", secondGate));
  await tick();
  // Uploads still run in parallel with each other.
  assert.deepEqual(state.order, ["upload-1:start", "upload-2:start"]);
  const save = coordinator.runSave(saveTask("save", saveGate));
  const late = coordinator.runUpload(uploadTask("late-upload", lateGate));
  firstGate.resolve();
  await tick();
  assert.ok(!state.order.includes("save:start")); // upload-2 still sending
  secondGate.resolve();
  await tick();
  assert.deepEqual(state.order.slice(-1), ["save:start"]);
  assert.ok(!state.order.includes("late-upload:start")); // queued behind save
  saveGate.resolve();
  await tick();
  assert.deepEqual(state.order.slice(-1), ["late-upload:start"]);
  lateGate.resolve();
  await Promise.all([first, second, save, late]);
  assert.deepEqual(state.overlaps, []);
});

// Same-tick races: whichever side is requested first, the other queues —
// reservations are synchronous, so nothing slips between release and
// resumption.
test("same-tick save/upload requests serialize in request order", async () => {
  for (const saveFirst of [true, false]) {
    const coordinator = createSaveUploadCoordinator();
    const { state, saveTask, uploadTask } = tracker();
    const saveGate = deferred();
    const uploadGate = deferred();
    const requests = saveFirst
      ? [coordinator.runSave(saveTask("save", saveGate)),
         coordinator.runUpload(uploadTask("upload", uploadGate))]
      : [coordinator.runUpload(uploadTask("upload", uploadGate)),
         coordinator.runSave(saveTask("save", saveGate))];
    await tick();
    assert.equal(state.order.length, 1);
    saveGate.resolve();
    uploadGate.resolve();
    await Promise.all(requests);
    assert.deepEqual(state.overlaps, []);
    assert.deepEqual(state.order, saveFirst
      ? ["save:start", "save:end", "upload:start", "upload:end"]
      : ["upload:start", "upload:end", "save:start", "save:end"]);
  }
});

// Failure releases the hold in both directions; concurrent saves join.
test("failed save releases queued uploads; failed upload releases queued save", async () => {
  const coordinator = createSaveUploadCoordinator();
  const { state, saveTask, uploadTask } = tracker();
  const saveGate = deferred();
  let saves = 0;
  const failingSave = async () => { saves += 1; await saveGate.promise; return false; };
  const first = coordinator.runSave(failingSave);
  const joined = coordinator.runSave(failingSave);
  const uploadGate = deferred();
  const upload = coordinator.runUpload(uploadTask("upload", uploadGate));
  saveGate.resolve();
  assert.deepEqual(await Promise.all([first, joined]), [false, false]);
  assert.equal(saves, 1); // joined, not parallel PATCHes
  await tick();
  assert.deepEqual(state.order, ["upload:start"]); // released after failure

  const nextSaveGate = deferred();
  const nextSave = coordinator.runSave(saveTask("next-save", nextSaveGate));
  uploadGate.reject(new Error("PUT failed"));
  await assert.rejects(upload, /PUT failed/);
  await tick();
  assert.deepEqual(state.order.slice(-1), ["next-save:start"]);
  nextSaveGate.resolve();
  assert.equal(await nextSave, true);
  assert.deepEqual(state.overlaps, []);
  assert.equal(coordinator.saveBusy, false);
});

// P2a guards: a preparing upload is unsaved work and blocks navigation,
// partner removal/role, submission and manual save — including after
// the silent save has cleared the pending edits.
test("preparing uploads are seen by every editor guard", () => {
  const preparing = { "partner-1:pan": "preparing" };
  const noEdits = { fields: {}, partners: [] };
  assert.equal(hasUnsavedWork(noEdits, preparing), true);
  assert.equal(partnerUploadBusy(preparing, "partner-1"), true);
  assert.equal(partnerUploadBusy(preparing, "partner-2"), false);
  assert.equal(submitBlockedByUploads(preparing), true);
  assert.equal(saveBlockedByUploads(noEdits, preparing), true);
  assert.equal(saveBlockedByUploads(
    { fields: {}, partners: [{ id: "partner-2", op: "remove" }] }, preparing), true);
  // Unresolved semantics unchanged: only a remove-save for that partner.
  const unresolved = { "partner-1:pan": "unresolved" };
  assert.equal(saveBlockedByUploads(noEdits, unresolved), false);
  assert.equal(saveBlockedByUploads(
    { fields: {}, partners: [{ id: "partner-1", op: "remove" }] }, unresolved), true);
});

// Wiring: preparation registers synchronously at click time, execution
// (sequence read + PUT) runs inside the coordinator, and the editor
// hands every slot the same coordinator.
test("preparation registers before any await; execution is coordinated", () => {
  const upload = source("src/pages/LLPApplication/IdentityUpload.tsx");
  const send = upload.slice(upload.indexOf("async function send()"));
  assert.ok(send.indexOf('onActivityChange(activityKey, "preparing")') <
    send.indexOf("await onBeforeUpload()"));
  assert.ok(send.indexOf("await onBeforeUpload()") <
    send.indexOf("await coordinateUpload("));
  assert.ok(send.indexOf("await coordinateUpload(") <
    send.indexOf("slotStatus = await getSlot(user, slot)"));
  assert.ok(send.indexOf("slotStatus = await getSlot(user, slot)") <
    send.indexOf("await uploadIdentity(user, slot, upload)"));
  // The activity effect keeps preparing until uploading takes over.
  assert.match(upload, /uploading \? "uploading" : preparing \? "preparing"/);
  const editor = source("src/pages/LLPApplication/DraftEditor.tsx");
  assert.match(editor, /coordinateUpload=\{\(task\) =>\s*coordinatorRef\.current\.runUpload\(task\)\}/);
  // No polling wait remains: coordination is the coordinator's job.
  assert.doesNotMatch(editor, /setTimeout\(resolve, 250\)/);
});

// P2b projection half: an empty page keeps its cursor (render half is
// the component test in llpReviewFixes.test.tsx).
test("empty draft page with a cursor projects the cursor, not end-of-list", () => {
  assert.deepEqual(
    projectDraftList({ applications: [], nextCursor: "after-revoked" }),
    { applications: [], nextCursor: "after-revoked" });
});

// Partner processing status: tolerant consumption until the backend
// contract lands — known values pass through, anything else is dropped
// and the draft still loads.
test("partner processingStatus is projected only when known", () => {
  const draftWith = (partner) => projectDraft({
    id: uuid(1), status: "draft", revision: 1, fields: {},
    partners: [{ id: "p1", generation: 0, fields: {}, ...partner }],
  }, uuid(1));
  for (const status of ["processing", "partial", "complete", "conflicts-pending"]) {
    assert.equal(draftWith({ processingStatus: status }).partners[0].processingStatus, status);
  }
  for (const partner of [
    {}, { processingStatus: "unknown-future-state" }, { processingStatus: 42 },
    { processingStatus: null }, { processingStatus: { status: "processing" } },
  ]) {
    assert.equal(draftWith(partner).partners[0].processingStatus, undefined);
  }
  // Rendered on the partner card (both steps) from copy data, only when known.
  const editor = source("src/pages/LLPApplication/DraftEditor.tsx");
  assert.match(editor, /copy\.partnerProcessing\[partner\.processingStatus\]/);
});
