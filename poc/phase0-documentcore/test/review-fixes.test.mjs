// Regression tests for the adversarial review of PR #7 (4 P1s + P2s).
// Each test reproduces the reviewer's sequence. Offline: no network/credentials.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  acquireLock, assertStagingEnvironment, atomicWriteJson, boundedInt, decideResume,
  configDefinitions, idempotencyKey, normalizeValue, PINNED, reconcile, sameConfigContent, STAGING_BASE_URL,
  validateIdentification,
} from "../lib/core.mjs";
import { sampleApplication } from "../lib/fixture.mjs";
import { BASE_REVISIONS, goodState, runReceipts } from "./fixtures/valid-state.mjs";

const output = { partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER", fatherName: "SYNTHETIC FATHER", dateOfBirth: "01/01/1990" } };
const binding = (app, extra = {}) => ({
  applicationId: app.applicationId, partnerId: app.partners[0].partnerId, slot: "partner-pan",
  generation: 1, documentId: "doc-1", runId: "run-1", sequence: 1, mappingProfileVersion: 1,
  baseRevisions: Object.fromEntries(Object.entries(app.partners[0].fields).map(([f, r]) => [f, r.revision])), ...extra,
});

// P1-1: lock steal + unconditional release
test("P1-1 lock: heartbeating holder cannot be stolen; ex-holder release cannot remove new owner's lock", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-p1-"));
  const lockDir = path.join(dir, "resume.lock");
  const a = acquireLock(lockDir, { staleMs: 1000 });
  assert.equal(a.acquired, true);
  // Age the lock past stale, then heartbeat: steal must fail.
  const past = new Date(Date.now() - 5000); utimesSync(lockDir, past, past);
  assert.equal(a.heartbeat(), true);
  assert.equal(acquireLock(lockDir, { staleMs: 1000 }).acquired, false);
  // Silence past stale: b steals. a.release() must NOT remove b's lock.
  utimesSync(lockDir, past, past);
  const b = acquireLock(lockDir, { staleMs: 1000 });
  assert.equal(b.acquired, true); assert.equal(b.stolen, true);
  assert.equal(a.release(), false);
  assert.equal(existsSync(lockDir), true);
  // Third party still cannot enter while b holds it.
  assert.equal(acquireLock(lockDir, { staleMs: 60_000 }).acquired, false);
  assert.equal(b.release(), true);
  assert.equal(existsSync(lockDir), false);
});

// P1-2: evidence validator binding
test("P1-2 evidence: empty/missing/unbound/generic quotes invalid; valid packet passes", () => {
  const ocr = "Name\nSYNTHETIC TEST PARTNER\nPermanent Account Number AAAPZ1234C";
  const cand = (rawValue, quote) => [{ rawValue, confidence: 0.9, evidence: { page: null, quote } }];
  assert.equal(validateIdentification({}, ocr).valid, false);
  assert.equal(validateIdentification({ contractVersion: "1", fields: {} }, ocr).valid, false);
  assert.equal(validateIdentification({ contractVersion: "1", fields: { panNumber: cand("AAAPZ1234C", "AAAPZ1234C") } }, ocr).valid, false); // name missing
  // name value is the PAN, quote is the generic label: unbound -> invalid
  assert.equal(validateIdentification({ contractVersion: "1", fields: { panNumber: cand("AAAPZ1234C", "AAAPZ1234C"), name: cand("AAAPZ1234C", "Name") } }, ocr).valid, false);
  assert.equal(validateIdentification({ contractVersion: "1", fields: { panNumber: cand("AAAPZ1234C", "A"), name: cand("SYNTHETIC TEST PARTNER", "SYNTHETIC TEST PARTNER") } }, ocr).valid, false); // single-char quote
  assert.equal(validateIdentification({ contractVersion: "1", fields: { panNumber: cand("  ", "AAAPZ1234C"), name: cand("SYNTHETIC TEST PARTNER", "SYNTHETIC TEST PARTNER") } }, ocr).valid, false); // whitespace value
  assert.equal(validateIdentification({ contractVersion: "1", fields: { panNumber: cand("AAAPZ1234C", "Permanent Account Number AAAPZ1234C"), name: cand("SYNTHETIC TEST PARTNER", "SYNTHETIC TEST PARTNER") } }, ocr).valid, true);
});

// P1-3: environment-confusion guard
test("P1-3 env guard: only allowlisted staging + SDK 0.18.0 passes; override explicit", () => {
  assert.equal(assertStagingEnvironment({ baseUrl: STAGING_BASE_URL, sdkVersion: "0.18.0", orgId: "document-core-agent-staging" }).ok, true);
  assert.throws(() => assertStagingEnvironment({ baseUrl: "https://example.com", sdkVersion: "0.18.0" }), /environment guard/);
  assert.throws(() => assertStagingEnvironment({ baseUrl: STAGING_BASE_URL, sdkVersion: "0.17.0" }), /SDK version/);
  assert.throws(() => assertStagingEnvironment({ baseUrl: STAGING_BASE_URL, sdkVersion: "0.18.0", orgId: "some-prod-org" }), /org/);
  assert.equal(assertStagingEnvironment({ baseUrl: "https://example.com", sdkVersion: "9.9.9", override: true }).overridden, true);
});

// P1-4: baseRevision + run-order fencing
test("P1-4 baseRevision: stale run cannot overwrite newer extracted value (rev99, base0)", () => {
  const app = sampleApplication("phase0-001", 1);
  app.partners[0].fields.panNumber = { value: "AAAPZ9999C", source: "extracted", revision: 99, provenance: null, tombstone: false };
  const result = reconcile(app, binding(app, { baseRevisions: { panNumber: 0, name: 5, fatherName: 5, dateOfBirth: 5 } }), output);
  assert.equal(result.application.partners[0].fields.panNumber.value, "AAAPZ9999C");
  assert.ok(result.conflictsAdded.some((c) => c.kind === "stale-base-revision"));
});
test("P1-4 run order: late older run fenced after newer run applied", () => {
  const app = sampleApplication("phase0-001", 1);
  const newer = reconcile(app, binding(app, { runId: "run-new", sequence: 2 }), output);
  assert.equal(newer.outcome, "applied");
  const older = reconcile(newer.application, binding(app, { runId: "run-old", sequence: 1 }),
    { partner: { panNumber: "AAAPZ9999C", name: "OLDER", fatherName: "OLDER", dateOfBirth: "02/02/1992" } });
  assert.equal(older.outcome, "quarantined");
  assert.equal(older.reason, "stale-run-sequence");
  assert.equal(older.application.partners[0].fields.panNumber.value, "AAAPZ1234C");
});

// P2: statuses, bounds, drift, validation, keys, dedupe, A->B->A, lock-leak static check
test("P2 statuses: uploaded/waiting poll, partial stops explicitly", () => {
  const started = goodState({ receipts: runReceipts() });
  assert.equal(decideResume(started, "uploaded").action, "poll");
  assert.equal(decideResume(started, "waiting").action, "poll");
  assert.equal(decideResume(started, "partial").action, "stop-partial");
});
test("P2 bounds: NaN/Infinity rejected, values clamped", () => {
  assert.throws(() => boundedInt("Infinity", { fallback: 30, min: 1, max: 200, name: "X" }), /finite/);
  assert.throws(() => boundedInt("abc", { fallback: 30, min: 1, max: 200, name: "X" }), /finite/);
  assert.equal(boundedInt("99999", { fallback: 30, min: 1, max: 200, name: "X" }), 200);
  assert.equal(boundedInt(undefined, { fallback: 30, min: 1, max: 200, name: "X" }), 30);
});
test("P2 drift: strategy/providerId changes detected; derived views judged exactly (round 6)", () => {
  const desired = configDefinitions(1).processingPolicy;
  const storedSame = { ...structuredClone(desired), orgId: "o", version: 1, status: "published",
    stages: { classification: { strategy: "ai", fallback: { action: "manual-review" } },
              informationIdentification: { strategy: "ai" },
              extraction: { strategy: "ai" }, mapping: { strategy: "deterministic" } },
    defaultFallback: { action: "manual-review" } };
  assert.equal(sameConfigContent("processingPolicies", desired, storedSame, { expectedOrgId: "o" }), true);
  const providerDrift = structuredClone(storedSame);
  providerDrift.routes[0].extraction.provider = { adapter: "external-ai-agent" };
  assert.equal(sameConfigContent("processingPolicies", desired, providerDrift, { expectedOrgId: "o" }), false);
  const drifted = structuredClone(storedSame); drifted.routes[0].extraction.strategy = "deterministic";
  assert.equal(sameConfigContent("processingPolicies", desired, drifted, { expectedOrgId: "o" }), false);
  const driftedProvider = structuredClone(storedSame); driftedProvider.routes[0].extraction.providerId = "other";
  assert.equal(sameConfigContent("processingPolicies", desired, driftedProvider, { expectedOrgId: "o" }), false);
});
test("P2 reconcile validation: malformed application/binding/output rejected; invalid PAN/DOB unresolved", () => {
  const app = sampleApplication("phase0-001", 1);
  assert.throws(() => reconcile({ partners: [] }, binding(app), output), TypeError);
  assert.throws(() => reconcile(app, { runId: "r" }, output), TypeError);
  assert.throws(() => reconcile(app, binding(app), null), TypeError);
  assert.equal(normalizeValue("panNumber", "not-a-pan"), null);
  assert.equal(normalizeValue("dateOfBirth", "31/02/1990"), null);
  assert.equal(normalizeValue("name", { nested: true }), null);
  const result = reconcile(app, binding(app), { partner: { panNumber: { value: "x" }, name: "SYNTHETIC TEST PARTNER" } });
  assert.equal(result.application.partners[0].fields.panNumber.value, null); // object value never coerced/stored
});
test("P2 keys: unambiguous encoding, undefined/blank seed rejected", () => {
  const base = { operation: "upload", seed: "s", applicationId: "a\nb", partnerId: "p", slot: "partner-pan", generation: 1, sequence: 1, contentSha256: "abc", pinned: PINNED, baseRevisions: { ...BASE_REVISIONS } };
  assert.notEqual(idempotencyKey(base), idempotencyKey({ ...base, applicationId: "a", partnerId: "b\np" }));
  assert.throws(() => idempotencyKey({ ...base, seed: undefined }), TypeError);
  assert.throws(() => idempotencyKey({ ...base, seed: "  " }), TypeError);
});
test("P2 conflict dedupe actually exercised: re-delivery after registry loss adds no second conflict", () => {
  const app = sampleApplication("phase0-001", 1);
  const first = reconcile(app, binding(app), output);
  const registryLost = structuredClone(first.application);
  registryLost.appliedRuns = []; registryLost.partners[0].slotState = {};
  const second = reconcile(registryLost, binding(app), output);
  assert.equal(second.conflictsAdded.length, 0);
  assert.equal(second.application.conflicts.length, first.application.conflicts.length);
});
test("P2 A->B->A sequence: stale generation result quarantined at each replacement", () => {
  const app = sampleApplication("phase0-001", 1); // partner A generation 1
  const appliedA = reconcile(app, binding(app, { runId: "run-a", sequence: 1 }), output);
  assert.equal(appliedA.outcome, "applied");
  const replaced = structuredClone(appliedA.application);
  replaced.partners[0].generation = 2; // partner B replaces A
  replaced.partners[0].fields.panNumber = { value: null, source: "empty", revision: 0, provenance: null, tombstone: false };
  const staleA = reconcile(replaced, binding(app, { runId: "run-a-late", sequence: 2, generation: 1 }), output);
  assert.equal(staleA.outcome, "quarantined");
  replaced.partners[0].generation = 3; // A restored as a new generation, not generation 1
  const staleAgain = reconcile(replaced, binding(app, { runId: "run-a-later", sequence: 3, generation: 1 }), output);
  assert.equal(staleAgain.outcome, "quarantined");
  assert.equal(staleAgain.application.partners[0].fields.panNumber.value, null);
});
test("P2 atomic write: no temp leftovers after success or rename failure", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-atomic-"));
  atomicWriteJson(path.join(dir, "state.json"), { ok: true });
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes(".tmp-")), []);
  assert.throws(() => atomicWriteJson(path.join(dir, "state.json", "nested.json"), { ok: false }));
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes(".tmp-")), []);
});
test("P2 write-ahead: intent file exists on disk before simulated network call observes it", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-wal2-"));
  const file = path.join(dir, "state.json");
  atomicWriteJson(file, { intent: { seed: "s", keys: { upload: "k" } }, receipts: {} });
  const observed = await Promise.resolve().then(() => JSON.parse(readFileSync(file, "utf8"))); // simulated network step reads durable intent
  assert.equal(observed.intent.keys.upload, "k");
  assert.deepEqual(observed.receipts, {});
});
test("P2 lock-leak regression: no process.exit inside resume try block", () => {
  const source = readFileSync(new URL("../resume-poc.mjs", import.meta.url), "utf8");
  const tryBody = source.slice(source.indexOf("try {"), source.indexOf("} catch (error)"));
  assert.ok(!tryBody.includes("process.exit("), "process.exit inside try skips finally lock release");
});
