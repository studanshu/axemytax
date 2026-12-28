// File-backed fake DocumentCore SDK for script-level tests. Records every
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
    return { id: definition.id, version, status: "draft" };
  },
  publish: async (id, version) => {
    const s = record({ method: `${kind}.publish`, id, version });
    s.config[`${kind}:${id}@${version}`].status = "published"; save(s);
    return { id, version, status: "published" };
  },
  archive: async (id, version) => {
    const s = record({ method: `${kind}.archive`, id, version });
    const rec = s.config[`${kind}:${id}@${version}`];
    if (!rec) throw notFound();
    rec.status = "archived"; save(s);
    return { id, version, status: "archived" };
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
    return { organizationId: process.env.FAKE_DC_ORG ?? "document-core-agent-staging", truncated: false, resources: {} };
  }
  async validate() { record({ method: "validate" }); return { valid: true, errors: [] }; }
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
                  createdAt: new Date().toISOString(),
                  externalRef: { type: input.externalRefType, id: input.externalRefId }, metadata: input.metadata };
          s.documents.push(doc); save(s);
        }
        await delay(Number(process.env.FAKE_DC_UPLOAD_DELAY_MS ?? 0));
        return { document: process.env.FAKE_DC_UPLOAD_NO_ORG === "1" ? { id: doc.id } : { id: doc.id, orgId: doc.orgId }, deduplicated };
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
        if (doc) doc.deletedAt = new Date().toISOString();
        save(s);
        await delay(Number(process.env.FAKE_DC_DELETE_DELAY_MS ?? 0));
        return { id, deletedAt: doc?.deletedAt ?? null };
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
          return { id, version: version ?? 1, status: "published",
                   orgId: process.env.FAKE_DC_CONSUMER_ORG ?? "document-core-agent-staging" };
        },
      },
    };
    this.fullProcessing = {
      start: async (documentId, input, options = {}) => {
        const s = record({ method: "fullProcessing.start", documentId, idempotencyKey: options.idempotencyKey });
        let run = s.runs.find((r) => r.idempotencyKey === options.idempotencyKey);
        if (!run) {
          run = { id: `run_fake_${s.runs.length + 1}`, documentId, idempotencyKey: options.idempotencyKey,
                  documentTypeVersion: 1,
                  createdAt: new Date().toISOString(),
                  status: process.env.FAKE_DC_STATUS ?? "awaiting-agent",
                  effectiveProcessing: { processingPolicyId: input.processingPolicyId, processingPolicyVersion: input.processingPolicyVersion,
                                         mappingProfileId: input.mappingProfileId, mappingProfileVersion: input.mappingProfileVersion,
                                         documentTypeId: input.declaredDocumentTypeId } };
          s.runs.push(run); save(s);
        }
        await delay(Number(process.env.FAKE_DC_START_DELAY_MS ?? 0));
        if (process.env.FAKE_DC_START_NO_RUNID === "1") return { status: run.status, effectiveProcessing: run.effectiveProcessing };
        return { fullProcessingRunId: run.id, status: run.status, effectiveProcessing: run.effectiveProcessing };
      },
      status: async (runId) => {
        record({ method: "fullProcessing.status", runId });
        const run = load().runs.find((r) => r.id === runId);
        return { status: process.env.FAKE_DC_STATUS ?? run?.status ?? "awaiting-agent",
                 fullProcessingRunId: runId, pipelineRunId: runId,
                 documentId: run?.documentId, effectiveProcessing: run?.effectiveProcessing };
      },
      result: async (runId) => {
        record({ method: "fullProcessing.result", runId });
        return { status: "complete", mappingResult: { id: "map_fake_1", output: { partner: {
          panNumber: "AAAPZ1234C", name: "SYNTHETIC TEST PARTNER", fatherName: "SYNTHETIC FATHER", dateOfBirth: "01/01/1990" } } } };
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
    return { ...packet, taskId: packet.taskId ?? taskId,
             orgId: process.env.FAKE_DC_WORKER_ORG ?? packet.orgId ?? "document-core-agent-staging" };
  }
  async heartbeat(claimed, leaseMs) {
    record({ method: "worker.heartbeat", taskId: claimed?.taskId });
    const s = load();
    // Fenced server probe: a rotated/stale token is rejected, exactly
    // like the real heartbeat endpoint. Tests seed s.serverFencingToken
    // to simulate rotation after the local claim was written.
    if (process.env.FAKE_DC_HEARTBEAT_FAIL === "1"
        || (s.serverFencingToken !== undefined && claimed?.fencingToken !== s.serverFencingToken)) {
      throw Object.assign(new Error("lease lost: fencing token stale (fake)"), { status: 409, code: "lease_lost" });
    }
    return { taskId: claimed?.taskId, status: "claimed",
             leaseExpiresAt: new Date(Date.now() + (leaseMs ?? 300_000)).toISOString() };
  }
}
