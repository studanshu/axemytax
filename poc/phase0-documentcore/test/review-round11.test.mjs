// Regression tests for independent re-review round 11 of PR #7
// (2026-12-28). Verdict on 960d9a4: NOT READY, no P1 (POC 195 /
// site 20 named pass). Residuals, each reproduced before the fix
// (this file imports only exports that existed on 960d9a4, so
// fail-before is per-sequence):
//  P2-1 isNotFound still enumerates foreign TOKENS: hint
//       quota/gone/something_else, http/meta numeric 403, function
//       code, substring not_found_gone / prefix forms, slash/at
//       exemption, items/Map/Set quota, aliasing (shared seen-set
//       skips the carrier context of the second occurrence), and
//       code/type 404 counting as status proof all read as plain
//       absence. Judge VALUES: unknown code-shaped strings/numbers
//       anywhere veto, functions invalid, aliasing rejudged per
//       key, exact not-found only, status proof only from status
//       carriers.
//  P2-2 mapping input extractionIds extras (ext-OTHER beside
//       ext-1) valid; envelope extractionId other self-corroborates
//       via list membership. Input list must be exactly the bound
//       extraction; extractionId binds to the extraction record,
//       never to list membership.
//  Minor: String.prototype pollution unjudged; deepCarrierErrors
//       [undefined] returned []; status "404" string had no proof.
import assert from "node:assert/strict";
import test from "node:test";
import {
  deepCarrierErrors, PINNED, selectExpiredStartRun,
  verifyRunEnvelope, verifyStartAcceptance,
} from "../lib/core.mjs";
import { isNotFound } from "../lib/env.mjs";
import { effFor, ORG } from "./fixtures/valid-state.mjs";

const EXT_REF = { type: "axemytax-phase0-application",
  id: "axemytax-phase0-app-script-test:axemytax-phase0-partner-script-test:partner-pan:g1:s1" };
const BINDING_CTX = { applicationId: "axemytax-phase0-app-script-test",
  partnerId: "axemytax-phase0-partner-script-test", slot: "partner-pan" };
const acceptCtx = { documentId: "doc-1", pinned: { ...PINNED },
  expectedOrgId: ORG, externalRef: EXT_REF, ...BINDING_CTX };
const goodAcceptance = () => ({ fullProcessingRunId: "run-1",
  pipelineRunId: "run-1", documentId: "doc-1", status: "awaiting-agent",
  effectiveProcessing: effFor() });
const mappingFor = (extra = {}) => ({ id: "map-1", orgId: ORG,
  profileId: "axemytax-phase0-pan-to-partner", profileVersion: 1,
  status: "complete",
  output: { partner: { panNumber: "AAAPZ1234C",
    name: "SYNTHETIC TEST PARTNER" } }, ...extra });
const envCtx = { runId: "run-1", documentId: "doc-1",
  pinned: { ...PINNED }, expectedOrgId: ORG, externalRef: EXT_REF,
  ...BINDING_CTX };
const resultEnvelope = (extra = {}) => ({ status: "complete",
  fullProcessingRunId: "run-1", pipelineRunId: "run-1",
  documentId: "doc-1", effectiveProcessing: effFor(),
  mappingResult: mappingFor(), ...extra });
const extractionFor = (extra = {}) => ({ id: "ext-1", orgId: ORG,
  documentId: "doc-1", status: "complete", ...extra });

// ---------- P2-1 isNotFound judges values, not tokens ----------
test("R11 P2-1 isNotFound unknown code-shaped values anywhere veto", () => {
  // Legitimate absence shapes still pass, including the exact
  // string status carrier (minor: status "404" is status proof).
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  assert.equal(isNotFound({ status: "404", code: "not_found" }), true);
  assert.equal(isNotFound({ status: 404, code: "not_found",
    message: "document not found",
    headers: { "content-type": "application/json" },
    response: { status: 404, statusText: "Not Found",
      data: { title: "Not Found", detail: "document not found" } },
    meta: { requestId: "req-1" } }), true);
  const bad = [
    // Unknown code-shaped strings under non-carrier keys: the value
    // is judged, not the key spelling or a foreign-token list.
    { status: 404, hint: "quota" },
    { status: 404, hint: "gone" },
    { status: 404, hint: "something_else" },
    { status: 404, note: "banana" },
    { status: 404, meta: { hint: "quota_exceeded" } },
    { status: 404, items: ["quota"] },
    { status: 404, items: [{ hint: "gone" }] },
    { status: 404, meta: new Map([["hint", "quota"]]) },
    { status: 404, meta: new Map([["quota", "not_found"]]) },
    { status: 404, meta: new Set(["quota"]) },
    { status: 404, errors: ["something_else"] },
    // Unknown numbers anywhere veto, whatever the key.
    { status: 404, http: 403 },
    { status: 404, meta: 403 },
    { status: 404, meta: { http: 403 } },
    { status: 404, items: [403] },
    { status: 404, meta: new Set([403]) },
    { status: 404, meta: new Map([["http", 403]]) },
    { status: 404, retryAfter: 30 },
    { status: 404, hint: "403" },
    // Functions are invalid carriers anywhere.
    { status: 404, code: () => "not_found" },
    { status: 404, note: () => "not_found" },
    { status: 404, meta: { code: () => "not_found" } },
    // Exact not-found only: substring/prefix/suffix forms veto.
    { status: 404, code: "not_found_gone" },
    { status: 404, code: "gone_not_found" },
    { status: 404, code: "xnot_found" },
    { status: 404, code: "not_foundx" },
    { status: 404, code: "not-found-gone" },
    { status: 404, hint: "not_found_gone" },
    // No slash/at exemption for unknown code-shaped values.
    { status: 404, code: "quota/exceeded" },
    { status: 404, code: "something@else" },
    { status: 404, hint: "quota/exceeded" },
    { status: 404, hint: "something@else" },
    { status: 404, type: "application/json" },
  ];
  for (const error of bad) {
    assert.equal(isNotFound(error), false,
      JSON.stringify(error, (k, v) => (typeof v === "function"
        || v instanceof Map || v instanceof Set ? String(v) : v)));
  }
});

test("R11 P2-1 isNotFound status proof only from status carriers; aliasing rejudged", () => {
  // 404 under a non-status carrier is not status proof and vetoes.
  for (const error of [
    { code: 404 },
    { type: 404 },
    { code: "404" },
    { hint: 404, code: "not_found" },
    { status: 404, code: 404 },
    { status: 404, type: 404 },
    { status: 404, http: 404 },
    { status: 404, meta: 404 },
    { status: 404, items: [404] },
    { code: "not_found", response: { code: 404 } },
  ]) assert.equal(isNotFound(error), false, JSON.stringify(error));
  assert.equal(isNotFound({ statusCode: 404, code: "not_found" }), true);
  assert.equal(isNotFound({ response: { status: 404,
    data: { code: "not_found" } } }), true);

  // Aliasing: a shared node is rejudged under each key context; the
  // first (benign) occurrence must not bless the second (carrier).
  const shared = { status: 404 };
  assert.equal(isNotFound({ status: 404, note: shared, code: shared }),
    false);
  assert.equal(isNotFound({ note: shared, code: shared }), false);
  const sharedMap = new Map([["code", "not_found"]]);
  assert.equal(isNotFound({ status: 404, meta: sharedMap,
    code: sharedMap }), false);
  const sharedList = ["not_found"];
  assert.equal(isNotFound({ status: 404, errors: sharedList,
    code: sharedList }), false);
  // A genuinely cyclic absence graph still terminates and passes.
  const cyclic = { status: 404, code: "not_found" };
  cyclic.cause = cyclic;
  assert.equal(isNotFound(cyclic), true);
  // Array holes and Map/Set extra properties are carriers too.
  const holey = { status: 404, errors: [] };
  holey.errors.length = 1;
  assert.equal(isNotFound(holey), false);
  const mapExtra = new Map([["code", "not_found"]]);
  mapExtra.hint = "quota";
  assert.equal(isNotFound({ status: 404, meta: mapExtra }), false);
});

// ---------- P2-2 mapping input / extractionId binding ----------
test("R11 P2-2 mapping input list is exactly the bound extraction", () => {
  // Legitimate: list and singulars name exactly the extraction record.
  assert.equal(verifyRunEnvelope(resultEnvelope({
    extractionId: "ext-1",
    mappingResult: mappingFor({
      input: { extractionIds: ["ext-1"], extractionId: "ext-1" } }),
    extraction: extractionFor({ extractionId: "ext-1" }),
  }), { ...envCtx, kind: "result" }).valid, true);

  const badEnvelopes = [
    // Extras beside the bound extraction, either order, duplicates.
    { mappingResult: mappingFor({
        input: { extractionIds: ["ext-1", "ext-OTHER"] } }),
      extraction: extractionFor() },
    { mappingResult: mappingFor({
        input: { extractionIds: ["ext-OTHER", "ext-1"] } }),
      extraction: extractionFor() },
    { mappingResult: mappingFor({
        input: { extractionIds: ["ext-1", "ext-1"] } }),
      extraction: extractionFor() },
    // Envelope extractionId other self-corroborates via the list:
    // membership is not binding to the extraction record.
    { extractionId: "ext-OTHER",
      mappingResult: mappingFor({
        input: { extractionIds: ["ext-OTHER"] } }) },
    { extractionId: "ext-OTHER",
      mappingResult: mappingFor({
        input: { extractionIds: ["ext-1", "ext-OTHER"] } }),
      extraction: extractionFor() },
    { mappingResult: mappingFor({ extractionId: "ext-OTHER",
        input: { extractionIds: ["ext-1", "ext-OTHER"] } }),
      extraction: extractionFor() },
    // A list/singular with no extraction record is unbound identity,
    // however internally consistent.
    { mappingResult: mappingFor({
        input: { extractionIds: ["ext-1"] } }) },
    { mappingResult: mappingFor({
        input: { extractionIds: ["ext-1"], extractionId: "ext-1" } }) },
    // Nested eff mapping input extras beside the bound extraction.
    { effectiveProcessing: effFor({ mappingResult: mappingFor({
        input: { extractionIds: ["ext-1", "ext-OTHER"] } }) }),
      extraction: extractionFor() },
  ];
  for (const extra of badEnvelopes) {
    assert.equal(verifyRunEnvelope(resultEnvelope(extra),
      { ...envCtx, kind: "result" }).valid, false,
      JSON.stringify(extra));
    // Acceptance leg uses live statuses so only the extraction
    // binding can reject it (complete mapping beside an
    // awaiting-agent acceptance is already incoherent).
    const live = { ...extra,
      ...(extra.mappingResult ? { mappingResult:
        { ...extra.mappingResult, status: "awaiting-agent" } } : {}),
      ...(extra.extraction ? { extraction:
        { ...extra.extraction, status: "awaiting-agent" } } : {}),
      ...(extra.effectiveProcessing?.mappingResult
        ? { effectiveProcessing: effFor({ mappingResult:
            { ...extra.effectiveProcessing.mappingResult,
              status: "awaiting-agent" } }) } : {}) };
    assert.equal(verifyStartAcceptance(
      { ...goodAcceptance(), ...live }, acceptCtx).valid, false,
      `acceptance ${JSON.stringify(extra)}`);
  }

  // Adoption: extras in the input list never adopt unique.
  const writtenAt = new Date(Date.now() - 25 * 3600_000).toISOString();
  const runFor = (extra = {}) => ({ id: "run-1", documentId: "doc-1",
    orgId: ORG, status: "awaiting-agent",
    declaredDocumentTypeId: "pan",
    typeResolution: { status: "declared", documentTypeId: "pan",
      documentTypeVersion: 1 },
    createdAt: new Date(Date.now() - 24 * 3600_000).toISOString(),
    effectiveProcessing: effFor(), ...extra });
  const select = (runs) => selectExpiredStartRun(runs,
    { pinned: { ...PINNED }, documentId: "doc-1", expectedOrgId: ORG,
      intentWrittenAt: writtenAt, externalRef: EXT_REF, ...BINDING_CTX });
  assert.equal(select([runFor()]).outcome, "unique");
  const liveMapping = mappingFor({ status: "awaiting-agent",
    input: { extractionIds: ["ext-1", "ext-OTHER"] } });
  const liveExtraction = extractionFor({ status: "awaiting-agent" });
  assert.notEqual(select([runFor({ mappingResult: liveMapping,
    extraction: liveExtraction })]).outcome, "unique");
  assert.notEqual(select([runFor({ extractionId: "ext-OTHER",
    mappingResult: mappingFor({ status: "awaiting-agent",
      input: { extractionIds: ["ext-OTHER"] } }) })]).outcome, "unique");
});

// ---------- Minor: prototype pollution / deep undefined ----------
test("R11 minor String.prototype pollution and deep undefined carriers", () => {
  assert.deepEqual(deepCarrierErrors([1, "x", null, true, {}], "v"), []);
  for (const value of [undefined, [undefined], { a: undefined },
    [[undefined]], [1, undefined], { a: [undefined] }]) {
    assert.ok(deepCarrierErrors(value, "v").length > 0,
      JSON.stringify(value));
  }
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  for (const proto of [String.prototype, Number.prototype,
    Boolean.prototype]) {
    Object.defineProperty(proto, "phase0PollutedCarrier",
      { value: "OTHER", enumerable: false, configurable: true });
    try {
      assert.equal(isNotFound({ status: 404, code: "not_found" }),
        false, proto.constructor.name);
      assert.ok(deepCarrierErrors([], "v").length > 0,
        proto.constructor.name);
      assert.equal(verifyRunEnvelope(resultEnvelope(),
        { ...envCtx, kind: "result" }).valid, false,
        proto.constructor.name);
    } finally {
      delete proto.phase0PollutedCarrier;
    }
  }
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  assert.equal(verifyRunEnvelope(resultEnvelope(),
    { ...envCtx, kind: "result" }).valid, true);
});
