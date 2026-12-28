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
/** Pinned config versions for a POC config version (v1 archived after the
 * first run; a rerun publishes v2 rather than resurrecting archived v1). */
export const pinnedFor = (configVersion = 1) => ({ ...PINNED, mappingProfileVersion: configVersion, processingPolicyVersion: configVersion });
/** DocumentCore idempotency-record retention horizon. */
export const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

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
 * Deterministic idempotency key for ONE logical operation. Identity =
 * operation + fixture seed + application/partner/slot + document
 * GENERATION + run SEQUENCE + content hash + pinned versions. A retry of
 * the same logical operation (same generation+sequence) replays; an
 * intentional new processing (new sequence, or partner replaced at a new
 * generation — including A(gen1) -> B(gen2) -> A(gen3) with identical
 * content) is a different logical operation and gets a different key.
 * Never mint a fresh key to escape an outcome-unknown: recovery replays
 * this key inside the retention horizon and reconciles by lookup after it.
 */
export function idempotencyKey({ operation, seed, applicationId, partnerId, slot, generation, sequence, contentSha256, pinned = PINNED }) {
  for (const [name, value] of Object.entries({ operation, seed, applicationId, partnerId, slot, contentSha256 })) {
    if (typeof value !== "string" || value.trim() === "") throw new TypeError(`idempotencyKey: ${name} must be a non-empty string`);
  }
  for (const [name, value] of Object.entries({ generation, sequence })) {
    if (!Number.isInteger(value) || value < 1) throw new TypeError(`idempotencyKey: ${name} must be a positive integer (logical-operation identity)`);
  }
  // JSON-array encoding is unambiguous: no delimiter injection between fields.
  const parts = ["axemytax-phase0", operation, seed, applicationId, partnerId, slot, generation, sequence, contentSha256, pinned];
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
 * ONE common lock for every mutation of the same POC state (starter,
 * resumer, cleanup, bootstrap, completion). Split locks (run.lock vs
 * resume.lock) let starter+resumer and starter+cleanup mutate the same
 * state concurrently; atomic file writes do not prevent logical races.
 */
export const COMMON_LOCK_NAME = "state.lock";
export const stateLockPath = (stateDir) => path.join(stateDir, COMMON_LOCK_NAME);

/**
 * Lock via atomic mkdir + owner token. Second writer fails closed.
 * Stale takeover is race-safe: contenders first observe the stale owner
 * token, then rename the lock dir to a unique trash path — rename is
 * atomic, exactly one contender wins it; losers see ENOENT/EEXIST and
 * fail closed. The winner verifies the moved dir really is the stale
 * owner it observed (not a fresh lock created in between); on mismatch
 * it restores and fails closed. Ownership fencing: heartbeat/release/
 * assertOwned are token-checked, and callers MUST assertOwned() before
 * every external mutation, so a holder whose lock was taken over (or
 * moved) aborts before writing externally, never after.
 */
export function acquireLock(lockDir, { staleMs = 30 * 60 * 1000, now = Date.now() } = {}) {
  mkdirSync(path.dirname(lockDir), { recursive: true });
  const token = randomUUID();
  const readOwner = (dir) => { try { return JSON.parse(readFileSync(path.join(dir, "owner.json"), "utf8")); } catch { return null; } };
  const handle = (stolen, ageMs) => ({
    acquired: true, stolen, ageMs, token,
    // Liveness proof, ownership-checked: a stale ex-holder's heartbeat
    // must not refresh the new owner's lock.
    heartbeat: () => {
      if (readOwner(lockDir)?.token !== token) return false;
      try { const t = new Date(); utimesSync(lockDir, t, t); return true; } catch { return false; }
    },
    // Fencing check validated BEFORE an external mutation.
    assertOwned: () => {
      if (readOwner(lockDir)?.token !== token) {
        throw new Error("lock ownership lost (taken over or released); refusing to mutate external state");
      }
      return true;
    },
    // Release moves the lock aside atomically and verifies the moved
    // owner is us before deleting; a stolen-from holder can never delete
    // the new owner's lock.
    release: () => {
      if (readOwner(lockDir)?.token !== token) return false;
      const trash = `${lockDir}.release-${token}`;
      try { renameSync(lockDir, trash); } catch { return false; }
      if (readOwner(trash)?.token !== token) {
        try { renameSync(trash, lockDir); } catch { /* a newer lock exists; leave trash for forensics */ }
        return false;
      }
      rmSync(trash, { recursive: true, force: true });
      return true;
    },
  });
  const claim = (stolen, ageMs) => {
    try {
      writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, token, at: new Date(now).toISOString() }), { mode: 0o600 });
    } catch (error) { rmSync(lockDir, { recursive: true, force: true }); throw error; }
    return handle(stolen, ageMs);
  };
  try { mkdirSync(lockDir); return claim(false, 0); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  // Held: steal only after staleMs of silence (heartbeat mtime).
  let age; let observed;
  try { age = now - statSync(lockDir).mtimeMs; observed = readOwner(lockDir); }
  catch { return { acquired: false, reason: "held", ageMs: 0 }; } // vanished mid-check: fail closed, caller retries
  if (age <= staleMs) return { acquired: false, reason: "held", ageMs: age };
  const trash = `${lockDir}.stale-${token}`;
  try { renameSync(lockDir, trash); }
  catch { return { acquired: false, reason: "takeover-lost", ageMs: age }; } // another contender won the rename
  const moved = readOwner(trash);
  if (!observed?.token || moved?.token !== observed.token) {
    // We moved a lock that is not the stale one we observed (a fresh
    // owner slipped in). Restore it and fail closed; the fresh owner's
    // assertOwned fencing covers the brief window.
    try { renameSync(trash, lockDir); } catch { /* newer lock present; leave trash */ }
    return { acquired: false, reason: "takeover-lost", ageMs: age };
  }
  try { mkdirSync(lockDir); }
  catch { rmSync(trash, { recursive: true, force: true }); return { acquired: false, reason: "takeover-lost", ageMs: age }; }
  rmSync(trash, { recursive: true, force: true });
  return claim(true, age);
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
      // Empty-normalized values ("---", "///") squash to "" and would
      // "match" any quote; reject before binding.
      if (squash(raw) === "") { errors.push(`${fieldPath}: rawValue has no alphanumeric content`); continue; }
      // Field-format checks: a PAN-shaped field must carry a PAN, a DOB a
      // real date, a name at least one letter. Format-invalid evidence is
      // rejected here, not stored and reconciled later.
      if (normalizeValue(fieldPath, raw) === null) { errors.push(`${fieldPath}: rawValue fails field-format check`); continue; }
      if ((fieldPath === "name" || fieldPath === "fatherName") && !/[A-Za-z]/.test(raw)) {
        errors.push(`${fieldPath}: name rawValue must contain a letter`); continue;
      }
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
 * binding applicationId must match the application; ordering fences are
 * per document SLOT (generation + sequence), so PAN and Aadhaar for the
 * same partner completing out of order both apply while a stale
 * generation/sequence for the SAME slot quarantines; field freshness is
 * judged against per-field baseRevisions snapshots (never a max across
 * independently-incremented field revisions); manual/confirmed/cleared
 * values are never overwritten; null never clears; duplicate run
 * delivery is a no-op; conflicts dedupe on (runId, field); provenance
 * carries ids only, never raw identity values.
 */
export function reconcile(application, binding, mappingOutput) {
  if (!application || !Array.isArray(application.appliedRuns) || !Array.isArray(application.partners) || !Array.isArray(application.conflicts)) {
    throw new TypeError("reconcile: application must carry appliedRuns, partners and conflicts arrays");
  }
  if (!binding?.runId || !binding?.partnerId || !binding?.applicationId || !binding?.slot
      || !Number.isInteger(binding.generation) || !Number.isInteger(binding.sequence)
      || !binding.baseRevisions || typeof binding.baseRevisions !== "object" || Array.isArray(binding.baseRevisions)) {
    throw new TypeError("reconcile: binding requires runId, applicationId, partnerId, slot, integer generation+sequence and per-field baseRevisions (legacy scalar baseRevision is rejected)");
  }
  if (!mappingOutput || typeof mappingOutput !== "object" || Array.isArray(mappingOutput)) {
    throw new TypeError("reconcile: mappingOutput must be an object");
  }
  const app = structuredClone(application);
  const { runId, applicationId, partnerId, generation, slot, documentId, baseRevisions, sequence } = binding;
  if (app.appliedRuns.includes(runId)) return { application: app, outcome: "duplicate", changes: [], conflictsAdded: [] };

  const quarantine = (reason) => {
    const conflict = { runId, field: "*", kind: "quarantined", reason, partnerId, generation, slot };
    const added = app.conflicts.some((c) => c.runId === runId && c.field === "*") ? [] : [conflict];
    app.conflicts.push(...added);
    app.appliedRuns.push(runId);
    return { application: app, outcome: "quarantined", reason, changes: [], conflictsAdded: added };
  };
  if (applicationId !== app.applicationId) return quarantine("application-mismatch");
  const partner = app.partners.find((p) => p.partnerId === partnerId);
  if (!partner) return quarantine("partner-not-found");
  if (partner.removed) return quarantine("partner-removed");
  if (partner.generation !== generation) return quarantine("generation-mismatch");
  if (app.status === "submitted") return quarantine("post-submission");
  // Slot-level fencing: each document slot fences its own generation and
  // sequence. A different slot's progress never fences this one.
  partner.slotState ??= {};
  // Legacy migration: partner-level lastAppliedSequence (pre-slot model)
  // seeds only the slot it is first observed with, never other slots.
  if (typeof partner.lastAppliedSequence === "number" && !partner.slotState[slot]) {
    partner.slotState[slot] = { generation, lastAppliedSequence: partner.lastAppliedSequence };
    delete partner.lastAppliedSequence;
  }
  const slotState = partner.slotState[slot];
  if (slotState && generation < slotState.generation) return quarantine("stale-slot-generation");
  if (slotState && generation === slotState.generation && sequence <= slotState.lastAppliedSequence) {
    return quarantine("stale-run-sequence");
  }

  const values = partnerValuesFromMapping(mappingOutput);
  const changes = []; const conflictsAdded = [];
  const addConflict = (field, kind) => {
    const conflict = { runId, field, kind, partnerId, generation, documentId, slot };
    if (!app.conflicts.some((c) => c.runId === runId && c.field === field)) { app.conflicts.push(conflict); conflictsAdded.push(conflict); }
  };
  for (const field of PARTNER_FIELDS) {
    const extracted = normalizeValue(field, values[field]);
    if (extracted === null) { changes.push({ field, action: "skipped-null" }); continue; }
    const current = partner.fields[field] ?? { value: null, source: "empty", revision: 0, provenance: null, tombstone: false };
    if (current.tombstone || current.source === "cleared") { changes.push({ field, action: "preserved-cleared" }); continue; }
    if (current.source === "manual" || current.source === "confirmed") {
      if (equalNormalized(field, current.value, extracted)) { changes.push({ field, action: "confirmed-equal" }); continue; }
      addConflict(field, `${current.source}-preserved`);
      changes.push({ field, action: `preserved-${current.source}-conflict` });
      continue;
    }
    // Per-field snapshot: this field moved since the run started iff its
    // own revision exceeds its own snapshot. A missing snapshot fails
    // closed (conflict), never defaults to another field's revision.
    const base = baseRevisions[field];
    if (typeof base !== "number") {
      addConflict(field, "missing-base-revision");
      changes.push({ field, action: "preserved-missing-base-revision-conflict" });
      continue;
    }
    if (current.source === "extracted" && current.revision > base) {
      addConflict(field, "stale-base-revision");
      changes.push({ field, action: "preserved-newer-extracted-conflict" });
      continue;
    }
    partner.fields[field] = {
      value: extracted,
      source: "extracted",
      revision: current.revision + 1,
      provenance: { documentId, runId, slot, mappingProfileId: CONFIG_IDS.mappingProfileId, mappingProfileVersion: binding.mappingProfileVersion ?? PINNED.mappingProfileVersion },
      tombstone: false,
    };
    changes.push({ field, action: current.source === "empty" ? "populated" : "refreshed-extracted" });
  }
  partner.slotState[slot] = { generation, lastAppliedSequence: Math.max(slotState?.generation === generation ? slotState.lastAppliedSequence : 0, sequence) };
  app.appliedRuns.push(runId);
  return { application: app, outcome: "applied", changes, conflictsAdded };
}

/**
 * Pure resume decision for a persisted intent + observed run status.
 * Outcome-unknown recovery is retention-aware: inside DocumentCore's 24h
 * idempotency horizon the SAME key may replay; at/after expiry the record
 * may be gone, so replay could create a duplicate — recovery must first
 * look up/reconcile by externalRef (upload) or by the document's runs
 * (start) and only adopt a uniquely identified existing resource. Never
 * a blind resubmission, never a fresh key. `now` is injected for tests.
 */
export function decideResume(state, status, { now = Date.now() } = {}) {
  if (!state?.intent) return { action: "no-intent" };
  if (state.appliedMarker) return { action: "already-applied" };
  const writtenAt = Date.parse(state.intent.writtenAt ?? "");
  const ageMs = Number.isFinite(writtenAt) ? now - writtenAt : Number.POSITIVE_INFINITY;
  const expired = ageMs >= IDEMPOTENCY_RETENTION_MS; // boundary: at expiry, treat as expired
  if (!state.receipts?.documentId) {
    return expired
      ? { action: "outcome-unknown-upload-expired", note: "idempotency retention expired: lookup by externalRef and reconcile before any mutation; never re-upload blind" }
      : { action: "outcome-unknown-upload", note: "lookup by externalRef; never re-upload under a fresh key" };
  }
  if (!state.receipts?.runId) {
    return expired
      ? { action: "outcome-unknown-start-expired", note: "idempotency retention expired: lookup the document's runs and reconcile before any mutation; never replay blind" }
      : { action: "outcome-unknown-start", note: "replay start with the same deterministic idempotency key; never a fresh key" };
  }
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

/**
 * ExternalRef recovery selection: exactly one live match may be adopted.
 * Zero = not found (stop, manual reconciliation); more than one =
 * ambiguous identity, fail closed. Deleted documents never match.
 */
export function selectExternalRefMatch(documents, externalRef) {
  const matches = (documents ?? []).filter((doc) =>
    doc?.externalRef?.type === externalRef?.type
    && doc?.externalRef?.id === externalRef?.id
    && !doc?.deletedAt);
  if (matches.length === 0) return { outcome: "not-found", matches };
  if (matches.length > 1) return { outcome: "ambiguous", matches };
  return { outcome: "unique", document: matches[0], matches };
}

/**
 * Worker-completion binding (P1-3): the claimed task must belong to the
 * persisted POC document+run, in the ACTUAL authenticated organization
 * (server-stamped on the claim under the worker credential, cross-checked
 * against the org-admin workspace identity and the org persisted in the
 * write-ahead intent). Any org/document/run/task/type mismatch fails
 * closed. A->B->A context switches are caught by document+run identity,
 * not by org alone.
 */
export function verifyClaimBinding(state, claim, { authenticatedOrgId } = {}) {
  const errors = [];
  const intent = state?.intent; const receipts = state?.receipts ?? {};
  if (!intent) errors.push("no persisted intent");
  if (!receipts.documentId || !receipts.runId) errors.push("persisted receipts missing documentId/runId");
  if (!authenticatedOrgId) errors.push("authenticated organization unknown");
  if (intent && !intent.orgId) errors.push("persisted intent has no orgId (pre-binding state; refusing)");
  if (claim?.stageType !== "information-identification") errors.push(`stageType ${claim?.stageType} is not information-identification`);
  if (!claim?.taskId || claim.taskId !== claim?.packet?.taskId) errors.push("taskId missing or packet taskId mismatch");
  const orgs = { claim: claim?.orgId, packet: claim?.packet?.orgId, authenticated: authenticatedOrgId, intent: intent?.orgId };
  if (new Set(Object.values(orgs)).size !== 1 || !orgs.claim) {
    errors.push(`organization mismatch (claim=${orgs.claim} packet=${orgs.packet} authenticated=${orgs.authenticated} intent=${orgs.intent})`);
  }
  if (claim?.pipelineRunId !== receipts.runId || claim?.packet?.pipelineRunId !== receipts.runId) {
    errors.push("pipelineRunId does not match persisted runId");
  }
  if (claim?.packet?.document?.id !== receipts.documentId) errors.push("packet document does not match persisted documentId");
  const expectedType = intent?.pinned?.documentTypeId ?? PINNED.documentTypeId;
  if (claim?.packet?.document?.type !== expectedType) errors.push(`packet document type ${claim?.packet?.document?.type} !== ${expectedType}`);
  return { valid: errors.length === 0, errors };
}

/** Namespaced Phase 0 config definitions (provisional LLP partner model). */
export function configDefinitions(configVersion = 1) {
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
        mappingProfileVersion: configVersion,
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

/**
 * Hash of the org workspace excluding this POC's own config register
 * entries: bootstrapping phase0 config legitimately changes the register,
 * while any other workspace change (org defaults, other config) must
 * still trip the preflight. Use-case bindings are hashed separately.
 */
export function workspaceHashExcludingPhase0(workspace) {
  if (!workspace) return null;
  const clone = structuredClone(workspace);
  // defaultPipeline is synthesized per read with fresh timestamps.
  if (clone.defaultPipeline) { delete clone.defaultPipeline.createdAt; delete clone.defaultPipeline.updatedAt; }
  for (const [kind, items] of Object.entries(clone.resources ?? {})) {
    if (!Array.isArray(items)) continue;
    clone.resources[kind] = items
      .filter((item) => !String(item?.id ?? "").startsWith("axemytax-phase0-"))
      .map((item) => Array.isArray(item?.referencedBy)
        ? { ...item, referencedBy: item.referencedBy.filter((ref) => !String(ref?.id ?? ref ?? "").startsWith("axemytax-phase0-")) }
        : item);
  }
  return contentHash(clone);
}
