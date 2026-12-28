#!/usr/bin/env node
// Cleanup, honestly labeled: document SOFT-delete only (bytes/records may
// remain server-side per DocumentCore data lifecycle); config ARCHIVE only
// (published versions are immutable and remain archived — never claim
// deleted/cleaned up). Reports leftovers.
import path from "node:path";
import { atomicWriteJson, CONFIG_IDS, readJson } from "./lib/core.mjs";
import { clients, isNotFound, stateDir, stateFile } from "./lib/env.mjs";

const state = readJson(stateFile);
const { config, consumer } = await clients();
const report = { at: new Date().toISOString(), document: null, config: [], leftovers: [] };

if (state?.receipts?.documentId) {
  try {
    const deleted = await consumer.documents.delete(state.receipts.documentId);
    report.document = { id: state.receipts.documentId, result: deleted, semantics: "soft-delete only" };
  } catch (error) {
    report.document = { id: state.receipts.documentId, error: error.message, semantics: "soft-delete attempted" };
    report.leftovers.push(`document ${state.receipts.documentId} may remain`);
  }
}
// Archive policy before the mapping profile it references.
for (const [kind, id] of [["processingPolicies", CONFIG_IDS.processingPolicyId], ["mappingProfiles", CONFIG_IDS.mappingProfileId]]) {
  try {
    const archived = await config[kind].archive(id, 1);
    report.config.push({ id, version: 1, status: archived.status, semantics: "archived; published version immutable and remains archived" });
  } catch (error) {
    if (isNotFound(error)) report.config.push({ id, version: 1, status: "not-found" });
    else { report.config.push({ id, version: 1, error: error.message }); report.leftovers.push(`config ${id}@1 may remain published`); }
  }
}
report.leftovers.push("published config versions remain archived (immutable), document soft-deleted only, run/extraction/mapping records remain per DocumentCore retention");
atomicWriteJson(path.join(stateDir, "cleanup-evidence.json"), report);
console.log(JSON.stringify(report, null, 2));
