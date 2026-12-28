// Regression tests for independent re-review round 4 of PR #7 (2026-12-28).
// Verdict on f4565f8: NOT READY narrowly. Residuals, each reproduced as a
// sequence before the fix:
//  P1-1 cleanup archived both configs at the policy pin (mapping v2 /
//       policy v1 archived mapping@1, pinned mapping@2 stayed published).
//  P1-2 resume replay acceptance judged only runId (absent status +
//       all-wrong effectiveProcessing persisted as started).
//  P1-3 status/result envelope identity unbound (other run/document/org
//       + empty mapping applied a marker, exit 0).
//  P2s: bootstrap created/published org unchecked; acceptance
//       documentTypeVersion carrier absent (scoped, present-judged);
//       isNotFound(tenant_mismatch+404) true; starter other-org
//       already-started exit 0; pocStateErrors receipts-absent /
//       binding-version mismatch / application:{}; slot __proto__
//       fencing lost; adoption garbage status unique; API absence
//       defaults; sameConfigContent expectedOrgId omitted; heartbeat
//       judged only taskId; fake SDK absence agreement; deletedAt
//       ""/false live; cleanup deletedAt any string; seed archive path.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  configDefinitions, decideStarter, idempotencyKey, PINNED, pinnedFor, pocStateErrors, reconcile,
  sameConfigContent, selectExpiredStartRun, selectExternalRefMatch, STAGING_BASE_URL,
  verifyRunEnvelope, verifyStartAcceptance,
} from "../lib/core.mjs";
import { isNotFound } from "../lib/env.mjs";
import { sampleApplication } from "../lib/fixture.mjs";

const pocDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ORG = "document-core-agent-staging";
const effFor = (extra = {}) => ({
  processingPolicyId: "axemytax-phase0-processing", processingPolicyVersion: 1,
  mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1,
  documentTypeId: "pan", ...extra,
});

// ---------- P1-2/P1-3 shared acceptance/envelope identity (unit) ----------
test("R4 acceptance: absent status / wrong pins / wrong document never agree; documentTypeVersion present-judged", () => {
  const ctx = { documentId: "doc-1", pinned: { ...PINNED }, expectedOrgId: ORG };
  const good = { fullProcessingRunId: "run-1", pipelineRunId: "run-1", documentId: "doc-1",
                 status: "awaiting-agent", effectiveProcessing: effFor() };
  assert.equal(verifyStartAcceptance(good, ctx).valid, true);
  // Reviewer replay sequence.
  const wrong = { fullProcessingRunId: "run-1", documentId: "doc-1",
    effectiveProcessing: { processingPolicyId: "WRONG", processingPolicyVersion: 999,
      mappingProfileId: "WRONG", mappingProfileVersion: 999, documentTypeId: "WRONG" } };
  assert.equal(verifyStartAcceptance(wrong, ctx).valid, false);
  const noDoc = { ...good }; delete noDoc.documentId;
  assert.equal(verifyStartAcceptance(noDoc, ctx).valid, false);
  assert.equal(verifyStartAcceptance({ ...good, documentId: "doc_OTHER" }, ctx).valid, false);
  assert.equal(verifyStartAcceptance({ ...good, orgId: "OTHER-ORG" }, ctx).valid, false);
  // documentTypeVersion: no carrier in real eff (staging probe) — absent
  // is scoped, a present carrier must equal the pin.
  assert.equal(verifyStartAcceptance(
    { ...good, effectiveProcessing: effFor({ documentTypeVersion: 2 }) }, ctx).valid, false);
  assert.equal(verifyStartAcceptance(
    { ...good, effectiveProcessing: effFor({ documentTypeVersion: 1 }) }, ctx).valid, true);
});
test("R4 envelope: other run/document/org + empty mapping never applies; required fields resolved", () => {
  const ctx = { runId: "run-1", documentId: "doc-1", pinned: { ...PINNED }, expectedOrgId: ORG };
  const status = { status: "complete", fullProcessingRunId: "run-1", pipelineRunId: "run-1",
                   documentId: "doc-1", effectiveProcessing: effFor() };
  assert.equal(verifyRunEnvelope(status, { ...ctx, kind: "status" }).valid, true);
  assert.equal(verifyRunEnvelope({ ...status, fullProcessingRunId: "run_OTHER" }, { ...ctx, kind: "status" }).valid, false);
  const result = { ...status, mappingResult: { id: "map-1", orgId: ORG,
    profileId: "axemytax-phase0-pan-to-partner", profileVersion: 1,
    output: { partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER" } } } };
  assert.equal(verifyRunEnvelope(result, { ...ctx, kind: "result" }).valid, true);
  const reviewer = { ...result, fullProcessingRunId: "run_OTHER", pipelineRunId: "run_OTHER",
    documentId: "doc_OTHER",
    mappingResult: { ...result.mappingResult, orgId: "OTHER-ORG", output: {} } };
  assert.equal(verifyRunEnvelope(reviewer, { ...ctx, kind: "result" }).valid, false);
  const empty = { ...result, mappingResult: { ...result.mappingResult, output: {} } };
  assert.equal(verifyRunEnvelope(empty, { ...ctx, kind: "result" }).valid, false);
  const nullRequired = { ...result, mappingResult: { ...result.mappingResult,
    output: { partner: { panNumber: null, name: "SYNTHETIC TEST PARTNER" } } } };
  assert.equal(verifyRunEnvelope(nullRequired, { ...ctx, kind: "result" }).valid, false);
  assert.equal(verifyRunEnvelope({ ...result, orgId: "OTHER-ORG" }, { ...ctx, kind: "result" }).valid, false);
});

// ---------- P2 unit class ----------
test("R4 isNotFound: tenant_mismatch with 404 is authorization, never absence", () => {
  assert.equal(isNotFound({ status: 404, code: "tenant_mismatch" }), false);
  assert.equal(isNotFound({ status: 404, code: "not_found" }), true);
  assert.equal(isNotFound({ status: 404 }), true);
  assert.equal(isNotFound({ code: "not_found" }), false); // round 5: 404 AND code-compatible
  assert.equal(isNotFound({ status: 403, code: "forbidden" }), false);
  assert.equal(isNotFound(null), false);
});
test("R4 starter: other-org intent fails closed, never already-started", () => {
  const app = sampleApplication("script-test", 1);
  const binding = { applicationId: app.applicationId, partnerId: app.partners[0].partnerId,
                 slot: "partner-pan", generation: 1, sequence: 1, mappingProfileVersion: 1,
                 baseRevisions: { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 } };
  const existing = {
    intent: { seed: "script-test", orgId: "OTHER-ORG", binding,
      pinned: pinnedFor(1), contentSha256: "a".repeat(64), sdkVersion: "0.18.0",
      baseUrl: STAGING_BASE_URL,
      externalRef: { type: "axemytax-phase0-application",
                     id: `${app.applicationId}:${app.partners[0].partnerId}:partner-pan:g1:s1` },
      keys: { upload: idempotencyKey({ operation: "upload", seed: "script-test", ...binding, contentSha256: "a".repeat(64), pinned: pinnedFor(1) }),
              start: idempotencyKey({ operation: "start", seed: "script-test", ...binding, contentSha256: "a".repeat(64), pinned: pinnedFor(1) }) },
      writtenAt: new Date().toISOString() },
    application: app,
    receipts: { documentId: "doc-1", runId: "run-1" }, appliedMarker: null,
  };
  const request = { seed: "script-test", generation: 1, sequence: 1, pinned: pinnedFor(1),
    contentSha256: "a".repeat(64), orgId: ORG, applicationId: app.applicationId,
    partnerId: app.partners[0].partnerId, slot: "partner-pan" };
  assert.equal(decideStarter(existing, request).action, "existing-intent-unresolved");
  assert.equal(decideStarter({ ...existing, intent: { ...existing.intent, orgId: ORG } }, request).action,
    "already-started");
  assert.throws(() => decideStarter(null, { seed: "s" }), TypeError);
});
test("R4 pocStateErrors: receipts absent / binding version mismatch / application:{} are corrupt", () => {
  const app = sampleApplication("s", 1);
  const good = {
    intent: { seed: "s", orgId: ORG, contentSha256: "a".repeat(64), pinned: { ...PINNED },
      baseUrl: STAGING_BASE_URL, sdkVersion: "0.18.0",
      externalRef: { type: "axemytax-phase0-application",
                     id: `${app.applicationId}:${app.partners[0].partnerId}:partner-pan:g1:s1` },
      keys: { upload: idempotencyKey({ operation: "upload", seed: "s", applicationId: app.applicationId, partnerId: app.partners[0].partnerId, slot: "partner-pan", generation: 1, sequence: 1, contentSha256: "a".repeat(64), pinned: PINNED }),
              start: idempotencyKey({ operation: "start", seed: "s", applicationId: app.applicationId, partnerId: app.partners[0].partnerId, slot: "partner-pan", generation: 1, sequence: 1, contentSha256: "a".repeat(64), pinned: PINNED }) },
      binding: { applicationId: app.applicationId, partnerId: app.partners[0].partnerId,
                 slot: "partner-pan", generation: 1, sequence: 1, mappingProfileVersion: 1,
                 baseRevisions: { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 } },
      writtenAt: new Date().toISOString() },
    application: app, receipts: {}, appliedMarker: null,
  };
  assert.deepEqual(pocStateErrors(good), []);
  for (const mutate of [
    (s) => { delete s.receipts; },
    (s) => { s.intent.binding.mappingProfileVersion = 99; },
    (s) => { s.application = {}; },
    (s) => { s.intent.externalRef.id = "someone-else:partner-pan:g1:s1"; },
    (s) => { delete s.intent.binding.baseRevisions.name; },
    (s) => { s.receipts = { documentId: "d", effectiveProcessing: effFor({ mappingProfileVersion: 99 }) }; },
  ]) {
    const corrupt = structuredClone(good); mutate(corrupt);
    assert.ok(pocStateErrors(corrupt).length > 0);
  }
});
test("R4 slot __proto__: fencing persists through JSON and fences stale sequence", () => {
  const app = sampleApplication("phase0-001", 1);
  const binding = { applicationId: app.applicationId, partnerId: app.partners[0].partnerId,
    slot: "__proto__", generation: 1, documentId: "doc-1", runId: "run-1", sequence: 2,
    mappingProfileVersion: 1, baseRevisions: { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 } };
  const output = { partner: { panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER" } };
  const applied = reconcile(app, binding, output);
  assert.equal(applied.outcome, "applied");
  const roundTripped = JSON.parse(JSON.stringify(applied.application));
  assert.ok(Object.hasOwn(roundTripped.partners[0].slotState, "__proto__"));
  const stale = reconcile(roundTripped, { ...binding, runId: "run-2", sequence: 1 }, output);
  assert.equal(stale.outcome, "quarantined");
  assert.equal(stale.reason, "stale-run-sequence");
});
test("R4 adoption garbage status never unique; absence defaults removed; sameConfigContent org required", () => {
  const run = { id: "run-1", documentId: "doc-1", orgId: ORG, status: "garbage-status",
    declaredDocumentTypeId: "pan",
    typeResolution: { status: "declared", documentTypeId: "pan", documentTypeVersion: 1 },
    createdAt: new Date(Date.now() + 1000).toISOString(), effectiveProcessing: effFor() };
  const ctx = { pinned: { ...PINNED }, documentId: "doc-1", expectedOrgId: ORG,
                intentWrittenAt: new Date().toISOString() };
  assert.equal(selectExpiredStartRun([run], ctx).outcome, "not-found");
  assert.equal(selectExpiredStartRun([{ ...run, status: "awaiting-agent" }], ctx).outcome, "unique");
  assert.throws(() => pinnedFor(), TypeError);
  assert.throws(() => configDefinitions(), TypeError);
  assert.throws(() => sampleApplication(), TypeError);
  assert.throws(() => sampleApplication("../evil", 1), TypeError);
  assert.throws(() => sameConfigContent("mappingProfiles", { id: "m" }, { id: "m", orgId: "OTHER" }), TypeError);
});
test("R4 deletedAt: empty/false stamps are not live", () => {
  const ref = { type: "t", id: "x" };
  for (const deletedAt of ["", false, "garbage", "2026-01-01T00:00:00.000Z"]) {
    assert.equal(selectExternalRefMatch(
      [{ id: "d1", externalRef: ref, deletedAt }], ref).outcome, "not-found", String(deletedAt));
  }
  assert.equal(selectExternalRefMatch([{ id: "d1", externalRef: ref, deletedAt: null }], ref).outcome, "unique");
  assert.equal(selectExternalRefMatch([{ id: "d1", externalRef: ref }], ref).outcome, "unique");
});

// ---------- Script-level sequences ----------
const fakeSdk = path.join(pocDir, "test/fixtures/fake-sdk/index.js");
function scriptEnv(dir, extra = {}) {
  return {
    ...process.env,
    PHASE0_STATE_DIR: path.join(dir, ".local"),
    PHASE0_FIXTURE_SEED: "script-test",
    DOCUMENT_CORE_SDK_PATH: fakeSdk,
    DOCUMENT_CORE_BASE_URL: STAGING_BASE_URL,
    DOCUMENT_CORE_ORG_ADMIN_API_KEY: "fake-admin",
    DOCUMENT_CORE_CONSUMER_API_KEY: "fake-consumer",
    DOCUMENT_CORE_WORKER_CREDENTIAL: "fake-worker",
    FAKE_DC_STATE: path.join(dir, "fake-dc.json"),
    FAKE_POLL_LOG: path.join(dir, "poll.log"),
    PHASE0_POLL_SCRIPT: path.join(pocDir, "test/fixtures/fake-poll.mjs"),
    ...extra,
  };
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
const fakeState = (dir) => { try { return JSON.parse(readFileSync(path.join(dir, "fake-dc.json"), "utf8")); } catch { return { calls: [], documents: [], runs: [], config: {} }; } };
const pocState = (dir) => JSON.parse(readFileSync(path.join(dir, ".local/state.json"), "utf8"));
const seedFake = (dir, fake) => writeFileSync(path.join(dir, "fake-dc.json"), JSON.stringify(fake));
const mutations = (dir) => fakeState(dir).calls.filter((c) =>
  ["documents.upload", "fullProcessing.start", "documents.delete"].includes(c.method)
  || /\.(create|publish|archive)$/.test(c.method));
async function startedDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const started = await runScript("run-poc.mjs", scriptEnv(dir));
  assert.equal(started.code, 0, started.stdout + started.stderr);
  return dir;
}
function seedState(dir, state, fake) {
  mkdirSync(path.join(dir, ".local"), { recursive: true });
  writeFileSync(path.join(dir, ".local/state.json"), JSON.stringify(state));
  if (fake) seedFake(dir, fake);
}
function stateFor({ pinned, mappingProfileVersion, orgId = ORG } = {}) {
  const app = sampleApplication("script-test", 1);
  const binding = { applicationId: app.applicationId, partnerId: app.partners[0].partnerId,
                 slot: "partner-pan", generation: 1, sequence: 1, mappingProfileVersion,
                 baseRevisions: { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 } };
  return {
    intent: { seed: "script-test", orgId, contentSha256: "a".repeat(64), pinned,
      baseUrl: STAGING_BASE_URL, sdkVersion: "0.18.0",
      externalRef: { type: "axemytax-phase0-application",
                     id: `${app.applicationId}:${app.partners[0].partnerId}:partner-pan:g1:s1` },
      keys: { upload: idempotencyKey({ operation: "upload", seed: "script-test", ...binding, contentSha256: "a".repeat(64), pinned }),
              start: idempotencyKey({ operation: "start", seed: "script-test", ...binding, contentSha256: "a".repeat(64), pinned }) },
      binding,
      writtenAt: new Date().toISOString() },
    application: app,
    receipts: { documentId: "doc_fake_1", runId: "run_fake_1", startStatus: "awaiting-agent",
      effectiveProcessing: { processingPolicyId: "axemytax-phase0-processing",
        processingPolicyVersion: pinned.processingPolicyVersion,
        mappingProfileId: "axemytax-phase0-pan-to-partner",
        mappingProfileVersion: pinned.mappingProfileVersion, documentTypeId: "pan" } },
    appliedMarker: null,
  };
}

test("script R4 P1-1 cleanup archives each config at its own pin", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r4-clean-pins-"));
  // Reviewer sequence: mapping pinned v2, policy pinned v1.
  seedState(dir,
    stateFor({ pinned: { documentTypeId: "pan", documentTypeVersion: 1, mappingProfileVersion: 2, processingPolicyVersion: 1 },
               mappingProfileVersion: 2 }),
    { calls: [], runs: [], documents: [{ id: "doc_fake_1", orgId: ORG }],
      config: {
        "processingPolicies:axemytax-phase0-processing@1": { id: "axemytax-phase0-processing", version: 1, status: "published", orgId: ORG },
        "mappingProfiles:axemytax-phase0-pan-to-partner@1": { id: "axemytax-phase0-pan-to-partner", version: 1, status: "published", orgId: ORG },
        "mappingProfiles:axemytax-phase0-pan-to-partner@2": { id: "axemytax-phase0-pan-to-partner", version: 2, status: "published", orgId: ORG },
      } });
  const cleanup = await runScript("cleanup.mjs", scriptEnv(dir));
  assert.equal(cleanup.code, 0, cleanup.stdout + cleanup.stderr);
  const config = fakeState(dir).config;
  assert.equal(config["mappingProfiles:axemytax-phase0-pan-to-partner@2"].status, "archived");
  assert.equal(config["mappingProfiles:axemytax-phase0-pan-to-partner@1"].status, "published"); // not the pinned one
  assert.equal(config["processingPolicies:axemytax-phase0-processing@1"].status, "archived");
  const archives = fakeState(dir).calls.filter((c) => c.method.endsWith(".archive"));
  assert.deepEqual(archives.map((c) => `${c.method}@${c.version}`).sort(),
    ["mappingProfiles.archive@2", "processingPolicies.archive@1"]);
});
test("script R4 cleanup garbage deletedAt / archive org mismatch are leftovers, non-zero", async () => {
  const dir1 = await startedDir("phase0-r4-clean-del-");
  const garbage = await runScript("cleanup.mjs", scriptEnv(dir1, { FAKE_DC_DELETED_AT: "not-a-date" }));
  assert.equal(garbage.code, 1, garbage.stdout + garbage.stderr);
  const dir2 = mkdtempSync(path.join(tmpdir(), "phase0-r4-clean-org-"));
  seedState(dir2, stateFor({ pinned: { ...PINNED }, mappingProfileVersion: 1 }),
    { calls: [], runs: [], documents: [{ id: "doc_fake_1", orgId: ORG }],
      config: {
        "processingPolicies:axemytax-phase0-processing@1": { id: "axemytax-phase0-processing", version: 1, status: "published", orgId: "OTHER-ORG" },
        "mappingProfiles:axemytax-phase0-pan-to-partner@1": { id: "axemytax-phase0-pan-to-partner", version: 1, status: "published", orgId: ORG },
      } });
  const orgCleanup = await runScript("cleanup.mjs", scriptEnv(dir2));
  assert.equal(orgCleanup.code, 1, orgCleanup.stdout + orgCleanup.stderr);
});
test("script R4 P1-2 replay acceptance with absent status + wrong pins never persists started", async () => {
  const dir = await startedDir("phase0-r4-replay-");
  const state = pocState(dir);
  delete state.receipts.runId; delete state.receipts.startStatus; delete state.receipts.effectiveProcessing;
  writeFileSync(path.join(dir, ".local/state.json"), JSON.stringify(state));
  const resumed = await runScript("resume-poc.mjs", scriptEnv(dir, { FAKE_DC_START_WRONG_EFF: "1" }));
  assert.equal(resumed.code, 5, resumed.stdout + resumed.stderr);
  assert.equal(pocState(dir).receipts.runId, undefined);
  // Same-key replay with a valid acceptance recovers the same run.
  const recovered = await runScript("resume-poc.mjs", scriptEnv(dir));
  assert.equal(recovered.code, 3, recovered.stdout + recovered.stderr);
  assert.ok(pocState(dir).receipts.runId);
});
test("script R4 P1-3 other-identity result / empty mapping / other-run status never apply", async () => {
  const dir1 = await startedDir("phase0-r4-result-other-");
  const other = await runScript("resume-poc.mjs",
    scriptEnv(dir1, { FAKE_DC_STATUS: "complete", FAKE_DC_RESULT_OTHER_IDENTITY: "1" }));
  assert.equal(other.code, 8, other.stdout + other.stderr);
  assert.equal(pocState(dir1).appliedMarker, null);
  const dir2 = await startedDir("phase0-r4-result-empty-");
  const empty = await runScript("resume-poc.mjs",
    scriptEnv(dir2, { FAKE_DC_STATUS: "complete", FAKE_DC_RESULT_EMPTY_MAPPING: "1" }));
  assert.equal(empty.code, 8, empty.stdout + empty.stderr);
  assert.equal(pocState(dir2).appliedMarker, null);
  const dir3 = await startedDir("phase0-r4-status-other-");
  const statusOther = await runScript("resume-poc.mjs", scriptEnv(dir3, { FAKE_DC_STATUS_OTHER_RUN: "1" }));
  assert.equal(statusOther.code, 11, statusOther.stdout + statusOther.stderr);
  // Valid complete envelope applies exactly once.
  const applied = await runScript("resume-poc.mjs", scriptEnv(dir3, { FAKE_DC_STATUS: "complete" }));
  assert.equal(applied.code, 0, applied.stdout + applied.stderr);
  assert.ok(pocState(dir3).appliedMarker);
});
test("script R4 bootstrap created/published without org identity fails closed", async () => {
  const dir1 = mkdtempSync(path.join(tmpdir(), "phase0-r4-boot-create-"));
  mkdirSync(path.join(dir1, ".local"), { recursive: true });
  const create = await runScript("bootstrap-config.mjs", scriptEnv(dir1, { FAKE_DC_CREATE_NO_ORG: "1" }));
  assert.notEqual(create.code, 0, create.stdout + create.stderr);
  assert.equal(fakeState(dir1).calls.filter((c) => c.method.endsWith(".publish")).length, 0);
  const dir2 = mkdtempSync(path.join(tmpdir(), "phase0-r4-boot-publish-"));
  mkdirSync(path.join(dir2, ".local"), { recursive: true });
  const publish = await runScript("bootstrap-config.mjs", scriptEnv(dir2, { FAKE_DC_PUBLISH_NO_ORG: "1" }));
  assert.notEqual(publish.code, 0, publish.stdout + publish.stderr);
  assert.equal(existsSync(path.join(dir2, ".local/bootstrap-evidence.json")), false);
});
test("script R4 starter over other-org intent: fail closed, zero uploads", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r4-starter-org-"));
  seedState(dir, stateFor({ pinned: { ...PINNED }, mappingProfileVersion: 1, orgId: "OTHER-ORG" }),
    { calls: [], runs: [], documents: [], config: {} });
  const starter = await runScript("run-poc.mjs", scriptEnv(dir));
  assert.equal(starter.code, 5, starter.stdout + starter.stderr);
  assert.equal(mutations(dir).length, 0);
});
test("script R4 traversal seed refused before any mutation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r4-seed-"));
  const starter = await runScript("run-poc.mjs", scriptEnv(dir, { PHASE0_FIXTURE_SEED: "../evil" }));
  assert.notEqual(starter.code, 0, starter.stdout + starter.stderr);
  assert.equal(mutations(dir).length, 0);
});
test("script R4 heartbeat: unseeded server token never completes (fake absence agreement removed)", async () => {
  const dir = await startedDir("phase0-r4-heartbeat-");
  const state = pocState(dir);
  const lease = new Date(Date.now() + 300_000).toISOString();
  const ocr = "Name\nSYNTHETIC TEST PARTNER\nPermanent Account Number\nAAAPZ1234C";
  const packet = { taskId: "task_fake_1", orgId: ORG, pipelineRunId: state.receipts.runId,
    stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
    inputFingerprint: "fp-1", leaseExpiresAt: lease,
    pinnedVersions: { documentType: { id: "pan", version: 1 } },
    document: { id: state.receipts.documentId, type: "pan" },
    input: { extractedText: ocr, document: { documentId: state.receipts.documentId } } };
  writeFileSync(path.join(dir, ".local/claim.json"), JSON.stringify([{
    taskId: "task_fake_1", orgId: ORG, pipelineRunId: state.receipts.runId,
    stageId: "stage-1", stageType: "information-identification", contractVersion: "1",
    claimId: "claim-1", leaseExpiresAt: lease, fencingToken: "fence-1", inputFingerprint: "fp-1",
    packet }]));
  writeFileSync(path.join(dir, ".local/result.json"), JSON.stringify({
    fencingToken: "fence-1", inputFingerprint: "fp-1", contractVersion: "1",
    output: { contractVersion: "1", fields: {
      panNumber: [{ rawValue: "AAAPZ1234C", confidence: 0.99, evidence: { page: null, quote: "AAAPZ1234C" } }],
      name: [{ rawValue: "SYNTHETIC TEST PARTNER", confidence: 0.99, evidence: { page: null, quote: "SYNTHETIC TEST PARTNER" } }] } } }));
  const fake = fakeState(dir);
  fake.serverPacket = packet; // packet identity matches; token unseeded server-side
  seedFake(dir, fake);
  const completed = await runScript("complete-identification.mjs", scriptEnv(dir));
  assert.notEqual(completed.code, 0, completed.stdout + completed.stderr);
  assert.match(completed.stderr, /fencing heartbeat rejected/);
  assert.equal(existsSync(path.join(dir, "poll.log")), false);
});
test("R4 fake SDK: unknown run status/result not-found; unseeded packet has no defaults", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "phase0-r4-fake-"));
  process.env.FAKE_DC_STATE = path.join(dir, "fake-dc.json");
  writeFileSync(process.env.FAKE_DC_STATE, JSON.stringify({ calls: [], documents: [], runs: [], config: {} }));
  const fake = await import("./fixtures/fake-sdk/index.js");
  const consumer = new fake.ConsumerClient();
  await assert.rejects(() => consumer.fullProcessing.status("run_nope"), /not found/);
  await assert.rejects(() => consumer.fullProcessing.result("run_nope"), /not found/);
  const agent = new fake.AgentClient();
  assert.deepEqual(await agent.getTask("task_nope"), {});
  await assert.rejects(() => agent.heartbeat({ taskId: "t", fencingToken: "any" }, 1000), /lease lost/);
});
