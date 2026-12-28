#!/usr/bin/env node
// Bootstrap minimal namespaced Phase 0 config into the EXISTING staging org.
// Discover-first, content-hash compare, fail closed on drift. No org
// defaults and no use-case bindings are read for writing or touched —
// preflight snapshots their hashes before/after and aborts on any change.
// Published versions are immutable: cleanup archives, never deletes.
import { acquireLock, atomicWriteJson, configDefinitions, contentHash, identityContextErrors, pinnedFor, presentEqual, sameConfigContent, stateLockPath, workspaceHashExcludingPhase0 } from "./lib/core.mjs";
import { clients, configVersion, isNotFound, REQUEST_TIMEOUT_MS, stateDir } from "./lib/env.mjs";
import path from "node:path";

const lock = acquireLock(stateLockPath(stateDir));
if (!lock.acquired) { console.error("phase0: common state lock held; exiting"); process.exit(4); }
process.on("exit", () => lock.release());
lock.startHeartbeat();
const { config, sdkVersion, baseUrl, authenticatedOrgId } = await clients();
const definitions = configDefinitions(configVersion);

async function snapshotUntouched() {
  // Preflight reads fail closed: a workspace read failure must abort
  // bootstrap, never snapshot as null and compare equal to itself.
  // A 404 here is NOT "zero use cases": absence of the read must never
  // agree with itself before/after while bindings go unverified. Any
  // preflight read failure aborts bootstrap before any config mutation.
  const [useCases, workspace] = await Promise.all([
    config.useCases.listAll({}, { timeoutMs: REQUEST_TIMEOUT_MS }),
    config.workspace({ timeoutMs: REQUEST_TIMEOUT_MS }),
  ]);
  if (!Array.isArray(useCases)) throw new Error("preflight: useCases list did not return an array; failing closed");
  if (!presentEqual(workspace?.organizationId, authenticatedOrgId)) {
    throw new Error("preflight: workspace organization absent or does not match authenticated org; failing closed");
  }
  // Content hashes over the full records (config content, no secrets);
  // content itself is not printed or persisted, only hashes are.
  return {
    useCasesContentHash: contentHash(useCases),
    useCaseCount: useCases.length,
    workspaceContentHash: workspaceHashExcludingPhase0(workspace),
  };
}

async function ensure(kind, definition, validateKind) {
  const resource = config[kind];
  let existing = null;
  let found = false;
  try {
    existing = await resource.get(definition.id, configVersion, { timeoutMs: REQUEST_TIMEOUT_MS });
    found = true;
  } catch (error) {
    // Plain 404 AFTER per-credential org verification means this config
    // version does not exist yet (discover-first create path, with the
    // created id/version checked below). Tenant mismatch / auth / 5xx
    // are not absence and fail closed via isNotFound's narrow match.
    if (!isNotFound(error)) throw error;
  }
  // A get that RESOLVES null/garbage is not absence (round 5 P2-3: it
  // took the create path and published over unknown state). Only the
  // narrow 404 above is discover-first absence.
  if (found && (existing === null || typeof existing !== "object" || Array.isArray(existing))) {
    throw new Error(`${definition.id}@${configVersion} get returned ${JSON.stringify(existing ?? null)}; failing closed, never create-over-unknown`);
  }

  if (existing) {
    // The stored record must positively be this config, this version,
    // this org, in a known lifecycle state — absent identity fields
    // never agree by being stripped from the content comparison.
    if (!presentEqual(existing.id, definition.id) || !presentEqual(existing.version, configVersion)
        || !presentEqual(existing.orgId, authenticatedOrgId)) {
      throw new Error(`drift: ${definition.id}@${configVersion} stored record identity mismatch (id/version/org absent or different). Refusing to proceed.`);
    }
    if (!sameConfigContent(kind, definition, existing, { expectedOrgId: authenticatedOrgId })) {
      throw new Error(`drift: ${definition.id}@${configVersion} exists with different content (desired hash ${contentHash(definition).slice(0, 12)}). Refusing to overwrite; published versions are immutable.`);
    }
    if (existing.status === "published") return { id: definition.id, version: configVersion, status: "published", action: "already-published-identical" };
    if (existing.status === "archived") throw new Error(`${definition.id}@${configVersion} is archived (previous POC cleanup). Refusing to resurrect; rerun with PHASE0_CONFIG_VERSION=${configVersion + 1}.`);
    if (existing.status !== "draft") throw new Error(`${definition.id}@${configVersion} stored status ${JSON.stringify(existing.status ?? null)} is not a known lifecycle state; refusing to publish over it.`);
    // identical draft: fall through to publish
  } else {
    const validation = await config.validate({ kind: validateKind, record: definition }, { timeoutMs: REQUEST_TIMEOUT_MS });
    // valid:true WITH errors is a failed validation (round 5 P2-3);
    // present kind/references carriers must agree too (round 6 P2-4).
    // Extra carriers judged too (round 7 P2-4): a validation naming
    // another org/record/version or a failed status never validates
    // this definition, however valid:true reads.
    const validationCarrierBad = ["orgId", "tenantId", "organizationId"].some((f) =>
        validation && Object.hasOwn(validation, f)
        && !presentEqual(validation[f], authenticatedOrgId))
      || ["id", "recordId", "configId"].some((f) =>
        validation && Object.hasOwn(validation, f)
        && !presentEqual(validation[f], definition.id))
      || (validation && Object.hasOwn(validation, "version")
          && !presentEqual(validation.version, configVersion))
      || (validation && Object.hasOwn(validation, "status")
          && !["valid", "ok", "passed"].includes(validation.status))
      || (Array.isArray(validation?.references) && validation.references.some((ref) =>
          ref && typeof ref === "object"
          && ["orgId", "tenantId", "organizationId"].some((f) =>
               Object.hasOwn(ref, f) && !presentEqual(ref[f], authenticatedOrgId))))
      // Flat pins / kind / stage / contract / timestamps / deletedAt /
      // nested document on the validation record (round 8 P2-1), via
      // the one context judge; application/document/run carriers are
      // unjudgeable here and therefore foreign.
      || identityContextErrors(validation, "validation", {
           expectedOrgId: authenticatedOrgId, pinned: pinnedFor(configVersion),
           kind: [validateKind], stage: null, stageType: null }).length > 0;
    if (validation?.valid !== true || !Array.isArray(validation?.errors) || validation.errors.length > 0
        || validation.errors.some((e) => typeof e !== "string")
        || (Object.hasOwn(validation ?? {}, "kind") && validation.kind !== validateKind)
        || (Object.hasOwn(validation ?? {}, "references") && !Array.isArray(validation.references))
        || validationCarrierBad) {
      throw new Error(`validation failed for ${definition.id}: ${JSON.stringify(validation?.errors ?? validation ?? null)}`);
    }
    lock.assertOwned();
    const created = await resource.create(definition, { timeoutMs: REQUEST_TIMEOUT_MS });
    // Created record identity incl. org stamp + draft status (round 4:
    // org was unchecked while claims said identity was verified).
    if (!presentEqual(created?.id, definition.id) || !presentEqual(created?.version, configVersion)
        || !presentEqual(created?.orgId, authenticatedOrgId) || created?.status !== "draft") {
      throw new Error(`${definition.id}: create returned ${created?.id ?? null}@${created?.version ?? null} org ${created?.orgId ?? null} status ${created?.status ?? null}, not ${definition.id}@${configVersion} in the authenticated org as draft. Nothing published; resolve manually.`);
    }
    // Created CONTENT is compared, not only identity (round 5 P2-3: a
    // drifted mapping record was published exit 0).
    if (!sameConfigContent(kind, definition, created, { expectedOrgId: authenticatedOrgId })) {
      throw new Error(`drift: ${definition.id}@${configVersion} created record content differs from the desired definition. Nothing published; resolve manually.`);
    }
  }
  lock.assertOwned();
  const published = await resource.publish(definition.id, configVersion, { timeoutMs: REQUEST_TIMEOUT_MS });
  if (!presentEqual(published?.id, definition.id) || !presentEqual(published?.version, configVersion)
      || !presentEqual(published?.orgId, authenticatedOrgId)
      || published?.status !== "published") {
    throw new Error(`${definition.id}@${configVersion} publish returned ${published?.id ?? null}@${published?.version ?? null} org ${published?.orgId ?? null} status ${published?.status ?? null}`);
  }
  if (!sameConfigContent(kind, definition, published, { expectedOrgId: authenticatedOrgId })) {
    throw new Error(`drift: ${definition.id}@${configVersion} published record content differs from the desired definition. Resolve manually; published versions are immutable.`);
  }
  return { id: definition.id, version: configVersion, status: "published", action: existing ? "published-identical-draft" : "created-and-published" };
}

const before = await snapshotUntouched();
// Mapping first: policy route references the published mapping profile.
const mapping = await ensure("mappingProfiles", definitions.mappingProfile, "mapping-profile");
const policy = await ensure("processingPolicies", definitions.processingPolicy, "processing-policy");
const after = await snapshotUntouched();
if (before.useCasesContentHash !== after.useCasesContentHash || before.workspaceContentHash !== after.workspaceContentHash) {
  throw new Error("preflight violation: use-case bindings or org workspace changed during bootstrap — investigate before proceeding");
}

const evidence = {
  at: new Date().toISOString(), baseUrl, sdkVersion,
  mappingProfile: { ...mapping, contentHash: contentHash(definitions.mappingProfile) },
  processingPolicy: { ...policy, contentHash: contentHash(definitions.processingPolicy) },
  pinned: pinnedFor(configVersion), orgId: authenticatedOrgId, untouched: { useCaseCount: before.useCaseCount, useCasesContentHash: before.useCasesContentHash },
  note: "No org defaults or use-case bindings created/modified. Published versions immutable; cleanup archives only.",
};
lock.assertOwned(); // local-state write is fenced like external mutations
atomicWriteJson(path.join(stateDir, "bootstrap-evidence.json"), evidence);
console.log(JSON.stringify(evidence, null, 2));
