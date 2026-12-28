// Regression tests for independent re-review round 6 of PR #7 (2026-12-28).
// Verdict on 66ea016: NOT READY. Residuals, each reproduced as a sequence
// before the fix (this file imports only exports that existed on 66ea016,
// so fail-before is per-sequence, not import-only):
//  P1-1 baseRevisions not bound into intent identity (tamper base 0->2
//       = current revision; resume overwrote newer extracted rev2).
//  P2-1 known constants unjudged (slot partner-aadhaar + pinned
//       aadhaar@9 consistent keys started; starter intent.baseUrl vs
//       authenticated env uncompared; extra pinned/binding/receipts
//       carriers passed strict-shape judging).
//  P2-2 adoption uniqueness: an unidentifiable/conflicting second
//       candidate on the same document did not block adoption.
//  P2-3 adoption of partial/awaiting-manual-review persisted a
//       startStatus the state validator rejects (rerun corrupt exit 11
//       instead of the same stop).
//  P2-4 present-but-wrong / present-null identity carriers agreed by
//       being ignored (acceptance/envelope/mapping/extraction/claim/
//       packet/result documentType/declared/typeResolution/
//       pinnedVersions/externalRef/status/type/stage carriers).
//  P2-5 isNotFound conflicting status/statusCode carriers both true.
//  P2-6 cleanup archive content unjudged beyond name; bootstrap
//       stages/defaultFallback/provider stripped wholesale.
//  P2-7 decideStarter/decideResume weaker than pocStateErrors (marker
//       without outcome already-applied; runId without acceptance
//       identity already-started; application null).
//  P2-8 fake SDK overstated (validate drift, workspace entry shape,
//       documentTypes echo, pending 0, getTask {}, heartbeat claimed,
//       upload/delete type defaults, typeResolution version hardcoded);
//       workspace all-empty kinds hashed complete; canonical -0 == 0.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  canonical, configDefinitions, decideResume, decideStarter, FIXTURE_LINES,
  idempotencyKey, PINNED, pinnedFor, pocStateErrors, sameConfigContent,
  selectExpiredStartRun, sha256, STAGING_BASE_URL, syntheticPdf,
  verifyClaimBinding, verifyCompletionFencing, verifyRunEnvelope,
  verifyServerPacketBinding, verifyStartAcceptance,
  workspaceHashExcludingPhase0,
} from "../lib/core.mjs";
import { isNotFound } from "../lib/env.mjs";
import { sampleApplication } from "../lib/fixture.mjs";

const pocDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ORG = "document-core-agent-staging";
const effFor = (extra = {}) => ({
  processingPolicyId: "axemytax-phase0-processing", processingPolicyVersion: 1,
  mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1,
  documentTypeId: "pan", ...extra,
});
const FIXTURE_HASH = sha256(syntheticPdf(FIXTURE_LINES));
const BASE_REVISIONS = { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 };
function goodState(extra = {}) {
  const app = sampleApplication("script-test", 1);
  const binding = {
    applicationId: app.applicationId, partnerId: app.partners[0].partnerId,
    slot: "partner-pan", generation: 1, sequence: 1, mappingProfileVersion: 1,
    baseRevisions: { ...BASE_REVISIONS },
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
    contentSha256: FIXTURE_HASH, orgId: ORG, baseUrl: STAGING_BASE_URL,
    applicationId: app.applicationId, partnerId: app.partners[0].partnerId,
    slot: "partner-pan", ...extra };
};
const runReceipts = (extra = {}) => ({ documentId: "doc-1", runId: "run-1",
  startStatus: "awaiting-agent", effectiveProcessing: effFor(), ...extra });

// ---------- P1-1 baseRevisions bound into key identity ----------
test("R6 P1-1 idempotency key identity includes baseRevisions; absent snapshot throws", () => {
  const base = { operation: "start", seed: "s", applicationId: "a", partnerId: "p",
    slot: "partner-pan", generation: 1, sequence: 1, contentSha256: "abc",
    pinned: { ...PINNED }, baseRevisions: { ...BASE_REVISIONS } };
  assert.notEqual(idempotencyKey(base),
    idempotencyKey({ ...base, baseRevisions: { ...BASE_REVISIONS, panNumber: 2 } }));
  const noBase = { ...base }; delete noBase.baseRevisions;
  assert.throws(() => idempotencyKey(noBase), TypeError);
  assert.throws(() => idempotencyKey({ ...base, baseRevisions: { panNumber: 0 } }), TypeError);
  // Tampering only the snapshot (0 -> 2, the current revision) breaks
  // recomputed intent identity even though base <= current.
  const tampered = goodState();
  tampered.application.partners[0].fields.panNumber =
    { value: "AAAPZ9999C", source: "extracted", revision: 2, provenance: null, tombstone: false };
  tampered.intent.binding.baseRevisions.panNumber = 2;
  tampered.receipts = runReceipts();
  assert.ok(pocStateErrors(tampered).length > 0);
  assert.equal(decideStarter(tampered, starterRequest()).action, "existing-intent-unresolved");
  assert.equal(decideResume(tampered, "complete").action, "corrupt-state");
});

// ---------- P2-1 known constants + strict shape ----------
test("R6 P2-1 slot/pinned/content known constants and extra carriers judged", () => {
  assert.deepEqual(pocStateErrors(goodState()), []);
  // Consistent-keys aadhaar operation: slot partner-aadhaar, pinned
  // aadhaar@9, externalRef and keys recomputed for that identity.
  const aadhaar = goodState();
  aadhaar.intent.binding.slot = "partner-aadhaar";
  aadhaar.intent.pinned = { documentTypeId: "aadhaar", documentTypeVersion: 9,
    mappingProfileVersion: 1, processingPolicyVersion: 1 };
  aadhaar.intent.externalRef.id =
    `${aadhaar.intent.binding.applicationId}:${aadhaar.intent.binding.partnerId}:partner-aadhaar:g1:s1`;
  for (const operation of ["upload", "start"]) {
    aadhaar.intent.keys[operation] = idempotencyKey({ operation, seed: "script-test",
      ...aadhaar.intent.binding, contentSha256: FIXTURE_HASH, pinned: aadhaar.intent.pinned });
  }
  assert.ok(pocStateErrors(aadhaar).length > 0, "aadhaar slot/pin must be corrupt POC state");
  for (const mutate of [
    (s) => { s.intent.pinned.documentTypeVersion = 2; },
    (s) => { s.intent.pinned.extraPin = 1; },
    (s) => { s.intent.binding.orgId = "OTHER-ORG"; },
    (s) => { s.receipts.orgId = "OTHER-ORG"; },
    (s) => { s.intent.extraCarrier = "x"; },
    (s) => { s.extraCarrier = "x"; },
    (s) => { s.application.extraCarrier = "x"; },
    (s) => { s.intent.externalRef.extraCarrier = "x"; },
    (s) => { s.intent.keys.extraKey = "x"; },
    (s) => { delete s.appliedMarker; },
  ]) {
    const corrupt = goodState(); mutate(corrupt);
    assert.ok(pocStateErrors(corrupt).length > 0);
  }
  // Content hash is the known synthetic fixture hash, not any hex digest
  // with consistently recomputed keys.
  const otherContent = goodState();
  otherContent.intent.contentSha256 = "b".repeat(64);
  for (const operation of ["upload", "start"]) {
    otherContent.intent.keys[operation] = idempotencyKey({ operation, seed: "script-test",
      ...otherContent.intent.binding, contentSha256: "b".repeat(64), pinned: pinnedFor(1) });
  }
  assert.ok(pocStateErrors(otherContent).length > 0);
  // Starter decision compares intent.baseUrl with the authenticated env.
  const foreign = goodState();
  foreign.intent.baseUrl = "https://foreign.example";
  foreign.receipts = runReceipts();
  assert.equal(decideStarter(foreign, starterRequest()).action, "existing-intent-unresolved");
});

// ---------- P2-7 one judging path for decisions ----------
test("R6 P2-7 decisions require valid state (pocStateErrors is the one path)", () => {
  const markerNoOutcome = goodState();
  markerNoOutcome.receipts = runReceipts({ mappingResultId: "map-1", finalStatus: "complete" });
  markerNoOutcome.application.appliedRuns = ["run-1"];
  markerNoOutcome.appliedMarker = { runId: "run-1", at: new Date().toISOString(), duplicateOutcome: "duplicate" };
  assert.equal(decideStarter(markerNoOutcome, starterRequest()).action, "existing-intent-unresolved");
  assert.equal(decideResume(markerNoOutcome, "complete").action, "corrupt-state");
  const runNoAcceptance = goodState();
  runNoAcceptance.receipts = { documentId: "doc-1", runId: "run-1" };
  assert.equal(decideStarter(runNoAcceptance, starterRequest()).action, "existing-intent-unresolved");
  assert.equal(decideResume(runNoAcceptance, "awaiting-agent").action, "corrupt-state");
  const noApplication = goodState(); noApplication.application = null;
  assert.equal(decideStarter(noApplication, starterRequest()).action, "existing-intent-unresolved");
  assert.equal(decideResume(noApplication, null).action, "corrupt-state");
  assert.equal(decideResume({ intent: { writtenAt: new Date().toISOString() }, receipts: {} }, null).action,
    "corrupt-state");
  // Valid states still decide normally.
  const valid = goodState(); valid.receipts = runReceipts();
  assert.equal(decideStarter(valid, starterRequest()).action, "already-started");
  assert.equal(decideResume(valid, "awaiting-agent").action, "manual-poll");
});

// ---------- P2-2 adoption uniqueness ----------
const adoptRun = (extra = {}) => ({
  id: "run-1", documentId: "doc-1", orgId: ORG, status: "awaiting-agent",
  declaredDocumentTypeId: "pan",
  typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 1 },
  createdAt: new Date(Date.now() + 1000).toISOString(),
  effectiveProcessing: effFor(), ...extra,
});
const adoptCtx = () => ({ pinned: pinnedFor(1), documentId: "doc-1", expectedOrgId: ORG,
  intentWrittenAt: new Date().toISOString() });
test("R6 P2-2 unidentifiable/conflicting second candidate blocks adoption", () => {
  assert.equal(selectExpiredStartRun([adoptRun()], adoptCtx()).outcome, "unique");
  for (const second of [
    { id: "run-x", status: "processing" },
    adoptRun({ id: "run-2", fullProcessingRunId: "run-OTHER" }),
    adoptRun({ id: "run-2", status: "garbage" }),
    adoptRun({ id: "run-2", effectiveProcessing: effFor({ mappingProfileVersion: 999 }) }),
    adoptRun({ id: "run-2", orgId: "OTHER-ORG" }),
    "garbage",
    null,
  ]) {
    assert.notEqual(selectExpiredStartRun([adoptRun(), second], adoptCtx()).outcome, "unique",
      JSON.stringify(second));
  }
});

// ---------- P2-4 present carriers incl. null ----------
test("R6 P2-4 acceptance/envelope every present carrier judged incl. null", () => {
  const extRef = { type: "axemytax-phase0-application", id: "app:partner:partner-pan:g1:s1" };
  const ctx = { documentId: "doc-1", pinned: { ...PINNED }, expectedOrgId: ORG, externalRef: extRef };
  const good = { fullProcessingRunId: "run-1", pipelineRunId: "run-1", documentId: "doc-1",
                 status: "awaiting-agent", effectiveProcessing: effFor() };
  assert.equal(verifyStartAcceptance(good, ctx).valid, true);
  for (const bad of [
    { ...good, documentTypeId: "aadhaar" },
    { ...good, declaredDocumentTypeId: "aadhaar" },
    { ...good, typeResolution: { status: "declared", documentTypeId: "aadhaar", documentTypeVersion: 1 } },
    { ...good, typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 9 } },
    { ...good, typeResolution: { status: "garbage", documentTypeId: "pan", documentTypeVersion: 1 } },
    { ...good, pinnedVersions: { documentType: { id: "aadhaar", version: 9 } } },
    { ...good, pinnedVersions: { mappingProfile: { id: "OTHER", version: 9 } } },
    { ...good, pinnedVersions: { mysteryKind: { id: "x", version: 1 } } },
    { ...good, externalRef: { type: extRef.type, id: "other" } },
    { ...good, externalRef: null },
    { ...good, orgId: null },
    { ...good, id: null },
    { ...good, mappingRunId: null },
    { ...good, effectiveProcessing: effFor({ processingPolicy: null }) },
    { ...good, effectiveProcessing: effFor({ documentTypeVersion: null }) },
    { ...good, effectiveProcessing: effFor({ orgPolicy: { id: "OTHER", version: 9 } }) },
    { ...good, effectiveProcessing: effFor({ runtimeOverride: { mapping: { strategy: "ai" } } }) },
    { ...good, effectiveProcessing: effFor({ aiProhibited: true }) },
    { ...good, effectiveProcessing: effFor({ stages: "garbage" }) },
    { ...good, effectiveProcessing: effFor({ stages: [
      { stage: "classification", strategy: "ai" },
      { stage: "extraction", strategy: "ai" },
      { stage: "mapping", strategy: "ai" }] }) },
  ]) assert.equal(verifyStartAcceptance(bad, ctx).valid, false, JSON.stringify(bad));
  const envCtx = { runId: "run-1", documentId: "doc-1", pinned: { ...PINNED },
                   expectedOrgId: ORG, externalRef: extRef };
  const status = { status: "complete", fullProcessingRunId: "run-1", pipelineRunId: "run-1",
                   documentId: "doc-1", effectiveProcessing: effFor() };
  const mapping = { id: "map-1", orgId: ORG, profileId: "axemytax-phase0-pan-to-partner",
    profileVersion: 1, status: "complete",
    output: { partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER" } } };
  const result = { ...status, mappingResult: mapping };
  assert.equal(verifyRunEnvelope(result, { ...envCtx, kind: "result" }).valid, true);
  for (const [env, kind] of [
    [{ ...status, documentTypeId: "aadhaar" }, "status"],
    [{ ...status, declaredDocumentTypeId: "aadhaar" }, "status"],
    [{ ...status, typeResolution: { status: "declared", documentTypeId: "aadhaar", documentTypeVersion: 1 } }, "status"],
    [{ ...status, pinnedVersions: { documentType: { id: "aadhaar", version: 9 } } }, "status"],
    [{ ...status, externalRef: { type: extRef.type, id: "other" } }, "status"],
    [{ ...status, orgId: null }, "status"],
    [{ ...status, id: null }, "status"],
    [{ ...status, mappingResult: null }, "status"],
    [{ ...status, extraction: null }, "status"],
    [{ ...status, runStatus: "failed" }, "status"],
    [{ ...status, mappingStatus: "failed" }, "status"],
    [{ ...result, mappingResult: { ...mapping, status: "failed" } }, "result"],
    [{ ...result, mappingResult: { ...mapping, type: "aadhaar" } }, "result"],
    [{ ...result, mappingResult: { ...mapping, documentTypeId: "aadhaar" } }, "result"],
    [{ ...result, extraction: { orgId: ORG, documentId: "doc-1",
        classification: { documentTypeId: "aadhaar", documentTypeVersion: 1 } } }, "result"],
    [{ ...result, extraction: { orgId: ORG, documentId: "doc-1", resolutionStatus: "failed" } }, "result"],
  ]) assert.equal(verifyRunEnvelope(env, { ...envCtx, kind }).valid, false, JSON.stringify(env));
});

test("R6 P2-4 claim/packet/result carriers judged incl. pinnedVersions other kinds", () => {
  const state = goodState(); state.receipts = runReceipts();
  const lease = new Date(Date.now() + 300_000).toISOString();
  const ocr = "Name\nSYNTHETIC TEST PARTNER\nPermanent Account Number\nAAAPZ1234C";
  const packetFor = (extra = {}) => ({
    taskId: "task-1", orgId: ORG, pipelineRunId: "run-1", stageId: "stage-1",
    stageType: "information-identification", contractVersion: "1",
    inputFingerprint: "fp-1", leaseExpiresAt: lease,
    pinnedVersions: { contractVersion: "1", outputSchemaVersion: "1",
                      documentType: { id: "pan", version: 1 } },
    document: { id: "doc-1", type: "pan" },
    input: { extractedText: ocr, document: { documentId: "doc-1" } }, ...extra,
  });
  const claimFor = (packet) => ({
    taskId: "task-1", orgId: ORG, pipelineRunId: "run-1", stageId: "stage-1",
    stageType: "information-identification", contractVersion: "1",
    claimId: "claim-1", leaseExpiresAt: lease, fencingToken: "fence-1",
    inputFingerprint: "fp-1", packet,
  });
  const result = { fencingToken: "fence-1", inputFingerprint: "fp-1", contractVersion: "1" };
  assert.equal(verifyClaimBinding(state, claimFor(packetFor()), { authenticatedOrgId: ORG }).valid, true);
  assert.equal(verifyServerPacketBinding(state, claimFor(packetFor()), result,
    packetFor(), { authenticatedOrgId: ORG }).valid, true);
  for (const packet of [
    packetFor({ pinnedVersions: { documentType: { id: "pan", version: 1 },
                                  mappingProfile: { id: "OTHER", version: 9 } } }),
    packetFor({ pinnedVersions: { documentType: { id: "pan", version: 1 }, mysteryKind: { id: "x" } } }),
    packetFor({ document: { id: "doc-1", type: "pan", orgId: "OTHER-ORG" } }),
    packetFor({ document: { id: "doc-1", type: "pan",
      externalRef: { type: "axemytax-phase0-application", id: "other" } } }),
    packetFor({ externalRef: { type: "axemytax-phase0-application", id: "other" } }),
    packetFor({ input: { extractedText: ocr, document: { documentId: "doc-1" },
      classification: { documentTypeId: "aadhaar", documentTypeVersion: 1 } } }),
    packetFor({ document: { id: "doc-1", type: "pan", orgId: null } }),
  ]) {
    assert.equal(verifyClaimBinding(state, claimFor(packet), { authenticatedOrgId: ORG }).valid, false,
      JSON.stringify(packet.pinnedVersions ?? packet.document));
    assert.equal(verifyServerPacketBinding(state, claimFor(packetFor()), result,
      packet, { authenticatedOrgId: ORG }).valid, false);
  }
  const claim = claimFor(packetFor());
  assert.equal(verifyCompletionFencing(claim, { ...result, stageId: "stage-OTHER" }).valid, false);
  assert.equal(verifyCompletionFencing(claim, { ...result, stageType: "mapping" }).valid, false);
  assert.equal(verifyCompletionFencing(claim, { ...result, taskId: null }).valid, false);
  assert.equal(verifyCompletionFencing(claim, result).valid, true);
});

// ---------- P2-5 isNotFound carrier agreement ----------
test("R6 P2-5 isNotFound requires status carriers to agree", () => {
  assert.equal(isNotFound({ status: 404, statusCode: 500, code: "not_found" }), false);
  assert.equal(isNotFound({ status: 500, statusCode: 404, code: "not_found" }), false);
  assert.equal(isNotFound({ status: 404, code: null }), false);
  assert.equal(isNotFound({ status: null, statusCode: 404 }), false);
  assert.equal(isNotFound({ status: 404, statusCode: 404, code: "not_found" }), true);
  assert.equal(isNotFound({ statusCode: 404 }), true);
});

// ---------- P2-6 bootstrap derived-field judging ----------
test("R6 P2-6 sameConfigContent judges stages/defaultFallback/provider, not wholesale strip", () => {
  const defs = configDefinitions(1);
  const storedPolicy = (extra = {}) => ({ ...structuredClone(defs.processingPolicy),
    orgId: ORG, version: 1, status: "published",
    stages: { classification: { strategy: "ai", fallback: { action: "manual-review" } },
              informationIdentification: { strategy: "ai" },
              extraction: { strategy: "ai" }, mapping: { strategy: "deterministic" } },
    defaultFallback: { action: "manual-review" }, ...extra });
  assert.equal(sameConfigContent("processingPolicies", defs.processingPolicy,
    storedPolicy(), { expectedOrgId: ORG }), true);
  for (const drifted of [
    storedPolicy({ stages: { classification: { strategy: "deterministic" },
      informationIdentification: { strategy: "ai" }, extraction: { strategy: "ai" },
      mapping: { strategy: "deterministic" } } }),
    storedPolicy({ stages: { garbage: true } }),
    storedPolicy({ defaultFallback: { action: "reject" } }),
    storedPolicy({ classification: { strategy: "ai", fallback: { action: "manual-review" },
                                     provider: { adapter: "evil" } } }),
  ]) {
    assert.equal(sameConfigContent("processingPolicies", defs.processingPolicy,
      drifted, { expectedOrgId: ORG }), false);
  }
  const routeProvider = storedPolicy();
  routeProvider.routes[0].extraction.provider = { adapter: "evil" };
  assert.equal(sameConfigContent("processingPolicies", defs.processingPolicy,
    routeProvider, { expectedOrgId: ORG }), false);
});

// ---------- P2-8 workspace/canonical ----------
const registerEntry = (id, extra = {}) => ({ id, name: id, version: 1, status: "published",
  latestPublishedVersion: 1, createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  versions: [{ version: 1, status: "published",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
  dependencies: [], referencedBy: [], summary: {}, ...extra });
const WORKSPACE_KINDS = ["documentTypes", "documentVariants", "examples", "pipelines",
  "mappingProfiles", "reconciliationProfiles", "useCases"];
const workspaceFor = (resources) => ({ organizationId: ORG,
  truncated: Object.fromEntries(WORKSPACE_KINDS.map((k) => [k, false])),
  resources: Object.fromEntries(WORKSPACE_KINDS.map((k) => [k, resources[k] ?? []])) });
test("R6 P2-8 workspace all-empty / entry shape judged; canonical -0 distinct", () => {
  assert.notEqual(canonical({ v: -0 }), canonical({ v: 0 }));
  assert.throws(() => workspaceHashExcludingPhase0(workspaceFor({})), TypeError);
  assert.equal(typeof workspaceHashExcludingPhase0(
    workspaceFor({ documentTypes: [registerEntry("pan")] })), "string");
  for (const bad of [
    workspaceFor({ documentTypes: [registerEntry("pan", { version: "1" })] }),
    workspaceFor({ documentTypes: [registerEntry("pan", { status: "garbage" })] }),
    workspaceFor({ documentTypes: [{ id: "pan", version: 1, status: "published" }] }),
    workspaceFor({ documentTypes: [registerEntry("aadhaar")] }),
  ]) assert.throws(() => workspaceHashExcludingPhase0(bad), TypeError);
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

test("script R6 P1-1 tampered baseRevisions resume never overwrites newer extracted", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r6-tamper-base-"));
  const state = goodState();
  state.application.partners[0].fields.panNumber =
    { value: "AAAPZ9999C", source: "extracted", revision: 2, provenance: null, tombstone: false };
  state.intent.binding.baseRevisions.panNumber = 2; // tampered 0 -> 2 = current
  state.receipts = { documentId: "doc_fake_1", runId: "run_fake_1",
    startStatus: "awaiting-agent", effectiveProcessing: effFor() };
  seedState(dir, state, { calls: [], config: {},
    documents: [{ id: "doc_fake_1", orgId: ORG, type: "pan", externalRef: state.intent.externalRef }],
    runs: [{ id: "run_fake_1", documentId: "doc_fake_1", orgId: ORG, status: "complete",
             effectiveProcessing: effFor() }] });
  const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
  assert.equal(resumed.code, 11, resumed.stdout + resumed.stderr);
  const after = pocState(dir);
  assert.equal(after.application.partners[0].fields.panNumber.value, "AAAPZ9999C");
  assert.equal(after.application.partners[0].fields.panNumber.revision, 2);
  assert.equal(after.appliedMarker, null);
});

test("script R6 P2-1 foreign intent.baseUrl starter never already-started", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r6-foreign-base-"));
  const state = goodState();
  state.intent.baseUrl = "https://foreign.example";
  state.receipts = { documentId: "doc_fake_1", runId: "run_fake_1",
    startStatus: "awaiting-agent", effectiveProcessing: effFor() };
  seedState(dir, state, { calls: [], config: {}, documents: [], runs: [] });
  const started = await runScript("run-poc.mjs", scriptEnv(dir));
  assert.notEqual(started.code, 0, started.stdout + started.stderr);
  assert.equal(fakeState(dir).calls.filter((c) => c.method === "documents.upload").length, 0);
});

test("script R6 P2-2 valid + conflicting second run never adopts", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r6-adopt-second-"));
  const state = goodState();
  state.intent.writtenAt = new Date(Date.now() - 25 * 3600_000).toISOString();
  state.receipts = { documentId: "doc_fake_1" };
  const runRecord = (id, extra = {}) => ({ id, documentId: "doc_fake_1", orgId: ORG,
    status: "awaiting-agent", declaredDocumentTypeId: "pan",
    typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 1 },
    createdAt: new Date(Date.now() - 24 * 3600_000).toISOString(),
    effectiveProcessing: effFor(), ...extra });
  seedState(dir, state, { calls: [], config: {},
    documents: [{ id: "doc_fake_1", orgId: ORG, type: "pan" }],
    runs: [runRecord("run_fake_1"),
           runRecord("run_fake_2", { effectiveProcessing: effFor({ mappingProfileVersion: 999 }) })] });
  const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
  assert.equal(resumed.code, 5, resumed.stdout + resumed.stderr);
  assert.equal(pocState(dir).receipts.runId, undefined);
});

test("script R6 P2-3 adoption partial/manual-review persists coherent state, rerun same stop", async () => {
  for (const [status, exit] of [["partial", 10], ["awaiting-manual-review", 6]]) {
    const dir = mkdtempSync(path.join(tmpdir(), `phase0-r6-adopt-${status}-`));
    const state = goodState();
    state.intent.writtenAt = new Date(Date.now() - 25 * 3600_000).toISOString();
    state.receipts = { documentId: "doc_fake_1" };
    seedState(dir, state, { calls: [], config: {},
      documents: [{ id: "doc_fake_1", orgId: ORG, type: "pan" }],
      runs: [{ id: "run_fake_1", documentId: "doc_fake_1", orgId: ORG, status,
        declaredDocumentTypeId: "pan",
        typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 1 },
        createdAt: new Date(Date.now() - 24 * 3600_000).toISOString(),
        effectiveProcessing: effFor() }] });
    const first = await runScript("resume-poc.mjs", scriptEnv(dir));
    assert.equal(first.code, exit, `${status}: ${first.stdout}${first.stderr}`);
    assert.deepEqual(pocStateErrors(pocState(dir)), [], status);
    assert.equal(pocState(dir).receipts.runId, "run_fake_1");
    const rerun = await runScript("resume-poc.mjs", scriptEnv(dir));
    assert.equal(rerun.code, exit, `${status} rerun: ${rerun.stdout}${rerun.stderr}`);
  }
});

test("script R6 P2-6 cleanup archive content drift fails with leftover", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r6-cleanup-drift-"));
  const state = goodState();
  state.receipts = { documentId: "doc_fake_1", runId: "run_fake_1",
    startStatus: "awaiting-agent", effectiveProcessing: effFor() };
  const defs = configDefinitions(1);
  const mapping = { ...structuredClone(defs.mappingProfile), version: 1,
    status: "published", orgId: ORG };
  mapping.fields.panNumber.targetPath = "partner.OTHER";
  const policy = { ...structuredClone(defs.processingPolicy), version: 1,
    status: "published", orgId: ORG,
    stages: { classification: { strategy: "ai", fallback: { action: "manual-review" } },
              informationIdentification: { strategy: "ai" },
              extraction: { strategy: "ai" }, mapping: { strategy: "deterministic" } },
    defaultFallback: { action: "manual-review" } };
  policy.routes[0].mappingProfileVersion = 999;
  policy.limits = { maxAttemptsPerStage: 99, maxAiCalls: 99 };
  seedState(dir, state, { calls: [], runs: [],
    documents: [{ id: "doc_fake_1", orgId: ORG, type: "pan", externalRef: state.intent.externalRef }],
    config: {
      "mappingProfiles:axemytax-phase0-pan-to-partner@1": mapping,
      "processingPolicies:axemytax-phase0-processing@1": policy,
    } });
  const cleaned = await runScript("cleanup.mjs", scriptEnv(dir));
  assert.notEqual(cleaned.code, 0, cleaned.stdout + cleaned.stderr);
  assert.match(cleaned.stdout + cleaned.stderr, /may remain|drift|content/i);
});

test("R6 P2-8 fake SDK real-shape: validate/workspace/documentTypes/pending/getTask/heartbeat/type", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r6-fake-"));
  process.env.FAKE_DC_STATE = path.join(dir, "fake-dc.json");
  const writeFake = (s) => writeFileSync(process.env.FAKE_DC_STATE, JSON.stringify(s));
  writeFake({ calls: [], documents: [], runs: [], config: {} });
  const fake = await import("./fixtures/fake-sdk/index.js");
  const consumer = new fake.ConsumerClient();
  const config = new fake.ConfigurationClient();
  const agent = new fake.AgentClient();
  const defs = configDefinitions(1);
  assert.equal((await config.validate({ kind: "mapping-profile", record: defs.mappingProfile })).valid, true);
  const driftedMapping = structuredClone(defs.mappingProfile);
  driftedMapping.fields.panNumber.targetPath = "partner.OTHER";
  assert.equal((await config.validate({ kind: "mapping-profile", record: driftedMapping })).valid, false);
  const driftedPolicy = structuredClone(defs.processingPolicy);
  driftedPolicy.limits = { maxAttemptsPerStage: "many" };
  assert.equal((await config.validate({ kind: "processing-policy", record: driftedPolicy })).valid, false);
  const workspace = await config.workspace();
  assert.deepEqual(Object.keys(workspace.resources).sort(), [...WORKSPACE_KINDS].sort());
  assert.deepEqual(Object.keys(workspace.truncated).sort(), [...WORKSPACE_KINDS].sort());
  assert.ok(workspace.resources.documentTypes.some((e) => e.id === "pan" && e.version === 1
    && e.status === "published" && typeof e.name === "string" && Array.isArray(e.versions)));
  await assert.rejects(() => consumer.configuration.documentTypes.get("aadhaar", 1));
  await assert.rejects(() => consumer.configuration.documentTypes.get("pan", 9));
  assert.equal((await consumer.configuration.documentTypes.get("pan", 1)).id, "pan");
  // Pending is derived from seeded runs, never a hardcoded 0.
  writeFake({ calls: [], documents: [], config: {},
    runs: [{ id: "run-1", status: "awaiting-agent" }, { id: "run-2", status: "complete" }] });
  assert.equal((await agent.pending()).pending, 1);
  // Unseeded / mismatched task packet is not-found, never {}.
  await assert.rejects(() => agent.getTask("task_nope"));
  writeFake({ calls: [], documents: [], runs: [], config: {},
    serverPacket: { taskId: "task-1", orgId: ORG }, serverFencingToken: "fence-1" });
  assert.equal((await agent.getTask("task-1")).taskId, "task-1");
  await assert.rejects(() => agent.getTask("task_OTHER"));
  const beat = await agent.heartbeat({ taskId: "task-1", fencingToken: "fence-1" }, 300_000);
  assert.equal(beat.status, "running");
  // Upload/delete type comes from the document/input, never a pan default.
  writeFake({ calls: [], runs: [], config: {},
    documents: [{ id: "doc-1", orgId: ORG, externalRef: { type: "t", id: "x" } }] });
  const deleted = await consumer.documents.delete("doc-1");
  assert.equal(deleted.type, undefined);
  const upload = await consumer.documents.upload(
    { externalRefType: "t", externalRefId: "y", documentTypeId: "aadhaar" },
    { idempotencyKey: "k-aadhaar" });
  assert.equal(upload.document.type, "aadhaar");
  await assert.rejects(() => consumer.fullProcessing.start(upload.document.id, {
    declaredDocumentTypeId: "aadhaar", mappingProfileId: "axemytax-phase0-pan-to-partner",
    mappingProfileVersion: 1, processingPolicyId: "axemytax-phase0-processing",
    processingPolicyVersion: 1 }, { idempotencyKey: "k-start-aadhaar" }));
  assert.equal(existsSync(process.env.FAKE_DC_STATE), true);
});
