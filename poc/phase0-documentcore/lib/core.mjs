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
/** The one externalRef type this POC mints; any other type is another
 * operation's identity, never agreement (round 5 P1-1). */
export const EXTERNAL_REF_TYPE = "axemytax-phase0-application";
/** Every run status the POC state machine knows. Presence of a status
 * string is not identity: garbage/unknown statuses fail closed wherever
 * a status is judged (round 5 P2-4). */
export const RUN_STATUSES = ["uploaded", "waiting", "queued", "processing", "mapping",
  "awaiting-agent", "awaiting-manual-review", "partial", "complete", "failed", "cancelled"];
/** Statuses a start acceptance may legitimately report as started.
 * failed/cancelled/partial/awaiting-manual-review are known run states
 * but never a successful start receipt. */
export const ACCEPTANCE_STATUSES = ["uploaded", "waiting", "queued", "processing", "mapping",
  "awaiting-agent", "complete"];

// ---- Absence-as-agreement guards (round 3 class fix) ----
// Identity is only ever established by a value that is PRESENT on both
// sides and equal. `undefined === undefined`, `null === null`, a missing
// field defaulted to the expected value, and NaN comparisons (every
// comparison false) must never read as agreement. Every identity
// comparison in this module goes through presentEqual / the validators
// below, or is listed in the round-3 audit as proven safe with a reason.
export const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
export const isNonEmptyString = (v) => typeof v === "string" && v.trim() !== "";
export const isPositiveInt = (v) => Number.isInteger(v) && v >= 1;
export const isNonNegativeInt = (v) => Number.isInteger(v) && v >= 0;
/** Fixture seed is embedded in ids, externalRef and archive filenames:
 * a path-safe charset only — `../` in a seed must never become a
 * filesystem path (archive rename) or an ambiguous identity. */
export const SEED_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const isValidSeed = (v) => isNonEmptyString(v) && SEED_PATTERN.test(v) && !v.includes("..");
/** Two-sided identity: present (not null/undefined/NaN) on BOTH sides and
 * strictly equal. Absence on either side is never a match. */
export const presentEqual = (a, b) =>
  a !== undefined && a !== null && b !== undefined && b !== null
  && !(typeof a === "number" && !Number.isFinite(a))
  && !(typeof b === "number" && !Number.isFinite(b))
  && a === b;
/** A pinned-versions object is complete or it is not identity at all:
 * every field present with the right type. Returns error strings. */
export function pinnedErrors(pinned) {
  if (!isPlainObject(pinned)) return ["pinned must be an object"];
  const errors = [];
  if (!isNonEmptyString(pinned.documentTypeId)) errors.push("pinned.documentTypeId must be a non-empty string");
  for (const field of ["documentTypeVersion", "mappingProfileVersion", "processingPolicyVersion"]) {
    if (!isPositiveInt(pinned[field])) errors.push(`pinned.${field} must be a positive integer`);
  }
  return errors;
}
export const isCompletePinned = (pinned) => pinnedErrors(pinned).length === 0;

/** Pinned config versions for a POC config version (v1 archived after the
 * first run; a rerun publishes v2 rather than resurrecting archived v1). */
export const pinnedFor = (configVersion) => {
  if (!isPositiveInt(configVersion)) throw new TypeError(`pinnedFor: configVersion must be a positive integer, got ${configVersion}`);
  return { ...PINNED, mappingProfileVersion: configVersion, processingPolicyVersion: configVersion };
};
/** DocumentCore idempotency-record retention horizon. */
export const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Tolerated clock skew for intent writtenAt vs resumer clock. */
export const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

/** Canonical JSON (key-order independent) for content hashing/comparison.
 * Absence is encoded distinctly, never dropped: `{a: undefined}` differs
 * from `{}`, `[undefined]` differs from `[]`, and NaN/Infinity differ
 * from null (JSON.stringify would collapse all of those into agreement).
 * Ordinary JSON values encode exactly as before, so existing idempotency
 * keys and content hashes for complete inputs are unchanged. */
export function canonical(value) {
  if (value === undefined) return "undefined";
  if (typeof value === "number" && !Number.isFinite(value)) return String(value); // NaN / Infinity / -Infinity
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "function" || typeof value === "symbol") {
    throw new TypeError(`canonical: ${typeof value} values have no canonical encoding`);
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? `Date(${value.toISOString()})` : "Date(Invalid)";
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    // Symbol keys are invisible to Object.entries: { [Symbol()]: 1 }
    // previously collapsed into {} agreement. Non-plain objects (Map,
    // Set, RegExp, class instances) likewise have no entries to encode.
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new TypeError("canonical: symbol-keyed values have no canonical encoding");
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError("canonical: non-plain objects have no canonical encoding");
    }
    const entries = Object.entries(value)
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
export function idempotencyKey({ operation, seed, applicationId, partnerId, slot, generation, sequence, contentSha256, pinned }) {
  for (const [name, value] of Object.entries({ operation, seed, applicationId, partnerId, slot, contentSha256 })) {
    if (typeof value !== "string" || value.trim() === "") throw new TypeError(`idempotencyKey: ${name} must be a non-empty string`);
  }
  for (const [name, value] of Object.entries({ generation, sequence })) {
    if (!Number.isInteger(value) || value < 1) throw new TypeError(`idempotencyKey: ${name} must be a positive integer (logical-operation identity)`);
  }
  // No default pins: an absent/partial pinned object must not silently
  // agree with v1 identity. Callers pass the exact pinned versions.
  const pinErrors = pinnedErrors(pinned);
  if (pinErrors.length) throw new TypeError(`idempotencyKey: ${pinErrors.join("; ")}`);
  // Canonical-JSON encoding is unambiguous (no delimiter injection) and
  // key-order independent: the same pinned versions in a different object
  // key order are the same logical operation and must replay, not fork.
  const parts = ["axemytax-phase0", operation, seed, applicationId, partnerId, slot, generation, sequence, contentSha256, pinned];
  return `axemytax-phase0-${operation}-${sha256(canonical(parts)).slice(0, 40)}`;
}

/** Atomic JSON state write: temp file in same dir + fsync + rename + dir fsync, mode 0600. */
export function atomicWriteJson(file, value) {
  // Serialize BEFORE touching the filesystem: JSON.stringify(undefined)
  // is undefined (writing it would persist the literal text "undefined"
  // as corrupt state) and circular values throw — neither may leave a
  // temp file or a torn state behind.
  const text = JSON.stringify(value, null, 2);
  if (typeof text !== "string") throw new TypeError("atomicWriteJson: value is not JSON-serializable");
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(fd, `${text}\n`);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, file);
  } catch (error) { rmSync(tmp, { force: true }); throw error; }
  const dirFd = openSync(path.dirname(file), "r");
  try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
}
export function readJson(file, fallback = null) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
}
/** Read a state file distinguishing ABSENT from present-but-corrupt:
 * a present file containing `null`/a scalar/an intent-less object is
 * corrupt state, never "no state" — treating it as absent would let the
 * starter overwrite an unresolved intent as if nothing had happened.
 * Returns { exists, value }; JSON syntax errors still throw. */
export function readStateFile(file) {
  try { return { exists: true, value: JSON.parse(readFileSync(file, "utf8")) }; }
  catch (error) { if (error.code === "ENOENT") return { exists: false, value: null }; throw error; }
}

/**
 * Deterministic intent identity, RECOMPUTED from the intent itself
 * (round 5 P1-1). Shape checks alone let keys "OTHER-*", an
 * externalRef.type of "other", sdkVersion "9.9.9" and a non-hash
 * contentSha256 persist as well-formed intent: resume then replayed
 * ANOTHER operation's start key and persisted its run. The keys are a
 * pure function of seed+binding+content+pins, the externalRef type/id
 * are derived, the SDK version is pinned, and the content hash is a
 * sha256 hex digest — every one is recomputed/compared here, the one
 * path pocStateErrors and decideStarter both judge through.
 */
function deterministicIntentErrors(intent) {
  const errors = [];
  if (typeof intent.contentSha256 !== "string" || !/^[0-9a-f]{64}$/.test(intent.contentSha256)) {
    errors.push("intent.contentSha256 must be a sha256 hex digest");
  }
  if (!presentEqual(intent.sdkVersion, EXPECTED_SDK_VERSION)) {
    errors.push(`intent.sdkVersion ${JSON.stringify(intent.sdkVersion ?? null)} !== pinned ${EXPECTED_SDK_VERSION}`);
  }
  if (isPlainObject(intent.externalRef) && !presentEqual(intent.externalRef.type, EXTERNAL_REF_TYPE)) {
    errors.push(`intent.externalRef.type ${JSON.stringify(intent.externalRef.type ?? null)} !== ${EXTERNAL_REF_TYPE}`);
  }
  const binding = intent.binding;
  const recomputable = isValidSeed(intent.seed) && isPlainObject(binding)
    && isNonEmptyString(binding.applicationId) && isNonEmptyString(binding.partnerId)
    && isNonEmptyString(binding.slot)
    && isPositiveInt(binding.generation) && isPositiveInt(binding.sequence)
    && typeof intent.contentSha256 === "string" && intent.contentSha256.trim() !== ""
    && isCompletePinned(intent.pinned) && isPlainObject(intent.keys);
  if (recomputable) {
    for (const operation of ["upload", "start"]) {
      const expected = idempotencyKey({ operation, seed: intent.seed, ...binding,
        contentSha256: intent.contentSha256, pinned: intent.pinned });
      if (!presentEqual(intent.keys[operation], expected)) {
        errors.push(`intent.keys.${operation} does not recompute from the persisted intent identity (another operation's key)`);
      }
    }
  }
  return errors;
}
/** baseRevisions is a snapshot of the application at intent write: a
 * snapshot ahead of the application's current field revision cannot
 * have come from this application and would bypass the stale fence
 * (round 5 P1-1: base 999 overwrote a newer extracted value). Field
 * revisions only move forward from the snapshot, so base <= current
 * for every field in every legitimately persisted state. */
function baseRevisionSnapshotErrors(binding, application) {
  const errors = [];
  if (!isPlainObject(binding) || !isPlainObject(binding.baseRevisions)
      || !isPlainObject(application) || !Array.isArray(application.partners)) return errors;
  const partner = application.partners.find(
    (x) => isPlainObject(x) && x.partnerId === binding.partnerId);
  if (!partner || !isPlainObject(partner.fields)) return errors;
  for (const field of PARTNER_FIELDS) {
    const base = binding.baseRevisions[field];
    const revision = partner.fields[field]?.revision;
    if (isNonNegativeInt(base) && isNonNegativeInt(revision) && base > revision) {
      errors.push(`intent.binding.baseRevisions.${field} ${base} is ahead of the application field revision ${revision} (inflated snapshot bypasses the stale fence)`);
    }
  }
  return errors;
}

/**
 * Validate the persisted POC state shape before any script acts on it.
 * Corrupt/partial state fails closed with named errors instead of each
 * script discovering a different missing field mid-mutation (absent
 * externalRef/orgId/keys/pinned previously crashed late or, worse,
 * agreed by default). Receipts/appliedMarker are optional only in the
 * states the protocol legitimately persists; when present they must be
 * well-formed, and an applied marker must name the receipted run.
 */
export function pocStateErrors(state) {
  if (!isPlainObject(state)) return ["state must be an object"];
  const errors = [];
  const intent = state.intent;
  if (!isPlainObject(intent)) { errors.push("state.intent must be an object"); return errors; }
  if (!isValidSeed(intent.seed)) errors.push("intent.seed must be a path-safe non-empty seed");
  if (!isNonEmptyString(intent.orgId)) errors.push("intent.orgId must be a non-empty string (absent org never agrees)");
  if (!isNonEmptyString(intent.baseUrl)) errors.push("intent.baseUrl must be a non-empty string (environment identity)");
  errors.push(...deterministicIntentErrors(intent));
  errors.push(...pinnedErrors(intent.pinned).map((e) => `intent.${e}`));
  if (!isPlainObject(intent.externalRef)
      || !isNonEmptyString(intent.externalRef.type) || !isNonEmptyString(intent.externalRef.id)) {
    errors.push("intent.externalRef must carry non-empty type and id (absent externalRef never matches)");
  }
  if (!isPlainObject(intent.keys)
      || !isNonEmptyString(intent.keys.upload) || !isNonEmptyString(intent.keys.start)) {
    errors.push("intent.keys must carry non-empty upload and start idempotency keys");
  }
  const binding = intent.binding;
  if (!isPlainObject(binding)) errors.push("intent.binding must be an object");
  else {
    for (const field of ["applicationId", "partnerId", "slot"]) {
      if (!isNonEmptyString(binding[field])) errors.push(`intent.binding.${field} must be a non-empty string`);
    }
    if (!isPositiveInt(binding.generation)) errors.push("intent.binding.generation must be a positive integer");
    if (!isPositiveInt(binding.sequence)) errors.push("intent.binding.sequence must be a positive integer");
    if (!isPlainObject(binding.baseRevisions)) errors.push("intent.binding.baseRevisions must be an object");
    else {
      // Every partner field needs its own snapshot; a partial map would
      // fail closed per-field in reconcile but must not persist as
      // well-formed intent.
      for (const field of PARTNER_FIELDS) {
        if (!isNonNegativeInt(binding.baseRevisions[field])) {
          errors.push(`intent.binding.baseRevisions.${field} must be a non-negative integer`);
        }
      }
      for (const [field, base] of Object.entries(binding.baseRevisions)) {
        if (!PARTNER_FIELDS.includes(field)) errors.push(`intent.binding.baseRevisions.${field} is not a partner field`);
        else if (!isNonNegativeInt(base)) errors.push(`intent.binding.baseRevisions.${field} must be a non-negative integer`);
      }
    }
    if (!isPositiveInt(binding.mappingProfileVersion)) errors.push("intent.binding.mappingProfileVersion must be a positive integer");
    else if (isPlainObject(intent.pinned) && !presentEqual(binding.mappingProfileVersion, intent.pinned.mappingProfileVersion)) {
      errors.push("intent.binding.mappingProfileVersion does not match intent.pinned.mappingProfileVersion");
    }
    // externalRef identity is derived from the binding; a ref that does
    // not encode this binding would recover another operation's document.
    if (isPlainObject(intent.externalRef) && isNonEmptyString(binding.applicationId)
        && isNonEmptyString(binding.partnerId) && isNonEmptyString(binding.slot)
        && isPositiveInt(binding.generation) && isPositiveInt(binding.sequence)) {
      const expectedRef = `${binding.applicationId}:${binding.partnerId}:${binding.slot}:g${binding.generation}:s${binding.sequence}`;
      if (!presentEqual(intent.externalRef.id, expectedRef)) {
        errors.push("intent.externalRef.id does not encode the persisted binding identity");
      }
    }
  }
  if (typeof intent.writtenAt !== "string" || !Number.isFinite(Date.parse(intent.writtenAt))) {
    errors.push("intent.writtenAt must be a parseable timestamp");
  }
  // Application shape + binding agreement (round 4): `application: {}`
  // previously passed and crashed/garbage-applied downstream.
  if (!isPlainObject(state.application)) errors.push("state.application must be an object");
  else {
    errors.push(...applicationShapeErrors(state.application));
    if (isPlainObject(binding)) {
      if (!presentEqual(state.application.applicationId, binding.applicationId)) {
        errors.push("state.application.applicationId does not match intent.binding.applicationId");
      }
      const partner = Array.isArray(state.application.partners)
        ? state.application.partners.find((x) => isPlainObject(x) && x.partnerId === binding.partnerId) : null;
      if (!partner) errors.push("state.application has no partner matching intent.binding.partnerId");
      else if (!presentEqual(partner.generation, binding.generation)) {
        errors.push("state.application partner generation does not match intent.binding.generation");
      }
      // Application/partner ids are derived from the seed by the
      // fixture; a state whose ids do not derive from its seed is
      // another operation's application (round 5 P1-1 class).
      if (isValidSeed(intent.seed)) {
        if (!presentEqual(binding.applicationId, `axemytax-phase0-app-${intent.seed}`)) {
          errors.push("intent.binding.applicationId does not derive from intent.seed");
        }
        if (!presentEqual(binding.partnerId, `axemytax-phase0-partner-${intent.seed}`)) {
          errors.push("intent.binding.partnerId does not derive from intent.seed");
        }
      }
      errors.push(...baseRevisionSnapshotErrors(binding, state.application));
    }
  }
  // Receipts are always persisted ({} at intent write); absent receipts
  // previously passed validation and crashed the resumer (TypeError).
  if (!isPlainObject(state.receipts)) errors.push("state.receipts must be an object (absent receipts are corrupt state)");
  const receipts = isPlainObject(state.receipts) ? state.receipts : {};
  for (const field of ["documentId", "runId", "mappingResultId"]) {
    if (receipts[field] !== undefined && !isNonEmptyString(receipts[field])) {
      errors.push(`receipts.${field} must be a non-empty string when present`);
    }
  }
  // Status presence is not identity (round 5 P2-4): each receipted
  // status must be in the whitelist for the state it records.
  if (receipts.startStatus !== undefined && !ACCEPTANCE_STATUSES.includes(receipts.startStatus)) {
    errors.push(`receipts.startStatus ${JSON.stringify(receipts.startStatus)} is not a start-acceptance status`);
  }
  if (receipts.lastStatus !== undefined && !RUN_STATUSES.includes(receipts.lastStatus)) {
    errors.push(`receipts.lastStatus ${JSON.stringify(receipts.lastStatus)} is not a known run status`);
  }
  if (receipts.finalStatus !== undefined && receipts.finalStatus !== "complete") {
    errors.push(`receipts.finalStatus ${JSON.stringify(receipts.finalStatus)} is not "complete"`);
  }
  if (receipts.recoveredByExternalRef !== undefined
      && !["outcome-unknown-upload", "outcome-unknown-upload-expired"].includes(receipts.recoveredByExternalRef)) {
    errors.push("receipts.recoveredByExternalRef is not a recovery action");
  }
  if (receipts.uploadDeduplicated !== undefined && receipts.uploadDeduplicated !== null
      && typeof receipts.uploadDeduplicated !== "boolean") {
    errors.push("receipts.uploadDeduplicated must be a boolean or null when present");
  }
  for (const field of ["startReplayed", "recoveredAfterRetentionExpiry"]) {
    if (receipts[field] !== undefined && typeof receipts[field] !== "boolean") {
      errors.push(`receipts.${field} must be a boolean when present`);
    }
  }
  if (receipts.effectiveProcessing !== undefined) {
    const effErrors = effectiveProcessingErrors(receipts.effectiveProcessing, intent.pinned);
    errors.push(...effErrors.map((e) => `receipts.${e}`));
  }
  if (receipts.runId !== undefined && receipts.documentId === undefined) {
    errors.push("receipts.runId without receipts.documentId is corrupt state");
  }
  // A run receipt is only ever persisted with its acceptance identity
  // (starter, same-key replay and adoption all write runId +
  // startStatus + effectiveProcessing atomically): a runId without
  // them is corrupt, never "started" (round 5 minor).
  if (receipts.runId !== undefined
      && (receipts.effectiveProcessing === undefined || receipts.startStatus === undefined)) {
    errors.push("receipts.runId without startStatus/effectiveProcessing acceptance identity is corrupt state");
  }
  if (receipts.runId === undefined
      && (receipts.effectiveProcessing !== undefined || receipts.startStatus !== undefined
          || receipts.lastStatus !== undefined || receipts.mappingResultId !== undefined
          || receipts.finalStatus !== undefined)) {
    errors.push("receipts carry run identity fields without receipts.runId (corrupt state)");
  }
  if (receipts.uploadDeduplicated !== undefined && receipts.documentId === undefined) {
    errors.push("receipts.uploadDeduplicated without receipts.documentId is corrupt state");
  }
  if ((receipts.mappingResultId !== undefined) !== (receipts.finalStatus !== undefined)) {
    errors.push("receipts.mappingResultId and receipts.finalStatus are persisted together or not at all");
  }
  if (state.appliedMarker !== undefined && state.appliedMarker !== null) {
    if (!isPlainObject(state.appliedMarker) || !isNonEmptyString(state.appliedMarker.runId)) {
      errors.push("appliedMarker must name the applied runId (an empty marker never agrees as applied)");
    } else {
      if (!presentEqual(state.appliedMarker.runId, receipts.runId)) {
        errors.push("appliedMarker.runId does not match receipts.runId");
      }
      if (typeof state.appliedMarker.at !== "string" || !Number.isFinite(Date.parse(state.appliedMarker.at))) {
        errors.push("appliedMarker.at must be a parseable timestamp");
      }
      // Marker outcome is judged, not merely present (round 5 minor):
      // reconcile outcomes are applied/quarantined, and the duplicate
      // delivery probe must have read duplicate.
      if (!["applied", "quarantined"].includes(state.appliedMarker.outcome)) {
        errors.push(`appliedMarker.outcome ${JSON.stringify(state.appliedMarker.outcome ?? null)} is not a reconcile outcome`);
      }
      if (state.appliedMarker.duplicateOutcome !== "duplicate") {
        errors.push("appliedMarker.duplicateOutcome is not \"duplicate\"");
      }
      if (receipts.mappingResultId === undefined || receipts.finalStatus !== "complete") {
        errors.push("appliedMarker without mappingResultId/finalStatus complete receipts is corrupt state");
      }
      const appliedRuns = isPlainObject(state.application) ? state.application.appliedRuns : null;
      if (!Array.isArray(appliedRuns) || !appliedRuns.includes(state.appliedMarker.runId)) {
        errors.push("application.appliedRuns does not contain the appliedMarker runId");
      }
    }
  } else if (isNonEmptyString(receipts.runId) && isPlainObject(state.application)
      && Array.isArray(state.application.appliedRuns)
      && state.application.appliedRuns.includes(receipts.runId)) {
    errors.push("application.appliedRuns contains receipts.runId without an appliedMarker (corrupt state)");
  }
  return errors;
}
export const isValidPocState = (state) => pocStateErrors(state).length === 0;

/**
 * ONE common lock for every mutation of the same POC state (starter,
 * resumer, cleanup, bootstrap, completion). Split locks (run.lock vs
 * resume.lock) let starter+resumer and starter+cleanup mutate the same
 * state concurrently; atomic file writes do not prevent logical races.
 */
export const COMMON_LOCK_NAME = "state.lock";
export const stateLockPath = (stateDir) => path.join(stateDir, COMMON_LOCK_NAME);

/**
 * Lock via rename of a fully-written staging dir + owner token. What the
 * probes actually prove (local POSIX filesystem, this VM): concurrent
 * claimants converge to one holder in the tested races, an aged
 * empty/corrupt lock is takeover-able, and a displaced holder's
 * heartbeat/release/assertOwned are rejected. NOT proven: network
 * filesystems (rename/mtime semantics differ), clock skew between
 * contenders (age is wall-clock mtime vs local now), or a holder paused
 * (SIGSTOP, event-loop block) past staleMs while mid-mutation — the
 * guarantee there is only that its NEXT assertOwned aborts before the
 * next mutation, not that the in-flight mutation is undone.
 *
 * Claim: the owner record is written and fsynced inside
 * `state.lock.claim-<token>` before the rename, so this protocol never
 * intentionally publishes an empty lock dir; the existsSync guard plus
 * rename-onto-non-empty failure cover the tested claim races. A legacy
 * empty/corrupt-owner lock is still takeover-able once aged past
 * staleMs. Second writer fails closed in the tested interleavings.
 *
 * Stale takeover: contenders observe the aged lock, then rename it to a
 * unique trash path; in the tested races one contender wins that rename
 * and losers fail closed. The winner verifies the moved dir is the lock
 * it observed (same owner token, or both empty/corrupt — indistinguishable
 * dead locks; a moved valid owner that was not observed means a fresh
 * owner slipped in). On mismatch it restores best-effort and fails
 * closed. Restore race, honestly: if a third process claims the lock in
 * the brief restore window, the restore rename fails and the displaced
 * fresh owner's lock stays in trash; that owner then fails its next
 * assertOwned/heartbeat and aborts before its next mutation —
 * availability is lost in that window, and fencing is the only thing
 * standing between the displaced owner and a mutation. Ownership
 * fencing: heartbeat/release/assertOwned are token-checked, holders run
 * startHeartbeat() for the whole hold, and callers MUST assertOwned()
 * before every external mutation and every local-state write.
 */
export function acquireLock(lockDir, { staleMs = 30 * 60 * 1000, now = Date.now() } = {}) {
  if (!isNonEmptyString(lockDir)) throw new TypeError("acquireLock: lockDir must be a non-empty string");
  // NaN staleMs/now would make every age comparison false and steal a
  // fresh lock; corrupt timing inputs fail closed instead.
  if (!Number.isFinite(staleMs) || staleMs < 0) throw new TypeError(`acquireLock: staleMs must be a finite non-negative number, got ${staleMs}`);
  if (!Number.isFinite(now)) throw new TypeError(`acquireLock: now must be a finite timestamp, got ${now}`);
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
      if (!Number.isFinite(intervalMs) || intervalMs < 1) throw new TypeError(`startHeartbeat: intervalMs must be a finite positive number, got ${intervalMs}`);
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
    // dir fails on local POSIX filesystems, so concurrent claimants
    // converge to one winner in the tested races and this protocol
    // never intentionally publishes an empty lock dir.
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
  if (typeof ocrText !== "string" || ocrText.trim() === "") {
    // Absent OCR text can vouch for nothing; never validate against it.
    return { valid: false, errors: ["packet OCR text missing; evidence cannot be bound"] };
  }
  if (output?.contractVersion !== "1") errors.push("contractVersion must be \"1\"");
  const fields = output?.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields) || Object.keys(fields).length === 0) {
    errors.push("fields must be a non-empty object");
    return { valid: false, errors };
  }
  // hasOwn, not `in`: an inherited property is not a submitted field.
  for (const required of requiredPaths) if (!Object.hasOwn(fields, required)) errors.push(`required field missing: ${required}`);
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
  // Only strings are identity values. Objects/arrays/booleans/numbers are
  // rejected, never coerced (String(true) === "true" is not a name).
  if (typeof value !== "string") return null;
  const text = value.trim();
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
  // Absence never agrees: two unresolved values are not "equal", they are
  // both unknown (a manual field with an invalid/absent value must
  // conflict against extraction, not confirm it).
  if (na === null || nb === null) return false;
  return field === "name" || field === "fatherName" ? na.toUpperCase() === nb.toUpperCase() : na === nb;
};

/** Extract partner.* values from a mapping output (nested or flat).
 * Presence is decided by hasOwn, never by nullish fallthrough: a nested
 * `partner.name: null` (unresolved) must not resurrect a flat
 * `partner.name` value, and nested+flat representations that disagree
 * are ambiguous identity evidence — fail closed, never pick one. */
export function partnerValuesFromMapping(output) {
  if (!isPlainObject(output)) throw new TypeError("partnerValuesFromMapping: mapping output must be an object");
  if (Object.hasOwn(output, "partner") && !isPlainObject(output.partner)) {
    throw new TypeError("partnerValuesFromMapping: output.partner must be an object when present");
  }
  const nested = isPlainObject(output.partner) ? output.partner : null;
  const unwrap = (raw) => (isPlainObject(raw) && Object.hasOwn(raw, "value") ? raw.value : raw);
  const values = {};
  for (const field of PARTNER_FIELDS) {
    const hasNested = nested !== null && Object.hasOwn(nested, field);
    const hasFlat = Object.hasOwn(output, `partner.${field}`);
    if (hasNested && hasFlat) {
      const nestedValue = unwrap(nested[field]);
      const flatValue = unwrap(output[`partner.${field}`]);
      if (!equalNormalized(field, nestedValue, flatValue)
          && !(normalizeValue(field, nestedValue) === null && normalizeValue(field, flatValue) === null)) {
        throw new TypeError(`partnerValuesFromMapping: nested and flat ${field} disagree; ambiguous mapping output`);
      }
      values[field] = nestedValue;
    } else if (hasNested) values[field] = unwrap(nested[field]);
    else if (hasFlat) values[field] = unwrap(output[`partner.${field}`]);
    else values[field] = undefined;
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
/**
 * Corrupt-state shape validation for reconcile. NaN/string/absent
 * numbers previously bypassed every fence (all comparisons false):
 * slotState {generation: NaN} never quarantined as stale, a field
 * revision of NaN never read as moved and persisted as NaN+1, an absent
 * application status agreed as "draft", an absent `removed` agreed as
 * not-removed. Shape corruption is rejected outright (fail closed, no
 * applied marker); semantic states (unknown source, legacy slot scalar)
 * keep their quarantine/conflict handling below.
 */
export function applicationShapeErrors(application) {
  if (!isPlainObject(application)) return ["application must be an object"];
  const errors = [];
  if (!isNonEmptyString(application.applicationId)) errors.push("application.applicationId must be a non-empty string");
  if (!["draft", "submitted"].includes(application.status)) {
    errors.push(`application.status must be "draft" or "submitted", got ${JSON.stringify(application.status)} (absent status never agrees as draft)`);
  }
  if (!Array.isArray(application.appliedRuns) || application.appliedRuns.some((r) => !isNonEmptyString(r))) {
    errors.push("application.appliedRuns must be an array of non-empty run id strings");
  }
  if (!Array.isArray(application.conflicts) || application.conflicts.some((c) => !isPlainObject(c))) {
    errors.push("application.conflicts must be an array of conflict objects");
  }
  if (!Array.isArray(application.partners)) { errors.push("application.partners must be an array"); return errors; }
  const seenPartnerIds = new Set();
  application.partners.forEach((partner, index) => {
    const at = `application.partners[${index}]`;
    if (!isPlainObject(partner)) { errors.push(`${at} must be an object`); return; }
    if (!isNonEmptyString(partner.partnerId)) errors.push(`${at}.partnerId must be a non-empty string`);
    else if (seenPartnerIds.has(partner.partnerId)) errors.push(`${at}.partnerId duplicates an earlier partner (ambiguous identity)`);
    else seenPartnerIds.add(partner.partnerId);
    if (!isPositiveInt(partner.generation)) errors.push(`${at}.generation must be a positive integer`);
    if (typeof partner.removed !== "boolean") errors.push(`${at}.removed must be a boolean (absent never agrees as not-removed)`);
    if (!isPlainObject(partner.slotState)) {
      errors.push(`${at}.slotState must be an object (absent slot state never agrees as empty fencing history)`);
    } else for (const [slotName, slotEntry] of Object.entries(partner.slotState)) {
      if (!isPlainObject(slotEntry) || !isPositiveInt(slotEntry.generation)
          || !isNonNegativeInt(slotEntry.lastAppliedSequence)) {
        errors.push(`${at}.slotState.${slotName} must carry positive-integer generation and non-negative-integer lastAppliedSequence`);
      }
    }
    if (!isPlainObject(partner.fields)) { errors.push(`${at}.fields must be an object`); return; }
    for (const field of PARTNER_FIELDS) {
      const record = partner.fields[field];
      if (!isPlainObject(record)) { errors.push(`${at}.fields.${field} record is missing or corrupt (absent never agrees as empty)`); continue; }
      if (typeof record.source !== "string") errors.push(`${at}.fields.${field}.source must be a string`);
      if (!isNonNegativeInt(record.revision)) errors.push(`${at}.fields.${field}.revision must be a non-negative integer`);
      if (typeof record.tombstone !== "boolean") errors.push(`${at}.fields.${field}.tombstone must be a boolean`);
      if (!Object.hasOwn(record, "value") || (record.value !== null && typeof record.value !== "string")) {
        errors.push(`${at}.fields.${field}.value must be present and null or a string`);
      }
    }
  });
  return errors;
}

export function reconcile(application, binding, mappingOutput) {
  const shapeErrors = applicationShapeErrors(application);
  if (shapeErrors.length) throw new TypeError(`reconcile: corrupt application state: ${shapeErrors.join("; ")}`);
  if (!isPlainObject(binding)
      || !isNonEmptyString(binding.runId) || !isNonEmptyString(binding.partnerId)
      || !isNonEmptyString(binding.applicationId) || !isNonEmptyString(binding.slot)
      || !isNonEmptyString(binding.documentId)
      || !isPositiveInt(binding.generation) || !isPositiveInt(binding.sequence)
      || !isPositiveInt(binding.mappingProfileVersion)
      || !isPlainObject(binding.baseRevisions)) {
    throw new TypeError("reconcile: binding requires non-empty runId, applicationId, partnerId, slot, documentId, generation+sequence >= 1, mappingProfileVersion >= 1 and per-field baseRevisions (legacy scalar baseRevision is rejected; absent mappingProfileVersion never defaults)");
  }
  for (const [field, base] of Object.entries(binding.baseRevisions)) {
    // NaN/Infinity/negative snapshots would silently disable the
    // stale-base check (every comparison false); reject outright.
    if (!isNonNegativeInt(base)) {
      throw new TypeError(`reconcile: baseRevisions.${field} must be a non-negative integer`);
    }
  }
  if (!isPlainObject(mappingOutput)) {
    throw new TypeError("reconcile: mappingOutput must be an object");
  }
  const app = structuredClone(application);
  const { runId, applicationId, partnerId, generation, slot, documentId, baseRevisions, sequence } = binding;

  const quarantine = (reason) => {
    const conflict = { runId, field: "*", kind: "quarantined", reason, partnerId, generation, slot, documentId, sequence };
    const added = app.conflicts.some((c) => c.runId === runId && c.field === "*") ? [] : [conflict];
    app.conflicts.push(...added);
    app.appliedRuns.push(runId);
    return { application: app, outcome: "quarantined", reason, changes: [], conflictsAdded: added };
  };
  // Application identity is judged before duplicate delivery: a runId
  // that happens to sit in ANOTHER application's registry is a mismatch
  // to quarantine, not a duplicate to wave through.
  if (!presentEqual(applicationId, app.applicationId)) return quarantine("application-mismatch");
  if (app.appliedRuns.includes(runId)) return { application: app, outcome: "duplicate", changes: [], conflictsAdded: [] };
  const partner = app.partners.find((p) => p.partnerId === partnerId);
  if (!partner) return quarantine("partner-not-found");
  if (partner.removed) return quarantine("partner-removed");
  if (partner.generation !== generation) return quarantine("generation-mismatch");
  if (app.status === "submitted") return quarantine("post-submission");
  // Slot-level fencing: each document slot fences its own generation and
  // sequence. A different slot's progress never fences this one.
  // (slotState presence/shape is guaranteed by shape validation.)
  // Legacy scalar lastAppliedSequence (pre-slot model) carries no slot
  // identity: seeding whichever slot happens to arrive first would fence
  // that slot with another slot's progress and leave the true slot
  // unfenced — order-dependent and wrong either way. Quarantine until a
  // human migrates it to explicit per-slot state; the scalar is retained.
  if ("lastAppliedSequence" in partner) return quarantine("legacy-slot-state-unmigrated");
  const slotState = Object.hasOwn(partner.slotState, slot) ? partner.slotState[slot] : undefined;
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
    // Shape validation above guarantees the record exists and is typed;
    // an absent record never defaults to empty/revision-0 here.
    const current = partner.fields[field];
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
    if (current.source === "extracted" && equalNormalized(field, current.value, extracted)) {
      // Re-delivery of the same extracted value (registry-loss replay)
      // is a no-op, not a stale conflict: the field already holds
      // exactly what this run extracted.
      changes.push({ field, action: "confirmed-equal" }); continue;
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
    if (base > current.revision) {
      // A snapshot ahead of the field's current revision cannot have
      // been taken from this application: it would license overwriting
      // a newer extracted value by making "moved since snapshot"
      // unreachable (round 5 P1-1, base 999). Fail closed like a
      // missing snapshot; slot sequence does not advance.
      blockedByMissingSnapshot = true;
      addConflict(field, "base-revision-ahead");
      changes.push({ field, action: "preserved-base-revision-ahead-conflict" });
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
      provenance: { documentId, runId, slot, mappingProfileId: CONFIG_IDS.mappingProfileId, mappingProfileVersion: binding.mappingProfileVersion },
      tombstone: false,
    };
    changes.push({ field, action: current.source === "empty" ? "populated" : "refreshed-extracted" });
  }
  // A missing-snapshot delivery must not advance the slot sequence: the
  // run was not judged against field freshness, so a corrected redelivery
  // at the same sequence (new runId) must still be able to apply.
  if (!blockedByMissingSnapshot) {
    // defineProperty, not assignment: slot "__proto__" assignment would
    // set the prototype and JSON.stringify would drop the fencing entry.
    Object.defineProperty(partner.slotState, slot, {
      value: { generation, lastAppliedSequence: Math.max(slotState?.generation === generation ? slotState.lastAppliedSequence : 0, sequence) },
      enumerable: true, writable: true, configurable: true,
    });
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
  if (!Number.isFinite(now)) throw new TypeError(`decideResume: now must be a finite timestamp, got ${now}`);
  if (!state?.intent) return { action: "no-intent" };
  if (state.appliedMarker !== undefined && state.appliedMarker !== null) {
    // An empty/corrupt marker never agrees as applied, and a marker
    // naming a different run than the receipt is corrupt state.
    if (!isPlainObject(state.appliedMarker) || !isNonEmptyString(state.appliedMarker.runId)
        || !presentEqual(state.appliedMarker.runId, state.receipts?.runId)) {
      return { action: "corrupt-state", note: "appliedMarker does not name the receipted run; stop for manual reconciliation" };
    }
    return { action: "already-applied" };
  }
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
    // An absent/unrecognized status is not "still processing": polling
    // through it would agree by default. Stop and surface it.
    default: return { action: "stop-unknown-status", status: status ?? null, note: `unrecognized or absent run status ${JSON.stringify(status ?? null)}; stop for manual reconciliation` };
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
  if (!Number.isFinite(now)) throw new TypeError(`decideStarter: now must be a finite timestamp, got ${now}`);
  // The request identity must be complete: absent request fields must
  // not agree with absent intent fields as "same logical operation".
  if (!isPlainObject(request) || !isValidSeed(request.seed)
      || !isNonEmptyString(request.orgId)
      || !isNonEmptyString(request.applicationId) || !isNonEmptyString(request.partnerId)
      || !isNonEmptyString(request.slot)
      || !isPositiveInt(request.generation) || !isPositiveInt(request.sequence)
      || !isNonEmptyString(request.contentSha256) || !isCompletePinned(request.pinned)) {
    throw new TypeError("decideStarter: request requires seed, orgId, applicationId, partnerId, slot, generation+sequence >= 1, contentSha256 and complete pinned versions");
  }
  if (existing === null || existing === undefined) return { action: "fresh" };
  if (!isPlainObject(existing) || !isPlainObject(existing.intent)) {
    // A present-but-intent-less state object is corrupt, not fresh: the
    // script layer distinguishes an absent state FILE (fresh) from this.
    return { action: "existing-intent-unresolved", note: "persisted state is present but carries no valid intent; stop for manual reconciliation — never overwrite as fresh" };
  }
  const intent = existing.intent;
  const binding = isPlainObject(intent.binding) ? intent.binding : {};
  const intentIdentityComplete = isValidSeed(intent.seed) && isNonEmptyString(intent.orgId)
    && isNonEmptyString(binding.applicationId) && isNonEmptyString(binding.partnerId)
    && isNonEmptyString(binding.slot)
    && isPositiveInt(binding.generation) && isPositiveInt(binding.sequence)
    && isCompletePinned(intent.pinned) && isNonEmptyString(intent.contentSha256);
  if (!intentIdentityComplete) {
    return { action: "existing-intent-unresolved", note: "persisted intent identity is incomplete/corrupt; stop for manual reconciliation — absent fields never agree with the request" };
  }
  // Deterministic identity is recomputed, never shape-trusted (round 5
  // P1-1): another operation's keys, a foreign externalRef type, an
  // unpinned SDK version, a non-hash content digest, or an inflated
  // baseRevisions snapshot make this intent unresolved, whatever the
  // request identity says.
  const identityErrors = [
    ...deterministicIntentErrors(intent),
    ...baseRevisionSnapshotErrors(binding, existing.application),
  ];
  if (identityErrors.length) {
    return { action: "existing-intent-unresolved",
             note: `persisted intent identity does not recompute (${identityErrors.join("; ")}); stop for manual reconciliation` };
  }
  const markerValid = isPlainObject(existing.appliedMarker)
    && isNonEmptyString(existing.appliedMarker.runId)
    && presentEqual(existing.appliedMarker.runId, existing.receipts?.runId)
    && (existing.appliedMarker.outcome === undefined
        || ["applied", "quarantined"].includes(existing.appliedMarker.outcome))
    && (existing.appliedMarker.duplicateOutcome === undefined
        || existing.appliedMarker.duplicateOutcome === "duplicate");
  if (existing.appliedMarker !== undefined && existing.appliedMarker !== null && !markerValid) {
    return { action: "existing-intent-unresolved", note: "appliedMarker is corrupt or names a different run than the receipt; stop for manual reconciliation" };
  }
  // Org identity is never negotiable: a starter authenticated as another
  // org must fail closed, never report already-started/applied over the
  // other org's intent with zero network verification (round 4).
  if (!presentEqual(intent.orgId, request.orgId)) {
    return { action: "existing-intent-unresolved",
             note: "persisted intent belongs to a different organization than the authenticated credential; stop for manual reconciliation — never already-started/applied across orgs" };
  }
  const sameIdentity = presentEqual(intent.seed, request.seed)
    && presentEqual(binding.applicationId, request.applicationId)
    && presentEqual(binding.partnerId, request.partnerId)
    && presentEqual(binding.slot, request.slot)
    && presentEqual(binding.generation, request.generation)
    && presentEqual(binding.sequence, request.sequence)
    && canonical(intent.pinned) === canonical(request.pinned)
    && presentEqual(intent.contentSha256, request.contentSha256);
  if (sameIdentity) {
    if (markerValid) return { action: "already-applied" };
    if (isNonEmptyString(existing.receipts?.runId) && isNonEmptyString(existing.receipts?.documentId)) {
      return { action: "already-started", runId: existing.receipts.runId, documentId: existing.receipts.documentId };
    }
    if (existing.receipts?.runId !== undefined && !isNonEmptyString(existing.receipts?.documentId)) {
      return { action: "existing-intent-unresolved", note: "receipts carry a runId without a documentId; corrupt state, stop for manual reconciliation" };
    }
    return { action: "recover-existing-intent", resumeAction: decideResume(existing, null, { now }).action,
             note: "existing intent unresolved; run resume-poc.mjs (lookup/reconcile) — starter never overwrites intent or resubmits blind" };
  }
  if (!markerValid) {
    return { action: "existing-intent-unresolved",
             note: "a different logical operation is still unresolved (any receipts state); resume or clean it up first — never archive-overwrite an outcome-unknown intent" };
  }
  if (intent.seed === request.seed
      && (binding.applicationId !== request.applicationId
          || binding.partnerId !== request.partnerId
          || binding.slot !== request.slot)) {
    return { action: "existing-intent-unresolved",
             note: "application/partner/slot changed at the same seed; identity would collide with the prior logical operation — stop for manual reconciliation" };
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
 * Expired-start run adoption: positive identity only, two-sided. Every
 * pin — documentTypeId AND documentTypeVersion, mapping profile id +
 * version, processing policy id + version — must be PRESENT on both the
 * persisted intent and the server run record and equal; absence on
 * either side fails closed (an absent pinned side previously matched an
 * absent run side, and documentTypeVersion was uncompared). The run
 * must name this document, carry one consistent run id and a present
 * non-terminal status, and have been created at/after the intent was
 * written (within clock-skew tolerance). Exactly one such run may be
 * adopted; zero or several fail closed for manual reconciliation.
 * Never blind resubmission.
 */
export function selectExpiredStartRun(runs, { pinned, documentId, expectedOrgId, intentWrittenAt, now = Date.now() } = {}) {
  if (!Number.isFinite(now)) throw new TypeError(`selectExpiredStartRun: now must be a finite timestamp, got ${now}`);
  const writtenAt = Date.parse(intentWrittenAt ?? "");
  // Two-sided identity (round 3): the pinned side must itself be
  // complete — an absent pinned field previously matched an absent
  // effectiveProcessing field (undefined === undefined), and
  // documentTypeVersion was never compared at all. Absence on EITHER
  // side now fails closed for every pin, documentTypeVersion included.
  // Real server shapes (observed staging 2026-12-28): the pipelineRuns
  // record carries orgId, declaredDocumentTypeId and
  // typeResolution{documentTypeId, documentTypeVersion} but NO
  // effectiveProcessing; policy/mapping pins live in the
  // fullProcessing.status envelope's effectiveProcessing, which the
  // resumer merges into each candidate before selection. Every source
  // that carries a value must agree with the pin, and at least one
  // source must carry it — absence everywhere stops for manual
  // reconciliation rather than agreeing.
  const pinnedComplete = isCompletePinned(pinned);
  const allPresentAgree = (values, expected) => {
    const present = values.filter((v) => v !== undefined && v !== null);
    return present.length > 0 && present.every((v) => presentEqual(v, expected));
  };
  const candidates = (Array.isArray(runs) ? runs : []).filter((run) => {
    if (!pinnedComplete || !isNonEmptyString(documentId) || !isNonEmptyString(expectedOrgId)) return false;
    if (!isPlainObject(run)) return false;
    const eff = run.effectiveProcessing;
    const runIds = [run.id, run.fullProcessingRunId, run.pipelineRunId, run.runId].filter((v) => v !== undefined && v !== null);
    if (runIds.length === 0 || runIds.some((v) => !isNonEmptyString(v))) return false;
    if (new Set(runIds).size !== 1) return false; // conflicting id fields: ambiguous identity
    // Known non-terminal/complete statuses only: a garbage status string
    // previously adopted as "unique" (round 4).
    if (!["uploaded", "waiting", "queued", "processing", "mapping", "awaiting-agent",
          "awaiting-manual-review", "partial", "complete"].includes(run.status)) return false;
    if (!presentEqual(run.documentId, documentId)) return false;
    if (!presentEqual(run.orgId, expectedOrgId)) return false;
    if (!isPlainObject(eff)) return false;
    if (!presentEqual(eff.processingPolicyId, CONFIG_IDS.processingPolicyId)) return false;
    if (!presentEqual(eff.processingPolicyVersion, pinned.processingPolicyVersion)) return false;
    if (!presentEqual(eff.mappingProfileId, CONFIG_IDS.mappingProfileId)) return false;
    if (!presentEqual(eff.mappingProfileVersion, pinned.mappingProfileVersion)) return false;
    if (!allPresentAgree(
      [eff.documentTypeId, run.declaredDocumentTypeId, run.typeResolution?.documentTypeId],
      pinned.documentTypeId)) return false;
    if (!allPresentAgree(
      [eff.documentTypeVersion, run.documentTypeVersion, run.declaredDocumentTypeVersion,
       run.typeResolution?.documentTypeVersion, run.pinnedVersions?.documentType?.version],
      pinned.documentTypeVersion)) return false;
    // Every other present carrier must agree too (round 5 P2-2 class):
    // pinnedVersions id, typeResolution status, nested eff carriers
    // (judged inside effectiveProcessingErrors).
    if (run.pinnedVersions?.documentType?.id !== undefined
        && !presentEqual(run.pinnedVersions.documentType.id, pinned.documentTypeId)) return false;
    if (run.typeResolution?.status !== undefined
        && !["declared", "classified"].includes(run.typeResolution.status)) return false;
    if (effectiveProcessingErrors(eff, pinned).length > 0) return false;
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
 * Effective-processing pin identity (round 4 class fix). Required
 * carriers — processing policy id+version, mapping profile id+version,
 * document type id — must be PRESENT and equal to the persisted pins.
 * `documentTypeVersion` has no carrier in the real acceptance/envelope
 * effectiveProcessing (staging shape probe 2026-12-28: keys carry
 * documentTypeId only; SDK EffectiveProcessing type likewise) — so
 * absence there is a scoped fact, not agreement: if a carrier ever
 * appears it must equal the pin, and adoption (which has the
 * typeResolution carrier) still compares it two-sided.
 */
export function effectiveProcessingErrors(eff, pinned) {
  if (!isCompletePinned(pinned)) return ["pinned versions incomplete; effectiveProcessing cannot be judged"];
  if (!isPlainObject(eff)) return ["effectiveProcessing absent or corrupt"];
  const errors = [];
  const required = [
    ["processingPolicyId", CONFIG_IDS.processingPolicyId],
    ["processingPolicyVersion", pinned.processingPolicyVersion],
    ["mappingProfileId", CONFIG_IDS.mappingProfileId],
    ["mappingProfileVersion", pinned.mappingProfileVersion],
    ["documentTypeId", pinned.documentTypeId],
  ];
  for (const [field, expected] of required) {
    if (!presentEqual(eff[field], expected)) {
      errors.push(`effectiveProcessing.${field} absent or ${JSON.stringify(eff[field] ?? null)} !== pinned ${JSON.stringify(expected)}`);
    }
  }
  if (eff.documentTypeVersion !== undefined && eff.documentTypeVersion !== null
      && !presentEqual(eff.documentTypeVersion, pinned.documentTypeVersion)) {
    errors.push(`effectiveProcessing.documentTypeVersion ${JSON.stringify(eff.documentTypeVersion)} !== pinned ${pinned.documentTypeVersion}`);
  }
  // Nested carriers, when present, are identity too (round 5 P2-2):
  // eff.processingPolicy{version:999} beside a correct flat version
  // previously agreed by being ignored.
  for (const [field, expectedId, expectedVersion] of [
    ["processingPolicy", CONFIG_IDS.processingPolicyId, pinned.processingPolicyVersion],
    ["mappingProfile", CONFIG_IDS.mappingProfileId, pinned.mappingProfileVersion],
    ["documentType", pinned.documentTypeId, pinned.documentTypeVersion],
  ]) {
    const nested = eff[field];
    if (nested === undefined || nested === null) continue;
    if (!isPlainObject(nested)) { errors.push(`effectiveProcessing.${field} must be an object when present`); continue; }
    if (nested.id !== undefined && !presentEqual(nested.id, expectedId)) {
      errors.push(`effectiveProcessing.${field}.id ${JSON.stringify(nested.id)} !== ${JSON.stringify(expectedId)}`);
    }
    if (nested.version !== undefined && !presentEqual(nested.version, expectedVersion)) {
      errors.push(`effectiveProcessing.${field}.version ${JSON.stringify(nested.version)} !== pinned ${expectedVersion}`);
    }
  }
  return errors;
}

const presentFieldErrors = (record, expectedByField, label) => {
  const errors = [];
  for (const [field, expected] of Object.entries(expectedByField)) {
    if (record?.[field] !== undefined && record?.[field] !== null
        && !presentEqual(record[field], expected)) {
      errors.push(`${label}.${field} ${JSON.stringify(record[field])} !== expected ${JSON.stringify(expected)}`);
    }
  }
  return errors;
};

/**
 * ONE start-acceptance identity check for every acceptance path
 * (starter + same-key replay; round 4 P1-2: replay previously judged
 * only runId, so an acceptance with absent status and all-wrong pins
 * persisted as started). Run id present (both carriers, when present,
 * equal), status present, documentId present-and-equal (SDK type
 * requires it), effectiveProcessing pins present-and-equal. An orgId
 * carrier, if present, must equal the authenticated org (the real
 * acceptance carries none — staging probe 2026-12-28 via receipts).
 */
export function verifyStartAcceptance(started, { documentId, pinned, expectedOrgId } = {}) {
  const errors = [];
  if (!isPlainObject(started)) return { valid: false, errors: ["start acceptance absent or corrupt"], runId: null };
  // expectedOrgId is required: omitting it previously disabled org
  // judging entirely (round 5 P2-2).
  if (!isNonEmptyString(expectedOrgId)) errors.push("start acceptance expectedOrgId absent; org identity unjudgeable");
  const runIds = [started.fullProcessingRunId, started.pipelineRunId]
    .filter((v) => v !== undefined && v !== null);
  if (runIds.length === 0 || runIds.some((v) => !isNonEmptyString(v))) {
    errors.push("start acceptance runId absent or corrupt");
  } else if (new Set(runIds).size !== 1) {
    errors.push("start acceptance carries conflicting run id fields");
  }
  // Extra id carriers present-but-wrong never agree by being ignored.
  if (runIds.length && new Set(runIds).size === 1) {
    errors.push(...presentFieldErrors(started, { id: runIds[0], runId: runIds[0] }, "start acceptance"));
  }
  if (!ACCEPTANCE_STATUSES.includes(started.status)) {
    errors.push(`start acceptance status ${JSON.stringify(started.status ?? null)} is not a start-acceptance status (garbage/failed never persists as started)`);
  }
  if (!presentEqual(started.documentId, documentId)) {
    errors.push(`start acceptance documentId absent or ${JSON.stringify(started.documentId ?? null)} !== ${JSON.stringify(documentId ?? null)}`);
  }
  errors.push(...effectiveProcessingErrors(started.effectiveProcessing, pinned));
  if (isNonEmptyString(expectedOrgId)) {
    errors.push(...presentFieldErrors(started, { orgId: expectedOrgId }, "start acceptance"));
  }
  return { valid: errors.length === 0, errors, runId: runIds.length && new Set(runIds).size === 1 ? runIds[0] : null };
}

/**
 * Status/result envelope identity (round 4 P1-3). Real staging envelope
 * (read-only shape probe 2026-12-28): fullProcessingRunId,
 * pipelineRunId, documentId and effectiveProcessing are present;
 * envelope-level orgId is absent (org identity lives in
 * mappingResult.orgId / extraction.orgId on the result). Required
 * carriers must be present-and-equal; an orgId carrier, if it ever
 * appears, must equal the authenticated org. For a complete result the
 * mappingResult must additionally name this org + pinned profile
 * id/version, carry a result id, and its output must resolve the
 * mapping profile's required fields (panNumber, name — architecture
 * §7: an empty/all-null output is surfacing, never an applied marker
 * over nothing).
 */
export function verifyRunEnvelope(envelope, { runId, documentId, pinned, expectedOrgId, kind } = {}) {
  const errors = [];
  // kind is required and validated: absent kind previously defaulted to
  // the weaker status check, so a result envelope with an empty mapping
  // verified as a status envelope (round 5 P2-2). expectedOrgId is
  // likewise required — omitting it disabled org judging.
  if (!["status", "result"].includes(kind)) {
    return { valid: false, errors: [`envelope kind ${JSON.stringify(kind ?? null)} is not "status" or "result"`] };
  }
  if (!isPlainObject(envelope)) return { valid: false, errors: [`${kind} envelope absent or corrupt`] };
  if (!isNonEmptyString(expectedOrgId)) errors.push(`${kind} envelope expectedOrgId absent; org identity unjudgeable`);
  if (!RUN_STATUSES.includes(envelope.status)) {
    errors.push(`${kind} envelope status ${JSON.stringify(envelope.status ?? null)} is not a known run status`);
  }
  if (!presentEqual(envelope.fullProcessingRunId, runId)) {
    errors.push(`${kind} envelope fullProcessingRunId absent or ${JSON.stringify(envelope.fullProcessingRunId ?? null)} !== ${JSON.stringify(runId ?? null)}`);
  }
  if (!presentEqual(envelope.pipelineRunId, runId)) {
    errors.push(`${kind} envelope pipelineRunId absent or ${JSON.stringify(envelope.pipelineRunId ?? null)} !== ${JSON.stringify(runId ?? null)}`);
  }
  // Extra id carriers present-but-wrong never agree by being ignored.
  errors.push(...presentFieldErrors(envelope, { id: runId, runId }, `${kind} envelope`));
  if (!presentEqual(envelope.documentId, documentId)) {
    errors.push(`${kind} envelope documentId absent or ${JSON.stringify(envelope.documentId ?? null)} !== ${JSON.stringify(documentId ?? null)}`);
  }
  errors.push(...effectiveProcessingErrors(envelope.effectiveProcessing, pinned)
    .map((e) => `${kind} envelope ${e}`));
  if (isNonEmptyString(expectedOrgId)) {
    errors.push(...presentFieldErrors(envelope, { orgId: expectedOrgId }, `${kind} envelope`));
  }
  // mappingResult/extraction carriers are judged in BOTH kinds when
  // present: a status envelope carrying a wrong-org mappingResult
  // previously agreed by kind (round 5 P2-2). A result envelope must
  // additionally carry them complete (mapping required; extraction
  // absence is a scoped fact — no carrier observed on staging — but a
  // present extraction must be an object naming this org/document).
  const mapping = envelope.mappingResult;
  if (mapping !== undefined && mapping !== null) {
    if (!isPlainObject(mapping)) errors.push(`${kind} envelope mappingResult must be an object when present`);
    else {
      if (mapping.id !== undefined && !isNonEmptyString(mapping.id)) {
        errors.push(`${kind} mappingResult.id must be a non-empty string when present`);
      }
      if (isNonEmptyString(expectedOrgId) && !presentEqual(mapping.orgId, expectedOrgId)) {
        errors.push(`${kind} mappingResult.orgId absent or ${JSON.stringify(mapping.orgId ?? null)} !== authenticated org`);
      }
      if (!presentEqual(mapping.profileId, CONFIG_IDS.mappingProfileId)) {
        errors.push(`${kind} mappingResult.profileId absent or ${JSON.stringify(mapping.profileId ?? null)} !== ${CONFIG_IDS.mappingProfileId}`);
      }
      if (isCompletePinned(pinned) && !presentEqual(mapping.profileVersion, pinned.mappingProfileVersion)) {
        errors.push(`${kind} mappingResult.profileVersion absent or ${JSON.stringify(mapping.profileVersion ?? null)} !== pinned ${pinned.mappingProfileVersion}`);
      }
      errors.push(...presentFieldErrors(mapping, {
        documentId, runId, fullProcessingRunId: runId, pipelineRunId: runId,
        mappingProfileId: CONFIG_IDS.mappingProfileId,
        mappingProfileVersion: isCompletePinned(pinned) ? pinned.mappingProfileVersion : undefined,
      }, `${kind} mappingResult`));
      if (mapping.profile !== undefined && mapping.profile !== null) {
        if (!isPlainObject(mapping.profile)) errors.push(`${kind} mappingResult.profile must be an object when present`);
        else errors.push(...presentFieldErrors(mapping.profile, {
          id: CONFIG_IDS.mappingProfileId,
          version: isCompletePinned(pinned) ? pinned.mappingProfileVersion : undefined,
        }, `${kind} mappingResult.profile`));
      }
    }
  }
  if (envelope.extraction !== undefined && envelope.extraction !== null) {
    if (!isPlainObject(envelope.extraction)) {
      errors.push(`${kind} envelope extraction must be an object when present (garbage extraction never skips)`);
    } else if (isNonEmptyString(expectedOrgId)) {
      errors.push(...presentFieldErrors(envelope.extraction, { orgId: expectedOrgId, documentId }, `${kind} extraction`));
      errors.push(...presentFieldErrors(envelope.extraction, { runId, fullProcessingRunId: runId, pipelineRunId: runId }, `${kind} extraction`));
    }
  }
  if (kind === "result") {
    if (envelope.status !== "complete") {
      errors.push(`result envelope status ${JSON.stringify(envelope.status ?? null)} is not "complete"`);
    }
    if (!isPlainObject(mapping)) errors.push("result envelope mappingResult absent or corrupt");
    else {
      if (!isNonEmptyString(mapping.id)) errors.push("result mappingResult.id absent");
      if (!isPlainObject(mapping.output)) errors.push("result mappingResult.output absent or corrupt");
      else {
        let values = null;
        try { values = partnerValuesFromMapping(mapping.output); }
        catch (error) { errors.push(`result mapping output ambiguous: ${error.message}`); }
        if (values) {
          for (const field of ["panNumber", "name"]) {
            if (normalizeValue(field, values[field]) === null) {
              errors.push(`result mapping output required field ${field} absent/unresolved; empty mapping never applies`);
            }
          }
        }
      }
    }
  }
  return { valid: errors.length === 0, errors };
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
  // Result identity carriers, when present, must name this claim
  // (round 5 P2-4: result.taskId of another task completed exit 0).
  if (isPlainObject(result)) {
    errors.push(...presentFieldErrors(result, {
      taskId: claim?.taskId, claimId: claim?.claimId, orgId: claim?.orgId,
      pipelineRunId: claim?.pipelineRunId, runId: claim?.pipelineRunId,
      documentId: claim?.packet?.document?.id,
    }, "result"));
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Server-packet binding for worker completion (round 3 finding 1).
 * verifyCompletionFencing alone compared two LOCAL files (claim.json vs
 * result.json): a rotated/stale fencing token copied consistently into
 * both passed the POC gate, because nothing was bound to the server.
 * The task packet fetched fresh under the worker credential
 * (AgentClient.getTask) is the server-issued identity: inputFingerprint,
 * lease expiry, stage id/type, contract version, org/run/document, the
 * pinned document type id+version, and the OCR text the evidence is
 * judged against must all be PRESENT on the server packet and equal to
 * the local claim/result/intent. A re-claimed task (rotated token) has
 * a different lease expiry and fails here; an expired lease fails here;
 * the fencing token itself is then server-validated by the fenced
 * heartbeat probe in complete-identification.mjs before any completion
 * mutation (the packet carries no token to compare). Absence on either
 * side fails closed for every field.
 */
export function verifyServerPacketBinding(state, claim, result, serverPacket, { authenticatedOrgId, now = Date.now() } = {}) {
  const errors = [];
  if (!Number.isFinite(now)) errors.push("now must be a finite timestamp");
  const intent = state?.intent; const receipts = isPlainObject(state?.receipts) ? state.receipts : {};
  if (!isPlainObject(serverPacket)) return { valid: false, errors: ["server task packet missing or corrupt"] };
  const pinned = intent?.pinned;
  if (!isCompletePinned(pinned)) errors.push("persisted intent pinned versions incomplete; refusing");
  const check = (label, a, b) => { if (!presentEqual(a, b)) errors.push(`${label} mismatch or absent (local=${JSON.stringify(a ?? null)} server=${JSON.stringify(b ?? null)})`); };
  check("taskId", claim?.taskId, serverPacket.taskId);
  check("orgId (claim vs server packet)", claim?.orgId, serverPacket.orgId);
  check("orgId (authenticated vs server packet)", authenticatedOrgId, serverPacket.orgId);
  check("orgId (intent vs server packet)", intent?.orgId, serverPacket.orgId);
  check("pipelineRunId", receipts.runId, serverPacket.pipelineRunId);
  check("stageType", claim?.stageType, serverPacket.stageType);
  if (serverPacket.stageType !== "information-identification") errors.push(`server packet stageType ${serverPacket.stageType} is not information-identification`);
  check("stageId", claim?.stageId, serverPacket.stageId);
  check("contractVersion (claim vs server packet)", claim?.contractVersion, serverPacket.contractVersion);
  check("contractVersion (result vs server packet)", result?.contractVersion, serverPacket.contractVersion);
  // The fingerprint is the server-issued input identity: local claim and
  // result must both carry the server's, present and equal.
  check("inputFingerprint (claim vs server packet)", claim?.inputFingerprint, serverPacket.inputFingerprint);
  check("inputFingerprint (result vs server packet)", result?.inputFingerprint, serverPacket.inputFingerprint);
  check("document id", receipts.documentId, serverPacket.document?.id);
  check("document type", pinned?.documentTypeId, serverPacket.document?.type);
  check("pinned documentType id", pinned?.documentTypeId, serverPacket.pinnedVersions?.documentType?.id);
  check("pinned documentType version", pinned?.documentTypeVersion, serverPacket.pinnedVersions?.documentType?.version);
  // Lease identity: claim and server packet must name the same lease
  // (within heartbeat drift: the fencing heartbeat preserves the
  // remaining lease, so a legitimate validate-then-complete sequence
  // moves expiry by seconds; observed on staging 2026-12-28, where a
  // default-length heartbeat instead shortened it by minutes). A
  // rotated token (task re-claimed later by another worker) carries a
  // materially different expiry and fails here; a rotation within the
  // tolerance window is caught by the heartbeat token probe, which is
  // the fencing authority — lease equality is defense in depth.
  const claimLease = Date.parse(claim?.leaseExpiresAt ?? "");
  const leaseExpiresAt = Date.parse(serverPacket.leaseExpiresAt ?? "");
  if (!Number.isFinite(claimLease)) errors.push("claim leaseExpiresAt missing or unparseable");
  if (!Number.isFinite(leaseExpiresAt)) errors.push("server packet leaseExpiresAt missing or unparseable");
  else {
    if (Number.isFinite(claimLease) && Math.abs(leaseExpiresAt - claimLease) > 120_000) {
      errors.push(`leaseExpiresAt mismatch beyond heartbeat drift (claim=${claim.leaseExpiresAt} server=${serverPacket.leaseExpiresAt})`);
    }
    if (Number.isFinite(now) && leaseExpiresAt <= now) errors.push("worker lease already expired; refusing to complete a stale claim");
    if (Number.isFinite(now) && Number.isFinite(claimLease) && claimLease <= now) errors.push("claim lease already expired; refusing to complete a stale claim");
  }
  // Evidence is judged against the SERVER packet's OCR text, and the
  // local claim packet must carry that same text — a locally fabricated
  // OCR/result pair cannot vouch for itself.
  const serverOcr = serverPacket.input?.extractedText;
  if (typeof serverOcr !== "string" || serverOcr.trim() === "") errors.push("server packet OCR text missing");
  else if (claim?.packet?.input?.extractedText !== serverOcr) errors.push("local claim packet OCR text does not match server packet OCR text");
  check("packet input documentId", receipts.documentId, serverPacket.input?.document?.documentId);
  errors.push(...presentFieldErrors(serverPacket, {
    id: serverPacket.taskId, runId: receipts.runId, documentId: receipts.documentId,
  }, "server packet"));
  return { valid: errors.length === 0, errors, serverOcrText: typeof serverOcr === "string" ? serverOcr : null };
}

/**
 * ExternalRef recovery selection: exactly one live match may be adopted.
 * Zero = not found (stop, manual reconciliation); more than one =
 * ambiguous identity, fail closed. Deleted documents never match. An
 * absent/partial externalRef never matches anything — previously a
 * document with no externalRef matched an absent externalRef
 * (undefined === undefined on both type and id). A match must also
 * carry a document id to adopt.
 */
export function selectExternalRefMatch(documents, externalRef) {
  if (!Array.isArray(documents)) throw new TypeError("selectExternalRefMatch: documents must be an array");
  if (!isPlainObject(externalRef) || !isNonEmptyString(externalRef.type) || !isNonEmptyString(externalRef.id)) {
    return { outcome: "not-found", matches: [], reason: "externalRef absent or incomplete; absence never matches" };
  }
  const matches = documents.filter((doc) =>
    isPlainObject(doc)
    && isNonEmptyString(doc.id)
    && presentEqual(doc.externalRef?.type, externalRef.type)
    && presentEqual(doc.externalRef?.id, externalRef.id)
    // Live means deletedAt absent/null exactly: ""/false/garbage stamps
    // previously read as live by falsiness (round 4).
    && (doc.deletedAt === undefined || doc.deletedAt === null));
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
  const intent = state?.intent; const receipts = isPlainObject(state?.receipts) ? state.receipts : {};
  if (!isPlainObject(intent)) errors.push("no persisted intent");
  if (!isNonEmptyString(receipts.documentId) || !isNonEmptyString(receipts.runId)) errors.push("persisted receipts missing documentId/runId");
  if (!isNonEmptyString(authenticatedOrgId)) errors.push("authenticated organization unknown");
  if (isPlainObject(intent) && !isNonEmptyString(intent.orgId)) errors.push("persisted intent has no orgId (pre-binding state; refusing)");
  // No default pins: an absent pinned object must not agree with the
  // expected document type by defaulting to PINNED.
  if (isPlainObject(intent) && !isCompletePinned(intent.pinned)) errors.push("persisted intent pinned versions incomplete; refusing");
  if (claim?.stageType !== "information-identification") errors.push(`stageType ${claim?.stageType} is not information-identification`);
  if (!presentEqual(claim?.taskId, claim?.packet?.taskId) || !isNonEmptyString(claim?.taskId)) errors.push("taskId missing or packet taskId mismatch");
  if (!isNonEmptyString(claim?.claimId)) errors.push("claim claimId missing (claim identity absent)");
  if (!presentEqual(claim?.stageId, claim?.packet?.stageId) || !isNonEmptyString(claim?.stageId)) errors.push("stageId missing or packet stageId mismatch");
  if (!presentEqual(claim?.contractVersion, claim?.packet?.contractVersion) || claim?.contractVersion !== "1") {
    errors.push("contractVersion missing, mismatched, or not \"1\"");
  }
  if (!isNonEmptyString(claim?.fencingToken)) errors.push("claim fencingToken missing");
  if (!isNonEmptyString(claim?.inputFingerprint)) errors.push("claim inputFingerprint missing");
  if (!presentEqual(claim?.inputFingerprint, claim?.packet?.inputFingerprint)) {
    errors.push("claim inputFingerprint does not match packet inputFingerprint (or packet fingerprint absent)");
  }
  if (!presentEqual(claim?.leaseExpiresAt, claim?.packet?.leaseExpiresAt)
      || !Number.isFinite(Date.parse(claim?.leaseExpiresAt ?? ""))) {
    errors.push("leaseExpiresAt missing, unparseable, or packet lease mismatch");
  }
  const orgs = { claim: claim?.orgId, packet: claim?.packet?.orgId, authenticated: authenticatedOrgId, intent: intent?.orgId };
  if (Object.values(orgs).some((v) => !isNonEmptyString(v)) || new Set(Object.values(orgs)).size !== 1) {
    errors.push(`organization mismatch or absent (claim=${orgs.claim} packet=${orgs.packet} authenticated=${orgs.authenticated} intent=${orgs.intent})`);
  }
  if (!presentEqual(claim?.pipelineRunId, receipts.runId) || !presentEqual(claim?.packet?.pipelineRunId, receipts.runId)) {
    errors.push("pipelineRunId does not match persisted runId");
  }
  if (!presentEqual(claim?.packet?.document?.id, receipts.documentId)) errors.push("packet document does not match persisted documentId");
  if (!presentEqual(claim?.packet?.document?.type, intent?.pinned?.documentTypeId)) {
    errors.push(`packet document type ${claim?.packet?.document?.type} !== pinned ${intent?.pinned?.documentTypeId}`);
  }
  if (!presentEqual(claim?.packet?.pinnedVersions?.documentType?.id, intent?.pinned?.documentTypeId)
      || !presentEqual(claim?.packet?.pinnedVersions?.documentType?.version, intent?.pinned?.documentTypeVersion)) {
    errors.push("packet pinned documentType id/version absent or does not match persisted pins");
  }
  errors.push(...presentFieldErrors(claim, { documentId: receipts.documentId, runId: receipts.runId }, "claim"));
  if (isPlainObject(claim?.packet)) {
    errors.push(...presentFieldErrors(claim.packet, {
      id: claim.taskId, runId: receipts.runId, documentId: receipts.documentId,
    }, "claim packet"));
  }
  return { valid: errors.length === 0, errors };
}

/** Namespaced Phase 0 config definitions (provisional LLP partner model). */
export function configDefinitions(configVersion) {
  if (!isPositiveInt(configVersion)) throw new TypeError(`configDefinitions: configVersion must be a positive integer, got ${configVersion}`);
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
export function sameConfigContent(kind, definition, stored, { expectedOrgId } = {}) {
  if (!["mappingProfiles", "processingPolicies"].includes(kind)) {
    throw new TypeError(`sameConfigContent: unknown config kind ${JSON.stringify(kind)}`);
  }
  if (!isNonEmptyString(expectedOrgId)) {
    throw new TypeError("sameConfigContent: expectedOrgId is required (omitting it previously agreed with a mismatched stored org)");
  }
  if (!isPlainObject(definition) || !isPlainObject(stored)) return false;
  // Server-owned orgId is stripped from content comparison only after
  // being judged: a stored record from another org (or with no org
  // stamp) is drift, never agreement by stripping.
  if (!presentEqual(stored.orgId, expectedOrgId)) return false;
  const stripped = { ...stored };
  for (const f of SERVER_FIELDS) delete stripped[f];
  const withDefaults = (record) => {
    const clone = structuredClone(record);
    if (kind === "mappingProfiles") {
      if (!isPlainObject(clone.fields)) return clone; // corrupt shape compares unequal below
      for (const f of Object.values(clone.fields)) {
        if (!isPlainObject(f)) continue;
        // Only a truly ABSENT field takes the server-materialized
        // default; an explicit null is corrupt content and must differ.
        if (f.sources === undefined) f.sources = [];
        if (f.strategy === undefined) f.strategy = "deterministic";
        if (f.conflictPolicy === undefined) f.conflictPolicy = "review";
      }
    }
    return clone;
  };
  if (kind === "processingPolicies") {
    delete stripped.stages; delete stripped.defaultFallback;
    const strip = (c) => { if (c && typeof c === "object") delete c.provider; };
    strip(stripped.classification); strip(stripped.defaults?.extraction); strip(stripped.defaults?.mapping);
    if (stripped.routes !== undefined && !Array.isArray(stripped.routes)) return false;
    for (const route of stripped.routes ?? []) { strip(route?.extraction); strip(route?.mapping); }
  }
  return canonical(withDefaults(definition)) === canonical(withDefaults(stripped));
}

/** Environment-confusion guard: mutating scripts fail closed unless the
 * target is the allowlisted staging identity (base URL + SDK version +
 * org id). An absent org id NEVER passes by omission: the one caller
 * phase that runs before the workspace read-back must say so explicitly
 * with orgIdPending, and no mutation may happen in that phase.
 * Anything else requires the explicit override. */
export const STAGING_BASE_URL = "https://document-core-api-601209013010.asia-south1.run.app";
export const STAGING_ORG_ID = "document-core-agent-staging";
export const EXPECTED_SDK_VERSION = "0.18.0";
export function assertStagingEnvironment({ baseUrl, sdkVersion, orgId, orgIdPending = false, override = false }) {
  if (override) return { ok: true, overridden: true };
  const problems = [];
  if (baseUrl !== STAGING_BASE_URL) problems.push(`base URL ${baseUrl} is not the allowlisted staging URL`);
  if (sdkVersion !== EXPECTED_SDK_VERSION) problems.push(`SDK version ${sdkVersion} !== ${EXPECTED_SDK_VERSION}`);
  if (orgIdPending) {
    if (orgId !== undefined) problems.push("orgIdPending phase must not carry an orgId");
  } else if (!presentEqual(orgId, STAGING_ORG_ID)) {
    problems.push(`org ${JSON.stringify(orgId ?? null)} is not ${STAGING_ORG_ID} (absent org never agrees)`);
  }
  if (problems.length) throw new Error(`environment guard: ${problems.join("; ")}. Set PHASE0_ALLOW_NON_STAGING=1 only for a deliberate, reviewed non-staging run.`);
  return { ok: true, overridden: false, orgIdPending };
}

/** Parse a bounded integer env value. Only an absent (undefined) or
 * empty env value takes the fallback; null/boolean/object/blank-string
 * values are corrupt configuration, not zero (Number(null) === 0 and
 * Number(" ") === 0 previously agreed as the clamped minimum), and
 * non-integer text is rejected rather than coerced. */
export function boundedInt(value, { fallback, min, max, name }) {
  if (value === undefined || value === "") return fallback;
  if (typeof value !== "string" || !/^-?\d+$/.test(value.trim())) {
    throw new Error(`${name} must be a finite integer, got ${JSON.stringify(value)}`);
  }
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a finite number, got ${value}`);
  return Math.min(max, Math.max(min, parsed));
}

/**
 * Hash of the org workspace excluding this POC's own config register
 * entries: bootstrapping phase0 config legitimately changes the register,
 * while any other workspace change (org defaults, other config) must
 * still trip the preflight. Use-case bindings are hashed separately.
 */
export function workspaceHashExcludingPhase0(workspace) {
  // Absent/corrupt workspace must never hash to a value that agrees
  // with itself before/after (previously null === null passed the
  // bootstrap preflight). A truncated register is likewise incomplete
  // evidence: changes beyond the truncation would be invisible.
  if (!isPlainObject(workspace)) throw new TypeError("workspaceHashExcludingPhase0: workspace must be an object");
  if (!isNonEmptyString(workspace.organizationId)) throw new TypeError("workspaceHashExcludingPhase0: workspace.organizationId missing");
  if (!isPlainObject(workspace.resources)) throw new TypeError("workspaceHashExcludingPhase0: workspace.resources must be an object");
  // Real staging shape (observed 2026-12-28): truncated is a per-kind
  // object {documentTypes: false, ...}; every register kind present
  // must positively report not-truncated. Absent/true/non-boolean
  // truncation state is incomplete preflight evidence.
  const truncated = workspace.truncated;
  // truncated:{} with resources:{} previously hashed as complete
  // evidence (round 5 P2-6): an empty register proves nothing about
  // org defaults/bindings. The register must name at least one kind,
  // and a per-kind truncation object must cover exactly those kinds.
  const resourceKinds = Object.keys(workspace.resources);
  const truncationOk = resourceKinds.length > 0 && (truncated === false
    || (isPlainObject(truncated)
        && Object.keys(truncated).length === resourceKinds.length
        && resourceKinds.every((kind) => truncated[kind] === false)));
  if (!truncationOk) throw new TypeError("workspaceHashExcludingPhase0: workspace register truncated, empty, or truncation state absent/incomplete; preflight evidence incomplete");
  const clone = structuredClone(workspace);
  // defaultPipeline is synthesized per read with fresh timestamps.
  if (isPlainObject(clone.defaultPipeline)) { delete clone.defaultPipeline.createdAt; delete clone.defaultPipeline.updatedAt; }
  for (const [kind, items] of Object.entries(clone.resources)) {
    if (!Array.isArray(items)) throw new TypeError(`workspaceHashExcludingPhase0: resources.${kind} must be an array`);
    for (const item of items) {
      if (!isPlainObject(item) || !isNonEmptyString(item.id)) {
        throw new TypeError(`workspaceHashExcludingPhase0: resources.${kind} entries must carry an id`);
      }
    }
    clone.resources[kind] = items
      .filter((item) => !item.id.startsWith("axemytax-phase0-"))
      .map((item) => {
        if (isPlainObject(item) && item.referencedBy !== undefined && !Array.isArray(item.referencedBy)) {
          throw new TypeError(`workspaceHashExcludingPhase0: resources.${kind} referencedBy must be an array when present`);
        }
        return Array.isArray(item?.referencedBy)
          ? { ...item, referencedBy: item.referencedBy.filter((ref) => !String(ref?.id ?? ref ?? "").startsWith("axemytax-phase0-")) }
          : item;
      });
  }
  return contentHash(clone);
}
