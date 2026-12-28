// Regression tests for independent re-review round 5 of PR #7 (2026-12-28).
// Verdict on 4ab6bfa: NOT READY narrowly. Residuals, each reproduced as a
// sequence before the fix (this file imports only exports that existed on
// 4ab6bfa, so fail-before is per-sequence, not import-only):
//  P1-1 deterministic intent identity never recomputed (keys OTHER-*,
//       externalRef.type other, sdkVersion 9.9.9, baseRevisions 999 all
//       passed; resume persisted another operation's start key result;
//       inflated base bypassed the stale fence and overwrote newer
//       extracted).
//  P2-1 adoption merge erased conflicting id/status carriers.
//  P2-2 acceptance/envelope extra identity carriers present-but-wrong
//       agreed; kind unvalidated; expectedOrgId absent disabled judging;
//       extraction garbage skipped.
//  P2-3 bootstrap created/published content never compared; validation
//       valid:true+errors proceeded; get null took the create path.
//  P2-4 status presence, not whitelist (acceptance garbage/failed
//       persisted; heartbeat expired + result.taskId other completed).
//  P2-5 upload receipt type/deletedAt/externalRef unjudged.
//  P2-6 isNotFound code-only (500/403+not_found true); fake SDK defaults
//       (start documentId echo, workspace truncated/resources defaults,
//       validate anything); truncated:{} hashed as complete evidence.
//  Minor: canonical Date/symbol-key collapse; marker outcome/appliedRuns
//       and receipts-without-effectiveProcessing unjudged.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  canonical, decideStarter, FIXTURE_LINES, idempotencyKey, PINNED, pinnedFor,
  pocStateErrors, reconcile, sha256, STAGING_BASE_URL, syntheticPdf,
  verifyCompletionFencing, verifyRunEnvelope, verifyStartAcceptance,
  workspaceHashExcludingPhase0,
} from "../lib/core.mjs";
import { isNotFound } from "../lib/env.mjs";
import { sampleApplication } from "../lib/fixture.mjs";
import { workspaceFor } from "./fixtures/valid-state.mjs";

const pocDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ORG = "document-core-agent-staging";
const effFor = (extra = {}) => ({
  processingPolicyId: "axemytax-phase0-processing", processingPolicyVersion: 1,
  mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1,
  documentTypeId: "pan", ...extra,
});
const FIXTURE_HASH = sha256(syntheticPdf(FIXTURE_LINES));
function goodState(extra = {}) {
  const app = sampleApplication("script-test", 1);
  const binding = {
    applicationId: app.applicationId, partnerId: app.partners[0].partnerId,
    slot: "partner-pan", generation: 1, sequence: 1, mappingProfileVersion: 1,
    baseRevisions: { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 },
  };
  const pinned = pinnedFor(1);
  const keys = {
    upload: idempotencyKey({ operation: "upload", seed: "script-test", ...binding, contentSha256: FIXTURE_HASH, pinned }),
    start: idempotencyKey({ operation: "start", seed: "script-test", ...binding, contentSha256: FIXTURE_HASH, pinned }),
  };
  return {
    intent: {
      seed: "script-test", orgId: ORG, contentSha256: FIXTURE_HASH, pinned,
      baseUrl: STAGING_BASE_URL, sdkVersion: "0.18.0",
      externalRef: { type: "axemytax-phase0-application",
                     id: `${app.applicationId}:${app.partners[0].partnerId}:partner-pan:g1:s1` },
      keys, binding, writtenAt: new Date().toISOString(),
    },
    application: app, receipts: {}, appliedMarker: null, ...extra,
  };
}
const starterRequest = (extra = {}) => {
  const app = sampleApplication("script-test", 1);
  return { seed: "script-test", generation: 1, sequence: 1, pinned: pinnedFor(1),
    contentSha256: FIXTURE_HASH, orgId: ORG, baseUrl: STAGING_BASE_URL, applicationId: app.applicationId,
    partnerId: app.partners[0].partnerId, slot: "partner-pan", ...extra };
};

// ---------- P1-1 deterministic identity recomputed ----------
test("R5 P1-1 pocStateErrors recomputes keys/externalRef/sdk/content/baseRevisions", () => {
  assert.deepEqual(pocStateErrors(goodState()), []);
  for (const mutate of [
    (s) => { s.intent.keys.upload = "OTHER-upload"; },
    (s) => { s.intent.keys.start = "OTHER-start"; },
    (s) => { s.intent.externalRef.type = "other-type"; },
    (s) => { s.intent.sdkVersion = "9.9.9"; },
    (s) => { s.intent.contentSha256 = "abc"; },
    (s) => { s.intent.contentSha256 = "b".repeat(64); }, // keys no longer recompute
    (s) => { s.intent.binding.baseRevisions.panNumber = 999; },
    (s) => { s.intent.binding.baseRevisions.name = 999; },
  ]) {
    const corrupt = goodState(); mutate(corrupt);
    assert.ok(pocStateErrors(corrupt).length > 0, JSON.stringify(corrupt.intent.keys));
  }
});
test("R5 P1-1 starter sameIdentity: another operation's start key never already-started/recover", () => {
  const state = goodState();
  state.receipts = { documentId: "doc-1", runId: "run-1", startStatus: "awaiting-agent", effectiveProcessing: effFor() };
  assert.equal(decideStarter(state, starterRequest()).action, "already-started");
  const other = goodState();
  other.intent.keys.start = idempotencyKey({ operation: "start", seed: "script-test",
    ...other.intent.binding, sequence: 2, contentSha256: FIXTURE_HASH, pinned: pinnedFor(1) });
  other.receipts = { documentId: "doc-1" };
  assert.equal(decideStarter(other, starterRequest()).action, "existing-intent-unresolved");
  const inflated = goodState();
  inflated.intent.binding.baseRevisions.panNumber = 999;
  assert.equal(decideStarter(inflated, starterRequest()).action, "existing-intent-unresolved");
});
test("R5 P1-1 reconcile inflated base snapshot never overwrites newer extracted", () => {
  const app = sampleApplication("script-test", 1);
  app.partners[0].fields.panNumber = { value: "AAAPZ9999C", source: "extracted", revision: 2, provenance: null, tombstone: false };
  const binding = { applicationId: app.applicationId, partnerId: app.partners[0].partnerId,
    slot: "partner-pan", generation: 1, sequence: 1, documentId: "doc-1", runId: "run-1",
    mappingProfileVersion: 1, baseRevisions: { panNumber: 999, name: 3, fatherName: 5, dateOfBirth: 2 } };
  const result = reconcile(app, binding, { partner: { panNumber: "AAAPZ1234C" } });
  assert.equal(result.application.partners[0].fields.panNumber.value, "AAAPZ9999C");
  assert.ok(result.conflictsAdded.some((c) => c.field === "panNumber"));
});

// ---------- P2-2/P2-4 acceptance + envelope carriers / status whitelist ----------
test("R5 P2-2/P2-4 acceptance: extra carriers judged, status whitelisted, org required", () => {
  const ctx = { documentId: "doc-1", pinned: { ...PINNED }, expectedOrgId: ORG };
  const good = { fullProcessingRunId: "run-1", pipelineRunId: "run-1", documentId: "doc-1",
                 status: "awaiting-agent", effectiveProcessing: effFor() };
  assert.equal(verifyStartAcceptance(good, ctx).valid, true);
  for (const bad of [
    { ...good, id: "run_OTHER" },
    { ...good, runId: "run_OTHER" },
    { ...good, status: "garbage" },
    { ...good, status: "failed" },
    { ...good, effectiveProcessing: effFor({ processingPolicy: { id: "axemytax-phase0-processing", version: 999 } }) },
    { ...good, effectiveProcessing: effFor({ mappingProfile: { id: "OTHER", version: 1 } }) },
    { ...good, effectiveProcessing: effFor({ documentType: { id: "aadhaar", version: 1 } }) },
  ]) assert.equal(verifyStartAcceptance(bad, ctx).valid, false, JSON.stringify(bad.status));
  const noOrgCtx = { documentId: "doc-1", pinned: { ...PINNED } };
  assert.equal(verifyStartAcceptance({ ...good, orgId: "OTHER-ORG" }, noOrgCtx).valid, false);
  assert.equal(verifyStartAcceptance(good, noOrgCtx).valid, false);
});
test("R5 P2-2/P2-4 envelope: extra carriers judged, kind validated, extraction shape", () => {
  const ctx = { runId: "run-1", documentId: "doc-1", pinned: { ...PINNED }, expectedOrgId: ORG };
  const status = { status: "complete", fullProcessingRunId: "run-1", pipelineRunId: "run-1",
                   documentId: "doc-1", effectiveProcessing: effFor() };
  const mapping = { id: "map-1", orgId: ORG, profileId: "axemytax-phase0-pan-to-partner",
    profileVersion: 1, output: { partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER" } } };
  const result = { ...status, mappingResult: mapping };
  assert.equal(verifyRunEnvelope(result, { ...ctx, kind: "result" }).valid, true);
  for (const [env, kind] of [
    [{ ...status, id: "run_OTHER" }, "status"],
    [{ ...status, runId: "run_OTHER" }, "status"],
    [{ ...status, status: "garbage" }, "status"],
    [{ ...status, effectiveProcessing: effFor({ processingPolicy: { id: "OTHER", version: 1 } }) }, "status"],
    [{ ...status, mappingResult: { ...mapping, orgId: "OTHER-ORG" } }, "status"],
    [{ ...result, mappingResult: { ...mapping, documentId: "doc_OTHER" } }, "result"],
    [{ ...result, mappingResult: { ...mapping, runId: "run_OTHER" } }, "result"],
    [{ ...result, mappingResult: { ...mapping, fullProcessingRunId: "run_OTHER" } }, "result"],
    [{ ...result, extraction: "garbage" }, "result"],
    [{ ...result, extraction: { orgId: "OTHER-ORG", documentId: "doc-1" } }, "result"],
    [{ ...result, extraction: { orgId: ORG, documentId: "doc_OTHER" } }, "result"],
  ]) assert.equal(verifyRunEnvelope(env, { ...ctx, kind }).valid, false, kind);
  // kind absent/invalid never defaults to the weaker status check.
  const emptyMapping = { ...result, mappingResult: { ...mapping, output: {} } };
  assert.equal(verifyRunEnvelope(emptyMapping, ctx).valid, false);
  assert.equal(verifyRunEnvelope(result, { ...ctx, kind: "garbage" }).valid, false);
  const noOrgCtx = { runId: "run-1", documentId: "doc-1", pinned: { ...PINNED }, kind: "status" };
  assert.equal(verifyRunEnvelope({ ...status, orgId: "OTHER-ORG" }, noOrgCtx).valid, false);
  assert.equal(verifyRunEnvelope(status, noOrgCtx).valid, false);
});

// ---------- P2-6 isNotFound / workspace truncation ----------
test("R5 P2-6 isNotFound requires 404 AND code-compatible", () => {
  assert.equal(isNotFound({ status: 500, code: "not_found" }), false);
  assert.equal(isNotFound({ status: 403, code: "not_found" }), false);
  assert.equal(isNotFound({ code: "not_found" }), false);
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  assert.equal(isNotFound({ status: 404 }), true);
  assert.equal(isNotFound({ statusCode: 404, code: "not_found" }), true);
  assert.equal(isNotFound({ status: 404, code: "tenant_mismatch" }), false);
});
test("R5 P2-6 workspace truncation shape judged: truncated:{} is incomplete evidence", () => {
  assert.throws(() => workspaceHashExcludingPhase0(
    { organizationId: "o", truncated: {}, resources: {} }), TypeError);
  assert.throws(() => workspaceHashExcludingPhase0(
    { organizationId: "o", truncated: false, resources: {} }), TypeError);
  assert.throws(() => workspaceHashExcludingPhase0(
    { organizationId: "o", truncated: { mappingProfiles: false }, resources: {} }), TypeError);
  assert.throws(() => workspaceHashExcludingPhase0(
    { organizationId: "o", truncated: { mappingProfiles: false, extraKind: false },
      resources: { mappingProfiles: [] } }), TypeError);
  // Round 6: only the full real register shape hashes.
  assert.equal(typeof workspaceHashExcludingPhase0(workspaceFor()), "string");
});

// ---------- Minor: canonical / marker / receipts-without-eff ----------
test("R5 minor canonical Date and symbol keys never collapse into {}", () => {
  assert.notEqual(canonical({ d: new Date(0) }), canonical({}));
  assert.notEqual(canonical({ d: new Date(0) }), canonical({ d: new Date(1000) }));
  assert.throws(() => canonical({ [Symbol("x")]: 1 }), TypeError);
  assert.throws(() => canonical({ m: new Map() }), TypeError);
});
test("R5 minor marker outcome/appliedRuns and receipts-without-eff judged", () => {
  const applied = goodState();
  applied.receipts = { documentId: "doc-1", runId: "run-1", startStatus: "awaiting-agent",
    effectiveProcessing: effFor(), mappingResultId: "map-1", finalStatus: "complete" };
  applied.application.appliedRuns = ["run-1"];
  applied.appliedMarker = { runId: "run-1", at: new Date().toISOString(), outcome: "applied", duplicateOutcome: "duplicate" };
  assert.deepEqual(pocStateErrors(applied), []);
  for (const mutate of [
    (s) => { s.appliedMarker.outcome = "garbage"; },
    (s) => { s.appliedMarker.duplicateOutcome = "applied"; },
    (s) => { s.application.appliedRuns = []; },
    (s) => { delete s.receipts.effectiveProcessing; },
    (s) => { s.receipts.startStatus = "garbage"; },
    (s) => { s.receipts.finalStatus = "failed"; },
  ]) {
    const corrupt = structuredClone(applied); mutate(corrupt);
    assert.ok(pocStateErrors(corrupt).length > 0);
  }
  const noEff = goodState();
  noEff.receipts = { documentId: "doc-1", runId: "run-1" };
  assert.ok(pocStateErrors(noEff).length > 0);
});
test("R5 P2-4 completion fencing judges result taskId carrier", () => {
  const claim = { taskId: "task-1", fencingToken: "f", inputFingerprint: "fp" };
  assert.equal(verifyCompletionFencing(claim,
    { fencingToken: "f", inputFingerprint: "fp" }).valid, true);
  assert.equal(verifyCompletionFencing(claim,
    { taskId: "task_OTHER", fencingToken: "f", inputFingerprint: "fp" }).valid, false);
});

// ---------- Script-level sequences ----------
const fakeSdk = path.join(pocDir, "test/fixtures/fake-sdk/index.js");
function scriptEnv(dir, extra = {}) {
  return {
    ...process.env,
    PHASE0_STATE_DIR: path.join(dir, ".local"),
    PHASE0_FIXTURE_SEED: "script-test",
    DOCUMENT_CORE_SDK_PATH: fakeSdk,
    DOCUMENT_CORE_BASE_URL: STAGING_BASE_URL,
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
const fakeState = (dir) => { try { return JSON.parse(readFileSync(path.join(dir, "fake-dc.json"), "utf8")); } catch { return { calls: [], documents: [], runs: [], config: {} }; } };
const pocState = (dir) => JSON.parse(readFileSync(path.join(dir, ".local/state.json"), "utf8"));
function seedState(dir, state, fake) {
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  writeFileSync(path.join(dir, ".local/state.json"), JSON.stringify(state));
  if (fake) writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify(fake));
}
const mutations = (dir) => fakeState(dir).calls.filter((c) =>
  ["documents.upload", "fullProcessing.start", "documents.delete"].includes(c.method)
  || /\.(create|publish|archive)$/.test(c.method));
async function startedDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const started = await runScript("run-poc.mjs", scriptEnv(dir));
  assert.equal(started.code, 0, started.stdout + started.stderr);
  return dir;
}

test("script R5 P1-1 resume with another operation's start key: corrupt, zero start calls", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r5-otherkey-"));
  const state = goodState();
  state.intent.keys.start = idempotencyKey({ operation: "start", seed: "script-test",
    ...state.intent.binding, sequence: 2, contentSha256: FIXTURE_HASH, pinned: pinnedFor(1) });
  state.receipts = { documentId: "doc_fake_1" };
  seedState(dir, state, { calls: [], runs: [], config: {},
    documents: [{ id: "doc_fake_1", orgId: ORG, externalRef: state.intent.externalRef }] });
  const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
  assert.equal(resumed.code, 11, resumed.stdout + resumed.stderr);
  assert.equal(fakeState(dir).calls.filter((c) => c.method === "fullProcessing.start").length, 0);
  assert.equal(pocState(dir).receipts.runId, undefined);
});

test("script R5 P2-1 adoption merge never erases conflicting carriers", async () => {
  const expiredState = () => {
    const state = goodState();
    state.intent.writtenAt = new Date(Date.now() - 25 * 3600_000).toISOString();
    state.receipts = { documentId: "doc_fake_1" };
    return state;
  };
  const runRecord = (extra = {}) => ({
    id: "run_fake_1", documentId: "doc_fake_1", orgId: ORG, status: "awaiting-agent",
    declaredDocumentTypeId: "pan",
    typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 1 },
    createdAt: new Date(Date.now() - 24 * 3600_000).toISOString(),
    effectiveProcessing: effFor(), ...extra,
  });
  // Reviewer sequence: record id run_fake_1, full run_OTHER, pipeline run_OTHER2.
  const dir1 = mkdtempSync(path.join(tmpdir(), "phase0-r5-adopt-ids-"));
  seedState(dir1, expiredState(), { calls: [], config: {},
    documents: [{ id: "doc_fake_1", orgId: ORG }],
    runs: [runRecord({ fullProcessingRunId: "run_OTHER", pipelineRunId: "run_OTHER2" })] });
  const conflict = await runScript("resume-poc.mjs", scriptEnv(dir1));
  assert.equal(conflict.code, 5, conflict.stdout + conflict.stderr);
  assert.equal(pocState(dir1).receipts.runId, undefined);
  // Status disagreement between record and envelope is never merged away.
  const dir2 = mkdtempSync(path.join(tmpdir(), "phase0-r5-adopt-status-"));
  seedState(dir2, expiredState(), { calls: [], config: {},
    documents: [{ id: "doc_fake_1", orgId: ORG }],
    runs: [runRecord({ status: "processing" })] });
  const disagreement = await runScript("resume-poc.mjs",
    scriptEnv(dir2, { FAKE_DC_STATUS: "awaiting-agent" }));
  assert.equal(disagreement.code, 5, disagreement.stdout + disagreement.stderr);
  assert.equal(pocState(dir2).receipts.runId, undefined);
  // Agreeing record+envelope still adopts exactly that run.
  const dir3 = mkdtempSync(path.join(tmpdir(), "phase0-r5-adopt-ok-"));
  seedState(dir3, expiredState(), { calls: [], config: {},
    documents: [{ id: "doc_fake_1", orgId: ORG }], runs: [runRecord()] });
  const adopted = await runScript("resume-poc.mjs", scriptEnv(dir3));
  assert.equal(adopted.code, 3, adopted.stdout + adopted.stderr);
  assert.equal(pocState(dir3).receipts.runId, "run_fake_1");
  assert.deepEqual(pocState(dir3).receipts.effectiveProcessing, effFor());
});

test("script R5 P2-3 bootstrap created/published drift, validation errors, get null fail closed", async () => {
  for (const [name, extra] of [
    ["create-drift", { FAKE_DC_CREATE_DRIFT: "1" }],
    ["publish-drift", { FAKE_DC_PUBLISH_DRIFT: "1" }],
    ["validate-errors", { FAKE_DC_VALIDATE_ERRORS: "1" }],
    ["get-null", { FAKE_DC_GET_NULL: "1" }],
  ]) {
    const dir = mkdtempSync(path.join(tmpdir(), `phase0-r5-boot-${name}-`));
    mkdirSync(path.join(dir, ".local"), { recursive: true });
    const boot = await runScript("bootstrap-config.mjs", scriptEnv(dir, extra));
    assert.notEqual(boot.code, 0, `${name}: ${boot.stdout}${boot.stderr}`);
    assert.equal(existsSync(path.join(dir, ".local/bootstrap-evidence.json")), false, name);
    if (name === "validate-errors" || name === "get-null") {
      assert.equal(mutations(dir).length, 0, name);
    }
    if (name === "create-drift") {
      assert.equal(fakeState(dir).calls.filter((c) => c.method.endsWith(".publish")).length, 0);
    }
  }
  // Undrifted bootstrap still succeeds end to end.
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r5-boot-ok-"));
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  const ok = await runScript("bootstrap-config.mjs", scriptEnv(dir));
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
});

test("script R5 P2-4/P2-5 acceptance garbage status and upload receipt identity fail closed", async () => {
  for (const [name, extra] of [
    ["accept-garbage", { FAKE_DC_STATUS: "garbage" }],
    ["accept-failed", { FAKE_DC_STATUS: "failed" }],
    ["upload-type", { FAKE_DC_UPLOAD_TYPE: "aadhaar", FAKE_DC_UPLOAD_EXTERNAL_REF: "1" }],
    ["upload-deleted", { FAKE_DC_UPLOAD_DELETED_AT: "garbage", FAKE_DC_UPLOAD_EXTERNAL_REF: "1" }],
    ["upload-no-extref", { FAKE_DC_UPLOAD_NO_EXTERNAL_REF: "1" }],
  ]) {
    const dir = mkdtempSync(path.join(tmpdir(), `phase0-r5-${name}-`));
    const started = await runScript("run-poc.mjs", scriptEnv(dir, extra));
    assert.notEqual(started.code, 0, `${name}: ${started.stdout}${started.stderr}`);
    const state = pocState(dir);
    assert.equal(state.receipts.runId, undefined, name);
  }
});

test("script R5 P2-4 heartbeat expired status + result.taskId other never completes", async () => {
  const dir = await startedDir("phase0-r5-heartbeat-");
  const state = pocState(dir);
  const lease = new Date(Date.now() + 300_000).toISOString();
  const ocr = "Name\nSYNTHETIC TEST PARTNER\nPermanent Account Number\nAAAPZ1234C";
  const packet = { taskId: "task_fake_1", orgId: ORG, pipelineRunId: state.receipts.runId,
    stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
    inputFingerprint: "fp-1", leaseExpiresAt: lease,
    pinnedVersions: { documentType: { id: "pan", version: 1 } },
    document: { id: state.receipts.documentId, type: "pan" },
    input: { extractedText: ocr, document: { documentId: state.receipts.documentId } } };
  writeFileSync(path.join(dir, ".local/claim.json"), JSON.stringify([{
    taskId: "task_fake_1", orgId: ORG, pipelineRunId: state.receipts.runId,
    stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
    claimId: "claim-1", leaseExpiresAt: lease, fencingToken: "fence-1", inputFingerprint: "fp-1",
    packet }]));
  writeFileSync(path.join(dir, ".local/result.json"), JSON.stringify({
    taskId: "task_OTHER", fencingToken: "fence-1", inputFingerprint: "fp-1", contractVersion: "1",
    output: { contractVersion: "1", fields: {
      panNumber: [{ rawValue: "AAAPZ1234C", confidence: 0.99, evidence: { page: null, quote: "AAAPZ1234C" } }],
      name: [{ rawValue: "SYNTHETIC TEST PARTNER", confidence: 0.99, evidence: { page: null, quote: "SYNTHETIC TEST PARTNER" } }] } } }));
  const fake = fakeState(dir);
  fake.serverPacket = packet; fake.serverFencingToken = "fence-1";
  writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify(fake));
  const completed = await runScript("complete-identification.mjs",
    scriptEnv(dir, { FAKE_DC_HEARTBEAT_STATUS: "expired" }));
  assert.notEqual(completed.code, 0, completed.stdout + completed.stderr);
  assert.equal(existsSync(path.join(dir, "poll.log")), false);
});

test("R5 P2-6 fake SDK real-shape: start documentId not echoed, validate judged, workspace shape", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r5-fake-"));
  process.env.FAKE_DC_STATE = path.join(dir, "fake-dc.json");
  writeFileSync(process.env.FAKE_DC_STATE, JSON.stringify({ calls: [], documents: [], runs: [], config: {} }));
  const fake = await import("./fixtures/fake-sdk/index.js");
  const consumer = new fake.ConsumerClient();
  const config = new fake.ConfigurationClient();
  assert.equal((await config.validate({ kind: "garbage", record: { id: "x" } })).valid, false);
  const workspace = await config.workspace();
  assert.ok(Object.keys(workspace.resources).length > 0);
  assert.ok(Object.keys(workspace.truncated).length > 0);
  const upload = await consumer.documents.upload(
    { externalRefType: "axemytax-phase0-application", externalRefId: "ref-1" },
    { idempotencyKey: "k-up" });
  assert.equal(upload.document.externalRef.id, "ref-1");
  const started = await consumer.fullProcessing.start(upload.document.id, {
    declaredDocumentTypeId: "pan", mappingProfileId: "axemytax-phase0-pan-to-partner",
    mappingProfileVersion: 1, processingPolicyId: "axemytax-phase0-processing",
    processingPolicyVersion: 1 }, { idempotencyKey: "k-start" });
  // Same key replayed against a different document id must not echo it.
  const replay = await consumer.fullProcessing.start("doc_OTHER", {
    declaredDocumentTypeId: "pan", mappingProfileId: "axemytax-phase0-pan-to-partner",
    mappingProfileVersion: 1, processingPolicyId: "axemytax-phase0-processing",
    processingPolicyVersion: 1 }, { idempotencyKey: "k-start" });
  assert.equal(replay.documentId, upload.document.id);
  assert.equal(replay.fullProcessingRunId, started.fullProcessingRunId);
});
