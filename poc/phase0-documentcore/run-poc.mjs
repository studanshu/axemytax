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
import { acquireLock, atomicWriteJson, CONFIG_IDS, decideStarter, documentCarrierErrors, EXTERNAL_REF_TYPE, FIXTURE_LINES, idempotencyKey, identityContextErrors, isNonEmptyString, pinnedFor, pocStateErrors, presentEqual, readStateFile, sha256, stateLockPath, syntheticPdf, verifyStartAcceptance } from "./lib/core.mjs";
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
// Authenticated org is read back BEFORE the starter decision (read-only):
// already-started/applied must never be reported across orgs with zero
// network verification (round 4).
const { consumer, sdkVersion, baseUrl, authenticatedOrgId } = await clients();
const application = sampleApplication(seed, generation);
const partner = application.partners[0];
const decision = decideStarter(existing, {
  seed, generation, sequence, pinned, contentSha256: fixtureHash,
  orgId: authenticatedOrgId, baseUrl, applicationId: application.applicationId,
  partnerId: partner.partnerId, slot: SLOT,
  allowNonStaging: process.env.PHASE0_ALLOW_NON_STAGING === "1",
});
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
let documentCoreCommit = "unknown";
try { documentCoreCommit = execSync("git -C ~/workspace/document-core rev-parse --short HEAD", { encoding: "utf8" }).trim(); } catch { /* evidence only */ }

const state = {
  intent: {
    seed, binding, keys, contentSha256, pinned, orgId: authenticatedOrgId,
    externalRef: {
      type: EXTERNAL_REF_TYPE,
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
    documentTypeId: pinned.documentTypeId,
    externalRefType: state.intent.externalRef.type, externalRefId: state.intent.externalRef.id,
    metadata: { phase: "axemytax-phase0", synthetic: true } },
  { idempotencyKey: keys.upload, timeoutMs: REQUEST_TIMEOUT_MS },
);
// Absent org/id/externalRef on the upload receipt never agrees: the
// document must be positively stamped with the authenticated org and
// THIS operation's externalRef before we proceed. A present type must
// be the pinned document type and a present deletedAt stamp means the
// receipt names a deleted document (round 5 P2-5: type aadhaar /
// deletedAt garbage / no externalRef all exited 0).
const uploadDoc = upload?.document;
// Full document coherence (round 7 P2-4): every present carrier on the
// receipt document (tenant/application/slot/status/declared/version/
// externalRef extra keys) and on the upload wrapper is judged, not a
// subset.
const uploadErrors = [
  ...(isNonEmptyString(uploadDoc?.id) ? [] : ["upload document id absent"]),
  ...documentCarrierErrors(uploadDoc, { expectedOrgId: authenticatedOrgId, pinned,
      externalRef: state.intent.externalRef, requireOrgId: true, requireExternalRef: true,
      applicationId: binding.applicationId, partnerId: binding.partnerId, slot: SLOT }),
  ...(typeof upload?.deduplicated === "boolean" ? [] : ["upload deduplicated flag absent"]),
  ...["orgId", "tenantId", "organizationId"].filter((f) =>
      upload && Object.hasOwn(upload, f) && !presentEqual(upload[f], authenticatedOrgId))
    .map((f) => `upload.${f} conflicts with authenticated org`),
  ...(upload && Object.hasOwn(upload, "documentId")
      && !presentEqual(upload.documentId, uploadDoc?.id)
      ? ["upload.documentId conflicts with upload.document.id"] : []),
  // Upload wrapper carriers through the one context judge (round 8
  // P2-1): flat pins / kind / stage / contract / timestamps /
  // deletedAt / nested document on the wrapper, not only the doc.
  ...identityContextErrors(upload, "upload", {
    expectedOrgId: authenticatedOrgId, pinned,
    documentId: uploadDoc?.id, externalRef: state.intent.externalRef,
    applicationId: binding.applicationId, partnerId: binding.partnerId,
    slot: SLOT, kind: ["upload", "document-upload"], stage: null,
    stageType: null }),
  ...(uploadDoc && uploadDoc.deletedAt !== undefined && uploadDoc.deletedAt !== null
      ? ["upload document deletedAt present non-null"] : []),
];
if (uploadErrors.length) {
  throw new Error(`upload receipt identity unproven (${uploadErrors.join("; ")}); refusing to continue`);
}
state.receipts.documentId = upload.document.id;
state.receipts.uploadDeduplicated = upload.deduplicated;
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
// Shared acceptance identity (also the replay path in resume-poc.mjs):
// runId/status/documentId/effectiveProcessing pins present-and-equal.
// A deficient acceptance is outcome-unknown, not success: state keeps
// the documentId receipt and resume reconciles by same-key replay /
// run lookup. Never persist an absent/wrong identity as started.
const acceptance = verifyStartAcceptance(started, {
  documentId: upload.document.id, pinned, expectedOrgId: authenticatedOrgId,
  externalRef: state.intent.externalRef, applicationId: binding.applicationId,
  partnerId: binding.partnerId, slot: SLOT,
});
if (!acceptance.valid) {
  throw new Error(`start acceptance identity unproven (${acceptance.errors.join("; ")}); outcome-unknown — run resume-poc.mjs (same-key replay/lookup), never a fresh key`);
}
const startedRunId = acceptance.runId;
const eff = started.effectiveProcessing;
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
