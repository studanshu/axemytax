// Regression tests for independent re-review round 12 of PR #7
// (2026-12-28). Verdict on bbb5d74: NOT READY, no P1 (POC 199 /
// site 20 / build named pass). Residuals, each reproduced before
// the fix (this file imports only exports that existed on bbb5d74,
// so fail-before is per-sequence):
//  P2-1 isNotFound key NAMES are unjudged: tenantMismatch:true,
//       quotaExceeded:null, meta:{forbidden:true}, errors:{quota:..}
//       and array-extra foreign keys read as plain absence because
//       only values were judged. Judge object/array/Map key names
//       for foreign vocabulary like Map keys already were.
//       Status proof came from ANY status-segment key
//       (statusId/statusAt/statusText/fooStatus/statusFoo 404) and
//       responseStatus numeric proved while string vetoed. Status
//       proof is an exact carrier set, numeric/string coherent.
//  Minors: prose token enumeration (payment/insufficient/billing
//       prose true); scalar entries unbounded (200k props/Map
//       ~364ms, only containers counted); stack skipped for plain
//       objects (laundering); legitimate axios/problem-detail/
//       headers shapes fail closed (conscious, disclosed);
//       Function/Promise/Date prototype pollution out of scope.
import assert from "node:assert/strict";
import test from "node:test";
import { deepCarrierErrors } from "../lib/core.mjs";
import { isNotFound } from "../lib/env.mjs";

// ---------- P2-1 key names judged like values ----------
test("R12 P2-1 isNotFound foreign key names veto wherever they appear", () => {
  assert.equal(isNotFound({ status: 404, code: "not_found",
    message: "document not found",
    headers: { "content-type": "application/json" },
    response: { status: 404, statusText: "Not Found",
      data: { title: "Not Found", detail: "document not found" } },
    meta: { requestId: "req-1" } }), true);
  const bad = [
    // The named shapes: benign values under foreign key names.
    { status: 404, tenantMismatch: true },
    { status: 404, tenantMismatch: false },
    { status: 404, tenantMismatch: null },
    { status: 404, tenantMismatch: "not_found" },
    { status: 404, quotaExceeded: null },
    { status: 404, quotaExceeded: false },
    { status: 404, meta: { forbidden: true } },
    { status: 404, meta: { forbidden: null } },
    { status: 404, errors: { quota: true } },
    { status: 404, errors: [{ quota: true }] },
    { status: 404, errors: { tenantMismatch: true } },
    // Spelling variants of the same foreign vocabulary.
    { status: 404, tenant_mismatch: true },
    { status: 404, "tenant-mismatch": true },
    { status: 404, TENANT_MISMATCH: true },
    { status: 404, quota_exceeded: null },
    { status: 404, crossOrg: true },
    { status: 404, otherOrg: true },
    { status: 404, billing: true },
    { status: 404, paymentRequired: true },
    { status: 404, insufficientFunds: null },
    { status: 404, rateLimited: true },
    { status: 404, deleted: true },
    { status: 404, archivedAt: "2026-12-28T00:00:00Z" },
    { status: 404, expired: false },
    { status: 404, meta: { nested: { permissionDenied: true } } },
    { status: 404, cause: { quotaExceeded: null } },
    // Map keys judged by the same vocabulary, not a shorter list.
    { status: 404, meta: new Map([["payment", true]]) },
    { status: 404, meta: new Map([["billing", null]]) },
    { status: 404, meta: new Map([["tenantMismatch", true]]) },
    { status: 404, meta: new Map([["quota", true]]) },
    // Polarity keys: a boolean affirming presence/success beside a
    // 404, or denying absence, contradicts plain absence.
    { status: 404, found: true },
    { status: 404, exists: true },
    { status: 404, available: true },
    { status: 404, success: true },
    { status: 404, missing: false },
    { status: 404, absent: false },
  ];
  assert.equal(isNotFound({ status: 404, code: "not_found",
    found: false, exists: false, missing: true }), true);
  for (const error of bad) {
    assert.equal(isNotFound(error), false,
      JSON.stringify(error, (k, v) => (v instanceof Map
        ? [...v.entries()] : v)));
  }
  // Array extra properties: the extra KEY name is judged too.
  const arrayExtra = ["not_found"];
  arrayExtra.tenantMismatch = true;
  assert.equal(isNotFound({ status: 404, errors: arrayExtra }), false);
  const arrayExtraQuota = [];
  arrayExtraQuota.quotaExceeded = null;
  assert.equal(isNotFound({ status: 404, meta: arrayExtraQuota }), false);
  const mapExtra = new Map([["code", "not_found"]]);
  mapExtra.forbidden = true;
  assert.equal(isNotFound({ status: 404, meta: mapExtra }), false);
});

// ---------- P2-1 exact status carrier set ----------
test("R12 P2-1 status proof only from the exact status carrier set", () => {
  // The exact set, numeric and string forms coherent.
  for (const key of ["status", "statusCode", "status_code",
      "httpStatus", "httpStatusCode", "http_status",
      "http_status_code"]) {
    assert.equal(isNotFound({ [key]: 404, code: "not_found" }), true, key);
    assert.equal(isNotFound({ [key]: "404", code: "not_found" }), true,
      `${key} string`);
  }
  // Neighbouring status-segment keys are not status carriers:
  // 404 under them never proves and vetoes beside a real proof,
  // numeric and string alike.
  for (const key of ["statusId", "statusAt", "statusText", "fooStatus",
      "statusFoo", "responseStatus", "httpResponseStatus",
      "statuscode", "Status", "STATUS", "status_code_x"]) {
    assert.equal(isNotFound({ [key]: 404, code: "not_found" }), false,
      `${key} alone numeric`);
    assert.equal(isNotFound({ [key]: "404", code: "not_found" }), false,
      `${key} alone string`);
    assert.equal(isNotFound({ status: 404, [key]: 404 }), false,
      `${key} beside proof numeric`);
    assert.equal(isNotFound({ status: 404, [key]: "404" }), false,
      `${key} beside proof string`);
  }
  // Those keys still carry their own judged vocabularies beside a
  // real proof: statusText prose, statusId id, statusAt timestamp.
  assert.equal(isNotFound({ status: 404, statusText: "Not Found",
    statusId: "req-1", statusAt: "2026-12-28T00:00:00Z" }), true);
});

// ---------- Minors: prose, stack, legit-shape breaks ----------
test("R12 minor prose tightened, stack judged, axios/problem/headers conscious", () => {
  // Prose foreign vocabulary: payment/insufficient/billing and kin
  // veto in message/detail/title prose, not only carrier tokens.
  for (const error of [
    { status: 404, message: "payment insufficient for billing" },
    { status: 404, message: "insufficient funds for this account" },
    { status: 404, detail: "billing account is past due" },
    { status: 404, title: "payment required to continue" },
    // Prose is only a message/detail/title/statusText vocabulary:
    // multi-word text under any other key is unjudged carrier text.
    { status: 404, hint: "document not found" },
    { status: 404, note: "the document was not found" },
    { status: 404, meta: { hint: "payment insufficient now" } },
    // A prose mention of another status code is incoherent proof.
    { status: 404, message: "Request failed with status code 403" },
    { status: 404, message: "upstream returned 500 for this" },
  ]) assert.equal(isNotFound(error), false, JSON.stringify(error));
  // Round 13 tightened this conscious accept away: prose must be
  // absence-shaped, so generic prose beside an exact 404 proof is
  // thrown, never absence (disclosed legit break); a prose
  // mention of 404 in the status-phrase shape still coheres.
  assert.equal(isNotFound({ status: 404, code: "not_found",
    message: "something went wrong" }), false);
  assert.equal(isNotFound({ status: 404, code: "not_found",
    message: "Request failed with status code 404" }), true);

  // Stack is judged, not skipped: plain-object stack laundering,
  // non-string stack, and foreign non-frame stack lines veto.
  for (const error of [
    { status: 404, stack: "tenant mismatch quota exceeded" },
    { status: 404, stack: "Error: document not found\nquota exceeded" },
    { status: 404, stack: { code: "tenant_mismatch" } },
    { status: 404, stack: { status: 404 } },
    { status: 404, stack: true },
    { status: 404, stack: null },
    { code: "not_found", stack: "Error: not found" },
  ]) assert.equal(isNotFound(error), false, JSON.stringify(error));
  const laundered = new Error("document not found");
  laundered.status = 404;
  laundered.code = "not_found";
  laundered.stack = "Error: tenant mismatch\n    at x (node:internal/y:1:1)";
  assert.equal(isNotFound(laundered), false);
  // A real Error and a serialized plain stack (frame lines carry
  // paths like node:internal, not semantics) still pass.
  const real = new Error("document not found");
  real.status = 404;
  real.code = "not_found";
  assert.equal(isNotFound(real), true);
  assert.equal(isNotFound({ status: 404, code: "not_found",
    stack: "Error: document not found\n    at x (node:internal/y:1:1)" }),
    true);

  // Conscious fail-closed, disclosed in README/invariants: full
  // axios / RFC 9457 problem-detail / raw-headers shapes are not
  // shape-probed, so they are thrown, never treated as absence.
  assert.equal(isNotFound({ name: "AxiosError",
    message: "Request failed with status code 404",
    code: "ERR_BAD_REQUEST",
    response: { status: 404, statusText: "Not Found",
      headers: { "content-type": "application/json", server: "nginx" },
      data: { code: "not_found" } } }), false);
  assert.equal(isNotFound({ status: 404,
    type: "https://example.com/problems/not-found",
    title: "Not Found", detail: "document not found",
    instance: "/docs/1" }), false);
  assert.equal(isNotFound({ status: 404, headers: { server: "nginx",
    "x-request-id": "req-1",
    date: "Mon, 28 Dec 2026 00:00:00 GMT" } }), false);
});

// ---------- Minor: total entries bounded ----------
test("R12 minor scalar entries bounded whole-graph", () => {
  // Moderate graphs still pass. (Round 13: bounds fixtures use
  // allowlisted shapes — arbitrary k* keys are now default-denied
  // unknown carriers, not benign filler.)
  const moderate = { status: 404, code: "not_found",
    errors: Array.from({ length: 100 }, () => ({ code: "not_found" })) };
  assert.equal(isNotFound(moderate), true);
  // 200k scalar properties / Map entries / Set entries / array
  // elements exceed the total-entries bound and fail closed,
  // however benign each scalar is.
  const bigProps = { status: 404 };
  for (let i = 0; i < 200_000; i += 1) bigProps[`k${i}`] = true;
  assert.equal(isNotFound(bigProps), false);
  const bigMap = new Map();
  for (let i = 0; i < 200_000; i += 1) bigMap.set(`k${i}`, true);
  assert.equal(isNotFound({ status: 404, meta: bigMap }), false);
  const bigSet = new Set();
  for (let i = 0; i < 200_000; i += 1) bigSet.add(`v${i}`);
  assert.equal(isNotFound({ status: 404, meta: bigSet }), false);
  assert.equal(isNotFound({ status: 404,
    errors: Array(200_000).fill("not_found") }), false);
  // The bound is total across the graph, not per container.
  const spread = { status: 404,
    errors: Array.from({ length: 300 }, () => ({ code: "not_found" })) };
  assert.equal(isNotFound(spread), false);
  // Oversized scalar text is bounded too.
  assert.equal(isNotFound({ status: 404,
    message: `document not found ${"x ".repeat(10_000)}` }), false);
});

// ---------- Minor: Function/Promise/Date prototype pollution ----------
test("R12 minor Function/Promise/Date/RegExp prototype pollution fails closed", () => {
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  assert.deepEqual(deepCarrierErrors([], "v"), []);
  for (const proto of [Function.prototype, Promise.prototype,
      Date.prototype, RegExp.prototype]) {
    Object.defineProperty(proto, "phase0PollutedCarrier",
      { value: "OTHER", enumerable: false, configurable: true });
    try {
      assert.equal(isNotFound({ status: 404, code: "not_found" }),
        false, proto.constructor.name);
      assert.ok(deepCarrierErrors([], "v").length > 0,
        proto.constructor.name);
    } finally {
      delete proto.phase0PollutedCarrier;
    }
  }
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  assert.deepEqual(deepCarrierErrors([], "v"), []);
});
