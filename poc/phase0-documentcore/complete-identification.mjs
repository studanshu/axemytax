#!/usr/bin/env node
// Completion path for the manual poll loop. Before completing, verify:
//   1. the claimed task belongs to the persisted POC document+run, in the
//      ACTUAL authenticated organization (server-stamped claim org +
//      org-admin workspace identity + org persisted in write-ahead
//      intent; any mismatch fails closed — the staging org is shared);
//   2. the result's fencingToken/inputFingerprint match the claim;
//   3. identification evidence against the packet OCR text (required
//      fields, value-quote binding, field formats).
// Only then complete via poll.mjs, under the common state lock with
// ownership asserted immediately before the external mutation.
// --validate-only stops after validation (still fully bound).
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireLock, readJson, stateLockPath, validateIdentification, verifyClaimBinding, verifyCompletionFencing } from "./lib/core.mjs";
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

const state = readJson(stateFile);
// requireWorker: completion is refused unless the worker credential is
// present and its organization is verified by a server read under it.
const { authenticatedOrgId, agent } = await clients({ requireWorker: true });
const binding = verifyClaimBinding(state, claim, { authenticatedOrgId });
if (!binding.valid) {
  console.error(JSON.stringify({ taskId: claim.taskId, bindingErrors: binding.errors }, null, 2));
  console.error("phase0: claimed task is not bound to the persisted POC document/run/org; NOT completing");
  process.exit(1);
}
const fencing = verifyCompletionFencing(claim, result);
if (!fencing.valid) {
  console.error(JSON.stringify({ fencingErrors: fencing.errors }, null, 2));
  console.error("phase0: fencingToken/inputFingerprint missing or mismatched; NOT completing");
  process.exit(1);
}
// Bind the WORKER credential's organization: fetch the task packet under
// the worker credential itself. A credential from another org cannot see
// this task (or sees a different org stamp) and fails closed here,
// before poll.mjs is ever invoked.
let workerPacket;
try {
  workerPacket = await agent.getTask(claim.taskId, { timeoutMs: REQUEST_TIMEOUT_MS });
} catch (error) {
  console.error(`phase0: worker-credential task read failed (${error.message}); org unverifiable, NOT completing`);
  process.exit(1);
}
if (workerPacket?.orgId !== authenticatedOrgId || workerPacket?.taskId !== claim.taskId
    || workerPacket?.pipelineRunId !== state.receipts.runId
    || workerPacket?.document?.id !== state.receipts.documentId) {
  console.error(JSON.stringify({ workerOrgId: workerPacket?.orgId ?? null, authenticatedOrgId }, null, 2));
  console.error("phase0: worker credential organization/task binding mismatch; NOT completing");
  process.exit(1);
}
const ocrText = claim.packet?.input?.extractedText;
if (typeof ocrText !== "string" || ocrText.trim() === "") throw new Error("packet OCR text missing; refusing to complete");
const validation = validateIdentification(result.output, ocrText);
console.log(JSON.stringify({ taskId: claim.taskId, orgId: authenticatedOrgId, documentId: state.receipts.documentId, runId: state.receipts.runId, validation }, null, 2));
if (!validation.valid) { console.error("phase0: identification failed evidence validation; NOT completing"); process.exit(1); }
if (process.argv.includes("--validate-only")) process.exit(0);

const pollScript = process.env.PHASE0_POLL_SCRIPT ?? path.join(os.homedir(), "workspace/document-core-agent/poll.mjs");
lock.assertOwned(); // fencing validated BEFORE the external mutation
const completed = spawnSync(process.execPath, [pollScript, "complete", claim.taskId, "--file", resultFile], { stdio: "inherit", timeout: 60_000 });
process.exit(completed.status ?? 1);
