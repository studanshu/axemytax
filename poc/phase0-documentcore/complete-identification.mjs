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
import { acquireLock, readJson, stateLockPath, validateIdentification, verifyClaimBinding } from "./lib/core.mjs";
import { clients, stateDir, stateFile } from "./lib/env.mjs";

const lock = acquireLock(stateLockPath(stateDir));
if (!lock.acquired) { console.error("phase0: common state lock held; refusing to complete"); process.exit(4); }
process.on("exit", () => lock.release());

const claimFile = path.join(stateDir, "claim.json");
const resultFile = path.join(stateDir, "result.json");
for (const file of [claimFile, resultFile]) { try { chmodSync(file, 0o600); } catch { /* missing file errors below */ } }
const claims = JSON.parse(readFileSync(claimFile, "utf8"));
const result = JSON.parse(readFileSync(resultFile, "utf8"));
if (!Array.isArray(claims) || claims.length !== 1) throw new Error(`expected exactly 1 claimed task in ${claimFile}`);
const claim = claims[0];

const state = readJson(stateFile);
const { authenticatedOrgId } = await clients();
const binding = verifyClaimBinding(state, claim, { authenticatedOrgId });
if (!binding.valid) {
  console.error(JSON.stringify({ taskId: claim.taskId, bindingErrors: binding.errors }, null, 2));
  console.error("phase0: claimed task is not bound to the persisted POC document/run/org; NOT completing");
  process.exit(1);
}
if (result.fencingToken !== claim.fencingToken || result.inputFingerprint !== claim.inputFingerprint) {
  console.error("phase0: result fencingToken/inputFingerprint do not match the claim; NOT completing");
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
const completed = spawnSync(process.execPath, [pollScript, "complete", claim.taskId, "--file", resultFile], { stdio: "inherit" });
process.exit(completed.status ?? 1);
