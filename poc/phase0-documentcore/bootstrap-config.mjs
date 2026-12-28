#!/usr/bin/env node
// Bootstrap minimal namespaced Phase 0 config into the EXISTING staging org.
// Discover-first, content-hash compare, fail closed on drift. No org
// defaults and no use-case bindings are read for writing or touched —
// preflight snapshots their hashes before/after and aborts on any change.
// Published versions are immutable: cleanup archives, never deletes.
import { atomicWriteJson, configDefinitions, contentHash, readJson, sameConfigContent, CONFIG_IDS, PINNED } from "./lib/core.mjs";
import { clients, isNotFound, stateDir } from "./lib/env.mjs";
import path from "node:path";

const { config, sdkVersion, baseUrl } = await clients();
const definitions = configDefinitions();

async function snapshotUntouched() {
  const [useCases, workspace] = await Promise.all([
    config.useCases.listAll().catch((e) => { if (isNotFound(e)) return []; throw e; }),
    config.workspace().catch(() => null),
  ]);
  // Hash only identity+version+status of use cases and the workspace
  // defaults surface; content itself is not printed or persisted.
  return {
    useCasesHash: contentHash(useCases.map((u) => [u.id, u.version, u.status]).sort()),
    useCaseCount: useCases.length,
    workspaceHash: workspace ? contentHash(Object.keys(workspace).sort()) : null,
  };
}

async function ensure(kind, definition, validateKind) {
  const resource = config[kind];
  let existing = null;
  try { existing = await resource.get(definition.id, 1); }
  catch (error) { if (!isNotFound(error)) throw error; }

  if (existing) {
    if (!sameConfigContent(kind, definition, existing)) {
      throw new Error(`drift: ${definition.id}@1 exists with different content (desired hash ${contentHash(definition).slice(0, 12)}). Refusing to overwrite; published versions are immutable.`);
    }
    if (existing.status === "published") return { id: definition.id, version: 1, status: "published", action: "already-published-identical" };
    if (existing.status === "archived") throw new Error(`${definition.id}@1 is archived (previous POC cleanup). Refusing to resurrect; a fresh POC needs a new version/id decision, not a silent reuse.`);
    // identical draft: fall through to publish
  } else {
    const validation = await config.validate({ kind: validateKind, record: definition });
    if (!validation.valid) throw new Error(`validation failed for ${definition.id}: ${JSON.stringify(validation.errors)}`);
    const created = await resource.create(definition);
    if (created.version !== 1) throw new Error(`${definition.id}: create allocated version ${created.version}, not 1 — a later version exists without v1. Nothing published; resolve manually.`);
  }
  const published = await resource.publish(definition.id, 1);
  if (published.status !== "published") throw new Error(`${definition.id}@1 publish returned ${published.status}`);
  return { id: definition.id, version: 1, status: "published", action: existing ? "published-identical-draft" : "created-and-published" };
}

const before = await snapshotUntouched();
// Mapping first: policy route references the published mapping profile.
const mapping = await ensure("mappingProfiles", definitions.mappingProfile, "mapping-profile");
const policy = await ensure("processingPolicies", definitions.processingPolicy, "processing-policy");
const after = await snapshotUntouched();
if (before.useCasesHash !== after.useCasesHash || before.workspaceHash !== after.workspaceHash) {
  throw new Error("preflight violation: use-case bindings or org workspace changed during bootstrap — investigate before proceeding");
}

const evidence = {
  at: new Date().toISOString(), baseUrl, sdkVersion,
  mappingProfile: { ...mapping, contentHash: contentHash(definitions.mappingProfile) },
  processingPolicy: { ...policy, contentHash: contentHash(definitions.processingPolicy) },
  pinned: PINNED, untouched: { useCaseCount: before.useCaseCount, useCasesHash: before.useCasesHash },
  note: "No org defaults or use-case bindings created/modified. Published versions immutable; cleanup archives only.",
};
atomicWriteJson(path.join(stateDir, "bootstrap-evidence.json"), evidence);
console.log(JSON.stringify(evidence, null, 2));
