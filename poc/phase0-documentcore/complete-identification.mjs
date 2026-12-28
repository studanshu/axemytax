#!/usr/bin/env node
// Completion path for the manual poll loop. Before completing, verify:
//   1. persisted state shape (corrupt/absent fields fail closed locally,
//      before any network call);
//   2. the claimed task belongs to the persisted POC document+run, in the
//      ACTUAL authenticated organization (server-stamped claim org +
//      org-admin workspace identity + org persisted in write-ahead
//      intent; any mismatch fails closed — the staging org is shared);
//   3. the result's fencingToken/inputFingerprint match the claim;
//   4. SERVER packet binding: the task packet fetched fresh under the
//      worker credential must carry the same fingerprint, lease, stage,
//      contract, pinned document type id+version and OCR text as the
//      local claim/result/intent — a rotated token (re-claimed task,
//      new lease) or expired lease fails here, before any mutation;
//   5. the fencing token itself is server-validated by the fenced
//      heartbeat probe (the packet carries no token to compare): a
//      stale/rotated token is rejected by the server before completion.
//      The heartbeat extends the legitimate holder's lease; it is not a
//      completion and completes nothing by itself;
//   6. identification evidence against the SERVER packet OCR text
//      (required fields, value-quote binding, field formats).
// Only then complete via poll.mjs, under the common state lock with
// ownership asserted immediately before the external mutation.
// --validate-only runs every check above (including the heartbeat
// fencing probe, which extends the lease) and stops before completing.
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireLock, identityContextErrors, isNonEmptyString, pocStateErrors, presentEqual,
  readStateFile, stateLockPath, validateIdentification, verifyClaimBinding,
  verifyCompletionFencing, verifyServerPacketBinding,
} from "./lib/core.mjs";
import { clients, REQUEST_TIMEOUT_MS, stateDir, stateFile } from "./lib/env.mjs";

const lock = acquireLock(stateLockPath(stateDir));
if (!lock.acquired) { console.error("phase0: common state lock held; refusing to complete"); process.exit(4); }
process.on("exit", () => lock.release());
lock.startHeartbeat();

const claimFile = path.join(stateDir, "claim.json");
const resultFile = path.join(stateDir, "result.json");
for (const file of [claimFile, resultFile]) { try { chmodSync(file, 0o600); } catch { /* missing file errors below */ } }
const claims = JSON.parse(readFileSync(claimFile, "utf8"));
const result = JSON.parse(readFileSync(resultFile, "utf8"));
if (!Array.isArray(claims) || claims.length !== 1) throw new Error(`expected exactly 1 claimed task in ${claimFile}`);
const claim = claims[0];

const { exists: stateExists, value: state } = readStateFile(stateFile);
if (!stateExists) { console.error("phase0: no persisted state file; refusing to complete"); process.exit(1); }
const stateErrors = pocStateErrors(state);
if (stateErrors.length) {
  console.error(JSON.stringify({ stateErrors }, null, 2));
  console.error("phase0: persisted state is corrupt/incomplete; NOT completing");
  process.exit(1);
}
if (!isNonEmptyString(state.receipts?.documentId) || !isNonEmptyString(state.receipts?.runId)) {
  console.error("phase0: persisted receipts missing documentId/runId; NOT completing");
  process.exit(1);
}
// requireWorker: completion is refused unless the worker credential is
// present and its organization is verified by a server read under it.
const { authenticatedOrgId, agent, baseUrl } = await clients({ requireWorker: true });
if (!presentEqual(state.intent.baseUrl, baseUrl)) {
  console.error("phase0: persisted intent baseUrl does not match the authenticated environment; NOT completing");
  process.exit(1);
}
const binding = verifyClaimBinding(state, claim, { authenticatedOrgId });
if (!binding.valid) {
  console.error(JSON.stringify({ taskId: claim.taskId, bindingErrors: binding.errors }, null, 2));
  console.error("phase0: claimed task is not bound to the persisted POC document/run/org; NOT completing");
  process.exit(1);
}
const fencing = verifyCompletionFencing(claim, result, {
  pinned: state.intent.pinned, externalRef: state.intent.externalRef,
  expectedOrgId: authenticatedOrgId, documentId: state.receipts.documentId,
  runId: state.receipts.runId, applicationId: state.intent.binding.applicationId,
  partnerId: state.intent.binding.partnerId, slot: state.intent.binding.slot,
});
if (!fencing.valid) {
  console.error(JSON.stringify({ fencingErrors: fencing.errors }, null, 2));
  console.error("phase0: fencingToken/inputFingerprint missing or mismatched; NOT completing");
  process.exit(1);
}
// Bind completion to the SERVER-issued packet identity: fetch the task
// packet under the worker credential itself and compare fingerprint,
// lease, stage, contract, pinned type and OCR text two-sided. A
// credential from another org, a re-claimed task (rotated token, new
// lease), or an expired lease fails closed here, before poll.mjs.
let workerPacket;
try {
  workerPacket = await agent.getTask(claim.taskId, { timeoutMs: REQUEST_TIMEOUT_MS });
} catch (error) {
  console.error(`phase0: worker-credential task read failed (${error.message}); org unverifiable, NOT completing`);
  process.exit(1);
}
const serverBinding = verifyServerPacketBinding(state, claim, result, workerPacket, { authenticatedOrgId });
if (!serverBinding.valid) {
  console.error(JSON.stringify({ serverBindingErrors: serverBinding.errors }, null, 2));
  console.error("phase0: server packet binding mismatch (rotated/stale/absent fencing identity); NOT completing");
  process.exit(1);
}
// Fencing probe: the packet carries no token, so the token is validated
// by the server's fenced heartbeat endpoint before any completion
// mutation. A rotated/stale token is rejected here even if every local
// file agrees with itself.
if (typeof agent.heartbeat !== "function") {
  console.error("phase0: worker client has no heartbeat fencing probe; token unverifiable, NOT completing");
  process.exit(1);
}
lock.assertOwned(); // local fencing validated BEFORE the external probe/mutation
try {
  // Preserve the claim's remaining lease: a default-length heartbeat
  // would move expiry materially (observed on staging: shortened by
  // minutes) and break lease identity for the next process.
  const remainingLeaseMs = Math.max(60_000, Date.parse(claim.leaseExpiresAt) - Date.now());
  const beat = await agent.heartbeat(
    { taskId: claim.taskId, fencingToken: claim.fencingToken },
    remainingLeaseMs,
    { timeoutMs: REQUEST_TIMEOUT_MS },
  );
  // Heartbeat response identity beyond taskId (round 4): status present,
  // and a leaseExpiresAt carrier, when present, parseable, in the
  // future, and not materially shorter than the claim lease it extends.
  if (beat?.taskId !== claim.taskId) throw new Error(`heartbeat returned task ${beat?.taskId ?? null}`);
  // Status presence is not identity (round 5 P2-4): an "expired" (or
  // garbage/failed) heartbeat status completed exit 0. Only a live
  // claim status proves the fencing token still holds. The real
  // staging heartbeat status is "running" (observed 2026-12-28 round-5
  // rerun; the first whitelist without it failed closed there).
  if (!["running", "claimed", "active", "in-progress", "processing", "leased"].includes(beat?.status)) {
    throw new Error(`heartbeat returned status ${JSON.stringify(beat?.status ?? null)}, not a live claim status`);
  }
  // Every present heartbeat carrier judged (round 7 P2-4): tenant/
  // application/partner/slot/document/run/type/externalRef carriers
  // naming another operation fail the fencing probe.
  const beatCarrierBad =
    (Object.hasOwn(beat ?? {}, "id") && beat.id !== claim.taskId)
    || ["orgId", "tenantId", "organizationId"].some((f) =>
         Object.hasOwn(beat ?? {}, f) && !presentEqual(beat[f], authenticatedOrgId))
    || (Object.hasOwn(beat ?? {}, "stageId") && beat.stageId !== claim.stageId)
    || (Object.hasOwn(beat ?? {}, "stageType") && beat.stageType !== claim.stageType)
    || (Object.hasOwn(beat ?? {}, "documentId")
        && !presentEqual(beat.documentId, state.receipts.documentId))
    || ["runId", "pipelineRunId", "fullProcessingRunId"].some((f) =>
         Object.hasOwn(beat ?? {}, f) && !presentEqual(beat[f], state.receipts.runId))
    || (Object.hasOwn(beat ?? {}, "applicationId")
        && !presentEqual(beat.applicationId, state.intent.binding.applicationId))
    || (Object.hasOwn(beat ?? {}, "partnerId")
        && !presentEqual(beat.partnerId, state.intent.binding.partnerId))
    || (Object.hasOwn(beat ?? {}, "slot")
        && !presentEqual(beat.slot, state.intent.binding.slot))
    || ["type", "documentTypeId", "declaredDocumentTypeId"].some((f) =>
         Object.hasOwn(beat ?? {}, f)
         && !presentEqual(beat[f], state.intent.pinned.documentTypeId))
    || (Object.hasOwn(beat ?? {}, "externalRef")
        && (!presentEqual(beat.externalRef?.type, state.intent.externalRef.type)
            || !presentEqual(beat.externalRef?.id, state.intent.externalRef.id)
            || Object.keys(beat.externalRef ?? {}).length !== 2))
    // Flat pins / kind / stage / contract / timestamps / deletedAt /
    // nested document on the heartbeat (round 8 P2-1), via the one
    // context judge bound to the persisted operation.
    || identityContextErrors(beat, "heartbeat", {
         expectedOrgId: authenticatedOrgId, pinned: state.intent.pinned,
         documentId: state.receipts.documentId, runId: state.receipts.runId,
         externalRef: state.intent.externalRef,
         applicationId: state.intent.binding.applicationId,
         partnerId: state.intent.binding.partnerId,
         slot: state.intent.binding.slot,
         kind: ["heartbeat", "claim", "task"],
         stage: [claim.stageId, claim.stageType],
         stageType: [claim.stageType] }).length > 0;
  if (beatCarrierBad) {
    throw new Error("heartbeat returned conflicting id/org/stage/identity carriers");
  }
  if (Object.hasOwn(beat ?? {}, "leaseExpiresAt")) {
    const beatLease = Date.parse(beat.leaseExpiresAt);
    if (!Number.isFinite(beatLease) || beatLease <= Date.now()
        || beatLease < Date.parse(claim.leaseExpiresAt) - 120_000) {
      throw new Error(`heartbeat leaseExpiresAt ${beat.leaseExpiresAt} does not extend the claim lease`);
    }
  }
} catch (error) {
  console.error(`phase0: fencing heartbeat rejected (${error.message}); token stale/rotated, NOT completing`);
  process.exit(1);
}
const validation = validateIdentification(result.output, serverBinding.serverOcrText);
console.log(JSON.stringify({ taskId: claim.taskId, orgId: authenticatedOrgId, documentId: state.receipts.documentId, runId: state.receipts.runId, validation }, null, 2));
if (!validation.valid) { console.error("phase0: identification failed evidence validation; NOT completing"); process.exit(1); }
if (process.argv.includes("--validate-only")) process.exit(0);

const pollScript = process.env.PHASE0_POLL_SCRIPT ?? path.join(os.homedir(), "workspace/document-core-agent/poll.mjs");
lock.assertOwned(); // fencing validated BEFORE the external mutation
const completed = spawnSync(process.execPath, [pollScript, "complete", claim.taskId, "--file", resultFile], { stdio: "inherit", timeout: 60_000 });
process.exit(completed.status ?? 1);
