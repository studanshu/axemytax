// Regression tests for independent re-review round 8 of PR #7 (2026-12-28).
// Verdict on 56a433d: NOT READY (POC 158 / site 20 named pass, prior
// findings fixed). Residuals, each reproduced as a sequence before the
// fix (this file imports only exports that existed on 56a433d, so
// fail-before is per-sequence; fake extra-carrier hooks are test
// infrastructure merged into fake responses, not judging logic):
//  P2-1 flat pin carriers (mappingProfileId/Version,
//       processingPolicyId/Version) unjudged on acceptance / envelope /
//       adoption / completion-result — foreign id or version 999 valid;
//       deletedAt on acceptance / mappingResult valid; extraction
//       nested document naming another document valid; acceptance
//       kind "result", stage "classification", contractVersion 999 and
//       garbage createdAt valid.
//  P2-2 isNotFound nested carriers unjudged: response.data.code /
//       error.code tenant_mismatch and cause.status 403 all read as
//       plain not-found.
//  P2-3 persisted-state coherence: receipts.startReplayed without
//       runId, recoveredByExternalRef without documentId, a conflict
//       naming a foreign run/partner/document/slot/generation, and
//       appliedRuns carrying an extra foreign run beside the marker
//       all read as valid state.
//  Minor: documentType object with no version, and explicit-undefined
//       id/version aliases laundered by ??, read as pinned identity.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  PINNED, pocStateErrors, selectExpiredStartRun, STAGING_BASE_URL,
  verifyCompletionFencing, verifyRunEnvelope, verifyStartAcceptance,
} from "../lib/core.mjs";
import { isNotFound } from "../lib/env.mjs";
import {
  appliedState, effFor, goodState, ORG, runReceipts,
} from "./fixtures/valid-state.mjs";

const pocDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EXT_REF = { type: "axemytax-phase0-application",
  id: "axemytax-phase0-app-script-test:axemytax-phase0-partner-script-test:partner-pan:g1:s1" };
const BINDING_CTX = { applicationId: "axemytax-phase0-app-script-test",
  partnerId: "axemytax-phase0-partner-script-test", slot: "partner-pan" };
const acceptCtx = { documentId: "doc-1", pinned: { ...PINNED },
  expectedOrgId: ORG, externalRef: EXT_REF, ...BINDING_CTX };
const goodAcceptance = () => ({ fullProcessingRunId: "run-1", pipelineRunId: "run-1",
  documentId: "doc-1", status: "awaiting-agent", effectiveProcessing: effFor() });
const mappingFor = (extra = {}) => ({ id: "map-1", orgId: ORG,
  profileId: "axemytax-phase0-pan-to-partner", profileVersion: 1, status: "complete",
  output: { partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER" } }, ...extra });
const envCtx = { runId: "run-1", documentId: "doc-1", pinned: { ...PINNED },
  expectedOrgId: ORG, externalRef: EXT_REF, ...BINDING_CTX };
const resultEnvelope = (extra = {}) => ({ status: "complete", fullProcessingRunId: "run-1",
  pipelineRunId: "run-1", documentId: "doc-1", effectiveProcessing: effFor(),
  mappingResult: mappingFor(), ...extra });
const statusEnvelope = (extra = {}) => ({ status: "awaiting-agent",
  fullProcessingRunId: "run-1", pipelineRunId: "run-1", documentId: "doc-1",
  effectiveProcessing: effFor(), ...extra });
const FLAT_PIN_FOREIGN = [
  { mappingProfileId: "OTHER-PROFILE" }, { mappingProfileVersion: 999 },
  { processingPolicyId: "OTHER-POLICY" }, { processingPolicyVersion: 999 },
  { mappingProfileId: null }, { mappingProfileVersion: null },
  { processingPolicyId: null }, { processingPolicyVersion: null },
  { profileId: "OTHER-PROFILE" }, { profileVersion: 999 },
  { policyId: "OTHER-POLICY" }, { policyVersion: 999 },
];

// ---------- P2-1 flat pins / deletedAt / kind / stage / contract / time ----------
test("R8 P2-1 acceptance judges flat pins, deletedAt, kind, stage, contract, timestamps", () => {
  assert.equal(verifyStartAcceptance(goodAcceptance(), acceptCtx).valid, true);
  // Coherent carriers of the same vocabulary still pass.
  assert.equal(verifyStartAcceptance({ ...goodAcceptance(),
    mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1,
    processingPolicyId: "axemytax-phase0-processing", processingPolicyVersion: 1,
    contractVersion: "1", createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:01:00.000Z", deletedAt: null }, acceptCtx).valid, true);
  for (const bad of [
    ...FLAT_PIN_FOREIGN.map((extra) => ({ ...goodAcceptance(), ...extra })),
    { ...goodAcceptance(), mappingProfile: { id: "OTHER-PROFILE", version: 1 } },
    { ...goodAcceptance(), mappingProfile: { id: "axemytax-phase0-pan-to-partner" } },
    { ...goodAcceptance(), processingPolicy: { id: "axemytax-phase0-processing", version: 999 } },
    { ...goodAcceptance(), processingPolicy: { version: 1 } },
    { ...goodAcceptance(), deletedAt: "2026-01-01T00:00:00.000Z" },
    { ...goodAcceptance(), deleted: true },
    { ...goodAcceptance(), kind: "result" },
    { ...goodAcceptance(), kind: "status" },
    { ...goodAcceptance(), kind: null },
    { ...goodAcceptance(), stage: "classification" },
    { ...goodAcceptance(), stage: "extraction" },
    { ...goodAcceptance(), stage: "mapping" },
    { ...goodAcceptance(), stageType: "classification" },
    { ...goodAcceptance(), contractVersion: 999 },
    { ...goodAcceptance(), contractVersion: "999" },
    { ...goodAcceptance(), contractVersion: null },
    { ...goodAcceptance(), outputSchemaVersion: "999" },
    { ...goodAcceptance(), createdAt: "garbage" },
    { ...goodAcceptance(), createdAt: null },
    { ...goodAcceptance(), updatedAt: "garbage" },
    { ...goodAcceptance(), createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z" },
    { ...goodAcceptance(), completedAt: "garbage" },
    { ...goodAcceptance(), document: { id: "doc-OTHER", type: "pan" } },
    { ...goodAcceptance(), document: { id: "doc-1", type: "pan",
        deletedAt: "2026-01-01T00:00:00.000Z" } },
    // Minor: documentType object must carry id AND version, present and
    // equal; explicit-undefined aliases are corrupt, never ??-laundered.
    { ...goodAcceptance(), documentType: { id: "pan" } },
    { ...goodAcceptance(), documentType: { version: 1 } },
    { ...goodAcceptance(), documentType: { id: undefined,
        documentTypeId: "pan", version: 1 } },
    { ...goodAcceptance(), documentType: { id: "pan", version: undefined,
        documentTypeVersion: 1 } },
    { ...goodAcceptance(), documentType: { id: "pan", documentTypeId: "aadhaar",
        version: 1 } },
  ]) assert.equal(verifyStartAcceptance(bad, acceptCtx).valid, false, JSON.stringify(bad));
  assert.equal(verifyStartAcceptance({ ...goodAcceptance(),
    documentType: { id: "pan", version: 1 } }, acceptCtx).valid, true);
});

test("R8 P2-1 envelope judges flat pins, deletedAt, kind, stage, contract, timestamps", () => {
  assert.equal(verifyRunEnvelope(resultEnvelope(), { ...envCtx, kind: "result" }).valid, true);
  assert.equal(verifyRunEnvelope(statusEnvelope(), { ...envCtx, kind: "status" }).valid, true);
  for (const [env, kind] of [
    ...FLAT_PIN_FOREIGN.map((extra) => [resultEnvelope(extra), "result"]),
    ...FLAT_PIN_FOREIGN.map((extra) => [statusEnvelope(extra), "status"]),
    [resultEnvelope({ deletedAt: "2026-01-01T00:00:00.000Z" }), "result"],
    [statusEnvelope({ deletedAt: "2026-01-01T00:00:00.000Z" }), "status"],
    [resultEnvelope({ kind: "status" }), "result"],
    [statusEnvelope({ kind: "result" }), "status"],
    [resultEnvelope({ kind: "acceptance" }), "result"],
    [resultEnvelope({ stage: "classification" }), "result"],
    [statusEnvelope({ stage: "classification" }), "status"],
    [resultEnvelope({ contractVersion: 999 }), "result"],
    [statusEnvelope({ contractVersion: "999" }), "status"],
    [resultEnvelope({ createdAt: "garbage" }), "result"],
    [statusEnvelope({ updatedAt: "garbage" }), "status"],
    [resultEnvelope({ document: { id: "doc-OTHER", type: "pan" } }), "result"],
    // mappingResult / extraction carriers: deletedAt, flat pins, nested
    // document naming another document, kind/stage/contract/timestamps.
    [resultEnvelope({ mappingResult: mappingFor({
        deletedAt: "2026-01-01T00:00:00.000Z" }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({
        mappingProfileVersion: 999 }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({
        processingPolicyId: "OTHER-POLICY" }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({ kind: "extraction" }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({ stage: "classification" }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({ contractVersion: 999 }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({ createdAt: "garbage" }) }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "complete",
        deletedAt: "2026-01-01T00:00:00.000Z" } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "complete",
        mappingProfileId: "OTHER-PROFILE" } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "complete",
        document: { id: "doc-OTHER", type: "pan" } } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "complete",
        document: { documentId: "doc-OTHER", type: "pan" } } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "complete",
        document: { id: "doc-1", type: "aadhaar" } } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "complete",
        document: { id: "doc-1", type: "pan", status: "deleted" } } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "complete",
        document: { id: "doc-1", type: "pan",
          deletedAt: "2026-01-01T00:00:00.000Z" } } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "complete",
        document: "doc-OTHER" } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "complete",
        kind: "mapping-result" } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "complete",
        stage: "classification" } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "complete",
        contractVersion: 999 } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "complete",
        createdAt: "garbage" } }), "result"],
  ]) assert.equal(verifyRunEnvelope(env, { ...envCtx, kind }).valid, false,
    JSON.stringify(env));
  // Coherent extraction nested document still passes.
  assert.equal(verifyRunEnvelope(resultEnvelope({ extraction: {
    orgId: ORG, documentId: "doc-1", status: "complete",
    document: { id: "doc-1", type: "pan", deletedAt: null } } }),
    { ...envCtx, kind: "result" }).valid, true);
});

test("R8 P2-1 adoption candidate flat pins / kind / stage / contract block adoption", () => {
  const writtenAt = new Date(Date.now() - 25 * 3600_000).toISOString();
  const runFor = (extra = {}) => ({ id: "run-1", documentId: "doc-1", orgId: ORG,
    status: "awaiting-agent", declaredDocumentTypeId: "pan",
    typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 1 },
    createdAt: new Date(Date.now() - 24 * 3600_000).toISOString(),
    effectiveProcessing: effFor(), ...extra });
  const select = (runs) => selectExpiredStartRun(runs, { pinned: { ...PINNED },
    documentId: "doc-1", expectedOrgId: ORG, intentWrittenAt: writtenAt,
    externalRef: EXT_REF, ...BINDING_CTX });
  assert.equal(select([runFor()]).outcome, "unique");
  for (const bad of [
    ...FLAT_PIN_FOREIGN.map((extra) => runFor(extra)),
    runFor({ kind: "result" }),
    runFor({ stage: "classification" }),
    runFor({ contractVersion: 999 }),
    runFor({ updatedAt: "garbage" }),
    runFor({ document: { id: "doc-OTHER", type: "pan" } }),
    runFor({ mappingResult: mappingFor({ deletedAt: "2026-01-01T00:00:00.000Z" }) }),
  ]) assert.notEqual(select([bad]).outcome, "unique", JSON.stringify(bad));
});

test("R8 P2-1 completion claim/result flat pins, kind, contract, timestamps judged", () => {
  const claimFor = (extra = {}) => ({ taskId: "task-1", orgId: ORG,
    pipelineRunId: "run-1", stageId: "stage-1",
    stageType: "information-identification", contractVersion: "1",
    claimId: "claim-1", fencingToken: "fence-1", inputFingerprint: "fp-1",
    packet: { pinnedVersions: { contractVersion: "1",
      documentType: { id: "pan", version: 1 },
      mappingProfile: { id: "axemytax-phase0-pan-to-partner", version: 1 },
      processingPolicy: { id: "axemytax-phase0-processing", version: 1 } },
      document: { id: "doc-1", type: "pan" } }, ...extra });
  const resultFor = (extra = {}) => ({ fencingToken: "fence-1",
    inputFingerprint: "fp-1", contractVersion: "1", ...extra });
  assert.equal(verifyCompletionFencing(claimFor(), resultFor()).valid, true);
  for (const bad of FLAT_PIN_FOREIGN) {
    assert.equal(verifyCompletionFencing(claimFor(), resultFor(bad)).valid, false,
      `result ${JSON.stringify(bad)}`);
    assert.equal(verifyCompletionFencing(claimFor(bad), resultFor()).valid, false,
      `claim ${JSON.stringify(bad)}`);
  }
  for (const bad of [
    resultFor({ kind: "acceptance" }), resultFor({ kind: "status" }),
    resultFor({ createdAt: "garbage" }), resultFor({ updatedAt: "garbage" }),
    resultFor({ document: { id: "doc-OTHER", type: "pan" } }),
    resultFor({ mappingResult: mappingFor({ deletedAt: "2026-01-01T00:00:00.000Z" }) }),
  ]) assert.equal(verifyCompletionFencing(claimFor(), bad).valid, false,
    JSON.stringify(bad));
  // Claim and result agreeing on contract 999 is still not contract "1".
  assert.equal(verifyCompletionFencing(
    claimFor({ contractVersion: "999" }),
    resultFor({ contractVersion: "999" })).valid, false);
  assert.equal(verifyCompletionFencing(
    claimFor({ kind: "result" }), resultFor()).valid, false);
  assert.equal(verifyCompletionFencing(
    claimFor({ createdAt: "garbage" }), resultFor()).valid, false);
});

// ---------- P2-2 isNotFound nested carriers ----------
test("R8 P2-2 isNotFound judges nested carriers recursively and bounded", () => {
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  assert.equal(isNotFound({ status: 404,
    response: { status: 404, data: { code: "not_found" } },
    cause: { status: 404, code: "not_found" } }), true);
  assert.equal(isNotFound({ response: { status: 404,
    data: { error: { code: "not_found" } } } }), true);
  let deep = { code: "tenant_mismatch" };
  for (let i = 0; i < 8; i += 1) deep = { cause: deep };
  for (const bad of [
    { status: 404, response: { status: 404, data: { code: "tenant_mismatch" } } },
    { status: 404, response: { data: { error: { code: "tenant_mismatch" } } } },
    { status: 404, error: { code: "tenant_mismatch" } },
    { status: 404, error: "tenant_mismatch" },
    { status: 404, cause: { status: 403 } },
    { status: 404, cause: { cause: { code: "tenant_mismatch" } } },
    { status: 404, response: { body: { error: "tenant_mismatch" } } },
    { status: 404, errors: [{ code: "tenant_mismatch" }] },
    { status: 404, details: { status: 500 } },
    { status: 404, data: null },
    { status: 404, cause: null },
    { status: 404, response: { data: { code: null } } },
    { status: 404, ...deep },
  ]) assert.equal(isNotFound(bad), false, JSON.stringify(bad));
  // Cyclic carrier graph terminates and still judges what it saw.
  const cyclic = { status: 404, code: "not_found" };
  cyclic.cause = cyclic;
  assert.equal(isNotFound(cyclic), true);
  const cyclicBad = { status: 404, cause: { status: 403 } };
  cyclicBad.cause.cause = cyclicBad;
  assert.equal(isNotFound(cyclicBad), false);
});

// ---------- P2-3 persisted-state coherence ----------
test("R8 P2-3 receipts flags require the receipts they describe", () => {
  assert.deepEqual(pocStateErrors(goodState()), []);
  const coherentConflict = (state, extra = {}) => ({
    runId: "run-1", field: "name", kind: "manual-preserved",
    partnerId: state.intent.binding.partnerId, generation: 1,
    documentId: "doc-1", slot: "partner-pan", sequence: 1, ...extra });
  const applied = appliedState();
  applied.application.conflicts = [coherentConflict(applied)];
  assert.deepEqual(pocStateErrors(applied), []);
  const mutations = [
    (s) => { s.receipts = { startReplayed: true }; },
    (s) => { s.receipts = { documentId: "doc-1", startReplayed: true }; },
    (s) => { s.receipts = runReceipts({ startReplayed: false }); },
    (s) => { s.receipts = { documentId: "doc-1", runId: "run-1",
      adoptionStatus: "awaiting-agent", recoveredAfterRetentionExpiry: true,
      effectiveProcessing: effFor(), startReplayed: true }; },
    (s) => { s.receipts = { recoveredByExternalRef: "outcome-unknown-upload" }; },
    (s) => { s.receipts = { documentId: "doc-1",
      recoveredByExternalRef: "outcome-unknown-upload", uploadDeduplicated: true }; },
    (s) => { s.receipts = { recoveredAfterRetentionExpiry: false }; },
    (s) => { s.receipts = { documentId: "doc-1",
      recoveredAfterRetentionExpiry: true }; },
    (s) => { s.receipts = { documentId: "doc-1", uploadDeduplicated: null }; },
    (s) => { s.receipts = runReceipts({ mappingResultId: "map-1",
      finalStatus: "complete", lastStatus: "awaiting-agent" }); },
  ];
  for (const mutate of mutations) {
    const state = goodState(); mutate(state);
    assert.ok(pocStateErrors(state).length > 0, JSON.stringify(state.receipts));
  }
  // Coherent flag receipts still pass.
  const replayed = goodState();
  replayed.receipts = runReceipts({ startReplayed: true });
  assert.deepEqual(pocStateErrors(replayed), []);
  const recovered = goodState();
  recovered.receipts = { documentId: "doc-1",
    recoveredByExternalRef: "outcome-unknown-upload" };
  assert.deepEqual(pocStateErrors(recovered), []);
});

test("R8 P2-3 conflicts and appliedRuns name this operation only", () => {
  const conflictFor = (state, extra = {}) => ({
    runId: "run-1", field: "name", kind: "manual-preserved",
    partnerId: state.intent.binding.partnerId, generation: 1,
    documentId: "doc-1", slot: "partner-pan", sequence: 1, ...extra });
  const mutations = [
    (s) => { s.application.appliedRuns = ["run-1", "run-OTHER"]; },
    (s) => { s.application.appliedRuns = ["run-OTHER", "run-1"]; },
    (s) => { s.application.conflicts = [conflictFor(s, { runId: "run-OTHER" })]; },
    (s) => { s.application.conflicts = [conflictFor(s, { partnerId: "partner-OTHER" })]; },
    (s) => { s.application.conflicts = [conflictFor(s, { documentId: "doc-OTHER" })]; },
    (s) => { s.application.conflicts = [conflictFor(s, { slot: "partner-aadhaar" })]; },
    (s) => { s.application.conflicts = [conflictFor(s, { generation: 999 })]; },
    (s) => { s.application.conflicts = [conflictFor(s, { sequence: 999 })]; },
    (s) => { s.application.conflicts = [conflictFor(s, { field: "otherField" })]; },
    (s) => { s.application.conflicts = [conflictFor(s, { kind: "banana" })]; },
    (s) => { const c = conflictFor(s); delete c.partnerId;
      s.application.conflicts = [c]; },
    (s) => { const c = conflictFor(s); delete c.documentId;
      s.application.conflicts = [c]; },
    (s) => { s.application.conflicts = [conflictFor(s), conflictFor(s)]; },
    (s) => { s.application.conflicts = [conflictFor(s,
      { field: "*", kind: "manual-preserved" })]; },
    (s) => { s.application.conflicts = [conflictFor(s,
      { kind: "quarantined" })]; },
    (s) => { s.application.conflicts = [conflictFor(s,
      { field: "*", kind: "quarantined", reason: "stale-run-sequence" })]; },
    (s) => { s.appliedMarker.outcome = "quarantined"; },
    (s) => { s.appliedMarker.outcome = "quarantined";
      s.application.conflicts = [conflictFor(s)]; },
  ];
  for (const mutate of mutations) {
    const state = appliedState(); mutate(state);
    assert.ok(pocStateErrors(state).length > 0,
      JSON.stringify(state.application.conflicts ?? state.application.appliedRuns));
  }
  // No marker: any appliedRuns entry or conflict is foreign to this
  // one-operation POC state (reconcile persists them atomically with
  // the marker).
  for (const mutate of [
    (s) => { s.application.appliedRuns = ["run-OTHER"]; },
    (s) => { s.receipts = runReceipts(); s.application.appliedRuns = ["run-OTHER"]; },
    (s) => { s.receipts = runReceipts();
      s.application.conflicts = [conflictFor(s)]; },
  ]) {
    const state = goodState(); mutate(state);
    assert.ok(pocStateErrors(state).length > 0,
      JSON.stringify(state.application.appliedRuns));
  }
});

// ---------- Script-level sequences ----------
const fakeSdk = path.join(pocDir, "test/fixtures/fake-sdk/index.js");
function scriptEnv(dir, extra = {}) {
  return { ...process.env,
    PHASE0_STATE_DIR: path.join(dir, ".local"), PHASE0_FIXTURE_SEED: "script-test",
    DOCUMENT_CORE_SDK_PATH: fakeSdk, DOCUMENT_CORE_BASE_URL: STAGING_BASE_URL,
    DOCUMENT_CORE_ORG_ADMIN_API_KEY: "fake-admin",
    DOCUMENT_CORE_CONSUMER_API_KEY: "fake-consumer",
    DOCUMENT_CORE_WORKER_CREDENTIAL: "fake-worker",
    FAKE_DC_STATE: path.join(dir, "fake-dc.json"),
    FAKE_POLL_LOG: path.join(dir, "poll.log"),
    PHASE0_POLL_SCRIPT: path.join(pocDir, "test/fixtures/fake-poll.mjs"),
    ...extra };
}
function runScript(script, env, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(pocDir, script), ...args],
      { env, cwd: pocDir });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
const pocState = (dir) => JSON.parse(
  readFileSync(path.join(dir, ".local/state.json"), "utf8"));
function seedState(dir, state, fake) {
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  if (state) writeFileSync(path.join(dir, ".local/state.json"), JSON.stringify(state));
  if (fake) writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify(fake));
}
const emptyFake = () => ({ calls: [], documents: [], runs: [], config: {} });

test("script R8 P2-1 starter refuses acceptance/upload/validation extra carriers", async () => {
  for (const [envExtra, receiptField] of [
    [{ FAKE_DC_EXTRA_ACCEPTANCE: JSON.stringify({ mappingProfileId: "OTHER-PROFILE" }) }, "runId"],
    [{ FAKE_DC_EXTRA_ACCEPTANCE: JSON.stringify({ processingPolicyVersion: 999 }) }, "runId"],
    [{ FAKE_DC_EXTRA_ACCEPTANCE: JSON.stringify({ kind: "result" }) }, "runId"],
    [{ FAKE_DC_EXTRA_ACCEPTANCE: JSON.stringify({ stage: "classification" }) }, "runId"],
    [{ FAKE_DC_EXTRA_ACCEPTANCE: JSON.stringify({ contractVersion: 999 }) }, "runId"],
    [{ FAKE_DC_EXTRA_ACCEPTANCE: JSON.stringify({ createdAt: "garbage" }) }, "runId"],
    [{ FAKE_DC_EXTRA_ACCEPTANCE: JSON.stringify(
        { deletedAt: "2026-01-01T00:00:00.000Z" }) }, "runId"],
    [{ FAKE_DC_EXTRA_UPLOAD: JSON.stringify({ mappingProfileId: "OTHER-PROFILE" }) }, "documentId"],
    [{ FAKE_DC_EXTRA_UPLOAD_DOC: JSON.stringify({ processingPolicyVersion: 999 }) }, "documentId"],
  ]) {
    const dir = mkdtempSync(path.join(tmpdir(), "phase0-r8-starter-extra-"));
    seedState(dir, null, emptyFake());
    const started = await runScript("run-poc.mjs", scriptEnv(dir, envExtra));
    assert.notEqual(started.code, 0,
      `${JSON.stringify(envExtra)}: ${started.stdout}${started.stderr}`);
    assert.equal(pocState(dir).receipts[receiptField], undefined,
      JSON.stringify(envExtra));
  }
  // Bootstrap validation naming a foreign flat pin never creates config.
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r8-validate-extra-"));
  seedState(dir, null, emptyFake());
  const bootstrapped = await runScript("bootstrap-config.mjs", scriptEnv(dir,
    { FAKE_DC_EXTRA_VALIDATION: JSON.stringify({ processingPolicyId: "OTHER-POLICY" }) }));
  assert.notEqual(bootstrapped.code, 0, bootstrapped.stdout + bootstrapped.stderr);
  const fake = JSON.parse(readFileSync(path.join(dir, "fake-dc.json"), "utf8"));
  assert.equal(fake.calls.filter((c) => c.method.endsWith(".create")).length, 0);
});

test("script R8 P2-1 resume refuses result-envelope extra carriers, no marker", async () => {
  for (const extra of [
    { mappingProfileVersion: 999 },
    { deletedAt: "2026-01-01T00:00:00.000Z" },
    { kind: "status" },
    { mappingResult: { id: "map_fake_1", orgId: ORG, status: "complete",
        profileId: "axemytax-phase0-pan-to-partner", profileVersion: 1,
        documentId: "doc_fake_1", runId: "run_fake_1",
        deletedAt: "2026-01-01T00:00:00.000Z",
        output: { partner: { panNumber: "AAAPZ1234C",
          name: "SYNTHETIC TEST PARTNER" } } } },
    { extraction: { id: "ext_fake_1", orgId: ORG, documentId: "doc_fake_1",
        status: "complete", document: { id: "doc-OTHER", type: "pan" } } },
  ]) {
    const dir = mkdtempSync(path.join(tmpdir(), "phase0-r8-result-extra-"));
    const state = goodState();
    state.receipts = { documentId: "doc_fake_1", runId: "run_fake_1",
      startStatus: "awaiting-agent", effectiveProcessing: effFor() };
    seedState(dir, state, { calls: [], config: {},
      documents: [{ id: "doc_fake_1", orgId: ORG, type: "pan",
        externalRef: state.intent.externalRef }],
      runs: [{ id: "run_fake_1", documentId: "doc_fake_1", orgId: ORG,
        status: "complete", effectiveProcessing: effFor() }] });
    const resumed = await runScript("resume-poc.mjs", scriptEnv(dir,
      { FAKE_DC_EXTRA_RESULT: JSON.stringify(extra) }));
    assert.equal(resumed.code, 8,
      `${JSON.stringify(extra)}: ${resumed.stdout}${resumed.stderr}`);
    assert.equal(pocState(dir).appliedMarker, null, JSON.stringify(extra));
  }
});

test("script R8 P2-3 incoherent persisted state resume exits corrupt, no apply", async () => {
  const mutations = [
    (s) => { s.receipts = { startReplayed: true }; },
    (s) => { s.receipts = { recoveredByExternalRef: "outcome-unknown-upload" }; },
    (s) => { s.receipts = { documentId: "doc_fake_1", runId: "run_fake_1",
        startStatus: "awaiting-agent", effectiveProcessing: effFor() };
      s.application.appliedRuns = ["run-OTHER"]; },
    (s) => { s.receipts = { documentId: "doc_fake_1", runId: "run_fake_1",
        startStatus: "awaiting-agent", effectiveProcessing: effFor() };
      s.application.conflicts = [{ runId: "run-OTHER", field: "name",
        kind: "manual-preserved", partnerId: s.intent.binding.partnerId,
        generation: 1, documentId: "doc_fake_1", slot: "partner-pan",
        sequence: 1 }]; },
  ];
  for (const mutate of mutations) {
    const dir = mkdtempSync(path.join(tmpdir(), "phase0-r8-state-coherence-"));
    const state = goodState(); mutate(state);
    seedState(dir, state, { calls: [], config: {},
      documents: [{ id: "doc_fake_1", orgId: ORG, type: "pan",
        externalRef: state.intent.externalRef }],
      runs: [{ id: "run_fake_1", documentId: "doc_fake_1", orgId: ORG,
        status: "complete", effectiveProcessing: effFor() }] });
    const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
    assert.equal(resumed.code, 11, resumed.stdout + resumed.stderr);
    assert.equal(pocState(dir).appliedMarker, null);
  }
});

test("script R8 P2-1 heartbeat flat-pin carrier refuses completion, poll untouched", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r8-heartbeat-extra-"));
  const env = scriptEnv(dir);
  seedState(dir, null, emptyFake());
  const started = await runScript("run-poc.mjs", env);
  assert.equal(started.code, 0, started.stderr);
  const state = pocState(dir);
  const lease = new Date(Date.now() + 300_000).toISOString();
  const OCR = "Name\nSYNTHETIC TEST PARTNER\nPermanent Account Number\nAAAPZ1234C";
  const packet = { taskId: "task_fake_1", orgId: ORG,
    pipelineRunId: state.receipts.runId, stageId: "stage-1",
    stageType: "information-identification", contractVersion: "1",
    inputFingerprint: "fp-1", leaseExpiresAt: lease,
    pinnedVersions: { documentType: { id: "pan", version: 1 } },
    document: { id: state.receipts.documentId, type: "pan" },
    input: { extractedText: OCR, document: { documentId: state.receipts.documentId } } };
  writeFileSync(path.join(dir, ".local/claim.json"), JSON.stringify([{
    taskId: "task_fake_1", orgId: ORG, pipelineRunId: state.receipts.runId,
    stageId: "stage-1", stageType: "information-identification",
    contractVersion: "1", claimId: "claim-1", leaseExpiresAt: lease,
    fencingToken: "fence-1", inputFingerprint: "fp-1", packet }]));
  writeFileSync(path.join(dir, ".local/result.json"), JSON.stringify({
    fencingToken: "fence-1", inputFingerprint: "fp-1", contractVersion: "1",
    output: { contractVersion: "1", fields: {
      panNumber: [{ rawValue: "AAAPZ1234C", confidence: 0.99,
        evidence: { page: null, quote: "AAAPZ1234C" } }],
      name: [{ rawValue: "SYNTHETIC TEST PARTNER", confidence: 0.99,
        evidence: { page: null, quote: "SYNTHETIC TEST PARTNER" } }] } } }));
  const fake = JSON.parse(readFileSync(path.join(dir, "fake-dc.json"), "utf8"));
  fake.serverPacket = packet; fake.serverFencingToken = "fence-1";
  writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify(fake));
  const completed = await runScript("complete-identification.mjs", scriptEnv(dir,
    { FAKE_DC_EXTRA_HEARTBEAT: JSON.stringify({ mappingProfileVersion: 999 }) }));
  assert.notEqual(completed.code, 0, completed.stdout + completed.stderr);
  assert.equal(existsSync(path.join(dir, "poll.log")), false);
});
