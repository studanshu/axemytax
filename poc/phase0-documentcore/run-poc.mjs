#!/usr/bin/env node
// Start the POC run and EXIT. Durability protocol:
//   1. persist write-ahead intent (deterministic idempotency keys, binding,
//      fixture) BEFORE any network call;
//   2. upload synthetic PDF (externalRef opaque, namespaced upload key);
//   3. persist receipt (documentId);
//   4. fullProcessing.start (declared pan, explicit mapping profile+version
//      + policy pin, namespaced start key — never force);
//   5. persist receipt (runId, new-vs-deduped) and exit.
// Resume is a separate process: resume-poc.mjs. Crash points: README.
import { execSync } from "node:child_process";
import path from "node:path";
import { acquireLock, atomicWriteJson, CONFIG_IDS, FIXTURE_LINES, idempotencyKey, PINNED, readJson, sha256, syntheticPdf } from "./lib/core.mjs";
import { renameSync } from "node:fs";
import { sampleApplication, SLOT } from "./lib/fixture.mjs";
import { clients, seed, stateDir, stateFile } from "./lib/env.mjs";

const lock = acquireLock(path.join(stateDir, "run.lock"));
if (!lock.acquired) { console.error("phase0: another starter holds the lock; exiting"); process.exit(4); }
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

const application = sampleApplication(seed);
const partner = application.partners[0];
const pdf = syntheticPdf(FIXTURE_LINES);
const contentSha256 = sha256(pdf);
const binding = {
  applicationId: application.applicationId, partnerId: partner.partnerId, slot: SLOT,
  generation: partner.generation, sequence: 1,
  baseRevision: Math.max(...Object.values(partner.fields).map((f) => f.revision)),
};
const keys = {
  upload: idempotencyKey({ operation: "upload", seed, ...binding, contentSha256 }),
  start: idempotencyKey({ operation: "start", seed, ...binding, contentSha256 }),
};
const { consumer, sdkVersion, baseUrl } = await clients();
let documentCoreCommit = "unknown";
try { documentCoreCommit = execSync("git -C ~/workspace/document-core rev-parse --short HEAD", { encoding: "utf8" }).trim(); } catch { /* evidence only */ }

const state = {
  intent: {
    seed, binding, keys, contentSha256, pinned: PINNED,
    externalRef: { type: "axemytax-phase0-application", id: `${application.applicationId}:${partner.partnerId}:${SLOT}` },
    sdkVersion, documentCoreCommit, baseUrl, writtenAt: new Date().toISOString(),
  },
  application, receipts: {}, appliedMarker: null,
};
// Write-ahead: intent is durable before the first network call.
atomicWriteJson(stateFile, state);
atomicWriteJson(path.join(stateDir, "fixture.pdf.json"), { sha256: contentSha256, bytes: pdf.length, note: "synthetic fixture, format-valid, not verified non-existent; text-layer PDF, scanned-image OCR quality unexercised" });

const upload = await consumer.documents.upload(
  { file: pdf, fileName: "axemytax-phase0-synthetic-pan.pdf", mimeType: "application/pdf",
    externalRefType: state.intent.externalRef.type, externalRefId: state.intent.externalRef.id,
    metadata: { phase: "axemytax-phase0", synthetic: true } },
  { idempotencyKey: keys.upload },
);
state.receipts.documentId = upload.document.id;
state.receipts.uploadDeduplicated = upload.deduplicated ?? null;
atomicWriteJson(stateFile, state);

const started = await consumer.fullProcessing.start(upload.document.id, {
  declaredDocumentTypeId: PINNED.documentTypeId,
  mappingProfileId: CONFIG_IDS.mappingProfileId,
  mappingProfileVersion: PINNED.mappingProfileVersion,
  processingPolicyId: CONFIG_IDS.processingPolicyId,
  processingPolicyVersion: PINNED.processingPolicyVersion,
  // force deliberately absent: never implicit force.
}, { idempotencyKey: keys.start });
state.receipts.runId = started.fullProcessingRunId ?? started.pipelineRunId;
state.receipts.startStatus = started.status;
state.receipts.effectiveProcessing = started.effectiveProcessing ?? null;
atomicWriteJson(stateFile, state);

console.log(JSON.stringify({
  action: "started-and-exiting", documentId: state.receipts.documentId, runId: state.receipts.runId,
  status: started.status, uploadDeduplicated: state.receipts.uploadDeduplicated,
  note: "classification skipped via declared type; identification is the AI stage exercised, mapping deterministic. Next: node resume-poc.mjs",
}, null, 2));
