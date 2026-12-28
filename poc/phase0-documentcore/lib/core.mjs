// Phase 0 POC core — NON-PRODUCTION, disposable. Pure logic + local state
// primitives for the durable DocumentCore POC. No network, no credentials.
// Migration path: this module's reconcile/key/state semantics move into the
// future backend repo (Firestore transactions replace the local state file);
// see ../README.md and docs/intelligent-application-engine/phase-0-architecture.md.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

export const CONFIG_IDS = {
  mappingProfileId: "axemytax-phase0-pan-to-partner",
  processingPolicyId: "axemytax-phase0-processing",
};
export const PINNED = { documentTypeId: "pan", documentTypeVersion: 1, mappingProfileVersion: 1, processingPolicyVersion: 1 };

/** Canonical JSON (key-order independent) for content hashing/comparison. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}
export const sha256 = (input) => createHash("sha256").update(input).digest("hex");
export const contentHash = (value) => sha256(canonical(value));

/**
 * Deterministic idempotency key for one logical operation. Namespaced by
 * operation so an upload key can never collide with a start key, and bound
 * to fixture/application/partner/slot/content/pinned versions so a retry of
 * the SAME logical work replays while genuinely different work gets a
 * different key. Never mint a fresh key to escape an outcome-unknown.
 */
export function idempotencyKey({ operation, seed, applicationId, partnerId, slot, contentSha256, pinned = PINNED }) {
  for (const [name, value] of Object.entries({ operation, seed, applicationId, partnerId, slot, contentSha256 })) {
    if (typeof value !== "string" || value.trim() === "") throw new TypeError(`idempotencyKey: ${name} must be a non-empty string`);
  }
  // JSON-array encoding is unambiguous: no delimiter injection between fields.
  const parts = ["axemytax-phase0", operation, seed, applicationId, partnerId, slot, contentSha256, pinned];
  return `axemytax-phase0-${operation}-${sha256(JSON.stringify(parts)).slice(0, 40)}`;
}

/** Atomic JSON state write: temp file in same dir + fsync + rename + dir fsync, mode 0600. */
export function atomicWriteJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { renameSync(tmp, file); } catch (error) { rmSync(tmp, { force: true }); throw error; }
  const dirFd = openSync(path.dirname(file), "r");
  try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
}
export function readJson(file, fallback = null) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
}

/**
 * Single-resumer lock via atomic mkdir. A second concurrent resumer fails
 * closed. A lock older than staleMs (crashed holder) may be stolen once,
 * loudly, by the caller checking `stolen`.
 */
export function acquireLock(lockDir, { staleMs = 30 * 60 * 1000, now = Date.now() } = {}) {
  mkdirSync(path.dirname(lockDir), { recursive: true });
  const token = randomUUID();
  const claim = (stolen, ageMs) => {
    try {
      writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, token, at: new Date(now).toISOString() }), { mode: 0o600 });
    } catch (error) { rmSync(lockDir, { recursive: true, force: true }); throw error; }
    return {
      acquired: true, stolen, ageMs, token,
      // Holder proves liveness; steal requires silence for staleMs (default
      // 30 min, >> the resumer's clamped 15-min max wall clock).
      heartbeat: () => { try { const t = new Date(); utimesSync(lockDir, t, t); return true; } catch { return false; } },
      // Release only removes the lock if we still own it: a stolen-from
      // holder can never delete the new owner's lock.
      release: () => {
        try {
          const owner = JSON.parse(readFileSync(path.join(lockDir, "owner.json"), "utf8"));
          if (owner.token !== token) return false;
        } catch { return false; }
        rmSync(lockDir, { recursive: true, force: true });
        return true;
      },
    };
  };
  try { mkdirSync(lockDir); return claim(false, 0); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    const age = now - statSync(lockDir).mtimeMs;
    if (age <= staleMs) return { acquired: false, reason: "held", ageMs: age };
    rmSync(lockDir, { recursive: true, force: true });
    mkdirSync(lockDir);
    return claim(true, age);
  }
}

/**
 * Deterministic synthetic text-layer PDF. Fixed object layout, dates and
 * IDs: same input lines -> byte-identical output (content hash is stable,
 * which the idempotency-key derivation relies on).
 */
export function syntheticPdf(lines) {
  const escape = (s) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const stream = ["BT", "/F1 14 Tf", "72 760 Td", ...lines.flatMap((line, i) => (i === 0 ? [`(${escape(line)}) Tj`] : ["0 -22 Td", `(${escape(line)}) Tj`])), "ET"].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Title (AxeMyTax Phase 0 synthetic fixture) /CreationDate (D:20260101000000Z) /ModDate (D:20260101000000Z) >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 6 0 R /ID [<6178656d797461780000000000000000> <6178656d797461780000000000000000>] >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

/** Synthetic fixture lines. Format-valid PAN shape; obviously synthetic name. */
export const FIXTURE_LINES = [
  "INCOME TAX DEPARTMENT",
  "Permanent Account Number Card",
  "Name",
  "SYNTHETIC TEST PARTNER",
  "Father's Name",
  "SYNTHETIC FATHER",
  "Date of Birth",
  "01/01/1990",
  "Permanent Account Number",
  "AAAPZ1234C",
];

/**
 * Validate an identification output authored from packet OCR text: every
 * evidence quote must be a verbatim substring of the OCR text, field paths
 * allowlisted. This is the guard against authoring from fixture memory.
 */
export function validateIdentification(output, ocrText, { allowedPaths = ["panNumber", "name", "fatherName", "dateOfBirth"], requiredPaths = ["panNumber", "name"] } = {}) {
  const errors = [];
  if (output?.contractVersion !== "1") errors.push("contractVersion must be \"1\"");
  const fields = output?.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields) || Object.keys(fields).length === 0) {
    errors.push("fields must be a non-empty object");
    return { valid: false, errors };
  }
  for (const required of requiredPaths) if (!(required in fields)) errors.push(`required field missing: ${required}`);
  const squash = (v) => String(v).toUpperCase().replace(/[^A-Z0-9]/g, "");
  for (const [fieldPath, candidates] of Object.entries(fields)) {
    if (!allowedPaths.includes(fieldPath)) errors.push(`field not allowlisted: ${fieldPath}`);
    if (!Array.isArray(candidates) || candidates.length === 0) { errors.push(`${fieldPath}: no candidates`); continue; }
    for (const candidate of candidates) {
      const raw = candidate?.rawValue;
      if (typeof raw !== "string" || raw.trim() === "") { errors.push(`${fieldPath}: rawValue must be a non-blank string`); continue; }
      const quote = candidate.evidence?.quote;
      if (typeof quote !== "string" || quote.trim().length < 4) { errors.push(`${fieldPath}: evidence quote too short to be specific`); continue; }
      if (!ocrText.includes(quote)) { errors.push(`${fieldPath}: evidence quote is not a verbatim substring of OCR text`); continue; }
      // Value-quote binding: the quote must contain the value (exact or
      // normalized form) — a generic label quote cannot vouch for a value.
      if (!quote.includes(raw) && !squash(quote).includes(squash(raw))) {
        errors.push(`${fieldPath}: evidence quote does not contain the rawValue`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

// ---------- Reconciliation (provisional LLP partner model) ----------

export const PARTNER_FIELDS = ["panNumber", "name", "fatherName", "dateOfBirth"];

export function normalizeValue(field, value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return null; // object/array values are rejected, never coerced
  const text = String(value).trim();
  if (text === "") return null;
  if (field === "panNumber") {
    const pan = text.toUpperCase().replace(/[\s-]/g, "");
    return /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan) ? pan : null; // invalid shape = unresolved, never stored
  }
  if (field === "dateOfBirth") {
    const validDate = (y, m, d) => { const dt = new Date(Date.UTC(y, m - 1, d)); return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d; };
    const dmy = text.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
    if (dmy) return validDate(+dmy[3], +dmy[2], +dmy[1]) ? `${dmy[3]}-${dmy[2]}-${dmy[1]}` : null;
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso) return validDate(+iso[1], +iso[2], +iso[3]) ? text : null;
    return null; // unparseable DOB = unresolved, never stored verbatim
  }
  return text.replace(/\s+/g, " ");
}
const equalNormalized = (field, a, b) => {
  const na = normalizeValue(field, a); const nb = normalizeValue(field, b);
  if (na === null || nb === null) return na === nb;
  return field === "name" || field === "fatherName" ? na.toUpperCase() === nb.toUpperCase() : na === nb;
};

/** Extract partner.* values from a mapping output (nested or flat). */
export function partnerValuesFromMapping(output) {
  const source = output?.partner && typeof output.partner === "object" ? output.partner : (output ?? {});
  const values = {};
  for (const field of PARTNER_FIELDS) {
    const raw = source[field] ?? output?.[`partner.${field}`];
    values[field] = raw && typeof raw === "object" && "value" in raw ? raw.value : raw;
  }
  return values;
}

/**
 * Reconcile one mapping result into the application. Pure: returns a new
 * application object. Invariants (see architecture doc §Reconciliation):
 * manual/confirmed/cleared values are never overwritten by extraction;
 * null/missing extracted values never clear; duplicate run delivery is a
 * no-op via the applied-run registry; conflicts dedupe on (runId, field);
 * partner generation fencing + removed/post-submission quarantine;
 * provenance carries ids only, never raw identity values.
 */
export function reconcile(application, binding, mappingOutput) {
  if (!application || !Array.isArray(application.appliedRuns) || !Array.isArray(application.partners) || !Array.isArray(application.conflicts)) {
    throw new TypeError("reconcile: application must carry appliedRuns, partners and conflicts arrays");
  }
  if (!binding?.runId || !binding?.partnerId || typeof binding.baseRevision !== "number") {
    throw new TypeError("reconcile: binding requires runId, partnerId and numeric baseRevision");
  }
  if (!mappingOutput || typeof mappingOutput !== "object" || Array.isArray(mappingOutput)) {
    throw new TypeError("reconcile: mappingOutput must be an object");
  }
  const app = structuredClone(application);
  const { runId, partnerId, generation, slot, documentId, baseRevision, sequence } = binding;
  if (app.appliedRuns.includes(runId)) return { application: app, outcome: "duplicate", changes: [], conflictsAdded: [] };

  const partner = app.partners.find((p) => p.partnerId === partnerId);
  const quarantine = (reason) => {
    const conflict = { runId, field: "*", kind: "quarantined", reason, partnerId, generation };
    const added = app.conflicts.some((c) => c.runId === runId && c.field === "*") ? [] : [conflict];
    app.conflicts.push(...added);
    app.appliedRuns.push(runId);
    return { application: app, outcome: "quarantined", reason, changes: [], conflictsAdded: added };
  };
  if (!partner) return quarantine("partner-not-found");
  if (partner.removed) return quarantine("partner-removed");
  if (partner.generation !== generation) return quarantine("generation-mismatch");
  if (app.status === "submitted") return quarantine("post-submission");
  // Run-order fencing: a late older run never overwrites a newer applied run.
  if (typeof sequence === "number" && typeof partner.lastAppliedSequence === "number" && sequence <= partner.lastAppliedSequence) {
    return quarantine("stale-run-sequence");
  }

  const values = partnerValuesFromMapping(mappingOutput);
  const changes = []; const conflictsAdded = [];
  for (const field of PARTNER_FIELDS) {
    const extracted = normalizeValue(field, values[field]);
    if (extracted === null) { changes.push({ field, action: "skipped-null" }); continue; }
    const current = partner.fields[field] ?? { value: null, source: "empty", revision: 0, provenance: null, tombstone: false };
    if (current.tombstone || current.source === "cleared") { changes.push({ field, action: "preserved-cleared" }); continue; }
    if (current.source === "manual" || current.source === "confirmed") {
      if (equalNormalized(field, current.value, extracted)) { changes.push({ field, action: "confirmed-equal" }); continue; }
      const conflict = { runId, field, kind: `${current.source}-preserved`, partnerId, generation, documentId, slot };
      if (!app.conflicts.some((c) => c.runId === runId && c.field === field)) { app.conflicts.push(conflict); conflictsAdded.push(conflict); }
      changes.push({ field, action: `preserved-${current.source}-conflict` });
      continue;
    }
    if (current.source === "extracted" && current.revision > baseRevision) {
      // Field moved since this run's base: stale run cannot overwrite newer extracted value.
      const conflict = { runId, field, kind: "stale-base-revision", partnerId, generation, documentId, slot };
      if (!app.conflicts.some((c) => c.runId === runId && c.field === field)) { app.conflicts.push(conflict); conflictsAdded.push(conflict); }
      changes.push({ field, action: "preserved-newer-extracted-conflict" });
      continue;
    }
    // empty or previously extracted at/below base revision: populate/refresh.
    partner.fields[field] = {
      value: extracted,
      source: "extracted",
      revision: current.revision + 1,
      provenance: { documentId, runId, slot, mappingProfileId: CONFIG_IDS.mappingProfileId, mappingProfileVersion: PINNED.mappingProfileVersion },
      tombstone: false,
    };
    changes.push({ field, action: current.source === "empty" ? "populated" : "refreshed-extracted" });
  }
  if (typeof sequence === "number") partner.lastAppliedSequence = Math.max(partner.lastAppliedSequence ?? 0, sequence);
  app.appliedRuns.push(runId);
  return { application: app, outcome: "applied", changes, conflictsAdded };
}

/** Pure resume decision for a persisted intent + observed run status. */
export function decideResume(state, status) {
  if (!state?.intent) return { action: "no-intent" };
  if (state.appliedMarker) return { action: "already-applied" };
  if (!state.receipts?.documentId) return { action: "outcome-unknown-upload", note: "lookup by externalRef; never re-upload under a fresh key" };
  if (!state.receipts?.runId) return { action: "outcome-unknown-start", note: "replay start with the same deterministic idempotency key; never a fresh key" };
  switch (status) {
    case "uploaded": case "waiting": case "queued": case "processing": case "mapping": return { action: "poll" };
    case "partial": return { action: "stop-partial", note: "partial result surfaced for human review; never auto-applied" };
    case "awaiting-agent": return { action: "manual-poll" };
    case "awaiting-manual-review": return { action: "stop-manual-review" };
    case "complete": return { action: "fetch-result-reconcile" };
    case "failed": case "cancelled": return { action: "stop-terminal", status };
    default: return { action: "poll", note: `unrecognized status ${status}` };
  }
}

/** Namespaced Phase 0 config definitions (provisional LLP partner model). */
export function configDefinitions() {
  const field = (sourcePath, targetPath, extra = {}) => ({
    type: sourcePath === "dateOfBirth" ? "date" : "string",
    sources: [{ documentTypeId: "pan", fieldPath: sourcePath }],
    strategy: "deterministic",
    conflictPolicy: "review",
    targetPath,
    ...extra,
  });
  return {
    mappingProfile: {
      id: CONFIG_IDS.mappingProfileId,
      name: "AxeMyTax Phase 0 PAN to partner (provisional)",
      description: "Phase 0 POC only. Deterministic mapping of pan fields to provisional LLP partner.* fields. Archive after the POC run; published version is immutable.",
      documentTypeId: "pan",
      outputType: "object",
      fields: {
        panNumber: field("panNumber", "partner.panNumber", { required: true, sensitive: true, transform: { kind: "format", format: "uppercase" } }),
        name: field("name", "partner.name", { required: true, transform: { kind: "format", format: "trim" } }),
        fatherName: field("fatherName", "partner.fatherName", { transform: { kind: "format", format: "trim" } }),
        dateOfBirth: field("dateOfBirth", "partner.dateOfBirth"),
      },
    },
    processingPolicy: {
      id: CONFIG_IDS.processingPolicyId,
      name: "AxeMyTax Phase 0 processing (provisional)",
      description: "Phase 0 POC only. AI extraction + deterministic mapping for pan; classification AI with manual-review fallback (declared type skips classification in the POC). Archive after the POC run; published version is immutable.",
      classification: { strategy: "ai", fallback: { action: "manual-review" } },
      defaults: { extraction: { strategy: "ai" }, mapping: { strategy: "deterministic" } },
      routes: [{
        documentTypeId: "pan",
        extraction: { strategy: "ai", fallback: { action: "manual-review" } },
        mapping: { strategy: "deterministic" },
        mappingProfileId: CONFIG_IDS.mappingProfileId,
        mappingProfileVersion: PINNED.mappingProfileVersion,
      }],
      fallbackPolicy: { action: "manual-review" },
      aiProhibited: false,
      allowRuntimeOverrides: false,
      limits: { maxAttemptsPerStage: 3, maxAiCalls: 6 },
    },
  };
}

const SERVER_FIELDS = ["orgId", "version", "status", "createdAt", "updatedAt"];
/**
 * Compare a desired definition with a stored record. Explicit allowlist of
 * ignored differences, each server-materialized per document-core
 * examples/bootstrap.mjs: server-owned fields (orgId/version/status/
 * timestamps), mapping field defaults (sources/strategy/conflictPolicy),
 * and processing-policy derived DTO views (stages, defaultFallback, and
 * per-stage `provider` objects the server computes from strategy). Any
 * other difference — including a changed strategy/providerId — is drift
 * and fails closed. The `provider` strip is the one judgment call: if the
 * server ever stops deriving it, a provider-only change would compare
 * identical; strategy/providerId themselves are still compared.
 */
export function sameConfigContent(kind, definition, stored) {
  const stripped = { ...stored };
  for (const f of SERVER_FIELDS) delete stripped[f];
  const withDefaults = (record) => {
    const clone = structuredClone(record);
    if (kind === "mappingProfiles") for (const f of Object.values(clone.fields ?? {})) { f.sources ??= []; f.strategy ??= "deterministic"; f.conflictPolicy ??= "review"; }
    return clone;
  };
  if (kind === "processingPolicies") {
    delete stripped.stages; delete stripped.defaultFallback;
    const strip = (c) => { if (c && typeof c === "object") delete c.provider; };
    strip(stripped.classification); strip(stripped.defaults?.extraction); strip(stripped.defaults?.mapping);
    for (const route of stripped.routes ?? []) { strip(route.extraction); strip(route.mapping); }
  }
  return canonical(withDefaults(definition)) === canonical(withDefaults(stripped));
}

/** Environment-confusion guard: mutating scripts fail closed unless the
 * target is the allowlisted staging identity (base URL + SDK version, and
 * org id when supplied). Anything else requires the explicit override. */
export const STAGING_BASE_URL = "https://document-core-api-601209013010.asia-south1.run.app";
export const STAGING_ORG_ID = "document-core-agent-staging";
export const EXPECTED_SDK_VERSION = "0.18.0";
export function assertStagingEnvironment({ baseUrl, sdkVersion, orgId, override = false }) {
  if (override) return { ok: true, overridden: true };
  const problems = [];
  if (baseUrl !== STAGING_BASE_URL) problems.push(`base URL ${baseUrl} is not the allowlisted staging URL`);
  if (sdkVersion !== EXPECTED_SDK_VERSION) problems.push(`SDK version ${sdkVersion} !== ${EXPECTED_SDK_VERSION}`);
  if (orgId !== undefined && orgId !== STAGING_ORG_ID) problems.push(`org ${orgId} is not ${STAGING_ORG_ID}`);
  if (problems.length) throw new Error(`environment guard: ${problems.join("; ")}. Set PHASE0_ALLOW_NON_STAGING=1 only for a deliberate, reviewed non-staging run.`);
  return { ok: true, overridden: false };
}

/** Parse a bounded integer env value: NaN/Infinity/non-numeric rejected, clamped. */
export function boundedInt(value, { fallback, min, max, name }) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a finite number, got ${value}`);
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}
