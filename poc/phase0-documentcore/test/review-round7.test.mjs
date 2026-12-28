// Regression tests for independent re-review round 7 of PR #7 (2026-12-28).
// Verdict on ddc2407: NOT READY (POC 140 / site 20 named pass). Residuals,
// each reproduced as a sequence before the fix (this file imports only
// exports that existed on ddc2407, so fail-before is per-sequence):
//  P1-1 baseRevisions known constant unjudged (tamper base 0->2 + recompute
//       keys; resume overwrote newer extracted rev2 -> stale rev3) and
//       field source/value/tombstone/provenance incoherence (extracted->
//       empty with value/rev2 overwrote); reconcile fence extracted-only.
//  P2-1 adoption merge present-null erasure (null fullProcessingRunId /
//       effectiveProcessing erased by envelope merge, then adopted).
//  P2-2 acceptance/envelope extra carriers (mappingResult/extraction in
//       acceptance, eff org/doc/run/type/externalRef/pinnedVersions,
//       typeResolution/pinned-kind extra org/type/status, envelope
//       tenant/app/slot, extraction failed beside complete, runStatus
//       banana, mapping input/provenance/output extra identity, eff
//       provider foreign).
//  P2-3 claim/result/packet carriers (result type/externalRef/status/
//       stage/pinnedVersions, packet input.document type/status/
//       deletedAt, input org/doc/externalRef, packet document deleted).
//  P2-4 externalRef recovery incoherent document adopted (status deleted,
//       declared aadhaar, version 9, tenant other, externalRef extra key);
//       upload/delete/heartbeat/bootstrap-validation extra carriers.
//  P2-5 isNotFound errorCode/type tenant_mismatch + httpStatus/response
//       status conflicts true; decide appliedMarker undefined;
//       decideStarter null foreign fresh; symbol keys ignored.
//  P2-6 fake validate negative limits/profile -3/fallback deleted, start
//       deleted/other-org/aadhaar v999, result complete for failed run,
//       publish resurrects archived, delete restamps; docs claim resume
//       replays the upload key (it externalRef-lookups, exit 5).
//  P2-7 workspace pan versions only v2 archived / latest 999 / duplicates
//       pass; sameConfigContent garbage timestamps stripped.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  configDefinitions, decideResume, decideStarter, idempotencyKey, PINNED,
  pinnedFor, pocStateErrors, reconcile, sameConfigContent,
  selectExpiredStartRun, selectExternalRefMatch, STAGING_BASE_URL,
  verifyClaimBinding, verifyCompletionFencing, verifyRunEnvelope,
  verifyServerPacketBinding, verifyStartAcceptance,
  workspaceHashExcludingPhase0,
} from "../lib/core.mjs";
import { isNotFound } from "../lib/env.mjs";
import { sampleApplication } from "../lib/fixture.mjs";
import {
  BASE_REVISIONS, effFor, FIXTURE_HASH, goodState, ORG, registerEntry,
  runReceipts, starterRequest, workspaceFor,
} from "./fixtures/valid-state.mjs";

const pocDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EXT_REF = { type: "axemytax-phase0-application",
  id: "axemytax-phase0-app-script-test:axemytax-phase0-partner-script-test:partner-pan:g1:s1" };
const recomputeKeys = (state) => {
  for (const operation of ["upload", "start"]) {
    state.intent.keys[operation] = idempotencyKey({ operation, seed: state.intent.seed,
      ...state.intent.binding, contentSha256: FIXTURE_HASH, pinned: state.intent.pinned });
  }
};
const extractedPan = (extra = {}) => ({ value: "AAAPZ9999C", source: "extracted",
  revision: 2, tombstone: false,
  provenance: { documentId: "doc-1", runId: "run-1", slot: "partner-pan",
    mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1 },
  ...extra });

// ---------- P1-1 baseRevisions constant + field coherence ----------
test("R7 P1-1 baseRevisions fixture constant judged even with recomputed keys", () => {
  assert.deepEqual(pocStateErrors(goodState()), []);
  for (const [field, value] of [["panNumber", 2], ["panNumber", 1],
      ["name", 2], ["name", 4], ["fatherName", 0], ["dateOfBirth", 3]]) {
    const tampered = goodState();
    tampered.application.partners[0].fields.panNumber = extractedPan();
    tampered.intent.binding.baseRevisions[field] = value;
    recomputeKeys(tampered);
    tampered.receipts = runReceipts();
    assert.ok(pocStateErrors(tampered).length > 0, `${field} base ${value}`);
    assert.equal(decideResume(tampered, "complete").action, "corrupt-state");
  }
  // The exact reviewer sequence at the decision layer: base 0->2 = current
  // extracted revision, keys recomputed, must never reach reconcile.
  const reviewer = goodState();
  reviewer.application.partners[0].fields.panNumber = extractedPan();
  reviewer.intent.binding.baseRevisions.panNumber = 2;
  recomputeKeys(reviewer);
  reviewer.receipts = runReceipts();
  assert.equal(decideStarter(reviewer, starterRequest()).action, "existing-intent-unresolved");
});

test("R7 P1-1 field source/value/tombstone/provenance coherence judged", () => {
  const mutations = [
    (s) => { s.application.partners[0].fields.panNumber =
      { value: "AAAPZ9999C", source: "empty", revision: 2, provenance: null, tombstone: false }; },
    (s) => { s.application.partners[0].fields.panNumber =
      { value: null, source: "empty", revision: 2, provenance: null, tombstone: false }; },
    (s) => { s.application.partners[0].fields.name =
      { value: null, source: "empty", revision: 3, provenance: null, tombstone: false }; },
    (s) => { s.application.partners[0].fields.dateOfBirth =
      { value: "1990-01-01", source: "cleared", revision: 2, provenance: null, tombstone: true }; },
    (s) => { s.application.partners[0].fields.dateOfBirth.tombstone = false; },
    (s) => { s.application.partners[0].fields.name.tombstone = true; },
    (s) => { s.application.partners[0].fields.panNumber = extractedPan({ value: null }); },
    (s) => { s.application.partners[0].fields.panNumber = extractedPan({ value: "not-a-pan" }); },
    (s) => { s.application.partners[0].fields.panNumber = extractedPan({ tombstone: true }); },
    (s) => { s.application.partners[0].fields.panNumber = extractedPan({ provenance: null }); },
    (s) => { s.application.partners[0].fields.panNumber = extractedPan({
      provenance: { documentId: "doc-1", runId: "run-1", slot: "partner-aadhaar",
        mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1 } }); },
    (s) => { s.application.partners[0].fields.panNumber = extractedPan({
      provenance: { documentId: "doc-1", runId: "run-1", slot: "partner-pan",
        mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 999 } }); },
    (s) => { s.application.partners[0].fields.panNumber = extractedPan({
      provenance: { documentId: "doc-OTHER", runId: "run-OTHER", slot: "partner-pan",
        mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1 } }); },
    (s) => { s.application.partners[0].fields.name.provenance =
      { documentId: "doc-1", runId: "run-1", slot: "partner-pan",
        mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1 }; },
  ];
  for (const mutate of mutations) {
    const state = goodState(); state.receipts = runReceipts(); mutate(state);
    assert.ok(pocStateErrors(state).length > 0, JSON.stringify(state.application.partners[0].fields));
  }
  // Reconcile itself (generic model) rejects incoherent records and its
  // freshness fence is not extracted-only: an empty field that moved
  // since the snapshot never populates over the move.
  const app = sampleApplication("script-test", 1);
  app.partners[0].fields.panNumber =
    { value: "AAAPZ9999C", source: "empty", revision: 2, provenance: null, tombstone: false };
  const binding = { applicationId: app.applicationId, partnerId: app.partners[0].partnerId,
    slot: "partner-pan", generation: 1, sequence: 1, documentId: "doc-1", runId: "run-1",
    mappingProfileVersion: 1, baseRevisions: { ...BASE_REVISIONS } };
  assert.throws(() => reconcile(app, binding,
    { partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER" } }), TypeError);
});

// ---------- P2-2 acceptance/envelope extra carriers ----------
const acceptCtx = { documentId: "doc-1", pinned: { ...PINNED }, expectedOrgId: ORG, externalRef: EXT_REF };
const goodAcceptance = () => ({ fullProcessingRunId: "run-1", pipelineRunId: "run-1",
  documentId: "doc-1", status: "awaiting-agent", effectiveProcessing: effFor() });
const mappingFor = (extra = {}) => ({ id: "map-1", orgId: ORG,
  profileId: "axemytax-phase0-pan-to-partner", profileVersion: 1, status: "complete",
  output: { partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER" } }, ...extra });
const envCtx = { runId: "run-1", documentId: "doc-1", pinned: { ...PINNED },
  expectedOrgId: ORG, externalRef: EXT_REF };
const resultEnvelope = (extra = {}) => ({ status: "complete", fullProcessingRunId: "run-1",
  pipelineRunId: "run-1", documentId: "doc-1", effectiveProcessing: effFor(),
  mappingResult: mappingFor(), ...extra });

test("R7 P2-2 acceptance judges mappingResult/extraction and eff extra carriers", () => {
  assert.equal(verifyStartAcceptance(goodAcceptance(), acceptCtx).valid, true);
  for (const bad of [
    { ...goodAcceptance(), mappingResult: mappingFor({ orgId: "OTHER-ORG" }) },
    { ...goodAcceptance(), mappingResult: mappingFor() }, // complete mapping beside awaiting-agent
    { ...goodAcceptance(), extraction: { orgId: "OTHER-ORG", documentId: "doc-1", status: "failed" } },
    { ...goodAcceptance(), extraction: { orgId: ORG, documentId: "doc-1", status: "failed" } },
    { ...goodAcceptance(), tenantId: "OTHER-ORG" },
    { ...goodAcceptance(), organizationId: "OTHER-ORG" },
    { ...goodAcceptance(), applicationId: "app-OTHER" },
    { ...goodAcceptance(), slot: "partner-aadhaar" },
    { ...goodAcceptance(), effectiveProcessing: effFor({ orgId: "OTHER-ORG" }) },
    { ...goodAcceptance(), effectiveProcessing: effFor({ tenantId: "OTHER-ORG" }) },
    { ...goodAcceptance(), effectiveProcessing: effFor({ documentId: "doc-OTHER" }) },
    { ...goodAcceptance(), effectiveProcessing: effFor({ runId: "run-OTHER" }) },
    { ...goodAcceptance(), effectiveProcessing: effFor({ fullProcessingRunId: "run-OTHER" }) },
    { ...goodAcceptance(), effectiveProcessing: effFor({ type: "aadhaar" }) },
    { ...goodAcceptance(), effectiveProcessing: effFor({ externalRef: { type: EXT_REF.type, id: "other" } }) },
    { ...goodAcceptance(), effectiveProcessing: effFor({
        pinnedVersions: { documentType: { id: "aadhaar", version: 9 } } }) },
    { ...goodAcceptance(), effectiveProcessing: effFor({ provider: { adapter: "evil" } }) },
    { ...goodAcceptance(), effectiveProcessing: effFor({ providerId: "evil" }) },
    { ...goodAcceptance(), effectiveProcessing: effFor({ stages: [
      { stage: "classification", strategy: "ai", providerId: "evil-provider",
        provider: { adapter: "evil-provider", version: "1" } },
      { stage: "extraction", strategy: "ai", providerId: "external-ai-agent" },
      { stage: "mapping", strategy: "deterministic", providerId: "deterministic" }] }) },
    { ...goodAcceptance(), typeResolution: { status: "declared", documentTypeId: "pan",
        documentTypeVersion: 1, orgId: "OTHER-ORG" } },
    { ...goodAcceptance(), typeResolution: { status: "declared", documentTypeId: "pan",
        documentTypeVersion: 1, type: "aadhaar" } },
    { ...goodAcceptance(), typeResolution: { status: "declared", documentTypeId: "pan",
        documentTypeVersion: 1, tenantId: "OTHER-ORG" } },
    { ...goodAcceptance(), pinnedVersions: { documentType:
        { id: "pan", version: 1, orgId: "OTHER-ORG" } } },
    { ...goodAcceptance(), pinnedVersions: { documentType:
        { id: "pan", version: 1, type: "aadhaar" } } },
    { ...goodAcceptance(), pinnedVersions: { documentType:
        { id: "pan", version: 1, status: "archived" } } },
    { ...goodAcceptance(), runStatus: "banana" },
  ]) assert.equal(verifyStartAcceptance(bad, acceptCtx).valid, false, JSON.stringify(bad));
});

test("R7 P2-2 envelope judges tenant/app/slot, extraction status, mapping extras", () => {
  assert.equal(verifyRunEnvelope(resultEnvelope(), { ...envCtx, kind: "result" }).valid, true);
  for (const [env, kind] of [
    [resultEnvelope({ tenantId: "OTHER-ORG" }), "result"],
    [resultEnvelope({ organizationId: "OTHER-ORG" }), "result"],
    [resultEnvelope({ applicationId: "app-OTHER" }), "result"],
    [resultEnvelope({ partnerId: "partner-OTHER" }), "result"],
    [resultEnvelope({ slot: "partner-aadhaar" }), "result"],
    [resultEnvelope({ runStatus: "banana" }), "result"],
    [resultEnvelope({ mappingStatus: "partial" }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "failed" } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", status: "cancelled" } }), "result"],
    [resultEnvelope({ extraction: { orgId: ORG, documentId: "doc-1", tenantId: "OTHER-ORG" } }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({ tenantId: "OTHER-ORG" }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({ applicationId: "app-OTHER" }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({
        input: { orgId: "OTHER-ORG", extractionIds: ["ext-1"] } }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({
        input: { documentId: "doc-OTHER", extractionIds: ["ext-1"] } }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({
        input: { runId: "run-OTHER", extractionIds: ["ext-1"] } }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({
        provenance: { "partner.panNumber": { orgId: "OTHER-ORG", documentId: "doc-OTHER" } } }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({
        provenance: { "partner.panNumber": "garbage" } }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({ output: {
        partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER" },
        orgId: "OTHER-ORG" } }) }), "result"],
    [resultEnvelope({ mappingResult: mappingFor({ output: {
        partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER",
                   applicationId: "app-OTHER" } } }) }), "result"],
    [resultEnvelope({ effectiveProcessing: effFor({ orgId: "OTHER-ORG" }) }), "result"],
    [resultEnvelope({ effectiveProcessing: effFor({ documentId: "doc-OTHER" }) }), "result"],
  ]) assert.equal(verifyRunEnvelope(env, { ...envCtx, kind }).valid, false, JSON.stringify(env));
});

// ---------- P2-3 claim/result/packet carriers ----------
const lease = new Date(Date.now() + 300_000).toISOString();
const OCR = "Name\nSYNTHETIC TEST PARTNER\nPermanent Account Number\nAAAPZ1234C";
const packetFor = (extra = {}) => ({
  taskId: "task-1", orgId: ORG, pipelineRunId: "run-1", stageId: "stage-1",
  stageType: "information-identification", contractVersion: "1",
  inputFingerprint: "fp-1", leaseExpiresAt: lease,
  pinnedVersions: { contractVersion: "1", outputSchemaVersion: "1",
                    documentType: { id: "pan", version: 1 } },
  document: { id: "doc-1", type: "pan" },
  input: { extractedText: OCR, document: { documentId: "doc-1" } }, ...extra,
});
const claimFor = (packet, extra = {}) => ({
  taskId: "task-1", orgId: ORG, pipelineRunId: "run-1", stageId: "stage-1",
  stageType: "information-identification", contractVersion: "1",
  claimId: "claim-1", leaseExpiresAt: lease, fencingToken: "fence-1",
  inputFingerprint: "fp-1", packet, ...extra,
});
const claimState = () => { const s = goodState(); s.receipts = runReceipts(); return s; };

test("R7 P2-3 packet input.document/input/document deleted carriers judged", () => {
  const state = claimState();
  const result = { fencingToken: "fence-1", inputFingerprint: "fp-1", contractVersion: "1" };
  assert.equal(verifyClaimBinding(state, claimFor(packetFor()), { authenticatedOrgId: ORG }).valid, true);
  for (const packet of [
    packetFor({ input: { extractedText: OCR, document: { documentId: "doc-1", type: "aadhaar" } } }),
    packetFor({ input: { extractedText: OCR, document: { documentId: "doc-1", status: "deleted" } } }),
    packetFor({ input: { extractedText: OCR, document:
      { documentId: "doc-1", deletedAt: "2026-01-01T00:00:00.000Z" } } }),
    packetFor({ input: { extractedText: OCR, orgId: "OTHER-ORG", document: { documentId: "doc-1" } } }),
    packetFor({ input: { extractedText: OCR, tenantId: "OTHER-ORG", document: { documentId: "doc-1" } } }),
    packetFor({ input: { extractedText: OCR, documentId: "doc-OTHER", document: { documentId: "doc-1" } } }),
    packetFor({ input: { extractedText: OCR, externalRef: { type: EXT_REF.type, id: "other" },
      document: { documentId: "doc-1" } } }),
    packetFor({ document: { id: "doc-1", type: "pan", deletedAt: "2026-01-01T00:00:00.000Z" } }),
    packetFor({ document: { id: "doc-1", type: "pan", status: "deleted" } }),
    packetFor({ tenantId: "OTHER-ORG" }),
    packetFor({ applicationId: "app-OTHER" }),
    packetFor({ slot: "partner-aadhaar" }),
  ]) {
    assert.equal(verifyClaimBinding(state, claimFor(packet), { authenticatedOrgId: ORG }).valid, false,
      JSON.stringify(packet.input ?? packet.document));
    assert.equal(verifyServerPacketBinding(state, claimFor(packetFor()), result,
      packet, { authenticatedOrgId: ORG }).valid, false, JSON.stringify(packet.document));
  }
  for (const claim of [
    claimFor(packetFor(), { type: "aadhaar" }),
    claimFor(packetFor(), { tenantId: "OTHER-ORG" }),
    claimFor(packetFor(), { status: "failed" }),
    claimFor(packetFor(), { externalRef: { type: EXT_REF.type, id: "other" } }),
    claimFor(packetFor(), { pinnedVersions: { documentType: { id: "aadhaar", version: 9 } } }),
  ]) assert.equal(verifyClaimBinding(state, claim, { authenticatedOrgId: ORG }).valid, false,
    JSON.stringify(claim.type ?? claim.tenantId ?? claim.status ?? claim.externalRef));
});

test("R7 P2-3 result type/externalRef/status/stage/pinnedVersions judged", () => {
  const state = claimState();
  const claim = claimFor(packetFor());
  const result = { fencingToken: "fence-1", inputFingerprint: "fp-1", contractVersion: "1" };
  assert.equal(verifyCompletionFencing(claim, result).valid, true);
  for (const bad of [
    { ...result, type: "aadhaar" },
    { ...result, documentTypeId: "aadhaar" },
    { ...result, externalRef: { type: EXT_REF.type, id: "other" } },
    { ...result, status: "failed" },
    { ...result, status: "banana" },
    { ...result, stage: "mapping" },
    { ...result, stage: { id: "stage-OTHER", type: "mapping" } },
    { ...result, tenantId: "OTHER-ORG" },
    { ...result, applicationId: "app-OTHER" },
    { ...result, slot: "partner-aadhaar" },
    { ...result, pinnedVersions: { documentType: { id: "aadhaar", version: 9 } } },
    { ...result, pinnedVersions: { mysteryKind: { id: "x", version: 1 } } },
  ]) {
    assert.equal(verifyCompletionFencing(claim, bad).valid, false, JSON.stringify(bad));
    assert.equal(verifyServerPacketBinding(state, claim, bad, packetFor(),
      { authenticatedOrgId: ORG }).valid, false, JSON.stringify(bad));
  }
});

// ---------- P2-4 externalRef selection coherence ----------
test("R7 P2-4 selectExternalRefMatch incoherent document never unique", () => {
  const doc = (extra = {}) => ({ id: "doc-1", orgId: ORG, type: "pan",
    externalRef: { ...EXT_REF }, deletedAt: null, ...extra });
  assert.equal(selectExternalRefMatch([doc()], EXT_REF).outcome, "unique");
  for (const bad of [
    doc({ status: "deleted" }),
    doc({ declaredDocumentTypeId: "aadhaar" }),
    doc({ documentTypeId: "aadhaar" }),
    doc({ documentTypeVersion: 9 }),
    doc({ declaredDocumentTypeVersion: 9 }),
    doc({ tenantId: "OTHER-ORG" }),
    doc({ organizationId: "OTHER-ORG" }),
    doc({ orgId: "OTHER-ORG" }),
    doc({ externalRef: { ...EXT_REF, extraKey: "x" } }),
    doc({ applicationId: "app-OTHER" }),
    doc({ slot: "partner-aadhaar" }),
  ]) assert.notEqual(selectExternalRefMatch([bad], EXT_REF).outcome, "unique", JSON.stringify(bad));
});

// ---------- P2-5 isNotFound / decide / symbol keys ----------
test("R7 P2-5 isNotFound every present carrier must agree on absence", () => {
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  assert.equal(isNotFound({ status: 404 }), true);
  for (const bad of [
    { status: 404, errorCode: "tenant_mismatch" },
    { status: 404, type: "tenant_mismatch" },
    { status: 404, code: "not_found", httpStatus: 500 },
    { status: 404, code: "not_found", response: { status: 500 } },
    { status: 404, code: "not_found", response: { statusCode: 403 } },
    { httpStatus: 500, code: "not_found" },
    { status: 404, errorCode: null },
    { status: 404, type: null },
    { status: 404, httpStatus: null },
    { status: 404, response: null },
  ]) assert.equal(isNotFound(bad), false, JSON.stringify(bad));
});

test("R7 P2-5 decide appliedMarker undefined, foreign starter, symbol keys", () => {
  const state = goodState(); state.receipts = runReceipts();
  const undefMarker = { ...state, appliedMarker: undefined };
  assert.ok(pocStateErrors(undefMarker).length > 0);
  assert.equal(decideResume(undefMarker, "awaiting-agent").action, "corrupt-state");
  assert.equal(decideStarter(undefMarker, starterRequest()).action, "existing-intent-unresolved");
  // Null existing + foreign request is never "fresh".
  for (const req of [
    starterRequest({ orgId: "OTHER-ORG" }),
    starterRequest({ baseUrl: "https://foreign.example" }),
    starterRequest({ slot: "partner-aadhaar" }),
    starterRequest({ pinned: { documentTypeId: "aadhaar", documentTypeVersion: 9,
      mappingProfileVersion: 1, processingPolicyVersion: 1 } }),
    starterRequest({ contentSha256: "b".repeat(64) }),
    starterRequest({ applicationId: "app-OTHER" }),
    starterRequest({ partnerId: "partner-OTHER" }),
  ]) assert.notEqual(decideStarter(null, req).action, "fresh", JSON.stringify(req));
  assert.equal(decideStarter(null, starterRequest()).action, "fresh");
  // Symbol keys are identity carriers too, never invisible agreement.
  const symState = goodState(); symState[Symbol("orgId")] = "OTHER-ORG";
  assert.ok(pocStateErrors(symState).length > 0);
  const symIntent = goodState(); symIntent.intent[Symbol("x")] = 1;
  assert.ok(pocStateErrors(symIntent).length > 0);
  const symAcceptance = goodAcceptance(); symAcceptance[Symbol("orgId")] = "OTHER-ORG";
  assert.equal(verifyStartAcceptance(symAcceptance, acceptCtx).valid, false);
  const symEnvelope = resultEnvelope(); symEnvelope[Symbol("orgId")] = "OTHER-ORG";
  assert.equal(verifyRunEnvelope(symEnvelope, { ...envCtx, kind: "result" }).valid, false);
  const symEff = goodAcceptance(); symEff.effectiveProcessing[Symbol("orgId")] = "OTHER-ORG";
  assert.equal(verifyStartAcceptance(symEff, acceptCtx).valid, false);
});

// ---------- P2-7 workspace + sameConfigContent timestamps ----------
test("R7 P2-7 workspace pan version coherence and duplicates judged", () => {
  assert.equal(typeof workspaceHashExcludingPhase0(
    workspaceFor({ documentTypes: [registerEntry("pan")] })), "string");
  const version = (v, status) => ({ version: v, status,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
  for (const bad of [
    workspaceFor({ documentTypes: [registerEntry("pan", {
      versions: [version(2, "archived")] })] }),
    workspaceFor({ documentTypes: [registerEntry("pan", { latestPublishedVersion: 999 })] }),
    workspaceFor({ documentTypes: [registerEntry("pan"), registerEntry("pan")] }),
    workspaceFor({ documentTypes: [registerEntry("pan", {
      versions: [version(1, "published"), version(1, "published")] })] }),
    workspaceFor({ documentTypes: [registerEntry("pan", {
      versions: [version(1, "archived")] })] }),
    workspaceFor({ documentTypes: [registerEntry("pan", { latestPublishedVersion: null })] }),
  ]) assert.throws(() => workspaceHashExcludingPhase0(bad), TypeError, JSON.stringify(bad.resources));
});

test("R7 P2-7 sameConfigContent garbage server timestamps/status/version judged", () => {
  const defs = configDefinitions(1);
  const stored = (extra = {}) => ({ ...structuredClone(defs.mappingProfile),
    orgId: ORG, version: 1, status: "published",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...extra });
  assert.equal(sameConfigContent("mappingProfiles", defs.mappingProfile, stored(),
    { expectedOrgId: ORG }), true);
  for (const bad of [
    stored({ createdAt: "garbage" }),
    stored({ updatedAt: "garbage" }),
    stored({ createdAt: null }),
    stored({ updatedAt: "2025-01-01T00:00:00.000Z" }), // updated before created
    stored({ status: "banana" }),
    stored({ version: "1" }),
    stored({ version: -3 }),
  ]) assert.equal(sameConfigContent("mappingProfiles", defs.mappingProfile, bad,
    { expectedOrgId: ORG }), false, JSON.stringify(bad.createdAt ?? bad.status ?? bad.version));
});

// ---------- P2-6 fake SDK tightening + docs wording ----------
test("R7 P2-6 fake validate/start/result/publish/delete fail closed", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r7-fake-"));
  process.env.FAKE_DC_STATE = path.join(dir, "fake-dc.json");
  const writeFake = (s) => writeFileSync(process.env.FAKE_DC_STATE, JSON.stringify(s));
  writeFake({ calls: [], documents: [], runs: [], config: {} });
  const fake = await import("./fixtures/fake-sdk/index.js");
  const consumer = new fake.ConsumerClient();
  const config = new fake.ConfigurationClient();
  const defs = configDefinitions(1);
  const policy = (mutate) => { const p = structuredClone(defs.processingPolicy); mutate(p); return p; };
  for (const bad of [
    policy((p) => { p.limits = { maxAttemptsPerStage: -1, maxAiCalls: 6 }; }),
    policy((p) => { p.limits = { maxAttemptsPerStage: 3, maxAiCalls: 0 }; }),
    policy((p) => { p.routes[0].mappingProfileVersion = -3; }),
    policy((p) => { delete p.fallbackPolicy; }),
    policy((p) => { delete p.classification.fallback; }),
    policy((p) => { p.routes[0].extraction.fallback = { action: "reject" }; }),
  ]) assert.equal((await config.validate({ kind: "processing-policy", record: bad })).valid, false);
  assert.equal((await config.validate({ kind: "processing-policy", record: defs.processingPolicy })).valid, true);
  // Start: deleted / other-org document, aadhaar, config v999 all reject.
  writeFake({ calls: [], runs: [], config: {}, documents: [
    { id: "doc-deleted", orgId: ORG, type: "pan", deletedAt: "2026-01-01T00:00:00.000Z" },
    { id: "doc-other-org", orgId: "OTHER-ORG", type: "pan", deletedAt: null },
    { id: "doc-1", orgId: ORG, type: "pan", deletedAt: null }] });
  const startInput = { declaredDocumentTypeId: "pan",
    mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1,
    processingPolicyId: "axemytax-phase0-processing", processingPolicyVersion: 1 };
  await assert.rejects(() => consumer.fullProcessing.start("doc-deleted", startInput, { idempotencyKey: "k1" }));
  await assert.rejects(() => consumer.fullProcessing.start("doc-other-org", startInput, { idempotencyKey: "k2" }));
  await assert.rejects(() => consumer.fullProcessing.start("doc-1",
    { ...startInput, mappingProfileVersion: 999 }, { idempotencyKey: "k3" }));
  await assert.rejects(() => consumer.fullProcessing.start("doc-1",
    { ...startInput, processingPolicyVersion: 999 }, { idempotencyKey: "k4" }));
  // Result for a failed run is never a complete envelope.
  writeFake({ calls: [], documents: [], config: {}, runs: [
    { id: "run-failed", documentId: "doc-1", orgId: ORG, status: "failed",
      effectiveProcessing: effFor() }] });
  const failedResult = await consumer.fullProcessing.result("run-failed").catch((e) => e);
  assert.ok(failedResult instanceof Error || failedResult.status !== "complete",
    JSON.stringify(failedResult));
  // Publish never resurrects archived; delete never restamps.
  writeFake({ calls: [], documents: [{ id: "doc-1", orgId: ORG, type: "pan",
      deletedAt: "2026-01-01T00:00:00.000Z" }], runs: [],
    config: { "mappingProfiles:axemytax-phase0-pan-to-partner@1":
      { ...structuredClone(defs.mappingProfile), version: 1, status: "archived", orgId: ORG } } });
  await assert.rejects(() => config.mappingProfiles.publish("axemytax-phase0-pan-to-partner", 1));
  const deleted = await consumer.documents.delete("doc-1");
  assert.equal(deleted.deletedAt, "2026-01-01T00:00:00.000Z");
});

test("R7 P2-6 docs: resume externalRef-lookups the upload, never replays its key", () => {
  const repo = path.dirname(path.dirname(pocDir));
  for (const file of ["poc/phase0-documentcore/README.md",
      "docs/intelligent-application-engine/phase-0-architecture.md",
      "docs/ENGINEERING_INVARIANTS.md", "docs/REVIEW_LEARNINGS.md"]) {
    const text = readFileSync(path.join(repo, file), "utf8");
    assert.ok(!/resume replays/i.test(text), `${file} still claims resume replays`);
    assert.ok(!/replays the same upload key/i.test(text), file);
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
    const child = spawn(process.execPath, [path.join(pocDir, script), ...args], { env, cwd: pocDir });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
const fakeState = (dir) => { try { return JSON.parse(readFileSync(path.join(dir, "fake-dc.json"), "utf8")); }
  catch { return { calls: [], documents: [], runs: [], config: {} }; } };
const pocState = (dir) => JSON.parse(readFileSync(path.join(dir, ".local/state.json"), "utf8"));
function seedState(dir, state, fake) {
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  if (state) writeFileSync(path.join(dir, ".local/state.json"), JSON.stringify(state));
  if (fake) writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify(fake));
}
const completeFake = (state) => ({ calls: [], config: {},
  documents: [{ id: "doc_fake_1", orgId: ORG, type: "pan", externalRef: state.intent.externalRef }],
  runs: [{ id: "run_fake_1", documentId: "doc_fake_1", orgId: ORG, status: "complete",
           effectiveProcessing: effFor() }] });

test("script R7 P1-1 tampered base + recomputed keys resume never overwrites", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r7-tamper-base-"));
  const state = goodState();
  state.application.partners[0].fields.panNumber = extractedPan({
    provenance: { documentId: "doc_fake_1", runId: "run_fake_1", slot: "partner-pan",
      mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1 } });
  state.intent.binding.baseRevisions.panNumber = 2;
  recomputeKeys(state);
  state.receipts = { documentId: "doc_fake_1", runId: "run_fake_1",
    startStatus: "awaiting-agent", effectiveProcessing: effFor() };
  seedState(dir, state, completeFake(state));
  const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
  assert.equal(resumed.code, 11, resumed.stdout + resumed.stderr);
  assert.equal(pocState(dir).application.partners[0].fields.panNumber.value, "AAAPZ9999C");
  assert.equal(pocState(dir).application.partners[0].fields.panNumber.revision, 2);
  assert.equal(pocState(dir).appliedMarker, null);
});

test("script R7 P1-1 source extracted->empty value/rev2 resume never overwrites", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r7-empty-source-"));
  const state = goodState();
  state.application.partners[0].fields.panNumber =
    { value: "AAAPZ9999C", source: "empty", revision: 2, provenance: null, tombstone: false };
  state.receipts = { documentId: "doc_fake_1", runId: "run_fake_1",
    startStatus: "awaiting-agent", effectiveProcessing: effFor() };
  seedState(dir, state, completeFake(state));
  const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
  assert.equal(resumed.code, 11, resumed.stdout + resumed.stderr);
  assert.equal(pocState(dir).application.partners[0].fields.panNumber.value, "AAAPZ9999C");
  assert.equal(pocState(dir).appliedMarker, null);
});

test("script R7 P2-1 adoption present-null carriers poison, never merge-erased", async () => {
  for (const nullCarrier of ["fullProcessingRunId", "effectiveProcessing", "status", "documentId"]) {
    const dir = mkdtempSync(path.join(tmpdir(), `phase0-r7-adopt-null-${nullCarrier}-`));
    const state = goodState();
    state.intent.writtenAt = new Date(Date.now() - 25 * 3600_000).toISOString();
    state.receipts = { documentId: "doc_fake_1" };
    const run = { id: "run_fake_1", documentId: "doc_fake_1", orgId: ORG,
      status: "awaiting-agent", declaredDocumentTypeId: "pan",
      typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 1 },
      createdAt: new Date(Date.now() - 24 * 3600_000).toISOString(),
      effectiveProcessing: effFor() };
    run[nullCarrier] = null;
    seedState(dir, state, { calls: [], config: {},
      documents: [{ id: "doc_fake_1", orgId: ORG, type: "pan" }], runs: [run] });
    const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
    assert.equal(resumed.code, 5, `${nullCarrier}: ${resumed.stdout}${resumed.stderr}`);
    assert.equal(pocState(dir).receipts.runId, undefined, nullCarrier);
  }
});

test("script R7 P2-4 externalRef incoherent document never adopted", async () => {
  for (const extra of [
    { status: "deleted" }, { declaredDocumentTypeId: "aadhaar" },
    { documentTypeVersion: 9 }, { tenantId: "OTHER-ORG" },
    { externalRef: { ...EXT_REF, extraKey: "x" } },
  ]) {
    const dir = mkdtempSync(path.join(tmpdir(), "phase0-r7-extref-"));
    const state = goodState();
    seedState(dir, state, { calls: [], config: {}, runs: [],
      documents: [{ id: "doc_fake_1", orgId: ORG, type: "pan", deletedAt: null,
        externalRef: { ...EXT_REF }, ...extra }] });
    const resumed = await runScript("resume-poc.mjs", scriptEnv(dir));
    assert.equal(resumed.code, 5, `${JSON.stringify(extra)}: ${resumed.stdout}${resumed.stderr}`);
    assert.equal(pocState(dir).receipts.documentId, undefined, JSON.stringify(extra));
  }
});

test("script R7 P2-4 upload/delete/heartbeat/bootstrap-validation extra carriers", async () => {
  // Upload receipt extra tenant carrier: starter refuses, no receipt.
  {
    const dir = mkdtempSync(path.join(tmpdir(), "phase0-r7-upload-extra-"));
    seedState(dir, null, { calls: [], documents: [], runs: [], config: {} });
    const started = await runScript("run-poc.mjs", scriptEnv(dir,
      { FAKE_DC_EXTRA_UPLOAD_DOC: JSON.stringify({ tenantId: "OTHER-ORG" }) }));
    assert.notEqual(started.code, 0, started.stdout + started.stderr);
    assert.equal(pocState(dir).receipts.documentId, undefined);
  }
  // Delete response extra tenant carrier: cleanup leftover, non-zero.
  {
    const dir = mkdtempSync(path.join(tmpdir(), "phase0-r7-delete-extra-"));
    const state = goodState();
    state.receipts = { documentId: "doc_fake_1", runId: "run_fake_1",
      startStatus: "awaiting-agent", effectiveProcessing: effFor() };
    const defs = configDefinitions(1);
    const stored = (def) => ({ ...structuredClone(def), version: 1, status: "published", orgId: ORG,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    const policy = stored(defs.processingPolicy);
    policy.stages = { classification: { strategy: "ai", fallback: { action: "manual-review" } },
      informationIdentification: { strategy: "ai" }, extraction: { strategy: "ai" },
      mapping: { strategy: "deterministic" } };
    policy.defaultFallback = { action: "manual-review" };
    seedState(dir, state, { calls: [], runs: [],
      documents: [{ id: "doc_fake_1", orgId: ORG, type: "pan", externalRef: state.intent.externalRef }],
      config: { "mappingProfiles:axemytax-phase0-pan-to-partner@1": stored(defs.mappingProfile),
                "processingPolicies:axemytax-phase0-processing@1": policy } });
    const cleaned = await runScript("cleanup.mjs", scriptEnv(dir,
      { FAKE_DC_EXTRA_DELETE: JSON.stringify({ tenantId: "OTHER-ORG" }) }));
    assert.notEqual(cleaned.code, 0, cleaned.stdout + cleaned.stderr);
    assert.match(cleaned.stdout + cleaned.stderr, /may remain/);
  }
  // Bootstrap validation extra org carrier: refuses before create.
  {
    const dir = mkdtempSync(path.join(tmpdir(), "phase0-r7-validate-extra-"));
    seedState(dir, null, { calls: [], documents: [], runs: [], config: {} });
    const bootstrapped = await runScript("bootstrap-config.mjs", scriptEnv(dir,
      { FAKE_DC_EXTRA_VALIDATION: JSON.stringify({ orgId: "OTHER-ORG" }) }));
    assert.notEqual(bootstrapped.code, 0, bootstrapped.stdout + bootstrapped.stderr);
    assert.equal(fakeState(dir).calls.filter((c) => c.method.endsWith(".create")).length, 0);
  }
  // Heartbeat extra tenant carrier: completion refuses, poll never invoked.
  {
    const dir = mkdtempSync(path.join(tmpdir(), "phase0-r7-heartbeat-extra-"));
    const env = scriptEnv(dir);
    seedState(dir, null, { calls: [], documents: [], runs: [], config: {} });
    const started = await runScript("run-poc.mjs", env);
    assert.equal(started.code, 0, started.stderr);
    const state = pocState(dir);
    const packet = { taskId: "task_fake_1", orgId: ORG, pipelineRunId: state.receipts.runId,
      stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
      inputFingerprint: "fp-1", leaseExpiresAt: lease,
      pinnedVersions: { documentType: { id: "pan", version: 1 } },
      document: { id: state.receipts.documentId, type: "pan" },
      input: { extractedText: OCR, document: { documentId: state.receipts.documentId } } };
    writeFileSync(path.join(dir, ".local/claim.json"), JSON.stringify([{
      taskId: "task_fake_1", orgId: ORG, pipelineRunId: state.receipts.runId,
      stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
      claimId: "claim-1", leaseExpiresAt: lease, fencingToken: "fence-1",
      inputFingerprint: "fp-1", packet }]));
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
    const completed = await runScript("complete-identification.mjs", scriptEnv(dir,
      { FAKE_DC_EXTRA_HEARTBEAT: JSON.stringify({ tenantId: "OTHER-ORG" }) }));
    assert.notEqual(completed.code, 0, completed.stdout + completed.stderr);
    assert.equal(existsSync(path.join(dir, "poll.log")), false);
  }
});
