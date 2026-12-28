// Shared valid persisted-state fixture for POC tests (round 6): decisions
// require valid state (pocStateErrors is the one judging path), keys bind
// baseRevisions, and known constants (partner-pan slot, pan@1, fixture
// hash) are judged — so test states are built through this helper instead
// of hand-made partial shapes. Assertions stay as written; fixtures got
// stricter, never weaker.
import {
  FIXTURE_LINES, idempotencyKey, pinnedFor, sha256, STAGING_BASE_URL, syntheticPdf,
} from "../../lib/core.mjs";
import { sampleApplication } from "../../lib/fixture.mjs";

export const ORG = "document-core-agent-staging";
export const FIXTURE_HASH = sha256(syntheticPdf(FIXTURE_LINES));
export const BASE_REVISIONS = { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 };
export const effFor = (extra = {}) => ({
  processingPolicyId: "axemytax-phase0-processing", processingPolicyVersion: 1,
  mappingProfileId: "axemytax-phase0-pan-to-partner", mappingProfileVersion: 1,
  documentTypeId: "pan", ...extra,
});
export function goodState({ seed = "script-test", generation = 1, sequence = 1,
                            configVersion = 1, writtenAt, receipts = {},
                            appliedMarker = null, application } = {}) {
  const app = application ?? sampleApplication(seed, generation);
  const binding = {
    applicationId: app.applicationId, partnerId: app.partners[0].partnerId,
    slot: "partner-pan", generation, sequence,
    mappingProfileVersion: configVersion,
    baseRevisions: Object.fromEntries(
      Object.entries(app.partners[0].fields).map(([f, r]) => [f, r.revision])),
  };
  const pinned = pinnedFor(configVersion);
  const keys = {
    upload: idempotencyKey({ operation: "upload", seed, ...binding, contentSha256: FIXTURE_HASH, pinned }),
    start: idempotencyKey({ operation: "start", seed, ...binding, contentSha256: FIXTURE_HASH, pinned }),
  };
  return {
    intent: {
      seed, orgId: ORG, contentSha256: FIXTURE_HASH, pinned,
      baseUrl: STAGING_BASE_URL, sdkVersion: "0.18.0",
      externalRef: { type: "axemytax-phase0-application",
                     id: `${app.applicationId}:${app.partners[0].partnerId}:partner-pan:g${generation}:s${sequence}` },
      keys, binding, writtenAt: writtenAt ?? new Date().toISOString(),
    },
    application: app, receipts, appliedMarker,
  };
}
export const runReceipts = (extra = {}) => ({ documentId: "doc-1", runId: "run-1",
  startStatus: "awaiting-agent", effectiveProcessing: effFor(), ...extra });
export function appliedState(opts = {}) {
  const state = goodState({ ...opts,
    receipts: runReceipts({ mappingResultId: "map-1", finalStatus: "complete",
      lastStatus: "complete" }) });
  state.application.appliedRuns = ["run-1"];
  state.appliedMarker = { runId: "run-1", at: new Date().toISOString(),
    outcome: "applied", duplicateOutcome: "duplicate" };
  // Canonical applied application (round 9 P2-3): marker, extracted
  // pan, slot sequence, conflicts and receipts are one atomic
  // reconcile write — the fixture now carries that coherent state
  // instead of the pre-reconcile fixture application beside a marker.
  if (!opts.application) {
    const partner = state.application.partners[0];
    partner.fields.panNumber = { value: "AAAPZ1234C", source: "extracted",
      revision: 1, tombstone: false,
      provenance: { documentId: "doc-1", runId: "run-1",
        slot: "partner-pan",
        mappingProfileId: "axemytax-phase0-pan-to-partner",
        mappingProfileVersion: state.intent.pinned.mappingProfileVersion } };
    partner.slotState = { "partner-pan": {
      generation: state.intent.binding.generation,
      lastAppliedSequence: state.intent.binding.sequence } };
    const conflict = (field, kind) => ({ runId: "run-1", field, kind,
      partnerId: state.intent.binding.partnerId,
      generation: state.intent.binding.generation, documentId: "doc-1",
      slot: "partner-pan", sequence: state.intent.binding.sequence });
    state.application.conflicts = [conflict("name", "manual-preserved"),
      conflict("fatherName", "confirmed-preserved")];
  }
  return state;
}
export const starterRequest = (extra = {}) => {
  const app = sampleApplication(extra.seed ?? "script-test", extra.generation ?? 1);
  return { seed: "script-test", generation: 1, sequence: 1, pinned: pinnedFor(1),
    contentSha256: FIXTURE_HASH, orgId: ORG, baseUrl: STAGING_BASE_URL,
    applicationId: app.applicationId, partnerId: app.partners[0].partnerId,
    slot: "partner-pan", ...extra };
};
export const registerEntry = (id, extra = {}) => ({ id, name: id, version: 1,
  status: "published", latestPublishedVersion: 1,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  versions: [{ version: 1, status: "published",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
  dependencies: [], referencedBy: [], summary: {}, ...extra });
export const WORKSPACE_KINDS = ["documentTypes", "documentVariants", "examples",
  "pipelines", "mappingProfiles", "reconciliationProfiles", "useCases"];
export const workspaceFor = (resources = {}) => ({ organizationId: ORG,
  truncated: Object.fromEntries(WORKSPACE_KINDS.map((k) => [k, false])),
  resources: Object.fromEntries(WORKSPACE_KINDS.map((k) => [k,
    resources[k] ?? (k === "documentTypes" ? [registerEntry("pan")] : [])])) });
