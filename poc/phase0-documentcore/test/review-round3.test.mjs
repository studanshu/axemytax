// Regression tests for independent re-review round 3 of PR #7 (2026-12-28).
// Class: absence-as-agreement. Sequences named before the fix:
//  1. Worker fencing compared two LOCAL files: a rotated/stale token
//     copied consistently into claim.json + result.json passed the gate.
//  2. Adoption identity one-sided: documentTypeVersion uncompared; an
//     absent pinned side matched an absent run side.
//  3. Absent externalRef/orgId/bootstrap-404 paths agreed by default.
//  4. Reconcile corrupt-state NaN bypasses (slot generation, sequence,
//     field revision) disabled every fence comparison.
//  5. Lock claim wording overstated what probes prove (docs; NaN timing
//     inputs could steal a fresh lock).
// Plus the full class audit: canonical absence collapse, default pins,
// nested/flat mapping fallthrough, empty applied marker, unknown run
// status polling, null config defaults, truncated workspace register,
// absent upload/start receipt identity, cleanup absence-as-cleaned.
// Script-level tests spawn the real scripts against the fake SDK and
// assert poll/mutation counts, not just exit codes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  acquireLock, assertStagingEnvironment, atomicWriteJson, boundedInt, canonical,
  decideResume, decideStarter, idempotencyKey, normalizeValue, partnerValuesFromMapping,
  PINNED, pinnedFor, pocStateErrors, readStateFile, reconcile, sameConfigContent,
  selectExpiredStartRun, selectExternalRefMatch, STAGING_BASE_URL, stateLockPath,
  validateIdentification, verifyClaimBinding, verifyServerPacketBinding,
  workspaceHashExcludingPhase0,
} from "../lib/core.mjs";
import { sampleApplication } from "../lib/fixture.mjs";

const pocDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ORG = "document-core-agent-staging";
const output = { partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER", fatherName: "SYNTHETIC FATHER", dateOfBirth: "01/01/1990" } };
const binding = (app, extra = {}) => ({
  applicationId: app.applicationId, partnerId: app.partners[0].partnerId, slot: "partner-pan",
  generation: 1, documentId: "doc-1", runId: "run-1", sequence: 1, mappingProfileVersion: 1,
  baseRevisions: { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 }, ...extra,
});

// ---------- 1. Worker fencing bound to server packet ----------
const LEASE = new Date(Date.now() + 300_000).toISOString();
const OCR = "Name\nSYNTHETIC TEST PARTNER\nPermanent Account Number\nAAAPZ1234C";
const packetFor = (extra = {}) => ({
  taskId: "task-1", orgId: ORG, pipelineRunId: "run-1", stageId: "stage-1",
  stageType: "information-identification", contractVersion: "1",
  inputFingerprint: "fp-1", leaseExpiresAt: LEASE,
  pinnedVersions: { documentType: { id: "pan", version: 1 } },
  document: { id: "doc-1", type: "pan" },
  input: { extractedText: OCR, document: { documentId: "doc-1" } }, ...extra,
});
const claimFor = (extra = {}) => ({
  taskId: "task-1", orgId: ORG, pipelineRunId: "run-1", stageId: "stage-1",
  stageType: "information-identification", contractVersion: "1", claimId: "claim-1",
  leaseExpiresAt: LEASE, fencingToken: "fence-1", inputFingerprint: "fp-1",
  packet: packetFor(), ...extra,
});
const resultFor = (extra = {}) => ({ fencingToken: "fence-1", inputFingerprint: "fp-1", contractVersion: "1", output: {}, ...extra });
const stateFor = () => ({ intent: { orgId: ORG, pinned: { ...PINNED } }, receipts: { documentId: "doc-1", runId: "run-1" } });
const auth = { authenticatedOrgId: ORG };

test("R3-1 server packet binding: exact identity passes; rotated lease / expired / absent fields fail", () => {
  assert.equal(verifyServerPacketBinding(stateFor(), claimFor(), resultFor(), packetFor(), auth).valid, true);
  // Rotated token sequence: task re-claimed, server lease moved; local
  // claim+result still agree with each other on the OLD lease/token.
  const rotated = packetFor({ leaseExpiresAt: new Date(Date.now() + 600_000).toISOString() });
  assert.equal(verifyServerPacketBinding(stateFor(), claimFor(), resultFor(), rotated, auth).valid, false);
  // Expired lease (claim and server agree, but in the past).
  const past = new Date(Date.now() - 1000).toISOString();
  const expiredClaim = claimFor({ leaseExpiresAt: past }); expiredClaim.packet = packetFor({ leaseExpiresAt: past });
  assert.equal(verifyServerPacketBinding(stateFor(), expiredClaim, resultFor(), packetFor({ leaseExpiresAt: past }), auth).valid, false);
  // Absent server fingerprint / pinned version / OCR never agrees.
  const noFp = packetFor(); delete noFp.inputFingerprint;
  assert.equal(verifyServerPacketBinding(stateFor(), claimFor(), resultFor(), noFp, auth).valid, false);
  const noPin = packetFor(); delete noPin.pinnedVersions;
  assert.equal(verifyServerPacketBinding(stateFor(), claimFor(), resultFor(), noPin, auth).valid, false);
  const wrongPinVersion = packetFor({ pinnedVersions: { documentType: { id: "pan", version: 2 } } });
  assert.equal(verifyServerPacketBinding(stateFor(), claimFor(), resultFor(), wrongPinVersion, auth).valid, false);
  // Locally fabricated OCR pair: local packet text differs from server.
  const fabricated = claimFor(); fabricated.packet = packetFor({ input: { extractedText: "FABRICATED", document: { documentId: "doc-1" } } });
  assert.equal(verifyServerPacketBinding(stateFor(), fabricated, resultFor(), packetFor(), auth).valid, false);
  // Absent claim lease / result contract version.
  const noLease = claimFor(); delete noLease.leaseExpiresAt;
  assert.equal(verifyServerPacketBinding(stateFor(), noLease, resultFor(), packetFor(), auth).valid, false);
  const noContract = resultFor(); delete noContract.contractVersion;
  assert.equal(verifyServerPacketBinding(stateFor(), claimFor(), noContract, packetFor(), auth).valid, false);
});
test("R3-1 claim binding: absent pinned side never defaults; absent claimId fails", () => {
  assert.equal(verifyClaimBinding(stateFor(), claimFor(), auth).valid, true);
  const partialPins = stateFor(); partialPins.intent.pinned = { documentTypeId: "pan" };
  assert.equal(verifyClaimBinding(partialPins, claimFor(), auth).valid, false);
  const noPins = stateFor(); delete noPins.intent.pinned;
  assert.equal(verifyClaimBinding(noPins, claimFor(), auth).valid, false);
  const noClaimId = claimFor(); delete noClaimId.claimId;
  assert.equal(verifyClaimBinding(stateFor(), noClaimId, auth).valid, false);
});

// ---------- 2. Adoption two-sided identity ----------
const runFor = (extra = {}) => ({
  id: "run-1", documentId: "doc-1", orgId: ORG, status: "awaiting-agent",
  declaredDocumentTypeId: "pan",
  typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 1 },
  createdAt: new Date(Date.now() + 1000).toISOString(),
  effectiveProcessing: { processingPolicyId: "axemytax-phase0-processing", processingPolicyVersion: 1,
                         mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1,
                         documentTypeId: "pan" },
  ...extra,
});
const adoptCtx = (extra = {}) => ({ pinned: { ...PINNED }, documentId: "doc-1", expectedOrgId: ORG, intentWrittenAt: new Date().toISOString(), ...extra });
test("R3-2 adoption: documentTypeVersion compared two-sided; absent either side fails closed", () => {
  assert.equal(selectExpiredStartRun([runFor()], adoptCtx()).outcome, "unique");
  // Version mismatch on the run side (typeResolution, the real carrier).
  assert.equal(selectExpiredStartRun(
    [runFor({ typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 2 } })],
    adoptCtx()).outcome, "not-found");
  // Version absent on the run side (nowhere in the record).
  const noVersion = runFor(); delete noVersion.typeResolution;
  assert.equal(selectExpiredStartRun([noVersion], adoptCtx()).outcome, "not-found");
  // Org absent/mismatched on the run record; declared type disagrees.
  const noOrg = runFor(); delete noOrg.orgId;
  assert.equal(selectExpiredStartRun([noOrg], adoptCtx()).outcome, "not-found");
  assert.equal(selectExpiredStartRun([runFor({ declaredDocumentTypeId: "aadhaar" })], adoptCtx()).outcome, "not-found");
  // Version absent on the pinned side.
  const partialPinned = { ...PINNED }; delete partialPinned.documentTypeVersion;
  assert.equal(selectExpiredStartRun([runFor()], adoptCtx({ pinned: partialPinned })).outcome, "not-found");
  // The one-sided hole: pinned absent AND run pins absent (ids present).
  const bareRun = { id: "run-x", documentId: "doc-1", status: "awaiting-agent",
                    createdAt: new Date(Date.now() + 1000).toISOString(),
                    effectiveProcessing: { processingPolicyId: "axemytax-phase0-processing",
                                           mappingProfileId: "axemytax-phase0-pan-to-partner" } };
  assert.equal(selectExpiredStartRun([bareRun], adoptCtx({ pinned: undefined })).outcome, "not-found");
  assert.equal(selectExpiredStartRun([bareRun], adoptCtx()).outcome, "not-found");
  // Absent documentId on both sides; absent status; conflicting run ids.
  const noDoc = runFor(); delete noDoc.documentId;
  assert.equal(selectExpiredStartRun([noDoc], adoptCtx({ documentId: undefined })).outcome, "not-found");
  const noStatus = runFor(); delete noStatus.status;
  assert.equal(selectExpiredStartRun([noStatus], adoptCtx()).outcome, "not-found");
  assert.equal(selectExpiredStartRun([runFor({ fullProcessingRunId: "run-OTHER" })], adoptCtx()).outcome, "not-found");
});

// ---------- 3. Absent externalRef / orgId / bootstrap paths ----------
test("R3-3 externalRef: absent ref never matches absent doc ref; id-less doc never adopted", () => {
  assert.equal(selectExternalRefMatch([{ id: "d1" }], undefined).outcome, "not-found");
  assert.equal(selectExternalRefMatch([{ id: "d1" }], {}).outcome, "not-found");
  assert.equal(selectExternalRefMatch([{ externalRef: { type: "t", id: "x" } }], { type: "t", id: "x" }).outcome, "not-found");
  assert.equal(selectExternalRefMatch([{ id: "d1", externalRef: { type: "t", id: "x" } }], { type: "t", id: "x" }).outcome, "unique");
  assert.throws(() => selectExternalRefMatch(null, { type: "t", id: "x" }), TypeError);
});
test("R3-3 env guard: absent org fails; explicit orgIdPending is the only org-less phase", () => {
  assert.throws(() => assertStagingEnvironment({ baseUrl: STAGING_BASE_URL, sdkVersion: "0.18.0" }), /absent org never agrees/);
  assert.throws(() => assertStagingEnvironment({ baseUrl: STAGING_BASE_URL, sdkVersion: "0.18.0", orgId: null }), /environment guard/);
  assert.equal(assertStagingEnvironment({ baseUrl: STAGING_BASE_URL, sdkVersion: "0.18.0", orgIdPending: true }).ok, true);
  assert.equal(assertStagingEnvironment({ baseUrl: STAGING_BASE_URL, sdkVersion: "0.18.0", orgId: ORG }).ok, true);
});
test("R3-3 persisted state shape: absent externalRef/orgId/keys/pinned are named errors", () => {
  const goodApp = sampleApplication("s", 1);
  const good = {
    intent: { seed: "s", orgId: ORG, contentSha256: "a".repeat(64), pinned: { ...PINNED },
              baseUrl: STAGING_BASE_URL, sdkVersion: "0.18.0",
              externalRef: { type: "axemytax-phase0-application",
                             id: `${goodApp.applicationId}:${goodApp.partners[0].partnerId}:partner-pan:g1:s1` },
              keys: { upload: idempotencyKey({ operation: "upload", seed: "s", applicationId: goodApp.applicationId, partnerId: goodApp.partners[0].partnerId, slot: "partner-pan", generation: 1, sequence: 1, contentSha256: "a".repeat(64), pinned: PINNED }),
                      start: idempotencyKey({ operation: "start", seed: "s", applicationId: goodApp.applicationId, partnerId: goodApp.partners[0].partnerId, slot: "partner-pan", generation: 1, sequence: 1, contentSha256: "a".repeat(64), pinned: PINNED }) },
              binding: { applicationId: goodApp.applicationId, partnerId: goodApp.partners[0].partnerId,
                         slot: "partner-pan", generation: 1, sequence: 1,
                         mappingProfileVersion: 1,
                         baseRevisions: { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 } },
              writtenAt: new Date().toISOString() },
    application: goodApp, receipts: {}, appliedMarker: null,
  };
  assert.deepEqual(pocStateErrors(good), []);
  for (const mutate of [
    (s) => { delete s.intent.externalRef; },
    (s) => { delete s.intent.orgId; },
    (s) => { delete s.intent.keys; },
    (s) => { delete s.intent.pinned.documentTypeVersion; },
    (s) => { s.appliedMarker = {}; },
    (s) => { s.receipts = { runId: "r" }; },
  ]) {
    const corrupt = structuredClone(good); mutate(corrupt);
    assert.ok(pocStateErrors(corrupt).length > 0);
  }
});

// ---------- 4. Reconcile corrupt-state NaN bypasses ----------
test("R3-4 reconcile: NaN/string/absent corrupt state rejected fail-closed", () => {
  const cases = [
    (app) => { app.partners[0].slotState = { "partner-pan": { generation: NaN, lastAppliedSequence: 99 } }; },
    (app) => { app.partners[0].slotState = { "partner-pan": { generation: 1, lastAppliedSequence: NaN } }; },
    (app) => { app.partners[0].fields.panNumber.revision = NaN; },
    (app) => { app.partners[0].fields.panNumber.revision = "0"; },
    (app) => { delete app.status; },
    (app) => { delete app.partners[0].removed; },
    (app) => { delete app.partners[0].fields.panNumber; },
    (app) => { delete app.partners[0].slotState; },
    (app) => { app.partners.push(structuredClone(app.partners[0])); },
    (app) => { app.appliedRuns = [null]; },
    (app) => { app.conflicts = [null]; },
  ];
  for (const mutate of cases) {
    const app = sampleApplication("phase0-001", 1); mutate(app);
    assert.throws(() => reconcile(app, binding(app), output), TypeError);
  }
  // Binding identity absent never defaults.
  const app = sampleApplication("phase0-001", 1);
  const noDoc = binding(app); delete noDoc.documentId;
  assert.throws(() => reconcile(app, noDoc, output), TypeError);
  const noVersion = binding(app); delete noVersion.mappingProfileVersion;
  assert.throws(() => reconcile(app, noVersion, output), TypeError);
  // Duplicate runId in ANOTHER application's registry quarantines.
  const other = sampleApplication("phase0-001", 1); other.appliedRuns = ["run-1"];
  const wrongApp = reconcile(other, binding(other, { applicationId: "some-other-app" }), output);
  assert.equal(wrongApp.outcome, "quarantined");
  assert.equal(wrongApp.reason, "application-mismatch");
  // Manual field with absent/invalid value conflicts, never "confirms".
  const manualNull = sampleApplication("phase0-001", 1);
  manualNull.partners[0].fields.name = { value: null, source: "manual", revision: 3, provenance: null, tombstone: false };
  const result = reconcile(manualNull, binding(manualNull), output);
  assert.ok(result.conflictsAdded.some((c) => c.field === "name" && c.kind === "manual-preserved"));
});

// ---------- Class audit: remaining instances ----------
test("R3 audit canonical/idempotency: absence encoded distinctly; no default pins", () => {
  assert.notEqual(canonical({ a: undefined }), canonical({}));
  assert.notEqual(canonical([undefined]), canonical([]));
  assert.notEqual(canonical({ a: NaN }), canonical({ a: null }));
  const base = { operation: "upload", seed: "s", applicationId: "a", partnerId: "p", slot: "partner-pan",
                 generation: 1, sequence: 1, contentSha256: "abc" };
  assert.throws(() => idempotencyKey(base), TypeError); // pinned absent
  assert.throws(() => idempotencyKey({ ...base, pinned: { documentTypeId: "pan" } }), TypeError);
  assert.equal(typeof idempotencyKey({ ...base, pinned: PINNED }), "string");
  assert.throws(() => pinnedFor(NaN), TypeError);
  assert.throws(() => pinnedFor(0), TypeError);
});
test("R3 audit mapping extraction: nested null never resurrects flat; disagreement fails closed", () => {
  // Nested unresolved (null) + flat value: representations disagree, so
  // extraction fails closed instead of resurrecting the flat value.
  assert.throws(() => partnerValuesFromMapping(
    { partner: { panNumber: null }, "partner.panNumber": "AAAPZ1234C" }), TypeError);
  assert.throws(() => partnerValuesFromMapping(
    { partner: { panNumber: "AAAPZ1234C" }, "partner.panNumber": "AAAPZ9999C" }), TypeError);
  // Nested-only null stays unresolved (skipped, never populated).
  const values = partnerValuesFromMapping({ partner: { panNumber: null } });
  assert.equal(values.panNumber, null);
  const app = sampleApplication("phase0-001", 1);
  assert.throws(() => reconcile(app, binding(app),
    { partner: { panNumber: null, name: "SYNTHETIC TEST PARTNER" }, "partner.panNumber": "AAAPZ1234C" }), TypeError);
  assert.equal(app.partners[0].fields.panNumber.value, null); // unchanged, not resurrected
});
test("R3 audit decisions: empty marker / unknown status / both-absent starter identity fail closed", () => {
  const started = { intent: { writtenAt: new Date().toISOString() }, receipts: { documentId: "d", runId: "r" } };
  assert.equal(decideResume({ ...started, appliedMarker: {} }, "complete").action, "corrupt-state");
  assert.equal(decideResume(started, "some-new-status").action, "stop-unknown-status");
  assert.equal(decideResume(started, null).action, "stop-unknown-status");
  assert.equal(decideResume(started, undefined).action, "stop-unknown-status");
  const request = { seed: "s", generation: 1, sequence: 1, pinned: { ...PINNED }, contentSha256: "abc",
                    orgId: ORG, applicationId: "a", partnerId: "p", slot: "partner-pan" };
  assert.equal(decideStarter({ intent: {}, receipts: {} }, request).action, "existing-intent-unresolved");
  assert.throws(() => decideStarter(null, { seed: "s" }), TypeError);
});
test("R3 audit config/workspace/bounds/lock timing: null and NaN never agree", () => {
  const desired = { id: "m", fields: { panNumber: { sources: [], strategy: "deterministic", conflictPolicy: "review" } } };
  const nullStrategy = { id: "m", orgId: ORG, fields: { panNumber: { sources: [], strategy: null, conflictPolicy: "review" } } };
  assert.equal(sameConfigContent("mappingProfiles", desired, nullStrategy, { expectedOrgId: ORG }), false);
  const noOrg = { id: "m", fields: structuredClone(desired.fields) };
  assert.equal(sameConfigContent("mappingProfiles", desired, noOrg, { expectedOrgId: ORG }), false);
  assert.throws(() => sameConfigContent("unknownKind", desired, desired), TypeError);
  assert.throws(() => workspaceHashExcludingPhase0(null), TypeError);
  assert.throws(() => workspaceHashExcludingPhase0({ organizationId: "o", truncated: true, resources: {} }), TypeError);
  assert.throws(() => workspaceHashExcludingPhase0({ organizationId: "o", resources: {} }), TypeError); // truncation state absent
  assert.throws(() => workspaceHashExcludingPhase0({ organizationId: "o", truncated: false, resources: { mappingProfiles: "corrupt" } }), TypeError);
  for (const bad of [null, " ", true, {}, "1.5", "0x10"]) {
    assert.throws(() => boundedInt(bad, { fallback: 30, min: 1, max: 200, name: "X" }), /finite/);
  }
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r3lock-"));
  assert.throws(() => acquireLock(stateLockPath(dir), { staleMs: NaN }), TypeError);
  assert.throws(() => acquireLock(stateLockPath(dir), { now: NaN }), TypeError);
  const lock = acquireLock(stateLockPath(dir));
  assert.throws(() => lock.startHeartbeat(NaN), TypeError);
  lock.release();
});
test("R3 audit evidence/normalize/state-file: absent OCR, boolean value, present-null state", () => {
  assert.equal(validateIdentification({ contractVersion: "1", fields: { panNumber: [] } }, undefined).valid, false);
  assert.equal(normalizeValue("name", true), null);
  assert.equal(normalizeValue("panNumber", 12345), null);
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r3state-"));
  assert.deepEqual(readStateFile(path.join(dir, "absent.json")), { exists: false, value: null });
  writeFileSync(path.join(dir, "null.json"), "null\n");
  assert.deepEqual(readStateFile(path.join(dir, "null.json")), { exists: true, value: null });
  assert.throws(() => atomicWriteJson(path.join(dir, "undef.json"), undefined), TypeError);
  assert.equal(existsSync(path.join(dir, "undef.json")), false);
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
const seedFake = (dir, fake) => writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify(fake));
const mutations = (dir) => fakeState(dir).calls.filter((c) =>
  ["documents.upload", "fullProcessing.start", "documents.delete"].includes(c.method)
  || /\.(create|publish|archive)$/.test(c.method));

async function startedDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const started = await runScript("run-poc.mjs", scriptEnv(dir));
  assert.equal(started.code, 0, started.stdout + started.stderr);
  return dir;
}
function writeClaimResult(dir, state, { lease = LEASE } = {}) {
  const packet = { taskId: "task_fake_1", orgId: ORG, pipelineRunId: state.receipts.runId,
    stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
    inputFingerprint: "fp-1", leaseExpiresAt: lease,
    pinnedVersions: { documentType: { id: "pan", version: 1 } },
    document: { id: state.receipts.documentId, type: "pan" },
    input: { extractedText: OCR, document: { documentId: state.receipts.documentId } } };
  writeFileSync(path.join(dir, ".local/claim.json"), JSON.stringify([{
    taskId: "task_fake_1", orgId: ORG, pipelineRunId: state.receipts.runId,
    stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
    claimId: "claim-1", leaseExpiresAt: lease, fencingToken: "fence-old", inputFingerprint: "fp-1",
    packet,
  }]));
  writeFileSync(path.join(dir, ".local/result.json"), JSON.stringify({
    fencingToken: "fence-old", inputFingerprint: "fp-1", contractVersion: "1",
    output: { contractVersion: "1", fields: {
      panNumber: [{ rawValue: "AAAPZ1234C", confidence: 0.99, evidence: { page: null, quote: "AAAPZ1234C" } }],
      name: [{ rawValue: "SYNTHETIC TEST PARTNER", confidence: 0.99, evidence: { page: null, quote: "SYNTHETIC TEST PARTNER" } }] } },
  }));
  return packet;
}

test("script R3-1 rotated token: consistent local files fail server binding + heartbeat; poll never invoked", async () => {
  const dir = await startedDir("phase0-r3-rotated-");
  const state = pocState(dir);
  const packet = writeClaimResult(dir, state);
  // Server: task re-claimed by another worker — new lease on the packet.
  const fake = fakeState(dir);
  fake.serverPacket = { ...packet, leaseExpiresAt: new Date(Date.now() + 900_000).toISOString() };
  seedFake(dir, fake);
  const rotatedLease = await runScript("complete-identification.mjs", scriptEnv(dir));
  assert.notEqual(rotatedLease.code, 0, rotatedLease.stdout + rotatedLease.stderr);
  assert.match(rotatedLease.stderr, /server packet binding mismatch/);
  assert.equal(existsSync(path.join(dir, "poll.log")), false);
  // Server packet identity matches, but the token itself rotated:
  // the fenced heartbeat probe rejects before completion.
  const fake2 = fakeState(dir);
  fake2.serverPacket = packet;
  fake2.serverFencingToken = "fence-NEW";
  seedFake(dir, fake2);
  const rotatedToken = await runScript("complete-identification.mjs", scriptEnv(dir));
  assert.notEqual(rotatedToken.code, 0, rotatedToken.stdout + rotatedToken.stderr);
  assert.match(rotatedToken.stderr, /fencing heartbeat rejected/);
  assert.equal(existsSync(path.join(dir, "poll.log")), false);
  // Correct token completes exactly once, heartbeat probed first.
  const fake3 = fakeState(dir);
  fake3.serverFencingToken = "fence-old";
  seedFake(dir, fake3);
  const ok = await runScript("complete-identification.mjs", scriptEnv(dir));
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.equal(readFileSync(path.join(dir, "poll.log"), "utf8").trim().split("\n").length, 1);
  assert.ok(fakeState(dir).calls.some((c) => c.method === "worker.heartbeat"));
});

test("script R3-3 bootstrap useCases 404 fails closed before config mutation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r3-boot404-"));
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  const boot = await runScript("bootstrap-config.mjs", scriptEnv(dir, { FAKE_DC_USECASES_404: "1" }));
  assert.notEqual(boot.code, 0, boot.stdout + boot.stderr);
  assert.equal(mutations(dir).length, 0);
});
test("script R3-3 consumer org unverifiable (type 404 + unstamped docs) fails before mutation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r3-consumer-"));
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  seedFake(dir, { calls: [], runs: [], config: {}, documents: [{ id: "doc_unstamped" }] });
  const boot = await runScript("bootstrap-config.mjs", scriptEnv(dir, { FAKE_DC_TYPE_404: "1" }));
  assert.notEqual(boot.code, 0, boot.stdout + boot.stderr);
  assert.match(boot.stdout + boot.stderr, /consumer credential organization could not be verified/);
  assert.equal(mutations(dir).length, 0);
});
test("script R3 audit upload receipt without org stamp / start without runId never agree as success", async () => {
  const dir1 = mkdtempSync(path.join(tmpdir(), "phase0-r3-uploadorg-"));
  const noOrg = await runScript("run-poc.mjs", scriptEnv(dir1, { FAKE_DC_UPLOAD_NO_ORG: "1" }));
  assert.notEqual(noOrg.code, 0, noOrg.stdout + noOrg.stderr);
  assert.equal(fakeState(dir1).calls.filter((c) => c.method === "fullProcessing.start").length, 0);
  const dir2 = mkdtempSync(path.join(tmpdir(), "phase0-r3-norunid-"));
  const noRunId = await runScript("run-poc.mjs", scriptEnv(dir2, { FAKE_DC_START_NO_RUNID: "1" }));
  assert.notEqual(noRunId.code, 0, noRunId.stdout + noRunId.stderr);
  assert.ok(pocState(dir2).receipts.documentId);
  assert.equal(pocState(dir2).receipts.runId, undefined); // outcome-unknown, not persisted as started
});
test("script R3 audit starter over present-corrupt state file: zero uploads, file untouched", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r3-corrupt-"));
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  writeFileSync(path.join(dir, ".local/state.json"), "null\n");
  const starter = await runScript("run-poc.mjs", scriptEnv(dir));
  assert.equal(starter.code, 5, starter.stdout + starter.stderr);
  assert.equal(readFileSync(path.join(dir, ".local/state.json"), "utf8"), "null\n");
  assert.equal(mutations(dir).length, 0);
});
test("script R3-3 resume with absent intent orgId/externalRef: corrupt-state exit, zero mutations", async () => {
  for (const field of ["orgId", "externalRef"]) {
    const dir = await startedDir(`phase0-r3-resume-${field}-`);
    const state = pocState(dir);
    delete state.intent[field];
    writeFileSync(path.join(dir, ".local/state.json"), JSON.stringify(state));
    const before = mutations(dir).length;
    const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
    assert.equal(resumed.code, 11, resumed.stdout + resumed.stderr);
    assert.equal(mutations(dir).length, before);
  }
});
test("script R3 audit cleanup absence never agrees as cleaned", async () => {
  // No state at all: refuse, archive nothing (previously archived v1).
  const dir1 = mkdtempSync(path.join(tmpdir(), "phase0-r3-clean-none-"));
  mkdirSync(path.join(dir1, ".local"), { recursive: true });
  const none = await runScript("cleanup.mjs", scriptEnv(dir1));
  assert.equal(none.code, 2, none.stdout + none.stderr);
  assert.equal(mutations(dir1).length, 0);
  // Archive target not found: failure + leftover, non-zero exit.
  const dir2 = await startedDir("phase0-r3-clean-404-");
  const cleanup = await runScript("cleanup.mjs", scriptEnv(dir2));
  assert.equal(cleanup.code, 1, cleanup.stdout + cleanup.stderr);
  const evidence = JSON.parse(readFileSync(path.join(dir2, ".local/cleanup-evidence.json"), "utf8"));
  assert.ok(evidence.config.every((c) => c.status === "not-found" && c.error));
  assert.ok(evidence.leftovers.some((l) => l.includes("not found at archive")));
});
test("script R3 audit bootstrap stored config without org identity is drift, zero publish", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r3-bootorg-"));
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  seedFake(dir, { calls: [], runs: [], documents: [], config: {
    "mappingProfiles:axemytax-phase0-pan-to-partner@1": { id: "axemytax-phase0-pan-to-partner", version: 1, status: "published" },
  } });
  const boot = await runScript("bootstrap-config.mjs", scriptEnv(dir));
  assert.notEqual(boot.code, 0, boot.stdout + boot.stderr);
  assert.match(boot.stdout + boot.stderr, /identity mismatch/);
  assert.equal(mutations(dir).length, 0);
});
