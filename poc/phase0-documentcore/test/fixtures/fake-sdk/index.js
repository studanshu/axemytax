// File-backed fake DocumentCore SDK for script-level tests. Tightened to
// the real-shape standard (rounds 4-6): no absence-agreement defaults —
// an unseeded/mismatched server packet is not-found, heartbeat requires
// a seeded server fencing token and reports the real status "running",
// status/result for an unknown run are not-found, workspace register
// kinds/entries match the real shape (processingPolicies is not a
// register kind), documentTypes discovery knows only pan@1, pending is
// derived from seeded runs, upload/delete document type comes from the
// input/document never a pan default, and envelopes carry the identity
// fields the real staging envelope carries. Scope: fake validate is a
// schema-shape check for the two POC definitions, not publish-rule
// parity with the server; content identity is bootstrap's comparison.
// Records every
// call and resource in FAKE_DC_STATE so tests can assert exactly-once
// effects across real process crashes/concurrency. Delays apply AFTER
// recording the resource, reproducing the outcome-unknown crash window
// (server committed, client never saw the receipt).
import { readFileSync, writeFileSync } from "node:fs";
export const SDK_VERSION = "0.18.0";
export const orgAdminApiKey = (k) => k;
export const consumerApiKey = (k) => k;
export const workerCredential = (k) => k;
const stateFile = () => process.env.FAKE_DC_STATE;
const load = () => { try { return JSON.parse(readFileSync(stateFile(), "utf8")); } catch { return { calls: [], documents: [], runs: [], config: {} }; } };
const save = (s) => writeFileSync(stateFile(), JSON.stringify(s, null, 2));
const record = (entry) => { const s = load(); s.calls.push(entry); save(s); return s; };
const delay = async (ms) => { if (ms > 0) await new Promise((r) => setTimeout(r, ms)); };
const notFound = () => Object.assign(new Error("not found"), { status: 404 });
// Test-only extra-carrier injection: FAKE_DC_EXTRA_<SURFACE> JSON merged
// into that response so script judging of extra identity carriers is
// exercised end to end (round 7 P2-4).
const extra = (name) => {
  try { return process.env[name] ? JSON.parse(process.env[name]) : {}; }
  catch { return {}; }
};
const configKind = (kind) => ({
  get: async (id, version) => {
    record({ method: `${kind}.get`, id, version });
    if (process.env.FAKE_DC_GET_NULL === "1") return null;
    const rec = load().config[`${kind}:${id}@${version}`];
    if (!rec) throw notFound();
    return structuredClone(rec);
  },
  create: async (definition) => {
    const s = record({ method: `${kind}.create`, id: definition.id });
    const versions = Object.keys(s.config).filter((k) => k.startsWith(`${kind}:${definition.id}@`)).map((k) => Number(k.split("@")[1]));
    const version = (versions.length ? Math.max(...versions) : 0) + 1;
    const stored = { ...structuredClone(definition), version, status: "draft", orgId: "document-core-agent-staging",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    if (kind === "processingPolicies") {
      // Server-derived views, as on the real stored record (probe
      // 2026-12-28): stages object + defaultFallback.
      stored.stages = {
        classification: { strategy: definition.classification.strategy,
                          fallback: structuredClone(definition.classification.fallback) },
        informationIdentification: { strategy: definition.defaults.extraction.strategy },
        extraction: { strategy: definition.defaults.extraction.strategy },
        mapping: { strategy: definition.defaults.mapping.strategy },
      };
      stored.defaultFallback = structuredClone(definition.fallbackPolicy);
    }
    s.config[`${kind}:${definition.id}@${version}`] = stored;
    save(s);
    if (process.env.FAKE_DC_CREATE_NO_ORG === "1") return { id: definition.id, version, status: "draft" };
    if (process.env.FAKE_DC_CREATE_DRIFT === "1") return { id: definition.id, version, status: "draft", orgId: "document-core-agent-staging", name: "DRIFTED" };
    // Full stored record, like the real create response (round 5 P2-3:
    // identity-only returns hid created-content drift).
    return structuredClone(s.config[`${kind}:${definition.id}@${version}`]);
  },
  publish: async (id, version) => {
    const s = record({ method: `${kind}.publish`, id, version });
    const rec = s.config[`${kind}:${id}@${version}`];
    if (!rec) throw notFound();
    if (rec.status === "archived") {
      throw Object.assign(new Error("archived version cannot be republished (fake)"),
        { status: 409, code: "conflict" });
    }
    rec.status = "published"; save(s);
    if (process.env.FAKE_DC_PUBLISH_NO_ORG === "1") return { id, version, status: "published" };
    if (process.env.FAKE_DC_PUBLISH_DRIFT === "1") return { id, version, status: "published", orgId: rec.orgId, name: "DRIFTED" };
    return structuredClone(rec);
  },
  archive: async (id, version) => {
    const s = record({ method: `${kind}.archive`, id, version });
    const rec = s.config[`${kind}:${id}@${version}`];
    if (!rec) throw notFound();
    rec.status = "archived"; save(s);
    return structuredClone(rec);
  },
});
export class ConfigurationClient {
  constructor() {
    this.mappingProfiles = configKind("mappingProfiles");
    this.processingPolicies = configKind("processingPolicies");
    this.useCases = { listAll: async () => {
      record({ method: "useCases.listAll" });
      if (process.env.FAKE_DC_USECASES_404 === "1") throw notFound();
      return [];
    } };
  }
  async workspace() {
    const s = record({ method: "workspace" });
    const failAfter = process.env.FAKE_DC_WORKSPACE_FAIL_AFTER;
    if (failAfter !== undefined && s.calls.filter((c) => c.method === "workspace").length > Number(failAfter)) {
      throw Object.assign(new Error("workspace read failed (fake)"), { status: 503 });
    }
    // Real register shape (probe 2026-12-28): exactly seven kinds,
    // processingPolicies NOT among them, full register entries.
    const entry = (rec) => ({ id: rec.id, name: rec.name ?? rec.id,
      ...(rec.description ? { description: rec.description } : {}),
      version: rec.version, status: rec.status,
      latestPublishedVersion: rec.status === "draft" ? null : rec.version,
      createdAt: rec.createdAt ?? "2026-01-01T00:00:00.000Z",
      updatedAt: rec.updatedAt ?? "2026-01-01T00:00:00.000Z",
      versions: [{ version: rec.version, status: rec.status,
        createdAt: rec.createdAt ?? "2026-01-01T00:00:00.000Z",
        updatedAt: rec.updatedAt ?? "2026-01-01T00:00:00.000Z" }],
      dependencies: [], referencedBy: [], summary: {} });
    const register = (kind) => {
      // One register entry per id with every version record (real
      // shape); duplicate per-version entries would be incoherent.
      const byId = new Map();
      for (const [k, rec] of Object.entries(s.config)) {
        if (!k.startsWith(`${kind}:`)) continue;
        if (!byId.has(rec.id)) byId.set(rec.id, []);
        byId.get(rec.id).push(rec);
      }
      return [...byId.values()].map((records) => {
        const sorted = [...records].sort((a, b) => a.version - b.version);
        const latest = sorted[sorted.length - 1];
        const published = sorted.filter((r) => r.status === "published");
        return { ...entry(latest),
          latestPublishedVersion: published.length
            ? Math.max(...published.map((r) => r.version)) : null,
          versions: sorted.map((r) => ({ version: r.version, status: r.status,
            createdAt: r.createdAt ?? "2026-01-01T00:00:00.000Z",
            updatedAt: r.updatedAt ?? "2026-01-01T00:00:00.000Z" })) };
      });
    };
    const kinds = ["documentTypes", "documentVariants", "examples", "pipelines",
      "mappingProfiles", "reconciliationProfiles", "useCases"];
    return { organizationId: process.env.FAKE_DC_ORG ?? "document-core-agent-staging",
      truncated: Object.fromEntries(kinds.map((k) => [k, false])),
      resources: {
        documentTypes: [entry({ id: "pan", name: "PAN", version: 1, status: "published" })],
        documentVariants: [], examples: [], pipelines: [],
        mappingProfiles: register("mappingProfiles"),
        reconciliationProfiles: [], useCases: [],
      } };
  }
  async validate(input) {
    record({ method: "validate" });
    // Schema-shape validation for the two POC definitions (round 6
    // P2-8: drifted field targets / garbage limits previously
    // validated). Scope: this is not publish-rule parity — name/
    // description drift still validates, as on a real schema check;
    // bootstrap's content comparison is the identity gate.
    const errors = [];
    const expected = { "mapping-profile": "axemytax-phase0-pan-to-partner",
                       "processing-policy": "axemytax-phase0-processing" };
    if (!expected[input?.kind] || input?.record?.id !== expected[input.kind]) {
      return { kind: input?.kind ?? null, valid: false, errors: ["unknown kind or record id (fake)"], references: [] };
    }
    const record_ = input.record;
    if (input.kind === "mapping-profile") {
      if (record_.documentTypeId !== "pan" || record_.outputType !== "object") {
        errors.push("mapping documentTypeId/outputType (fake)");
      }
      const fields = record_.fields;
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) errors.push("mapping fields required (fake)");
      else {
        for (const field of ["panNumber", "name", "fatherName", "dateOfBirth"]) {
          const f = fields[field];
          if (!f || f.targetPath !== `partner.${field}` || f.strategy !== "deterministic"
              || !Array.isArray(f.sources) || f.sources.length !== 1
              || f.sources[0].documentTypeId !== "pan" || f.sources[0].fieldPath !== field) {
            errors.push(`mapping field ${field} shape (fake)`);
          }
        }
        if (Object.keys(fields).some((k) => !["panNumber", "name", "fatherName", "dateOfBirth"].includes(k))) {
          errors.push("mapping unknown field (fake)");
        }
      }
    }
    if (input.kind === "processing-policy") {
      if (record_.classification?.strategy !== "ai"
          || record_.defaults?.extraction?.strategy !== "ai"
          || record_.defaults?.mapping?.strategy !== "deterministic"
          || record_.fallbackPolicy?.action !== "manual-review"
          || record_.aiProhibited !== false || record_.allowRuntimeOverrides !== false) {
        errors.push("policy strategies/fallback/flags (fake)");
      }
      if (!Array.isArray(record_.routes) || record_.routes.length !== 1
          || record_.routes[0].documentTypeId !== "pan"
          || record_.routes[0].extraction?.strategy !== "ai"
          || record_.routes[0].extraction?.fallback?.action !== "manual-review"
          || record_.routes[0].mapping?.strategy !== "deterministic"
          || record_.routes[0].mappingProfileId !== "axemytax-phase0-pan-to-partner"
          || !Number.isInteger(record_.routes[0].mappingProfileVersion)
          || record_.routes[0].mappingProfileVersion < 1
          || record_.routes[0].mappingProfileVersion > 99) {
        errors.push("policy routes shape (fake)");
      }
      if (!record_.limits || !Number.isInteger(record_.limits.maxAttemptsPerStage)
          || record_.limits.maxAttemptsPerStage < 1
          || !Number.isInteger(record_.limits.maxAiCalls)
          || record_.limits.maxAiCalls < 1) {
        errors.push("policy limits must be positive integers (fake)");
      }
      if (record_.classification?.fallback?.action !== "manual-review"
          || record_.fallbackPolicy?.action !== "manual-review") {
        errors.push("policy fallback must be manual-review (fake)");
      }
    }
    // Reviewer sequence: valid:true WITH errors must still fail bootstrap.
    if (process.env.FAKE_DC_VALIDATE_ERRORS === "1") {
      return { kind: input.kind, valid: true, errors: ["fake validation error"], references: [] };
    }
    return { kind: input.kind, valid: errors.length === 0, errors, references: [],
             ...extra("FAKE_DC_EXTRA_VALIDATION") };
  }
}
export class ConsumerClient {
  constructor() {
    this.documents = {
      upload: async (input, options = {}) => {
        const s = record({ method: "documents.upload", idempotencyKey: options.idempotencyKey, externalRefId: input.externalRefId });
        let doc = s.documents.find((d) => d.idempotencyKey === options.idempotencyKey);
        const deduplicated = Boolean(doc);
        if (!doc) {
          doc = { id: `doc_fake_${s.documents.length + 1}`, idempotencyKey: options.idempotencyKey,
                  orgId: process.env.FAKE_DC_CONSUMER_ORG ?? "document-core-agent-staging",
                  // Document type comes from the upload input, never a
                  // pan default invented by the fake (round 6 P2-8).
                  ...(input.documentTypeId ?? input.documentType
                      ? { type: input.documentTypeId ?? input.documentType } : {}),
                  deletedAt: null,
                  createdAt: new Date().toISOString(),
                  externalRef: { type: input.externalRefType, id: input.externalRefId }, metadata: input.metadata };
          s.documents.push(doc); save(s);
        }
        await delay(Number(process.env.FAKE_DC_UPLOAD_DELAY_MS ?? 0));
        const receiptDoc = process.env.FAKE_DC_UPLOAD_NO_ORG === "1" ? { id: doc.id }
          : { id: doc.id, orgId: doc.orgId,
              ...(doc.type !== undefined ? { type: doc.type } : {}),
              deletedAt: doc.deletedAt ?? null, externalRef: structuredClone(doc.externalRef) };
        if (process.env.FAKE_DC_UPLOAD_TYPE) receiptDoc.type = process.env.FAKE_DC_UPLOAD_TYPE;
        if (process.env.FAKE_DC_UPLOAD_DELETED_AT) receiptDoc.deletedAt = process.env.FAKE_DC_UPLOAD_DELETED_AT;
        if (process.env.FAKE_DC_UPLOAD_NO_EXTERNAL_REF === "1") delete receiptDoc.externalRef;
        Object.assign(receiptDoc, extra("FAKE_DC_EXTRA_UPLOAD_DOC"));
        return { document: receiptDoc, deduplicated, ...extra("FAKE_DC_EXTRA_UPLOAD") };
      },
      iterate: async function* () { for (const doc of load().documents) yield structuredClone(doc); },
      list: async () => { record({ method: "documents.list" }); return { items: structuredClone(load().documents) }; },
      get: async (id) => {
        record({ method: "documents.get", id });
        const doc = load().documents.find((d) => d.id === id);
        if (!doc) throw notFound();
        return structuredClone(doc);
      },
      delete: async (id) => {
        const s = record({ method: "documents.delete", id });
        const doc = s.documents.find((d) => d.id === id);
        if (!doc) throw notFound();
        // Soft-delete is idempotent: an already-deleted document keeps
        // its original stamp, never restamps (round 7 P2-6).
        if (!doc.deletedAt) {
          doc.deletedAt = process.env.FAKE_DC_DELETED_AT ?? new Date().toISOString();
          save(s);
        }
        await delay(Number(process.env.FAKE_DC_DELETE_DELAY_MS ?? 0));
        return { id, orgId: doc.orgId,
                 ...(doc.type !== undefined ? { type: doc.type } : {}),
                 ...(doc.externalRef !== undefined ? { externalRef: structuredClone(doc.externalRef) } : {}),
                 deletedAt: doc.deletedAt, ...extra("FAKE_DC_EXTRA_DELETE") };
      },
      pipelineRuns: async (documentId) => {
        record({ method: "documents.pipelineRuns", documentId });
        return structuredClone(load().runs.filter((r) => r.documentId === documentId));
      },
    };
    this.configuration = {
      documentTypes: {
        get: async (id, version) => {
          record({ method: "consumer.documentTypes.get", id, version });
          // Discovery knows only pan@1 published; it never echoes the
          // requested id/version back as published (round 6 P2-8).
          if (process.env.FAKE_DC_TYPE_404 === "1" || id !== "pan" || version !== 1) throw notFound();
          return { id: "pan", version: 1, status: "published", name: "PAN",
                   orgId: process.env.FAKE_DC_CONSUMER_ORG ?? "document-core-agent-staging" };
        },
      },
    };
    this.fullProcessing = {
      start: async (documentId, input, options = {}) => {
        const s = record({ method: "fullProcessing.start", documentId, idempotencyKey: options.idempotencyKey });
        if (!input?.declaredDocumentTypeId || !input?.mappingProfileId
            || !input?.processingPolicyId || !input?.mappingProfileVersion
            || !input?.processingPolicyVersion) {
          throw Object.assign(new Error("start input identity required (fake)"), { status: 400, code: "invalid_request" });
        }
        // The fake org knows exactly pan@1 and the two POC configs; a
        // declared aadhaar or foreign profile/policy is rejected, never
        // minted with a hardcoded typeResolution version (round 6 P2-8).
        if (input.declaredDocumentTypeId !== "pan"
            || input.mappingProfileId !== "axemytax-phase0-pan-to-partner"
            || input.processingPolicyId !== "axemytax-phase0-processing"
            || !Number.isInteger(input.mappingProfileVersion)
            || input.mappingProfileVersion < 1 || input.mappingProfileVersion > 99
            || !Number.isInteger(input.processingPolicyVersion)
            || input.processingPolicyVersion < 1 || input.processingPolicyVersion > 99) {
          throw Object.assign(new Error("start input names unknown type/config (fake)"), { status: 400, code: "invalid_request" });
        }
        const startDoc = s.documents.find((d) => d.id === documentId);
        if (startDoc && (startDoc.deletedAt
            || startDoc.orgId !== (process.env.FAKE_DC_CONSUMER_ORG ?? "document-core-agent-staging"))) {
          throw Object.assign(new Error("start document deleted or other-org (fake)"),
            { status: 409, code: "conflict" });
        }
        let run = s.runs.find((r) => r.idempotencyKey === options.idempotencyKey);
        if (!run) {
          if (!s.documents.some((d) => d.id === documentId)) throw notFound();
          run = { id: `run_fake_${s.runs.length + 1}`, documentId, idempotencyKey: options.idempotencyKey,
                  orgId: process.env.FAKE_DC_CONSUMER_ORG ?? "document-core-agent-staging",
                  declaredDocumentTypeId: input.declaredDocumentTypeId,
                  typeResolution: { status: "declared", documentTypeId: input.declaredDocumentTypeId, documentTypeVersion: 1 },
                  documentTypeVersion: 1,
                  createdAt: new Date().toISOString(),
                  status: process.env.FAKE_DC_STATUS ?? "awaiting-agent",
                  effectiveProcessing: { processingPolicyId: input.processingPolicyId, processingPolicyVersion: input.processingPolicyVersion,
                                         orgPolicy: { id: input.processingPolicyId, version: input.processingPolicyVersion },
                                         useCasePolicy: null, useCaseId: null, useCaseVersion: null,
                                         documentTypeId: input.declaredDocumentTypeId, documentVariantId: null,
                                         persistedOverrides: null, runtimeOverride: null, mappingRunId: null,
                                         aiProhibited: false, fullProcessing: true,
                                         limits: { maxAttemptsPerStage: 3, maxAiCalls: 6 },
                                         phase: 2, revision: 1,
                                         stages: [
                                           { stage: "classification", slot: "classification", strategy: "ai", requestedStrategy: "ai",
                                             providerId: "external-ai-agent", providerVersion: "1",
                                             provider: { adapter: "external-ai-agent", version: "1" },
                                             providerKind: "ai", executionStrategy: "worker-pull", workerPool: "document-intelligence",
                                             source: "org-classification", maxAttempts: 2,
                                             fallback: [{ action: "manual-review", maxAttempts: 1 }], fallbackUsed: false },
                                           { stage: "extraction", slot: "informationIdentification", strategy: "ai", requestedStrategy: "ai",
                                             providerId: "external-ai-agent", providerVersion: "1",
                                             provider: { adapter: "external-ai-agent", version: "1" },
                                             providerKind: "ai", executionStrategy: "worker-pull", workerPool: "document-intelligence",
                                             source: "org-type-route", maxAttempts: 2,
                                             fallback: [{ action: "manual-review", maxAttempts: 1 }], fallbackUsed: false },
                                           { stage: "mapping", slot: "mapping", strategy: "deterministic", requestedStrategy: "deterministic",
                                             providerId: "deterministic", providerVersion: "4",
                                             provider: { adapter: "deterministic", version: "4" },
                                             providerKind: "deterministic", executionStrategy: "direct", workerPool: null,
                                             source: "org-type-route", maxAttempts: 2,
                                             fallback: [{ action: "manual-review", maxAttempts: 1 }], fallbackUsed: false },
                                         ],
                                         mappingProfileId: input.mappingProfileId, mappingProfileVersion: input.mappingProfileVersion } };
          s.runs.push(run); save(s);
        }
        await delay(Number(process.env.FAKE_DC_START_DELAY_MS ?? 0));
        // Acceptance identity comes from the RUN record, never echoed
        // from the request (round 5 P2-6).
        if (process.env.FAKE_DC_START_NO_RUNID === "1") return { status: run.status, documentId: run.documentId, effectiveProcessing: run.effectiveProcessing };
        if (process.env.FAKE_DC_START_WRONG_EFF === "1") {
          // Reviewer replay sequence: absent status + all-wrong pins.
          return { fullProcessingRunId: run.id, documentId: run.documentId,
                   effectiveProcessing: { processingPolicyId: "WRONG", processingPolicyVersion: 999,
                     mappingProfileId: "WRONG", mappingProfileVersion: 999, documentTypeId: "WRONG" } };
        }
        return { id: run.id, runId: run.id, fullProcessingRunId: run.id, pipelineRunId: run.id,
                 documentId: run.documentId,
                 status: run.status, effectiveProcessing: run.effectiveProcessing,
                 ...extra("FAKE_DC_EXTRA_ACCEPTANCE") };
      },
      status: async (runId) => {
        record({ method: "fullProcessing.status", runId });
        const run = load().runs.find((r) => r.id === runId);
        if (!run) throw notFound();
        const status = process.env.FAKE_DC_STATUS ?? run.status;
        const envelope = { status,
                 runStatus: status === "complete" ? "succeeded" : status === "failed" ? "failed" : "running",
                 mappingStatus: status,
                 id: run.id, runId: run.id,
                 fullProcessingRunId: run.id, pipelineRunId: run.id,
                 documentId: run.documentId, effectiveProcessing: run.effectiveProcessing };
        if (process.env.FAKE_DC_STATUS_OTHER_RUN === "1") envelope.fullProcessingRunId = "run_OTHER";
        return { ...envelope, ...extra("FAKE_DC_EXTRA_STATUS") };
      },
      result: async (runId) => {
        record({ method: "fullProcessing.result", runId });
        const run = load().runs.find((r) => r.id === runId);
        if (!run) throw notFound();
        if (["failed", "cancelled"].includes(run.status)) {
          throw Object.assign(new Error(`run ${run.status}; no complete result (fake)`),
            { status: 409, code: "conflict" });
        }
        const envelope = { status: "complete",
          id: run.id, runId: run.id,
          fullProcessingRunId: run.id, pipelineRunId: run.id, documentId: run.documentId,
          effectiveProcessing: run.effectiveProcessing,
          extraction: { id: "ext_fake_1", orgId: "document-core-agent-staging", documentId: run.documentId,
            pipelineRunId: run.id, resolutionStatus: "complete",
            classification: { documentTypeId: "pan", documentTypeVersion: 1, provenance: "supplied" } },
          mappingResult: { id: "map_fake_1", orgId: "document-core-agent-staging", status: "complete",
            input: { extractionIds: ["ext_fake_1"] },
            documentId: run.documentId, runId: run.id,
            profileId: run.effectiveProcessing.mappingProfileId,
            profileVersion: run.effectiveProcessing.mappingProfileVersion,
            output: { partner: {
              panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER", fatherName: "SYNTHETIC FATHER", dateOfBirth: "01/01/1990" } } } };
        if (process.env.FAKE_DC_RESULT_OTHER_IDENTITY === "1") {
          // Reviewer sequence: other run/document/org + empty mapping.
          envelope.fullProcessingRunId = "run_OTHER"; envelope.pipelineRunId = "run_OTHER";
          envelope.documentId = "doc_OTHER"; envelope.mappingResult.orgId = "OTHER-ORG";
          envelope.mappingResult.output = {};
        }
        if (process.env.FAKE_DC_RESULT_EMPTY_MAPPING === "1") envelope.mappingResult.output = {};
        return { ...envelope, ...extra("FAKE_DC_EXTRA_RESULT") };
      },
    };
  }
}

export class AgentClient {
  constructor() {}
  async pending() {
    record({ method: "worker.pending" });
    // Derived from seeded runs, never a hardcoded 0 (round 6 P2-8).
    const pending = load().runs.filter((r) => r.status === "awaiting-agent").length;
    return { pending, byStage: pending ? { "information-identification": pending } : {} };
  }
  async getTask(taskId) {
    record({ method: "worker.getTask", taskId });
    const s = load();
    // Tests seed the exact server-issued packet (s.serverPacket); the
    // worker-org env override simulates a credential from another org.
    // Unseeded or mismatched packet is not-found, never {} agreement
    // (round 6 P2-8). The worker-org override simulates a credential
    // from another org.
    if (!s.serverPacket || s.serverPacket.taskId !== taskId) throw notFound();
    const packet = structuredClone(s.serverPacket);
    if (process.env.FAKE_DC_WORKER_ORG) packet.orgId = process.env.FAKE_DC_WORKER_ORG;
    return packet;
  }
  async heartbeat(claimed, leaseMs) {
    record({ method: "worker.heartbeat", taskId: claimed?.taskId });
    const s = load();
    // Fenced server probe: a rotated/stale token is rejected, exactly
    // like the real heartbeat endpoint. Tests seed s.serverFencingToken
    // to simulate rotation after the local claim was written.
    if (process.env.FAKE_DC_HEARTBEAT_FAIL === "1"
        || s.serverFencingToken === undefined
        || claimed?.fencingToken !== s.serverFencingToken) {
      throw Object.assign(new Error("lease lost: fencing token stale (fake)"), { status: 409, code: "lease_lost" });
    }
    return { taskId: claimed?.taskId, status: process.env.FAKE_DC_HEARTBEAT_STATUS ?? "running",
             leaseExpiresAt: new Date(Date.now() + (leaseMs ?? 300_000)).toISOString(),
             ...extra("FAKE_DC_EXTRA_HEARTBEAT") };
  }
}
