#!/usr/bin/env node
// Completion path for the manual poll loop: validate the authored
// identification against the claimed packet's OCR text (required fields,
// value-quote binding, specificity) and only then complete via poll.mjs.
// Validation is wired in here, not left as a README snippet an operator
// could skip. --validate-only stops after validation.
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateIdentification } from "./lib/core.mjs";
import { stateDir } from "./lib/env.mjs";

const claimFile = path.join(stateDir, "claim.json");
const resultFile = path.join(stateDir, "result.json");
for (const file of [claimFile, resultFile]) { try { chmodSync(file, 0o600); } catch { /* missing file errors below */ } }
const claims = JSON.parse(readFileSync(claimFile, "utf8"));
const result = JSON.parse(readFileSync(resultFile, "utf8"));
if (!Array.isArray(claims) || claims.length !== 1) throw new Error(`expected exactly 1 claimed task in ${claimFile}`);
const claim = claims[0];
if (claim.stageType !== "information-identification") throw new Error(`unexpected stageType ${claim.stageType}; refusing to complete`);
const ocrText = claim.packet?.input?.extractedText;
if (typeof ocrText !== "string" || ocrText.trim() === "") throw new Error("packet OCR text missing; refusing to complete");
const validation = validateIdentification(result.output, ocrText);
console.log(JSON.stringify({ taskId: claim.taskId, validation }, null, 2));
if (!validation.valid) { console.error("phase0: identification failed evidence validation; NOT completing"); process.exit(1); }
if (process.argv.includes("--validate-only")) process.exit(0);

const pollScript = process.env.PHASE0_POLL_SCRIPT ?? path.join(os.homedir(), "workspace/document-core-agent/poll.mjs");
const completed = spawnSync(process.execPath, [pollScript, "complete", claim.taskId, "--file", resultFile], { stdio: "inherit" });
process.exit(completed.status ?? 1);
