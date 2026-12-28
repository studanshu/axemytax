#!/usr/bin/env node
// Cleanup, honestly labeled: document SOFT-delete only (bytes/records may
// remain server-side per DocumentCore data lifecycle); config ARCHIVE only
// (published versions are immutable and remain archived — never claim
// deleted/cleaned up). Reports leftovers. Absence never agrees as
// cleaned: no persisted state, no document receipt, a delete/archive
// response without positive identity, or a not-found archive are all
// failures with leftovers, never silent success (and never archive a
// defaulted config version).
import path from "node:path";
import {
  acquireLock, atomicWriteJson, CONFIG_IDS, configDefinitions, documentCarrierErrors, isNonEmptyString,
  pocStateErrors, presentEqual, readStateFile, sameConfigContent, stateLockPath,
} from "./lib/core.mjs";
import { clients, isNotFound, REQUEST_TIMEOUT_MS, stateDir, stateFile } from "./lib/env.mjs";

const lock = acquireLock(stateLockPath(stateDir));
if (!lock.acquired) { console.error("phase0: common state lock held by another starter/resumer/cleanup; exiting"); process.exit(4); }
process.on("exit", () => lock.release());
lock.startHeartbeat();
const { exists: stateExists, value: state } = readStateFile(stateFile);
if (!stateExists) {
  console.error("phase0: no persisted state; nothing is known to clean and no config version may be assumed — refusing (absence never agrees as cleaned)");
  process.exit(2);
}
const stateErrors = pocStateErrors(state);
if (stateErrors.length) {
  console.error(JSON.stringify({ outcome: "corrupt-state", stateErrors }, null, 2));
  console.error("phase0: persisted state corrupt/incomplete; refusing cleanup mutations");
  process.exit(2);
}
const { config, consumer, authenticatedOrgId, baseUrl } = await clients();
if (!presentEqual(state.intent.baseUrl, baseUrl)) {
  console.error("phase0: persisted intent baseUrl does not match the authenticated environment; refusing cleanup");
  process.exit(11);
}
if (!presentEqual(state.intent.orgId, authenticatedOrgId)) {
  console.error("phase0: authenticated org does not match persisted intent org; refusing cleanup");
  process.exit(11);
}
const report = { at: new Date().toISOString(), document: null, config: [], leftovers: [] };
const errorText = (error) => String(error?.message ?? error);

if (isNonEmptyString(state.receipts?.documentId)) {
  try {
    lock.assertOwned(); // fencing before external mutation
    const deleted = await consumer.documents.delete(state.receipts.documentId, { timeoutMs: REQUEST_TIMEOUT_MS });
    // Positive identity required: a delete response without the
    // document id and a deletedAt stamp (e.g. document already absent)
    // is not proof of soft-deletion.
    // Full document coherence (round 7 P2-4): tenant/application/slot/
    // status/declared/version/externalRef-extra carriers judged, not
    // a subset. Status "deleted" is the one coherent status here.
    // No status stripping (round 9 minor): destructuring dropped
    // symbol/inherited carriers before judging. The delete response
    // is judged whole; status, when present, must be "deleted", and
    // the allowDeletedAt allowance never propagates to nested records.
    if (!presentEqual(deleted?.id, state.receipts.documentId)
        || typeof deleted?.deletedAt !== "string"
        || documentCarrierErrors(deleted, { expectedOrgId: authenticatedOrgId,
             pinned: state.intent.pinned, externalRef: state.intent.externalRef,
             documentId: state.receipts.documentId, allowDeletedAt: true,
             deletedStatusOnly: true,
             uploadIdempotencyKey: state.intent.keys.upload,
             applicationId: state.intent.binding.applicationId,
             partnerId: state.intent.binding.partnerId,
             slot: state.intent.binding.slot }).length > 0) {
      report.document = { id: state.receipts.documentId, error: "delete response missing id/deletedAt identity; soft-delete unproven", semantics: "soft-delete attempted" };
      report.leftovers.push(`document ${state.receipts.documentId} may remain`);
    } else {
      // Evidence is minimized (round 10 minor): the whole delete
      // response may carry mapping output/extracted values; only the
      // soft-delete proof (id + deletedAt + status) is persisted or
      // printed, never document content.
      report.document = { id: state.receipts.documentId,
        result: { id: deleted.id, deletedAt: deleted.deletedAt,
          ...(typeof deleted.status === "string"
            ? { status: deleted.status } : {}) },
        semantics: "soft-delete only" };
    }
  } catch (error) {
    // Ownership loss is never swallowed into a per-item error: stop
    // immediately, write no evidence, mutate nothing further.
    if (/ownership lost/.test(errorText(error))) throw error;
    report.document = { id: state.receipts.documentId, error: errorText(error), semantics: "soft-delete attempted" };
    report.leftovers.push(`document ${state.receipts.documentId} may remain`);
  }
} else {
  // No document receipt: the upload may still have committed
  // server-side (outcome-unknown). Skipping the document and archiving
  // config would report success over a possibly-live document.
  report.document = { id: null, error: "no documentId receipt; outcome-unknown upload may exist server-side — reconcile by externalRef before cleanup", semantics: "soft-delete not attempted" };
  report.leftovers.push("document identity unknown (no receipt); may remain server-side");
}
// Archive policy before the mapping profile it references, EACH at its
// own pinned version — validated present above, never defaulted, and
// never one pin reused for both (round 4 P1-1: mapping v2 / policy v1
// archived mapping@1 and left the pinned mapping@2 published, exit 0).
for (const [kind, id, configVersion] of [
  ["processingPolicies", CONFIG_IDS.processingPolicyId, state.intent.pinned.processingPolicyVersion],
  ["mappingProfiles", CONFIG_IDS.mappingProfileId, state.intent.pinned.mappingProfileVersion],
]) {
  try {
    lock.assertOwned();
    const archived = await config[kind].archive(id, configVersion, { timeoutMs: REQUEST_TIMEOUT_MS });
    // Archive CONTENT is judged, not only identity/name (round 6 P2-6:
    // drifted fields/routes/limits archived exit 0). The policy
    // definition routes the pinned mapping version, which may differ
    // from the policy's own pin (own-pin cleanup).
    const definition = configDefinitions(state.intent.pinned.mappingProfileVersion)[
      kind === "mappingProfiles" ? "mappingProfile" : "processingPolicy"];
    if (!presentEqual(archived?.id, id) || !presentEqual(archived?.version, configVersion)
        || !presentEqual(archived?.orgId, authenticatedOrgId)
        || archived?.status !== "archived"
        || !sameConfigContent(kind, definition, archived, { expectedOrgId: authenticatedOrgId })) {
      report.config.push({ id, version: configVersion, error: `archive response identity/status/content unproven (${archived?.id ?? null}@${archived?.version ?? null} status ${archived?.status ?? null}); content drift or partial record` });
      report.leftovers.push(`config ${id}@${configVersion} may remain published`);
    } else {
      report.config.push({ id, version: configVersion, status: archived.status, semantics: "archived; published version immutable and remains archived" });
    }
  } catch (error) {
    if (/ownership lost/.test(errorText(error))) throw error;
    if (isNotFound(error)) {
      // Not-found is not "already cleaned": the pinned config may be
      // under another org/version or already removed by someone else.
      // Surface as a failure with a leftover, never success.
      report.config.push({ id, version: configVersion, status: "not-found", error: "archive target not found; cleanup unproven" });
      report.leftovers.push(`config ${id}@${configVersion} not found at archive; state unproven`);
    } else { report.config.push({ id, version: configVersion, error: errorText(error) }); report.leftovers.push(`config ${id}@${configVersion} may remain published`); }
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
const failures = [report.document?.error, ...report.config.filter((c) => c.error).map((c) => c.error)].filter(Boolean);
if (failures.length) { console.error(`phase0: cleanup incomplete: ${failures.join("; ")}`); process.exitCode = 1; }
