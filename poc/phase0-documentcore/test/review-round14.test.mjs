// Regression tests for independent re-review round 14 of PR #7
// (2026-12-28). Verdict on a145a10: NOT READY, no P1 (POC 210).
// Residuals, each reproduced before the fix (this file imports only
// exports that existed on a145a10, so fail-before is per-sequence):
//  P2-1 prose polarity inversion: "document is not missing/absent",
//       "not missing" and "no missing document" read as absence
//       because absence-shaped prose counted the missing/absent
//       marker without judging the not/no governing it.
//  P2-2 synonym values under allowlisted keys: id "wrongOrg",
//       requestId "notAuthorized", statusId "subscriptionLapsed",
//       headers x-request-id "wrongOrg", url reason
//       "accountSuspended", href "not-authorized" and content-type
//       "application/account-suspended" read as absence because
//       id/url vocabularies were shape-only and the media type was
//       any type/subtype pair.
//  P2-3 identity judge invoked ~60 Proxy traps (mutation side
//       effects from judging): identityContextErrors recorded the
//       Proxy error from carrierKeyErrors then kept judging every
//       field through the traps; symbolKeyErrors exported the same
//       trap invocation (and returned [] agreement).
//  P2-4 status container laundering ({status:{code:"not_found"}}
//       beside a proof, {status:[{status:404}]}) and subclass
//       constructor laundering (TenantMismatchError/ForbiddenError
//       instances whose name reads "Error") read as absence; the
//       constructor on the prototype chain was never judged.
import assert from "node:assert/strict";
import test from "node:test";
import {
  PINNED, applicationShapeErrors, baseRevisionErrors, canonical,
  documentCarrierErrors, effectiveProcessingErrors,
  externalRefErrors, heartbeatErrors, identityContextErrors,
  mappingExtractionCarrierErrors, packetCarrierErrors,
  partnerValuesFromMapping, pinnedErrors, pinnedVersionsErrors,
  pocStateErrors, presentFieldErrors, runStatusCarrierErrors,
  symbolKeyErrors, typeCarrierErrors, uploadReceiptErrors,
  validateIdentification, validationErrors, verifyCompletionFencing,
  verifyRunEnvelope, verifyStartAcceptance,
} from "../lib/core.mjs";
import { isNotFound } from "../lib/env.mjs";

// ---------- P2-1 prose polarity inversion ----------
test("R14 P2-1 not/no governing missing/absent vetoes prose and stack", () => {
  for (const message of ["document not found", "document missing",
      "missing document", "document is missing", "no such document",
      "document does not exist", "resource absent",
      "the requested document was not found"]) {
    assert.equal(isNotFound({ status: 404, code: "not_found",
      message }), true, message);
  }
  const inverted = ["document is not missing",
    "document is not absent", "not missing", "not absent",
    "no missing document", "no absent record",
    "document was not missing", "document is not a missing document",
    "not an absent record", "no document missing",
    "no record is absent", "document not missing"];
  for (const message of inverted) {
    for (const key of ["message", "detail", "details", "title",
        "statusText"]) {
      assert.equal(isNotFound({ status: 404, code: "not_found",
        [key]: message }), false, `${key}: ${message}`);
    }
    assert.equal(isNotFound({ status: 404, code: "not_found",
      stack: `Error: ${message}\n    at x (node:internal/y:1:1)` }),
      false, `stack: ${message}`);
    assert.equal(isNotFound({ status: 404, code: "not_found",
      meta: { message } }), false, `nested: ${message}`);
  }
});

// ---------- P2-2 synonym values under allowlisted keys ----------
test("R14 P2-2 id/url synonym segments veto; media type is exact allowlist", () => {
  // Legit shape-probed carriers still pass.
  assert.equal(isNotFound({ status: 404, code: "not_found",
    id: "doc-1", requestId: "req_2026.1", statusId: "st-1",
    headers: { "x-request-id": "req-1",
      "content-type": "application/json; charset=utf-8" },
    url: "https://example.com/documents/doc-1",
    href: "https://example.com/documents/not-found" }), true);
  assert.equal(isNotFound({ status: 404,
    headers: { "content-type": "application/problem+json" } }), true);
  assert.equal(isNotFound({ status: 404,
    headers: { "content-type": "text/plain; charset=UTF-8" } }), true);
  const synonyms = ["wrongOrg", "notAuthorized", "subscriptionLapsed",
    "accountSuspended", "accountClosed", "authFailed", "notOwner",
    "restricted", "suspended", "blocked", "locked", "unpaid",
    "overdue", "disabled", "inactive", "wrong-org",
    "not_authorized", "subscription-lapsed", "wrongorg",
    "notauthorized", "accountsuspended"];
  const bad = [];
  for (const value of synonyms) {
    bad.push({ status: 404, id: value });
    bad.push({ status: 404, requestId: value });
    bad.push({ status: 404, statusId: value });
    bad.push({ status: 404, headers: { "x-request-id": value } });
    bad.push({ status: 404, meta: { id: `req-${value}` } });
    bad.push({ status: 404,
      url: `https://example.com/x?reason=${value}` });
    bad.push({ status: 404, href: `https://example.com/${value}` });
    bad.push({ status: 404, link: `https://example.com/x/${value}` });
  }
  bad.push(
    // The named shapes verbatim.
    { status: 404, id: "wrongOrg" },
    { status: 404, requestId: "notAuthorized" },
    { status: 404, statusId: "subscriptionLapsed" },
    { status: 404, headers: { "x-request-id": "wrongOrg" } },
    { status: 404,
      url: "https://example.com/x?reason=accountSuspended" },
    { status: 404, href: "https://example.com/not-authorized" },
    { status: 404,
      headers: { "content-type": "application/account-suspended" } },
    // Exact media allowlist: any other type/subtype or parameter
    // is unjudged vocabulary, however benign (legit break
    // disclosed: an unprobed media type fails closed).
    { status: 404, headers: { "content-type": "text/html" } },
    { status: 404, headers: { "content-type": "application/pdf" } },
    { status: 404,
      headers: { "content-type": "application/json; boundary=x" } },
    { status: 404, contentType: "application/restricted" },
    // Percent-encoding does not launder a synonym segment.
    { status: 404, href: "https://example.com/not%2Dauthorized" },
    { status: 404, url: "https://example.com/%77rongOrg" },
    { status: 404, href: "https://example.com/not%252Dauthorized" },
    // Reversed combos are the same signal (class audit).
    { status: 404, id: "ownerNot" },
    { status: 404, id: "closedAccount" },
    { status: 404, id: "failedAuth" },
  );
  for (const error of bad) {
    assert.equal(isNotFound(error), false, JSON.stringify(error));
  }
});

// ---------- P2-3 Proxy traps are never invoked by judging ----------
const countingProxy = (target = {}) => {
  const state = { calls: 0 };
  const trap = (fn) => (t, ...rest) => {
    state.calls += 1;
    return fn(t, ...rest);
  };
  const proxy = new Proxy(target, {
    get: trap((t, k, r) => Reflect.get(t, k, r)),
    has: trap((t, k) => Reflect.has(t, k)),
    ownKeys: trap((t) => Reflect.ownKeys(t)),
    getOwnPropertyDescriptor:
      trap((t, k) => Reflect.getOwnPropertyDescriptor(t, k)),
    getPrototypeOf: trap((t) => Reflect.getPrototypeOf(t)),
  });
  return { proxy, state };
};

test("R14 P2-3 identity/symbol judges early-return on Proxy, zero traps", () => {
  const identity = countingProxy({ orgId: "org-1" });
  const errors = identityContextErrors(identity.proxy, "rec",
    { allowedKeys: ["orgId"], expectedOrgId: "org-1" });
  assert.ok(errors.length > 0);
  assert.equal(identity.state.calls, 0);
  const symbol = countingProxy({});
  assert.ok(symbolKeyErrors(symbol.proxy, "rec").length > 0);
  assert.equal(symbol.state.calls, 0);
  // Nested Proxy carriers are likewise never read through traps.
  const nested = countingProxy({ id: "doc-1" });
  assert.ok(identityContextErrors(
    { document: nested.proxy }, "rec",
    { allowedKeys: ["document"], documentId: "doc-1",
      expectedOrgId: "org-1" }).length > 0);
  assert.equal(nested.state.calls, 0);
  // Revoked Proxies judge as errors, never throw, never trap.
  const revoked = Proxy.revocable({ orgId: "org-1" }, {});
  revoked.revoke();
  assert.ok(identityContextErrors(revoked.proxy, "rec",
    { allowedKeys: ["orgId"], expectedOrgId: "org-1" }).length > 0);
  assert.ok(symbolKeyErrors(revoked.proxy, "rec").length > 0);
});

test("R14 P2-3 audit: sibling judges invoke zero Proxy traps", () => {
  const judges = [
    ["pinnedErrors", (p) => pinnedErrors(p)],
    ["baseRevisionErrors", (p) => baseRevisionErrors(p)],
    ["presentFieldErrors",
      (p) => presentFieldErrors(p, { orgId: "org-1" }, "rec")],
    ["pocStateErrors", (p) => pocStateErrors(p)],
    ["applicationShapeErrors", (p) => applicationShapeErrors(p)],
    ["validateIdentification",
      (p) => validateIdentification(p, "ocr text")],
    ["effectiveProcessingErrors",
      (p) => effectiveProcessingErrors(p, PINNED, {})],
    ["externalRefErrors", (p) => externalRefErrors(p, "rec",
      { type: "t", id: "i" })],
    ["pinnedVersionsErrors",
      (p) => pinnedVersionsErrors(p, "rec", PINNED)],
    ["typeCarrierErrors", (p) => typeCarrierErrors(p, "rec",
      PINNED, { type: "t", id: "i" })],
    ["runStatusCarrierErrors",
      (p) => runStatusCarrierErrors(p, "rec", "complete")],
    ["mappingExtractionCarrierErrors",
      (p) => mappingExtractionCarrierErrors(p, "rec", {})],
    ["verifyStartAcceptance", (p) => verifyStartAcceptance(p,
      { documentId: "doc-1", pinned: PINNED, expectedOrgId: "org-1",
        externalRef: { type: "t", id: "i" } })],
    ["verifyRunEnvelope", (p) => verifyRunEnvelope(p,
      { runId: "run-1", documentId: "doc-1", pinned: PINNED,
        expectedOrgId: "org-1", kind: "status",
        externalRef: { type: "t", id: "i" } })],
    ["verifyCompletionFencing",
      (p) => verifyCompletionFencing(p, {}, {})],
    ["packetCarrierErrors", (p) => packetCarrierErrors(p, "packet",
      { pinned: PINNED, documentId: "doc-1", expectedOrgId: "org-1",
        externalRef: { type: "t", id: "i" } })],
    ["documentCarrierErrors", (p) => documentCarrierErrors(p, {})],
    ["uploadReceiptErrors", (p) => uploadReceiptErrors(p, {})],
    ["heartbeatErrors", (p) => heartbeatErrors(p, {})],
    ["validationErrors", (p) => validationErrors(p, {})],
  ];
  for (const [name, judge] of judges) {
    const { proxy, state } = countingProxy({});
    const verdict = judge(proxy);
    const errors = Array.isArray(verdict) ? verdict : verdict.errors;
    assert.ok(errors.length > 0, `${name} must fail closed`);
    assert.equal(state.calls, 0, `${name} invoked ${state.calls} traps`);
  }
  // Throwing judges fail closed without trapping either.
  for (const [name, judge] of [
    ["canonical", (p) => canonical(p)],
    ["partnerValuesFromMapping", (p) => partnerValuesFromMapping(p)],
  ]) {
    const { proxy, state } = countingProxy({});
    assert.throws(() => judge(proxy), undefined, name);
    assert.equal(state.calls, 0, `${name} invoked ${state.calls} traps`);
  }
  // A Proxy prototype traps through enumeration/instanceof in
  // every judge that walks the chain (class audit).
  for (const [name, judge] of [
    ["symbolKeyErrors", (o) => symbolKeyErrors(o, "rec")],
    ["pinnedErrors", (o) => pinnedErrors(o)],
    ["baseRevisionErrors", (o) => baseRevisionErrors(o)],
    ["identityContextErrors", (o) => identityContextErrors(o, "rec",
      { allowedKeys: ["status", "code"] })],
  ]) {
    const { proxy, state } = countingProxy({});
    const record = Object.create(proxy);
    record.status = 404;
    record.code = "not_found";
    assert.ok(judge(record).length > 0, name);
    assert.equal(state.calls, 0, `${name} proto invoked traps`);
  }
  const protoProxy = countingProxy({});
  const protoRecord = Object.create(protoProxy.proxy);
  protoRecord.status = 404;
  protoRecord.code = "not_found";
  assert.equal(isNotFound(protoRecord), false);
  assert.equal(protoProxy.state.calls, 0);
  // A nested Proxy inside an otherwise plain record: zero traps.
  const nested = countingProxy({ status: "complete" });
  assert.ok(effectiveProcessingErrors(
    { stages: [nested.proxy] }, PINNED, {}).length > 0);
  assert.equal(nested.state.calls, 0);
});

// ---------- P2-4 status containers + subclass constructors ----------
test("R14 P2-4 status carriers are scalar; constructor name is judged", () => {
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  assert.equal(isNotFound({ status: "404", code: "not_found" }), true);
  // Inner status objects under a container key are legit evidence.
  assert.equal(isNotFound({ status: 404,
    errors: [{ status: 404, code: "not_found" }] }), true);
  for (const error of [
    { status: { code: "not_found" }, httpStatus: 404 },
    { status: [{ status: 404 }] },
    { code: "not_found", status: [{ status: 404 }] },
    { httpStatus: { status: 404 }, status: 404 },
    { statusCode: [404], status: 404 },
    { status_code: { code: "not_found" }, status: 404 },
    { meta: { status: { code: "not_found" } }, status: 404 },
  ]) assert.equal(isNotFound(error), false, JSON.stringify(error));
  // Subclass constructors are judged vocabulary: a foreign error
  // class beside a 404 is not absence whatever its name reads.
  for (const ForeignError of [
    class TenantMismatchError extends Error {},
    class ForbiddenError extends Error {},
    class QuotaExceededError extends Error {},
    class DocumentCoreError extends Error {},
  ]) {
    const error = new ForeignError("document not found");
    error.status = 404;
    error.code = "not_found";
    assert.equal(isNotFound(error), false, ForeignError.name);
    error.name = "Error";
    assert.equal(isNotFound(error), false,
      `${ForeignError.name} renamed to Error`);
  }
  // A plain class instance / exotic instance is not an error shape.
  class PlainCarrier {}
  const plain = new PlainCarrier();
  plain.status = 404;
  plain.code = "not_found";
  assert.equal(isNotFound(plain), false);
  const dated = new Date();
  dated.status = 404;
  dated.code = "not_found";
  assert.equal(isNotFound(dated), false);
  // Pinned legit either way, decided: NotFoundError is the SDK's
  // absence class (name vocabulary already allowlisted in round
  // 13), so its constructor passes; every other subclass name
  // fails closed until shape-probed.
  class NotFoundError extends Error {
    constructor(message) { super(message); this.name = "NotFoundError"; }
  }
  const legit = new NotFoundError("document not found");
  legit.status = 404;
  legit.code = "not_found";
  assert.equal(isNotFound(legit), true);
  const real = new Error("document not found");
  real.status = 404;
  real.code = "not_found";
  assert.equal(isNotFound(real), true);
});
