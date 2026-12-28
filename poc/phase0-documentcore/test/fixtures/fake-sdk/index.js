// File-backed fake DocumentCore SDK for script-level tests. Tightened to
// the real-shape standard (rounds 4-5): no absence-agreement defaults — an
// unseeded server packet stays absent, heartbeat requires a seeded
// server fencing token, status/result for an unknown run are not-found,
// and envelopes carry the identity fields the real staging envelope
// carries (run ids, documentId, effectiveProcessing; mappingResult
// org/profile). Records every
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
    s.config[`${kind}:${definition.id}@${version}`] = { ...structuredClone(definition), version, status: "draft", orgId: "document-core-agent-staging" };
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
    // Real register shape (round 5 P2-6): per-kind resources +
    // per-kind truncation state, never truncated/resources defaults.
    const register = (kind) => Object.entries(s.config)
      .filter(([k]) => k.startsWith(`${kind}:`))
      .map(([, rec]) => ({ id: rec.id, version: rec.version, status: rec.status }));
    return { organizationId: process.env.FAKE_DC_ORG ?? "document-core-agent-staging",
      truncated: { mappingProfiles: false, processingPolicies: false, documentTypes: false },
      resources: { mappingProfiles: register("mappingProfiles"),
                   processingPolicies: register("processingPolicies"),
                   documentTypes: [{ id: "pan", version: 1, status: "published" }] } };
  }
  async validate(input) {
    record({ method: "validate" });
    // Judged, never validate-anything (round 5 P2-6).
    const expected = { "mapping-profile": "axemytax-phase0-pan-to-partner",
                       "processing-policy": "axemytax-phase0-processing" };
    if (!expected[input?.kind] || input?.record?.id !== expected[input.kind]) {
      return { valid: false, errors: ["unknown kind or record id (fake)"] };
    }
    if (input.kind === "mapping-profile" && typeof input.record.fields !== "object") {
      return { valid: false, errors: ["mapping fields required (fake)"] };
    }
    if (input.kind === "processing-policy" && !Array.isArray(input.record.routes)) {
      return { valid: false, errors: ["policy routes required (fake)"] };
    }
    if (process.env.FAKE_DC_VALIDATE_ERRORS === "1") return { valid: true, errors: ["fake validation error"] };
    return { valid: true, errors: [] };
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
                  type: "pan", deletedAt: null,
                  createdAt: new Date().toISOString(),
                  externalRef: { type: input.externalRefType, id: input.externalRefId }, metadata: input.metadata };
          s.documents.push(doc); save(s);
        }
        await delay(Number(process.env.FAKE_DC_UPLOAD_DELAY_MS ?? 0));
        const receiptDoc = process.env.FAKE_DC_UPLOAD_NO_ORG === "1" ? { id: doc.id }
          : { id: doc.id, orgId: doc.orgId, type: doc.type ?? "pan",
              deletedAt: doc.deletedAt ?? null, externalRef: structuredClone(doc.externalRef) };
        if (process.env.FAKE_DC_UPLOAD_TYPE) receiptDoc.type = process.env.FAKE_DC_UPLOAD_TYPE;
        if (process.env.FAKE_DC_UPLOAD_DELETED_AT) receiptDoc.deletedAt = process.env.FAKE_DC_UPLOAD_DELETED_AT;
        if (process.env.FAKE_DC_UPLOAD_NO_EXTERNAL_REF === "1") delete receiptDoc.externalRef;
        return { document: receiptDoc, deduplicated };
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
        doc.deletedAt = process.env.FAKE_DC_DELETED_AT ?? new Date().toISOString();
        save(s);
        await delay(Number(process.env.FAKE_DC_DELETE_DELAY_MS ?? 0));
        return { id, orgId: doc.orgId, type: doc.type ?? "pan",
                 externalRef: structuredClone(doc.externalRef), deletedAt: doc.deletedAt };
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
          if (process.env.FAKE_DC_TYPE_404 === "1") throw notFound();
          return { id, version, status: "published",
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
                                         mappingProfileId: input.mappingProfileId, mappingProfileVersion: input.mappingProfileVersion,
                                         documentTypeId: input.declaredDocumentTypeId } };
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
                 status: run.status, effectiveProcessing: run.effectiveProcessing };
      },
      status: async (runId) => {
        record({ method: "fullProcessing.status", runId });
        const run = load().runs.find((r) => r.id === runId);
        if (!run) throw notFound();
        const envelope = { status: process.env.FAKE_DC_STATUS ?? run.status,
                 id: run.id, runId: run.id,
                 fullProcessingRunId: run.id, pipelineRunId: run.id,
                 documentId: run.documentId, effectiveProcessing: run.effectiveProcessing };
        if (process.env.FAKE_DC_STATUS_OTHER_RUN === "1") envelope.fullProcessingRunId = "run_OTHER";
        return envelope;
      },
      result: async (runId) => {
        record({ method: "fullProcessing.result", runId });
        const run = load().runs.find((r) => r.id === runId);
        if (!run) throw notFound();
        const envelope = { status: "complete",
          id: run.id, runId: run.id,
          fullProcessingRunId: run.id, pipelineRunId: run.id, documentId: run.documentId,
          effectiveProcessing: run.effectiveProcessing,
          extraction: { orgId: "document-core-agent-staging", documentId: run.documentId, runId: run.id },
          mappingResult: { id: "map_fake_1", orgId: "document-core-agent-staging",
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
        return envelope;
      },
    };
  }
}

export class AgentClient {
  constructor() {}
  async pending() { record({ method: "worker.pending" }); return { pending: 0, byStage: {} }; }
  async getTask(taskId) {
    record({ method: "worker.getTask", taskId });
    const s = load();
    // Tests seed the exact server-issued packet (s.serverPacket); the
    // worker-org env override simulates a credential from another org.
    const packet = structuredClone(s.serverPacket ?? {});
    // No absence defaults: unseeded packet fields stay absent. The
    // worker-org override simulates a credential from another org.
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
    return { taskId: claimed?.taskId, status: process.env.FAKE_DC_HEARTBEAT_STATUS ?? "claimed",
             leaseExpiresAt: new Date(Date.now() + (leaseMs ?? 300_000)).toISOString() };
  }
}
