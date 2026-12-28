// Phase 0 POC core — NON-PRODUCTION, disposable. Pure logic + local state
// primitives for the durable DocumentCore POC. No network, no credentials.
// Migration path: this module's reconcile/key/state semantics move into the
// future backend repo (Firestore transactions replace the local state file);
// see ../README.md and docs/intelligent-application-engine/phase-0-architecture.md.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  const parts = ["axemytax-phase0", operation, seed, applicationId, partnerId, slot, contentSha256, canonical(pinned)];
  return `axemytax-phase0-${operation}-${sha256(parts.join("\n")).slice(0, 40)}`;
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
  renameSync(tmp, file);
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
export function acquireLock(lockDir, { staleMs = 10 * 60 * 1000, now = Date.now() } = {}) {
  mkdirSync(path.dirname(lockDir), { recursive: true });
  try {
    mkdirSync(lockDir);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const age = now - statSync(lockDir).mtimeMs;
    if (age <= staleMs) return { acquired: false, reason: "held", ageMs: age };
    rmSync(lockDir, { recursive: true, force: true });
    mkdirSync(lockDir);
    writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, at: new Date(now).toISOString() }), { mode: 0o600 });
    return { acquired: true, stolen: true, ageMs: age, release: () => rmSync(lockDir, { recursive: true, force: true }) };
  }
  writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, at: new Date(now).toISOString() }), { mode: 0o600 });
  return { acquired: true, stolen: false, release: () => rmSync(lockDir, { recursive: true, force: true }) };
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
export function validateIdentification(output, ocrText, allowedPaths = ["panNumber", "name", "fatherName", "dateOfBirth"]) {
  const errors = [];
  if (output?.contractVersion !== "1") errors.push("contractVersion must be \"1\"");
  for (const [fieldPath, candidates] of Object.entries(output?.fields ?? {})) {
    if (!allowedPaths.includes(fieldPath)) errors.push(`field not allowlisted: ${fieldPath}`);
    if (!Array.isArray(candidates) || candidates.length === 0) { errors.push(`${fieldPath}: no candidates`); continue; }
    for (const candidate of candidates) {
      if (!candidate.rawValue) errors.push(`${fieldPath}: missing rawValue`);
      const quote = candidate.evidence?.quote;
      if (!quote || !ocrText.includes(quote)) errors.push(`${fieldPath}: evidence quote is not a verbatim substring of OCR text`);
      else if (candidate.rawValue && !quote.includes(candidate.rawValue) && !ocrText.includes(candidate.rawValue)) {
        errors.push(`${fieldPath}: rawValue not present in OCR text`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

// ---------- Reconciliation (provisional LLP partner model) ----------

export const PARTNER_FIELDS = ["panNumber", "name", "fatherName", "dateOfBirth"];

export function normalizeValue(field, value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (text === "") return null;
  if (field === "panNumber") return text.toUpperCase().replace(/[\s-]/g, "");
  if (field === "dateOfBirth") {
    const dmy = text.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
    if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso) return text;
    return text;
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
  const app = structuredClone(application);
  const { runId, partnerId, generation, slot, documentId } = binding;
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
    // empty or previously extracted: extraction may populate/refresh.
    partner.fields[field] = {
      value: extracted,
      source: "extracted",
      revision: current.revision + 1,
      provenance: { documentId, runId, slot, mappingProfileId: CONFIG_IDS.mappingProfileId, mappingProfileVersion: PINNED.mappingProfileVersion },
      tombstone: false,
    };
    changes.push({ field, action: current.source === "empty" ? "populated" : "refreshed-extracted" });
  }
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
    case "queued": case "processing": case "mapping": return { action: "poll" };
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
/** Compare a desired definition with a stored record, ignoring server-owned
 * fields and materialized defaults (mirrors document-core examples/bootstrap.mjs). */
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
