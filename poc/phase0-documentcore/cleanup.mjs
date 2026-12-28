#!/usr/bin/env node
// Cleanup, honestly labeled: document SOFT-delete only (bytes/records may
// remain server-side per DocumentCore data lifecycle); config ARCHIVE only
// (published versions are immutable and remain archived — never claim
// deleted/cleaned up). Reports leftovers.
import path from "node:path";
import { acquireLock, atomicWriteJson, CONFIG_IDS, readJson, stateLockPath } from "./lib/core.mjs";
import { clients, isNotFound, REQUEST_TIMEOUT_MS, stateDir, stateFile } from "./lib/env.mjs";

const lock = acquireLock(stateLockPath(stateDir));
if (!lock.acquired) { console.error("phase0: common state lock held by another starter/resumer/cleanup; exiting"); process.exit(4); }
process.on("exit", () => lock.release());
lock.startHeartbeat();
const state = readJson(stateFile);
const { config, consumer } = await clients();
const report = { at: new Date().toISOString(), document: null, config: [], leftovers: [] };

if (state?.receipts?.documentId) {
  try {
    lock.assertOwned(); // fencing before external mutation
    const deleted = await consumer.documents.delete(state.receipts.documentId, { timeoutMs: REQUEST_TIMEOUT_MS });
    report.document = { id: state.receipts.documentId, result: deleted, semantics: "soft-delete only" };
  } catch (error) {
    // Ownership loss is never swallowed into a per-item error: stop
    // immediately, write no evidence, mutate nothing further.
    if (/ownership lost/.test(error.message)) throw error;
    report.document = { id: state.receipts.documentId, error: error.message, semantics: "soft-delete attempted" };
    report.leftovers.push(`document ${state.receipts.documentId} may remain`);
  }
}
// Archive policy before the mapping profile it references, at the
// version the persisted intent pinned (v1 first run, v2 rerun, ...).
const configVersion = state?.intent?.pinned?.processingPolicyVersion ?? 1;
for (const [kind, id] of [["processingPolicies", CONFIG_IDS.processingPolicyId], ["mappingProfiles", CONFIG_IDS.mappingProfileId]]) {
  try {
    lock.assertOwned();
    const archived = await config[kind].archive(id, configVersion, { timeoutMs: REQUEST_TIMEOUT_MS });
    report.config.push({ id, version: configVersion, status: archived.status, semantics: "archived; published version immutable and remains archived" });
  } catch (error) {
    if (/ownership lost/.test(error.message)) throw error;
    if (isNotFound(error)) report.config.push({ id, version: configVersion, status: "not-found" });
    else { report.config.push({ id, version: configVersion, error: error.message }); report.leftovers.push(`config ${id}@${configVersion} may remain published`); }
  }
}
report.leftovers.push("published config versions remain archived (immutable), document soft-deleted only, run/extraction/mapping records remain per DocumentCore retention");
lock.assertOwned(); // local-state write is fenced like external mutations
atomicWriteJson(path.join(stateDir, "cleanup-evidence.json"), report);
console.log(JSON.stringify(report, null, 2));
// Non-zero exit when anything may remain, so automation cannot read
// partial cleanup as success. (Archived/soft-deleted leftovers listed in
// report.leftovers are expected semantics, not failures; failures are the
// per-item errors above.)
const failures = [report.document?.error, ...report.config.filter((c) => c.error)].filter(Boolean);
if (failures.length) { console.error(`phase0: cleanup incomplete: ${failures.join("; ")}`); process.exitCode = 1; }
