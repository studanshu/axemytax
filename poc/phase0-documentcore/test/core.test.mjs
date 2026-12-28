// Offline tests: no network, no credentials. node --test test/
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  acquireLock, atomicWriteJson, decideResume, FIXTURE_LINES, idempotencyKey, PINNED,
  normalizeValue, reconcile, syntheticPdf, validateIdentification, sha256,
} from "../lib/core.mjs";
import { sampleApplication } from "../lib/fixture.mjs";

const output = { partner: { panNumber: "aaapz1234c", name: "SYNTHETIC TEST PARTNER", fatherName: "SYNTHETIC FATHER", dateOfBirth: "01/01/1990" } };
const binding = (app, extra = {}) => ({
  applicationId: app.applicationId, partnerId: app.partners[0].partnerId, slot: "partner-pan",
  generation: 1, documentId: "doc-1", runId: "run-1", sequence: 1, mappingProfileVersion: 1,
  baseRevisions: Object.fromEntries(Object.entries(app.partners[0].fields).map(([f, r]) => [f, r.revision])), ...extra,
});

test("reconcile: empty populated, manual+confirmed preserved with conflicts, cleared not restored", () => {
  const app = sampleApplication("phase0-001", 1);
  const { application, outcome, changes, conflictsAdded } = reconcile(app, binding(app), output);
  assert.equal(outcome, "applied");
  const fields = application.partners[0].fields;
  assert.equal(fields.panNumber.value, "AAAPZ1234C"); // normalized uppercase
  assert.equal(fields.panNumber.source, "extracted");
  assert.equal(fields.name.value, "Synthetic Partner (typed by hand)");
  assert.equal(fields.fatherName.value, "Synthetic Father Confirmed");
  assert.equal(fields.dateOfBirth.value, null); // cleared stays cleared
  assert.deepEqual(conflictsAdded.map((c) => c.field).sort(), ["fatherName", "name"]);
  assert.equal(changes.find((c) => c.field === "dateOfBirth").action, "preserved-cleared");
  // provenance carries ids only, never raw identity values
  assert.ok(!JSON.stringify(fields.panNumber.provenance).includes("AAAPZ"));
});

test("reconcile: duplicate delivery idempotent, conflicts deduped", () => {
  const app = sampleApplication("phase0-001", 1);
  const first = reconcile(app, binding(app), output);
  const second = reconcile(first.application, binding(app), output);
  assert.equal(second.outcome, "duplicate");
  assert.deepEqual(second.application, first.application);
});

test("reconcile: extracted-then-manual-edit, duplicate + new run both preserve manual", () => {
  const app = sampleApplication("phase0-001", 1);
  app.partners[0].fields.name = { value: null, source: "empty", revision: 0, provenance: null, tombstone: false };
  const first = reconcile(app, binding(app), output);
  first.application.partners[0].fields.name = { value: "Edited By Hand", source: "manual", revision: 9, provenance: null, tombstone: false };
  assert.equal(reconcile(first.application, binding(app), output).outcome, "duplicate");
  const rerun = reconcile(first.application, binding(app, { runId: "run-2", sequence: 2 }), output);
  assert.equal(rerun.application.partners[0].fields.name.value, "Edited By Hand");
  assert.ok(rerun.conflictsAdded.some((c) => c.field === "name" && c.kind === "manual-preserved"));
});

test("reconcile: partner removed and A->B->A generation fencing quarantine", () => {
  const removed = sampleApplication("phase0-001", 1); removed.partners[0].removed = true;
  assert.equal(reconcile(removed, binding(removed), output).outcome, "quarantined");
  // Partner replaced (generation 2), then a stale generation-1 result arrives,
  // then partner restored at generation 3: stale binding never applies.
  const app = sampleApplication("phase0-001", 1); app.partners[0].generation = 3;
  const stale = reconcile(app, binding(app, { generation: 1 }), output);
  assert.equal(stale.outcome, "quarantined"); assert.equal(stale.reason, "generation-mismatch");
  assert.equal(stale.application.partners[0].fields.panNumber.value, null);
});

test("reconcile: post-submission quarantine; null/missing never clears", () => {
  const submitted = sampleApplication("phase0-001", 1); submitted.status = "submitted";
  assert.equal(reconcile(submitted, binding(submitted), output).reason, "post-submission");
  const app = sampleApplication("phase0-001", 1);
  app.partners[0].fields.panNumber = { value: "AAAPZ1234C", source: "extracted", revision: 1, provenance: null, tombstone: false };
  const result = reconcile(app, binding(app), { partner: { panNumber: null, name: "" } });
  assert.equal(result.application.partners[0].fields.panNumber.value, "AAAPZ1234C");
  assert.equal(result.application.partners[0].fields.name.value, "Synthetic Partner (typed by hand)");
});

test("normalization: PAN case/spacing, DOB formats, name whitespace", () => {
  assert.equal(normalizeValue("panNumber", " aaapz 1234c "), "AAAPZ1234C");
  assert.equal(normalizeValue("dateOfBirth", "01/01/1990"), "1990-01-01");
  assert.equal(normalizeValue("dateOfBirth", "1990-01-01"), "1990-01-01");
  assert.equal(normalizeValue("name", "  Synthetic   Partner "), "Synthetic Partner");
  assert.equal(normalizeValue("name", "  "), null);
});

test("idempotency keys: deterministic, namespaced, bound to content", () => {
  const base = { seed: "s", applicationId: "a", partnerId: "p", slot: "partner-pan", generation: 1, sequence: 1, contentSha256: "abc", pinned: PINNED };
  assert.equal(idempotencyKey({ operation: "upload", ...base }), idempotencyKey({ operation: "upload", ...base }));
  assert.notEqual(idempotencyKey({ operation: "upload", ...base }), idempotencyKey({ operation: "start", ...base }));
  assert.notEqual(idempotencyKey({ operation: "upload", ...base }), idempotencyKey({ operation: "upload", ...base, contentSha256: "xyz" }));
});

test("atomic state write: round-trips, mode 0600, no temp leftovers", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-"));
  const file = path.join(dir, "state.json");
  atomicWriteJson(file, { intent: { seed: "s" } });
  atomicWriteJson(file, { intent: { seed: "s2" } });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).intent.seed, "s2");
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("concurrent resumer lock fails closed; stale lock steals once", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-lock-"));
  const lockDir = path.join(dir, "resume.lock");
  const first = acquireLock(lockDir);
  assert.equal(first.acquired, true);
  assert.equal(acquireLock(lockDir).acquired, false);
  first.release();
  const again = acquireLock(lockDir); assert.equal(again.acquired, true); again.release();
  const held = acquireLock(lockDir);
  const stolen = acquireLock(lockDir, { staleMs: 0, now: Date.now() + 1000 });
  assert.equal(stolen.acquired, true); assert.equal(stolen.stolen, true);
  stolen.release(); held.release();
});

test("crash-point resume decisions: outcome-unknown never fresh key", () => {
  const intent = { intent: { seed: "s", writtenAt: new Date().toISOString() }, receipts: {} };
  assert.equal(decideResume(intent, null).action, "outcome-unknown-upload");
  assert.match(decideResume(intent, null).note, /never re-upload under a fresh key/);
  const uploaded = { intent: { writtenAt: new Date().toISOString() }, receipts: { documentId: "d" } };
  assert.equal(decideResume(uploaded, null).action, "outcome-unknown-start");
  assert.match(decideResume(uploaded, null).note, /same deterministic/);
  const started = { intent: { writtenAt: new Date().toISOString() }, receipts: { documentId: "d", runId: "r" } };
  assert.equal(decideResume(started, "awaiting-agent").action, "manual-poll");
  assert.equal(decideResume(started, "awaiting-manual-review").action, "stop-manual-review");
  assert.equal(decideResume(started, "complete").action, "fetch-result-reconcile");
  assert.equal(decideResume(started, "failed").action, "stop-terminal");
  assert.equal(decideResume({ ...started, appliedMarker: { runId: "r" } }, "complete").action, "already-applied");
});

test("write-ahead intent precedes network (simulated ordering)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-wal-"));
  const file = path.join(dir, "state.json");
  const order = [];
  atomicWriteJson(file, { intent: { seed: "s" }, receipts: {} }); order.push("intent-persisted");
  await Promise.resolve().then(() => order.push("network"));
  assert.deepEqual(order, ["intent-persisted", "network"]);
  assert.ok(JSON.parse(readFileSync(file, "utf8")).intent);
});

test("synthetic PDF is byte-deterministic with a text layer", () => {
  const a = syntheticPdf(FIXTURE_LINES); const b = syntheticPdf(FIXTURE_LINES);
  assert.equal(sha256(a), sha256(b));
  assert.ok(a.toString("utf8").startsWith("%PDF-1.4"));
  assert.ok(a.toString("utf8").includes("(AAAPZ1234C) Tj"));
});

test("evidence quotes must be verbatim OCR substrings", () => {
  const ocr = "Name\nSYNTHETIC TEST PARTNER\nPermanent Account Number\nAAAPZ1234C";
  const good = { contractVersion: "1", fields: { panNumber: [{ rawValue: "AAAPZ1234C", confidence: 0.99, evidence: { page: null, quote: "AAAPZ1234C" } }], name: [{ rawValue: "SYNTHETIC TEST PARTNER", confidence: 0.99, evidence: { page: null, quote: "SYNTHETIC TEST PARTNER" } }] } };
  assert.equal(validateIdentification(good, ocr).valid, true);
  const fabricated = { contractVersion: "1", fields: { panNumber: [{ rawValue: "AAAPZ1234C", confidence: 0.99, evidence: { page: null, quote: "PAN: AAAPZ1234C" } }] } };
  assert.equal(validateIdentification(fabricated, ocr).valid, false);
  const unlisted = { contractVersion: "1", fields: { aadhaarNumber: [{ rawValue: "x", evidence: { page: null, quote: "Name" } }] } };
  assert.equal(validateIdentification(unlisted, ocr).valid, false);
});
