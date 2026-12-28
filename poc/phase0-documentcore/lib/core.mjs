// Phase 0 POC core — NON-PRODUCTION, disposable. Pure logic + local state
// primitives for the durable DocumentCore POC. No network, no credentials.
// Migration path: this module's reconcile/key/state semantics move into the
// future backend repo (Firestore transactions replace the local state file);
// see ../README.md and docs/intelligent-application-engine/phase-0-architecture.md.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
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
/** Tolerated clock skew for intent writtenAt vs resumer clock. */
export const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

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
  // Canonical-JSON encoding is unambiguous (no delimiter injection) and
  // key-order independent: the same pinned versions in a different object
  // key order are the same logical operation and must replay, not fork.
  const parts = ["axemytax-phase0", operation, seed, applicationId, partnerId, slot, generation, sequence, contentSha256, pinned];
  return `axemytax-phase0-${operation}-${sha256(canonical(parts)).slice(0, 40)}`;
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
 * Lock via atomic rename of a fully-written staging dir + owner token.
 * The owner record is written and fsynced inside `state.lock.claim-<token>`
 * BEFORE the rename, so a visible lock dir always carries a valid owner —
 * there is no mkdir-then-write window in which a crash leaves an empty
 * lock. (A legacy empty/corrupt-owner lock from that window is still
 * takeover-able once aged past staleMs; see below.) Second writer fails
 * closed.
 *
 * Stale takeover: contenders observe the aged lock, then rename it to a
 * unique trash path — rename is atomic, exactly one contender wins it;
 * losers fail closed. The winner verifies the moved dir is the lock it
 * observed (same owner token, or both empty/corrupt — a fresh lock always
 * has a valid owner under this protocol, so a moved valid owner that was
 * not observed means a fresh owner slipped in). On mismatch it restores
 * best-effort and fails closed. Restore race, honestly: if a third
 * process claims the lock in the brief restore window, the restore rename
 * fails and the displaced fresh owner's lock stays in trash; that owner
 * then fails its next assertOwned/heartbeat and aborts BEFORE mutating —
 * mutual exclusion for mutations is preserved by fencing, availability
 * is not. Ownership fencing: heartbeat/release/assertOwned are
 * token-checked, holders run startHeartbeat() for the whole hold, and
 * callers MUST assertOwned() before every external mutation and every
 * local-state write, so a taken-over holder aborts before writing.
 */
export function acquireLock(lockDir, { staleMs = 30 * 60 * 1000, now = Date.now() } = {}) {
  mkdirSync(path.dirname(lockDir), { recursive: true });
  const token = randomUUID();
  const readOwner = (dir) => { try { return JSON.parse(readFileSync(path.join(dir, "owner.json"), "utf8")); } catch { return null; } };
  let heartbeatTimer = null;
  let ownershipLost = false;
  const handle = (stolen, ageMs) => ({
    acquired: true, stolen, ageMs, token,
    // Liveness proof, ownership-checked: a stale ex-holder's heartbeat
    // must not refresh the new owner's lock.
    heartbeat: () => {
      if (readOwner(lockDir)?.token !== token) { ownershipLost = true; return false; }
      try { const t = new Date(); utimesSync(lockDir, t, t); return true; } catch { ownershipLost = true; return false; }
    },
    // Periodic heartbeat for the whole hold (starter/cleanup/bootstrap/
    // completion included — a long external call must not look like
    // 30 min of silence). Unref'd: never keeps the process alive alone.
    startHeartbeat: (intervalMs = 60_000) => {
      if (heartbeatTimer) return handleRef;
      heartbeatTimer = setInterval(() => { if (!handleRef.heartbeat()) clearInterval(heartbeatTimer); }, intervalMs);
      heartbeatTimer.unref?.();
      return handleRef;
    },
    // Fencing check validated BEFORE a mutation (external or local-state).
    assertOwned: () => {
      if (ownershipLost || readOwner(lockDir)?.token !== token) {
        throw new Error("lock ownership lost (taken over or released); refusing to mutate external state");
      }
      return true;
    },
    // Release moves the lock aside atomically and verifies the moved
    // owner is us before deleting; a stolen-from holder can never delete
    // the new owner's lock.
    release: () => {
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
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
  let handleRef;
  const claim = (stolen, ageMs) => {
    // Stage owner.json fully (write + fsync + dir fsync), then rename the
    // staging dir onto lockDir. Rename onto an existing non-empty lock
    // dir fails, so concurrent claimants converge to exactly one winner
    // and no empty lock dir is ever visible.
    // Rename would silently replace an existing EMPTY lock dir; an
    // existing lock (empty/corrupt included) must go through the aged
    // takeover path below, never be replaced while fresh.
    if (existsSync(lockDir)) return { acquired: false, reason: "held", ageMs: 0 };
    const staging = `${lockDir}.claim-${token}`;
    try {
      mkdirSync(staging);
      const fd = openSync(path.join(staging, "owner.json"), "w", 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: new Date(now).toISOString() }));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      const dirFd = openSync(staging, "r");
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      renameSync(staging, lockDir);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      if (["EEXIST", "ENOTEMPTY", "EISDIR"].includes(error.code)) return { acquired: false, reason: "held", ageMs: 0 };
      throw error;
    }
    handleRef = handle(stolen, ageMs);
    return handleRef;
  };
  const fresh = claim(false, 0);
  if (fresh.acquired) return fresh;
  // Held: steal only after staleMs of silence (heartbeat mtime). An aged
  // empty/corrupt-owner lock (crash in the legacy mkdir->owner window, or
  // a torn owner write) is stealable too: under the staging protocol a
  // fresh lock always has a valid owner, so empty/corrupt + aged can only
  // be a dead holder, never a live one mid-claim.
  let age; let observed;
  try { age = now - statSync(lockDir).mtimeMs; observed = readOwner(lockDir); }
  catch { return { acquired: false, reason: "held", ageMs: 0 }; } // vanished mid-check: fail closed, caller retries
  if (age <= staleMs) return { acquired: false, reason: "held", ageMs: age };
  const trash = `${lockDir}.stale-${token}`;
  try { renameSync(lockDir, trash); }
  catch { return { acquired: false, reason: "takeover-lost", ageMs: age }; } // another contender won the rename
  const moved = readOwner(trash);
  const sameLock = (observed?.token ?? null) === (moved?.token ?? null);
  if (!sameLock) {
    // We moved a lock that is not the stale one we observed (a fresh
    // owner slipped in). Restore best-effort and fail closed; if a third
    // process claimed meanwhile, the displaced owner's assertOwned
    // fencing makes it abort before mutating (see header).
    try { renameSync(trash, lockDir); } catch { /* newer lock present; leave trash */ }
    return { acquired: false, reason: "takeover-lost", ageMs: age };
  }
  const taken = claim(true, age);
  rmSync(trash, { recursive: true, force: true });
  return taken.acquired ? taken : { acquired: false, reason: "takeover-lost", ageMs: age };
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
    // Contradictory candidates for one field (two different normalized
    // values, each quote-bound) are ambiguous identity evidence: refuse
    // rather than letting the mapping pick silently.
    const distinct = new Set(candidates.map((c) => normalizeValue(fieldPath, c?.rawValue)).filter((v) => v !== null)
      .map((v) => (fieldPath === "name" || fieldPath === "fatherName" ? v.toUpperCase() : v)));
    if (distinct.size > 1) errors.push(`${fieldPath}: contradictory candidates (${distinct.size} distinct values)`);
    for (const candidate of candidates) {
      // Confidence must be present and positive: 0/missing is the author
      // declining to vouch for the value.
      if (typeof candidate?.confidence !== "number" || !Number.isFinite(candidate.confidence)
          || candidate.confidence <= 0 || candidate.confidence > 1) {
        errors.push(`${fieldPath}: confidence must be a number in (0, 1]`);
      }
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
      if ((fieldPath === "name" || fieldPath === "fatherName") && (raw.match(/[A-Za-z]/g) ?? []).length < 2) {
        // A single letter matches almost any OCR line; not specific
        // enough to identify a partner.
        errors.push(`${fieldPath}: name rawValue must contain at least two letters`); continue;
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
      || !Number.isInteger(binding.generation) || binding.generation < 1
      || !Number.isInteger(binding.sequence) || binding.sequence < 1
      || !binding.baseRevisions || typeof binding.baseRevisions !== "object" || Array.isArray(binding.baseRevisions)) {
    throw new TypeError("reconcile: binding requires runId, applicationId, partnerId, slot, generation+sequence >= 1 and per-field baseRevisions (legacy scalar baseRevision is rejected)");
  }
  for (const [field, base] of Object.entries(binding.baseRevisions)) {
    // NaN/Infinity/negative snapshots would silently disable the
    // stale-base check (every comparison false); reject outright.
    if (!Number.isInteger(base) || base < 0) {
      throw new TypeError(`reconcile: baseRevisions.${field} must be a non-negative integer`);
    }
  }
  if (!mappingOutput || typeof mappingOutput !== "object" || Array.isArray(mappingOutput)) {
    throw new TypeError("reconcile: mappingOutput must be an object");
  }
  const app = structuredClone(application);
  const { runId, applicationId, partnerId, generation, slot, documentId, baseRevisions, sequence } = binding;
  if (app.appliedRuns.includes(runId)) return { application: app, outcome: "duplicate", changes: [], conflictsAdded: [] };

  const quarantine = (reason) => {
    const conflict = { runId, field: "*", kind: "quarantined", reason, partnerId, generation, slot, documentId, sequence };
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
  // Legacy scalar lastAppliedSequence (pre-slot model) carries no slot
  // identity: seeding whichever slot happens to arrive first would fence
  // that slot with another slot's progress and leave the true slot
  // unfenced — order-dependent and wrong either way. Quarantine until a
  // human migrates it to explicit per-slot state; the scalar is retained.
  if ("lastAppliedSequence" in partner) return quarantine("legacy-slot-state-unmigrated");
  const slotState = partner.slotState[slot];
  if (slotState && generation < slotState.generation) return quarantine("stale-slot-generation");
  if (slotState && generation === slotState.generation && sequence <= slotState.lastAppliedSequence) {
    return quarantine("stale-run-sequence");
  }

  const values = partnerValuesFromMapping(mappingOutput);
  const changes = []; const conflictsAdded = [];
  let blockedByMissingSnapshot = false;
  const addConflict = (field, kind) => {
    const conflict = { runId, field, kind, partnerId, generation, documentId, slot, sequence };
    if (!app.conflicts.some((c) => c.runId === runId && c.field === field)) { app.conflicts.push(conflict); conflictsAdded.push(conflict); }
  };
  for (const field of PARTNER_FIELDS) {
    const extracted = normalizeValue(field, values[field]);
    if (extracted === null) { changes.push({ field, action: "skipped-null" }); continue; }
    const current = partner.fields[field] ?? { value: null, source: "empty", revision: 0, provenance: null, tombstone: false };
    if (!["empty", "extracted", "manual", "confirmed", "cleared"].includes(current.source)) {
      // Unknown provenance must fail closed: an unrecognized source is
      // treated as human intent we cannot see, never as overwritable.
      addConflict(field, "unknown-source-preserved");
      changes.push({ field, action: "preserved-unknown-source-conflict" });
      continue;
    }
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
      blockedByMissingSnapshot = true;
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
  // A missing-snapshot delivery must not advance the slot sequence: the
  // run was not judged against field freshness, so a corrected redelivery
  // at the same sequence (new runId) must still be able to apply.
  if (!blockedByMissingSnapshot) {
    partner.slotState[slot] = { generation, lastAppliedSequence: Math.max(slotState?.generation === generation ? slotState.lastAppliedSequence : 0, sequence) };
  }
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
  // Boundary: at expiry, treat as expired. A writtenAt far in the future
  // (clock skew between intent writer and resumer) makes the true age
  // unknowable — the idempotency record may already be gone — so resolve
  // by lookup, never by replay. Small skew is tolerated as age ~0.
  const expired = ageMs >= IDEMPOTENCY_RETENTION_MS || ageMs < -CLOCK_SKEW_TOLERANCE_MS;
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
 * Pure starter decision. The starter is retention-aware exactly like the
 * resumer: an existing intent (ANY receipts state, including none) is
 * never overwritten or archived away while unresolved — overwriting an
 * expired no-receipt intent with a fresh writtenAt was a blind duplicate
 * upload when the original upload had committed server-side. Same
 * logical identity -> recover via resume (lookup/reconcile); different
 * identity while unresolved -> fail closed; archive-and-fresh only after
 * the prior run applied (that is what makes PHASE0_SEQUENCE=2 intentional
 * reprocessing work), and a config/content-only change at the same
 * generation+sequence fails closed because externalRef identity would
 * collide with the prior logical operation.
 */
export function decideStarter(existing, request, { now = Date.now() } = {}) {
  if (!existing?.intent) return { action: "fresh" };
  const intent = existing.intent;
  const binding = intent.binding ?? {};
  const sameIdentity = intent.seed === request.seed
    && binding.generation === request.generation
    && binding.sequence === request.sequence
    && canonical(intent.pinned ?? null) === canonical(request.pinned ?? null)
    && intent.contentSha256 === request.contentSha256;
  if (sameIdentity) {
    if (existing.appliedMarker) return { action: "already-applied" };
    if (existing.receipts?.runId) return { action: "already-started", runId: existing.receipts.runId, documentId: existing.receipts.documentId };
    return { action: "recover-existing-intent", resumeAction: decideResume(existing, null, { now }).action,
             note: "existing intent unresolved; run resume-poc.mjs (lookup/reconcile) — starter never overwrites intent or resubmits blind" };
  }
  if (!existing.appliedMarker) {
    return { action: "existing-intent-unresolved",
             note: "a different logical operation is still unresolved (any receipts state); resume or clean it up first — never archive-overwrite an outcome-unknown intent" };
  }
  const logicalIdentityChanged = intent.seed !== request.seed
    || binding.generation !== request.generation
    || binding.sequence !== request.sequence;
  if (!logicalIdentityChanged) {
    return { action: "existing-intent-unresolved",
             note: "config/content changed at the same generation+sequence; bump PHASE0_SEQUENCE (or generation/seed) so externalRef and idempotency identity differ" };
  }
  return { action: "archive-and-fresh" };
}

/**
 * Expired-start run adoption: positive identity only. Every pin must be
 * PRESENT and equal (an absent pin is not a matching pin — the previous
 * undefined-passes check adopted unrelated unpinned runs), the declared
 * document type must match, the run must name this document, and it must
 * have been created at/after the intent was written (within clock-skew
 * tolerance). Exactly one such run may be adopted; zero or several fail
 * closed for manual reconciliation. Never blind resubmission.
 */
export function selectExpiredStartRun(runs, { pinned, documentId, intentWrittenAt, now = Date.now() } = {}) {
  const writtenAt = Date.parse(intentWrittenAt ?? "");
  const candidates = (Array.isArray(runs) ? runs : []).filter((run) => {
    const eff = run?.effectiveProcessing;
    if (!run?.id && !run?.fullProcessingRunId && !run?.pipelineRunId) return false;
    if (["failed", "cancelled"].includes(run.status)) return false;
    if (run.documentId !== documentId) return false;
    if (!eff || typeof eff !== "object") return false;
    if (eff.processingPolicyId !== CONFIG_IDS.processingPolicyId) return false;
    if (eff.processingPolicyVersion !== pinned?.processingPolicyVersion) return false;
    if (eff.mappingProfileId !== CONFIG_IDS.mappingProfileId) return false;
    if (eff.mappingProfileVersion !== pinned?.mappingProfileVersion) return false;
    if (eff.documentTypeId !== pinned?.documentTypeId) return false;
    const createdAt = Date.parse(run.createdAt ?? "");
    if (!Number.isFinite(createdAt) || !Number.isFinite(writtenAt)) return false;
    if (createdAt < writtenAt - CLOCK_SKEW_TOLERANCE_MS) return false;
    if (createdAt > now + CLOCK_SKEW_TOLERANCE_MS) return false;
    return true;
  });
  if (candidates.length === 0) return { outcome: "not-found", candidates };
  if (candidates.length > 1) return { outcome: "ambiguous", candidates };
  return { outcome: "unique", run: candidates[0], candidates };
}

/**
 * Completion fencing: fencingToken and inputFingerprint must be PRESENT
 * (non-empty strings) on the claim and equal on the result. Absent on
 * both sides is not a match.
 */
export function verifyCompletionFencing(claim, result) {
  const errors = [];
  for (const field of ["fencingToken", "inputFingerprint"]) {
    if (typeof claim?.[field] !== "string" || claim[field] === "") errors.push(`claim ${field} missing`);
    else if (result?.[field] !== claim[field]) errors.push(`result ${field} does not match claim`);
  }
  return { valid: errors.length === 0, errors };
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
  if (typeof claim?.fencingToken !== "string" || claim.fencingToken === "") errors.push("claim fencingToken missing");
  if (typeof claim?.inputFingerprint !== "string" || claim.inputFingerprint === "") errors.push("claim inputFingerprint missing");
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
