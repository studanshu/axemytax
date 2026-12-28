// Regression tests for the external Phase 0 PR #7 review (2026-12-28):
// 4 P1 classes + P2s. Failure interleavings, named before the fix:
//  P1-1 second writers: starter vs resumer, starter vs cleanup on the
//       same state (split locks); two contenders racing a stale takeover;
//       stale owner releasing/heartbeating/overwriting after takeover.
//  P1-2 retry vs intentional reprocessing: A(gen1)->B(gen2)->A(gen3)
//       same content; crash after server commit; outcome-unknown replay
//       at/after the 24h idempotency retention boundary.
//  P1-3 worker completes a task from another document/run/org in the
//       shared staging org; A->B->A context switch.
//  P1-4 PAN+Aadhaar same partner out of order; same-slot supersede;
//       per-field manual edit between start and completion; max-of-field
//       baseRevision letting a stale run overwrite a moved field.
// Script-level tests spawn the real scripts against a file-backed fake
// SDK (test/fixtures/fake-sdk) and kill real processes mid-flight.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  acquireLock, decideResume, IDEMPOTENCY_RETENTION_MS, idempotencyKey, PINNED, reconcile,
  selectExternalRefMatch, stateLockPath, validateIdentification, verifyClaimBinding,
} from "../lib/core.mjs";
import { sampleApplication } from "../lib/fixture.mjs";

const pocDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const output = { partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER", fatherName: "SYNTHETIC FATHER", dateOfBirth: "01/01/1990" } };
const binding = (app, extra = {}) => ({
  applicationId: app.applicationId, partnerId: app.partners[0].partnerId, slot: "partner-pan",
  generation: 1, documentId: "doc-1", runId: "run-1", sequence: 1, mappingProfileVersion: 1,
  baseRevisions: Object.fromEntries(Object.entries(app.partners[0].fields).map(([f, r]) => [f, r.revision])), ...extra,
});

// ---------- P1-1 lock class ----------
test("P1-1 stale owner after takeover: assertOwned/heartbeat/release all rejected, new owner intact", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-xlock-"));
  const lockDir = stateLockPath(dir);
  const a = acquireLock(lockDir, { staleMs: 1000 });
  const past = new Date(Date.now() - 5000); utimesSync(lockDir, past, past);
  const b = acquireLock(lockDir, { staleMs: 1000 });
  assert.equal(b.acquired, true); assert.equal(b.stolen, true);
  assert.throws(() => a.assertOwned(), /ownership lost/);
  assert.equal(a.heartbeat(), false);
  assert.equal(a.release(), false);
  assert.equal(b.assertOwned(), true);
  assert.equal(b.release(), true);
  assert.equal(existsSync(lockDir), false);
});
test("P1-1 all mutating scripts share the one common state lock", () => {
  for (const script of ["run-poc.mjs", "resume-poc.mjs", "cleanup.mjs", "bootstrap-config.mjs", "complete-identification.mjs"]) {
    const source = readFileSync(path.join(pocDir, script), "utf8");
    assert.ok(source.includes("stateLockPath(stateDir)"), `${script} must use the common lock`);
    assert.ok(!source.includes('"run.lock"') && !source.includes('"resume.lock"'), `${script} must not use a split lock`);
    assert.ok(source.includes("assertOwned()"), `${script} must fence before external mutation`);
  }
});

// ---------- P1-2 idempotency class ----------
test("P1-2 keys: A(gen1)->B(gen2)->A(gen3) same content never collides; retry reuses; new sequence differs", () => {
  const base = { operation: "upload", seed: "s", applicationId: "a", partnerId: "p", slot: "partner-pan", contentSha256: "same-content", pinned: PINNED };
  const a1 = idempotencyKey({ ...base, generation: 1, sequence: 1 });
  const b2 = idempotencyKey({ ...base, generation: 2, sequence: 2 });
  const a3 = idempotencyKey({ ...base, generation: 3, sequence: 3 });
  assert.equal(new Set([a1, b2, a3]).size, 3);
  assert.equal(idempotencyKey({ ...base, generation: 1, sequence: 1 }), a1); // same logical op retry
  assert.notEqual(idempotencyKey({ ...base, generation: 1, sequence: 2 }), a1); // intentional reprocessing
  assert.throws(() => idempotencyKey({ ...base, sequence: 1 }), TypeError); // generation required
  assert.throws(() => idempotencyKey({ ...base, generation: 1 }), TypeError); // sequence required
});
test("P1-2 retention boundary: replay inside 24h, lookup/reconcile at and after expiry (injected clock)", () => {
  const t0 = Date.parse("2026-12-28T00:00:00Z");
  const intent = { writtenAt: new Date(t0).toISOString() };
  const noDoc = { intent, receipts: {} };
  const noRun = { intent, receipts: { documentId: "d" } };
  assert.equal(decideResume(noRun, null, { now: t0 + IDEMPOTENCY_RETENTION_MS - 1 }).action, "outcome-unknown-start");
  assert.equal(decideResume(noRun, null, { now: t0 + IDEMPOTENCY_RETENTION_MS }).action, "outcome-unknown-start-expired");
  assert.equal(decideResume(noRun, null, { now: t0 + IDEMPOTENCY_RETENTION_MS + 1 }).action, "outcome-unknown-start-expired");
  assert.equal(decideResume(noDoc, null, { now: t0 + IDEMPOTENCY_RETENTION_MS - 1 }).action, "outcome-unknown-upload");
  assert.equal(decideResume(noDoc, null, { now: t0 + IDEMPOTENCY_RETENTION_MS }).action, "outcome-unknown-upload-expired");
  // Missing/unparseable writtenAt fails toward lookup, never blind replay.
  assert.equal(decideResume({ intent: {}, receipts: { documentId: "d" } }, null, { now: t0 }).action, "outcome-unknown-start-expired");
});

// ---------- P1-3 worker isolation ----------
const LEASE = new Date(Date.now() + 300_000).toISOString();
const claimFor = (extra = {}) => ({
  taskId: "task-1", orgId: "document-core-agent-staging", pipelineRunId: "run-1",
  fencingToken: "fence-1", inputFingerprint: "fp-1", claimId: "claim-1",
  stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
  leaseExpiresAt: LEASE,
  packet: { taskId: "task-1", orgId: "document-core-agent-staging", pipelineRunId: "run-1",
            stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
            inputFingerprint: "fp-1", leaseExpiresAt: LEASE,
            pinnedVersions: { documentType: { id: "pan", version: 1 } },
            document: { id: "doc-1", type: "pan" } },
  ...extra,
});
const stateFor = () => ({
  intent: { orgId: "document-core-agent-staging", pinned: { ...PINNED } },
  receipts: { documentId: "doc-1", runId: "run-1" },
});
test("P1-3 claim binding: exact org/document/run/task/type passes; every mismatch fails closed", () => {
  const auth = { authenticatedOrgId: "document-core-agent-staging" };
  assert.equal(verifyClaimBinding(stateFor(), claimFor(), auth).valid, true);
  assert.equal(verifyClaimBinding(stateFor(), claimFor(), { authenticatedOrgId: "other-org" }).valid, false); // wrong authenticated org
  assert.equal(verifyClaimBinding(stateFor(), claimFor({ orgId: "other-org" }), auth).valid, false);
  const unrelated = claimFor(); unrelated.packet.document.id = "doc-OTHER";
  assert.equal(verifyClaimBinding(stateFor(), unrelated, auth).valid, false); // unrelated document
  assert.equal(verifyClaimBinding(stateFor(), claimFor({ pipelineRunId: "run-OTHER" }), auth).valid, false);
  const wrongType = claimFor(); wrongType.packet.document.type = "aadhaar";
  assert.equal(verifyClaimBinding(stateFor(), wrongType, auth).valid, false);
  assert.equal(verifyClaimBinding(stateFor(), claimFor({ stageType: "classification" }), auth).valid, false);
  assert.equal(verifyClaimBinding({ intent: {}, receipts: {} }, claimFor(), auth).valid, false); // no persisted binding
});
test("P1-3 A->B->A context switch: returning to org A with B's document/run still rejected", () => {
  const auth = { authenticatedOrgId: "document-core-agent-staging" };
  // Context switched to document/run B, then back: claim carries B's ids.
  const bClaim = claimFor({ pipelineRunId: "run-B" });
  bClaim.packet.pipelineRunId = "run-B"; bClaim.packet.document.id = "doc-B";
  assert.equal(verifyClaimBinding(stateFor(), bClaim, auth).valid, false);
  // Mixed: A's document, B's run.
  const mixed = claimFor({ pipelineRunId: "run-B" }); mixed.packet.pipelineRunId = "run-B";
  assert.equal(verifyClaimBinding(stateFor(), mixed, auth).valid, false);
});

// ---------- P1-4 reconciliation class ----------
test("P1-4 applicationId mismatch quarantines, never applies", () => {
  const app = sampleApplication("phase0-001", 1);
  const result = reconcile(app, binding(app, { applicationId: "some-other-app" }), output);
  assert.equal(result.outcome, "quarantined");
  assert.equal(result.reason, "application-mismatch");
  assert.equal(result.application.partners[0].fields.panNumber.value, null);
});
test("P1-4 PAN+Aadhaar same partner out of order: both slots apply", () => {
  const app = sampleApplication("phase0-001", 1);
  // Aadhaar slot (sequence 2) completes first, PAN slot (sequence 1) after.
  const aadhaar = reconcile(app, binding(app, { slot: "partner-aadhaar", runId: "run-aadhaar", sequence: 2, documentId: "doc-aadhaar" }), output);
  assert.equal(aadhaar.outcome, "applied");
  const pan = reconcile(aadhaar.application, binding(app, { slot: "partner-pan", runId: "run-pan", sequence: 1 }), output);
  assert.equal(pan.outcome, "applied"); // partner-level ordering would quarantine this
  assert.equal(pan.application.partners[0].slotState["partner-pan"].lastAppliedSequence, 1);
  assert.equal(pan.application.partners[0].slotState["partner-aadhaar"].lastAppliedSequence, 2);
});
test("P1-4 same-slot supersede: newer sequence applies, stale sequence/generation quarantined", () => {
  const app = sampleApplication("phase0-001", 1);
  const newer = reconcile(app, binding(app, { runId: "run-2", sequence: 2 }), output);
  assert.equal(newer.outcome, "applied");
  const stale = reconcile(newer.application, binding(app, { runId: "run-1-late", sequence: 1 }),
    { partner: { panNumber: "AAAPZ9999C" } });
  assert.equal(stale.outcome, "quarantined"); assert.equal(stale.reason, "stale-run-sequence");
  assert.equal(stale.application.partners[0].fields.panNumber.value, "AAAPZ1234C");
});
test("P1-4 per-field snapshots: manual edit between start/completion preserved, untouched field applies", () => {
  const app = sampleApplication("phase0-001", 1);
  app.partners[0].fields.name = { value: null, source: "empty", revision: 0, provenance: null, tombstone: false };
  const snapshots = { panNumber: 0, name: 0, fatherName: 5, dateOfBirth: 2 };
  // User types a name while processing runs (revision moves 0 -> 1, manual).
  app.partners[0].fields.name = { value: "Typed While Processing", source: "manual", revision: 1, provenance: null, tombstone: false };
  const result = reconcile(app, binding(app, { baseRevisions: snapshots }), output);
  assert.equal(result.outcome, "applied");
  assert.equal(result.application.partners[0].fields.panNumber.value, "AAAPZ1234C"); // untouched field applies
  assert.equal(result.application.partners[0].fields.name.value, "Typed While Processing"); // manual preserved
  assert.ok(result.conflictsAdded.some((c) => c.field === "name" && c.kind === "manual-preserved"));
});
test("P1-4 max-revision trap: high revision on one field cannot license overwriting a moved field", () => {
  const app = sampleApplication("phase0-001", 1);
  // panNumber extracted at revision 2 (snapshot was 1: it moved);
  // fatherName revision 99 would make a max-based baseRevision 99 and
  // wrongly allow the stale run to overwrite panNumber.
  app.partners[0].fields.panNumber = { value: "AAAPZ9999C", source: "extracted", revision: 2, provenance: null, tombstone: false };
  app.partners[0].fields.fatherName = { value: "Confirmed Father", source: "confirmed", revision: 99, provenance: null, tombstone: false };
  const result = reconcile(app, binding(app, { baseRevisions: { panNumber: 1, name: 3, fatherName: 99, dateOfBirth: 2 } }), output);
  assert.equal(result.application.partners[0].fields.panNumber.value, "AAAPZ9999C");
  assert.ok(result.conflictsAdded.some((c) => c.field === "panNumber" && c.kind === "stale-base-revision"));
});
test("P1-4 missing per-field snapshot fails closed; legacy scalar baseRevision rejected", () => {
  const app = sampleApplication("phase0-001", 1);
  const result = reconcile(app, binding(app, { baseRevisions: { name: 3 } }), output);
  assert.equal(result.application.partners[0].fields.panNumber.value, null);
  assert.ok(result.conflictsAdded.some((c) => c.field === "panNumber" && c.kind === "missing-base-revision"));
  const legacy = binding(app); delete legacy.baseRevisions; legacy.baseRevision = 5;
  assert.throws(() => reconcile(app, legacy, output), TypeError);
});

// ---------- P2 unit probes ----------
test("P2 externalRef selection: zero/unique/ambiguous/deleted", () => {
  const ref = { type: "t", id: "x:g1:s1" };
  const doc = (id, extra = {}) => ({ id, externalRef: ref, ...extra });
  assert.equal(selectExternalRefMatch([], ref).outcome, "not-found");
  assert.equal(selectExternalRefMatch([doc("d1")], ref).outcome, "unique");
  assert.equal(selectExternalRefMatch([doc("d1"), doc("d2")], ref).outcome, "ambiguous");
  assert.equal(selectExternalRefMatch([doc("d1", { deletedAt: "2026-01-01" })], ref).outcome, "not-found");
  assert.equal(selectExternalRefMatch([{ id: "d1", externalRef: { type: "t", id: "x:g1:s2" } }], ref).outcome, "not-found");
});
test("P2 evidence: empty-normalized and format-invalid values rejected", () => {
  const ocr = "Name\nSYNTHETIC TEST PARTNER\n---\nnot-a-pan\n31/02/1990\n12345";
  const cand = (rawValue, quote) => [{ rawValue, confidence: 0.9, evidence: { page: null, quote } }];
  const goodName = cand("SYNTHETIC TEST PARTNER", "SYNTHETIC TEST PARTNER");
  assert.equal(validateIdentification({ contractVersion: "1", fields: { panNumber: cand("---", "---"), name: goodName } }, ocr).valid, false);
  assert.equal(validateIdentification({ contractVersion: "1", fields: { panNumber: cand("not-a-pan", "not-a-pan"), name: goodName } }, ocr).valid, false);
  assert.equal(validateIdentification({ contractVersion: "1", fields: { panNumber: cand("AAAPZ1234C", "AAAPZ1234C"), name: cand("12345", "12345") } },
    `${ocr}\nAAAPZ1234C`).valid, false); // name without a letter
  assert.equal(validateIdentification({ contractVersion: "1", fields: { panNumber: cand("AAAPZ1234C", "AAAPZ1234C"), name: goodName, dateOfBirth: cand("31/02/1990", "31/02/1990") } },
    `${ocr}\nAAAPZ1234C`).valid, false); // impossible DOB
});

// ---------- Script-level concurrency / crash / recovery ----------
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
    child.on("close", (code) => resolve({ code, stdout, stderr, child }));
  });
}
const waitFor = async (predicate, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (predicate()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};
const fakeState = (dir) => { try { return JSON.parse(readFileSync(path.join(dir, "fake-dc.json"), "utf8")); } catch { return { calls: [], documents: [], runs: [] }; } };
const ageLockPastStale = (dir) => {
  // A SIGKILLed holder cannot release; the protocol steals only after
  // 30 min of heartbeat silence. Simulate that silence elapsing.
  const past = new Date(Date.now() - 31 * 60 * 1000);
  utimesSync(path.join(dir, ".local/state.lock"), past, past);
};
const pocState = (dir) => JSON.parse(readFileSync(path.join(dir, ".local/state.json"), "utf8"));

test("script P1-1: starter holds common lock; concurrent resumer and cleanup fail closed (exit 4)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-script-lock-"));
  const env = scriptEnv(dir, { FAKE_DC_UPLOAD_DELAY_MS: "6000" });
  const starter = runScript("run-poc.mjs", env);
  assert.ok(await waitFor(() => existsSync(path.join(dir, ".local/state.json"))), "intent persisted");
  const [resume, cleanup] = await Promise.all([runScript("resume-poc.mjs", env), runScript("cleanup.mjs", env)]);
  assert.equal(resume.code, 4, resume.stderr);
  assert.equal(cleanup.code, 4, cleanup.stderr);
  const started = await starter;
  assert.equal(started.code, 0, started.stderr);
  assert.ok(pocState(dir).receipts.runId);
});
test("script P1-1: stale-lock takeover by 8 contenders — exactly one wins", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-takeover-"));
  const lockDir = stateLockPath(dir);
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: 999999, token: "stale-owner", at: new Date(0).toISOString() }));
  const past = new Date(Date.now() - 60_000); utimesSync(lockDir, past, past);
  const results = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(pocDir, "test/fixtures/lock-contender.mjs"), lockDir]);
    let out = ""; child.stdout.on("data", (d) => { out += d; });
    child.on("close", () => resolve(JSON.parse(out.trim())));
  })));
  assert.equal(results.filter((r) => r.acquired).length, 1, JSON.stringify(results));
  assert.equal(results.filter((r) => r.stolen).length, 1);
});
test("script crash after upload commit, before receipt: resume adopts by externalRef, upload exactly once", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-crash-upload-"));
  const env = scriptEnv(dir, { FAKE_DC_UPLOAD_DELAY_MS: "60000" });
  const child = spawn(process.execPath, [path.join(pocDir, "run-poc.mjs")], { env, cwd: pocDir });
  assert.ok(await waitFor(() => fakeState(dir).documents.length === 1), "server committed upload");
  child.kill("SIGKILL");
  await new Promise((r) => child.on("close", r));
  assert.equal(pocState(dir).receipts.documentId, undefined); // crash before receipt
  ageLockPastStale(dir);
  const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
  assert.equal(resumed.code, 3, resumed.stdout + resumed.stderr); // awaiting-agent
  const state = pocState(dir);
  assert.equal(state.receipts.documentId, "doc_fake_1");
  assert.ok(state.receipts.runId);
  assert.equal(fakeState(dir).calls.filter((c) => c.method === "documents.upload").length, 1);
  assert.equal(fakeState(dir).documents.length, 1);
});
test("script crash after start commit, before receipt: same-key replay returns same run, one run created", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-crash-start-"));
  const env = scriptEnv(dir, { FAKE_DC_START_DELAY_MS: "60000" });
  const child = spawn(process.execPath, [path.join(pocDir, "run-poc.mjs")], { env, cwd: pocDir });
  assert.ok(await waitFor(() => fakeState(dir).runs.length === 1), "server committed start");
  child.kill("SIGKILL");
  await new Promise((r) => child.on("close", r));
  assert.equal(pocState(dir).receipts.runId, undefined);
  ageLockPastStale(dir);
  const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
  assert.equal(resumed.code, 3, resumed.stdout + resumed.stderr);
  assert.equal(pocState(dir).receipts.runId, "run_fake_1");
  assert.equal(fakeState(dir).runs.length, 1); // deduped replay, no second run
  const startKeys = fakeState(dir).calls.filter((c) => c.method === "fullProcessing.start").map((c) => c.idempotencyKey);
  assert.equal(new Set(startKeys).size, 1); // same key, never fresh
});
test("script P1-2/P2 expired outcome-unknown: multi-match externalRef fails closed, zero mutations", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-expired-multi-"));
  const env = scriptEnv(dir);
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  const ref = { type: "axemytax-phase0-application", id: "axemytax-phase0-app-script-test:axemytax-phase0-partner-script-test:partner-pan:g1:s1" };
  writeFileSync(path.join(dir, ".local/state.json"), JSON.stringify({
    intent: { seed: "script-test", orgId: "document-core-agent-staging",
              baseUrl: "https://document-core-api-601209013010.asia-south1.run.app", sdkVersion: "0.18.0", externalRef: ref,
              baseUrl: "https://document-core-api-601209013010.asia-south1.run.app", sdkVersion: "0.18.0",
              keys: { upload: idempotencyKey({ operation: "upload", seed: "script-test", applicationId: "axemytax-phase0-app-script-test", partnerId: "axemytax-phase0-partner-script-test", slot: "partner-pan", generation: 1, sequence: 1, contentSha256: "a".repeat(64), pinned: PINNED }), start: idempotencyKey({ operation: "start", seed: "script-test", applicationId: "axemytax-phase0-app-script-test", partnerId: "axemytax-phase0-partner-script-test", slot: "partner-pan", generation: 1, sequence: 1, contentSha256: "a".repeat(64), pinned: PINNED }) }, pinned: { ...PINNED }, contentSha256: "a".repeat(64),
              binding: { applicationId: "axemytax-phase0-app-script-test", partnerId: "axemytax-phase0-partner-script-test", slot: "partner-pan", generation: 1, sequence: 1, mappingProfileVersion: 1, baseRevisions: { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 } }, writtenAt: new Date(Date.now() - IDEMPOTENCY_RETENTION_MS - 1000).toISOString() },
    application: sampleApplication("script-test", 1), receipts: {}, appliedMarker: null,
  }));
  writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify({ calls: [], runs: [], config: {}, documents: [
    { id: "doc_a", externalRef: ref }, { id: "doc_b", externalRef: ref }] }));
  const resumed = await runScript("resume-poc.mjs", env);
  assert.equal(resumed.code, 5, resumed.stdout + resumed.stderr);
  const mutations = fakeState(dir).calls.filter((c) => ["documents.upload", "fullProcessing.start"].includes(c.method));
  assert.equal(mutations.length, 0); // never blind resubmission after expiry
});
test("script P1-2 expired start: unique existing run adopted by lookup, no resubmission", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-expired-start-"));
  const env = scriptEnv(dir);
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  writeFileSync(path.join(dir, ".local/state.json"), JSON.stringify({
    intent: { seed: "script-test", orgId: "document-core-agent-staging",
              baseUrl: "https://document-core-api-601209013010.asia-south1.run.app", sdkVersion: "0.18.0",
              externalRef: { type: "axemytax-phase0-application", id: "axemytax-phase0-app-script-test:axemytax-phase0-partner-script-test:partner-pan:g1:s1" },
              keys: { upload: idempotencyKey({ operation: "upload", seed: "script-test", applicationId: "axemytax-phase0-app-script-test", partnerId: "axemytax-phase0-partner-script-test", slot: "partner-pan", generation: 1, sequence: 1, contentSha256: "a".repeat(64), pinned: PINNED }), start: idempotencyKey({ operation: "start", seed: "script-test", applicationId: "axemytax-phase0-app-script-test", partnerId: "axemytax-phase0-partner-script-test", slot: "partner-pan", generation: 1, sequence: 1, contentSha256: "a".repeat(64), pinned: PINNED }) }, pinned: { ...PINNED }, contentSha256: "a".repeat(64),
              binding: { applicationId: "axemytax-phase0-app-script-test", partnerId: "axemytax-phase0-partner-script-test", slot: "partner-pan", generation: 1, sequence: 1, mappingProfileVersion: 1, baseRevisions: { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 } }, writtenAt: new Date(Date.now() - IDEMPOTENCY_RETENTION_MS - 1000).toISOString() },
    application: sampleApplication("script-test", 1), receipts: { documentId: "doc_fake_1" }, appliedMarker: null,
  }));
  writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify({ calls: [], config: {},
    documents: [{ id: "doc_fake_1", externalRef: { type: "axemytax-phase0-application", id: "axemytax-phase0-app-script-test:axemytax-phase0-partner-script-test:partner-pan:g1:s1" } }],
    runs: [{ id: "run_fake_1", documentId: "doc_fake_1", orgId: "document-core-agent-staging", status: "awaiting-agent",
             declaredDocumentTypeId: "pan",
             typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 1 },
             createdAt: new Date(Date.now() - IDEMPOTENCY_RETENTION_MS).toISOString(),
             effectiveProcessing: { processingPolicyId: "axemytax-phase0-processing", processingPolicyVersion: 1,
                                    mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1,
                                    documentTypeId: "pan" } }] }));
  const resumed = await runScript("resume-poc.mjs", env);
  assert.equal(resumed.code, 3, resumed.stdout + resumed.stderr);
  assert.equal(pocState(dir).receipts.runId, "run_fake_1");
  assert.equal(pocState(dir).receipts.recoveredAfterRetentionExpiry, true);
  assert.equal(fakeState(dir).calls.filter((c) => c.method === "fullProcessing.start").length, 0);
});
test("script P2 polling exhaustion is an explicit non-success outcome (exit 9)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-exhaust-"));
  const env = scriptEnv(dir, { FAKE_DC_STATUS: "processing", PHASE0_MAX_POLLS: "1" });
  const started = await runScript("run-poc.mjs", env);
  assert.equal(started.code, 0, started.stderr);
  const resumed = await runScript("resume-poc.mjs", env);
  assert.equal(resumed.code, 9, resumed.stdout + resumed.stderr);
  assert.match(resumed.stderr, /polling-exhausted/);
});
test("script P1-3 worker completion: wrong-org/unrelated claim never reaches poll; bound claim completes once", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-worker-"));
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
  const makeClaim = (overrides = {}) => [{
    taskId: "task_fake_1", orgId: "document-core-agent-staging", pipelineRunId: state.receipts.runId,
    stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
    claimId: "claim-1", leaseExpiresAt: lease,
    fencingToken: "fence-1", inputFingerprint: "fp-1",
    packet: packetFor(),
    ...overrides,
  }];
  writeFileSync(path.join(dir, ".local/result.json"), JSON.stringify({
    fencingToken: "fence-1", inputFingerprint: "fp-1", contractVersion: "1",
    output: { contractVersion: "1", fields: {
      panNumber: [{ rawValue: "AAAPZ1234C", confidence: 0.99, evidence: { page: null, quote: "AAAPZ1234C" } }],
      name: [{ rawValue: "SYNTHETIC TEST PARTNER", confidence: 0.99, evidence: { page: null, quote: "SYNTHETIC TEST PARTNER" } }] } },
  }));
  // Wrong authenticated org (fake workspace reports another org).
  writeFileSync(path.join(dir, ".local/claim.json"), JSON.stringify(makeClaim()));
  const wrongOrg = await runScript("complete-identification.mjs", scriptEnv(dir, { FAKE_DC_ORG: "some-other-org" }));
  assert.notEqual(wrongOrg.code, 0);
  assert.equal(existsSync(path.join(dir, "poll.log")), false);
  // Unrelated document in the right org.
  const unrelated = makeClaim(); unrelated[0].packet.document.id = "doc_someone_else";
  writeFileSync(path.join(dir, ".local/claim.json"), JSON.stringify(unrelated));
  const unrelatedRun = await runScript("complete-identification.mjs", env);
  assert.notEqual(unrelatedRun.code, 0);
  assert.equal(existsSync(path.join(dir, "poll.log")), false);
  // Correctly bound claim completes exactly once.
  const fake = fakeState(dir);
  fake.serverPacket = packetFor();
  fake.serverFencingToken = "fence-1";
  writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify(fake));
  writeFileSync(path.join(dir, ".local/claim.json"), JSON.stringify(makeClaim()));
  const ok = await runScript("complete-identification.mjs", env);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  const pollCalls = readFileSync(path.join(dir, "poll.log"), "utf8").trim().split("\n");
  assert.equal(pollCalls.length, 1);
  assert.match(pollCalls[0], /complete/);
});
test("bootstrap preflight: own phase0 register entries excluded, other workspace changes still trip", async () => {
  const { workspaceHashExcludingPhase0 } = await import("../lib/core.mjs");
  const before = { organizationId: "org", truncated: false, resources: { mappingProfiles: [{ id: "other-profile", version: 1 }] } };
  const afterOwn = { organizationId: "org", truncated: false, resources: { mappingProfiles: [
    { id: "other-profile", version: 1 }, { id: "axemytax-phase0-pan-to-partner", version: 2, status: "published" }] } };
  const afterOther = { organizationId: "org", truncated: false, resources: { mappingProfiles: [{ id: "other-profile", version: 2 }] } };
  assert.equal(workspaceHashExcludingPhase0(before), workspaceHashExcludingPhase0(afterOwn));
  assert.notEqual(workspaceHashExcludingPhase0(before), workspaceHashExcludingPhase0(afterOther));
});
