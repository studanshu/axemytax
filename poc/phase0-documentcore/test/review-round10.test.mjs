// Regression tests for independent re-review round 10 of PR #7
// (2026-12-28). Verdict on 10be2e1: NOT READY, no P1 (POC 183 / site 20
// named pass). Residuals, each reproduced before the fix (this file
// imports only exports that existed on 10be2e1, so fail-before is
// per-sequence):
//  P2-1 allowlisted-but-unjudged carriers: mappingRunId/extractionId/
//       status trio foreign on every surface, heartbeat claimId,
//       extraction {}/{id other}/{status complete} adoption-unique,
//       provenance field/targetPath/source unbound (confidence-only
//       valid), mapping input extractionId singular uncompared.
//  P2-2 eff attempts interiors (provider object/fallback/
//       requestedStrategy/status trio/workerPool/source) adoption-
//       unique; fallbackHistory foreign/BigInt valid (receipt JSON
//       throw); stage status/runStatus failed valid.
//  P2-3 isNotFound spelling enumeration: reason/errorType/error_type/
//       kind/detail/title/message tenant, httpStatusCode/responseCode
//       403, statusText Forbidden, array extra prop, Map, inherited
//       non-enumerable/symbol/meta:true all read as plain not-found.
//  P2-4 legit breaks: validation id rejected (VALIDATION_KEYS omits
//       id, dead judge); cleanup deleted:true rejected (allowance not
//       threaded).
//  Minor: marker precedence (quarantined post-submission+removed,
//       stale+submitted+removed+legacy valid); workspace summary/
//       defaultPipeline/register timestamps denylist; Object.prototype
//       pollution carriers; validation references kind/id mismatch;
//       cleanup evidence prints whole delete response (mapping
//       output) — redact/minimize.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  configDefinitions, documentCarrierErrors, effectiveProcessingErrors,
  heartbeatErrors, packetCarrierErrors, PINNED, pocStateErrors,
  selectExpiredStartRun, STAGING_BASE_URL, uploadReceiptErrors,
  validationErrors, verifyCompletionFencing, verifyRunEnvelope,
  verifyStartAcceptance, workspaceHashExcludingPhase0,
} from "../lib/core.mjs";
import { isNotFound } from "../lib/env.mjs";
import {
  appliedState, effFor, goodState, ORG, runReceipts, workspaceFor,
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
const extractionFor = (extra = {}) => ({ id: "ext-1", orgId: ORG,
  documentId: "doc-1", status: "complete", ...extra });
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
const stagesFor = () => ([
  { stage: "classification", slot: "classification", strategy: "ai",
    requestedStrategy: "ai", providerId: "external-ai-agent",
    providerVersion: "1", provider: { adapter: "external-ai-agent", version: "1" },
    providerKind: "ai", executionStrategy: "worker-pull",
    workerPool: "document-intelligence", source: "org-classification",
    maxAttempts: 2, fallback: [{ action: "manual-review", maxAttempts: 1 }],
    fallbackUsed: false },
  { stage: "extraction", slot: "informationIdentification", strategy: "ai",
    requestedStrategy: "ai", providerId: "external-ai-agent",
    providerVersion: "1", provider: { adapter: "external-ai-agent", version: "1" },
    providerKind: "ai", executionStrategy: "worker-pull",
    workerPool: "document-intelligence", source: "org-type-route",
    maxAttempts: 2, fallback: [{ action: "manual-review", maxAttempts: 1 }],
    fallbackUsed: false },
  { stage: "mapping", slot: "mapping", strategy: "deterministic",
    requestedStrategy: "deterministic", providerId: "deterministic",
    providerVersion: "4", provider: { adapter: "deterministic", version: "4" },
    providerKind: "deterministic", executionStrategy: "direct",
    workerPool: null, source: "org-type-route", maxAttempts: 2,
    fallback: [{ action: "manual-review", maxAttempts: 1 }],
    fallbackUsed: false },
]);

// ---------- P2-1 status trio / mappingRunId / extractionId ----------
test("R10 P2-1 status trio and run/extraction ids judged on every surface", () => {
  assert.equal(verifyStartAcceptance(goodAcceptance(), acceptCtx).valid, true);
  assert.equal(verifyRunEnvelope(resultEnvelope(), { ...envCtx, kind: "result" }).valid, true);
  // Corroborated carriers pass: mappingRunId agreeing across envelope
  // + eff + mapping id, extractionId naming the extraction/input.
  assert.equal(verifyRunEnvelope(resultEnvelope({
    mappingRunId: "map-1", extractionId: "ext-1",
    effectiveProcessing: effFor({ mappingRunId: "map-1" }),
    mappingResult: mappingFor({ mappingRunId: "map-1",
      input: { extractionIds: ["ext-1"], extractionId: "ext-1" } }),
    extraction: extractionFor({ mappingRunId: "map-1", extractionId: "ext-1" }),
  }), { ...envCtx, kind: "result" }).valid, true);
  assert.equal(verifyRunEnvelope(resultEnvelope({
    runStatus: "succeeded", mappingStatus: "complete",
  }), { ...envCtx, kind: "result" }).valid, true);

  const foreignTop = [
    { mappingRunId: "maprun-OTHER" }, { extractionId: "ext-OTHER" },
    { runStatus: "failed" }, { mappingStatus: "failed" },
    { runStatus: "banana" }, { mappingStatus: "banana" },
  ];
  for (const extra of foreignTop) {
    assert.equal(verifyStartAcceptance({ ...goodAcceptance(), ...extra },
      acceptCtx).valid, false, `acceptance ${JSON.stringify(extra)}`);
    assert.equal(verifyRunEnvelope(resultEnvelope(extra),
      { ...envCtx, kind: "result" }).valid, false, `result ${JSON.stringify(extra)}`);
    assert.equal(verifyRunEnvelope(statusEnvelope(extra),
      { ...envCtx, kind: "status" }).valid, false, `status ${JSON.stringify(extra)}`);
    assert.equal(verifyCompletionFencing(claimFor(), resultFor(extra)).valid,
      false, `completion result ${JSON.stringify(extra)}`);
    assert.equal(verifyCompletionFencing(claimFor(extra), resultFor()).valid,
      false, `claim ${JSON.stringify(extra)}`);
  }
  // Nested surfaces: eff, mapping, extraction, classification, input,
  // provenance, packet, packet input, document, upload, heartbeat,
  // validation — foreign trio/ids never agree by allowlist.
  for (const extra of foreignTop) {
    assert.equal(verifyRunEnvelope(resultEnvelope({
      effectiveProcessing: effFor(extra) }), { ...envCtx, kind: "result" }).valid,
      false, `eff ${JSON.stringify(extra)}`);
    assert.equal(verifyRunEnvelope(resultEnvelope({
      mappingResult: mappingFor(extra) }), { ...envCtx, kind: "result" }).valid,
      false, `mapping ${JSON.stringify(extra)}`);
    assert.equal(verifyRunEnvelope(resultEnvelope({
      extraction: extractionFor(extra) }), { ...envCtx, kind: "result" }).valid,
      false, `extraction ${JSON.stringify(extra)}`);
  }
  assert.equal(verifyRunEnvelope(resultEnvelope({ extraction: extractionFor({
    classification: { documentTypeId: "pan", documentTypeVersion: 1,
      runStatus: "failed" } }) }), { ...envCtx, kind: "result" }).valid, false);
  assert.equal(verifyRunEnvelope(resultEnvelope({ mappingResult: mappingFor({
    input: { extractionIds: ["ext-1"], runStatus: "failed" } }) }),
    { ...envCtx, kind: "result" }).valid, false);
  const packetCtx = { pinned: { ...PINNED }, documentId: "doc-1",
    expectedOrgId: ORG, externalRef: EXT_REF, runId: "run-1", ...BINDING_CTX };
  const packetFor = (extra = {}) => ({ taskId: "task-1", orgId: ORG,
    pipelineRunId: "run-1", stageId: "stage-1",
    stageType: "information-identification", contractVersion: "1",
    inputFingerprint: "fp-1", leaseExpiresAt: "2999-01-01T00:00:00.000Z",
    pinnedVersions: { documentType: { id: "pan", version: 1 } },
    document: { id: "doc-1", type: "pan" },
    input: { extractedText: "SYNTHETIC OCR",
      document: { documentId: "doc-1" } }, ...extra });
  assert.deepEqual(packetCarrierErrors(packetFor(), "packet", packetCtx), []);
  for (const extra of foreignTop) {
    assert.ok(packetCarrierErrors(packetFor(extra), "packet", packetCtx).length > 0,
      `packet ${JSON.stringify(extra)}`);
  }
  assert.ok(packetCarrierErrors(packetFor({ input: {
    extractedText: "SYNTHETIC OCR", document: { documentId: "doc-1" },
    mappingRunId: "maprun-OTHER" } }), "packet", packetCtx).length > 0);
  const docCtx = { expectedOrgId: ORG, pinned: { ...PINNED }, externalRef: EXT_REF,
    documentId: "doc-1", requireOrgId: true, requireExternalRef: true, ...BINDING_CTX };
  const goodDoc = () => ({ id: "doc-1", orgId: ORG, type: "pan",
    externalRef: { ...EXT_REF }, deletedAt: null });
  assert.deepEqual(documentCarrierErrors(goodDoc(), docCtx), []);
  for (const extra of foreignTop) {
    assert.ok(documentCarrierErrors({ ...goodDoc(), ...extra }, docCtx).length > 0,
      `document ${JSON.stringify(extra)}`);
  }
  const uploadCtx = { expectedOrgId: ORG, pinned: { ...PINNED },
    externalRef: EXT_REF, ...BINDING_CTX };
  const uploadFor = (extra = {}) => ({ document: goodDoc(),
    deduplicated: false, ...extra });
  assert.deepEqual(uploadReceiptErrors(uploadFor(), uploadCtx), []);
  for (const extra of foreignTop) {
    assert.ok(uploadReceiptErrors(uploadFor(extra), uploadCtx).length > 0,
      `upload ${JSON.stringify(extra)}`);
  }
  // Heartbeat claimId is identity, judged against the claim (P2-1);
  // a present claimId with no claim context is unjudgeable.
  const beatCtx = { taskId: "task-1", claimId: "claim-1", stageId: "stage-1",
    stageType: "information-identification", fencingToken: "fence-1",
    expectedOrgId: ORG, pinned: { ...PINNED }, documentId: "doc-1",
    runId: "run-1", externalRef: EXT_REF, ...BINDING_CTX };
  const beatFor = (extra = {}) => ({ taskId: "task-1", status: "running",
    leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(), ...extra });
  assert.deepEqual(heartbeatErrors(beatFor({ claimId: "claim-1" }), beatCtx), []);
  assert.ok(heartbeatErrors(beatFor({ claimId: "claim-OTHER" }), beatCtx).length > 0);
  const { claimId: _omit, ...beatCtxNoClaim } = beatCtx;
  assert.ok(heartbeatErrors(beatFor({ claimId: "claim-1" }),
    beatCtxNoClaim).length > 0);
  for (const extra of foreignTop) {
    assert.ok(heartbeatErrors(beatFor(extra), beatCtx).length > 0,
      `heartbeat ${JSON.stringify(extra)}`);
  }
});

test("R10 P2-1 extraction positive identity, input and provenance binding", () => {
  // Positive: org+document+status (id optional, round-8 shape) and
  // id bound to mapping input both pass.
  assert.equal(verifyRunEnvelope(resultEnvelope({ extraction: {
    orgId: ORG, documentId: "doc-1", status: "complete" } }),
    { ...envCtx, kind: "result" }).valid, true);
  assert.equal(verifyRunEnvelope(resultEnvelope({
    mappingResult: mappingFor({ input: { extractionIds: ["ext-1"] } }),
    extraction: extractionFor() }), { ...envCtx, kind: "result" }).valid, true);
  for (const extraction of [{}, { id: "ext-OTHER" }, { status: "complete" },
    { id: "ext-1", status: "complete" }, { orgId: ORG, status: "complete" },
    { orgId: ORG, documentId: "doc-1" },
    { orgId: ORG, documentId: "doc-1", resolutionStatus: "complete",
      status: "failed" }]) {
    assert.equal(verifyRunEnvelope(resultEnvelope({ extraction }),
      { ...envCtx, kind: "result" }).valid, false, JSON.stringify(extraction));
    assert.equal(verifyStartAcceptance({ ...goodAcceptance(), extraction },
      acceptCtx).valid, false, `acceptance ${JSON.stringify(extraction)}`);
  }
  // Mapping input singular extractionId must be compared: against the
  // plural list and against the extraction record; alone it is
  // unbound identity.
  for (const mappingResult of [
    mappingFor({ input: { extractionId: "ext-OTHER" } }),
    mappingFor({ input: { extractionIds: ["ext-1"], extractionId: "ext-OTHER" } }),
    mappingFor({ input: { extractionIds: ["ext-OTHER"] } }),
  ]) {
    assert.equal(verifyRunEnvelope(resultEnvelope({ mappingResult,
      extraction: extractionFor() }), { ...envCtx, kind: "result" }).valid, false,
      JSON.stringify(mappingResult.input));
  }
  // Provenance: field/targetPath/source bound to the target;
  // confidence-only is partial identity.
  assert.equal(verifyRunEnvelope(resultEnvelope({ mappingResult: mappingFor({
    provenance: { "partner.panNumber": { source: "panNumber",
      field: "panNumber", targetPath: "partner.panNumber", confidence: 0.99 } },
  }) }), { ...envCtx, kind: "result" }).valid, true);
  for (const entry of [{ confidence: 0.99 }, { source: "evil-source" },
    { field: "name" }, { targetPath: "partner.name" },
    { source: "name", field: "panNumber" }, { orgId: ORG },
    { source: "panNumber", runStatus: "failed" }]) {
    assert.equal(verifyRunEnvelope(resultEnvelope({ mappingResult: mappingFor({
      provenance: { "partner.panNumber": entry } }) }),
      { ...envCtx, kind: "result" }).valid, false, JSON.stringify(entry));
  }
  // Adoption: extraction {} / foreign ids / trio never adopt unique.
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
  for (const extra of [{ extraction: {} }, { extraction: { id: "ext-OTHER" } },
    { extraction: { status: "complete" } },
    { mappingRunId: "maprun-OTHER" }, { extractionId: "ext-OTHER" },
    { runStatus: "failed" }, { mappingStatus: "failed" },
    { effectiveProcessing: effFor({ mappingRunId: "maprun-OTHER" }) },
    { effectiveProcessing: effFor({ runStatus: "failed" }) },
  ]) assert.notEqual(select([runFor(extra)]).outcome, "unique",
    JSON.stringify(extra));
});

// ---------- P2-2 eff attempts / fallbackHistory / stage interiors ----------
test("R10 P2-2 eff stage/attempt interiors and fallbackHistory judged", () => {
  const effCtx = { ...envCtx, status: "awaiting-agent" };
  assert.deepEqual(effectiveProcessingErrors(
    effFor({ stages: stagesFor(), fallbackHistory: [] }), { ...PINNED }, effCtx), []);
  const attemptFor = (extra = {}) => ({ stage: "extraction", attempt: 1,
    attemptNumber: 1, slot: "informationIdentification", strategy: "ai",
    requestedStrategy: "ai", providerId: "external-ai-agent",
    provider: { adapter: "external-ai-agent", version: "1" },
    providerKind: "ai", executionStrategy: "worker-pull",
    workerPool: "document-intelligence", source: "org-type-route",
    maxAttempts: 2, fallback: [{ action: "manual-review", maxAttempts: 1 }],
    fallbackUsed: false, status: "succeeded", ...extra });
  assert.deepEqual(effectiveProcessingErrors(
    effFor({ stages: stagesFor(), attempts: [attemptFor()] }),
    { ...PINNED }, effCtx), []);
  const foreignAttempt = [
    { provider: { adapter: "evil-provider", version: "1" } },
    { provider: { id: "evil-provider" } },
    { fallback: [{ action: "retry-forever" }] },
    { fallback: [{ action: "manual-review", provider: "evil" }] },
    { requestedStrategy: "deterministic" },
    { status: "banana" }, { status: "cancelled" },
    { runStatus: "failed" }, { mappingStatus: "failed" },
    { mappingRunId: "maprun-OTHER" }, { extractionId: "ext-OTHER" },
    { workerPool: "evil-pool" }, { source: "evil-source" },
    { maxAttempts: 99 }, { attempt: 99 }, { attemptNumber: 2 },
    { providerVersion: 999 }, { fallbackUsed: "yes" },
  ];
  for (const extra of foreignAttempt) {
    assert.ok(effectiveProcessingErrors(effFor({ attempts: [attemptFor(extra)] }),
      { ...PINNED }, effCtx).length > 0, `attempt ${JSON.stringify(extra)}`);
  }
  // Stage interiors: status trio foreign, workerPool/source/provider/
  // fallback/requestedStrategy pinned per stage.
  for (const mutate of [
    (s) => { s[0].status = "failed"; },
    (s) => { s[0].runStatus = "failed"; },
    (s) => { s[1].mappingStatus = "failed"; },
    (s) => { s[2].mappingRunId = "maprun-OTHER"; },
    (s) => { s[0].workerPool = "evil-pool"; },
    (s) => { s[2].workerPool = "document-intelligence"; },
    (s) => { s[0].source = "org-type-route"; },
    (s) => { s[1].source = "evil-source"; },
    (s) => { s[0].provider = { adapter: "evil-provider" }; },
    (s) => { s[0].fallback = [{ action: "retry-forever" }]; },
    (s) => { s[0].requestedStrategy = "deterministic"; },
    (s) => { s[0].maxAttempts = 99; },
  ]) {
    const stages = stagesFor(); mutate(stages);
    assert.ok(effectiveProcessingErrors(effFor({ stages }),
      { ...PINNED }, effCtx).length > 0, JSON.stringify(stages[0]));
  }
  // fallbackHistory: non-empty history is unjudgeable routing identity
  // (no probed shape); BigInt anywhere judges invalid, never throws.
  for (const fallbackHistory of [[{ action: "manual-review" }],
    [{ orgId: "OTHER-ORG" }], [10n], "garbage", [null]]) {
    assert.ok(effectiveProcessingErrors(effFor({ fallbackHistory }),
      { ...PINNED }, effCtx).length > 0, String(fallbackHistory));
  }
  assert.equal(verifyStartAcceptance({ ...goodAcceptance(),
    effectiveProcessing: effFor({ fallbackHistory: [10n] }) },
    acceptCtx).valid, false);
  assert.ok(effectiveProcessingErrors(effFor({ counters: { aiCalls: 10n } }),
    { ...PINNED }, effCtx).length > 0);
  // Adoption: foreign attempt interiors block unique adoption.
  const writtenAt = new Date(Date.now() - 25 * 3600_000).toISOString();
  const runFor = (extra = {}) => ({ id: "run-1", documentId: "doc-1", orgId: ORG,
    status: "awaiting-agent", declaredDocumentTypeId: "pan",
    typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 1 },
    createdAt: new Date(Date.now() - 24 * 3600_000).toISOString(),
    effectiveProcessing: effFor(), ...extra });
  const select = (runs) => selectExpiredStartRun(runs, { pinned: { ...PINNED },
    documentId: "doc-1", expectedOrgId: ORG, intentWrittenAt: writtenAt,
    externalRef: EXT_REF, ...BINDING_CTX });
  for (const extra of foreignAttempt) {
    assert.notEqual(select([runFor({
      effectiveProcessing: effFor({ attempts: [attemptFor(extra)] }) })]).outcome,
      "unique", `adoption attempt ${JSON.stringify(extra)}`);
  }
  const stages = stagesFor(); stages[0].status = "failed";
  assert.notEqual(select([runFor({
    effectiveProcessing: effFor({ stages }) })]).outcome, "unique");
  assert.notEqual(select([runFor({
    effectiveProcessing: effFor({ fallbackHistory: [{ orgId: "OTHER" }] }) })]).outcome,
    "unique");
});

// ---------- P2-3 isNotFound whole-graph value judging ----------
test("R10 P2-3 isNotFound judges values/carriers whole-graph, no spelling list", () => {
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  assert.equal(isNotFound({ status: 404, code: "not_found",
    message: "document not found",
    headers: { "content-type": "application/json" },
    response: { status: 404, statusText: "Not Found",
      data: { title: "Not Found", detail: "document not found" } },
    meta: { requestId: "req-1" } }), true);
  const bad = [
    { status: 404, reason: "tenant_mismatch" },
    { status: 404, errorType: "tenant_mismatch" },
    { status: 404, error_type: "tenant_mismatch" },
    { status: 404, kind: "tenant_mismatch" },
    { status: 404, detail: "tenant_mismatch" },
    { status: 404, title: "tenant_mismatch" },
    { status: 404, message: "tenant_mismatch" },
    { status: 404, message: "document belongs to another tenant" },
    { status: 404, note: "tenant_mismatch" },
    { status: 404, note: "org_mismatch" },
    { status: 404, httpStatusCode: 403 },
    { status: 404, responseCode: 403 },
    { status: 404, response: { statusText: "Forbidden" } },
    { status: 404, statusText: "Forbidden" },
    { status: 404, meta: { reason: "forbidden" } },
    { status: 404, meta: new Map([["code", "tenant_mismatch"]]) },
    { status: 404, meta: new Map([["tenant_mismatch", true]]) },
    { status: 404, meta: new Set(["tenant_mismatch"]) },
    { status: 404, meta: true },
    { status: 404, context: true },
    { status: 404, errors: ["org_mismatch"] },
  ];
  for (const error of bad) assert.equal(isNotFound(error), false,
    JSON.stringify(error, (k, v) => (v instanceof Map || v instanceof Set
      ? String(v) : v)));
  const arrayExtra = { status: 404, errors: [] };
  arrayExtra.errors.code = "tenant_mismatch";
  assert.equal(isNotFound(arrayExtra), false);
  const arrayExtraStatus = { status: 404, meta: [] };
  arrayExtraStatus.meta.httpStatusCode = 403;
  assert.equal(isNotFound(arrayExtraStatus), false);
  const inheritedNonEnum = { status: 404 };
  Object.setPrototypeOf(inheritedNonEnum, Object.defineProperty({},
    "code", { value: "tenant_mismatch", enumerable: false }));
  assert.equal(isNotFound(inheritedNonEnum), false);
  const inheritedMeta = Object.assign(Object.create({ meta: true }),
    { status: 404 });
  assert.equal(isNotFound(inheritedMeta), false);
  const inheritedSymbol = { status: 404 };
  Object.setPrototypeOf(inheritedSymbol,
    { [Symbol("code")]: "tenant_mismatch" });
  assert.equal(isNotFound(inheritedSymbol), false);
});

// ---------- P2-4 legit breaks: validation id, cleanup deleted:true ----------
test("R10 P2-4 validation id judged; references kind/id bound", () => {
  const validationCtx = { validateKind: "mapping-profile",
    definitionId: "axemytax-phase0-pan-to-partner", configVersion: 1,
    expectedOrgId: ORG, pinned: { ...PINNED } };
  const validationFor = (extra = {}) => ({ kind: "mapping-profile",
    valid: true, errors: [], references: [], ...extra });
  assert.deepEqual(validationErrors(validationFor({
    id: "axemytax-phase0-pan-to-partner" }), validationCtx), []);
  assert.ok(validationErrors(validationFor({ id: "OTHER-CONFIG" }),
    validationCtx).length > 0);
  assert.deepEqual(validationErrors(validationFor({ references: [
    { id: "pan", kind: "document-type", version: 1, status: "published" },
    { id: "axemytax-phase0-pan-to-partner", kind: "mapping-profile",
      version: 1, status: "draft" }] }), validationCtx), []);
  for (const ref of [
    { id: "pan", kind: "mapping-profile", version: 1 },
    { id: "axemytax-phase0-pan-to-partner", kind: "document-type", version: 1 },
    { id: "axemytax-phase0-processing", kind: "mapping-profile", version: 1 },
    { id: "pan", kind: "processingPolicies", version: 1 },
  ]) assert.ok(validationErrors(validationFor({ references: [ref] }),
    validationCtx).length > 0, JSON.stringify(ref));
  for (const extra of [{ runStatus: "failed" }, { mappingRunId: "maprun-OTHER" },
    { extractionId: "ext-OTHER" }]) {
    assert.ok(validationErrors(validationFor(extra), validationCtx).length > 0,
      JSON.stringify(extra));
  }
});

test("R10 P2-4 cleanup deleted:true allowance threaded, never nested", () => {
  const docCtx = { expectedOrgId: ORG, pinned: { ...PINNED }, externalRef: EXT_REF,
    documentId: "doc-1", requireOrgId: true, requireExternalRef: true, ...BINDING_CTX };
  const deletedDoc = (extra = {}) => ({ id: "doc-1", orgId: ORG, type: "pan",
    externalRef: { ...EXT_REF }, status: "deleted", deleted: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    deletedAt: "2026-01-02T00:00:00.000Z", ...extra });
  const cleanupCtx = { ...docCtx, allowDeletedAt: true, deletedStatusOnly: true };
  assert.deepEqual(documentCarrierErrors(deletedDoc(), cleanupCtx), []);
  // The allowance is cleanup-only and top-level-only.
  assert.ok(documentCarrierErrors(deletedDoc(), docCtx).length > 0);
  assert.ok(documentCarrierErrors(deletedDoc({ status: "complete" }),
    cleanupCtx).length > 0);
  assert.ok(documentCarrierErrors(deletedDoc({
    document: { id: "doc-1", type: "pan", deleted: true } }),
    cleanupCtx).length > 0);
  assert.ok(documentCarrierErrors(deletedDoc({
    mappingResult: mappingFor({ deleted: true }) }), cleanupCtx).length > 0);
  assert.ok(documentCarrierErrors(deletedDoc({
    extraction: extractionFor({ deleted: true }) }), cleanupCtx).length > 0);
});

// ---------- Minor: marker precedence / workspace / pollution ----------
function quarantinedState({ reason, mutate }) {
  const state = appliedState();
  const partner = state.application.partners[0];
  partner.fields.panNumber = { value: null, source: "empty", revision: 0,
    provenance: null, tombstone: false };
  partner.slotState = {};
  state.application.conflicts = [{ runId: "run-1", field: "*",
    kind: "quarantined", reason,
    partnerId: state.intent.binding.partnerId, generation: 1,
    documentId: "doc-1", slot: "partner-pan", sequence: 1 }];
  state.appliedMarker = { ...state.appliedMarker, outcome: "quarantined" };
  mutate(state, partner);
  return state;
}

test("R10 minor marker quarantine reason follows reconcile precedence", () => {
  // partner-removed precedes post-submission in reconcile.
  assert.deepEqual(pocStateErrors(quarantinedState({
    reason: "partner-removed",
    mutate: (s, p) => { p.removed = true; s.application.status = "submitted"; },
  })), []);
  assert.ok(pocStateErrors(quarantinedState({
    reason: "post-submission",
    mutate: (s, p) => { p.removed = true; s.application.status = "submitted"; },
  })).length > 0);
  // stale-run-sequence is last: submitted+removed+legacy beside it is
  // incoherent; alone with the slot already at sequence it coheres.
  assert.deepEqual(pocStateErrors(quarantinedState({
    reason: "stale-run-sequence",
    mutate: (s, p) => { p.slotState = { "partner-pan":
      { generation: 1, lastAppliedSequence: 1 } }; },
  })), []);
  assert.ok(pocStateErrors(quarantinedState({
    reason: "stale-run-sequence",
    mutate: (s, p) => { p.removed = true; s.application.status = "submitted";
      p.lastAppliedSequence = 1;
      p.slotState = { "partner-pan": { generation: 1, lastAppliedSequence: 1 } }; },
  })).length > 0);
  assert.ok(pocStateErrors(quarantinedState({
    reason: "legacy-slot-state-unmigrated",
    mutate: (s, p) => { p.lastAppliedSequence = 1;
      s.application.status = "submitted"; },
  })).length > 0);
  assert.ok(pocStateErrors(quarantinedState({
    reason: "stale-run-sequence", mutate: () => {},
  })).length > 0);
});

test("R10 minor workspace summary/defaultPipeline/register judged, not denylisted", () => {
  assert.equal(typeof workspaceHashExcludingPhase0(workspaceFor()), "string");
  const withPipeline = workspaceFor();
  withPipeline.defaultPipeline = { createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z" };
  assert.equal(typeof workspaceHashExcludingPhase0(withPipeline), "string");
  for (const mutate of [
    (w) => { w.resources.documentTypes[0].summary = { note: "OTHER-ORG" }; },
    (w) => { w.resources.documentTypes[0].summary = { foreignOrg: "OTHER" }; },
    (w) => { w.defaultPipeline = { note: "OTHER-ORG" }; },
    (w) => { w.defaultPipeline = { id: "pipeline-OTHER" }; },
    (w) => { w.defaultPipeline = { createdAt: "2999-01-01T00:00:00.000Z" }; },
    (w) => { w.resources.documentTypes[0].versions[0].createdAt =
      "2999-01-01T00:00:00.000Z"; },
    (w) => { w.resources.documentTypes[0].versions[0].updatedAt =
      "2999-01-01T00:00:00.000Z"; },
    (w) => { w.resources.documentTypes[0].dependencies =
      [{ id: "other", kind: "banana" }]; },
  ]) {
    const workspace = workspaceFor(); mutate(workspace);
    assert.throws(() => workspaceHashExcludingPhase0(workspace), TypeError);
  }
});

test("R10 minor Object.prototype pollution carriers fail closed", () => {
  assert.equal(verifyStartAcceptance(goodAcceptance(), acceptCtx).valid, true);
  Object.prototype.phase0PollutedCarrier = "OTHER-ORG";
  try {
    assert.equal(verifyStartAcceptance(goodAcceptance(), acceptCtx).valid, false);
    assert.equal(isNotFound({ status: 404, code: "not_found" }), false);
    assert.throws(() => workspaceHashExcludingPhase0(workspaceFor()), TypeError);
  } finally {
    delete Object.prototype.phase0PollutedCarrier;
  }
  Object.defineProperty(Object.prototype, "phase0PollutedHidden",
    { value: "OTHER-ORG", enumerable: false, configurable: true });
  try {
    assert.equal(verifyStartAcceptance(goodAcceptance(), acceptCtx).valid, false);
    assert.equal(isNotFound({ status: 404, code: "not_found" }), false);
  } finally {
    delete Object.prototype.phase0PollutedHidden;
  }
  assert.equal(verifyStartAcceptance(goodAcceptance(), acceptCtx).valid, true);
});

// ---------- Script sequences ----------
const fakeSdk = path.join(pocDir, "test/fixtures/fake-sdk/index.js");
function scriptEnv(dir, extra = {}) {
  return { ...process.env,
    PHASE0_STATE_DIR: path.join(dir, ".local"), PHASE0_FIXTURE_SEED: "script-test",
    DOCUMENT_CORE_SDK_PATH: fakeSdk, DOCUMENT_CORE_BASE_URL: STAGING_BASE_URL,
    DOCUMENT_CORE_ORG_ADMIN_API_KEY: "fake-org-admin",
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

test("script R10 cleanup deleted:true succeeds, evidence redacts mapping output", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r10-cleanup-"));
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
  const cleaned = await runScript("cleanup.mjs", scriptEnv(dir, {
    FAKE_DC_EXTRA_DELETE: JSON.stringify({ deleted: true, status: "deleted",
      mappingResult: { id: "map-1", orgId: ORG, status: "complete",
        profileId: "axemytax-phase0-pan-to-partner", profileVersion: 1,
        output: { partner: { panNumber: "AAAPZ1234C" } } } }) }));
  assert.equal(cleaned.code, 0, cleaned.stdout + cleaned.stderr);
  const evidence = readFileSync(
    path.join(dir, ".local/cleanup-evidence.json"), "utf8");
  assert.ok(!evidence.includes("AAAPZ1234C"), evidence);
  assert.ok(!cleaned.stdout.includes("AAAPZ1234C"), cleaned.stdout);
  assert.match(evidence, /doc_fake_1/);
});

test("script R10 heartbeat foreign claimId refuses completion", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r10-heartbeat-"));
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
  for (const extra of [{ claimId: "claim-OTHER" },
    { mappingRunId: "maprun-OTHER" }, { runStatus: "failed" }]) {
    const completed = await runScript("complete-identification.mjs",
      scriptEnv(dir, { FAKE_DC_EXTRA_HEARTBEAT: JSON.stringify(extra) }));
    assert.notEqual(completed.code, 0,
      `${JSON.stringify(extra)}: ${completed.stdout}${completed.stderr}`);
    assert.equal(existsSync(path.join(dir, "poll.log")), false,
      JSON.stringify(extra));
  }
  // The same claim's own claimId on the heartbeat completes.
  const completed = await runScript("complete-identification.mjs",
    scriptEnv(dir, { FAKE_DC_EXTRA_HEARTBEAT:
      JSON.stringify({ claimId: "claim-1" }) }));
  assert.equal(completed.code, 0, completed.stdout + completed.stderr);
});

test("script R10 bootstrap validation id for the definition passes", async () => {
  // Fake validate returns no id; inject the mapping definition id and
  // confirm bootstrap judges it (policy validate then sees a foreign
  // id and must refuse — proving the judge is live, not dead).
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r10-validate-id-"));
  seedState(dir, null, emptyFake());
  const bootstrapped = await runScript("bootstrap-config.mjs", scriptEnv(dir, {
    FAKE_DC_EXTRA_VALIDATION: JSON.stringify(
      { id: "axemytax-phase0-pan-to-partner" }) }));
  assert.notEqual(bootstrapped.code, 0, bootstrapped.stdout + bootstrapped.stderr);
  assert.match(bootstrapped.stdout + bootstrapped.stderr, /validation\.id/);
  // The mapping validation (id = its definition) passed and created;
  // only the policy validation saw the foreign id.
  assert.ok(fakeState(dir).calls.some((c) =>
    c.method === "mappingProfiles.create"), JSON.stringify(fakeState(dir).calls));
});
