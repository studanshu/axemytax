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
import { acquireLock, atomicWriteJson, CONFIG_IDS, FIXTURE_LINES, idempotencyKey, pinnedFor, readJson, sha256, stateLockPath, syntheticPdf } from "./lib/core.mjs";
import { renameSync } from "node:fs";
import { sampleApplication, SLOT } from "./lib/fixture.mjs";
import { clients, configVersion, generation, seed, sequence, stateDir, stateFile } from "./lib/env.mjs";

const lock = acquireLock(stateLockPath(stateDir));
if (!lock.acquired) { console.error("phase0: common state lock held by another starter/resumer/cleanup; exiting"); process.exit(4); }
process.on("exit", () => lock.release());
const existing = readJson(stateFile);
if (existing?.intent && existing.intent.seed === seed && existing.receipts?.runId) {
  console.log(JSON.stringify({ action: "already-started", runId: existing.receipts.runId, documentId: existing.receipts.documentId, note: "run resume-poc.mjs; never re-start under a fresh key" }, null, 2));
  process.exit(0);
}
if (existing?.intent && (existing.receipts?.documentId || existing.receipts?.runId)) {
  // Never overwrite an intent that has receipts: archive it first so the
  // prior run's evidence and recovery path survive a new fixture seed.
  const archived = path.join(stateDir, `state.archived-${existing.intent.seed}-${Date.now()}.json`);
  renameSync(stateFile, archived);
  console.error(`phase0: archived prior state with receipts to ${archived}`);
}

const pinned = pinnedFor(configVersion);
const application = sampleApplication(seed, generation);
const partner = application.partners[0];
const pdf = syntheticPdf(FIXTURE_LINES);
const contentSha256 = sha256(pdf);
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
// Write-ahead: intent is durable before the first network mutation.
lock.assertOwned();
atomicWriteJson(stateFile, state);
atomicWriteJson(path.join(stateDir, "fixture.pdf.json"), { sha256: contentSha256, bytes: pdf.length, note: "synthetic fixture, format-valid, not verified non-existent; text-layer PDF, scanned-image OCR quality unexercised" });

lock.assertOwned(); // fencing validated BEFORE the external mutation
const upload = await consumer.documents.upload(
  { file: pdf, fileName: "axemytax-phase0-synthetic-pan.pdf", mimeType: "application/pdf",
    externalRefType: state.intent.externalRef.type, externalRefId: state.intent.externalRef.id,
    metadata: { phase: "axemytax-phase0", synthetic: true } },
  { idempotencyKey: keys.upload },
);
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
}, { idempotencyKey: keys.start });
state.receipts.runId = started.fullProcessingRunId ?? started.pipelineRunId;
state.receipts.startStatus = started.status;
state.receipts.effectiveProcessing = started.effectiveProcessing ?? null;
lock.assertOwned();
atomicWriteJson(stateFile, state);

console.log(JSON.stringify({
  action: "started-and-exiting", documentId: state.receipts.documentId, runId: state.receipts.runId,
  status: started.status, uploadDeduplicated: state.receipts.uploadDeduplicated,
  generation: binding.generation, sequence: binding.sequence, configVersion,
  note: "classification skipped via declared type; identification is the AI stage exercised, mapping deterministic. Next: node resume-poc.mjs",
}, null, 2));
