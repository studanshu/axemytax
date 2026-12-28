#!/usr/bin/env node
// Bootstrap minimal namespaced Phase 0 config into the EXISTING staging org.
// Discover-first, content-hash compare, fail closed on drift. No org
// defaults and no use-case bindings are read for writing or touched —
// preflight snapshots their hashes before/after and aborts on any change.
// Published versions are immutable: cleanup archives, never deletes.
import { acquireLock, atomicWriteJson, configDefinitions, contentHash, pinnedFor, sameConfigContent, stateLockPath, workspaceHashExcludingPhase0 } from "./lib/core.mjs";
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
  const [useCases, workspace] = await Promise.all([
    config.useCases.listAll({}, { timeoutMs: REQUEST_TIMEOUT_MS }).catch((e) => { if (isNotFound(e)) return []; throw e; }),
    config.workspace({ timeoutMs: REQUEST_TIMEOUT_MS }),
  ]);
  if (!workspace?.organizationId) throw new Error("preflight: workspace read returned no organizationId; failing closed");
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
  try { existing = await resource.get(definition.id, configVersion, { timeoutMs: REQUEST_TIMEOUT_MS }); }
  catch (error) { if (!isNotFound(error)) throw error; }

  if (existing) {
    if (!sameConfigContent(kind, definition, existing)) {
      throw new Error(`drift: ${definition.id}@${configVersion} exists with different content (desired hash ${contentHash(definition).slice(0, 12)}). Refusing to overwrite; published versions are immutable.`);
    }
    if (existing.status === "published") return { id: definition.id, version: configVersion, status: "published", action: "already-published-identical" };
    if (existing.status === "archived") throw new Error(`${definition.id}@${configVersion} is archived (previous POC cleanup). Refusing to resurrect; rerun with PHASE0_CONFIG_VERSION=${configVersion + 1}.`);
    // identical draft: fall through to publish
  } else {
    const validation = await config.validate({ kind: validateKind, record: definition }, { timeoutMs: REQUEST_TIMEOUT_MS });
    if (!validation.valid) throw new Error(`validation failed for ${definition.id}: ${JSON.stringify(validation.errors)}`);
    lock.assertOwned();
    const created = await resource.create(definition, { timeoutMs: REQUEST_TIMEOUT_MS });
    if (created.version !== configVersion) throw new Error(`${definition.id}: create allocated version ${created.version}, not ${configVersion}. Nothing published; resolve manually.`);
  }
  lock.assertOwned();
  const published = await resource.publish(definition.id, configVersion, { timeoutMs: REQUEST_TIMEOUT_MS });
  if (published.status !== "published") throw new Error(`${definition.id}@${configVersion} publish returned ${published.status}`);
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
