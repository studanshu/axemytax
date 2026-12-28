// Regression tests for independent re-review round 13 of PR #7
// (2026-12-28). Verdict on 1ce39d5: NOT READY, no P1 (POC 204).
// Residuals, each reproduced before the fix (this file imports only
// exports that existed on 1ce39d5, so fail-before is per-sequence):
//  P2-1 isNotFound key/prose DENYLIST enumeration lagged again:
//       wrongOrg/notAuthorized/restricted/suspended/blocked/locked/
//       notOwner/authFailed/subscriptionLapsed/accountClosed/unpaid/
//       overdue/disabled/inactive keys carrying true/null read as
//       plain absence, as did prose "not authorized" / "wrong org" /
//       "access restricted" / "account suspended" / "no access" /
//       "belongs to someone else". Class fix is default-deny: an
//       exact key allowlist (shape-probed legit keys only; an
//       unknown key vetoes whatever value it carries, boolean/null
//       included) and absence-shaped prose only (word allowlist +
//       absence marker), never a longer synonym list.
//  Minors: stack frame-line laundering ("at tenant mismatch (...)"),
//       plain-object/custom stack getter invoked (mutation), Proxy
//       ownKeys hiding a carrier, polarity null (found/success/
//       exists: null), legitimate notFound/isNotFound: true and
//       AggregateError shapes breaking undisclosed, bounds
//       enumeration scope, exotic-prototype scope.
import assert from "node:assert/strict";
import test from "node:test";
import { deepCarrierErrors } from "../lib/core.mjs";
import { isNotFound } from "../lib/env.mjs";

// ---------- P2-1 default-deny key allowlist ----------
test("R13 P2-1 unknown keys veto whatever they carry; allowlisted shape passes", () => {
  // Shape-probed legit shape, incl. polarity keys in their
  // absence-consistent boolean form (minor: notFound/isNotFound
  // true previously broke).
  assert.equal(isNotFound({ status: 404, code: "not_found",
    message: "document not found", notFound: true, isNotFound: true,
    found: false, exists: false, present: false, available: false,
    ok: false, success: false, missing: true, absent: true,
    headers: { "content-type": "application/json" },
    response: { status: 404, statusText: "Not Found",
      data: { title: "Not Found", detail: "document not found" } },
    meta: { requestId: "req-1" },
    detail: { code: "not_found" } }), true);
  const synonyms = ["wrongOrg", "notAuthorized", "restricted",
    "suspended", "blocked", "locked", "notOwner", "authFailed",
    "subscriptionLapsed", "accountClosed", "unpaid", "overdue",
    "disabled", "inactive"];
  const bad = [];
  for (const key of synonyms) {
    // The named shapes, plus every benign-value laundering form:
    // the key NAME is unjudged vocabulary, so no value rescues it.
    bad.push({ status: 404, code: "not_found", [key]: true });
    bad.push({ status: 404, code: "not_found", [key]: null });
    bad.push({ status: 404, code: "not_found", [key]: false });
    bad.push({ status: 404, code: "not_found", [key]: "not_found" });
    bad.push({ status: 404, code: "not_found",
      meta: { [key]: true } });
    bad.push({ status: 404, code: "not_found",
      errors: [{ [key]: null }] });
    bad.push({ status: 404, code: "not_found",
      meta: new Map([[key, true]]) });
  }
  bad.push(
    // Unknown keys are default-denied even when benign-looking:
    // only shape-probed legit keys carry evidence. Legit breaks
    // are disclosed (note/hint/documentId/createdAt-style carriers
    // fail closed until shape-probed and allowlisted with a rule).
    { status: 404, banana: true },
    { status: 404, banana: null },
    { status: 404, note: { code: "not_found" } },
    { status: 404, hint: "not_found" },
    { status: 404, k0: "not_found" },
    { status: 404, documentId: "doc-1" },
    { status: 404, wrongOrgId: "req-1" },
    { status: 404, createdAt: "2026-12-28T00:00:00Z" },
    { status: 404, suspendedAt: "2026-12-28T00:00:00Z" },
    { status: 404, meta: { tenant: "not_found" } },
    { status: 404, headers: { server: "nginx" } },
  );
  for (const error of bad) {
    assert.equal(isNotFound(error), false,
      JSON.stringify(error, (k, v) => (v instanceof Map
        ? [...v.entries()] : v)));
  }
  // Array/Map extra-property unknown keys veto too.
  const arrayExtra = ["not_found"];
  arrayExtra.wrongOrg = true;
  assert.equal(isNotFound({ status: 404, errors: arrayExtra }), false);
  const mapExtra = new Map([["code", "not_found"]]);
  mapExtra.suspended = null;
  assert.equal(isNotFound({ status: 404, meta: mapExtra }), false);
});

// ---------- P2-1 absence-shaped prose only ----------
test("R13 P2-1 prose must be absence-shaped, not merely non-foreign", () => {
  for (const message of ["document not found", "Not Found",
      "the requested document was not found", "no such document",
      "document does not exist", "resource missing",
      "Request failed with status code 404"]) {
    assert.equal(isNotFound({ status: 404, code: "not_found",
      message }), true, message);
  }
  for (const error of [
    // The named synonym prose, under every prose key.
    { status: 404, message: "not authorized" },
    { status: 404, message: "wrong org" },
    { status: 404, message: "access restricted" },
    { status: 404, message: "account suspended" },
    { status: 404, message: "no access" },
    { status: 404, message: "belongs to someone else" },
    { status: 404, detail: "not authorized for this org" },
    { status: 404, title: "account suspended" },
    { status: 404, statusText: "access restricted" },
    { status: 404, details: "belongs to someone else" },
    // Absence words do not rescue extra unjudged semantics, and
    // generic prose is no longer a conscious accept (legit break
    // disclosed: "something went wrong" beside a 404 is thrown,
    // never absence, until its shape is probed).
    { status: 404, message: "document not found for this account" },
    { status: 404, message: "document not found, access restricted" },
    { status: 404, message: "something went wrong" },
    { status: 404, message: "an unexpected error occurred" },
  ]) assert.equal(isNotFound(error), false, JSON.stringify(error));
});

// ---------- Minors: stack, Proxy, polarity, AggregateError ----------
test("R13 minor stack frames scanned; getters never invoked except V8 Error stack", () => {
  // Frame-line laundering: foreign/synonym vocabulary in a frame
  // head vetoes; node:internal paths are locations, not semantics.
  for (const stack of [
    "Error: document not found\n    at tenant mismatch (x.js:1:1)",
    "Error: document not found\n    at wrongOrg (x.js:1:1)",
    "Error: document not found\n    at accountSuspended (x.js:1:1)",
    "Error: wrong org\n    at x (node:internal/y:1:1)",
    "Error: something went wrong\n    at x (node:internal/y:1:1)",
  ]) assert.equal(isNotFound({ status: 404, code: "not_found", stack }),
    false, stack);
  assert.equal(isNotFound({ status: 404, code: "not_found",
    stack: "Error: document not found\n    at x (node:internal/y:1:1)" }),
    true);
  // A legit frame name containing a synonym fragment as part of a
  // longer identifier is a location, not a signal.
  assert.equal(isNotFound({ status: 404, code: "not_found",
    stack: "Error: not found\n    at async consumerOrgId (env.mjs:1:1)" }),
    true);
  const real = new Error("document not found");
  real.status = 404;
  real.code = "not_found";
  assert.equal(isNotFound(real), true);
  // A plain-object stack accessor is never invoked (no mutation
  // side effect from judging); it vetoes unjudged.
  let plainMutated = false;
  const plain = { status: 404, code: "not_found" };
  Object.defineProperty(plain, "stack", { enumerable: true,
    get() { plainMutated = true; return "Error: document not found"; } });
  assert.equal(isNotFound(plain), false);
  assert.equal(plainMutated, false);
  // A custom stack getter on a real Error is likewise never
  // invoked; only the genuine V8 accessor is read and judged.
  let errorMutated = false;
  const custom = new Error("document not found");
  custom.status = 404;
  custom.code = "not_found";
  Object.defineProperty(custom, "stack", { enumerable: false,
    configurable: true,
    get() { errorMutated = true; return "Error: document not found"; } });
  assert.equal(isNotFound(custom), false);
  assert.equal(errorMutated, false);
});

test("R13 minor Proxy carriers veto; polarity is exact-boolean only", () => {
  // A Proxy can hide carriers behind ownKeys/getPrototypeOf traps;
  // it is unjudgeable evidence wherever it appears in the graph.
  const hidden = new Proxy(
    { status: 404, code: "not_found", wrongOrg: true },
    { ownKeys: () => ["status", "code"],
      getOwnPropertyDescriptor: (target, key) => (key === "wrongOrg"
        ? undefined : Object.getOwnPropertyDescriptor(target, key)) });
  assert.equal(isNotFound(hidden), false);
  assert.equal(isNotFound({ status: 404, code: "not_found",
    meta: new Proxy({ code: "not_found" }, {}) }), false);
  assert.equal(isNotFound({ status: 404,
    errors: new Proxy(["not_found"], {}) }), false);
  const errorProxy = new Proxy(
    Object.assign(new Error("document not found"),
      { status: 404, code: "not_found" }), {});
  assert.equal(isNotFound(errorProxy), false);
  const revoked = Proxy.revocable({ status: 404 }, {});
  revoked.revoke();
  assert.equal(isNotFound(revoked.proxy), false);
  assert.ok(deepCarrierErrors(revoked.proxy, "v").length > 0);
  // Same pattern in the core carrier judges (class audit).
  assert.ok(deepCarrierErrors(new Proxy({ code: "not_found" }, {}),
    "v").length > 0);
  assert.ok(deepCarrierErrors({ nested: new Proxy({}, {}) },
    "v").length > 0);
  // Polarity keys carry exactly one absence-consistent boolean;
  // null/string/container is unknown polarity and vetoes.
  for (const key of ["found", "exists", "present", "available", "ok",
      "success", "missing", "absent", "notFound", "isNotFound"]) {
    for (const value of [null, "not_found", {}, []]) {
      assert.equal(isNotFound({ status: 404, code: "not_found",
        [key]: value }), false, `${key}=${JSON.stringify(value)}`);
    }
  }
  assert.equal(isNotFound({ status: 404, notFound: false }), false);
  assert.equal(isNotFound({ status: 404, isNotFound: false }), false);
  assert.equal(isNotFound({ status: 404, found: true }), false);
  assert.equal(isNotFound({ status: 404, missing: false }), false);
});

test("R13 minor AggregateError legit shape passes; inner foreign vetoes", () => {
  const inner = Object.assign(new Error("document not found"),
    { status: 404, code: "not_found" });
  const aggregate = new AggregateError([inner], "document not found");
  aggregate.status = 404;
  aggregate.code = "not_found";
  assert.equal(isNotFound(aggregate), true);
  assert.equal(isNotFound({ status: 404, code: "not_found",
    name: "AggregateError", message: "document not found",
    errors: [{ status: 404, code: "not_found",
      message: "document not found" }] }), true);
  const foreignInner = new AggregateError(
    [Object.assign(new Error("wrong org"), { status: 404 })],
    "document not found");
  foreignInner.status = 404;
  foreignInner.code = "not_found";
  assert.equal(isNotFound(foreignInner), false);
  // Disclosed legit break: an unprobed error-subclass name is not
  // an allowlisted name vocabulary and fails closed.
  assert.equal(isNotFound({ status: 404, code: "not_found",
    name: "DocumentCoreError", message: "document not found" }), false);
});

// ---------- Minors: bounds shape + exotic prototype scope ----------
test("R13 minor bounds on allowlisted shapes; AggregateError pollution fails closed", () => {
  const moderate = { status: 404, code: "not_found",
    errors: Array.from({ length: 100 }, () => ({ code: "not_found" })) };
  assert.equal(isNotFound(moderate), true);
  const spread = { status: 404,
    errors: Array.from({ length: 300 }, () => ({ code: "not_found" })) };
  assert.equal(isNotFound(spread), false);
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  Object.defineProperty(AggregateError.prototype,
    "phase0PollutedCarrier",
    { value: "OTHER", enumerable: false, configurable: true });
  try {
    assert.equal(isNotFound({ status: 404, code: "not_found" }), false);
    assert.ok(deepCarrierErrors([], "v").length > 0);
  } finally {
    delete AggregateError.prototype.phase0PollutedCarrier;
  }
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
});
