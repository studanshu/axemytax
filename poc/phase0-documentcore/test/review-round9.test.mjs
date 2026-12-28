// Regression tests for independent re-review round 9 of PR #7 (2026-12-28).
// Verdict on bc2a21a: NOT READY, no P1 (POC 169 / site 20 named pass).
// Residuals, each reproduced as a sequence before the fix (this file
// imports only exports that existed on bc2a21a, so fail-before is
// per-sequence; fake extra-carrier hooks are test infrastructure):
//  P2-1 nested containers (run/pipelineRun/application/partner/org/
//       organization/tenant/workspace/task/claim/mappingRun/references)
//       and flat aliases (org_id/document_id/run_id/slotId/workspaceId/
//       environment/baseUrl/sdkVersion/configVersion/provider/strategy/
//       aiProhibited/useCase/runtimeOverride/variant/limits) naming
//       another operation read as valid on acceptance/envelope/adoption/
//       claim/result/document; empty nested document {} / type-only /
//       documentId-without-id valid; judge-only upload/heartbeat/
//       validation nested mapping/extraction/effectiveProcessing/run/
//       references foreign valid, upload status "deleted" valid;
//       symbol/inherited/non-enumerable carriers invisible.
//  P2-2 isNotFound meta/context/extra/response.meta/cause.meta and
//       error_code tenant_mismatch, symbol/inherited code, all true.
//  P2-3 marker coherence: applied + pan empty rev0 + slotState {} + no
//       lastStatus valid; quarantined + pan extracted valid; applied +
//       manual-preserved conflict on panNumber beside pan extracted
//       same run valid; marker.at 2020/2999 valid.
//  Minor: BigInt/circular carriers throw in judge formatting instead of
//       valid:false; cleanup deletedAt before createdAt and nested
//       deleted identity under allowDeletedAt valid; acceptance
//       createdAt future/year-only valid; versionless string pins valid.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  configDefinitions, decideStarter, documentCarrierErrors, PINNED,
  pocStateErrors, reconcile, sameConfigContent, selectExpiredStartRun,
  STAGING_BASE_URL, validateIdentification, verifyCompletionFencing,
  verifyRunEnvelope, verifyStartAcceptance, workspaceHashExcludingPhase0,
} from "../lib/core.mjs";
import { isNotFound } from "../lib/env.mjs";
import { sampleApplication } from "../lib/fixture.mjs";
import {
  appliedState, effFor, goodState, ORG, runReceipts, starterRequest,
  workspaceFor,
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

// Foreign nested containers: every one names another operation. None is
// a carrier of any judged surface, so a per-surface allowlist rejects
// the class, not the spelling.
const FOREIGN_NESTED = [
  { run: { id: "run-OTHER", orgId: "OTHER-ORG" } },
  { pipelineRun: { id: "run-OTHER" } },
  { application: { applicationId: "app-OTHER" } },
  { partner: { partnerId: "partner-OTHER" } },
  { org: { id: "OTHER-ORG" } },
  { organization: { id: "OTHER-ORG" } },
  { tenant: { id: "OTHER-ORG" } },
  { workspace: { organizationId: "OTHER-ORG" } },
  { task: { taskId: "task-OTHER" } },
  { claim: { claimId: "claim-OTHER" } },
  { mappingRun: { id: "maprun-OTHER" } },
  { references: [{ id: "OTHER", orgId: "OTHER-ORG" }] },
  { metadata: { orgId: "OTHER-ORG" } },
  { context: { orgId: "OTHER-ORG" } },
  { meta: { orgId: "OTHER-ORG" } },
];
// Flat aliases / foreign routing identity spellings.
const FOREIGN_FLAT = [
  { org_id: "OTHER-ORG" }, { document_id: "doc-OTHER" }, { run_id: "run-OTHER" },
  { slotId: "partner-aadhaar" }, { workspaceId: "OTHER-ORG" },
  { environment: "production" }, { baseUrl: "https://evil.example" },
  { sdkVersion: "9.9.9" }, { configVersion: 999 },
  { provider: "evil-provider" }, { strategy: "evil-strategy" },
  { aiProhibited: true }, { useCase: "other-use-case" },
  { runtimeOverride: { strategy: "evil" } }, { variant: "other-variant" },
  { limits: { maxAttemptsPerStage: 99, maxAiCalls: 99 } },
  { task: "task-OTHER" }, { claim: "claim-OTHER" },
  { mappingRun: "maprun-OTHER" },
];

// ---------- P2-1 allowlists on acceptance / envelope / adoption ----------
test("R9 P2-1 acceptance allowlist rejects nested containers and flat aliases", () => {
  assert.equal(verifyStartAcceptance(goodAcceptance(), acceptCtx).valid, true);
  for (const extra of [...FOREIGN_NESTED, ...FOREIGN_FLAT,
    { extraction: { id: "ext-1", orgId: ORG, documentId: "doc-1",
        status: "complete", run: { id: "run-OTHER" } } },
    { mappingResult: mappingFor({ org_id: "OTHER-ORG" }) },
    { effectiveProcessing: effFor({ org_id: "OTHER-ORG" }) },
    { effectiveProcessing: effFor({ workspace: { organizationId: "OTHER-ORG" } }) },
    { effectiveProcessing: effFor({ environment: "production" }) },
    { effectiveProcessing: effFor({ sdkVersion: "9.9.9" }) },
    { document: {} },
    { document: { type: "pan" } },
    { document: { documentId: "doc-1", type: "pan" } },
    { document: { id: "doc-1" } },
    // Versionless string pins are partial identity (minor).
    { mappingProfile: "axemytax-phase0-pan-to-partner" },
    { processingPolicy: "axemytax-phase0-processing" },
    { profile: "axemytax-phase0-pan-to-partner" },
    { policy: "axemytax-phase0-processing" },
    { effectiveProcessing: effFor({ orgPolicy: "axemytax-phase0-processing" }) },
    // Acceptance timestamps: future / year-only / impossible dates.
    { createdAt: "2999-01-01T00:00:00.000Z" },
    { createdAt: "2026" },
    { createdAt: "2026-02-30T00:00:00.000Z" },
    { updatedAt: "2999-01-01T00:00:00.000Z" },
    { createdAt: "2026-01-01" },
  ]) assert.equal(verifyStartAcceptance({ ...goodAcceptance(), ...extra },
    acceptCtx).valid, false, JSON.stringify(extra));
  // Scoped positive: documentType string form is type identity only,
  // like the flat type carrier; nested document with id+type passes.
  assert.equal(verifyStartAcceptance({ ...goodAcceptance(),
    documentType: "pan", document: { id: "doc-1", type: "pan" } },
    acceptCtx).valid, true);
  // Symbol / inherited / non-enumerable carriers are carriers too.
  const symbolCarrier = goodAcceptance();
  symbolCarrier[Symbol("orgId")] = "OTHER-ORG";
  assert.equal(verifyStartAcceptance(symbolCarrier, acceptCtx).valid, false);
  const inherited = Object.assign(Object.create({ orgId: "OTHER-ORG" }),
    goodAcceptance());
  assert.equal(verifyStartAcceptance(inherited, acceptCtx).valid, false);
  const inheritedRun = Object.assign(
    Object.create({ run: { id: "run-OTHER" } }), goodAcceptance());
  assert.equal(verifyStartAcceptance(inheritedRun, acceptCtx).valid, false);
  const hidden = goodAcceptance();
  Object.defineProperty(hidden, "run", { value: { id: "run-OTHER" } });
  assert.equal(verifyStartAcceptance(hidden, acceptCtx).valid, false);
});

test("R9 P2-1 envelope allowlist rejects nested containers and flat aliases", () => {
  assert.equal(verifyRunEnvelope(resultEnvelope(), { ...envCtx, kind: "result" }).valid, true);
  assert.equal(verifyRunEnvelope(statusEnvelope(), { ...envCtx, kind: "status" }).valid, true);
  for (const extra of [...FOREIGN_NESTED, ...FOREIGN_FLAT]) {
    assert.equal(verifyRunEnvelope(resultEnvelope(extra),
      { ...envCtx, kind: "result" }).valid, false, `result ${JSON.stringify(extra)}`);
    assert.equal(verifyRunEnvelope(statusEnvelope(extra),
      { ...envCtx, kind: "status" }).valid, false, `status ${JSON.stringify(extra)}`);
  }
  for (const env of [
    resultEnvelope({ document: {} }),
    resultEnvelope({ document: { type: "pan" } }),
    resultEnvelope({ document: { documentId: "doc-1", type: "pan" } }),
    resultEnvelope({ extraction: { id: "ext-1", orgId: ORG, documentId: "doc-1",
      status: "complete", document: {} } }),
    resultEnvelope({ extraction: { id: "ext-1", orgId: ORG, documentId: "doc-1",
      status: "complete", document: { type: "pan" } } }),
    resultEnvelope({ mappingResult: mappingFor({ document: { documentId: "doc-1" } }) }),
    resultEnvelope({ mappingResult: mappingFor({ workspace: { organizationId: "OTHER" } }) }),
    resultEnvelope({ mappingResult: mappingFor({ input: { extractionIds: ["ext-1"],
      run: { id: "run-OTHER" } } }) }),
    resultEnvelope({ createdAt: "2999-01-01T00:00:00.000Z" }),
    resultEnvelope({ createdAt: "2026" }),
    statusEnvelope({ createdAt: "2999-01-01T00:00:00.000Z" }),
  ]) assert.equal(verifyRunEnvelope(env, { ...envCtx, kind: "result" }).valid,
    false, JSON.stringify(env));
  const symbolMapping = resultEnvelope();
  symbolMapping.mappingResult[Symbol("orgId")] = "OTHER-ORG";
  assert.equal(verifyRunEnvelope(symbolMapping, { ...envCtx, kind: "result" }).valid, false);
  const inherited = Object.assign(Object.create({ tenantId: "OTHER-ORG" }),
    resultEnvelope());
  assert.equal(verifyRunEnvelope(inherited, { ...envCtx, kind: "result" }).valid, false);
});

test("R9 P2-1 adoption candidate allowlist rejects nested/flat foreign carriers", () => {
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
  for (const extra of [...FOREIGN_NESTED, ...FOREIGN_FLAT,
    { document: {} }, { document: { type: "pan" } },
    { createdAt: "2026" },
  ]) assert.notEqual(select([runFor(extra)]).outcome, "unique",
    JSON.stringify(extra));
});

// ---------- P2-1 claim / result / document surfaces ----------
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

test("R9 P2-1 completion claim/result allowlists reject foreign carriers", () => {
  assert.equal(verifyCompletionFencing(claimFor(), resultFor()).valid, true);
  for (const extra of [...FOREIGN_NESTED, ...FOREIGN_FLAT,
    { effectiveProcessing: effFor({ orgId: "OTHER-ORG" }) },
    { extraction: { id: "ext-1", orgId: "OTHER-ORG", documentId: "doc-OTHER",
        status: "complete" } },
    { document: {} }, { document: { type: "pan" } },
    { document: { documentId: "doc-1", type: "pan" } },
    { createdAt: "2999-01-01T00:00:00.000Z" }, { createdAt: "2026" },
  ]) {
    assert.equal(verifyCompletionFencing(claimFor(), resultFor(extra)).valid,
      false, `result ${JSON.stringify(extra)}`);
    assert.equal(verifyCompletionFencing(claimFor(extra), resultFor()).valid,
      false, `claim ${JSON.stringify(extra)}`);
  }
  const symbolResult = resultFor();
  symbolResult[Symbol("orgId")] = "OTHER-ORG";
  assert.equal(verifyCompletionFencing(claimFor(), symbolResult).valid, false);
  const inheritedClaim = Object.assign(Object.create({ orgId: "OTHER-ORG" }),
    claimFor());
  assert.equal(verifyCompletionFencing(inheritedClaim, resultFor()).valid, false);
});

test("R9 P2-1 document record allowlist + cleanup deleted coherence", () => {
  const docCtx = { expectedOrgId: ORG, pinned: { ...PINNED }, externalRef: EXT_REF,
    documentId: "doc-1", requireOrgId: true, requireExternalRef: true, ...BINDING_CTX };
  const goodDoc = () => ({ id: "doc-1", orgId: ORG, type: "pan",
    externalRef: { ...EXT_REF }, deletedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z" });
  assert.deepEqual(documentCarrierErrors(goodDoc(), docCtx), []);
  for (const extra of [...FOREIGN_NESTED, ...FOREIGN_FLAT,
    { effectiveProcessing: effFor({ orgId: "OTHER-ORG" }) },
    { document: {} }, { createdAt: "2999-01-01T00:00:00.000Z" },
    { createdAt: "2026" },
  ]) assert.ok(documentCarrierErrors({ ...goodDoc(), ...extra }, docCtx).length > 0,
    JSON.stringify(extra));
  const symbolDoc = goodDoc();
  symbolDoc[Symbol("orgId")] = "OTHER-ORG";
  assert.ok(documentCarrierErrors(symbolDoc, docCtx).length > 0);
  const inheritedDoc = Object.assign(Object.create({ tenantId: "OTHER-ORG" }),
    goodDoc());
  assert.ok(documentCarrierErrors(inheritedDoc, docCtx).length > 0);
  // Cleanup delete response (sole allowDeletedAt surface): deletedAt
  // must cohere with createdAt, and nested deleted identity is never
  // laundered by the top-level allowance (minor).
  const deletedCtx = { ...docCtx, allowDeletedAt: true };
  const deletedDoc = () => ({ ...goodDoc(),
    deletedAt: "2026-01-02T00:00:00.000Z" });
  assert.deepEqual(documentCarrierErrors(deletedDoc(), deletedCtx), []);
  for (const bad of [
    { ...deletedDoc(), createdAt: "2026-01-03T00:00:00.000Z" },
    { ...deletedDoc(), deletedAt: "2999-01-01T00:00:00.000Z" },
    { ...deletedDoc(), deletedAt: "2026" },
    { ...deletedDoc(), document: { id: "doc-1", type: "pan", status: "deleted",
        deletedAt: "2026-01-02T00:00:00.000Z" } },
    { ...deletedDoc(), mappingResult: mappingFor({
        deletedAt: "2026-01-02T00:00:00.000Z" }) },
    { ...deletedDoc(), extraction: { id: "ext-1", orgId: ORG,
        documentId: "doc-1", status: "complete",
        deletedAt: "2026-01-02T00:00:00.000Z" } },
  ]) assert.ok(documentCarrierErrors(bad, deletedCtx).length > 0,
    JSON.stringify(bad));
});

// ---------- P2-2 isNotFound whole-graph judging ----------
test("R9 P2-2 isNotFound judges code/type/status anywhere in the graph", () => {
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  assert.equal(isNotFound({ status: 404, code: "not_found",
    meta: { code: "not_found", status: 404 },
    context: { type: "NotFoundError" } }), true);
  for (const bad of [
    { status: 404, meta: { code: "tenant_mismatch" } },
    { status: 404, context: { code: "tenant_mismatch" } },
    { status: 404, extra: { code: "tenant_mismatch" } },
    { status: 404, response: { meta: { code: "tenant_mismatch" } } },
    { status: 404, cause: { meta: { code: "tenant_mismatch" } } },
    { status: 404, error_code: "tenant_mismatch" },
    { status: 404, meta: { error_code: "tenant_mismatch" } },
    { status: 404, meta: { status: 403 } },
    { status: 404, meta: [{ status: 403 }] },
    { status: 404, headers: { code: "tenant_mismatch" } },
    { status: 404, info: { type: "tenant_mismatch" } },
    { status: 404, status_code: 403 },
    { status: 404, http_status: 403 },
    { status: 404, meta: { meta: { meta: { code: "tenant_mismatch" } } } },
  ]) assert.equal(isNotFound(bad), false, JSON.stringify(bad));
  const symbolCode = { status: 404 };
  symbolCode[Symbol("code")] = "tenant_mismatch";
  assert.equal(isNotFound(symbolCode), false);
  const inheritedCode = Object.assign(
    Object.create({ code: "tenant_mismatch" }), { status: 404 });
  assert.equal(isNotFound(inheritedCode), false);
  const inheritedStatus = Object.assign(
    Object.create({ status: 404 }), { code: "not_found" });
  assert.equal(isNotFound(inheritedStatus), false);
});

// ---------- P2-3 marker coherence ----------
const conflictFor = (state, extra = {}) => ({
  runId: "run-1", field: "name", kind: "manual-preserved",
  partnerId: state.intent.binding.partnerId, generation: 1,
  documentId: "doc-1", slot: "partner-pan", sequence: 1, ...extra });
function coherentApplied() {
  const state = appliedState();
  state.receipts = runReceipts({ mappingResultId: "map-1",
    finalStatus: "complete", lastStatus: "complete" });
  const partner = state.application.partners[0];
  partner.fields.panNumber = { value: "AAAPZ1234C", source: "extracted",
    revision: 1, tombstone: false,
    provenance: { documentId: "doc-1", runId: "run-1", slot: "partner-pan",
      mappingProfileId: "axemytax-phase0-pan-to-partner",
      mappingProfileVersion: 1 } };
  partner.slotState = { "partner-pan": { generation: 1, lastAppliedSequence: 1 } };
  state.application.appliedRuns = ["run-1"];
  state.application.conflicts = [conflictFor(state),
    conflictFor(state, { field: "fatherName", kind: "confirmed-preserved" })];
  state.appliedMarker = { runId: "run-1", at: new Date().toISOString(),
    outcome: "applied", duplicateOutcome: "duplicate" };
  return state;
}
function coherentQuarantined() {
  const state = coherentApplied();
  const partner = state.application.partners[0];
  partner.fields.panNumber = { value: null, source: "empty", revision: 0,
    provenance: null, tombstone: false };
  partner.slotState = {};
  state.application.status = "submitted";
  state.application.conflicts = [conflictFor(state,
    { field: "*", kind: "quarantined", reason: "post-submission" })];
  state.appliedMarker = { ...state.appliedMarker, outcome: "quarantined" };
  return state;
}

test("R9 P2-3 marker outcome coheres with fields, slot, receipts, time", () => {
  assert.deepEqual(pocStateErrors(coherentApplied()), []);
  assert.deepEqual(pocStateErrors(coherentQuarantined()), []);
  const mutations = [
    // applied + pan empty rev0 + slot {} + no lastStatus (reviewer).
    (s) => { const p = s.application.partners[0];
      p.fields.panNumber = { value: null, source: "empty", revision: 0,
        provenance: null, tombstone: false };
      p.slotState = {}; delete s.receipts.lastStatus; },
    (s) => { s.application.partners[0].slotState = {}; },
    (s) => { s.application.partners[0].slotState =
      { "partner-pan": { generation: 1, lastAppliedSequence: 999 } }; },
    (s) => { delete s.receipts.lastStatus; },
    // applied + manual-preserved conflict on panNumber beside pan
    // extracted from the same run (reviewer).
    (s) => { s.application.conflicts = [conflictFor(s, { field: "panNumber" })]; },
    (s) => { s.application.conflicts =
      [conflictFor(s, { field: "fatherName", kind: "manual-preserved" })]; },
    (s) => { s.application.conflicts =
      [conflictFor(s, { field: "name", kind: "confirmed-preserved" })]; },
    (s) => { s.application.conflicts =
      [conflictFor(s, { field: "dateOfBirth", kind: "manual-preserved" })]; },
    (s) => { s.application.conflicts =
      [conflictFor(s, { field: "panNumber", kind: "stale-base-revision" })]; },
    (s) => { s.application.status = "submitted"; },
    (s) => { s.application.partners[0].removed = true; },
    (s) => { s.appliedMarker.at = "2020-01-01T00:00:00.000Z"; },
    (s) => { s.appliedMarker.at = "2999-01-01T00:00:00.000Z"; },
    (s) => { s.appliedMarker.at = "2026"; },
  ];
  for (const mutate of mutations) {
    const state = coherentApplied(); mutate(state);
    assert.ok(pocStateErrors(state).length > 0,
      JSON.stringify(state.appliedMarker));
  }
  // quarantined + pan extracted (reviewer), and reason incoherence.
  for (const mutate of [
    (s) => { const a = coherentApplied();
      s.application.partners[0].fields.panNumber =
        a.application.partners[0].fields.panNumber; },
    (s) => { s.application.status = "draft"; },
    (s) => { s.application.partners[0].slotState =
      { "partner-pan": { generation: 1, lastAppliedSequence: 1 } }; },
    (s) => { delete s.receipts.lastStatus; },
    (s) => { s.application.conflicts = [conflictFor(s,
      { field: "*", kind: "quarantined", reason: "partner-removed" })]; },
  ]) {
    const state = coherentQuarantined(); mutate(state);
    assert.ok(pocStateErrors(state).length > 0,
      JSON.stringify(state.application.conflicts));
  }
  // No marker: final receipts / slot progress are marker-atomic writes.
  for (const mutate of [
    (s) => { s.receipts = runReceipts({ mappingResultId: "map-1",
      finalStatus: "complete", lastStatus: "complete" }); },
    (s) => { s.receipts = runReceipts();
      s.application.partners[0].slotState =
        { "partner-pan": { generation: 1, lastAppliedSequence: 1 } }; },
  ]) {
    const state = goodState(); mutate(state);
    assert.ok(pocStateErrors(state).length > 0);
  }
});

// ---------- Minor: BigInt / circular never throw out of a judge ----------
test("R9 minor BigInt and circular carriers judge invalid, never throw", () => {
  assert.equal(verifyStartAcceptance({ ...goodAcceptance(), orgId: 10n },
    acceptCtx).valid, false);
  const circular = { ...goodAcceptance() };
  circular.run = circular;
  assert.equal(verifyStartAcceptance(circular, acceptCtx).valid, false);
  const circularEnv = resultEnvelope();
  circularEnv.mappingResult.output.partner.self = circularEnv;
  assert.equal(verifyRunEnvelope(circularEnv, { ...envCtx, kind: "result" }).valid, false);
  assert.equal(verifyCompletionFencing(claimFor(),
    resultFor({ taskId: 10n })).valid, false);
  assert.ok(documentCarrierErrors(
    { id: "doc-1", orgId: 10n, type: "pan", externalRef: { ...EXT_REF } },
    { expectedOrgId: ORG, pinned: { ...PINNED }, externalRef: EXT_REF,
      documentId: "doc-1", ...BINDING_CTX }).length > 0);
  const bigState = coherentApplied();
  bigState.application.appliedRuns = [10n];
  assert.ok(pocStateErrors(bigState).length > 0);
  const circularState = coherentApplied();
  circularState.application.appliedRuns = [circularState.application];
  assert.ok(pocStateErrors(circularState).length > 0);
  assert.equal(isNotFound({ status: 404n, code: "not_found" }), false);
  const circularError = { status: 404, code: "not_found" };
  circularError.meta = { code: "tenant_mismatch", self: circularError };
  assert.equal(isNotFound(circularError), false);
  const defs = configDefinitions(1);
  const stored = { ...structuredClone(defs.mappingProfile), version: 1,
    status: "published", orgId: ORG,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z" };
  assert.equal(sameConfigContent("mappingProfiles", defs.mappingProfile,
    stored, { expectedOrgId: ORG }), true);
  assert.equal(sameConfigContent("mappingProfiles", defs.mappingProfile,
    { ...stored, version: 1n }, { expectedOrgId: ORG }), false);
  const circularStored = { ...stored };
  circularStored.self = circularStored;
  assert.equal(sameConfigContent("mappingProfiles", defs.mappingProfile,
    circularStored, { expectedOrgId: ORG }), false);
  const inheritedStored = Object.assign(
    Object.create({ tenantId: "OTHER-ORG" }), stored);
  assert.equal(sameConfigContent("mappingProfiles", defs.mappingProfile,
    inheritedStored, { expectedOrgId: ORG }), false);
});

// ---------- Class audit: neighbouring judge surfaces ----------
test("R9 class audit workspace/identification/reconcile/starter allowlists", () => {
  assert.equal(typeof workspaceHashExcludingPhase0(workspaceFor()), "string");
  const foreignEntry = workspaceFor();
  foreignEntry.resources.documentTypes[0].org_id = "OTHER-ORG";
  assert.throws(() => workspaceHashExcludingPhase0(foreignEntry), TypeError);
  const foreignSummary = workspaceFor();
  foreignSummary.resources.documentTypes[0].summary = { orgId: "OTHER-ORG" };
  assert.throws(() => workspaceHashExcludingPhase0(foreignSummary), TypeError);
  const OCR = "Name\nSYNTHETIC TEST PARTNER\nPermanent Account Number\nAAAPZ1234C";
  const output = { contractVersion: "1", fields: {
    panNumber: [{ rawValue: "AAAPZ1234C", confidence: 0.99,
      evidence: { page: null, quote: "AAAPZ1234C" } }],
    name: [{ rawValue: "SYNTHETIC TEST PARTNER", confidence: 0.99,
      evidence: { page: null, quote: "SYNTHETIC TEST PARTNER" } }] } };
  assert.equal(validateIdentification(output, OCR).valid, true);
  assert.equal(validateIdentification({ ...output, orgId: "OTHER-ORG" },
    OCR).valid, false);
  const foreignCandidate = structuredClone(output);
  foreignCandidate.fields.name[0].orgId = "OTHER-ORG";
  assert.equal(validateIdentification(foreignCandidate, OCR).valid, false);
  const app = sampleApplication("script-test", 1);
  const binding = { runId: "run-1", applicationId: app.applicationId,
    partnerId: app.partners[0].partnerId, slot: "partner-pan",
    documentId: "doc-1", generation: 1, sequence: 1,
    mappingProfileVersion: 1,
    baseRevisions: { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 } };
  assert.equal(reconcile(app, binding,
    { partner: { panNumber: "AAAPZ1234C" } }).outcome, "applied");
  assert.throws(() => reconcile(app, { ...binding, orgId: "OTHER-ORG" },
    { partner: { panNumber: "AAAPZ1234C" } }), TypeError);
  assert.equal(decideStarter(null, starterRequest()).action, "fresh");
  assert.notEqual(decideStarter(null,
    starterRequest({ environment: "production" })).action, "fresh");
});

// ---------- Script-level sequences (judge-only surfaces) ----------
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
const fakeState = (dir) => JSON.parse(
  readFileSync(path.join(dir, "fake-dc.json"), "utf8"));
function seedState(dir, state, fake) {
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  if (state) writeFileSync(path.join(dir, ".local/state.json"), JSON.stringify(state));
  if (fake) writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify(fake));
}
const emptyFake = () => ({ calls: [], documents: [], runs: [], config: {} });

test("script R9 P2-1 upload wrapper nested/flat/status foreign carriers refuse", async () => {
  for (const extra of [
    { status: "deleted" },
    { mappingResult: { id: "map-OTHER", orgId: "OTHER-ORG", status: "complete" } },
    { extraction: { id: "ext-OTHER", orgId: "OTHER-ORG", status: "complete" } },
    { effectiveProcessing: { orgId: "OTHER-ORG" } },
    { run: { id: "run-OTHER" } },
    { references: [{ id: "OTHER", orgId: "OTHER-ORG" }] },
    { org_id: "OTHER-ORG" },
    { environment: "production" },
    { baseUrl: "https://evil.example" },
    { workspace: { organizationId: "OTHER-ORG" } },
  ]) {
    const dir = mkdtempSync(path.join(tmpdir(), "phase0-r9-upload-extra-"));
    seedState(dir, null, emptyFake());
    const started = await runScript("run-poc.mjs", scriptEnv(dir,
      { FAKE_DC_EXTRA_UPLOAD: JSON.stringify(extra) }));
    assert.notEqual(started.code, 0,
      `${JSON.stringify(extra)}: ${started.stdout}${started.stderr}`);
    assert.equal(pocState(dir).receipts.documentId, undefined,
      JSON.stringify(extra));
  }
  // Acceptance createdAt future refuses at the starter too.
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r9-accept-time-"));
  seedState(dir, null, emptyFake());
  const started = await runScript("run-poc.mjs", scriptEnv(dir,
    { FAKE_DC_EXTRA_ACCEPTANCE: JSON.stringify(
        { createdAt: "2999-01-01T00:00:00.000Z" }) }));
  assert.notEqual(started.code, 0, started.stdout + started.stderr);
  assert.equal(pocState(dir).receipts.runId, undefined);
});

test("script R9 P2-1 bootstrap validation nested/references foreign refuse", async () => {
  for (const extra of [
    { mappingResult: { id: "map-OTHER", orgId: "OTHER-ORG" } },
    { extraction: { id: "ext-OTHER", orgId: "OTHER-ORG" } },
    { effectiveProcessing: { orgId: "OTHER-ORG" } },
    { run: { id: "run-OTHER" } },
    { references: [{ id: "OTHER-CONFIG", kind: "mapping-profile",
        orgId: "OTHER-ORG" }] },
    { references: [{ id: "axemytax-phase0-pan-to-partner", org_id: "OTHER" }] },
    { org_id: "OTHER-ORG" },
    { environment: "production" },
  ]) {
    const dir = mkdtempSync(path.join(tmpdir(), "phase0-r9-validate-extra-"));
    seedState(dir, null, emptyFake());
    const bootstrapped = await runScript("bootstrap-config.mjs", scriptEnv(dir,
      { FAKE_DC_EXTRA_VALIDATION: JSON.stringify(extra) }));
    assert.notEqual(bootstrapped.code, 0,
      `${JSON.stringify(extra)}: ${bootstrapped.stdout}${bootstrapped.stderr}`);
    assert.equal(fakeState(dir).calls.filter((c) => c.method.endsWith(".create")).length,
      0, JSON.stringify(extra));
  }
});

test("script R9 P2-1 heartbeat nested foreign carriers refuse completion", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r9-heartbeat-extra-"));
  seedState(dir, null, emptyFake());
  const started = await runScript("run-poc.mjs", scriptEnv(dir));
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
  const fake = fakeState(dir);
  fake.serverPacket = packet; fake.serverFencingToken = "fence-1";
  writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify(fake));
  for (const extra of [
    { mappingResult: { id: "map-OTHER", orgId: "OTHER-ORG" } },
    { extraction: { id: "ext-OTHER", orgId: "OTHER-ORG" } },
    { effectiveProcessing: { orgId: "OTHER-ORG" } },
    { run: { id: "run-OTHER" } },
    { references: [{ id: "OTHER", orgId: "OTHER-ORG" }] },
    { org_id: "OTHER-ORG" },
    { environment: "production" },
  ]) {
    const completed = await runScript("complete-identification.mjs",
      scriptEnv(dir, { FAKE_DC_EXTRA_HEARTBEAT: JSON.stringify(extra) }));
    assert.notEqual(completed.code, 0,
      `${JSON.stringify(extra)}: ${completed.stdout}${completed.stderr}`);
    assert.equal(existsSync(path.join(dir, "poll.log")), false,
      JSON.stringify(extra));
  }
});

test("script R9 minor cleanup nested deleted / deletedAt-before-createdAt leftover", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r9-cleanup-extra-"));
  const state = goodState();
  state.receipts = { documentId: "doc_fake_1", runId: "run_fake_1",
    startStatus: "awaiting-agent", effectiveProcessing: effFor() };
  const defs = configDefinitions(1);
  const stored = (def) => ({ ...structuredClone(def), version: 1,
    status: "published", orgId: ORG,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z" });
  const policy = stored(defs.processingPolicy);
  policy.stages = { classification: { strategy: "ai",
      fallback: { action: "manual-review" } },
    informationIdentification: { strategy: "ai" },
    extraction: { strategy: "ai" }, mapping: { strategy: "deterministic" } };
  policy.defaultFallback = { action: "manual-review" };
  seedState(dir, state, { calls: [], runs: [],
    documents: [{ id: "doc_fake_1", orgId: ORG, type: "pan",
      externalRef: state.intent.externalRef }],
    config: { "mappingProfiles:axemytax-phase0-pan-to-partner@1":
        stored(defs.mappingProfile),
      "processingPolicies:axemytax-phase0-processing@1": policy } });
  for (const extra of [
    { createdAt: "2999-01-01T00:00:00.000Z" },
    { document: { id: "doc_fake_1", type: "pan", status: "deleted",
        deletedAt: "2026-01-02T00:00:00.000Z" } },
    { mappingResult: { id: "map-OTHER", orgId: ORG, status: "complete",
        profileId: "axemytax-phase0-pan-to-partner", profileVersion: 1,
        deletedAt: "2026-01-02T00:00:00.000Z" } },
    { org_id: "OTHER-ORG" },
  ]) {
    const cleaned = await runScript("cleanup.mjs", scriptEnv(dir,
      { FAKE_DC_EXTRA_DELETE: JSON.stringify(extra) }));
    assert.notEqual(cleaned.code, 0,
      `${JSON.stringify(extra)}: ${cleaned.stdout}${cleaned.stderr}`);
    assert.match(cleaned.stdout + cleaned.stderr, /may remain/);
  }
});

test("script R9 P2-3 incoherent applied state resume exits corrupt, no apply", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r9-marker-"));
  const state = coherentApplied();
  const partner = state.application.partners[0];
  partner.fields.panNumber = { value: null, source: "empty", revision: 0,
    provenance: null, tombstone: false };
  partner.slotState = {};
  delete state.receipts.lastStatus;
  state.receipts.documentId = "doc_fake_1";
  state.receipts.runId = "run_fake_1";
  state.appliedMarker.runId = "run_fake_1";
  state.application.appliedRuns = ["run_fake_1"];
  for (const conflict of state.application.conflicts) {
    conflict.runId = "run_fake_1"; conflict.documentId = "doc_fake_1";
  }
  seedState(dir, state, { calls: [], config: {},
    documents: [{ id: "doc_fake_1", orgId: ORG, type: "pan",
      externalRef: state.intent.externalRef }],
    runs: [{ id: "run_fake_1", documentId: "doc_fake_1", orgId: ORG,
      status: "complete", effectiveProcessing: effFor() }] });
  const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
  assert.equal(resumed.code, 11, resumed.stdout + resumed.stderr);
});
