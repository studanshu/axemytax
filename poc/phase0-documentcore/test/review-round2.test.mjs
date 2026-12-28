// Regression tests for independent review round 2 of PR #7 (2026-12-28).
// Interleavings named before the fix:
//  P1-a starter rerun over an expired no-receipt intent whose upload had
//       committed server-side -> blind duplicate upload, fresh writtenAt.
//  P1-b expired-start adoption of an unrelated run carrying no pins
//       (undefined === undefined passed every pin check).
//  P1-c completion with fencingToken/inputFingerprint absent on BOTH
//       claim and result; consumer/worker credentials from another org
//       never verified (only org-admin workspace was read back).
//  P1-d crash between lock mkdir and owner.json write (or corrupt
//       owner) aged past stale -> takeover-lost forever; no heartbeat
//       in starter/cleanup/bootstrap/completion.
//  P2s: future writtenAt, PHASE0_SEQUENCE=2 reprocessing, legacy scalar
//       slot migration order-dependence, reconcile validation holes,
//       evidence specificity, conflict documentId, bootstrap preflight
//       workspace failure, cleanup ownership loss swallowed, unfenced
//       local-state writes, pinned key-order sensitivity.
// Script-level tests spawn the real scripts against the fake SDK.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  acquireLock, decideResume, decideStarter, IDEMPOTENCY_RETENTION_MS, idempotencyKey,
  FIXTURE_LINES, pinnedFor, reconcile, selectExpiredStartRun, sha256, stateLockPath,
  syntheticPdf, validateIdentification,
  verifyCompletionFencing,
} from "../lib/core.mjs";
import { sampleApplication } from "../lib/fixture.mjs";

const pocDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const output = { partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER", fatherName: "SYNTHETIC FATHER", dateOfBirth: "01/01/1990" } };
const binding = (app, extra = {}) => ({
  applicationId: app.applicationId, partnerId: app.partners[0].partnerId, slot: "partner-pan",
  generation: 1, documentId: "doc-1", runId: "run-1", sequence: 1, mappingProfileVersion: 1,
  baseRevisions: { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 }, ...extra,
});
const FIXTURE_HASH = sha256(syntheticPdf(FIXTURE_LINES));
const intentFor = (extra = {}) => ({
  seed: "script-test", orgId: "document-core-agent-staging",
  baseUrl: "https://document-core-api-601209013010.asia-south1.run.app", sdkVersion: "0.18.0",
  binding: { applicationId: "axemytax-phase0-app-script-test", partnerId: "axemytax-phase0-partner-script-test", slot: "partner-pan", generation: 1, sequence: 1, mappingProfileVersion: 1, baseRevisions: { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 } },
  keys: { upload: idempotencyKey({ operation: "upload", seed: "script-test", applicationId: "axemytax-phase0-app-script-test", partnerId: "axemytax-phase0-partner-script-test", slot: "partner-pan", generation: 1, sequence: 1, contentSha256: FIXTURE_HASH, pinned: pinnedFor(1) }),
          start: idempotencyKey({ operation: "start", seed: "script-test", applicationId: "axemytax-phase0-app-script-test", partnerId: "axemytax-phase0-partner-script-test", slot: "partner-pan", generation: 1, sequence: 1, contentSha256: FIXTURE_HASH, pinned: pinnedFor(1) }) },
  contentSha256: FIXTURE_HASH,
  pinned: pinnedFor(1),
  externalRef: { type: "axemytax-phase0-application", id: "axemytax-phase0-app-script-test:axemytax-phase0-partner-script-test:partner-pan:g1:s1" },
  writtenAt: new Date().toISOString(), ...extra,
});
const starterRequest = (extra = {}) => ({ seed: "script-test", generation: 1, sequence: 1, pinned: pinnedFor(1), contentSha256: FIXTURE_HASH,
  orgId: "document-core-agent-staging", applicationId: "axemytax-phase0-app-script-test",
  partnerId: "axemytax-phase0-partner-script-test", slot: "partner-pan", ...extra });

// ---------- P1-a starter retention awareness ----------
test("P1-a decideStarter: existing intent any receipts state -> recover, never overwrite", () => {
  const expired = { intent: intentFor({ writtenAt: new Date(Date.now() - IDEMPOTENCY_RETENTION_MS - 1000).toISOString() }), receipts: {}, appliedMarker: null };
  const d = decideStarter(expired, starterRequest());
  assert.equal(d.action, "recover-existing-intent");
  assert.equal(d.resumeAction, "outcome-unknown-upload-expired");
  const fresh = { intent: intentFor(), receipts: {}, appliedMarker: null };
  assert.equal(decideStarter(fresh, starterRequest()).action, "recover-existing-intent");
  const withDoc = { intent: intentFor(), receipts: { documentId: "doc-1" }, appliedMarker: null };
  assert.equal(decideStarter(withDoc, starterRequest()).action, "recover-existing-intent");
  const withRun = { intent: intentFor(), receipts: { documentId: "doc-1", runId: "run-1" }, appliedMarker: null };
  assert.equal(decideStarter(withRun, starterRequest()).action, "already-started");
  assert.equal(decideStarter(null, starterRequest()).action, "fresh");
  assert.equal(decideStarter({ receipts: {} }, starterRequest()).action, "existing-intent-unresolved"); // present-but-intent-less state is corrupt, never fresh (round 3)
});
test("P1-a/P2 decideStarter: identity mismatch unresolved fails closed; applied + new sequence reprocesses", () => {
  const unresolved = { intent: intentFor(), receipts: {}, appliedMarker: null };
  for (const req of [starterRequest({ seed: "other" }), starterRequest({ generation: 2 }),
                     starterRequest({ sequence: 2 }), starterRequest({ pinned: pinnedFor(2) }),
                     starterRequest({ contentSha256: "different" })]) {
    assert.equal(decideStarter(unresolved, req).action, "existing-intent-unresolved", JSON.stringify(req));
  }
  const applied = { intent: intentFor(), receipts: { documentId: "doc-1", runId: "run-1" }, appliedMarker: { runId: "run-1" } };
  assert.equal(decideStarter(applied, starterRequest()).action, "already-applied");
  assert.equal(decideStarter(applied, starterRequest({ sequence: 2 })).action, "archive-and-fresh");
  assert.equal(decideStarter(applied, starterRequest({ generation: 2, sequence: 2 })).action, "archive-and-fresh");
  assert.equal(decideStarter(applied, starterRequest({ seed: "phase0-next" })).action, "archive-and-fresh");
  // Config-only change at same logical identity: externalRef would collide.
  assert.equal(decideStarter(applied, starterRequest({ pinned: pinnedFor(2) })).action, "existing-intent-unresolved");
  assert.equal(decideStarter(applied, starterRequest({ pinned: pinnedFor(2), sequence: 2 })).action, "archive-and-fresh");
});

// ---------- P1-b expired-start positive identity ----------
const runFor = (extra = {}) => ({
  id: "run-1", documentId: "doc-1", orgId: "document-core-agent-staging", status: "awaiting-agent",
  declaredDocumentTypeId: "pan",
  typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 1 },
  createdAt: new Date(Date.now() + 1000).toISOString(),
  effectiveProcessing: { processingPolicyId: "axemytax-phase0-processing", processingPolicyVersion: 1,
                         mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1,
                         documentTypeId: "pan" },
  ...extra,
});
const adoptCtx = () => ({ pinned: pinnedFor(1), documentId: "doc-1", expectedOrgId: "document-core-agent-staging", intentWrittenAt: new Date().toISOString() });
test("P1-b expired-start adoption requires positive pin/type/document/created identity", () => {
  assert.equal(selectExpiredStartRun([runFor()], adoptCtx()).outcome, "unique");
  // The reviewer's probe: unrelated single run, no pins at all.
  assert.equal(selectExpiredStartRun([{ id: "run-x", status: "awaiting-agent" }], adoptCtx()).outcome, "not-found");
  assert.equal(selectExpiredStartRun([runFor({ effectiveProcessing: {} })], adoptCtx()).outcome, "not-found");
  const noType = runFor();
  delete noType.effectiveProcessing.documentTypeId;
  delete noType.declaredDocumentTypeId; delete noType.typeResolution;
  assert.equal(selectExpiredStartRun([noType], adoptCtx()).outcome, "not-found");
  const wrongType = runFor(); wrongType.effectiveProcessing.documentTypeId = "aadhaar";
  assert.equal(selectExpiredStartRun([wrongType], adoptCtx()).outcome, "not-found");
  assert.equal(selectExpiredStartRun([runFor({ documentId: "doc-other" })], adoptCtx()).outcome, "not-found");
  const noDoc = runFor(); delete noDoc.documentId;
  assert.equal(selectExpiredStartRun([noDoc], adoptCtx()).outcome, "not-found");
  // Created before the intent was written: not this logical operation.
  assert.equal(selectExpiredStartRun([runFor({ createdAt: new Date(Date.now() - 3600_000).toISOString() })], adoptCtx()).outcome, "not-found");
  const noCreated = runFor(); delete noCreated.createdAt;
  assert.equal(selectExpiredStartRun([noCreated], adoptCtx()).outcome, "not-found");
  assert.equal(selectExpiredStartRun([runFor({ status: "failed" })], adoptCtx()).outcome, "not-found");
  assert.equal(selectExpiredStartRun([runFor(), runFor({ id: "run-2" })], adoptCtx()).outcome, "ambiguous");
  // One positively-identified run plus an unrelated unpinned run: unique.
  assert.equal(selectExpiredStartRun([runFor(), { id: "run-x", status: "processing" }], adoptCtx()).outcome, "unique");
});

// ---------- P1-c fencing tokens present + equal ----------
test("P1-c completion fencing: absent tokens on both sides never pass", () => {
  assert.equal(verifyCompletionFencing({}, {}).valid, false);
  assert.equal(verifyCompletionFencing({ fencingToken: "f", inputFingerprint: "i" }, {}).valid, false);
  assert.equal(verifyCompletionFencing({}, { fencingToken: "f", inputFingerprint: "i" }).valid, false);
  assert.equal(verifyCompletionFencing({ fencingToken: "", inputFingerprint: "i" }, { fencingToken: "", inputFingerprint: "i" }).valid, false);
  assert.equal(verifyCompletionFencing({ fencingToken: "f", inputFingerprint: "i" }, { fencingToken: "f", inputFingerprint: "i" }).valid, true);
  assert.equal(verifyCompletionFencing({ fencingToken: "f", inputFingerprint: "i" }, { fencingToken: "g", inputFingerprint: "i" }).valid, false);
});

// ---------- P1-d lock crash points ----------
const ageDir = (dir, msAgo = 60_000) => { const past = new Date(Date.now() - msAgo); utimesSync(dir, past, past); };
test("P1-d empty/corrupt aged lock is taken over; fresh empty lock is held", () => {
  for (const setup of ["empty", "corrupt"]) {
    const dir = mkdtempSync(path.join(tmpdir(), "phase0-r2lock-"));
    const lockDir = stateLockPath(dir);
    mkdirSync(lockDir, { recursive: true });
    if (setup === "corrupt") writeFileSync(path.join(lockDir, "owner.json"), "{not json");
    assert.equal(acquireLock(lockDir, { staleMs: 1000 }).acquired, false, `${setup} fresh must be held`);
    ageDir(lockDir);
    const taken = acquireLock(lockDir, { staleMs: 1000 });
    assert.equal(taken.acquired, true, `${setup} aged must be taken over`);
    assert.equal(taken.stolen, true);
    assert.equal(taken.assertOwned(), true);
    assert.equal(taken.release(), true);
  }
});
test("P1-d heartbeat timer keeps holder alive and flags ownership loss", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r2hb-"));
  const lockDir = stateLockPath(dir);
  const a = acquireLock(lockDir, { staleMs: 1000 });
  a.startHeartbeat(10);
  ageDir(lockDir, 5000);
  await new Promise((r) => setTimeout(r, 60)); // heartbeat refreshes mtime
  assert.equal(acquireLock(lockDir, { staleMs: 1000 }).acquired, false);
  // Force takeover; a's heartbeat must notice and assertOwned must throw.
  ageDir(lockDir, 5000);
  const b = acquireLock(lockDir, { staleMs: 1000 });
  assert.equal(b.acquired, true);
  await new Promise((r) => setTimeout(r, 60));
  assert.throws(() => a.assertOwned(), /ownership lost/);
  assert.equal(a.release(), false);
  b.release();
});
test("P1-d concurrent takeover of aged empty lock: exactly one winner", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r2race-"));
  const lockDir = stateLockPath(dir);
  mkdirSync(lockDir, { recursive: true });
  ageDir(lockDir, 31 * 60 * 1000);
  const results = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(pocDir, "test/fixtures/lock-contender.mjs"), lockDir]);
    let out = ""; child.stdout.on("data", (d) => { out += d; });
    child.on("close", () => resolve(JSON.parse(out.trim())));
  })));
  assert.equal(results.filter((r) => r.acquired).length, 1, JSON.stringify(results));
});

// ---------- P2 unit probes ----------
test("P2 future writtenAt (clock skew) resolves by lookup, never replay", () => {
  const future = { intent: { writtenAt: new Date(Date.now() + 3600_000).toISOString() }, receipts: { documentId: "d" } };
  assert.equal(decideResume(future, null).action, "outcome-unknown-start-expired");
  const futureUpload = { intent: { writtenAt: new Date(Date.now() + 3600_000).toISOString() }, receipts: {} };
  assert.equal(decideResume(futureUpload, null).action, "outcome-unknown-upload-expired");
  const slight = { intent: { writtenAt: new Date(Date.now() + 1000).toISOString() }, receipts: { documentId: "d" } };
  assert.equal(decideResume(slight, null).action, "outcome-unknown-start"); // within skew tolerance
});
test("P2 reconcile validation: NaN baseRevision, unknown source, generation/sequence >= 1", () => {
  const app = sampleApplication("phase0-001", 1);
  assert.throws(() => reconcile(app, binding(app, { baseRevisions: { panNumber: NaN } }), output), TypeError);
  assert.throws(() => reconcile(app, binding(app, { baseRevisions: { panNumber: -1 } }), output), TypeError);
  assert.throws(() => reconcile(app, binding(app, { generation: 0 }), output), TypeError);
  assert.throws(() => reconcile(app, binding(app, { sequence: 0 }), output), TypeError);
  const unknown = sampleApplication("phase0-001", 1);
  unknown.partners[0].fields.panNumber = { value: "AAAPZ9999C", source: "imported-mystery", revision: 1, provenance: null, tombstone: false };
  const result = reconcile(unknown, binding(unknown), output);
  assert.equal(result.application.partners[0].fields.panNumber.value, "AAAPZ9999C");
  assert.ok(result.conflictsAdded.some((c) => c.field === "panNumber" && c.kind === "unknown-source-preserved"));
});
test("P2 missing snapshot does not advance slot sequence", () => {
  const app = sampleApplication("phase0-001", 1);
  const result = reconcile(app, binding(app, { baseRevisions: { name: 3 } }), output);
  assert.ok(result.conflictsAdded.some((c) => c.kind === "missing-base-revision"));
  assert.equal(result.application.partners[0].slotState["partner-pan"], undefined);
  // A corrected redelivery (new runId, same sequence, full snapshots) applies.
  const corrected = reconcile(result.application, binding(app, { runId: "run-1b" }), output);
  assert.equal(corrected.outcome, "applied");
  assert.equal(corrected.application.partners[0].fields.panNumber.value, "AAAPZ1234C");
});
test("P2 legacy scalar slot state quarantines deterministically (no order-dependent seeding)", () => {
  for (const slot of ["partner-pan", "partner-aadhaar"]) {
    const app = sampleApplication("phase0-001", 1);
    app.partners[0].lastAppliedSequence = 7;
    const result = reconcile(app, binding(app, { slot, sequence: 8 }), output);
    assert.equal(result.outcome, "quarantined", slot);
    assert.equal(result.reason, "legacy-slot-state-unmigrated");
    assert.equal(result.application.partners[0].lastAppliedSequence, 7); // retained for manual migration
    assert.equal(result.application.partners[0].fields.panNumber.value, null);
  }
});
test("P2 quarantine conflicts persist documentId", () => {
  const app = sampleApplication("phase0-001", 1); app.status = "submitted";
  const result = reconcile(app, binding(app), output);
  assert.equal(result.conflictsAdded[0].documentId, "doc-1");
  assert.equal(result.conflictsAdded[0].kind, "quarantined");
});
test("P2 evidence: contradictory candidates, confidence 0/missing, single-letter name rejected", () => {
  const ocr = "Name\nSYNTHETIC TEST PARTNER\nA\nAAAPZ1234C\nAAAPZ9999C";
  const cand = (rawValue, quote, confidence = 0.9) => ({ rawValue, confidence, evidence: { page: null, quote } });
  const good = { contractVersion: "1", fields: { panNumber: [cand("AAAPZ1234C", "AAAPZ1234C")], name: [cand("SYNTHETIC TEST PARTNER", "SYNTHETIC TEST PARTNER")] } };
  assert.equal(validateIdentification(good, ocr).valid, true);
  const contradictory = structuredClone(good);
  contradictory.fields.panNumber.push(cand("AAAPZ9999C", "AAAPZ9999C"));
  assert.equal(validateIdentification(contradictory, ocr).valid, false);
  const zeroConf = structuredClone(good); zeroConf.fields.name[0].confidence = 0;
  assert.equal(validateIdentification(zeroConf, ocr).valid, false);
  const noConf = structuredClone(good); delete noConf.fields.name[0].confidence;
  assert.equal(validateIdentification(noConf, ocr).valid, false);
  const singleLetter = structuredClone(good); singleLetter.fields.name = [cand("A", "A")];
  assert.equal(validateIdentification(singleLetter, ocr).valid, false);
});
test("P2 idempotency key: pinned object key order does not change the key", () => {
  const base = { operation: "upload", seed: "s", applicationId: "a", partnerId: "p", slot: "partner-pan", generation: 1, sequence: 1, contentSha256: "abc" };
  const a = idempotencyKey({ ...base, pinned: { documentTypeId: "pan", mappingProfileVersion: 1, processingPolicyVersion: 1, documentTypeVersion: 1 } });
  const b = idempotencyKey({ ...base, pinned: { processingPolicyVersion: 1, documentTypeVersion: 1, mappingProfileVersion: 1, documentTypeId: "pan" } });
  assert.equal(a, b);
});
test("P2 every local-state write in scripts is fenced by assertOwned", () => {
  for (const script of ["run-poc.mjs", "resume-poc.mjs", "cleanup.mjs", "bootstrap-config.mjs", "complete-identification.mjs"]) {
    const lines = readFileSync(path.join(pocDir, script), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (line.includes("atomicWriteJson(") && !line.includes("import")) {
        const window = lines.slice(Math.max(0, i - 3), i + 1).join("\n");
        assert.ok(window.includes("assertOwned()"), `${script}:${i + 1} atomicWriteJson without preceding assertOwned`);
      }
    });
    const source = lines.join("\n");
    assert.ok(source.includes("startHeartbeat"), `${script} must heartbeat while holding the lock`);
  }
});

// ---------- Script-level probes ----------
const fakeSdk = path.join(pocDir, "test/fixtures/fake-sdk/index.js");
function scriptEnv(dir, extra = {}) {
  return {
    ...process.env,
    PHASE0_STATE_DIR: path.join(dir, ".local"),
    PHASE0_FIXTURE_SEED: "script-test",
    DOCUMENT_CORE_SDK_PATH: fakeSdk,
    DOCUMENT_CORE_BASE_URL: "https://document-core-api-601209013010.asia-south1.run.app",
    DOCUMENT_CORE_ORG_ADMIN_API_KEY: "fake-admin",
    DOCUMENT_CORE_CONSUMER_API_KEY: "fake-consumer",
    DOCUMENT_CORE_WORKER_CREDENTIAL: "fake-worker",
    FAKE_DC_STATE: path.join(dir, "fake-dc.json"),
    FAKE_POLL_LOG: path.join(dir, "poll.log"),
    PHASE0_POLL_SCRIPT: path.join(pocDir, "test/fixtures/fake-poll.mjs"),
    ...extra,
  };
}
function runScript(script, env, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(pocDir, script), ...args], { env, cwd: pocDir });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
const fakeState = (dir) => { try { return JSON.parse(readFileSync(path.join(dir, "fake-dc.json"), "utf8")); } catch { return { calls: [], documents: [], runs: [] }; } };
const pocState = (dir) => JSON.parse(readFileSync(path.join(dir, ".local/state.json"), "utf8"));
const seedState = (dir, state, fake) => {
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  writeFileSync(path.join(dir, ".local/state.json"), JSON.stringify(state));
  if (fake) writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify(fake));
};
const waitFor = async (predicate, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (predicate()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};

test("script P1-a starter rerun over expired no-receipt intent: no duplicate upload, state untouched, resume recovers", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r2-starter-"));
  const intent = intentFor({ writtenAt: new Date(Date.now() - IDEMPOTENCY_RETENTION_MS - 1000).toISOString() });
  // The upload DID commit server-side before the crash; no receipt locally.
  seedState(dir,
    { intent, application: sampleApplication("script-test", 1), receipts: {}, appliedMarker: null },
    { calls: [], config: {}, documents: [{ id: "doc_fake_1", orgId: "document-core-agent-staging", externalRef: intent.externalRef }],
      runs: [{ id: "run_fake_1", documentId: "doc_fake_1", orgId: "document-core-agent-staging", status: "awaiting-agent",
               declaredDocumentTypeId: "pan",
               typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 1 },
               createdAt: new Date(Date.now() - IDEMPOTENCY_RETENTION_MS).toISOString(),
               effectiveProcessing: { processingPolicyId: "axemytax-phase0-processing", processingPolicyVersion: 1,
                                      mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1,
                                      documentTypeId: "pan" } }] });
  const before = readFileSync(path.join(dir, ".local/state.json"), "utf8");
  const starter = await runScript("run-poc.mjs", scriptEnv(dir));
  assert.notEqual(starter.code, 0, starter.stdout + starter.stderr);
  assert.match(starter.stdout + starter.stderr, /recover|resume-poc/);
  assert.equal(fakeState(dir).calls.filter((c) => c.method === "documents.upload").length, 0);
  assert.equal(readFileSync(path.join(dir, ".local/state.json"), "utf8"), before); // writtenAt not refreshed
  const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
  assert.equal(resumed.code, 3, resumed.stdout + resumed.stderr); // awaiting-agent after adoption + start
  assert.equal(pocState(dir).receipts.documentId, "doc_fake_1");
  assert.equal(pocState(dir).receipts.runId, "run_fake_1"); // adopted by lookup, not resubmitted
  assert.equal(fakeState(dir).documents.length, 1);
  assert.equal(fakeState(dir).calls.filter((c) => c.method === "fullProcessing.start").length, 0);
});
test("script P2 PHASE0_SEQUENCE=2 reprocessing works after applied; blocked while unresolved", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r2-seq2-"));
  seedState(dir,
    { intent: intentFor(), application: { ...sampleApplication("script-test", 1), appliedRuns: ["run_fake_1"] },
      receipts: { documentId: "doc_fake_1", runId: "run_fake_1", startStatus: "awaiting-agent", effectiveProcessing: { processingPolicyId: "axemytax-phase0-processing", processingPolicyVersion: 1, mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1, documentTypeId: "pan" }, mappingResultId: "map_fake_1", finalStatus: "complete" },
      appliedMarker: { runId: "run_fake_1", at: new Date().toISOString(), outcome: "applied", duplicateOutcome: "duplicate" } },
    { calls: [], runs: [], config: {}, documents: [] });
  const blocked = await runScript("run-poc.mjs", scriptEnv(dir, { PHASE0_SEQUENCE: "1" }));
  assert.equal(blocked.code, 0); // already-applied, no mutation
  assert.equal(fakeState(dir).calls.filter((c) => c.method === "documents.upload").length, 0);
  const reprocessed = await runScript("run-poc.mjs", scriptEnv(dir, { PHASE0_SEQUENCE: "2" }));
  assert.equal(reprocessed.code, 0, reprocessed.stdout + reprocessed.stderr);
  assert.equal(pocState(dir).intent.binding.sequence, 2);
  assert.ok(pocState(dir).receipts.runId);
  assert.ok(readdirSync(path.join(dir, ".local")).some((f) => f.startsWith("state.archived-")));
  // Now seq2 is unresolved: seq3 must fail closed with zero mutations.
  const uploadsBefore = fakeState(dir).calls.filter((c) => c.method === "documents.upload").length;
  const seq3 = await runScript("run-poc.mjs", scriptEnv(dir, { PHASE0_SEQUENCE: "3" }));
  assert.notEqual(seq3.code, 0);
  assert.equal(fakeState(dir).calls.filter((c) => c.method === "documents.upload").length, uploadsBefore);
});
test("script P1-b expired start with unrelated unpinned run: not adopted, no resubmission", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r2-nopin-"));
  const intent = intentFor({ writtenAt: new Date(Date.now() - IDEMPOTENCY_RETENTION_MS - 1000).toISOString() });
  seedState(dir,
    { intent, application: sampleApplication("script-test", 1), receipts: { documentId: "doc_fake_1" }, appliedMarker: null },
    { calls: [], config: {}, documents: [{ id: "doc_fake_1", externalRef: intent.externalRef }],
      runs: [{ id: "run_someone_else", documentId: "doc_fake_1", status: "awaiting-agent" }] });
  const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
  assert.equal(resumed.code, 5, resumed.stdout + resumed.stderr);
  assert.equal(pocState(dir).receipts.runId, undefined);
  assert.equal(fakeState(dir).calls.filter((c) => c.method === "fullProcessing.start").length, 0);
});
test("script P1-c absent fencing tokens / wrong worker org / wrong consumer org never reach poll", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r2-worker-"));
  const env = scriptEnv(dir);
  const started = await runScript("run-poc.mjs", env);
  assert.equal(started.code, 0, started.stderr);
  const state = pocState(dir);
  const ocr = "Name\nSYNTHETIC TEST PARTNER\nPermanent Account Number\nAAAPZ1234C";
  const lease = new Date(Date.now() + 300_000).toISOString();
  const packetFor = () => ({ taskId: "task_fake_1", orgId: "document-core-agent-staging", pipelineRunId: state.receipts.runId,
              stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
              inputFingerprint: "fp-1", leaseExpiresAt: lease,
              pinnedVersions: { documentType: { id: "pan", version: 1 } },
              document: { id: state.receipts.documentId, type: "pan" },
              input: { extractedText: ocr, document: { documentId: state.receipts.documentId } } });
  const claim = (extra = {}) => [{
    taskId: "task_fake_1", orgId: "document-core-agent-staging", pipelineRunId: state.receipts.runId,
    stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
    claimId: "claim-1", leaseExpiresAt: lease,
    fencingToken: "fence-1", inputFingerprint: "fp-1",
    packet: packetFor(),
    ...extra,
  }];
  const result = (extra = {}) => ({
    fencingToken: "fence-1", inputFingerprint: "fp-1", contractVersion: "1",
    output: { contractVersion: "1", fields: {
      panNumber: [{ rawValue: "AAAPZ1234C", confidence: 0.99, evidence: { page: null, quote: "AAAPZ1234C" } }],
      name: [{ rawValue: "SYNTHETIC TEST PARTNER", confidence: 0.99, evidence: { page: null, quote: "SYNTHETIC TEST PARTNER" } }] } },
    ...extra,
  });
  // Absent on both sides (the undefined === undefined hole).
  const noTokens = claim(); delete noTokens[0].fencingToken; delete noTokens[0].inputFingerprint;
  writeFileSync(path.join(dir, ".local/claim.json"), JSON.stringify(noTokens));
  const noTokenResult = result(); delete noTokenResult.fencingToken; delete noTokenResult.inputFingerprint;
  writeFileSync(path.join(dir, ".local/result.json"), JSON.stringify(noTokenResult));
  const absent = await runScript("complete-identification.mjs", env);
  assert.notEqual(absent.code, 0, absent.stdout + absent.stderr);
  assert.equal(existsSync(path.join(dir, "poll.log")), false);
  // Worker credential belongs to another org: server read under it disagrees.
  writeFileSync(path.join(dir, ".local/claim.json"), JSON.stringify(claim()));
  writeFileSync(path.join(dir, ".local/result.json"), JSON.stringify(result()));
  const fake = fakeState(dir);
  fake.serverPacket = packetFor();
  fake.serverFencingToken = "fence-1";
  writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify(fake));
  const wrongWorker = await runScript("complete-identification.mjs", scriptEnv(dir, { FAKE_DC_WORKER_ORG: "some-other-org" }));
  assert.notEqual(wrongWorker.code, 0, wrongWorker.stdout + wrongWorker.stderr);
  assert.equal(existsSync(path.join(dir, "poll.log")), false);
  // Consumer credential belongs to another org.
  const wrongConsumer = await runScript("complete-identification.mjs", scriptEnv(dir, { FAKE_DC_CONSUMER_ORG: "some-other-org" }));
  assert.notEqual(wrongConsumer.code, 0, wrongConsumer.stdout + wrongConsumer.stderr);
  assert.equal(existsSync(path.join(dir, "poll.log")), false);
  // Correctly bound everything completes exactly once.
  const ok = await runScript("complete-identification.mjs", env);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.equal(readFileSync(path.join(dir, "poll.log"), "utf8").trim().split("\n").length, 1);
});
test("script P2 bootstrap preflight workspace-read failure fails closed before any config mutation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r2-bootstrap-"));
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  // clients() workspace read succeeds (call 1); preflight snapshot read fails.
  const boot = await runScript("bootstrap-config.mjs", scriptEnv(dir, { FAKE_DC_WORKSPACE_FAIL_AFTER: "1" }));
  assert.notEqual(boot.code, 0, boot.stdout + boot.stderr);
  const mutations = fakeState(dir).calls.filter((c) => /\.(create|publish|archive)$/.test(c.method));
  assert.equal(mutations.length, 0);
});
test("script P2 cleanup ownership loss is not swallowed and evidence is not written", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r2-cleanup-"));
  seedState(dir,
    { intent: intentFor(), application: sampleApplication("script-test", 1),
      receipts: { documentId: "doc_fake_1", runId: "run_fake_1", startStatus: "awaiting-agent", effectiveProcessing: { processingPolicyId: "axemytax-phase0-processing", processingPolicyVersion: 1, mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1, documentTypeId: "pan" } }, appliedMarker: null },
    { calls: [], runs: [], config: {}, documents: [{ id: "doc_fake_1" }] });
  const env = scriptEnv(dir, { FAKE_DC_DELETE_DELAY_MS: "6000" });
  const cleanup = runScript("cleanup.mjs", env);
  assert.ok(await waitFor(() => fakeState(dir).calls.some((c) => c.method === "documents.delete")), "delete in flight");
  // Steal the lock while cleanup is inside the external call.
  const lockDir = path.join(dir, ".local/state.lock");
  ageDir(lockDir, 31 * 60 * 1000);
  const stolen = acquireLock(lockDir, { staleMs: 1000 });
  assert.equal(stolen.acquired, true);
  const result = await cleanup;
  stolen.release();
  assert.notEqual(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /ownership lost/);
  assert.equal(existsSync(path.join(dir, ".local/cleanup-evidence.json")), false);
  assert.equal(fakeState(dir).calls.filter((c) => c.method.endsWith(".archive")).length, 0);
});
