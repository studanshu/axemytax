#!/usr/bin/env node
// Start the POC run and EXIT. Durability protocol:
//   1. persist write-ahead intent (deterministic idempotency keys bound to
//      generation+sequence, per-field baseRevisions, authenticated org,
//      binding, fixture) BEFORE any network mutation;
//   2. upload synthetic PDF (externalRef carries generation+sequence);
//   3. persist receipt (documentId);
//   4. fullProcessing.start (declared pan, explicit mapping profile+version
//      + policy pin, namespaced start key — never force);
//   5. persist receipt (runId, new-vs-deduped) and exit.
// One common lock (state.lock) covers starter/resumer/cleanup/bootstrap/
// completion; ownership is asserted before every external mutation.
// Resume is a separate process: resume-poc.mjs. Crash points: README.
import { execSync } from "node:child_process";
import path from "node:path";
import { acquireLock, atomicWriteJson, CONFIG_IDS, decideStarter, FIXTURE_LINES, idempotencyKey, isNonEmptyString, isPlainObject, pinnedFor, pocStateErrors, presentEqual, readStateFile, sha256, stateLockPath, syntheticPdf } from "./lib/core.mjs";
import { renameSync } from "node:fs";
import { sampleApplication, SLOT } from "./lib/fixture.mjs";
import { clients, configVersion, generation, REQUEST_TIMEOUT_MS, seed, sequence, stateDir, stateFile } from "./lib/env.mjs";

const lock = acquireLock(stateLockPath(stateDir));
if (!lock.acquired) { console.error("phase0: common state lock held by another starter/resumer/cleanup; exiting"); process.exit(4); }
process.on("exit", () => lock.release());
lock.startHeartbeat();
// Absent state file = fresh start. A PRESENT state file that is corrupt
// or intent-less is never "fresh": overwriting it could blind-duplicate
// a committed upload whose intent was damaged.
const { exists: stateExists, value: existingState } = readStateFile(stateFile);
if (stateExists) {
  const errors = pocStateErrors(existingState);
  if (errors.length) {
    console.error(JSON.stringify({ action: "corrupt-existing-state", stateErrors: errors }, null, 2));
    console.error("phase0: existing state file is corrupt/incomplete; refusing to overwrite — manual reconciliation required");
    process.exit(5);
  }
}
const existing = stateExists ? existingState : null;
// Retention-aware starter (same rule as the resumer): an existing intent
// in ANY receipts state is never overwritten while unresolved. The
// previous archive-only-if-receipts rule blindly re-uploaded over an
// expired no-receipt intent whose upload had committed server-side.
const pinned = pinnedFor(configVersion);
const fixturePdf = syntheticPdf(FIXTURE_LINES);
const fixtureHash = sha256(fixturePdf);
const decision = decideStarter(existing, { seed, generation, sequence, pinned, contentSha256: fixtureHash });
if (decision.action === "already-started" || decision.action === "already-applied") {
  console.log(JSON.stringify({ action: decision.action, runId: existing.receipts?.runId, documentId: existing.receipts?.documentId,
    note: decision.action === "already-applied"
      ? "already applied; intentional reprocessing needs a new PHASE0_SEQUENCE/generation/seed"
      : "run resume-poc.mjs; never re-start under a fresh key" }, null, 2));
  process.exit(0);
}
if (decision.action === "recover-existing-intent" || decision.action === "existing-intent-unresolved") {
  console.error(JSON.stringify({ action: decision.action, resumeAction: decision.resumeAction ?? null, note: decision.note }, null, 2));
  process.exit(5);
}
if (decision.action === "archive-and-fresh") {
  // Prior run applied; archive its evidence before intentional reprocessing.
  const archived = path.join(stateDir, `state.archived-${existing.intent.seed}-g${existing.intent.binding?.generation}-s${existing.intent.binding?.sequence}-${Date.now()}.json`);
  lock.assertOwned();
  renameSync(stateFile, archived);
  console.error(`phase0: archived applied prior state to ${archived}`);
}

const application = sampleApplication(seed, generation);
const partner = application.partners[0];
const pdf = fixturePdf;
const contentSha256 = fixtureHash;
const binding = {
  applicationId: application.applicationId, partnerId: partner.partnerId, slot: SLOT,
  generation: partner.generation, sequence,
  // Per-field revision snapshots — never a max across fields.
  baseRevisions: Object.fromEntries(Object.entries(partner.fields).map(([field, record]) => [field, record.revision])),
  mappingProfileVersion: pinned.mappingProfileVersion,
};
const keys = {
  upload: idempotencyKey({ operation: "upload", seed, ...binding, contentSha256, pinned }),
  start: idempotencyKey({ operation: "start", seed, ...binding, contentSha256, pinned }),
};
const { consumer, sdkVersion, baseUrl, authenticatedOrgId } = await clients();
let documentCoreCommit = "unknown";
try { documentCoreCommit = execSync("git -C ~/workspace/document-core rev-parse --short HEAD", { encoding: "utf8" }).trim(); } catch { /* evidence only */ }

const state = {
  intent: {
    seed, binding, keys, contentSha256, pinned, orgId: authenticatedOrgId,
    externalRef: {
      type: "axemytax-phase0-application",
      id: `${application.applicationId}:${partner.partnerId}:${SLOT}:g${binding.generation}:s${binding.sequence}`,
    },
    sdkVersion, documentCoreCommit, baseUrl, writtenAt: new Date().toISOString(),
  },
  application, receipts: {}, appliedMarker: null,
};
// Write-ahead: intent is durable before the first network MUTATION.
// (Read-only credential/org verification in clients() precedes it; no
// external write happens before this commit.)
lock.assertOwned();
atomicWriteJson(stateFile, state);
lock.assertOwned();
atomicWriteJson(path.join(stateDir, "fixture.pdf.json"), { sha256: contentSha256, bytes: pdf.length, note: "synthetic fixture, format-valid, not verified non-existent; text-layer PDF, scanned-image OCR quality unexercised" });

lock.assertOwned(); // fencing validated BEFORE the external mutation
const upload = await consumer.documents.upload(
  { file: pdf, fileName: "axemytax-phase0-synthetic-pan.pdf", mimeType: "application/pdf",
    externalRefType: state.intent.externalRef.type, externalRefId: state.intent.externalRef.id,
    metadata: { phase: "axemytax-phase0", synthetic: true } },
  { idempotencyKey: keys.upload, timeoutMs: REQUEST_TIMEOUT_MS },
);
// Absent org/id on the upload receipt never agrees: the document must
// be positively stamped with the authenticated org before we proceed.
if (!isNonEmptyString(upload?.document?.id) || !presentEqual(upload.document.orgId, authenticatedOrgId)) {
  throw new Error(`upload receipt missing document id or org stamp (org ${upload?.document?.orgId ?? null}, expected ${authenticatedOrgId}); refusing to continue`);
}
state.receipts.documentId = upload.document.id;
state.receipts.uploadDeduplicated = upload.deduplicated ?? null;
lock.assertOwned();
atomicWriteJson(stateFile, state);

lock.assertOwned();
const started = await consumer.fullProcessing.start(upload.document.id, {
  declaredDocumentTypeId: pinned.documentTypeId,
  mappingProfileId: CONFIG_IDS.mappingProfileId,
  mappingProfileVersion: pinned.mappingProfileVersion,
  processingPolicyId: CONFIG_IDS.processingPolicyId,
  processingPolicyVersion: pinned.processingPolicyVersion,
  // force deliberately absent: never implicit force.
}, { idempotencyKey: keys.start, timeoutMs: REQUEST_TIMEOUT_MS });
const startedRunId = started?.fullProcessingRunId ?? started?.pipelineRunId;
if (!isNonEmptyString(startedRunId) || !isNonEmptyString(started?.status)) {
  // A start acceptance without a run id/status is outcome-unknown, not
  // success: state keeps the documentId receipt and resume reconciles
  // by same-key replay / run lookup. Never persist an absent runId as
  // a started run.
  throw new Error("start acceptance missing runId/status; outcome-unknown — run resume-poc.mjs (same-key replay/lookup), never a fresh key");
}
if (started.fullProcessingRunId !== undefined && started.pipelineRunId !== undefined
    && started.fullProcessingRunId !== started.pipelineRunId) {
  throw new Error("start acceptance carries conflicting run id fields; outcome-unknown — manual reconciliation");
}
const eff = started.effectiveProcessing;
if (!isPlainObject(eff)
    || !presentEqual(eff.processingPolicyId, CONFIG_IDS.processingPolicyId)
    || !presentEqual(eff.processingPolicyVersion, pinned.processingPolicyVersion)
    || !presentEqual(eff.mappingProfileId, CONFIG_IDS.mappingProfileId)
    || !presentEqual(eff.mappingProfileVersion, pinned.mappingProfileVersion)
    || !presentEqual(eff.documentTypeId, pinned.documentTypeId)) {
  throw new Error("start acceptance effectiveProcessing absent or pin-mismatched; outcome-unknown — run resume-poc.mjs, never a fresh key");
}
state.receipts.runId = startedRunId;
state.receipts.startStatus = started.status;
state.receipts.effectiveProcessing = eff;
lock.assertOwned();
atomicWriteJson(stateFile, state);

console.log(JSON.stringify({
  action: "started-and-exiting", documentId: state.receipts.documentId, runId: state.receipts.runId,
  status: started.status, uploadDeduplicated: state.receipts.uploadDeduplicated,
  generation: binding.generation, sequence: binding.sequence, configVersion,
  note: "classification skipped via declared type; identification is the AI stage exercised, mapping deterministic. Next: node resume-poc.mjs",
}, null, 2));
