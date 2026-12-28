// Phase 0 POC core — NON-PRODUCTION, disposable. Pure logic + local state
// primitives for the durable DocumentCore POC. No network, no credentials.
// Migration path: this module's reconcile/key/state semantics move into the
// future backend repo (Firestore transactions replace the local state file);
// see ../README.md and docs/intelligent-application-engine/phase-0-architecture.md.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { types } from "node:util";

export const CONFIG_IDS = {
  mappingProfileId: "axemytax-phase0-pan-to-partner",
  processingPolicyId: "axemytax-phase0-processing",
};
export const PINNED = { documentTypeId: "pan", documentTypeVersion: 1, mappingProfileVersion: 1, processingPolicyVersion: 1 };
/** The one document slot this POC processes (fixture SLOT). A persisted
 * intent naming any other slot is another operation, never this POC
 * (round 6 P2-1: slot partner-aadhaar + pinned aadhaar@9 with consistent
 * keys started exit 3). */
export const POC_SLOT = "partner-pan";
export const PARTNER_FIELDS = ["panNumber", "name", "fatherName", "dateOfBirth"];
/** The synthetic fixture application's field revisions at intent write —
 * a known POC constant (round 7 P1-1). Binding the snapshot into the
 * idempotency keys (round 6) was not enough: tampering base 0->2 AND
 * recomputing the keys produced a self-consistent intent that overwrote
 * a newer extracted value. The snapshot itself is judged against this
 * constant in pocStateErrors, so no recomputation can launder it. */
export const FIXTURE_BASE_REVISIONS = { panNumber: 0, name: 3, fatherName: 5, dateOfBirth: 2 };
/** Statuses an expired-start adoption may legitimately persist. Adoption
 * records the run status AT ADOPTION in receipts.adoptionStatus, never
 * receipts.startStatus (round 6 P2-3: partial/awaiting-manual-review
 * adoption persisted a startStatus the validator then rejected, so the
 * rerun read corrupt exit 11 instead of the same stop). */
export const ADOPTION_STATUSES = ["uploaded", "waiting", "queued", "processing", "mapping",
  "awaiting-agent", "awaiting-manual-review", "partial", "complete"];
/** Real staging workspace register kinds (shape probe 2026-12-28).
 * processingPolicies is NOT a register kind; a register naming other
 * kinds, missing kinds, or no entries at all is incomplete evidence. */
export const WORKSPACE_KINDS = ["documentTypes", "documentVariants", "examples", "pipelines",
  "mappingProfiles", "reconciliationProfiles", "useCases"];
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
/** Live document statuses a recovery/packet document may carry. A
 * deleted/failed/cancelled (or garbage) document status beside a null
 * deletedAt is incoherent identity, never a live match (round 7 P2-4). */
export const DOCUMENT_STATUSES = ["uploaded", "ready", "waiting", "queued", "processing",
  "mapping", "awaiting-agent", "awaiting-manual-review", "partial", "complete"];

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
/** Safe carrier formatting for judge errors (round 9 minor): a BigInt
 * or circular carrier must judge invalid, never throw out of
 * JSON.stringify while the error message is being built. */
export const safeCarrierShow = (value) => {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? `<${typeof value}>` : text.slice(0, 160);
  } catch { return `<${typeof value} unserializable>`; }
};
/** Strict server timestamp (round 9 minor): full ISO datetime with a
 * real calendar date. Date.parse alone accepted year-only "2026",
 * date-only and impossible dates, and a future createdAt read as
 * coherent identity. Returns epoch ms or null. */
export function parseServerStamp(value) {
  if (typeof value !== "string") return null;
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, sec] = m.map(Number);
  const cal = new Date(Date.UTC(y, mo - 1, d));
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1
      || cal.getUTCDate() !== d || h > 23 || mi > 59 || sec > 60) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
/** Per-surface allowlist judging (round 9 P2-1, reviewer direction):
 * denylist enumeration of identity spellings lagged one surface behind
 * every round — nested run/org/workspace containers and flat aliases
 * (org_id, environment, baseUrl, sdkVersion, provider, limits...)
 * agreed by omission. Every judged surface now declares the exact
 * carriers it legitimately carries (shape-probed / fake / coherent
 * judged vocabulary); an unknown carrier, a symbol-keyed carrier, an
 * inherited carrier, a non-enumerable carrier, or a non-plain
 * prototype is unjudgeable identity and fails closed. Scoped: a real
 * server carrier not yet shape-probed will fail closed here until a
 * probe evidences it and it is added with its judging rule — that is
 * deliberate, never silent agreement. */
/** Prototype pollution is an inherited carrier on EVERY record
 * (round 10 minor): an enumerable Object.prototype carrier was caught
 * by for..in, but a non-enumerable one agreed by invisibility, and a
 * polluted Array/Error/Map/Set prototype likewise. Round 11 minor:
 * the primitive prototypes (String/Number/Boolean/BigInt/Symbol)
 * are carriers too — a polluted String.prototype member is inherited
 * by every judged string value. Round 12 minor: Function/Promise/
 * Date/RegExp prototypes join the set (values of those types can
 * ride in a judged graph, and pollution there was out of scope);
 * round 13 adds AggregateError.prototype (a legit error shape).
 * Other exotic prototypes (WeakMap/WeakSet/ArrayBuffer/DataView/
 * typed arrays/Intl and kin) stay out of the set — disclosed
 * scope: values of those types fail closed as non-plain/exotic
 * carriers in the judges, and pollution there cannot ride a
 * judged plain/Error/Map/Set graph except through a value of that
 * exotic type, which already vetoes. The standard own members are
 * hardcoded (capturing them at load would bless pollution that
 * predates import); anything else on those prototypes makes every
 * judged record unjudgeable until removed. Scoped: a future runtime
 * adding a standard member to one of these prototypes fails closed
 * until the member is added here deliberately. */
const STANDARD_PROTOTYPE_MEMBERS = new Map([
  [Object.prototype, new Set(["constructor", "__defineGetter__",
    "__defineSetter__", "hasOwnProperty", "__lookupGetter__",
    "__lookupSetter__", "isPrototypeOf", "propertyIsEnumerable",
    "toString", "valueOf", "__proto__", "toLocaleString"])],
  [Array.prototype, new Set(["length", "constructor", "at", "concat",
    "copyWithin", "fill", "find", "findIndex", "findLast", "findLastIndex",
    "lastIndexOf", "pop", "push", "reverse", "shift", "unshift", "slice",
    "sort", "splice", "includes", "indexOf", "join", "keys", "entries",
    "values", "forEach", "filter", "flat", "flatMap", "map", "every",
    "some", "reduce", "reduceRight", "toReversed", "toSorted",
    "toSpliced", "with", "toLocaleString", "toString",
    Symbol.iterator, Symbol.unscopables])],
  [Error.prototype, new Set(["constructor", "name", "message", "toString"])],
  [AggregateError.prototype, new Set(["constructor", "name", "message"])],
  [Map.prototype, new Set(["constructor", "get", "set", "has", "delete",
    "clear", "entries", "forEach", "keys", "size", "values",
    Symbol.toStringTag, Symbol.iterator])],
  [Set.prototype, new Set(["constructor", "has", "add", "delete",
    "difference", "clear", "entries", "forEach", "intersection",
    "isSubsetOf", "isSupersetOf", "isDisjointFrom", "size",
    "symmetricDifference", "union", "values", "keys",
    Symbol.toStringTag, Symbol.iterator])],
  [String.prototype, new Set(["length", "constructor", "anchor", "at",
    "big", "blink", "bold", "charAt", "charCodeAt", "codePointAt",
    "concat", "endsWith", "fontcolor", "fontsize", "fixed", "includes",
    "indexOf", "isWellFormed", "italics", "lastIndexOf", "link",
    "localeCompare", "match", "matchAll", "normalize", "padEnd",
    "padStart", "repeat", "replace", "replaceAll", "search", "slice",
    "small", "split", "strike", "sub", "substr", "substring", "sup",
    "startsWith", "toString", "toWellFormed", "trim", "trimStart",
    "trimLeft", "trimEnd", "trimRight", "toLocaleLowerCase",
    "toLocaleUpperCase", "toLowerCase", "toUpperCase", "valueOf",
    Symbol.iterator])],
  [Number.prototype, new Set(["constructor", "toExponential", "toFixed",
    "toPrecision", "toString", "valueOf", "toLocaleString"])],
  [Boolean.prototype, new Set(["constructor", "toString", "valueOf"])],
  [BigInt.prototype, new Set(["constructor", "toLocaleString",
    "toString", "valueOf", Symbol.toStringTag])],
  [Symbol.prototype, new Set(["constructor", "toString", "valueOf",
    "description", Symbol.toStringTag, Symbol.toPrimitive])],
  [Function.prototype, new Set(["length", "name", "arguments", "caller",
    "constructor", "apply", "bind", "call", "toString",
    Symbol.hasInstance])],
  [Promise.prototype, new Set(["constructor", "then", "catch",
    "finally", Symbol.toStringTag])],
  [Date.prototype, new Set(["constructor", "toString", "toDateString",
    "toTimeString", "toISOString", "toUTCString", "toGMTString",
    "getDate", "setDate", "getDay", "getFullYear", "setFullYear",
    "getHours", "setHours", "getMilliseconds", "setMilliseconds",
    "getMinutes", "setMinutes", "getMonth", "setMonth", "getSeconds",
    "setSeconds", "getTime", "setTime", "getTimezoneOffset",
    "getUTCDate", "setUTCDate", "getUTCDay", "getUTCFullYear",
    "setUTCFullYear", "getUTCHours", "setUTCHours", "getUTCMilliseconds",
    "setUTCMilliseconds", "getUTCMinutes", "setUTCMinutes",
    "getUTCMonth", "setUTCMonth", "getUTCSeconds", "setUTCSeconds",
    "valueOf", "getYear", "setYear", "toJSON", "toLocaleString",
    "toLocaleDateString", "toLocaleTimeString", Symbol.toPrimitive])],
  [RegExp.prototype, new Set(["constructor", "exec", "dotAll", "flags",
    "global", "hasIndices", "ignoreCase", "multiline", "source",
    "sticky", "unicode", "unicodeSets", "compile", "toString", "test",
    Symbol.match, Symbol.matchAll, Symbol.replace, Symbol.search,
    Symbol.split])],
]);
export function prototypePollutionErrors(label) {
  const errors = [];
  for (const [proto, standard] of STANDARD_PROTOTYPE_MEMBERS) {
    for (const key of [...Object.getOwnPropertyNames(proto),
                       ...Object.getOwnPropertySymbols(proto)]) {
      if (!standard.has(key)) {
        errors.push(`${label} judged under a polluted prototype carrier ${String(key)} (unjudgeable identity)`);
      }
    }
  }
  return errors;
}
/** Proxy carriers are unjudgeable AND must never be read (round 14
 * P2-3): carrierKeyErrors/deepCarrierErrors recorded the Proxy error
 * in round 13, but identityContextErrors then kept judging every
 * field through the traps (~60 calls, mutation side effects from
 * judging), and sibling judges did the same. Judging must not invoke
 * judged code. This scan finds a Proxy anywhere in a judged graph —
 * nested carrier, Map/Set entry, symbol-keyed value, accessor
 * function, or prototype — by descriptor only: types.isProxy is
 * checked before any enumeration of that node, accessors are never
 * invoked, and Map/Set entries are read through the intrinsics.
 * Bounded: a graph beyond the entry bound is unjudgeable, never
 * partially scanned into agreement. Returns "proxy", "bound", or
 * null. */
const PROXY_SCAN_MAX_ENTRIES = 100_000;
function proxyCarrierFound(values) {
  const visited = new Set();
  const stack = [...values];
  let entries = 0;
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || (typeof node !== "object"
        && typeof node !== "function")) continue;
    if (types.isProxy(node)) return "proxy";
    if (typeof node === "function" || visited.has(node)) continue;
    visited.add(node);
    entries += 1;
    if (entries > PROXY_SCAN_MAX_ENTRIES) return "bound";
    let proto = Object.getPrototypeOf(node);
    while (proto) {
      if (types.isProxy(proto)) return "proxy";
      if (!visited.has(proto)) stack.push(proto);
      proto = Object.getPrototypeOf(proto);
    }
    for (const key of [...Object.getOwnPropertyNames(node),
                       ...Object.getOwnPropertySymbols(node)]) {
      entries += 1;
      if (entries > PROXY_SCAN_MAX_ENTRIES) return "bound";
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (!descriptor) continue;
      if (descriptor.get || descriptor.set) {
        if ((descriptor.get && types.isProxy(descriptor.get))
            || (descriptor.set && types.isProxy(descriptor.set))) {
          return "proxy";
        }
        continue; // accessors are judged, never invoked
      }
      stack.push(descriptor.value);
    }
    if (node instanceof Map) {
      for (const [k, v] of Map.prototype.entries.call(node)) {
        entries += 1;
        if (entries > PROXY_SCAN_MAX_ENTRIES) return "bound";
        stack.push(k, v);
      }
    } else if (node instanceof Set) {
      for (const v of Set.prototype.values.call(node)) {
        entries += 1;
        if (entries > PROXY_SCAN_MAX_ENTRIES) return "bound";
        stack.push(v);
      }
    }
  }
  return null;
}
const proxyScanError = (label, found) => (found === "bound"
  ? `${label} judged graph exceeds the proxy-scan bound (unjudgeable identity)`
  : `${label} carries a Proxy carrier (unjudgeable identity)`);
export function carrierKeyErrors(record, label, allowed) {
  // A Proxy can hide carriers behind ownKeys/getPrototypeOf traps
  // (round 13 minor, same pattern as isNotFound): unjudgeable,
  // and its traps are never invoked by the enumeration below.
  // Checked before isPlainObject: Array.isArray on a revoked
  // Proxy throws instead of judging. The scan also catches a
  // Proxy prototype (round 14 audit: Object.create(proxy) trapped
  // through for..in enumeration).
  const proxyFound = proxyCarrierFound([record, allowed]);
  if (proxyFound) {
    return [...prototypePollutionErrors(label),
      proxyScanError(label, proxyFound)];
  }
  if (!isPlainObject(record)) return [`${label} must be an object`];
  const errors = [...prototypePollutionErrors(label)];
  const proto = Object.getPrototypeOf(record);
  if (proto !== Object.prototype && proto !== null) {
    errors.push(`${label} is not a plain record (inherited carriers are unjudgeable identity)`);
  }
  for (const key of Object.getOwnPropertyNames(record)) {
    if (!allowed.includes(key)) {
      errors.push(`${label}.${key} is not a known carrier of this surface (allowlist)`);
    }
  }
  errors.push(...symbolKeyErrors(record, label));
  for (const key in record) {
    if (!Object.hasOwn(record, key)) {
      errors.push(`${label}.${key} is an inherited carrier (unjudgeable identity)`);
    }
  }
  return errors;
}
/** Strict local-state shape: an extra carrier on a locally persisted
 * object (pinned.extraPin, binding.orgId, receipts.orgId) is another
 * operation's identity, never agreement by being ignored (round 6 P2-1).
 * Server surfaces declare their own allowlists through the same helper
 * (round 9). */
export function strictKeyErrors(record, allowed, label) {
  return carrierKeyErrors(record, label, allowed);
}
/** Symbol keys are identity carriers too (round 7 P2-5): Object.keys
 * never sees them, so a symbol-keyed orgId agreed by invisibility.
 * Own symbols (enumerable or not) and inherited enumerable symbols. */
export function symbolKeyErrors(record, label) {
  if (!record || typeof record !== "object") return [];
  // Exported judge (round 14 P2-3): a Proxy here previously invoked
  // ownKeys/getPrototypeOf traps and returned [] agreement; a Proxy
  // prototype trapped the same way (audit).
  const proxyFound = proxyCarrierFound([record]);
  if (proxyFound) return [proxyScanError(label, proxyFound)];
  const errors = Object.getOwnPropertySymbols(record)
    .map(() => `${label} carries a symbol-keyed carrier (unjudgeable identity)`);
  let proto = Object.getPrototypeOf(record);
  while (proto && proto !== Object.prototype) {
    // Enumerable or not (round 10 P2-3): a non-enumerable inherited
    // symbol carrier is still a carrier.
    for (const sym of Object.getOwnPropertySymbols(proto)) {
      if (STANDARD_PROTOTYPE_MEMBERS.get(proto)?.has(sym)) continue;
      errors.push(`${label} carries an inherited symbol-keyed carrier (unjudgeable identity)`);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return errors;
}
/** Deep carrier walk: symbol/inherited/non-plain/circular carriers at
 * any depth are unjudgeable. Bounded; exceeding the bound is an error,
 * never silent agreement (round 9: depth overflow previously returned
 * no errors, so a deep symbol carrier agreed by being out of reach). */
export function deepCarrierErrors(value, label, { flagUndefined = false } = {},
                                  depth = 0, ancestors = new Set()) {
  // Non-JSON primitives are corrupt carriers, never agreement
  // (round 10 P2-2: a BigInt in fallbackHistory judged valid, then
  // threw out of receipt JSON serialization; NaN/Infinity collapse
  // to null in JSON and compare false everywhere).
  if (typeof value === "bigint" || typeof value === "function"
      || typeof value === "symbol"
      || (typeof value === "number" && !Number.isFinite(value))) {
    return [`${label} carries a non-JSON ${typeof value} carrier (unjudgeable identity)`];
  }
  if (value === undefined && depth === 0) {
    return [`${label} is explicitly undefined (corrupt carrier)`];
  }
  if (!value || typeof value !== "object") return [];
  if (types.isProxy(value)) {
    return [`${label} is a Proxy (unjudgeable identity)`];
  }
  // Top-level scan (round 14 audit): a nested or prototype Proxy
  // must be found before the walk enumerates through its traps.
  if (depth === 0) {
    const proxyFound = proxyCarrierFound([value]);
    if (proxyFound) return [proxyScanError(label, proxyFound)];
  }
  if (depth > 12) return [`${label} nested beyond the judging bound (unjudgeable identity)`];
  if (ancestors.has(value)) return [`${label} is circular (unjudgeable identity)`];
  const errors = [...(depth === 0 ? prototypePollutionErrors(label) : []),
    ...symbolKeyErrors(value, label)];
  if (!Array.isArray(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      errors.push(`${label} is not a plain record (inherited carriers are unjudgeable identity)`);
    }
    for (const key in value) {
      if (!Object.hasOwn(value, key)) {
        errors.push(`${label}.${key} is an inherited carrier (unjudgeable identity)`);
      }
    }
  } else {
    for (const key of Object.getOwnPropertyNames(value)) {
      if (key !== "length" && !/^\d+$/.test(key)) {
        errors.push(`${label}.${key} is an extra carrier on an array (unjudgeable identity)`);
      }
    }
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.hasOwn(value, i)) {
        errors.push(`${label}[${i}] is a hole (corrupt carrier)`);
      }
    }
  }
  ancestors.add(value);
  // Every own carrier, enumerable or not (round 10): Object.entries
  // alone let a non-enumerable nested carrier agree by invisibility,
  // and an accessor carrier can lie or throw on read.
  for (const key of Object.getOwnPropertyNames(value)) {
    if (Array.isArray(value) && key === "length") continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.get || descriptor.set) {
      errors.push(`${label}.${key} is an accessor carrier (unjudgeable identity)`);
      continue;
    }
    if (!descriptor.enumerable) {
      errors.push(`${label}.${key} is a non-enumerable carrier (unjudgeable identity)`);
    }
    const child = descriptor.value;
    // Explicit undefined is a non-JSON carrier wherever it appears
    // (round 11 minor: deepCarrierErrors([undefined]) returned [] —
    // JSON cannot carry undefined, so a present undefined element/
    // property is corrupt, not absence; flagUndefined is retained
    // for call-site compatibility and no longer gates this).
    if (child === undefined) {
      errors.push(`${label}.${key} is explicitly undefined (corrupt carrier)`);
    }
    errors.push(...deepCarrierErrors(child, `${label}.${key}`,
      { flagUndefined }, depth + 1, ancestors));
  }
  ancestors.delete(value);
  return errors;
}
/** Guarded judging (round 9 minor class): a throwing getter, BigInt or
 * circular carrier anywhere in a judged record is invalid evidence,
 * never an exception escaping the judge as a crash (or, worse, being
 * caught upstream as a retryable error). */
const guardedErrors = (label, fn, args = []) => {
  // Round 14 P2-3 class fix: every guarded judge scans its judged
  // graph for Proxy carriers BEFORE the impl reads a single field,
  // so no judge can record the Proxy error and then keep judging
  // through the traps. Callers pass every judged argument.
  const found = proxyCarrierFound(args);
  if (found) return [proxyScanError(label, found)];
  try { return fn(); }
  catch (error) {
    return [`${label} unjudgeable (${error?.message ?? safeCarrierShow(error)})`];
  }
};
const guardedVerdict = (label, fn, extra = {}, args = []) => {
  const found = proxyCarrierFound(args);
  if (found) {
    return { valid: false, ...extra,
      errors: [proxyScanError(label, found)] };
  }
  try { return fn(); }
  catch (error) {
    return { valid: false, ...extra,
      errors: [`${label} unjudgeable (${error?.message ?? safeCarrierShow(error)})`] };
  }
};
/** Identity carriers every judged surface may legitimately carry, each
 * judged against the operation context by identityContextErrors. A
 * carrier present with no context to judge it is unjudgeable. Surface
 * allowlists extend this with their own carriers; anything else —
 * nested run/org/application/workspace containers, flat aliases,
 * environment/baseUrl/sdkVersion/provider/strategy/limits spellings —
 * is foreign to the surface and fails closed (round 9 P2-1). */
const IDENTITY_CARRIERS = [
  "orgId", "organizationId", "tenantId", "documentId", "runId",
  "fullProcessingRunId", "pipelineRunId", "applicationId", "partnerId",
  "slot", "type", "documentTypeId", "declaredDocumentTypeId",
  "declaredType", "documentTypeVersion", "declaredDocumentTypeVersion",
  "documentType", "externalRef", "pinnedVersions", "typeResolution",
  "mappingProfileId", "profileId", "mappingProfileVersion",
  "profileVersion", "processingPolicyId", "policyId",
  "processingPolicyVersion", "policyVersion", "mappingProfile",
  "profile", "processingPolicy", "policy", "orgPolicy", "deletedAt",
  "deleted", "kind", "stage", "stageType", "contractVersion",
  "outputSchemaVersion", "createdAt", "updatedAt", "startedAt",
  "completedAt", "finishedAt", "submittedAt", "claimedAt", "expiresAt",
  "leaseExpiresAt", "archivedAt", "publishedAt", "timestamp", "document",
];
/** Status trio + mapping/extraction id carriers (round 10 P2-1):
 * allowlisted on every surface in round 9 but judged on almost none,
 * so a foreign mappingRunId/extractionId/runStatus/mappingStatus
 * agreed everywhere. They are no longer identity-base carriers: each
 * surface below re-adds exactly the ones it judges (status vocabulary
 * per surface; run/mapping status coherence against the carrying
 * status; mappingRunId corroborated across surfaces or equal to the
 * mapping id; extractionId bound to the extraction record, never list membership). A surface
 * that does not re-add one rejects it as foreign. */
const STATUS_TRIO_KEYS = ["status", "runStatus", "mappingStatus"];
const RUN_ID_CARRIER_KEYS = ["mappingRunId", "extractionId"];
const RUN_SURFACE_KEYS = [...IDENTITY_CARRIERS, ...STATUS_TRIO_KEYS,
  ...RUN_ID_CARRIER_KEYS, "id",
  "effectiveProcessing", "mappingResult", "extraction"];
const EFF_KEYS = [...IDENTITY_CARRIERS, "status", "mappingRunId",
  "useCasePolicy", "useCaseId",
  "useCaseVersion", "documentVariantId", "persistedOverrides",
  "runtimeOverride", "aiProhibited", "fullProcessing", "limits",
  "phase", "revision", "fingerprint", "counters", "stages", "attempts",
  "fallbackHistory", "mappingResult", "extraction"];
const STAGE_KEYS = [...IDENTITY_CARRIERS, "strategy",
  "requestedStrategy", "providerKind", "executionStrategy",
  "providerId", "providerVersion", "provider", "fallback",
  "maxAttempts", "fallbackUsed", "workerPool", "source"];
const ATTEMPT_KEYS = [...STAGE_KEYS, "attempt", "attemptNumber", "status"];
const MAPPING_KEYS = [...IDENTITY_CARRIERS, ...STATUS_TRIO_KEYS,
  ...RUN_ID_CARRIER_KEYS, "id", "outputType", "input",
  "provenance", "output"];
const MAPPING_INPUT_KEYS = [...IDENTITY_CARRIERS, "extractionId",
  "extractionIds"];
const PROVENANCE_ENTRY_KEYS = [...IDENTITY_CARRIERS, "source",
  "confidence", "field", "targetPath"];
const EXTRACTION_KEYS = [...IDENTITY_CARRIERS, ...STATUS_TRIO_KEYS,
  ...RUN_ID_CARRIER_KEYS, "id", "resolutionStatus",
  "classification"];
const CLASSIFICATION_KEYS = [...IDENTITY_CARRIERS, "status", "provenance",
  "confidence"];
const CLAIM_KEYS = [...IDENTITY_CARRIERS, "status", "taskId", "claimId",
  "stageId", "fencingToken", "inputFingerprint", "leaseExpiresAt", "packet"];
const RESULT_KEYS = [...IDENTITY_CARRIERS, "status", "taskId", "claimId",
  "stageId", "fencingToken", "inputFingerprint", "output",
  "mappingResult", "extraction"];
const PACKET_KEYS = [...IDENTITY_CARRIERS, "status", "id", "taskId",
  "stageId", "inputFingerprint", "leaseExpiresAt", "input",
  "effectiveProcessing", "configurationVersion"];
const PACKET_INPUT_KEYS = [...IDENTITY_CARRIERS, "extractedText",
  "classification"];
const NESTED_DOCUMENT_KEYS = [...IDENTITY_CARRIERS, "status", "id",
  "metadata", "idempotencyKey", "contentTrust", "fileName", "mimeType"];
const DOCUMENT_KEYS = [...NESTED_DOCUMENT_KEYS, "mappingResult",
  "extraction"];
const UPLOAD_KEYS = [...IDENTITY_CARRIERS, "status", "id", "deduplicated"];
const HEARTBEAT_KEYS = [...IDENTITY_CARRIERS, "status", "id", "taskId",
  "claimId", "stageId", "fencingToken", "leaseExpiresAt"];
const VALIDATION_KEYS = [...IDENTITY_CARRIERS, "status", "id", "valid",
  "errors", "references", "recordId", "configId", "version"];
/**
 * Every present identity carrier on a server record, judged against the
 * operation context (round 7 P2-2/P2-3/P2-4 class, extended rounds
 * 8-9): org in all its spellings (orgId/organizationId/tenantId),
 * document (flat and nested `document` record), run, application,
 * partner, slot, document type forms, flat AND nested mapping-profile /
 * processing-policy pins, deletedAt/deleted stamps, kind/stage/stageType
 * vocabulary, contract/output-schema version, server timestamps and
 * externalRef. A present carrier with no context value to judge it
 * against is unjudgeable identity, never agreement by being ignored —
 * callers pass the full context (scripts thread
 * applicationId/partnerId/slot from the persisted binding) and declare
 * the kind/stage vocabulary their surface legitimately carries
 * (ctx.kind/ctx.stage/ctx.stageType: allowlist, or null when the
 * carrier is foreign to the surface; absent context = unjudgeable).
 * Round 9: callers must also declare ctx.allowedKeys, the exact
 * per-surface carrier allowlist — denylist enumeration of foreign
 * spellings (nested run/org/workspace containers, org_id/environment/
 * baseUrl/sdkVersion/provider/limits aliases) lagged a surface behind
 * every round, so an undeclared carrier now fails closed and a caller
 * that forgets its allowlist fails closed too. Status carriers are
 * judged per surface by the caller. The one deletedAt exception is
 * the cleanup delete response, whose stamp is the proof of
 * soft-deletion (ctx.allowDeletedAt, judged strict + coherent, and
 * never propagated to nested records). Nested document records must
 * positively carry their id (empty/type-only/documentId-only nested
 * documents are partial identity), except the shape-probed packet
 * input.document form (ctx.nestedDocumentForm "documentId").
 * Versionless string pins (mappingProfile: "<id>") are partial
 * identity; the documentType string form remains type identity only,
 * like the flat type carrier (scoped).
 */
function identityContextErrorsImpl(record, label, ctx = {}) {
  // Early return (round 14 P2-3): recording the Proxy error from
  // carrierKeyErrors and continuing judged ~60 fields through the
  // traps. A Proxy record is one error, zero trap invocations.
  if (record && typeof record === "object" && types.isProxy(record)) {
    return [`${label} is a Proxy (unjudgeable identity)`];
  }
  if (!Array.isArray(ctx.allowedKeys)) {
    return [`${label} judged without a declared surface allowlist (unjudgeable identity)`];
  }
  if (!isPlainObject(record)) return [`${label} must be an object`];
  const errors = [...carrierKeyErrors(record, label, ctx.allowedKeys)];
  const judge = (fields, expected, what) => {
    for (const field of fields) {
      if (!Object.hasOwn(record, field)) continue;
      if (expected === null) continue; // carrier means something else here; caller judges it
      if (expected === undefined) {
        errors.push(`${label}.${field} present but no ${what} context to judge it against`);
      } else if (!presentEqual(record[field], expected)) {
        errors.push(`${label}.${field} ${safeCarrierShow(record[field] ?? null)} !== expected ${safeCarrierShow(expected)}`);
      }
    }
  };
  judge(["orgId", "organizationId", "tenantId"], ctx.expectedOrgId, "org");
  judge(["documentId"], ctx.documentId, "document");
  judge(["runId", "fullProcessingRunId", "pipelineRunId"], ctx.runId, "run");
  judge(["applicationId"], ctx.applicationId, "application");
  judge(["partnerId"], ctx.partnerId, "partner");
  judge(["slot"], ctx.slot, "slot");
  // Flat pin carriers (round 8 P2-1): a mappingProfileId /
  // processingPolicyId naming another config, or a version 999 beside
  // a correct effectiveProcessing, is foreign routing identity on
  // EVERY surface — acceptance, envelope, adoption candidate,
  // completion claim/result, mapping/extraction, packet, document.
  // Judged here, in the one context judge, so no surface can forget.
  judge(["mappingProfileId", "profileId"], CONFIG_IDS.mappingProfileId,
    "mapping profile");
  judge(["processingPolicyId", "policyId"], CONFIG_IDS.processingPolicyId,
    "processing policy");
  judge(["mappingProfileVersion", "profileVersion"],
    isCompletePinned(ctx.pinned) ? ctx.pinned.mappingProfileVersion : undefined,
    "mapping profile version");
  judge(["processingPolicyVersion", "policyVersion"],
    isCompletePinned(ctx.pinned) ? ctx.pinned.processingPolicyVersion : undefined,
    "processing policy version");
  // Nested pin objects: BOTH id and version present-and-equal, exact
  // keys. The versionless string form is partial identity (round 9
  // minor), never agreement.
  for (const [field, expectedId, expectedVersion] of [
    ["mappingProfile", CONFIG_IDS.mappingProfileId,
     isCompletePinned(ctx.pinned) ? ctx.pinned.mappingProfileVersion : undefined],
    ["profile", CONFIG_IDS.mappingProfileId,
     isCompletePinned(ctx.pinned) ? ctx.pinned.mappingProfileVersion : undefined],
    ["processingPolicy", CONFIG_IDS.processingPolicyId,
     isCompletePinned(ctx.pinned) ? ctx.pinned.processingPolicyVersion : undefined],
    ["policy", CONFIG_IDS.processingPolicyId,
     isCompletePinned(ctx.pinned) ? ctx.pinned.processingPolicyVersion : undefined],
    ["orgPolicy", CONFIG_IDS.processingPolicyId,
     isCompletePinned(ctx.pinned) ? ctx.pinned.processingPolicyVersion : undefined],
  ]) {
    if (!Object.hasOwn(record, field)) continue;
    const nested = record[field];
    const ok = isPlainObject(nested)
      && strictKeyErrors(nested, ["id", "version"], `${label}.${field}`).length === 0
      && presentEqual(nested.id, expectedId)
      && presentEqual(nested.version, expectedVersion);
    if (!ok) errors.push(`${label}.${field} conflicts with pinned ${field} identity (nested pins must carry id and version)`);
  }
  // Document-record carriers judged wherever they ride (round 9 class
  // audit): upload metadata is the exact synthetic marker we sent,
  // fileName/mimeType the synthetic fixture, contentTrust a non-empty
  // stamp, idempotencyKey the persisted upload key (unjudgeable
  // without that context).
  if (Object.hasOwn(record, "metadata")) {
    const metadata = record.metadata;
    if (!isPlainObject(metadata)
        || strictKeyErrors(metadata, ["phase", "synthetic"],
             `${label}.metadata`).length > 0
        || metadata.phase !== "axemytax-phase0"
        || metadata.synthetic !== true) {
      errors.push(`${label}.metadata is not the synthetic phase0 upload marker`);
    }
  }
  if (Object.hasOwn(record, "fileName")
      && record.fileName !== "axemytax-phase0-synthetic-pan.pdf") {
    errors.push(`${label}.fileName ${safeCarrierShow(record.fileName ?? null)} is not the synthetic fixture file`);
  }
  if (Object.hasOwn(record, "mimeType") && record.mimeType !== "application/pdf") {
    errors.push(`${label}.mimeType ${safeCarrierShow(record.mimeType ?? null)} is not application/pdf`);
  }
  if (Object.hasOwn(record, "contentTrust")
      && !isNonEmptyString(record.contentTrust)) {
    errors.push(`${label}.contentTrust present but corrupt`);
  }
  if (Object.hasOwn(record, "idempotencyKey")) {
    if (ctx.uploadIdempotencyKey === undefined) {
      errors.push(`${label}.idempotencyKey present but no upload-key context to judge it against`);
    } else if (!presentEqual(record.idempotencyKey, ctx.uploadIdempotencyKey)) {
      errors.push(`${label}.idempotencyKey conflicts with the persisted upload key`);
    }
  }
  // Deleted stamps: a live record carrying deletedAt/deleted is a
  // deleted identity, never a live match (round 8 P2-1: acceptance and
  // mappingResult deletedAt read as valid). Cleanup's delete response
  // is the sole allowDeletedAt surface; its stamp must be a strict,
  // non-future timestamp coherent with createdAt/updatedAt (round 9
  // minor: deletedAt before createdAt read as soft-deletion proof).
  if (Object.hasOwn(record, "deletedAt") && record.deletedAt !== null) {
    if (ctx.allowDeletedAt === true) {
      const deletedAt = parseServerStamp(record.deletedAt);
      if (deletedAt === null || deletedAt > Date.now() + CLOCK_SKEW_TOLERANCE_MS) {
        errors.push(`${label}.deletedAt present but not a coherent timestamp`);
      } else {
        for (const field of ["createdAt", "updatedAt"]) {
          const stamp = parseServerStamp(record[field]);
          if (stamp !== null && deletedAt < stamp) {
            errors.push(`${label}.deletedAt precedes ${field}`);
          }
        }
      }
    } else {
      errors.push(`${label}.deletedAt present non-null; deleted identity`);
    }
  }
  // deleted:true is the cleanup delete response's own marker, judged
  // only under the same threaded allowance as deletedAt (round 10
  // P2-4: the allowance existed in documentCarrierErrors but was
  // never threaded here, so a legitimate deleted:true response was
  // rejected; nested records never inherit it).
  if (Object.hasOwn(record, "deleted") && record.deleted !== false
      && !(ctx.allowDeleted === true && record.deleted === true)) {
    errors.push(`${label}.deleted present and not false`);
  }
  // Contract identity: the only contract this POC speaks is "1"; a
  // claim and result agreeing on 999 agree on a foreign contract.
  for (const field of ["contractVersion", "outputSchemaVersion"]) {
    if (Object.hasOwn(record, field) && record[field] !== "1") {
      errors.push(`${label}.${field} ${safeCarrierShow(record[field] ?? null)} !== "1"`);
    }
  }
  // Server timestamps: strict ISO datetime (round 9 minor: year-only
  // and future createdAt read as coherent), createdAt/updatedAt
  // present must parse (null included) and cohere, past lifecycle
  // stamps must not be future beyond clock skew; lease/expiry stamps
  // are legitimately future. Garbage time is corrupt identity.
  const nowMs = Date.now();
  for (const field of ["createdAt", "updatedAt"]) {
    if (!Object.hasOwn(record, field)) continue;
    const stamp = parseServerStamp(record[field]);
    if (stamp === null) {
      errors.push(`${label}.${field} present but not a strict ISO timestamp`);
    } else if (stamp > nowMs + CLOCK_SKEW_TOLERANCE_MS) {
      errors.push(`${label}.${field} is in the future`);
    }
  }
  const createdMs = parseServerStamp(record.createdAt);
  const updatedMs = parseServerStamp(record.updatedAt);
  if (createdMs !== null && updatedMs !== null && updatedMs < createdMs) {
    errors.push(`${label}.updatedAt precedes createdAt`);
  }
  for (const field of ["startedAt", "completedAt", "finishedAt", "submittedAt",
                       "claimedAt", "archivedAt", "publishedAt", "timestamp"]) {
    if (!Object.hasOwn(record, field) || record[field] === null) continue;
    const stamp = parseServerStamp(record[field]);
    if (stamp === null) {
      errors.push(`${label}.${field} present but not a strict ISO timestamp`);
    } else if (stamp > nowMs + CLOCK_SKEW_TOLERANCE_MS) {
      errors.push(`${label}.${field} is in the future`);
    }
  }
  for (const field of ["expiresAt", "leaseExpiresAt"]) {
    if (Object.hasOwn(record, field) && record[field] !== null
        && parseServerStamp(record[field]) === null) {
      errors.push(`${label}.${field} present but not a strict ISO timestamp`);
    }
  }
  // kind/stage/stageType vocabulary is surface identity (round 8 P2-1:
  // acceptance kind "result" / stage "classification" read as a start
  // acceptance). Each caller declares its surface vocabulary.
  const judgeVocabulary = (field, allowed) => {
    if (!Object.hasOwn(record, field)) return;
    if (allowed === undefined) {
      errors.push(`${label}.${field} present but no ${field} context to judge it against`);
      return;
    }
    if (allowed === null) {
      errors.push(`${label}.${field} present but not a carrier of this surface`);
      return;
    }
    const values = Array.isArray(allowed) ? allowed : [allowed];
    const value = record[field];
    if (field === "stage" && isPlainObject(value)) {
      const carriers = ["id", "type", "stageId", "stageType", "name"]
        .filter((f) => Object.hasOwn(value, f));
      if (strictKeyErrors(value, ["id", "type", "stageId", "stageType", "name"],
            `${label}.stage`).length > 0
          || carriers.length === 0
          || carriers.some((f) => !values.includes(value[f]))) {
        errors.push(`${label}.stage conflicts with the expected stage`);
      }
      return;
    }
    if (!values.includes(value)) {
      errors.push(`${label}.${field} ${safeCarrierShow(value ?? null)} is not this surface's ${field}`);
    }
  };
  judgeVocabulary("kind", ctx.kind);
  judgeVocabulary("stage", ctx.stage);
  judgeVocabulary("stageType", ctx.stageType);
  // Nested document record (round 8 P2-1, extended round 9): judged by
  // this same judge as a document surface, bounded recursion, and it
  // must positively carry its identity — an empty {}, type-only, or
  // documentId-without-id nested document is partial identity, never
  // agreement. The shape-probed packet input.document carries
  // documentId instead of id (ctx.nestedDocumentForm). The cleanup
  // allowDeletedAt allowance never propagates into nested records.
  if (Object.hasOwn(record, "document")) {
    const doc = record.document;
    const depth = ctx._documentDepth ?? 0;
    if (depth >= 3) {
      errors.push(`${label}.document nested beyond the judging bound`);
    } else if (typeof doc === "string") {
      if (!presentEqual(doc, ctx.documentId)) {
        errors.push(`${label}.document ${safeCarrierShow(doc)} !== expected document`);
      }
    } else if (!isPlainObject(doc)) {
      errors.push(`${label}.document present but not an object`);
    } else {
      errors.push(...identityContextErrors(doc, `${label}.document`,
        { ...ctx, allowedKeys: NESTED_DOCUMENT_KEYS,
          kind: ["document", "upload", "file"], stage: null,
          stageType: undefined, allowDeletedAt: false, allowDeleted: false,
          nestedDocumentForm: "id", _documentDepth: depth + 1 }));
      errors.push(...typeCarrierErrors(doc, `${label}.document`,
        ctx.pinned, ctx.externalRef));
      if (ctx.nestedDocumentForm === "documentId") {
        if (!presentEqual(doc.documentId, ctx.documentId)) {
          errors.push(`${label}.document.documentId absent or conflicts with expected document`);
        }
        if (Object.hasOwn(doc, "id") && !presentEqual(doc.id, ctx.documentId)) {
          errors.push(`${label}.document.id conflicts with expected document`);
        }
      } else if (!presentEqual(doc.id, ctx.documentId)) {
        errors.push(`${label}.document.id absent or ${safeCarrierShow(doc.id ?? null)} !== expected ${safeCarrierShow(ctx.documentId ?? null)} (nested document must positively carry its id)`);
      }
      if (ctx.nestedDocumentForm !== "documentId"
          && !["type", "documentTypeId", "declaredDocumentTypeId",
               "documentType"].some((f) => Object.hasOwn(doc, f))) {
        errors.push(`${label}.document carries no document type (partial nested identity)`);
      }
      if (Object.hasOwn(doc, "status") && !DOCUMENT_STATUSES.includes(doc.status)) {
        errors.push(`${label}.document.status ${safeCarrierShow(doc.status ?? null)} is not a live document status`);
      }
    }
  }
  if (isCompletePinned(ctx.pinned)) {
    judge(["type", "documentTypeId", "declaredDocumentTypeId", "declaredType"],
      ctx.pinned.documentTypeId, "document type");
    judge(["documentTypeVersion", "declaredDocumentTypeVersion"],
      ctx.pinned.documentTypeVersion, "document type version");
    if (Object.hasOwn(record, "documentType")) {
      const docType = record.documentType;
      // Object form must carry BOTH id and version, every alias
      // present-and-equal (round 8 minor). The string form is type
      // identity only, like the flat type carrier (scoped, round 9).
      const idCarriers = ["id", "documentTypeId"]
        .filter((f) => isPlainObject(docType) && Object.hasOwn(docType, f));
      const versionCarriers = ["version", "documentTypeVersion"]
        .filter((f) => isPlainObject(docType) && Object.hasOwn(docType, f));
      const ok = docType === ctx.pinned.documentTypeId
        || (isPlainObject(docType)
            && strictKeyErrors(docType,
                 ["id", "documentTypeId", "version", "documentTypeVersion"],
                 `${label}.documentType`).length === 0
            && idCarriers.length > 0
            && idCarriers.every((f) => presentEqual(docType[f], ctx.pinned.documentTypeId))
            && versionCarriers.length > 0
            && versionCarriers.every((f) => presentEqual(docType[f],
                                                         ctx.pinned.documentTypeVersion))
            && identityContextErrors(docType, `${label}.documentType`,
                 { ...ctx, allowedKeys: ["id", "documentTypeId", "version",
                     "documentTypeVersion"],
                   kind: ["document-type", "documentType"], stage: null,
                   stageType: undefined }).length === 0);
      if (!ok) errors.push(`${label}.documentType conflicts with pinned document type`);
    }
  } else if (["type", "documentTypeId", "declaredDocumentTypeId", "declaredType",
              "documentTypeVersion", "declaredDocumentTypeVersion", "documentType"]
             .some((f) => Object.hasOwn(record, f))) {
    errors.push(`${label} carries document-type identity but pinned versions are incomplete`);
  }
  errors.push(...externalRefErrors(record, label, ctx.externalRef));
  return errors;
}
export const identityContextErrors = (record, label, ctx = {}) =>
  guardedErrors(label, () => identityContextErrorsImpl(record, label, ctx),
    [record, ctx]);
export function pinnedErrors(pinned) {
  const proxyFound = proxyCarrierFound([pinned]);
  if (proxyFound) return [proxyScanError("pinned", proxyFound)];
  if (!isPlainObject(pinned)) return ["pinned must be an object"];
  const errors = [...strictKeyErrors(pinned,
    ["documentTypeId", "documentTypeVersion", "mappingProfileVersion", "processingPolicyVersion"], "pinned")];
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
export function canonical(value, ancestors = new Set()) {
  // A Proxy has no canonical encoding and must not be read through
  // its traps into "{}" agreement (round 14 P2-3 audit).
  if (value && (typeof value === "object" || typeof value === "function")
      && types.isProxy(value)) {
    throw new TypeError("canonical: Proxy values have no canonical encoding");
  }
  if (value === undefined) return "undefined";
  if (Object.is(value, -0)) return "-0"; // JSON.stringify(-0) === "0" would collapse sign identity
  if (typeof value === "number" && !Number.isFinite(value)) return String(value); // NaN / Infinity / -Infinity
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "function" || typeof value === "symbol") {
    throw new TypeError(`canonical: ${typeof value} values have no canonical encoding`);
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? `Date(${value.toISOString()})` : "Date(Invalid)";
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new TypeError("canonical: circular values have no canonical encoding");
    ancestors.add(value);
    try { return `[${value.map((v) => canonical(v, ancestors)).join(",")}]`; }
    finally { ancestors.delete(value); }
  }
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
    if (ancestors.has(value)) throw new TypeError("canonical: circular values have no canonical encoding");
    ancestors.add(value);
    try {
      const entries = Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child, ancestors)}`);
      return `{${entries.join(",")}}`;
    } finally { ancestors.delete(value); }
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
/** A baseRevisions snapshot is complete or it is not identity: exactly
 * the partner fields, each a non-negative integer. */
export function baseRevisionErrors(baseRevisions) {
  const proxyFound = proxyCarrierFound([baseRevisions]);
  if (proxyFound) return [proxyScanError("baseRevisions", proxyFound)];
  if (!isPlainObject(baseRevisions)) return ["baseRevisions must be an object"];
  const errors = [...strictKeyErrors(baseRevisions, PARTNER_FIELDS, "baseRevisions")];
  for (const field of PARTNER_FIELDS) {
    if (!isNonNegativeInt(baseRevisions[field])) {
      errors.push(`baseRevisions.${field} must be a non-negative integer`);
    }
  }
  return errors;
}
export function idempotencyKey({ operation, seed, applicationId, partnerId, slot, generation, sequence, contentSha256, pinned, baseRevisions }) {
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
  // baseRevisions is bound into key identity (round 6 P1-1): the
  // snapshot was only bounded by current revisions, so tampering it
  // 0 -> 2 (= current) kept every key recomputing and resume overwrote
  // a newer extracted value. Any snapshot edit now breaks the keys.
  const baseErrors = baseRevisionErrors(baseRevisions);
  if (baseErrors.length) throw new TypeError(`idempotencyKey: ${baseErrors.join("; ")}`);
  // Canonical-JSON encoding is unambiguous (no delimiter injection) and
  // key-order independent: the same pinned versions in a different object
  // key order are the same logical operation and must replay, not fork.
  const parts = ["axemytax-phase0", operation, seed, applicationId, partnerId, slot, generation, sequence, contentSha256, pinned, baseRevisions];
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
    errors.push(`intent.sdkVersion ${safeCarrierShow(intent.sdkVersion ?? null)} !== pinned ${EXPECTED_SDK_VERSION}`);
  }
  if (isPlainObject(intent.externalRef) && !presentEqual(intent.externalRef.type, EXTERNAL_REF_TYPE)) {
    errors.push(`intent.externalRef.type ${safeCarrierShow(intent.externalRef.type ?? null)} !== ${EXTERNAL_REF_TYPE}`);
  }
  const binding = intent.binding;
  const recomputable = isValidSeed(intent.seed) && isPlainObject(binding)
    && isNonEmptyString(binding.applicationId) && isNonEmptyString(binding.partnerId)
    && isNonEmptyString(binding.slot)
    && isPositiveInt(binding.generation) && isPositiveInt(binding.sequence)
    && typeof intent.contentSha256 === "string" && intent.contentSha256.trim() !== ""
    && isCompletePinned(intent.pinned) && isPlainObject(intent.keys)
    && baseRevisionErrors(binding.baseRevisions).length === 0;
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
function pocStateErrorsImpl(state) {
  if (!isPlainObject(state)) return ["state must be an object"];
  const errors = [...strictKeyErrors(state,
    ["intent", "application", "receipts", "appliedMarker"], "state"),
    // Persisted JSON state can never legitimately carry symbol keys or
    // explicit-undefined values; either is a tampered/corrupt carrier
    // (round 7 P2-5: appliedMarker undefined read as not-applied).
    ...deepCarrierErrors(state, "state", { flagUndefined: true })];
  // appliedMarker is always persisted (null until applied); an absent
  // marker is corrupt state, never "not applied yet" by omission.
  if (!Object.hasOwn(state, "appliedMarker")) {
    errors.push("state.appliedMarker must be present (null until applied)");
  }
  const intent = state.intent;
  if (!isPlainObject(intent)) { errors.push("state.intent must be an object"); return errors; }
  errors.push(...strictKeyErrors(intent,
    ["seed", "binding", "keys", "contentSha256", "pinned", "orgId", "externalRef",
     "sdkVersion", "documentCoreCommit", "baseUrl", "writtenAt"], "intent"));
  if (intent.documentCoreCommit !== undefined && !isNonEmptyString(intent.documentCoreCommit)) {
    errors.push("intent.documentCoreCommit must be a non-empty string when present");
  }
  // Known POC constants (round 6 P2-1): this POC processes exactly the
  // synthetic PAN fixture in the partner-pan slot at pan@1. A consistent
  // aadhaar/other-content operation is another operation's state.
  if (isPlainObject(intent.pinned)
      && (!presentEqual(intent.pinned.documentTypeId, PINNED.documentTypeId)
          || !presentEqual(intent.pinned.documentTypeVersion, PINNED.documentTypeVersion))) {
    errors.push(`intent.pinned document type must be ${PINNED.documentTypeId}@${PINNED.documentTypeVersion} (known POC constant)`);
  }
  if (typeof intent.contentSha256 === "string"
      && !presentEqual(intent.contentSha256, sha256(syntheticPdf(FIXTURE_LINES)))) {
    errors.push("intent.contentSha256 does not equal the synthetic fixture hash (known POC constant)");
  }
  if (!isValidSeed(intent.seed)) errors.push("intent.seed must be a path-safe non-empty seed");
  if (!isNonEmptyString(intent.orgId)) errors.push("intent.orgId must be a non-empty string (absent org never agrees)");
  if (!isNonEmptyString(intent.baseUrl)) errors.push("intent.baseUrl must be a non-empty string (environment identity)");
  errors.push(...deterministicIntentErrors(intent));
  errors.push(...pinnedErrors(intent.pinned).map((e) => `intent.${e}`));
  if (!isPlainObject(intent.externalRef)
      || !isNonEmptyString(intent.externalRef.type) || !isNonEmptyString(intent.externalRef.id)) {
    errors.push("intent.externalRef must carry non-empty type and id (absent externalRef never matches)");
  } else {
    errors.push(...strictKeyErrors(intent.externalRef, ["type", "id"], "intent.externalRef"));
  }
  if (!isPlainObject(intent.keys)
      || !isNonEmptyString(intent.keys.upload) || !isNonEmptyString(intent.keys.start)) {
    errors.push("intent.keys must carry non-empty upload and start idempotency keys");
  } else {
    errors.push(...strictKeyErrors(intent.keys, ["upload", "start"], "intent.keys"));
  }
  const binding = intent.binding;
  if (!isPlainObject(binding)) errors.push("intent.binding must be an object");
  else {
    errors.push(...strictKeyErrors(binding,
      ["applicationId", "partnerId", "slot", "generation", "sequence",
       "baseRevisions", "mappingProfileVersion"], "intent.binding"));
    if (!presentEqual(binding.slot, POC_SLOT)) {
      errors.push(`intent.binding.slot must be ${POC_SLOT} (known POC constant)`);
    }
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
      // Known fixture constant (round 7 P1-1): the snapshot is the
      // synthetic application's revisions at intent write. Tampering it
      // AND recomputing the keys must still fail — key recomputation
      // alone launders any self-consistent snapshot.
      if (baseRevisionErrors(binding.baseRevisions).length === 0
          && canonical(binding.baseRevisions) !== canonical(FIXTURE_BASE_REVISIONS)) {
        errors.push(`intent.binding.baseRevisions ${canonical(binding.baseRevisions)} !== fixture constant ${canonical(FIXTURE_BASE_REVISIONS)} (known POC constant)`);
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
  if (parseServerStamp(intent.writtenAt) === null) {
    errors.push("intent.writtenAt must be a strict ISO timestamp");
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
      if (partner && isPlainObject(partner.slotState)
          && Object.keys(partner.slotState).some((slot) => slot !== POC_SLOT)) {
        errors.push(`state.application partner slotState names a slot other than ${POC_SLOT}`);
      }
      // The fixture application has exactly one partner; a second
      // partner record is another operation's application.
      if (Array.isArray(state.application.partners) && state.application.partners.length !== 1) {
        errors.push("state.application must carry exactly the one fixture partner");
      }
      const slotEntry = partner && isPlainObject(partner.slotState)
        ? partner.slotState[POC_SLOT] : undefined;
      if (isPlainObject(slotEntry)
          && (!presentEqual(slotEntry.generation, binding.generation)
              || (isNonNegativeInt(slotEntry.lastAppliedSequence)
                  && isPositiveInt(binding.sequence)
                  && slotEntry.lastAppliedSequence > binding.sequence))) {
        errors.push("state.application partner slotState generation/sequence incoherent with intent.binding");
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
  errors.push(...strictKeyErrors(receipts,
    ["documentId", "runId", "mappingResultId", "startStatus", "adoptionStatus",
     "lastStatus", "finalStatus", "recoveredByExternalRef", "uploadDeduplicated",
     "startReplayed", "recoveredAfterRetentionExpiry", "effectiveProcessing"], "receipts"));
  for (const field of ["documentId", "runId", "mappingResultId"]) {
    if (receipts[field] !== undefined && !isNonEmptyString(receipts[field])) {
      errors.push(`receipts.${field} must be a non-empty string when present`);
    }
  }
  // Status presence is not identity (round 5 P2-4): each receipted
  // status must be in the whitelist for the state it records.
  if (receipts.startStatus !== undefined && !ACCEPTANCE_STATUSES.includes(receipts.startStatus)) {
    errors.push(`receipts.startStatus ${safeCarrierShow(receipts.startStatus)} is not a start-acceptance status`);
  }
  if (receipts.adoptionStatus !== undefined && !ADOPTION_STATUSES.includes(receipts.adoptionStatus)) {
    errors.push(`receipts.adoptionStatus ${safeCarrierShow(receipts.adoptionStatus)} is not an adoption status`);
  }
  if (receipts.adoptionStatus !== undefined && receipts.recoveredAfterRetentionExpiry !== true) {
    errors.push("receipts.adoptionStatus without recoveredAfterRetentionExpiry is corrupt state");
  }
  if (receipts.recoveredAfterRetentionExpiry === true && receipts.adoptionStatus === undefined) {
    errors.push("receipts.recoveredAfterRetentionExpiry without adoptionStatus is corrupt state");
  }
  if (receipts.lastStatus !== undefined && !RUN_STATUSES.includes(receipts.lastStatus)) {
    errors.push(`receipts.lastStatus ${safeCarrierShow(receipts.lastStatus)} is not a known run status`);
  }
  if (receipts.finalStatus !== undefined && receipts.finalStatus !== "complete") {
    errors.push(`receipts.finalStatus ${safeCarrierShow(receipts.finalStatus)} is not "complete"`);
  }
  if (receipts.recoveredByExternalRef !== undefined
      && !["outcome-unknown-upload", "outcome-unknown-upload-expired"].includes(receipts.recoveredByExternalRef)) {
    errors.push("receipts.recoveredByExternalRef is not a recovery action");
  }
  if (receipts.uploadDeduplicated !== undefined
      && typeof receipts.uploadDeduplicated !== "boolean") {
    errors.push("receipts.uploadDeduplicated must be a boolean when present");
  }
  if (receipts.finalStatus !== undefined && receipts.lastStatus !== undefined
      && receipts.lastStatus !== "complete") {
    errors.push("receipts.finalStatus complete beside a non-complete lastStatus is corrupt state");
  }
  // Flag receipts are only ever persisted as true, atomically with
  // the identity they describe (round 8 P2-3: startReplayed without
  // runId and recoveredByExternalRef without documentId read as
  // valid state and drove the resumer as if recovery had happened).
  for (const field of ["startReplayed", "recoveredAfterRetentionExpiry"]) {
    if (receipts[field] !== undefined && receipts[field] !== true) {
      errors.push(`receipts.${field} must be true when present (the only value the protocol persists)`);
    }
  }
  if (receipts.startReplayed === true
      && (receipts.runId === undefined || receipts.documentId === undefined
          || receipts.startStatus === undefined
          || receipts.adoptionStatus !== undefined)) {
    errors.push("receipts.startReplayed without runId/documentId/startStatus replay identity is corrupt state");
  }
  if (receipts.recoveredByExternalRef !== undefined
      && receipts.documentId === undefined) {
    errors.push("receipts.recoveredByExternalRef without receipts.documentId is corrupt state");
  }
  if (receipts.recoveredByExternalRef !== undefined
      && receipts.uploadDeduplicated !== undefined) {
    errors.push("receipts.recoveredByExternalRef with uploadDeduplicated is corrupt state (recovery means no upload receipt was persisted)");
  }
  if (receipts.recoveredAfterRetentionExpiry === true
      && (receipts.runId === undefined || receipts.documentId === undefined)) {
    errors.push("receipts.recoveredAfterRetentionExpiry without runId/documentId adoption identity is corrupt state");
  }
  if (receipts.effectiveProcessing !== undefined) {
    const effErrors = effectiveProcessingErrors(receipts.effectiveProcessing, intent.pinned, {
      expectedOrgId: intent.orgId, documentId: receipts.documentId, runId: receipts.runId,
      externalRef: intent.externalRef,
      applicationId: isPlainObject(binding) ? binding.applicationId : undefined,
      partnerId: isPlainObject(binding) ? binding.partnerId : undefined,
      slot: isPlainObject(binding) ? binding.slot : undefined,
      mappingRunId: receipts.mappingResultId,
    });
    errors.push(...effErrors.map((e) => `receipts.${e}`));
  }
  if (receipts.runId !== undefined && receipts.documentId === undefined) {
    errors.push("receipts.runId without receipts.documentId is corrupt state");
  }
  // A run receipt is only ever persisted with its acceptance identity
  // (starter/same-key replay write runId + startStatus +
  // effectiveProcessing atomically; expired-start adoption writes runId
  // + adoptionStatus + effectiveProcessing): a runId without exactly
  // one of those status carriers is corrupt, never "started".
  if (receipts.runId !== undefined
      && (receipts.effectiveProcessing === undefined
          || (receipts.startStatus === undefined) === (receipts.adoptionStatus === undefined))) {
    errors.push("receipts.runId without exactly one of startStatus/adoptionStatus + effectiveProcessing identity is corrupt state");
  }
  if (receipts.runId === undefined
      && (receipts.effectiveProcessing !== undefined || receipts.startStatus !== undefined
          || receipts.adoptionStatus !== undefined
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
    if (isPlainObject(state.appliedMarker)) {
      errors.push(...strictKeyErrors(state.appliedMarker,
        ["runId", "at", "outcome", "duplicateOutcome"], "appliedMarker"));
    }
    if (!isPlainObject(state.appliedMarker) || !isNonEmptyString(state.appliedMarker.runId)) {
      errors.push("appliedMarker must name the applied runId (an empty marker never agrees as applied)");
    } else {
      if (!presentEqual(state.appliedMarker.runId, receipts.runId)) {
        errors.push("appliedMarker.runId does not match receipts.runId");
      }
      const markerAt = parseServerStamp(state.appliedMarker.at);
      const intentWrittenAt = parseServerStamp(intent.writtenAt);
      if (markerAt === null
          || (intentWrittenAt !== null
              && markerAt < intentWrittenAt - CLOCK_SKEW_TOLERANCE_MS)
          || markerAt > Date.now() + CLOCK_SKEW_TOLERANCE_MS) {
        errors.push("appliedMarker.at must be a strict ISO timestamp at/after intent.writtenAt and not in the future");
      }
      // Marker outcome is judged, not merely present (round 5 minor):
      // reconcile outcomes are applied/quarantined, and the duplicate
      // delivery probe must have read duplicate.
      if (!["applied", "quarantined"].includes(state.appliedMarker.outcome)) {
        errors.push(`appliedMarker.outcome ${safeCarrierShow(state.appliedMarker.outcome ?? null)} is not a reconcile outcome`);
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
  // Conflicts and the applied-run registry name THIS operation only
  // (round 8 P2-3): reconcile persists conflicts + appliedRuns +
  // appliedMarker atomically in the resumer, so in this
  // one-operation POC state appliedRuns is exactly [] before the
  // marker and exactly [marker runId] after it — an extra foreign
  // run beside the marker (or any entry without one) is another
  // operation's registry. Every conflict must carry the full
  // binding identity (run/partner/generation/document/slot/sequence)
  // present-and-equal; a foreign or partial conflict is corrupt.
  if (isPlainObject(state.application)) {
    const markerRunId = isPlainObject(state.appliedMarker)
      && isNonEmptyString(state.appliedMarker.runId)
      ? state.appliedMarker.runId : null;
    if (Array.isArray(state.application.appliedRuns)
        && canonical(state.application.appliedRuns)
           !== canonical(markerRunId ? [markerRunId] : [])) {
      errors.push("application.appliedRuns does not name exactly the appliedMarker run (foreign/extra applied runs are corrupt state)");
    }
    if (Array.isArray(state.application.conflicts)) {
      if (state.application.conflicts.length > 0 && markerRunId === null) {
        errors.push("application.conflicts without an appliedMarker is corrupt state");
      }
      // Marker outcome and conflict shape are one reconcile result:
      // quarantined carries exactly the quarantine conflict, applied
      // carries only field conflicts (or none).
      if (isPlainObject(state.appliedMarker)
          && ["applied", "quarantined"].includes(state.appliedMarker.outcome)) {
        const quarantineConflicts = state.application.conflicts
          .filter((c) => isPlainObject(c) && c.kind === "quarantined");
        if (state.appliedMarker.outcome === "quarantined"
            && (quarantineConflicts.length !== 1
                || state.application.conflicts.length !== 1)) {
          errors.push("appliedMarker quarantined without exactly the quarantine conflict is corrupt state");
        }
        if (state.appliedMarker.outcome === "applied"
            && quarantineConflicts.length > 0) {
          errors.push("appliedMarker applied beside a quarantine conflict is corrupt state");
        }
      }
      const seenConflicts = new Set();
      for (const conflict of state.application.conflicts) {
        if (!isPlainObject(conflict)) continue; // shape errors above
        const key = `${conflict.runId}\u0000${conflict.field}`;
        if (seenConflicts.has(key)) {
          errors.push("application.conflicts contains a duplicate (runId, field) conflict");
        }
        seenConflicts.add(key);
        if (!presentEqual(conflict.runId, receipts.runId)
            || !presentEqual(conflict.partnerId,
                             isPlainObject(binding) ? binding.partnerId : undefined)
            || !presentEqual(conflict.generation,
                             isPlainObject(binding) ? binding.generation : undefined)
            || !presentEqual(conflict.documentId, receipts.documentId)
            || !presentEqual(conflict.slot,
                             isPlainObject(binding) ? binding.slot : undefined)
            || !presentEqual(conflict.sequence,
                             isPlainObject(binding) ? binding.sequence : undefined)) {
          errors.push("application.conflicts[] does not name this operation's run/partner/generation/document/slot/sequence");
        }
        const quarantineReasons = ["application-mismatch", "partner-not-found",
          "partner-removed", "generation-mismatch", "post-submission",
          "legacy-slot-state-unmigrated", "stale-slot-generation",
          "stale-run-sequence"];
        const fieldKinds = ["manual-preserved", "confirmed-preserved",
          "unknown-source-preserved", "missing-base-revision",
          "base-revision-ahead", "stale-base-revision"];
        if (conflict.kind === "quarantined") {
          if (conflict.field !== "*" || !quarantineReasons.includes(conflict.reason)) {
            errors.push("application.conflicts[] quarantined conflict must carry field \"*\" and a known quarantine reason");
          }
        } else if (!fieldKinds.includes(conflict.kind)
            || !PARTNER_FIELDS.includes(conflict.field)
            || conflict.reason !== undefined) {
          errors.push("application.conflicts[] field conflict must carry a partner field, a known kind and no quarantine reason");
        }
      }
    }
  }
  // Field provenance coherence (round 7 P1-1): in this POC an extracted
  // field is written only by reconcile, atomically with the applied
  // marker, carrying provenance naming this operation's document/run/
  // slot/profile at exactly base+1 revision. An extracted field without
  // that provenance (or provenance on a non-extracted field, or a
  // foreign slot/profile version) is tampered state, never a value the
  // next reconcile may refresh over.
  if (isPlainObject(state.application) && Array.isArray(state.application.partners)
      && isPlainObject(binding)) {
    const partner = state.application.partners.find(
      (x) => isPlainObject(x) && x.partnerId === binding.partnerId);
    if (partner && isPlainObject(partner.fields)) {
      for (const field of PARTNER_FIELDS) {
        const record = partner.fields[field];
        if (!isPlainObject(record)) continue;
        if (record.source === "extracted") {
          const prov = record.provenance;
          if (!isPlainObject(prov)
              || !presentEqual(prov.documentId, receipts.documentId)
              || !presentEqual(prov.runId, receipts.runId)
              || !presentEqual(prov.slot, binding.slot)
              || !presentEqual(prov.mappingProfileId, CONFIG_IDS.mappingProfileId)
              || !presentEqual(prov.mappingProfileVersion,
                               isPlainObject(intent.pinned) ? intent.pinned.mappingProfileVersion : undefined)
              || state.appliedMarker === null || state.appliedMarker === undefined
              || record.revision !== FIXTURE_BASE_REVISIONS[field] + 1) {
            errors.push(`state.application field ${field} extracted without coherent provenance/marker/revision for this operation`);
          }
        } else if (record.provenance !== null && record.provenance !== undefined) {
          errors.push(`state.application field ${field} carries extraction provenance but source is ${safeCarrierShow(record.source)}`);
        }
      }
    }
  }
  // Marker-outcome coherence (round 9 P2-3): the marker, field
  // records, slot fencing, conflicts and receipts are ONE atomic
  // reconcile write in the resumer, over the known fixture
  // application. Judging each shape alone let applied + pan empty
  // rev0 + slotState {} + no lastStatus, quarantined + pan extracted,
  // and applied + a manual-preserved conflict on panNumber beside pan
  // extracted from the same run all read as valid state. The fixture
  // fields are known constants (mirror lib/fixture.mjs): name manual
  // rev3, fatherName confirmed rev5, dateOfBirth cleared rev2, and
  // panNumber empty rev0 until an applied reconcile extracts it at
  // rev1 and advances the slot sequence; a quarantined reconcile
  // changes no field and no slot (stale-run-sequence excepted: the
  // slot already stood at this sequence). Receipts lastStatus
  // complete + mappingResultId/finalStatus are persisted with the
  // marker, never without it.
  if (isPlainObject(state.application) && Array.isArray(state.application.partners)
      && isPlainObject(binding)) {
    const partner = state.application.partners.find(
      (x) => isPlainObject(x) && x.partnerId === binding.partnerId);
    const outcome = isPlainObject(state.appliedMarker)
      ? state.appliedMarker.outcome : null;
    if (partner && isPlainObject(partner.fields)) {
      const fixtureFields = {
        name: { value: "Synthetic Partner (typed by hand)", source: "manual",
                revision: 3, tombstone: false },
        fatherName: { value: "Synthetic Father Confirmed", source: "confirmed",
                      revision: 5, tombstone: false },
        dateOfBirth: { value: null, source: "cleared", revision: 2,
                       tombstone: true },
      };
      for (const [field, expected] of Object.entries(fixtureFields)) {
        const record = partner.fields[field];
        if (isPlainObject(record)
            && (record.value !== expected.value
                || record.source !== expected.source
                || record.revision !== expected.revision
                || record.tombstone !== expected.tombstone
                || record.provenance !== null)) {
          errors.push(`state.application field ${field} is not the fixture ${expected.source} record (marker/field incoherence)`);
        }
      }
      const pan = partner.fields.panNumber;
      if (isPlainObject(pan)) {
        if (outcome === "applied") {
          if (pan.source !== "extracted" || pan.revision !== 1
              || pan.tombstone !== false
              || normalizeValue("panNumber", pan.value) !== pan.value) {
            errors.push("appliedMarker applied but panNumber is not the extracted rev1 record reconcile persists atomically with the marker");
          }
        } else if (pan.value !== null || pan.source !== "empty"
            || pan.revision !== 0 || pan.tombstone !== false
            || pan.provenance !== null) {
          errors.push("panNumber is not the fixture empty rev0 record beside a non-applied marker (quarantined/no-marker reconcile extracts nothing)");
        }
      }
      const slotState = isPlainObject(partner.slotState) ? partner.slotState : null;
      const expectedSlot = outcome === "applied"
        ? { [POC_SLOT]: { generation: binding.generation,
                          lastAppliedSequence: binding.sequence } }
        : {};
      const quarantineReason = outcome === "quarantined"
          && Array.isArray(state.application.conflicts)
          && state.application.conflicts.length === 1
          && isPlainObject(state.application.conflicts[0])
        ? state.application.conflicts[0].reason : null;
      const staleSlot = quarantineReason === "stale-run-sequence"
        ? { [POC_SLOT]: { generation: binding.generation,
                          lastAppliedSequence: binding.sequence } }
        : null;
      if (slotState !== null
          && canonical(slotState) !== canonical(expectedSlot)
          && !(staleSlot && canonical(slotState) === canonical(staleSlot))) {
        errors.push("state.application partner slotState does not cohere with the appliedMarker outcome (applied advances the slot sequence atomically; quarantined/no-marker does not)");
      }
      if (outcome === "applied") {
        if (state.application.status !== "draft" || partner.removed !== false
            || Object.hasOwn(partner, "lastAppliedSequence")) {
          errors.push("appliedMarker applied beside a submitted/removed/legacy-slot application reconcile would have quarantined");
        }
        if (Array.isArray(state.application.conflicts)
            && state.application.conflicts.some((c) => isPlainObject(c)
                && !((c.field === "name" && c.kind === "manual-preserved")
                     || (c.field === "fatherName"
                         && c.kind === "confirmed-preserved")))) {
          errors.push("appliedMarker applied beside a conflict the fixture reconcile cannot produce (only name manual-preserved / fatherName confirmed-preserved)");
        }
      }
      if (outcome === "quarantined") {
        // Precedence, not any-of (round 10 minor): reconcile checks
        // partner-removed, then post-submission, then legacy slot,
        // then stale sequence — a quarantined marker beside several
        // triggers must name the FIRST one reconcile would produce.
        // (application-mismatch/partner-not-found/generation-mismatch/
        // stale-slot-generation are precluded by binding coherence in
        // this POC state, so they can never be the expected reason.)
        const slotEntry = isPlainObject(partner.slotState)
          ? partner.slotState[POC_SLOT] : undefined;
        const expectedReason = partner.removed === true ? "partner-removed"
          : state.application.status === "submitted" ? "post-submission"
          : Object.hasOwn(partner, "lastAppliedSequence")
            ? "legacy-slot-state-unmigrated"
          : isPlainObject(slotEntry)
              && presentEqual(slotEntry.generation, binding.generation)
              && isNonNegativeInt(slotEntry.lastAppliedSequence)
              && binding.sequence <= slotEntry.lastAppliedSequence
            ? "stale-run-sequence"
          : null;
        if (quarantineReason !== expectedReason) {
          errors.push(`appliedMarker quarantined reason ${safeCarrierShow(quarantineReason)} does not cohere with the persisted application (reconcile precedence expects ${safeCarrierShow(expectedReason)})`);
        }
      }
    }
    if (outcome === "applied" || outcome === "quarantined") {
      if (receipts.lastStatus !== "complete") {
        errors.push("appliedMarker without receipts.lastStatus complete is corrupt state (the status envelope is persisted before the result reconcile)");
      }
    } else if (receipts.mappingResultId !== undefined
        || receipts.finalStatus !== undefined) {
      errors.push("receipts mappingResultId/finalStatus without an appliedMarker is corrupt state (persisted atomically with the marker)");
    }
  }
  return errors;
}
export const pocStateErrors = (state) =>
  guardedErrors("persisted state", () => pocStateErrorsImpl(state), [state]);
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
function validateIdentificationImpl(output, ocrText, { allowedPaths = ["panNumber", "name", "fatherName", "dateOfBirth"], requiredPaths = ["panNumber", "name"] }
 = {}) {
  const errors = [];
  if (typeof ocrText !== "string" || ocrText.trim() === "") {
    // Absent OCR text can vouch for nothing; never validate against it.
    return { valid: false, errors: ["packet OCR text missing; evidence cannot be bound"] };
  }
  if (output?.contractVersion !== "1") errors.push("contractVersion must be \"1\"");
  if (isPlainObject(output)) {
    errors.push(...carrierKeyErrors(output, "identification output",
      ["contractVersion", "fields"]));
    errors.push(...deepCarrierErrors(output, "identification output"));
  }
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
      if (isPlainObject(candidate)) {
        errors.push(...carrierKeyErrors(candidate, `${fieldPath} candidate`,
          ["rawValue", "confidence", "evidence"]));
        if (isPlainObject(candidate.evidence)) {
          errors.push(...carrierKeyErrors(candidate.evidence,
            `${fieldPath} evidence`, ["page", "quote"]));
          if (Object.hasOwn(candidate.evidence, "page")
              && candidate.evidence.page !== null
              && !isPositiveInt(candidate.evidence.page)) {
            errors.push(`${fieldPath}: evidence page must be null or a positive integer`);
          }
        }
      }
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

export const validateIdentification = (...args) => guardedVerdict("identification", () => validateIdentificationImpl(...args), {}, args);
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
  const proxyFound = proxyCarrierFound([output]);
  if (proxyFound) {
    throw new TypeError(`partnerValuesFromMapping: ${proxyScanError("mapping output", proxyFound)}`);
  }
  if (!isPlainObject(output)) throw new TypeError("partnerValuesFromMapping: mapping output must be an object");
  // Strict output shape (round 7 P2-2): only partner.* targets may
  // ride in the output; extra identity carriers or symbol keys are
  // another operation's result, never ignored decoration.
  const carrierErrors = deepCarrierErrors(output, "mapping output");
  if (carrierErrors.length) throw new TypeError(`partnerValuesFromMapping: ${carrierErrors.join("; ")}`);
  for (const key of Object.keys(output)) {
    if (key !== "partner" && !PARTNER_FIELDS.some((f) => key === `partner.${f}`)) {
      throw new TypeError(`partnerValuesFromMapping: output.${key} is not a partner target`);
    }
  }
  if (Object.hasOwn(output, "partner") && !isPlainObject(output.partner)) {
    throw new TypeError("partnerValuesFromMapping: output.partner must be an object when present");
  }
  if (isPlainObject(output.partner)) {
    const extra = strictKeyErrors(output.partner, PARTNER_FIELDS, "output.partner");
    if (extra.length) throw new TypeError(`partnerValuesFromMapping: ${extra.join("; ")}`);
  }
  const nested = isPlainObject(output.partner) ? output.partner : null;
  const unwrap = (raw) => {
    if (isPlainObject(raw) && Object.hasOwn(raw, "value")) {
      const extra = strictKeyErrors(raw, ["value"], "mapping output field wrapper");
      if (extra.length) throw new TypeError(`partnerValuesFromMapping: ${extra.join("; ")}`);
      return raw.value;
    }
    return raw;
  };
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
function applicationShapeErrorsImpl(application) {
  if (!isPlainObject(application)) return ["application must be an object"];
  const errors = [...deepCarrierErrors(application, "application"),
    ...strictKeyErrors(application,
    ["applicationId", "status", "appliedRuns", "conflicts", "partners"], "application")];
  if (!isNonEmptyString(application.applicationId)) errors.push("application.applicationId must be a non-empty string");
  if (!["draft", "submitted"].includes(application.status)) {
    errors.push(`application.status must be "draft" or "submitted", got ${safeCarrierShow(application.status)} (absent status never agrees as draft)`);
  }
  if (!Array.isArray(application.appliedRuns) || application.appliedRuns.some((r) => !isNonEmptyString(r))) {
    errors.push("application.appliedRuns must be an array of non-empty run id strings");
  }
  if (!Array.isArray(application.conflicts) || application.conflicts.some((c) => !isPlainObject(c))) {
    errors.push("application.conflicts must be an array of conflict objects");
  } else {
    for (const conflict of application.conflicts) {
      errors.push(...strictKeyErrors(conflict,
        ["runId", "field", "kind", "reason", "partnerId", "generation", "slot", "documentId", "sequence"],
        "application.conflicts[]"));
      if (!isNonEmptyString(conflict.runId) || !isNonEmptyString(conflict.field)
          || !isNonEmptyString(conflict.kind)) {
        errors.push("application.conflicts[] must carry runId, field and kind");
      }
      for (const field of ["partnerId", "slot", "documentId", "reason"]) {
        if (conflict[field] !== undefined && !isNonEmptyString(conflict[field])) {
          errors.push(`application.conflicts[].${field} must be a non-empty string when present`);
        }
      }
      for (const field of ["generation", "sequence"]) {
        if (conflict[field] !== undefined && !isPositiveInt(conflict[field])) {
          errors.push(`application.conflicts[].${field} must be a positive integer when present`);
        }
      }
    }
  }
  if (Array.isArray(application.appliedRuns)
      && new Set(application.appliedRuns).size !== application.appliedRuns.length) {
    errors.push("application.appliedRuns contains duplicate run ids");
  }
  if (!Array.isArray(application.partners)) { errors.push("application.partners must be an array"); return errors; }
  const seenPartnerIds = new Set();
  application.partners.forEach((partner, index) => {
    const at = `application.partners[${index}]`;
    if (!isPlainObject(partner)) { errors.push(`${at} must be an object`); return; }
    // lastAppliedSequence is the legacy scalar slot model: allowed as a
    // carrier so reconcile can quarantine it, never silently dropped.
    errors.push(...strictKeyErrors(partner,
      ["partnerId", "generation", "removed", "slotState", "fields", "lastAppliedSequence"], at));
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
      } else {
        errors.push(...strictKeyErrors(slotEntry,
          ["generation", "lastAppliedSequence"], `${at}.slotState.${slotName}`));
      }
    }
    if (!isPlainObject(partner.fields)) { errors.push(`${at}.fields must be an object`); return; }
    errors.push(...strictKeyErrors(partner.fields, PARTNER_FIELDS, `${at}.fields`));
    for (const field of PARTNER_FIELDS) {
      const record = partner.fields[field];
      if (!isPlainObject(record)) { errors.push(`${at}.fields.${field} record is missing or corrupt (absent never agrees as empty)`); continue; }
      if (typeof record.source !== "string") errors.push(`${at}.fields.${field}.source must be a string`);
      if (!isNonNegativeInt(record.revision)) errors.push(`${at}.fields.${field}.revision must be a non-negative integer`);
      if (typeof record.tombstone !== "boolean") errors.push(`${at}.fields.${field}.tombstone must be a boolean`);
      if (!Object.hasOwn(record, "value") || (record.value !== null && typeof record.value !== "string")) {
        errors.push(`${at}.fields.${field}.value must be present and null or a string`);
      }
      errors.push(...strictKeyErrors(record,
        ["value", "source", "revision", "provenance", "tombstone"], `${at}.fields.${field}`));
      if (!Object.hasOwn(record, "provenance")
          || (record.provenance !== null && !isPlainObject(record.provenance))) {
        errors.push(`${at}.fields.${field}.provenance must be present and null or an object`);
      } else if (isPlainObject(record.provenance)) {
        errors.push(...strictKeyErrors(record.provenance,
          ["documentId", "runId", "slot", "mappingProfileId", "mappingProfileVersion"],
          `${at}.fields.${field}.provenance`));
        if (!isNonEmptyString(record.provenance.documentId)
            || !isNonEmptyString(record.provenance.runId)
            || !isNonEmptyString(record.provenance.slot)
            || !presentEqual(record.provenance.mappingProfileId, CONFIG_IDS.mappingProfileId)
            || !isPositiveInt(record.provenance.mappingProfileVersion)) {
          errors.push(`${at}.fields.${field}.provenance identity incomplete or foreign`);
        }
      }
      // Source/value/tombstone/provenance coherence (round 7 P1-1):
      // relabeling an extracted record "empty" while keeping its value
      // and revision made reconcile populate over the newer value.
      // Each source has exactly one coherent shape; anything else is
      // corrupt state, rejected before fences are judged.
      const incoherent = (why) => errors.push(
        `${at}.fields.${field} source/value/tombstone/provenance incoherent: ${why}`);
      if (record.source === "empty") {
        if (record.value !== null) incoherent("empty field carries a value");
        if (record.revision !== 0) incoherent("empty field revision is not 0 (it moved; cleared is the tombstone state)");
        if (record.tombstone !== false) incoherent("empty field is tombstoned");
        if (record.provenance !== null) incoherent("empty field carries provenance");
      } else if (record.source === "cleared") {
        if (record.value !== null) incoherent("cleared field carries a value");
        if (!isPositiveInt(record.revision)) incoherent("cleared field revision is not positive");
        if (record.tombstone !== true) incoherent("cleared field is not tombstoned");
        if (record.provenance !== null) incoherent("cleared field carries provenance");
      } else if (record.source === "extracted") {
        if (typeof record.value !== "string" || normalizeValue(field, record.value) !== record.value) {
          incoherent("extracted field value absent or not in normalized form");
        }
        if (!isPositiveInt(record.revision)) incoherent("extracted field revision is not positive");
        if (record.tombstone !== false) incoherent("extracted field is tombstoned");
      } else if (record.source === "manual" || record.source === "confirmed") {
        if (!isPositiveInt(record.revision)) incoherent(`${record.source} field revision is not positive`);
        if (record.tombstone !== false) incoherent(`${record.source} field is tombstoned`);
      }
    }
  });
  return errors;
}


export const applicationShapeErrors = (...args) => guardedErrors("application", () => applicationShapeErrorsImpl(...args), args);
export function reconcile(application, binding, mappingOutput) {
  const proxyFound = proxyCarrierFound([binding, mappingOutput]);
  if (proxyFound) {
    throw new TypeError(`reconcile: ${proxyScanError("binding/mapping output", proxyFound)}`);
  }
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
  const bindingCarrierErrors = [...deepCarrierErrors(binding, "binding"),
    ...carrierKeyErrors(binding, "binding",
      ["runId", "applicationId", "partnerId", "slot", "documentId",
       "generation", "sequence", "mappingProfileVersion",
       "baseRevisions"])];
  if (bindingCarrierErrors.length) {
    throw new TypeError(`reconcile: ${bindingCarrierErrors.join("; ")}`);
  }
  for (const [field, base] of Object.entries(binding.baseRevisions)) {
    // NaN/Infinity/negative snapshots would silently disable the
    // stale-base check (every comparison false); reject outright.
    if (!PARTNER_FIELDS.includes(field)) {
      throw new TypeError(`reconcile: baseRevisions.${field} is not a partner field`);
    }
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
    // The freshness fence is not extracted-only (round 7 P1-1): any
    // overwritable source (empty or extracted) whose revision moved
    // past the snapshot is preserved with a conflict, never populated
    // or refreshed over the move.
    if ((current.source === "extracted" || current.source === "empty")
        && current.revision > base) {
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
  if (state === null || state === undefined) return { action: "no-intent" };
  // One judging path (round 6 P2-7): decisions require valid state.
  // decideResume previously judged a weaker shape than pocStateErrors —
  // a marker without outcome read already-applied, a runId without
  // acceptance identity polled, application:null decided normally.
  const stateErrors = pocStateErrors(state);
  if (stateErrors.length) {
    return { action: "corrupt-state", stateErrors,
             note: `persisted state invalid (${stateErrors.join("; ")}); stop for manual reconciliation` };
  }
  if (state.appliedMarker !== null) return { action: "already-applied" };
  const writtenAt = parseServerStamp(state.intent.writtenAt);
  const ageMs = writtenAt !== null ? now - writtenAt : Number.POSITIVE_INFINITY;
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
    default: return { action: "stop-unknown-status", status: status ?? null, note: `unrecognized or absent run status ${safeCarrierShow(status ?? null)}; stop for manual reconciliation` };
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
  if (proxyCarrierFound([request])) {
    throw new TypeError("decideStarter: request requires seed, orgId, baseUrl, applicationId, partnerId, slot, generation+sequence >= 1, contentSha256 and complete pinned versions");
  }
  // The request identity must be complete: absent request fields must
  // not agree with absent intent fields as "same logical operation".
  if (!isPlainObject(request) || !isValidSeed(request.seed)
      || !isNonEmptyString(request.orgId) || !isNonEmptyString(request.baseUrl)
      || !isNonEmptyString(request.applicationId) || !isNonEmptyString(request.partnerId)
      || !isNonEmptyString(request.slot)
      || !isPositiveInt(request.generation) || !isPositiveInt(request.sequence)
      || !isNonEmptyString(request.contentSha256) || !isCompletePinned(request.pinned)) {
    throw new TypeError("decideStarter: request requires seed, orgId, baseUrl, applicationId, partnerId, slot, generation+sequence >= 1, contentSha256 and complete pinned versions");
  }
  // A foreign request is never "fresh" (round 7 P2-5): with no existing
  // state, a starter naming another org/environment/slot/pin/content or
  // non-seed-derived application/partner ids is another operation, not
  // this POC. The deliberate non-staging override must be declared
  // explicitly (allowNonStaging) and still cannot change slot/pin/
  // content/derived identity.
  const foreignRequest =
    deepCarrierErrors(request, "request").length > 0
    || carrierKeyErrors(request, "request",
         ["seed", "generation", "sequence", "pinned", "contentSha256",
          "orgId", "baseUrl", "applicationId", "partnerId", "slot",
          "allowNonStaging", "baseRevisions"]).length > 0
    || !presentEqual(request.slot, POC_SLOT)
    || !presentEqual(request.pinned.documentTypeId, PINNED.documentTypeId)
    || !presentEqual(request.pinned.documentTypeVersion, PINNED.documentTypeVersion)
    || !presentEqual(request.contentSha256, sha256(syntheticPdf(FIXTURE_LINES)))
    || !presentEqual(request.applicationId, `axemytax-phase0-app-${request.seed}`)
    || !presentEqual(request.partnerId, `axemytax-phase0-partner-${request.seed}`)
    || (request.baseRevisions !== undefined
        && (() => { try {
             return canonical(request.baseRevisions)
               !== canonical(FIXTURE_BASE_REVISIONS);
           } catch { return true; } })())
    || (request.allowNonStaging !== true
        && (!presentEqual(request.orgId, STAGING_ORG_ID)
            || !presentEqual(request.baseUrl, STAGING_BASE_URL)));
  if (foreignRequest) {
    return { action: "existing-intent-unresolved",
             note: "starter request names a foreign organization/environment/slot/pin/content/application identity; stop for manual reconciliation — never fresh for another operation" };
  }
  if (existing === null || existing === undefined) return { action: "fresh" };
  // One judging path (round 6 P2-7): the existing state must pass the
  // same pocStateErrors every script boundary applies — deterministic
  // identity recomputed, known constants, strict shape, marker/receipt
  // coherence — before any already-started/applied/recover decision.
  const stateErrors = pocStateErrors(existing);
  if (stateErrors.length) {
    return { action: "existing-intent-unresolved",
             note: `persisted state invalid (${stateErrors.join("; ")}); stop for manual reconciliation — never overwrite as fresh` };
  }
  const intent = existing.intent;
  const binding = intent.binding;
  const markerValid = existing.appliedMarker !== null;
  // Org + environment identity are never negotiable: a starter
  // authenticated as another org, or against another base URL than the
  // intent was written for, must fail closed, never report
  // already-started/applied over the foreign intent (rounds 4 + 6).
  if (!presentEqual(intent.orgId, request.orgId) || !presentEqual(intent.baseUrl, request.baseUrl)) {
    return { action: "existing-intent-unresolved",
             note: "persisted intent belongs to a different organization/environment than the authenticated credential; stop for manual reconciliation — never already-started/applied across orgs or environments" };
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


// ---- Present-carrier judging (round 6 P2-4) ----
// A carrier that is PRESENT — including present-null — is identity
// evidence and must agree; only a truly absent carrier is a scoped
// absence. presentFieldErrors previously skipped null, so orgId:null /
// id:null / mappingResult:null agreed by being ignored.
export const presentFieldErrors = (record, expectedByField, label) => {
  const errors = [];
  // A Proxy record previously trapped once and returned [] agreement
  // (round 14 P2-3 audit); it is unjudgeable, never absent carriers.
  const proxyFound = proxyCarrierFound([record, expectedByField]);
  if (proxyFound) return [proxyScanError(label, proxyFound)];
  if (!isPlainObject(record)) return errors;
  for (const [field, expected] of Object.entries(expectedByField)) {
    if (Object.hasOwn(record, field) && !presentEqual(record[field], expected)) {
      errors.push(`${label}.${field} ${safeCarrierShow(record[field] ?? null)} !== expected ${safeCarrierShow(expected ?? null)}`);
    }
  }
  return errors;
};
/** externalRef carrier: present (incl. null) must be exactly the
 * expected ref; a present ref with no expected ref to judge against is
 * unjudgeable identity, never agreement. */
function externalRefErrorsImpl(record, label, expectedRef) {
  if (!isPlainObject(record) || !Object.hasOwn(record, "externalRef")) return [];
  const ref = record.externalRef;
  if (!isPlainObject(expectedRef) || !isNonEmptyString(expectedRef.type) || !isNonEmptyString(expectedRef.id)) {
    return [`${label}.externalRef present but no expected externalRef to judge it against`];
  }
  if (!isPlainObject(ref)) return [`${label}.externalRef present but not an object`];
  return [
    ...strictKeyErrors(ref, ["type", "id"], `${label}.externalRef`),
    ...presentFieldErrors(ref, { type: expectedRef.type, id: expectedRef.id }, `${label}.externalRef`),
    ...(Object.hasOwn(ref, "type") && Object.hasOwn(ref, "id") ? []
      : [`${label}.externalRef must carry both type and id when present`]),
  ];
}

export const externalRefErrors = (...args) => guardedErrors("externalRef", () => externalRefErrorsImpl(...args), args);
/** pinnedVersions carrier: every kind present is judged — documentType,
 * mappingProfile and processingPolicy against the pins, contract/output
 * schema versions against "1" — and an unknown kind is unjudgeable
 * identity (real packet shape, probe 2026-12-28: contractVersion,
 * outputSchemaVersion, documentType). */
function pinnedVersionsErrorsImpl(record, label, pinned) {
  if (!isPlainObject(record) || !Object.hasOwn(record, "pinnedVersions")) return [];
  const versions = record.pinnedVersions;
  if (!isPlainObject(versions)) return [`${label}.pinnedVersions present but not an object`];
  const errors = [...deepCarrierErrors(versions, `${label}.pinnedVersions`)];
  if (Object.keys(versions).length === 0) {
    errors.push(`${label}.pinnedVersions is empty (partial identity)`);
  }
  const known = {
    documentType: isCompletePinned(pinned)
      ? { id: pinned.documentTypeId, version: pinned.documentTypeVersion } : null,
    mappingProfile: isCompletePinned(pinned)
      ? { id: CONFIG_IDS.mappingProfileId, version: pinned.mappingProfileVersion } : null,
    processingPolicy: isCompletePinned(pinned)
      ? { id: CONFIG_IDS.processingPolicyId, version: pinned.processingPolicyVersion } : null,
  };
  for (const [kind, value] of Object.entries(versions)) {
    if (kind === "contractVersion" || kind === "outputSchemaVersion") {
      if (!presentEqual(value, "1")) errors.push(`${label}.pinnedVersions.${kind} ${safeCarrierShow(value ?? null)} !== "1"`);
    } else if (Object.hasOwn(known, kind)) {
      if (!isPlainObject(value) || !known[kind]) {
        errors.push(`${label}.pinnedVersions.${kind} present but unjudgeable`);
      } else {
        // Strict entry shape (round 7 P2-2): an extra org/type/status
        // carrier on a pinned kind is foreign identity, not decoration.
        errors.push(...strictKeyErrors(value, ["id", "version"],
          `${label}.pinnedVersions.${kind}`));
        errors.push(...presentFieldErrors(value, known[kind], `${label}.pinnedVersions.${kind}`));
        if (!Object.hasOwn(value, "id") || !Object.hasOwn(value, "version")) {
          errors.push(`${label}.pinnedVersions.${kind} must carry both id and version when present`);
        }
      }
    } else {
      errors.push(`${label}.pinnedVersions.${kind} is an unknown pinned kind (unjudgeable identity)`);
    }
  }
  return errors;
}

export const pinnedVersionsErrors = (...args) => guardedErrors("pinnedVersions", () => pinnedVersionsErrorsImpl(...args), args);
/** Document-type identity carriers on any server record: flat,
 * declared, typeResolution and pinnedVersions forms must all agree
 * with the pin when present (incl. null). */
function typeCarrierErrorsImpl(record, label, pinned, expectedRef) {
  if (!isPlainObject(record)) return [];
  const errors = [];
  if (isCompletePinned(pinned)) {
    errors.push(...presentFieldErrors(record, {
      documentTypeId: pinned.documentTypeId,
      declaredDocumentTypeId: pinned.documentTypeId,
      documentTypeVersion: pinned.documentTypeVersion,
      declaredDocumentTypeVersion: pinned.documentTypeVersion,
    }, label));
  } else if (["documentTypeId", "declaredDocumentTypeId", "documentTypeVersion",
              "declaredDocumentTypeVersion", "typeResolution", "pinnedVersions"]
             .some((f) => Object.hasOwn(record, f))) {
    errors.push(`${label} carries document-type identity but pinned versions are incomplete`);
  }
  if (Object.hasOwn(record, "typeResolution")) {
    const resolution = record.typeResolution;
    if (!isPlainObject(resolution)) errors.push(`${label}.typeResolution present but not an object`);
    else {
      // Strict shape (round 7 P2-2): extra org/tenant/type carriers on
      // typeResolution are foreign identity (real shape is exactly
      // status + documentTypeId + documentTypeVersion).
      errors.push(...strictKeyErrors(resolution,
        ["status", "documentTypeId", "documentTypeVersion"], `${label}.typeResolution`));
      if (!["declared", "classified"].includes(resolution.status)
          || !Object.hasOwn(resolution, "documentTypeId")
          || !Object.hasOwn(resolution, "documentTypeVersion")) {
        errors.push(`${label}.typeResolution must positively carry status (declared/classified), documentTypeId and documentTypeVersion`);
      }
      if (isCompletePinned(pinned)) {
        errors.push(...presentFieldErrors(resolution, {
          documentTypeId: pinned.documentTypeId,
          documentTypeVersion: pinned.documentTypeVersion,
        }, `${label}.typeResolution`));
      }
    }
  }
  errors.push(...pinnedVersionsErrors(record, label, pinned));
  errors.push(...externalRefErrors(record, label, expectedRef));
  return errors;
}


export const typeCarrierErrors = (...args) => guardedErrors("type carriers", () => typeCarrierErrorsImpl(...args), args);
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
function selectExpiredStartRunImpl(runs, { pinned, documentId, expectedOrgId, intentWrittenAt, now = Date.now(), externalRef,
                                              applicationId, partnerId, slot } = {}) {
  if (!Number.isFinite(now)) throw new TypeError(`selectExpiredStartRun: now must be a finite timestamp, got ${now}`);
  const writtenAt = parseServerStamp(intentWrittenAt);
  // Two-sided identity (round 3) + uniqueness (round 6 P2-2): every
  // candidate on this document must be positively identifiable. A
  // second candidate that is unreadable, conflicting or garbage — or a
  // coherent run inside the adoption window that is not the exact
  // match — BLOCKS adoption; it previously filtered out and the valid
  // candidate adopted exit 3. A coherent run created before the intent
  // window is identifiable as a previous operation and does not block.
  // Real server shapes (staging 2026-12-28): pipelineRuns records carry
  // org/declared type/typeResolution but no effectiveProcessing; pins
  // live in the status envelope, merged per candidate by the resumer.
  if (!Array.isArray(runs) || !isCompletePinned(pinned)
      || !isNonEmptyString(documentId) || !isNonEmptyString(expectedOrgId)
      || writtenAt === null) {
    return { outcome: "not-found", candidates: [], blockers: Array.isArray(runs) ? runs : [] };
  }
  const matching = [];
  const blockers = [];
  for (const run of runs) {
    const coherence = [];
    if (!isPlainObject(run)) { blockers.push(run); continue; }
    const eff = run.effectiveProcessing;
    const idCarriers = ["id", "fullProcessingRunId", "pipelineRunId", "runId"]
      .filter((f) => Object.hasOwn(run, f));
    const runIds = idCarriers.map((f) => run[f]);
    if (runIds.length === 0 || runIds.some((v) => !isNonEmptyString(v))
        || new Set(runIds).size !== 1) coherence.push("run id carriers absent/conflicting");
    if (!presentEqual(run.documentId, documentId)) coherence.push("documentId absent/other");
    if (!presentEqual(run.orgId, expectedOrgId)) coherence.push("orgId absent/other");
    if (!RUN_STATUSES.includes(run.status)) coherence.push("status absent/garbage");
    const createdAt = parseServerStamp(run.createdAt);
    if (createdAt === null || createdAt > now + CLOCK_SKEW_TOLERANCE_MS) {
      coherence.push("createdAt absent/not a strict ISO timestamp/future");
    }
    if (!isPlainObject(eff)) coherence.push("effectiveProcessing absent/corrupt");
    else {
      // Eff carriers must be internally coherent (typed, nested agrees
      // with flat) even when the pins are another operation's.
      for (const field of ["processingPolicyId", "mappingProfileId", "documentTypeId"]) {
        if (!isNonEmptyString(eff[field])) coherence.push(`effectiveProcessing.${field} absent/corrupt`);
      }
      for (const field of ["processingPolicyVersion", "mappingProfileVersion"]) {
        if (!isPositiveInt(eff[field])) coherence.push(`effectiveProcessing.${field} absent/corrupt`);
      }
      if (Object.hasOwn(eff, "documentTypeVersion") && !isPositiveInt(eff.documentTypeVersion)) {
        coherence.push("effectiveProcessing.documentTypeVersion corrupt");
      }
      for (const [field, idField, versionField] of [
        ["processingPolicy", "processingPolicyId", "processingPolicyVersion"],
        ["mappingProfile", "mappingProfileId", "mappingProfileVersion"],
        ["documentType", "documentTypeId", "documentTypeVersion"],
      ]) {
        if (!Object.hasOwn(eff, field)) continue;
        const nested = eff[field];
        if (!isPlainObject(nested)
            || (Object.hasOwn(nested, "id") && !presentEqual(nested.id, eff[idField]))
            || (Object.hasOwn(nested, "version") && versionField in eff
                && !presentEqual(nested.version, eff[versionField]))) {
          coherence.push(`effectiveProcessing.${field} conflicting`);
        }
      }
    }
    // Type carriers must agree with each other / the eff type: declared
    // aadhaar beside eff pan is conflicting identity, not another run.
    const typeIds = [run.documentTypeId, run.declaredDocumentTypeId,
                     run.typeResolution?.documentTypeId, eff?.documentTypeId]
      .filter((v) => v !== undefined);
    if (typeIds.some((v) => !isNonEmptyString(v)) || new Set(typeIds).size > 1) {
      coherence.push("document type carriers conflicting");
    }
    const typeVersions = [run.documentTypeVersion, run.declaredDocumentTypeVersion,
                          run.typeResolution?.documentTypeVersion,
                          run.pinnedVersions?.documentType?.version, eff?.documentTypeVersion]
      .filter((v) => v !== undefined);
    if (typeVersions.some((v) => !isPositiveInt(v)) || new Set(typeVersions).size > 1) {
      coherence.push("document type version carriers conflicting/absent");
    }
    if (typeVersions.length === 0) coherence.push("document type version absent everywhere");
    if (Object.hasOwn(run, "typeResolution")
        && (!isPlainObject(run.typeResolution)
            || (Object.hasOwn(run.typeResolution, "status")
                && !["declared", "classified"].includes(run.typeResolution.status)))) {
      coherence.push("typeResolution corrupt");
    }
    if (Object.hasOwn(run, "externalRef")) {
      const refErrors = externalRefErrors(run, "run", externalRef);
      // A present externalRef naming another operation is a coherent
      // other run only when an expected ref was supplied to judge it;
      // unjudgeable/conflicting refs block.
      if (refErrors.length) coherence.push(...refErrors);
    }
    // Every other present identity carrier must cohere (round 7 P2-1/
    // P2-2): tenant/application/partner/slot/type forms, eff identity,
    // run/mapping status carriers, mapping/extraction carriers inside
    // the run record, deleted stamps, symbol keys.
    const runCtx = { pinned, documentId, expectedOrgId, externalRef,
      runId: runIds.length && new Set(runIds).size === 1 ? runIds[0] : undefined,
      applicationId, partnerId, slot, status: run.status,
      allowedKeys: RUN_SURFACE_KEYS,
      kind: ["full-processing", "full-processing-run", "run"],
      stage: ["full-processing", "run"], stageType: null };
    coherence.push(...deepCarrierErrors(run, "run"));
    coherence.push(...identityContextErrors(run, "run", runCtx));
    coherence.push(...runStatusCarrierErrors(run, "run"));
    coherence.push(...typeCarrierErrors(run, "run", pinned, externalRef));
    coherence.push(...mappingExtractionCarrierErrors(run, "run", runCtx));
    if (isPlainObject(eff)) {
      coherence.push(...identityContextErrors(eff, "run.effectiveProcessing",
        { ...runCtx, allowedKeys: EFF_KEYS,
          kind: ["effective-processing", "processing", "full-processing"],
          stage: ["full-processing"] }));
    }
    if (Object.hasOwn(run, "deletedAt") && run.deletedAt !== null) {
      coherence.push("run.deletedAt present non-null");
    }
    if (coherence.length) { blockers.push(run); continue; }
    const exactMatch = effectiveProcessingErrors(eff, pinned,
        { ...runCtx, mappingRunId: run.mappingRunId,
          extractionId: isPlainObject(run.extraction) ? run.extraction.id : undefined }).length === 0
      && typeCarrierErrors(run, "run", pinned, externalRef).length === 0
      && ADOPTION_STATUSES.includes(run.status)
      && createdAt >= writtenAt - CLOCK_SKEW_TOLERANCE_MS;
    if (exactMatch) matching.push(run);
    else if (createdAt >= writtenAt - CLOCK_SKEW_TOLERANCE_MS) blockers.push(run);
    // Coherent + created before the intent window: a previous
    // operation's run, positively identified, does not block.
  }
  if (matching.length === 0) return { outcome: "not-found", candidates: [], blockers };
  if (matching.length > 1 || blockers.length > 0) {
    return { outcome: "ambiguous", candidates: [...matching, ...blockers], blockers };
  }
  return { outcome: "unique", run: matching[0], candidates: matching, blockers };
}


export const selectExpiredStartRun = (...args) => {
  if (proxyCarrierFound(args)) return { outcome: "ambiguous", candidates: [], blockers: [] };
  try { return selectExpiredStartRunImpl(...args); } catch { return { outcome: "ambiguous", candidates: [], blockers: [] }; }
};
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
/** Pinned per-stage routing (fake/probe shape): strategy, provider,
 * execution, worker pool and source are routing identity. A stage or
 * attempt resolving any of them differently is another operation's
 * routing, even when its interiors agree with each other (round 10
 * P2-2: attempt provider/fallback/requestedStrategy/workerPool/source
 * interiors and stage status/runStatus failed adopted unique). */
const EXPECTED_STAGES = [
  { name: "classification", slot: "classification", strategy: "ai",
    providerKind: "ai", executionStrategy: "worker-pull",
    providerId: "external-ai-agent", workerPool: "document-intelligence",
    source: "org-classification" },
  { name: "extraction", slot: "informationIdentification", strategy: "ai",
    providerKind: "ai", executionStrategy: "worker-pull",
    providerId: "external-ai-agent", workerPool: "document-intelligence",
    source: "org-type-route" },
  { name: "mapping", slot: "mapping", strategy: "deterministic",
    providerKind: "deterministic", executionStrategy: "direct",
    providerId: "deterministic", workerPool: null, source: "org-type-route" },
];
function stageRoutingErrors(record, label, expected, ctx, { attempt = false, requireStage = true } = {}) {
  const errors = [];
  if (!isPlainObject(record)) return [`${label} corrupt`];
  errors.push(...identityContextErrors(record, label,
    { ...ctx, slot: null,
      allowedKeys: attempt ? ATTEMPT_KEYS : STAGE_KEYS,
      kind: attempt ? ["attempt", "stage", expected.name]
                    : ["stage", expected.name, expected.slot],
      stage: [expected.name],
      stageType: [expected.name, expected.slot] }));
  errors.push(...presentFieldErrors(record, {
    stage: expected.name, slot: expected.slot, strategy: expected.strategy,
    requestedStrategy: expected.strategy, providerKind: expected.providerKind,
    executionStrategy: expected.executionStrategy,
    providerId: expected.providerId, source: expected.source,
  }, label));
  if (Object.hasOwn(record, "workerPool")
      && record.workerPool !== expected.workerPool) {
    errors.push(`${label}.workerPool ${safeCarrierShow(record.workerPool ?? null)} !== pinned ${safeCarrierShow(expected.workerPool)}`);
  }
  if (requireStage && (!presentEqual(record.stage, expected.name)
      || !presentEqual(record.strategy, expected.strategy))) {
    errors.push(`${label} is not ${expected.name}/${expected.strategy}`);
  }
  if (Object.hasOwn(record, "providerVersion")
      && !isNonEmptyString(record.providerVersion)) {
    errors.push(`${label}.providerVersion present but corrupt`);
  }
  if (Object.hasOwn(record, "provider")) {
    const provider = record.provider;
    if (!isPlainObject(provider)
        || strictKeyErrors(provider, ["adapter", "version", "id"],
             `${label}.provider`).length > 0
        || (Object.hasOwn(provider, "adapter")
            && !presentEqual(provider.adapter, expected.providerId))
        || (Object.hasOwn(provider, "id")
            && !presentEqual(provider.id, expected.providerId))
        || (!Object.hasOwn(provider, "adapter") && !Object.hasOwn(provider, "id"))
        || (Object.hasOwn(provider, "version")
            && !isNonEmptyString(provider.version))
        || (Object.hasOwn(provider, "version")
            && Object.hasOwn(record, "providerVersion")
            && !presentEqual(provider.version, record.providerVersion))) {
      errors.push(`${label}.provider conflicting or foreign`);
    }
  }
  if (Object.hasOwn(record, "fallback")) {
    if (!Array.isArray(record.fallback) || record.fallback.length === 0
        || record.fallback.some((f) => !isPlainObject(f)
            || f.action !== "manual-review"
            || strictKeyErrors(f, ["action", "maxAttempts"],
                 `${label}.fallback`).length > 0
            || (Object.hasOwn(f, "maxAttempts")
                && !(isPositiveInt(f.maxAttempts) && f.maxAttempts <= 3)))) {
      errors.push(`${label}.fallback is not the pinned manual-review fallback`);
    }
  }
  if (Object.hasOwn(record, "maxAttempts")
      && !(isPositiveInt(record.maxAttempts) && record.maxAttempts <= 3)) {
    errors.push(`${label}.maxAttempts corrupt or beyond the pinned limit`);
  }
  if (Object.hasOwn(record, "fallbackUsed")
      && typeof record.fallbackUsed !== "boolean") {
    errors.push(`${label}.fallbackUsed corrupt`);
  }
  if (attempt) {
    for (const field of ["attempt", "attemptNumber"]) {
      if (Object.hasOwn(record, field)
          && !(isPositiveInt(record[field]) && record[field] <= 3)) {
        errors.push(`${label}.${field} corrupt or beyond the pinned limit`);
      }
    }
    if (Object.hasOwn(record, "attempt") && Object.hasOwn(record, "attemptNumber")
        && !presentEqual(record.attempt, record.attemptNumber)) {
      errors.push(`${label}.attempt conflicts with attemptNumber`);
    }
    // A failed attempt beside a complete run is retry history; a
    // cancelled/garbage attempt status is not an attempt outcome.
    if (Object.hasOwn(record, "status")
        && !["pending", "running", "succeeded", "complete", "failed"]
             .includes(record.status)) {
      errors.push(`${label}.status ${safeCarrierShow(record.status ?? null)} is not an attempt status`);
    }
  }
  return errors;
}
function effectiveProcessingErrorsImpl(eff, pinned, ctx = {}
) {
  if (!isCompletePinned(pinned)) return ["pinned versions incomplete; effectiveProcessing cannot be judged"];
  if (!isPlainObject(eff)) return ["effectiveProcessing absent or corrupt"];
  const errors = [...deepCarrierErrors(eff, "effectiveProcessing")];
  // Extra identity carriers on eff (round 7 P2-2): org/tenant/document/
  // run/type/application/partner/slot/externalRef/pinnedVersions must
  // agree with the operation context; a top-level provider is foreign
  // routing identity (providers live on stages, judged below).
  errors.push(...identityContextErrors(eff, "effectiveProcessing",
    { ...ctx, pinned, allowedKeys: EFF_KEYS,
      kind: ["effective-processing", "processing", "full-processing"],
      stage: ["full-processing"], stageType: null }));
  errors.push(...pinnedVersionsErrors(eff, "effectiveProcessing", pinned));
  errors.push(...typeCarrierErrors(eff, "effectiveProcessing", pinned, ctx.externalRef));
  for (const field of ["provider", "providerId", "providerKind"]) {
    if (Object.hasOwn(eff, field)) {
      errors.push(`effectiveProcessing.${field} present at top level; foreign routing identity`);
    }
  }
  if (Object.hasOwn(eff, "status")
      && (!RUN_STATUSES.includes(eff.status)
          || (RUN_STATUSES.includes(ctx.status)
              && ((ctx.status === "complete") !== (eff.status === "complete")
                  || (["failed", "cancelled"].includes(eff.status)
                      && eff.status !== ctx.status)
                  || (["failed", "cancelled"].includes(ctx.status)
                      && eff.status !== ctx.status))))) {
    errors.push(`effectiveProcessing.status ${safeCarrierShow(eff.status ?? null)} conflicts with carrying status ${safeCarrierShow(ctx.status ?? null)}`);
  }
  if (Object.hasOwn(eff, "deletedAt") && eff.deletedAt !== null) {
    errors.push("effectiveProcessing.deletedAt present non-null; deleted routing identity");
  }
  const required = [
    ["processingPolicyId", CONFIG_IDS.processingPolicyId],
    ["processingPolicyVersion", pinned.processingPolicyVersion],
    ["mappingProfileId", CONFIG_IDS.mappingProfileId],
    ["mappingProfileVersion", pinned.mappingProfileVersion],
    ["documentTypeId", pinned.documentTypeId],
  ];
  for (const [field, expected] of required) {
    if (!presentEqual(eff[field], expected)) {
      errors.push(`effectiveProcessing.${field} absent or ${safeCarrierShow(eff[field] ?? null)} !== pinned ${safeCarrierShow(expected)}`);
    }
  }
  // Present incl. null is judged (round 6 P2-4): documentTypeVersion
  // has no carrier in the real eff (shape probe 2026-12-28), so a
  // present carrier — null included — must equal the pin.
  errors.push(...presentFieldErrors(eff,
    { documentTypeVersion: pinned.documentTypeVersion }, "effectiveProcessing"));
  // Nested carriers, when present, are identity too (round 5 P2-2);
  // present-null nested carriers are wrong, not absent (round 6).
  for (const [field, expectedId, expectedVersion] of [
    ["processingPolicy", CONFIG_IDS.processingPolicyId, pinned.processingPolicyVersion],
    ["mappingProfile", CONFIG_IDS.mappingProfileId, pinned.mappingProfileVersion],
    ["documentType", pinned.documentTypeId, pinned.documentTypeVersion],
    ["orgPolicy", CONFIG_IDS.processingPolicyId, pinned.processingPolicyVersion],
  ]) {
    if (!Object.hasOwn(eff, field)) continue;
    const nested = eff[field];
    if (!isPlainObject(nested)) { errors.push(`effectiveProcessing.${field} must be an object when present`); continue; }
    errors.push(...strictKeyErrors(nested, ["id", "version"],
      `effectiveProcessing.${field}`));
    errors.push(...presentFieldErrors(nested,
      { id: expectedId, version: expectedVersion }, `effectiveProcessing.${field}`));
    if (!Object.hasOwn(nested, "id") || !Object.hasOwn(nested, "version")) {
      errors.push(`effectiveProcessing.${field} must carry both id and version when present`);
    }
  }
  // Real eff shape (probe 2026-12-28): useCase*/documentVariantId/
  // persistedOverrides/runtimeOverride are present-null legitimately —
  // scoped nulls. A non-null value is another routing identity (a use
  // case, a variant, or a runtime override the policy forbids).
  for (const field of ["useCasePolicy", "useCaseId", "useCaseVersion",
                       "documentVariantId", "persistedOverrides", "runtimeOverride"]) {
    if (Object.hasOwn(eff, field) && eff[field] !== null) {
      errors.push(`effectiveProcessing.${field} present non-null (${safeCarrierShow(eff[field])}); another routing identity`);
    }
  }
  errors.push(...presentFieldErrors(eff,
    { aiProhibited: false, fullProcessing: true }, "effectiveProcessing"));
  if (Object.hasOwn(eff, "limits")) {
    if (!isPlainObject(eff.limits)
        || canonical(eff.limits) !== canonical({ maxAttemptsPerStage: 3, maxAiCalls: 6 })) {
      errors.push(`effectiveProcessing.limits ${safeCarrierShow(eff.limits ?? null)} !== pinned policy limits`);
    }
  }
  if (Object.hasOwn(eff, "mappingRunId") && eff.mappingRunId !== null
      && !isNonEmptyString(eff.mappingRunId)) {
    errors.push("effectiveProcessing.mappingRunId present but not a non-empty string or null");
  }
  if (Object.hasOwn(eff, "phase") && ![1, 2].includes(eff.phase)) {
    errors.push(`effectiveProcessing.phase ${safeCarrierShow(eff.phase ?? null)} is not 1 or 2`);
  }
  if (Object.hasOwn(eff, "revision") && !isPositiveInt(eff.revision)) {
    errors.push("effectiveProcessing.revision present but not a positive integer");
  }
  if (Object.hasOwn(eff, "fingerprint") && !isNonEmptyString(eff.fingerprint)) {
    errors.push("effectiveProcessing.fingerprint present but not a non-empty string");
  }
  if (Object.hasOwn(eff, "counters")
      && (!isPlainObject(eff.counters)
          || Object.entries(eff.counters).some(([k, v]) =>
               !isNonNegativeInt(v) || IDENTITY_CARRIERS.includes(k)
               || ["org", "run", "document", "workspace", "tenant",
                   "application", "partner", "environment", "baseUrl"]
                    .includes(k)))) {
    errors.push("effectiveProcessing.counters present but corrupt or carrying identity");
  }
  // Per-stage resolved routing: classification/extraction AI, mapping
  // deterministic — the pinned policy's strategies, provider, worker
  // pool and source, judged by the one stage-routing judge stages and
  // attempts share (round 10 P2-2).
  if (Object.hasOwn(eff, "stages")) {
    if (!Array.isArray(eff.stages) || eff.stages.length !== EXPECTED_STAGES.length) {
      errors.push("effectiveProcessing.stages present but not the three pinned stages");
    } else {
      eff.stages.forEach((stage, i) => {
        errors.push(...stageRoutingErrors(stage,
          `effectiveProcessing.stages[${i}]`, EXPECTED_STAGES[i],
          { ...ctx, pinned }));
      });
    }
  }
  if (Object.hasOwn(eff, "attempts")) {
    if (!Array.isArray(eff.attempts)) {
      errors.push("effectiveProcessing.attempts present but not an array");
    } else {
      const seenAttempts = new Set();
      eff.attempts.forEach((attempt, i) => {
        const expected = isPlainObject(attempt)
          ? EXPECTED_STAGES.find((stage) => stage.name === attempt.stage)
          : undefined;
        if (!expected) {
          errors.push(`effectiveProcessing.attempts[${i}] names no pinned stage`);
          return;
        }
        errors.push(...stageRoutingErrors(attempt,
          `effectiveProcessing.attempts[${i}]`, expected,
          { ...ctx, pinned }, { attempt: true }));
        const number = attempt.attemptNumber ?? attempt.attempt;
        if (number !== undefined) {
          const key = `${attempt.stage}\u0000${number}`;
          if (seenAttempts.has(key)) {
            errors.push("effectiveProcessing.attempts contains a duplicate stage attempt");
          }
          seenAttempts.add(key);
        }
      });
    }
  }
  // No probed fallbackHistory entry shape exists; a non-empty history
  // is unjudgeable routing identity, never decoration (round 10
  // P2-2: foreign/BigInt entries judged valid, then threw out of
  // receipt JSON serialization). Empty is the only judged form.
  if (Object.hasOwn(eff, "fallbackHistory")
      && (!Array.isArray(eff.fallbackHistory)
          || eff.fallbackHistory.length > 0)) {
    errors.push("effectiveProcessing.fallbackHistory present non-empty or corrupt (unjudgeable routing history)");
  }
  errors.push(...mappingExtractionCarrierErrors(eff, "effectiveProcessing",
    { ...ctx, pinned, status: ctx.status, mappingRunIdNullScoped: true }));
  return errors;
}

export const effectiveProcessingErrors = (...args) => guardedErrors("effectiveProcessing", () => effectiveProcessingErrorsImpl(...args), args);
/** runStatus/mappingStatus carriers (real status envelope, probe
 * 2026-12-28: status complete + runStatus succeeded + mappingStatus
 * complete). Present carriers must agree with the envelope status; a
 * failed mapping/run carrier beside a complete status never agrees. */
function runStatusCarrierErrorsImpl(record, label, carryingStatus) {
  if (!isPlainObject(record)) return [];
  const errors = [];
  // Coherence is against the record's own status, else the carrying
  // record's (round 10 P2-1: mapping/extraction runStatus failed
  // beside a complete envelope agreed when the nested record carried
  // no status of its own). No status context at all is unjudgeable.
  const status = record.status ?? carryingStatus;
  if (Object.hasOwn(record, "runStatus")) {
    const known = [...RUN_STATUSES, "succeeded", "running", "pending"];
    const terminal = { complete: ["succeeded", "complete"], failed: ["failed"],
                       cancelled: ["cancelled"] };
    const expected = terminal[status] ?? null;
    if (!known.includes(record.runStatus)
        || !RUN_STATUSES.includes(status)
        || (expected !== null && !expected.includes(record.runStatus))
        || (expected === null && ["succeeded", "complete", "failed", "cancelled"]
              .includes(record.runStatus))) {
      errors.push(`${label}.runStatus ${safeCarrierShow(record.runStatus ?? null)} conflicts with status ${safeCarrierShow(status ?? null)}`);
    }
  }
  if (Object.hasOwn(record, "mappingStatus")) {
    if (!RUN_STATUSES.includes(record.mappingStatus)
        || !RUN_STATUSES.includes(status)
        || (status === "complete") !== (record.mappingStatus === "complete")
        || (["failed", "cancelled"].includes(record.mappingStatus)
            && record.mappingStatus !== status)
        || (["failed", "cancelled"].includes(status)
            && record.mappingStatus !== status)) {
      errors.push(`${label}.mappingStatus ${safeCarrierShow(record.mappingStatus ?? null)} conflicts with status ${safeCarrierShow(status ?? null)}`);
    }
  }
  return errors;
}


export const runStatusCarrierErrors = (...args) => guardedErrors("run status carriers", () => runStatusCarrierErrorsImpl(...args), args);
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
/**
 * mappingResult/extraction carriers judged wherever they appear —
 * acceptance included (round 7 P2-2: a complete mappingResult or a
 * failed extraction inside a start acceptance agreed by surface).
 * Identity carriers (org/tenant/document/run/application/partner/slot/
 * type/externalRef/pinnedVersions), status coherence with the carrying
 * record, mapping input/provenance/output extra identity, and extraction
 * classification/resolution are all judged; present-null never skips.
 */
/** Classification carrier: must positively name the pinned type
 * (an empty {} classification agreed by omission, round 9 class). */
function classificationErrors(classification, at, identityCtx) {
  if (!isPlainObject(classification)) {
    return [`${at} present but not an object`];
  }
  const errors = [...identityContextErrors(classification, at,
      { ...identityCtx, allowedKeys: CLASSIFICATION_KEYS,
        kind: ["classification"], stage: ["classification"],
        stageType: ["classification"] }),
    ...typeCarrierErrors(classification, at, identityCtx.pinned,
      identityCtx.externalRef)];
  if (isCompletePinned(identityCtx.pinned)
      && (!presentEqual(classification.documentTypeId,
                        identityCtx.pinned.documentTypeId)
          || !presentEqual(classification.documentTypeVersion,
                           identityCtx.pinned.documentTypeVersion))) {
    errors.push(`${at} must positively carry the pinned documentTypeId and documentTypeVersion`);
  }
  if (Object.hasOwn(classification, "provenance")
      && !["supplied", "declared", "classified"].includes(classification.provenance)) {
    errors.push(`${at}.provenance ${safeCarrierShow(classification.provenance ?? null)} unknown`);
  }
  if (Object.hasOwn(classification, "status")
      && !["declared", "classified"].includes(classification.status)) {
    errors.push(`${at}.status ${safeCarrierShow(classification.status ?? null)} unknown`);
  }
  if (Object.hasOwn(classification, "confidence")
      && (typeof classification.confidence !== "number"
          || !(classification.confidence > 0 && classification.confidence <= 1))) {
    errors.push(`${at}.confidence present but not in (0, 1]`);
  }
  return errors;
}
function mappingExtractionCarrierErrorsImpl(record, label, ctx = {}
) {
  const errors = [];
  const { status, runId, documentId, pinned, expectedOrgId } = ctx;
  // The cleanup allowDeletedAt allowance never propagates into nested
  // mapping/extraction records (round 9 minor).
  const identityCtx = { ...ctx, pinned, allowDeletedAt: false, allowDeleted: false };
  const mapping = record.mappingResult;
  if (Object.hasOwn(record, "mappingResult")) {
    if (!isPlainObject(mapping)) {
      errors.push(`${label} mappingResult must be an object when present (present-null never skips)`);
    } else {
      const at = `${label} mappingResult`;
      errors.push(...identityContextErrors(mapping, at,
        { ...identityCtx, allowedKeys: MAPPING_KEYS,
          kind: ["mapping-result", "mappingResult", "mapping"],
          stage: ["mapping"], stageType: ["mapping"] }));
      errors.push(...typeCarrierErrors(mapping, at, pinned, ctx.externalRef));
      errors.push(...runStatusCarrierErrors(mapping, at, status));
      if (Object.hasOwn(mapping, "id") && !isNonEmptyString(mapping.id)) {
        errors.push(`${at}.id must be a non-empty string when present`);
      }
      if (Object.hasOwn(mapping, "status")
          && (!RUN_STATUSES.includes(mapping.status)
              || (status === "complete") !== (mapping.status === "complete")
              || (["failed", "cancelled", "partial"].includes(mapping.status)
                  && mapping.status !== status))) {
        errors.push(`${at}.status ${safeCarrierShow(mapping.status ?? null)} conflicts with ${label} status ${safeCarrierShow(status ?? null)}`);
      }
      if (Object.hasOwn(mapping, "outputType") && mapping.outputType !== "object") {
        errors.push(`${at}.outputType ${safeCarrierShow(mapping.outputType ?? null)} is not "object"`);
      }
      if (isNonEmptyString(expectedOrgId) && !presentEqual(mapping.orgId, expectedOrgId)) {
        errors.push(`${at}.orgId absent or ${safeCarrierShow(mapping.orgId ?? null)} !== authenticated org`);
      }
      if (!presentEqual(mapping.profileId, CONFIG_IDS.mappingProfileId)) {
        errors.push(`${at}.profileId absent or ${safeCarrierShow(mapping.profileId ?? null)} !== ${CONFIG_IDS.mappingProfileId}`);
      }
      if (isCompletePinned(pinned) && !presentEqual(mapping.profileVersion, pinned.mappingProfileVersion)) {
        errors.push(`${at}.profileVersion absent or ${safeCarrierShow(mapping.profileVersion ?? null)} !== pinned ${pinned.mappingProfileVersion}`);
      }
      errors.push(...presentFieldErrors(mapping, {
        mappingProfileId: CONFIG_IDS.mappingProfileId,
        mappingProfileVersion: isCompletePinned(pinned) ? pinned.mappingProfileVersion : undefined,
      }, at));
      if (Object.hasOwn(mapping, "profile")) {
        if (!isPlainObject(mapping.profile)) errors.push(`${at}.profile must be an object when present`);
        else {
          errors.push(...strictKeyErrors(mapping.profile, ["id", "version"], `${at}.profile`));
          errors.push(...presentFieldErrors(mapping.profile, {
            id: CONFIG_IDS.mappingProfileId,
            version: isCompletePinned(pinned) ? pinned.mappingProfileVersion : undefined,
          }, `${at}.profile`));
          if (!Object.hasOwn(mapping.profile, "id")
              || !Object.hasOwn(mapping.profile, "version")) {
            errors.push(`${at}.profile must carry both id and version when present`);
          }
        }
      }
      if (Object.hasOwn(mapping, "input")) {
        if (!isPlainObject(mapping.input)) errors.push(`${at}.input must be an object when present`);
        else {
          errors.push(...identityContextErrors(mapping.input, `${at}.input`,
            { ...identityCtx, allowedKeys: MAPPING_INPUT_KEYS,
              kind: ["mapping-input", "input"],
              stage: ["mapping"], stageType: ["mapping"] }));
          if (!Object.hasOwn(mapping.input, "extractionIds")
              && !Object.hasOwn(mapping.input, "extractionId")) {
            errors.push(`${at}.input must positively name its extraction(s)`);
          }
          errors.push(...typeCarrierErrors(mapping.input, `${at}.input`, pinned, ctx.externalRef));
          if (Object.hasOwn(mapping.input, "extractionIds")
              && (!Array.isArray(mapping.input.extractionIds)
                  || mapping.input.extractionIds.length === 0
                  || mapping.input.extractionIds.some((v) => !isNonEmptyString(v)))) {
            errors.push(`${at}.input.extractionIds must be a non-empty array of extraction ids`);
          }
          if (Object.hasOwn(mapping.input, "extractionId")
              && !isNonEmptyString(mapping.input.extractionId)) {
            errors.push(`${at}.input.extractionId present but corrupt`);
          }
        }
      }
      if (Object.hasOwn(mapping, "provenance")) {
        if (!isPlainObject(mapping.provenance)) {
          errors.push(`${at}.provenance must be an object when present`);
        } else {
          for (const [target, entry] of Object.entries(mapping.provenance)) {
            if (!PARTNER_FIELDS.some((f) => target === `partner.${f}`)) {
              errors.push(`${at}.provenance names a non-partner target ${target}`);
            } else if (!isPlainObject(entry)) {
              errors.push(`${at}.provenance.${target} must be an object entry`);
            } else {
              errors.push(...identityContextErrors(entry, `${at}.provenance.${target}`,
                { ...identityCtx, allowedKeys: PROVENANCE_ENTRY_KEYS,
                  kind: ["provenance", "field-provenance", "extracted"],
                  stage: ["mapping"], stageType: ["mapping"] }));
              errors.push(...typeCarrierErrors(entry, `${at}.provenance.${target}`,
                pinned, ctx.externalRef));
              // Provenance binding (round 10 P2-1): field/targetPath/
              // source were allowlisted but unbound, and a
              // confidence-only entry was valid. Every present
              // carrier must name THIS target (or its extraction/
              // document), and the entry must positively carry a
              // bound source or field/targetPath.
              const fieldName = target.slice("partner.".length);
              const boundSources = new Set([fieldName, target, "extraction",
                ...(isNonEmptyString(documentId) ? [documentId] : []),
                ...(isPlainObject(record.extraction)
                    && isNonEmptyString(record.extraction.id)
                  ? [record.extraction.id] : [])]);
              const sourceBound = Object.hasOwn(entry, "source")
                && boundSources.has(entry.source);
              const fieldBound = Object.hasOwn(entry, "field")
                && [fieldName, target].includes(entry.field);
              const targetBound = Object.hasOwn(entry, "targetPath")
                && entry.targetPath === target;
              if ((Object.hasOwn(entry, "source") && !sourceBound)
                  || (Object.hasOwn(entry, "field") && !fieldBound)
                  || (Object.hasOwn(entry, "targetPath") && !targetBound)
                  || !(sourceBound || fieldBound || targetBound)) {
                errors.push(`${at}.provenance.${target} is not bound to its target (field/targetPath/source must name ${target}; confidence-only is partial identity)`);
              }
              if (Object.hasOwn(entry, "confidence")
                  && (typeof entry.confidence !== "number"
                      || !(entry.confidence > 0 && entry.confidence <= 1))) {
                errors.push(`${at}.provenance.${target}.confidence present but not in (0, 1]`);
              }
            }
          }
        }
      }
      if (Object.hasOwn(mapping, "output")) {
        errors.push(...deepCarrierErrors(mapping.output, `${at}.output`));
      }
      if (Object.hasOwn(mapping, "output") && isPlainObject(mapping.output)) {
        // Output extra identity (round 7 P2-2): only partner.* targets
        // may ride in the output; an org/application carrier beside
        // them is another operation's result.
        for (const key of Object.keys(mapping.output)) {
          if (key !== "partner" && !PARTNER_FIELDS.some((f) => key === `partner.${f}`)) {
            errors.push(`${at}.output.${key} is not a partner target (extra identity in mapping output)`);
          }
        }
        if (Object.hasOwn(mapping.output, "partner")) {
          if (!isPlainObject(mapping.output.partner)) {
            errors.push(`${at}.output.partner must be an object when present`);
          } else {
            errors.push(...strictKeyErrors(mapping.output.partner, PARTNER_FIELDS,
              `${at}.output.partner`));
          }
        }
      }
    }
  }
  if (Object.hasOwn(record, "extraction")) {
    if (!isPlainObject(record.extraction)) {
      errors.push(`${label} extraction must be an object when present (present-null/garbage never skips)`);
    } else {
      const extraction = record.extraction;
      const at = `${label} extraction`;
      errors.push(...identityContextErrors(extraction, at,
        { ...identityCtx, allowedKeys: EXTRACTION_KEYS,
          kind: ["extraction", "information-identification", "identification"],
          stage: ["extraction", "informationIdentification",
                  "information-identification", "identification"],
          stageType: ["extraction", "information-identification"] }));
      errors.push(...typeCarrierErrors(extraction, at, pinned, ctx.externalRef));
      errors.push(...runStatusCarrierErrors(extraction, at, status));
      if (Object.hasOwn(extraction, "id") && !isNonEmptyString(extraction.id)) {
        errors.push(`${at}.id present but not a non-empty string`);
      }
      // Positive extraction identity (round 10 P2-1): {}, {id other}
      // and {status complete} adopted unique. A present extraction
      // must positively name this org and document and carry a
      // status/resolution carrier coherent with the carrying record
      // (id remains optional — the round-8 org+document+status shape).
      if (!isNonEmptyString(extraction.orgId)
          || (isNonEmptyString(expectedOrgId)
              && !presentEqual(extraction.orgId, expectedOrgId))) {
        errors.push(`${at}.orgId absent or conflicts with the authenticated org (extraction must positively carry its org)`);
      }
      if (!isNonEmptyString(extraction.documentId)
          || (isNonEmptyString(documentId)
              && !presentEqual(extraction.documentId, documentId))) {
        errors.push(`${at}.documentId absent or conflicts with the expected document (extraction must positively carry its document)`);
      }
      if (!Object.hasOwn(extraction, "status")
          && !Object.hasOwn(extraction, "resolutionStatus")) {
        errors.push(`${at} carries no status/resolutionStatus (partial extraction identity)`);
      }
      if (Object.hasOwn(extraction, "classification")) {
        errors.push(...classificationErrors(extraction.classification,
          `${at}.classification`, identityCtx));
      }
      if (Object.hasOwn(extraction, "resolutionStatus")
          && (!["complete", "partial", "failed", "cancelled"].includes(extraction.resolutionStatus)
              || (status === "complete" && extraction.resolutionStatus !== "complete")
              || (["failed", "cancelled"].includes(extraction.resolutionStatus)
                  && extraction.resolutionStatus !== status))) {
        errors.push(`${at}.resolutionStatus ${safeCarrierShow(extraction.resolutionStatus ?? null)} conflicts with ${label} status ${safeCarrierShow(status ?? null)}`);
      }
      // Extraction status coherence (round 7 P2-2): failed/cancelled
      // extraction beside a complete (or live) record never agrees;
      // a complete record requires a complete extraction carrier.
      if (Object.hasOwn(extraction, "status")
          && (!RUN_STATUSES.includes(extraction.status)
              || (status === "complete" && extraction.status !== "complete")
              || (["failed", "cancelled"].includes(extraction.status)
                  && extraction.status !== status))) {
        errors.push(`${at}.status ${safeCarrierShow(extraction.status ?? null)} conflicts with ${label} status ${safeCarrierShow(status ?? null)}`);
      }
      // Input-list binding is judged exactly below (round 11 P2-2):
      // membership (includes) let ext-OTHER ride beside ext-1.
    }
  }
  // mappingRunId/extractionId corroboration (round 10 P2-1): a lone
  // foreign carrier on any surface agreed by being allowlisted.
  // mappingRunId carriers across the carrying record, its eff, the
  // mapping and the extraction must all agree, and the value must be
  // corroborated — a second carrier, the mapping id, or the carrying
  // context's carrier — never a sole unbound assertion. Round 11
  // P2-2: extraction identity binds to the extraction RECORD, never
  // to mapping-input list membership — the list let ext-OTHER ride
  // beside ext-1, and an envelope extractionId naming a list member
  // self-corroborated with no extraction record at all. The input
  // list must be exactly [bound extraction id] and every singular
  // extractionId exactly that id; with no bound record (this
  // record's extraction, or the sibling extraction record id the
  // caller threads as ctx.extractionId for eff surfaces) any list/
  // singular carrier is unbound identity.
  const effRecord = isPlainObject(record.effectiveProcessing)
    ? record.effectiveProcessing : null;
  const mappingRecord = isPlainObject(mapping) ? mapping : null;
  const extractionRecord = isPlainObject(record.extraction)
    ? record.extraction : null;
  const mappingRunCarriers = [
    [label, record], [`${label} effectiveProcessing`, effRecord],
    [`${label} mappingResult`, mappingRecord],
    [`${label} extraction`, extractionRecord],
  ].filter(([, carrier]) => carrier && Object.hasOwn(carrier, "mappingRunId"));
  const mappingRunValues = [];
  for (const [at, carrier] of mappingRunCarriers) {
    if (carrier.mappingRunId === null
        && (carrier === effRecord || ctx.mappingRunIdNullScoped === true)) continue;
    if (!isNonEmptyString(carrier.mappingRunId)) {
      errors.push(`${at}.mappingRunId present but not a non-empty string`);
    } else mappingRunValues.push(carrier.mappingRunId);
  }
  if (mappingRunValues.length > 0) {
    const value = mappingRunValues[0];
    const corroborated = mappingRunValues.length > 1
      || presentEqual(value, mappingRecord?.id)
      || presentEqual(value, ctx.mappingRunId);
    if (new Set(mappingRunValues).size !== 1 || !corroborated) {
      errors.push(`${label} mappingRunId carriers conflict or are uncorroborated (a sole mappingRunId is unbound identity)`);
    }
  }
  const inputRecord = mappingRecord && isPlainObject(mappingRecord.input)
    ? mappingRecord.input : null;
  const recordExtractionId = extractionRecord
      && isNonEmptyString(extractionRecord.id)
    ? extractionRecord.id : null;
  const ctxExtractionId = isNonEmptyString(ctx.extractionId)
    ? ctx.extractionId : null;
  if (recordExtractionId && ctxExtractionId
      && recordExtractionId !== ctxExtractionId) {
    errors.push(`${label} extraction record id conflicts with the bound extraction context (unbound extraction identity)`);
  }
  const boundExtractionId = recordExtractionId ?? ctxExtractionId;
  if (inputRecord && Object.hasOwn(inputRecord, "extractionIds")) {
    const list = inputRecord.extractionIds;
    if (!boundExtractionId || !Array.isArray(list)
        || list.length !== 1 || list[0] !== boundExtractionId) {
      errors.push(`${label} mappingResult.input.extractionIds is not exactly the bound extraction (extras/duplicates/unbound list are another operation's extraction)`);
    }
  }
  for (const [at, carrier] of [
    [label, record], [`${label} mappingResult`, mappingRecord],
    [`${label} extraction`, extractionRecord],
    [`${label} mappingResult.input`, inputRecord],
  ]) {
    if (!carrier || !Object.hasOwn(carrier, "extractionId")) continue;
    if (!isNonEmptyString(carrier.extractionId)
        || carrier.extractionId !== boundExtractionId) {
      errors.push(`${at}.extractionId ${safeCarrierShow(carrier.extractionId ?? null)} does not name the bound extraction record (list membership is not binding)`);
    }
  }
  return errors;
}
export const mappingExtractionCarrierErrors = (...args) => guardedErrors("mapping/extraction carriers", () => mappingExtractionCarrierErrorsImpl(...args), args);
function verifyStartAcceptanceImpl(started, { documentId, pinned, expectedOrgId, externalRef,
                                                 applicationId, partnerId, slot }
 = {}) {
  const errors = [];
  if (!isPlainObject(started)) return { valid: false, errors: ["start acceptance absent or corrupt"], runId: null };
  // expectedOrgId is required: omitting it previously disabled org
  // judging entirely (round 5 P2-2).
  if (!isNonEmptyString(expectedOrgId)) errors.push("start acceptance expectedOrgId absent; org identity unjudgeable");
  const runIds = ["fullProcessingRunId", "pipelineRunId"]
    .filter((f) => Object.hasOwn(started, f)).map((f) => started[f]);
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
    errors.push(`start acceptance status ${safeCarrierShow(started.status ?? null)} is not a start-acceptance status (garbage/failed never persists as started)`);
  }
  if (!presentEqual(started.documentId, documentId)) {
    errors.push(`start acceptance documentId absent or ${safeCarrierShow(started.documentId ?? null)} !== ${safeCarrierShow(documentId ?? null)}`);
  }
  const establishedRunId = runIds.length && new Set(runIds).size === 1 ? runIds[0] : undefined;
  const ctx = { status: started.status, runId: establishedRunId, documentId, pinned,
                expectedOrgId, externalRef, applicationId, partnerId, slot,
                allowedKeys: RUN_SURFACE_KEYS,
                kind: ["acceptance", "start-acceptance", "start",
                       "full-processing", "full-processing-run", "run"],
                stage: ["full-processing", "run"], stageType: null };
  errors.push(...deepCarrierErrors(started, "start acceptance"));
  errors.push(...identityContextErrors(started, "start acceptance", ctx));
  errors.push(...effectiveProcessingErrors(started.effectiveProcessing, pinned,
    { ...ctx, mappingRunId: started.mappingRunId,
      extractionId: isPlainObject(started.extraction) ? started.extraction.id : undefined }));
  // Every present carrier judged incl. null (rounds 6-7): document
  // type forms, pinnedVersions kinds, externalRef, mapping/extraction
  // carriers inside the acceptance, run/mapping status carriers.
  errors.push(...typeCarrierErrors(started, "start acceptance", pinned, externalRef));
  errors.push(...mappingExtractionCarrierErrors(started, "start acceptance", ctx));
  for (const field of ["mappingRunId", "extractionId"]) {
    if (Object.hasOwn(started, field) && !isNonEmptyString(started[field])) {
      errors.push(`start acceptance.${field} present but not a non-empty string`);
    }
  }
  if (isNonEmptyString(started.mappingRunId)
      && isPlainObject(started.effectiveProcessing)
      && Object.hasOwn(started.effectiveProcessing, "mappingRunId")
      && started.effectiveProcessing.mappingRunId !== null
      && !presentEqual(started.mappingRunId, started.effectiveProcessing.mappingRunId)) {
    errors.push("start acceptance.mappingRunId conflicts with effectiveProcessing.mappingRunId");
  }
  errors.push(...runStatusCarrierErrors(started, "start acceptance"));
  return { valid: errors.length === 0, errors, runId: runIds.length && new Set(runIds).size === 1 ? runIds[0] : null };
}

export const verifyStartAcceptance = (...args) => guardedVerdict("start acceptance", () => verifyStartAcceptanceImpl(...args), { runId: null }, args);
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
function verifyRunEnvelopeImpl(envelope, { runId, documentId, pinned, expectedOrgId, kind, externalRef,
                                              applicationId, partnerId, slot }
 = {}) {
  const errors = [];
  // kind is required and validated: absent kind previously defaulted to
  // the weaker status check, so a result envelope with an empty mapping
  // verified as a status envelope (round 5 P2-2). expectedOrgId is
  // likewise required — omitting it disabled org judging.
  if (!["status", "result"].includes(kind)) {
    return { valid: false, errors: [`envelope kind ${safeCarrierShow(kind ?? null)} is not "status" or "result"`] };
  }
  if (!isPlainObject(envelope)) return { valid: false, errors: [`${kind} envelope absent or corrupt`] };
  if (!isNonEmptyString(expectedOrgId)) errors.push(`${kind} envelope expectedOrgId absent; org identity unjudgeable`);
  if (!RUN_STATUSES.includes(envelope.status)) {
    errors.push(`${kind} envelope status ${safeCarrierShow(envelope.status ?? null)} is not a known run status`);
  }
  if (!presentEqual(envelope.fullProcessingRunId, runId)) {
    errors.push(`${kind} envelope fullProcessingRunId absent or ${safeCarrierShow(envelope.fullProcessingRunId ?? null)} !== ${safeCarrierShow(runId ?? null)}`);
  }
  if (!presentEqual(envelope.pipelineRunId, runId)) {
    errors.push(`${kind} envelope pipelineRunId absent or ${safeCarrierShow(envelope.pipelineRunId ?? null)} !== ${safeCarrierShow(runId ?? null)}`);
  }
  // Extra id carriers present-but-wrong never agree by being ignored.
  errors.push(...presentFieldErrors(envelope, { id: runId, runId }, `${kind} envelope`));
  if (!presentEqual(envelope.documentId, documentId)) {
    errors.push(`${kind} envelope documentId absent or ${safeCarrierShow(envelope.documentId ?? null)} !== ${safeCarrierShow(documentId ?? null)}`);
  }
  const ctx = { status: envelope.status, runId, documentId, pinned, expectedOrgId,
                externalRef, applicationId, partnerId, slot,
                allowedKeys: RUN_SURFACE_KEYS,
                kind: [kind, "full-processing", "full-processing-run", "run"],
                stage: ["full-processing", "run"], stageType: null };
  errors.push(...deepCarrierErrors(envelope, `${kind} envelope`));
  errors.push(...identityContextErrors(envelope, `${kind} envelope`, ctx));
  errors.push(...effectiveProcessingErrors(envelope.effectiveProcessing, pinned,
    { ...ctx, mappingRunId: envelope.mappingRunId,
      extractionId: isPlainObject(envelope.extraction) ? envelope.extraction.id : undefined })
    .map((e) => `${kind} envelope ${e}`));
  errors.push(...typeCarrierErrors(envelope, `${kind} envelope`, pinned, externalRef));
  errors.push(...runStatusCarrierErrors(envelope, `${kind} envelope`));
  for (const field of ["mappingRunId", "extractionId"]) {
    if (Object.hasOwn(envelope, field) && !isNonEmptyString(envelope[field])) {
      errors.push(`${kind} envelope.${field} present but not a non-empty string`);
    }
  }
  if (isNonEmptyString(envelope.mappingRunId)
      && isPlainObject(envelope.effectiveProcessing)
      && Object.hasOwn(envelope.effectiveProcessing, "mappingRunId")
      && envelope.effectiveProcessing.mappingRunId !== null
      && !presentEqual(envelope.mappingRunId, envelope.effectiveProcessing.mappingRunId)) {
    errors.push(`${kind} envelope.mappingRunId conflicts with effectiveProcessing.mappingRunId`);
  }
  // mappingResult/extraction carriers are judged in BOTH kinds when
  // present (round 5 P2-2), with the full identity/status/input/
  // provenance/output judging of round 7 P2-2. A result envelope must
  // additionally carry the mapping complete (below); extraction
  // absence is a scoped fact, a present extraction is fully judged.
  const mapping = envelope.mappingResult;
  errors.push(...mappingExtractionCarrierErrors(envelope, `${kind} envelope`, ctx));
  if (kind === "result") {
    if (envelope.status !== "complete") {
      errors.push(`result envelope status ${safeCarrierShow(envelope.status ?? null)} is not "complete"`);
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

export const verifyRunEnvelope = (...args) => guardedVerdict("run envelope", () => verifyRunEnvelopeImpl(...args), {}, args);
/**
 * Completion fencing: fencingToken and inputFingerprint must be PRESENT
 * (non-empty strings) on the claim and equal on the result. Absent on
 * both sides is not a match.
 */
function verifyCompletionFencingImpl(claim, result, ctx = {}
) {
  const errors = [];
  for (const field of ["fencingToken", "inputFingerprint"]) {
    if (typeof claim?.[field] !== "string" || claim[field] === "") errors.push(`claim ${field} missing`);
    else if (result?.[field] !== claim[field]) errors.push(`result ${field} does not match claim`);
  }
  // Result identity carriers, when present, must name this claim
  // (round 5 P2-4: result.taskId of another task completed exit 0;
  // round 7 P2-3: type/externalRef/status/stage/tenant/app/slot/
  // pinnedVersions carriers likewise). Context defaults derive from
  // the claim/packet; the completion script passes the persisted
  // binding context explicitly.
  const pinned = ctx.pinned ?? (isPlainObject(claim?.packet?.pinnedVersions?.documentType)
    ? { documentTypeId: claim.packet.pinnedVersions.documentType.id,
        documentTypeVersion: claim.packet.pinnedVersions.documentType.version,
        mappingProfileVersion: claim.packet.pinnedVersions.mappingProfile?.version ?? 1,
        processingPolicyVersion: claim.packet.pinnedVersions.processingPolicy?.version ?? 1 }
    : undefined);
  const identityCtx = {
    expectedOrgId: ctx.expectedOrgId ?? claim?.orgId,
    documentId: ctx.documentId ?? claim?.packet?.document?.id,
    runId: ctx.runId ?? claim?.pipelineRunId,
    applicationId: ctx.applicationId ?? claim?.applicationId,
    partnerId: ctx.partnerId ?? claim?.partnerId,
    slot: ctx.slot ?? claim?.slot,
    externalRef: ctx.externalRef ?? claim?.externalRef ?? claim?.packet?.externalRef,
    pinned,
  };
  if (isPlainObject(result)) {
    errors.push(...deepCarrierErrors(result, "result"));
    errors.push(...presentFieldErrors(result, {
      taskId: claim?.taskId, claimId: claim?.claimId,
      stageId: claim?.stageId, stageType: claim?.stageType,
      contractVersion: claim?.contractVersion,
    }, "result"));
    errors.push(...identityContextErrors(result, "result",
      { ...identityCtx, allowedKeys: RESULT_KEYS,
        kind: ["result", "identification-result", "information-identification",
               "completion"],
        stage: [claim?.stageId, claim?.stageType].filter(isNonEmptyString),
        stageType: isNonEmptyString(claim?.stageType) ? [claim.stageType] : undefined }));
    errors.push(...typeCarrierErrors(result, "result", pinned, identityCtx.externalRef));
    if (Object.hasOwn(result, "status")
        && !["complete", "succeeded"].includes(result.status)) {
      errors.push(`result.status ${safeCarrierShow(result.status ?? null)} is not a completion status`);
    }
    if (Object.hasOwn(result, "stage")) {
      const stage = result.stage;
      const ok = stage === claim?.stageId || stage === claim?.stageType
        || (isPlainObject(stage)
            && strictKeyErrors(stage, ["id", "type", "stageId", "stageType"], "result.stage").length === 0
            && (stage.id === undefined || presentEqual(stage.id, claim?.stageId))
            && (stage.stageId === undefined || presentEqual(stage.stageId, claim?.stageId))
            && (stage.type === undefined || presentEqual(stage.type, claim?.stageType))
            && (stage.stageType === undefined || presentEqual(stage.stageType, claim?.stageType))
            && (stage.id !== undefined || stage.stageId !== undefined
                || stage.type !== undefined || stage.stageType !== undefined));
      if (!ok) errors.push("result.stage conflicts with the claimed stage");
    }
    if (Object.hasOwn(result, "deletedAt") && result.deletedAt !== null) {
      errors.push("result.deletedAt present non-null; deleted completion identity");
    }
    errors.push(...mappingExtractionCarrierErrors(result, "result",
      { ...identityCtx, status: "complete" }));
    if (Object.hasOwn(result, "output")) {
      if (!isPlainObject(result.output)
          || strictKeyErrors(result.output, ["contractVersion", "fields"],
               "result.output").length > 0
          || result.output.contractVersion !== "1") {
        errors.push("result.output is not the contract \"1\" identification output shape");
      }
    }
  }
  if (isPlainObject(claim)) {
    errors.push(...deepCarrierErrors(claim, "claim"));
    errors.push(...identityContextErrors(claim, "claim",
      { ...identityCtx, allowedKeys: CLAIM_KEYS,
        kind: ["claim", "task", "agent-task", "information-identification"],
        stage: [claim.stageId, claim.stageType].filter(isNonEmptyString),
        stageType: isNonEmptyString(claim.stageType) ? [claim.stageType] : undefined }));
    errors.push(...typeCarrierErrors(claim, "claim", pinned, identityCtx.externalRef));
    errors.push(...mappingExtractionCarrierErrors(claim, "claim",
      { ...identityCtx, status: claim.status }));
    if (Object.hasOwn(claim, "status")
        && !["claimed", "running", "active", "in-progress", "processing",
              "leased", "awaiting-agent"].includes(claim.status)) {
      errors.push(`claim.status ${safeCarrierShow(claim.status ?? null)} is not a live claim status`);
    }
    if (Object.hasOwn(claim, "packet")) {
      errors.push(...packetCarrierErrors(claim.packet, "claim packet",
        identityCtx));
    }
  }
  return { valid: errors.length === 0, errors };
}

export const verifyCompletionFencing = (...args) => guardedVerdict("completion fencing", () => verifyCompletionFencingImpl(...args), {}, args);
/** Every present carrier on a task packet (claim-local or server):
 * pinnedVersions other kinds, document org/externalRef/type forms,
 * input classification/documentType, mappingProfile and
 * effectiveProcessing stage carriers (round 6 P2-4). Real packet shape
 * probe 2026-12-28: pinnedVersions {contractVersion, outputSchemaVersion,
 * documentType{id,version}}, document {id,type,contentTrust},
 * input {classification, contractVersion, document, documentType,
 * extractedText}. */
function packetCarrierErrorsImpl(packet, label, { pinned, documentId, expectedOrgId, externalRef,
                                                      runId, applicationId, partnerId, slot }
 = {}) {
  if (!isPlainObject(packet)) return [`${label} absent or corrupt`];
  const errors = [...deepCarrierErrors(packet, label)];
  const ctx = { pinned, documentId, expectedOrgId, externalRef, runId,
                applicationId, partnerId, slot, allowedKeys: PACKET_KEYS,
                kind: ["task", "agent-task", "packet", "information-identification"],
                stage: [packet.stageId, packet.stageType,
                        "information-identification"].filter(isNonEmptyString),
                stageType: ["information-identification"] };
  errors.push(...identityContextErrors(packet, label, ctx));
  errors.push(...typeCarrierErrors(packet, label, pinned, externalRef));
  if (Object.hasOwn(packet, "status")
      && !["awaiting-agent", "claimed", "running", "active", "in-progress",
            "processing", "leased"].includes(packet.status)) {
    errors.push(`${label}.status ${safeCarrierShow(packet.status ?? null)} is not a live claim status`);
  }
  if (Object.hasOwn(packet, "deletedAt") && packet.deletedAt !== null) {
    errors.push(`${label}.deletedAt present non-null; deleted packet identity`);
  }
  if (Object.hasOwn(packet, "outputSchemaVersion") && packet.outputSchemaVersion !== "1") {
    errors.push(`${label}.outputSchemaVersion ${safeCarrierShow(packet.outputSchemaVersion ?? null)} !== "1"`);
  }
  if (Object.hasOwn(packet, "configurationVersion") && !isNonEmptyString(packet.configurationVersion)) {
    errors.push(`${label}.configurationVersion present but corrupt`);
  }
  const documentErrors = (doc, at, form = "id") => {
    const errs = [...identityContextErrors(doc, at,
                    { ...ctx, allowedKeys: NESTED_DOCUMENT_KEYS,
                      kind: ["document", "upload", "file"],
                      stage: null, stageType: undefined,
                      allowDeletedAt: false, allowDeleted: false }),
                  ...typeCarrierErrors(doc, at, pinned, externalRef)];
    if (form === "documentId") {
      // Shape-probed packet input.document form (round 9 scoped).
      if (!presentEqual(doc.documentId, documentId)) {
        errs.push(`${at}.documentId absent or conflicts with expected document`);
      }
      if (Object.hasOwn(doc, "id") && !presentEqual(doc.id, documentId)) {
        errs.push(`${at}.id conflicts with expected document`);
      }
    } else {
      if (!presentEqual(doc.id, documentId)) {
        errs.push(`${at}.id absent or ${safeCarrierShow(doc.id ?? null)} !== expected ${safeCarrierShow(documentId ?? null)} (packet document must positively carry its id)`);
      }
      if (isCompletePinned(pinned)
          && !presentEqual(doc.type, pinned.documentTypeId)) {
        errs.push(`${at}.type absent or conflicts with pinned document type`);
      }
    }
    if (Object.hasOwn(doc, "status") && !DOCUMENT_STATUSES.includes(doc.status)) {
      errs.push(`${at}.status ${safeCarrierShow(doc.status ?? null)} is not a live document status`);
    }
    if (Object.hasOwn(doc, "deletedAt") && doc.deletedAt !== null) {
      errs.push(`${at}.deletedAt present non-null; deleted document identity`);
    }
    if (Object.hasOwn(doc, "deleted") && doc.deleted !== false) {
      errs.push(`${at}.deleted present and not false`);
    }
    return errs;
  };
  if (Object.hasOwn(packet, "document")) {
    const doc = packet.document;
    if (!isPlainObject(doc)) errors.push(`${label}.document present but not an object`);
    else errors.push(...documentErrors(doc, `${label}.document`));
  }
  if (Object.hasOwn(packet, "mappingProfile")) {
    const profile = packet.mappingProfile;
    if (!isPlainObject(profile)) errors.push(`${label}.mappingProfile present but not an object`);
    else {
      errors.push(...strictKeyErrors(profile, ["id", "version"], `${label}.mappingProfile`));
      errors.push(...presentFieldErrors(profile, {
        id: CONFIG_IDS.mappingProfileId,
        version: isCompletePinned(pinned) ? pinned.mappingProfileVersion : undefined,
      }, `${label}.mappingProfile`));
      if (!Object.hasOwn(profile, "id") || !Object.hasOwn(profile, "version")) {
        errors.push(`${label}.mappingProfile must carry both id and version when present`);
      }
    }
  }
  if (Object.hasOwn(packet, "effectiveProcessing")) {
    const stage = packet.effectiveProcessing;
    if (!isPlainObject(stage)) errors.push(`${label}.effectiveProcessing present but not an object`);
    else {
      // Same stage-routing judge as eff stages/attempts (round 10
      // P2-2): packet stage interiors are routing identity too.
      // Present-judged: the packet stage need not restate stage/
      // strategy, but every carrier it does carry must be pinned.
      errors.push(...stageRoutingErrors(stage,
        `${label}.effectiveProcessing`,
        EXPECTED_STAGES.find((entry) => entry.name === "extraction"),
        ctx, { requireStage: false }));
    }
  }
  errors.push(...mappingExtractionCarrierErrors(packet, label,
    { ...ctx, status: packet.status }));
  const input = packet.input;
  if (Object.hasOwn(packet, "input") && !isPlainObject(input)) {
    errors.push(`${label}.input present but not an object`);
  } else if (isPlainObject(input)) {
    errors.push(...presentFieldErrors(input, { contractVersion: "1" }, `${label}.input`));
    if (!isNonEmptyString(input.extractedText)) {
      errors.push(`${label}.input.extractedText absent or corrupt (packet input must positively carry its OCR text)`);
    }
    errors.push(...identityContextErrors(input, `${label}.input`,
      { ...ctx, allowedKeys: PACKET_INPUT_KEYS,
        nestedDocumentForm: "documentId",
        kind: ["input", "task-input", "identification-input"],
        stage: ["extraction", "information-identification",
                "informationIdentification"],
        stageType: ["information-identification", "extraction"] }));
    errors.push(...typeCarrierErrors(input, `${label}.input`, pinned, externalRef));
    if (Object.hasOwn(input, "classification")) {
      errors.push(...classificationErrors(input.classification,
        `${label}.input.classification`, ctx));
    }
    if (Object.hasOwn(input, "document")) {
      if (!isPlainObject(input.document)) {
        errors.push(`${label}.input.document present but not an object`);
      } else {
        errors.push(...documentErrors(input.document,
          `${label}.input.document`, "documentId"));
      }
    }
  }
  return errors;
}

export const packetCarrierErrors = (...args) => guardedErrors("packet", () => packetCarrierErrorsImpl(...args), args);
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
function verifyServerPacketBindingImpl(state, claim, result, serverPacket, { authenticatedOrgId, now = Date.now() }
 = {}) {
  const errors = [];
  if (!Number.isFinite(now)) errors.push("now must be a finite timestamp");
  const intent = state?.intent; const receipts = isPlainObject(state?.receipts) ? state.receipts : {};
  if (!isPlainObject(serverPacket)) return { valid: false, errors: ["server task packet missing or corrupt"] };
  const pinned = intent?.pinned;
  if (!isCompletePinned(pinned)) errors.push("persisted intent pinned versions incomplete; refusing");
  const check = (label, a, b) => { if (!presentEqual(a, b)) errors.push(`${label} mismatch or absent (local=${safeCarrierShow(a ?? null)} server=${safeCarrierShow(b ?? null)})`); };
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
  const claimLease = parseServerStamp(claim?.leaseExpiresAt);
  const leaseExpiresAt = parseServerStamp(serverPacket.leaseExpiresAt);
  if (claimLease === null) errors.push("claim leaseExpiresAt missing or not a strict ISO timestamp");
  if (leaseExpiresAt === null) errors.push("server packet leaseExpiresAt missing or not a strict ISO timestamp");
  else {
    if (claimLease !== null && Math.abs(leaseExpiresAt - claimLease) > 120_000) {
      errors.push(`leaseExpiresAt mismatch beyond heartbeat drift (claim=${claim.leaseExpiresAt} server=${serverPacket.leaseExpiresAt})`);
    }
    if (Number.isFinite(now) && leaseExpiresAt <= now) errors.push("worker lease already expired; refusing to complete a stale claim");
    if (Number.isFinite(now) && claimLease !== null && claimLease <= now) errors.push("claim lease already expired; refusing to complete a stale claim");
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
  const bindingCtx = { pinned, documentId: receipts.documentId, runId: receipts.runId,
    expectedOrgId: authenticatedOrgId, externalRef: intent?.externalRef,
    applicationId: intent?.binding?.applicationId,
    partnerId: intent?.binding?.partnerId, slot: intent?.binding?.slot };
  errors.push(...packetCarrierErrors(serverPacket, "server packet", bindingCtx));
  // Claim/result extra carriers judged against the persisted binding
  // (round 7 P2-3), not only stage identity.
  errors.push(...verifyCompletionFencing(claim, result, bindingCtx).errors
    .filter((e) => !e.startsWith("claim fencingToken") && !e.startsWith("claim inputFingerprint")
      && !e.startsWith("result fencingToken") && !e.startsWith("result inputFingerprint")));
  if (isPlainObject(claim)) {
    errors.push(...presentFieldErrors(claim, {
      stageId: serverPacket.stageId, stageType: serverPacket.stageType,
    }, "claim"));
    if (Object.hasOwn(claim, "status")
        && !["claimed", "running", "active", "in-progress", "processing",
              "leased", "awaiting-agent"].includes(claim.status)) {
      errors.push(`claim.status ${safeCarrierShow(claim.status ?? null)} is not a live claim status`);
    }
  }
  if (isPlainObject(result)) {
    errors.push(...presentFieldErrors(result, {
      stageId: serverPacket.stageId, stageType: serverPacket.stageType,
    }, "result"));
  }
  return { valid: errors.length === 0, errors, serverOcrText: typeof serverOcr === "string" ? serverOcr : null };
}

export const verifyServerPacketBinding = (...args) => guardedVerdict("server packet binding", () => verifyServerPacketBindingImpl(...args), { serverOcrText: null }, args);
/**
 * ExternalRef recovery selection: exactly one live match may be adopted.
 * Zero = not found (stop, manual reconciliation); more than one =
 * ambiguous identity, fail closed. Deleted documents never match. An
 * absent/partial externalRef never matches anything — previously a
 * document with no externalRef matched an absent externalRef
 * (undefined === undefined on both type and id). A match must also
 * carry a document id to adopt.
 */
/**
 * Document-record carrier coherence (round 7 P2-4): a document naming
 * this operation's externalRef must also be a live pan@1 document in
 * the expected org, with no foreign tenant/application/partner/slot/
 * run/type carriers and a strict externalRef shape. Used by externalRef
 * recovery, the upload receipt and the delete response — one judging
 * path for document identity. Context defaults are the known POC
 * constants (staging org, pan@1, application/partner/slot parsed from
 * the externalRef id); callers pass the authenticated context.
 */
function documentCarrierErrorsImpl(doc, ctx = {}
) {
  if (!isPlainObject(doc)) return ["document absent or corrupt"];
  const externalRef = ctx.externalRef;
  const parsed = typeof externalRef?.id === "string"
    ? externalRef.id.match(/^(.+):(.+):([^:]+):g\d+:s\d+$/) : null;
  const identityCtx = {
    expectedOrgId: ctx.expectedOrgId ?? STAGING_ORG_ID,
    documentId: ctx.documentId ?? doc.id,
    runId: ctx.runId,
    applicationId: ctx.applicationId ?? parsed?.[1],
    partnerId: ctx.partnerId ?? parsed?.[2],
    slot: ctx.slot ?? parsed?.[3],
    externalRef,
    pinned: ctx.pinned ?? PINNED,
    allowedKeys: DOCUMENT_KEYS,
    uploadIdempotencyKey: ctx.uploadIdempotencyKey,
    kind: ["document", "upload", "file"], stage: null, stageType: undefined,
    allowDeletedAt: ctx.allowDeletedAt === true,
    allowDeleted: ctx.deletedStatusOnly === true,
  };
  const errors = [...deepCarrierErrors(doc, "document"),
    ...identityContextErrors(doc, "document", identityCtx),
    ...typeCarrierErrors(doc, "document", identityCtx.pinned, externalRef)];
  if (ctx.requireOrgId && !presentEqual(doc.orgId, identityCtx.expectedOrgId)) {
    errors.push(`document.orgId absent or ${safeCarrierShow(doc.orgId ?? null)} !== authenticated org`);
  }
  if (ctx.requireExternalRef
      && (!presentEqual(doc.externalRef?.type, externalRef?.type)
          || !presentEqual(doc.externalRef?.id, externalRef?.id))) {
    errors.push("document.externalRef absent or conflicts with this operation");
  }
  if (ctx.documentId !== undefined && !presentEqual(doc.id, ctx.documentId)) {
    errors.push(`document.id absent or ${safeCarrierShow(doc.id ?? null)} !== expected ${safeCarrierShow(ctx.documentId)}`);
  }
  if (Object.hasOwn(doc, "status")
      && !(ctx.deletedStatusOnly === true
            ? doc.status === "deleted"
            : DOCUMENT_STATUSES.includes(doc.status))) {
    errors.push(`document.status ${safeCarrierShow(doc.status ?? null)} is not a ${ctx.deletedStatusOnly === true ? "deleted" : "live document"} status`);
  }
  if (Object.hasOwn(doc, "deleted") && doc.deleted !== false
      && !(ctx.deletedStatusOnly === true && doc.deleted === true)) {
    errors.push("document.deleted present and not false");
  }
  errors.push(...mappingExtractionCarrierErrors(doc, "document",
    { ...identityCtx, allowDeletedAt: false, allowDeleted: false,
      status: ctx.deletedStatusOnly === true ? "complete" : doc.status }));
  return errors;
}
export const documentCarrierErrors = (...args) => guardedErrors("document", () => documentCarrierErrorsImpl(...args), args);
function selectExternalRefMatchImpl(documents, externalRef, ctx = {}) {
  if (!Array.isArray(documents)) throw new TypeError("selectExternalRefMatch: documents must be an array");
  if (!isPlainObject(externalRef) || !isNonEmptyString(externalRef.type) || !isNonEmptyString(externalRef.id)) {
    return { outcome: "not-found", matches: [], reason: "externalRef absent or incomplete; absence never matches" };
  }
  const matches = [];
  const blockers = [];
  for (const doc of documents) {
    if (!isPlainObject(doc)) continue;
    const refIdMatches = presentEqual(doc.externalRef?.id, externalRef.id);
    if (!refIdMatches) continue;
    // A deletedAt-stamped document is positively deleted: not a live
    // match and not ambiguity (existing semantics). Every other
    // incoherence on a ref-matching document — status deleted,
    // declared aadhaar, version 9, foreign tenant, externalRef extra
    // key — blocks adoption (round 7 P2-4).
    if (doc.deletedAt !== undefined && doc.deletedAt !== null) continue;
    const coherent = isNonEmptyString(doc.id)
      && presentEqual(doc.externalRef?.type, externalRef.type)
      && documentCarrierErrors(doc, { ...ctx, externalRef }).length === 0;
    if (coherent) matches.push(doc);
    else blockers.push(doc);
  }
  // A lone id-less ref-matching document is not-found (nothing
  // adoptable); beside a valid match it is ambiguity.
  if (blockers.length > 0 && (matches.length > 0
      || blockers.some((doc) => isNonEmptyString(doc.id)))) {
    return { outcome: "ambiguous", matches, blockers };
  }
  if (matches.length === 0) return { outcome: "not-found", matches, blockers };
  if (matches.length > 1) return { outcome: "ambiguous", matches, blockers };
  return { outcome: "unique", document: matches[0], matches, blockers };
}

export const selectExternalRefMatch = (...args) => {
  if (proxyCarrierFound(args)) return { outcome: "ambiguous", matches: [], blockers: [] };
  try { return selectExternalRefMatchImpl(...args); }
  catch (error) {
    // Programming-contract TypeErrors (non-array candidates) stay loud;
    // unjudgeable carrier graphs fail closed as ambiguous.
    if (error instanceof TypeError
        && /selectExternalRefMatch:/.test(error.message)) throw error;
    return { outcome: "ambiguous", matches: [], blockers: [] };
  }
};
/**
 * Worker-completion binding (P1-3): the claimed task must belong to the
 * persisted POC document+run, in the ACTUAL authenticated organization
 * (server-stamped on the claim under the worker credential, cross-checked
 * against the org-admin workspace identity and the org persisted in the
 * write-ahead intent). Any org/document/run/task/type mismatch fails
 * closed. A->B->A context switches are caught by document+run identity,
 * not by org alone.
 */
function verifyClaimBindingImpl(state, claim, { authenticatedOrgId }
 = {}) {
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
      || parseServerStamp(claim?.leaseExpiresAt) === null) {
    errors.push("leaseExpiresAt missing, not a strict ISO timestamp, or packet lease mismatch");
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
  const bindingCtx = { pinned: intent?.pinned, documentId: receipts.documentId,
    runId: receipts.runId, expectedOrgId: authenticatedOrgId,
    externalRef: intent?.externalRef, applicationId: intent?.binding?.applicationId,
    partnerId: intent?.binding?.partnerId, slot: intent?.binding?.slot };
  if (isPlainObject(claim)) {
    errors.push(...deepCarrierErrors(claim, "claim"));
    errors.push(...identityContextErrors(claim, "claim",
      { ...bindingCtx, allowedKeys: CLAIM_KEYS,
        kind: ["claim", "task", "agent-task", "information-identification"],
        stage: [claim.stageId, claim.stageType].filter(isNonEmptyString),
        stageType: isNonEmptyString(claim.stageType) ? [claim.stageType] : undefined }));
    errors.push(...typeCarrierErrors(claim, "claim", intent?.pinned, intent?.externalRef));
    if (Object.hasOwn(claim, "status")
        && !["claimed", "running", "active", "in-progress", "processing",
              "leased", "awaiting-agent"].includes(claim.status)) {
      errors.push(`claim.status ${safeCarrierShow(claim.status ?? null)} is not a live claim status`);
    }
    if (Object.hasOwn(claim, "deletedAt") && claim.deletedAt !== null) {
      errors.push("claim.deletedAt present non-null; deleted claim identity");
    }
    if (Object.hasOwn(claim, "document")) {
      if (!isPlainObject(claim.document)) errors.push("claim.document present but not an object");
      else {
        errors.push(...identityContextErrors(claim.document, "claim.document",
          { ...bindingCtx, allowedKeys: NESTED_DOCUMENT_KEYS,
            kind: ["document", "upload", "file"],
            stage: null, stageType: undefined }));
        errors.push(...typeCarrierErrors(claim.document, "claim.document", intent?.pinned, intent?.externalRef));
        if (!presentEqual(claim.document.id, receipts.documentId)) {
          errors.push("claim.document.id absent or conflicts with persisted documentId");
        }
        if (Object.hasOwn(claim.document, "status")
            && !DOCUMENT_STATUSES.includes(claim.document.status)) {
          errors.push(`claim.document.status ${safeCarrierShow(claim.document.status ?? null)} is not a live document status`);
        }
        if (Object.hasOwn(claim.document, "deletedAt") && claim.document.deletedAt !== null) {
          errors.push("claim.document.deletedAt present non-null; deleted document identity");
        }
      }
    }
  }
  if (isPlainObject(claim?.packet)) {
    errors.push(...presentFieldErrors(claim.packet, {
      id: claim.taskId,
    }, "claim packet"));
    errors.push(...packetCarrierErrors(claim.packet, "claim packet", bindingCtx));
  }
  return { valid: errors.length === 0, errors };
}

export const verifyClaimBinding = (...args) => guardedVerdict("claim binding", () => verifyClaimBindingImpl(...args), {}, args);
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

const SERVER_FIELDS = ["orgId", "tenantId", "organizationId", "version", "status", "createdAt", "updatedAt"];
/**
 * Compare a desired definition with a stored record. Server-owned fields
 * (orgId/version/status/timestamps) are judged then excluded; mapping
 * field defaults (sources/strategy/conflictPolicy) materialize only
 * when absent. Processing-policy derived views (stages, defaultFallback)
 * are recomputed from the definition and judged exactly — never
 * stripped wholesale (round 6 P2-6) — and a per-stage `provider`
 * object is drift (the real stored record carries none). Any other
 * difference is drift and fails closed.
 */
/** Server-derived policy stages view, recomputed from the definition:
 * classification (strategy + fallback), extraction and its
 * informationIdentification alias (defaults strategy), mapping
 * (defaults strategy). Null when the definition cannot derive it. */
export function derivedPolicyStages(definition) {
  if (proxyCarrierFound([definition])) return null;
  if (!isPlainObject(definition) || !isPlainObject(definition.classification)
      || !isNonEmptyString(definition.classification.strategy)
      || !isNonEmptyString(definition.defaults?.extraction?.strategy)
      || !isNonEmptyString(definition.defaults?.mapping?.strategy)) return null;
  const classification = { strategy: definition.classification.strategy };
  if (definition.classification.fallback !== undefined) {
    classification.fallback = structuredClone(definition.classification.fallback);
  }
  return {
    classification,
    informationIdentification: { strategy: definition.defaults.extraction.strategy },
    extraction: { strategy: definition.defaults.extraction.strategy },
    mapping: { strategy: definition.defaults.mapping.strategy },
  };
}
function sameConfigContentImpl(kind, definition, stored, { expectedOrgId } = {}) {
  if (!["mappingProfiles", "processingPolicies"].includes(kind)) {
    throw new TypeError(`sameConfigContent: unknown config kind ${safeCarrierShow(kind)}`);
  }
  if (!isNonEmptyString(expectedOrgId)) {
    throw new TypeError("sameConfigContent: expectedOrgId is required (omitting it previously agreed with a mismatched stored org)");
  }
  if (proxyCarrierFound([definition, stored])) return false;
  if (!isPlainObject(definition) || !isPlainObject(stored)) return false;
  // Server-owned fields are stripped from content comparison only
  // after being judged (round 7 P2-7): org present-equal, version a
  // positive integer, status a known lifecycle state, timestamps
  // parseable and coherent — garbage timestamps previously stripped
  // into agreement.
  if (!presentEqual(stored.orgId, expectedOrgId)) return false;
  if (deepCarrierErrors(stored, "stored").length > 0) return false;
  if (Object.hasOwn(stored, "tenantId") && !presentEqual(stored.tenantId, expectedOrgId)) return false;
  if (Object.hasOwn(stored, "organizationId")
      && !presentEqual(stored.organizationId, expectedOrgId)) return false;
  if (Object.hasOwn(stored, "version") && !isPositiveInt(stored.version)) return false;
  if (Object.hasOwn(stored, "status")
      && !["draft", "published", "archived"].includes(stored.status)) return false;
  const createdAt = parseServerStamp(stored.createdAt);
  const updatedAt = parseServerStamp(stored.updatedAt);
  if ((Object.hasOwn(stored, "createdAt")
        && (createdAt === null
            || createdAt > Date.now() + CLOCK_SKEW_TOLERANCE_MS))
      || (Object.hasOwn(stored, "updatedAt")
          && (updatedAt === null
              || updatedAt > Date.now() + CLOCK_SKEW_TOLERANCE_MS))
      || (createdAt !== null && updatedAt !== null && updatedAt < createdAt)) {
    return false;
  }
  if (deepCarrierErrors(definition, "definition").length > 0) return false;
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
    // Server-derived views are JUDGED against the definition, never
    // stripped wholesale (round 6 P2-6: drifted stages/defaultFallback/
    // provider read already-published-identical). Real stored shape
    // (probe 2026-12-28, archived v6): stages is an object derived from
    // classification + defaults (informationIdentification aliases
    // extraction), defaultFallback equals fallbackPolicy, and stage
    // configs carry no provider object — a present provider is drift.
    const stageConfigs = [stripped.classification, stripped.defaults?.extraction,
      stripped.defaults?.mapping,
      ...(Array.isArray(stripped.routes) ? stripped.routes.flatMap((r) => [r?.extraction, r?.mapping]) : [])];
    if (stageConfigs.some((c) => isPlainObject(c) && Object.hasOwn(c, "provider"))) return false;
    if (Object.hasOwn(stripped, "stages")) {
      const derived = derivedPolicyStages(definition);
      if (!derived || canonical(stripped.stages) !== canonical(derived)) return false;
      delete stripped.stages;
    }
    if (Object.hasOwn(stripped, "defaultFallback")) {
      if (!isPlainObject(definition.fallbackPolicy)
          || canonical(stripped.defaultFallback) !== canonical(definition.fallbackPolicy)) return false;
      delete stripped.defaultFallback;
    }
  }
  return canonical(withDefaults(definition)) === canonical(withDefaults(stripped));
}

export const sameConfigContent = (...args) => {
  try { return sameConfigContentImpl(...args); }
  catch (error) {
    if (error instanceof TypeError
        && /sameConfigContent:/.test(error.message)) throw error;
    return false; // circular/BigInt/getter carriers are drift, never agreement
  }
};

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
    problems.push(`org ${safeCarrierShow(orgId ?? null)} is not ${STAGING_ORG_ID} (absent org never agrees)`);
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
    throw new Error(`${name} must be a finite integer, got ${safeCarrierShow(value)}`);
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
  const workspaceProxy = proxyCarrierFound([workspace]);
  if (workspaceProxy) {
    throw new TypeError(`workspaceHashExcludingPhase0: ${proxyScanError("workspace", workspaceProxy)}`);
  }
  // Absent/corrupt workspace must never hash to a value that agrees
  // with itself before/after. Real register shape (probe 2026-12-28):
  // exactly WORKSPACE_KINDS kinds (processingPolicies is not a register
  // kind), per-kind truncated object covering exactly those kinds, and
  // full register entries (id/name/version/status/versions/dependencies/
  // referencedBy/summary/timestamps). All-empty kinds, missing kinds,
  // or garbage entries are incomplete preflight evidence (round 6
  // P2-8), and the register must positively carry pan@1 published —
  // the known document type this POC routes.
  if (!isPlainObject(workspace)) throw new TypeError("workspaceHashExcludingPhase0: workspace must be an object");
  const workspaceKeyErrors = carrierKeyErrors(workspace, "workspace",
    ["organizationId", "orgId", "tenantId", "resources", "truncated",
     "defaultPipeline"]);
  if (workspaceKeyErrors.length) {
    throw new TypeError(`workspaceHashExcludingPhase0: ${workspaceKeyErrors.join("; ")}`);
  }
  if (!isNonEmptyString(workspace.organizationId)) throw new TypeError("workspaceHashExcludingPhase0: workspace.organizationId missing");
  for (const field of ["orgId", "tenantId"]) {
    if (Object.hasOwn(workspace, field)
        && !presentEqual(workspace[field], workspace.organizationId)) {
      throw new TypeError(`workspaceHashExcludingPhase0: workspace.${field} conflicts with organizationId`);
    }
  }
  // Summary/defaultPipeline are allowlisted, not denylisted
  // (round 10 minor): identity-spelling enumeration inside hashed
  // summaries lagged every round (note/foreignOrg agreed). No probed
  // summary content exists, so a non-empty summary is unjudgeable;
  // defaultPipeline is the synthesized per-read record whose only
  // judged carriers are its timestamps (deleted before hashing).
  if (Object.hasOwn(workspace, "defaultPipeline")) {
    if (!isPlainObject(workspace.defaultPipeline)) {
      throw new TypeError("workspaceHashExcludingPhase0: workspace.defaultPipeline must be an object");
    }
    const pipelineErrors = [
      ...carrierKeyErrors(workspace.defaultPipeline,
        "workspace.defaultPipeline", ["createdAt", "updatedAt"]),
      ...deepCarrierErrors(workspace.defaultPipeline,
        "workspace.defaultPipeline")];
    const created = parseServerStamp(workspace.defaultPipeline.createdAt);
    const updated = parseServerStamp(workspace.defaultPipeline.updatedAt);
    for (const [field, stamp] of [["createdAt", created], ["updatedAt", updated]]) {
      if (Object.hasOwn(workspace.defaultPipeline, field)
          && (stamp === null
              || stamp > Date.now() + CLOCK_SKEW_TOLERANCE_MS)) {
        pipelineErrors.push(`workspace.defaultPipeline.${field} not a strict ISO timestamp, or future`);
      }
    }
    if (created !== null && updated !== null && updated < created) {
      pipelineErrors.push("workspace.defaultPipeline.updatedAt precedes createdAt");
    }
    if (pipelineErrors.length) {
      throw new TypeError(`workspaceHashExcludingPhase0: ${pipelineErrors.join("; ")}`);
    }
  }
  if (!isPlainObject(workspace.resources)) throw new TypeError("workspaceHashExcludingPhase0: workspace.resources must be an object");
  const resourceKinds = Object.keys(workspace.resources).sort();
  const truncated = workspace.truncated;
  const truncationOk = canonical(resourceKinds) === canonical([...WORKSPACE_KINDS].sort())
    && isPlainObject(truncated)
    && canonical(Object.keys(truncated).sort()) === canonical([...WORKSPACE_KINDS].sort())
    && WORKSPACE_KINDS.every((kind) => truncated[kind] === false);
  if (!truncationOk) throw new TypeError("workspaceHashExcludingPhase0: workspace register kinds/truncation do not match the real register shape; preflight evidence incomplete");
  const entryErrors = (kind, item) => {
    const at = `resources.${kind} entry`;
    if (!isPlainObject(item)) return [`${at} must be an object`];
    const errors = [...carrierKeyErrors(item, at,
      ["id", "name", "description", "version", "status",
       "latestPublishedVersion", "createdAt", "updatedAt", "versions",
       "dependencies", "referencedBy", "summary", "orgId", "tenantId",
       "organizationId"])];
    if (!isNonEmptyString(item.id)) errors.push(`${at}.id missing`);
    if (!isNonEmptyString(item.name)) errors.push(`${at}.name missing`);
    if (!isPositiveInt(item.version)) errors.push(`${at}.version must be a positive integer`);
    if (!["draft", "published", "archived"].includes(item.status)) errors.push(`${at}.status unknown`);
    if (Object.hasOwn(item, "latestPublishedVersion")
        && item.latestPublishedVersion !== null && !isPositiveInt(item.latestPublishedVersion)) {
      errors.push(`${at}.latestPublishedVersion corrupt`);
    }
    if (Object.hasOwn(item, "description") && !isNonEmptyString(item.description)) {
      errors.push(`${at}.description present but corrupt`);
    }
    for (const field of ["orgId", "tenantId", "organizationId"]) {
      if (Object.hasOwn(item, field) && !presentEqual(item[field], workspace.organizationId)) {
        errors.push(`${at}.${field} conflicts with workspace organization`);
      }
    }
    errors.push(...deepCarrierErrors(item, at));
    for (const field of ["createdAt", "updatedAt"]) {
      const stamp = parseServerStamp(item[field]);
      if (stamp === null || stamp > Date.now() + CLOCK_SKEW_TOLERANCE_MS) {
        errors.push(`${at}.${field} must be a strict ISO timestamp, not future`);
      }
    }
    if (!Array.isArray(item.versions) || item.versions.length === 0
        || item.versions.some((v) => !isPlainObject(v) || !isPositiveInt(v.version)
            || !["draft", "published", "archived"].includes(v.status)
            || carrierKeyErrors(v, `${at}.versions[]`,
                 ["version", "status", "createdAt", "updatedAt"]).length > 0
            || parseServerStamp(v.createdAt) === null
            || parseServerStamp(v.updatedAt) === null
            || parseServerStamp(v.updatedAt) < parseServerStamp(v.createdAt))) {
      errors.push(`${at}.versions must be a non-empty array of version records`);
    } else {
      // Version coherence (round 7 P2-7): duplicate version records,
      // an entry version/status absent from its versions, or a
      // latestPublishedVersion that is not the max published version
      // (pan versions only v2 archived / latest 999 passed before).
      const versionNumbers = item.versions.map((v) => v.version);
      if (new Set(versionNumbers).size !== versionNumbers.length) {
        errors.push(`${at}.versions contains duplicate version records`);
      }
      const own = item.versions.find((v) => v.version === item.version);
      if (!own || own.status !== item.status) {
        errors.push(`${at}.version/status not present coherently in its versions`);
      }
      if (item.version !== Math.max(...versionNumbers)) {
        errors.push(`${at}.version is not the latest version record`);
      }
      const published = item.versions.filter((v) => v.status === "published")
        .map((v) => v.version);
      const expectedLatest = published.length ? Math.max(...published) : null;
      if (Object.hasOwn(item, "latestPublishedVersion")
          && item.latestPublishedVersion !== expectedLatest) {
        errors.push(`${at}.latestPublishedVersion incoherent with published versions`);
      }
      // Register timestamps cohere (round 10 minor): version stamps
      // were parse-checked only, so future/incoherent version times
      // hashed as register evidence.
      const entryCreated = parseServerStamp(item.createdAt);
      const entryUpdated = parseServerStamp(item.updatedAt);
      for (const v of item.versions) {
        const vCreated = parseServerStamp(v.createdAt);
        const vUpdated = parseServerStamp(v.updatedAt);
        if (vCreated > Date.now() + CLOCK_SKEW_TOLERANCE_MS
            || vUpdated > Date.now() + CLOCK_SKEW_TOLERANCE_MS
            || (entryCreated !== null
                && vCreated < entryCreated - CLOCK_SKEW_TOLERANCE_MS)
            || (entryUpdated !== null
                && vUpdated > entryUpdated + CLOCK_SKEW_TOLERANCE_MS)) {
          errors.push(`${at}.versions[] timestamps incoherent with the register entry`);
          break;
        }
      }
    }
    if (parseServerStamp(item.createdAt) !== null
        && parseServerStamp(item.updatedAt) !== null
        && parseServerStamp(item.updatedAt) < parseServerStamp(item.createdAt)) {
      errors.push(`${at}.updatedAt precedes createdAt`);
    }
    for (const field of ["dependencies", "referencedBy"]) {
      if (!Array.isArray(item[field])
          || item[field].some((ref) => !isPlainObject(ref) || !isNonEmptyString(ref.id)
              || carrierKeyErrors(ref, `${at}.${field}[]`,
                   ["id", "kind", "version", "status"]).length > 0
              || ![...WORKSPACE_KINDS, "document-type", "document-variant",
                   "example", "pipeline", "mapping-profile",
                   "processing-policy", "processingPolicies",
                   "reconciliation-profile", "use-case"].includes(ref.kind)
              || (Object.hasOwn(ref, "version") && !isPositiveInt(ref.version))
              || (Object.hasOwn(ref, "status") && !["draft", "published", "archived"].includes(ref.status)))) {
        errors.push(`${at}.${field} must be an array of reference records`);
      }
    }
    if (!isPlainObject(item.summary)) errors.push(`${at}.summary must be an object`);
    else if (Object.keys(item.summary).length > 0
        || deepCarrierErrors(item.summary, `${at}.summary`).length > 0) {
      errors.push(`${at}.summary present non-empty (unjudgeable hashed summary; no probed summary shape)`);
    }
    return errors;
  };
  let totalEntries = 0;
  for (const kind of WORKSPACE_KINDS) {
    const items = workspace.resources[kind];
    if (!Array.isArray(items)) throw new TypeError(`workspaceHashExcludingPhase0: resources.${kind} must be an array`);
    totalEntries += items.length;
    const ids = items.filter(isPlainObject).map((item) => item.id);
    if (new Set(ids).size !== ids.length) {
      throw new TypeError(`workspaceHashExcludingPhase0: resources.${kind} contains duplicate entry ids`);
    }
    for (const item of items) {
      const errors = entryErrors(kind, item);
      if (errors.length) throw new TypeError(`workspaceHashExcludingPhase0: ${errors.join("; ")}`);
    }
  }
  if (totalEntries === 0) {
    throw new TypeError("workspaceHashExcludingPhase0: workspace register all-empty; preflight evidence incomplete");
  }
  const pan = workspace.resources.documentTypes.find((item) => item.id === PINNED.documentTypeId);
  if (!pan || pan.version !== PINNED.documentTypeVersion || pan.status !== "published"
      || pan.latestPublishedVersion !== PINNED.documentTypeVersion
      || !pan.versions.some((v) => v.version === PINNED.documentTypeVersion
                                   && v.status === "published")) {
    throw new TypeError("workspaceHashExcludingPhase0: register does not positively carry pan@1 published");
  }
  const clone = structuredClone(workspace);
  // defaultPipeline is synthesized per read with fresh timestamps.
  if (isPlainObject(clone.defaultPipeline)) { delete clone.defaultPipeline.createdAt; delete clone.defaultPipeline.updatedAt; }
  for (const kind of WORKSPACE_KINDS) {
    clone.resources[kind] = clone.resources[kind]
      .filter((item) => !item.id.startsWith("axemytax-phase0-"))
      .map((item) => ({
        ...item,
        referencedBy: item.referencedBy.filter((ref) => !ref.id.startsWith("axemytax-phase0-")),
        dependencies: item.dependencies.filter((ref) => !ref.id.startsWith("axemytax-phase0-")),
      }));
  }
  return contentHash(clone);
}

/**
 * Judge-only surfaces (round 9 P2-1): upload wrapper, heartbeat and
 * bootstrap validation previously judged a named subset inline in the
 * scripts, so nested mapping/extraction/effectiveProcessing/run/
 * references carriers naming another operation — and an upload status
 * "deleted" — read as valid. They now judge through the same
 * per-surface allowlists as every other surface, in core, so no script
 * can re-derive a weaker subset.
 */
export const uploadReceiptErrors = (upload, ctx = {}) =>
  guardedErrors("upload", () => {
    if (!isPlainObject(upload)) return ["upload receipt absent or corrupt"];
    const doc = upload.document;
    const errors = [...deepCarrierErrors(upload, "upload")];
    if (!isNonEmptyString(doc?.id)) errors.push("upload document id absent");
    errors.push(...documentCarrierErrors(doc, {
      expectedOrgId: ctx.expectedOrgId, pinned: ctx.pinned,
      externalRef: ctx.externalRef, requireOrgId: true,
      requireExternalRef: true, applicationId: ctx.applicationId,
      partnerId: ctx.partnerId, slot: ctx.slot,
      uploadIdempotencyKey: ctx.uploadIdempotencyKey,
    }));
    if (typeof upload.deduplicated !== "boolean") {
      errors.push("upload deduplicated flag absent");
    }
    if (Object.hasOwn(upload, "status")
        && !DOCUMENT_STATUSES.includes(upload.status)) {
      errors.push(`upload.status ${safeCarrierShow(upload.status ?? null)} is not a live document status`);
    }
    if (Object.hasOwn(upload, "id")
        && !presentEqual(upload.id, doc?.id)) {
      errors.push("upload.id conflicts with upload.document.id");
    }
    errors.push(...identityContextErrors(upload, "upload", {
      expectedOrgId: ctx.expectedOrgId, pinned: ctx.pinned,
      documentId: doc?.id, externalRef: ctx.externalRef,
      applicationId: ctx.applicationId, partnerId: ctx.partnerId,
      slot: ctx.slot, allowedKeys: UPLOAD_KEYS,
      uploadIdempotencyKey: ctx.uploadIdempotencyKey,
      kind: ["upload", "document-upload"], stage: null, stageType: null,
    }));
    if (isPlainObject(doc) && doc.deletedAt !== undefined
        && doc.deletedAt !== null) {
      errors.push("upload document deletedAt present non-null");
    }
    return errors;
  }, [upload, ctx]);

export const heartbeatErrors = (beat, ctx = {}) =>
  guardedErrors("heartbeat", () => {
    if (!isPlainObject(beat)) return ["heartbeat response absent or corrupt"];
    const errors = [...deepCarrierErrors(beat, "heartbeat")];
    if (!presentEqual(beat.taskId, ctx.taskId)) {
      errors.push(`heartbeat returned task ${safeCarrierShow(beat.taskId ?? null)}`);
    }
    if (Object.hasOwn(beat, "id") && !presentEqual(beat.id, ctx.taskId)) {
      errors.push("heartbeat.id conflicts with the claimed task");
    }
    // claimId is fencing identity (round 10 P2-1): allowlisted but
    // never compared, so a heartbeat for another claim proved this
    // claim's token. Present without claim context is unjudgeable.
    if (Object.hasOwn(beat, "claimId")
        && !presentEqual(beat.claimId, ctx.claimId)) {
      errors.push("heartbeat.claimId conflicts with the claimed claim (or no claim context to judge it against)");
    }
    // Status presence is not identity (round 5 P2-4): only a live
    // claim status proves the fencing token still holds. The real
    // staging heartbeat status is "running" (observed 2026-12-28).
    if (!["running", "claimed", "active", "in-progress", "processing",
          "leased"].includes(beat.status)) {
      errors.push(`heartbeat returned status ${safeCarrierShow(beat.status ?? null)}, not a live claim status`);
    }
    if (Object.hasOwn(beat, "stageId")
        && !presentEqual(beat.stageId, ctx.stageId)) {
      errors.push("heartbeat.stageId conflicts with the claimed stage");
    }
    if (Object.hasOwn(beat, "stageType")
        && !presentEqual(beat.stageType, ctx.stageType)) {
      errors.push("heartbeat.stageType conflicts with the claimed stage");
    }
    if (Object.hasOwn(beat, "fencingToken")
        && !presentEqual(beat.fencingToken, ctx.fencingToken)) {
      errors.push("heartbeat.fencingToken conflicts with the claim token");
    }
    errors.push(...identityContextErrors(beat, "heartbeat", {
      expectedOrgId: ctx.expectedOrgId, pinned: ctx.pinned,
      documentId: ctx.documentId, runId: ctx.runId,
      externalRef: ctx.externalRef, applicationId: ctx.applicationId,
      partnerId: ctx.partnerId, slot: ctx.slot,
      allowedKeys: HEARTBEAT_KEYS,
      kind: ["heartbeat", "claim", "task"],
      stage: [ctx.stageId, ctx.stageType].filter(isNonEmptyString),
      stageType: isNonEmptyString(ctx.stageType) ? [ctx.stageType] : undefined,
    }));
    errors.push(...typeCarrierErrors(beat, "heartbeat", ctx.pinned,
      ctx.externalRef));
    if (Object.hasOwn(beat, "leaseExpiresAt")) {
      const beatLease = parseServerStamp(beat.leaseExpiresAt);
      const claimLease = parseServerStamp(ctx.claimLeaseExpiresAt);
      if (beatLease === null || beatLease <= Date.now()
          || (claimLease !== null && beatLease < claimLease - 120_000)) {
        errors.push(`heartbeat leaseExpiresAt ${safeCarrierShow(beat.leaseExpiresAt)} does not extend the claim lease`);
      }
    }
    return errors;
  }, [beat, ctx]);

export const validationErrors = (validation, ctx = {}) =>
  guardedErrors("validation", () => {
    if (!isPlainObject(validation)) {
      return ["validation response absent or corrupt"];
    }
    const errors = [...deepCarrierErrors(validation, "validation")];
    if (validation.valid !== true) errors.push("validation.valid is not true");
    if (!Array.isArray(validation.errors) || validation.errors.length > 0
        || validation.errors.some((e) => typeof e !== "string")) {
      errors.push("validation.errors is not an empty string array (valid:true with errors is a failed validation)");
    }
    if (Object.hasOwn(validation, "kind")
        && validation.kind !== ctx.validateKind) {
      errors.push(`validation.kind ${safeCarrierShow(validation.kind ?? null)} is not ${ctx.validateKind}`);
    }
    for (const field of ["id", "recordId", "configId"]) {
      if (Object.hasOwn(validation, field)
          && !presentEqual(validation[field], ctx.definitionId)) {
        errors.push(`validation.${field} conflicts with the definition id`);
      }
    }
    if (Object.hasOwn(validation, "version")
        && !presentEqual(validation.version, ctx.configVersion)) {
      errors.push("validation.version conflicts with the config version");
    }
    if (Object.hasOwn(validation, "status")
        && !["valid", "ok", "passed"].includes(validation.status)) {
      errors.push(`validation.status ${safeCarrierShow(validation.status ?? null)} is not a passing status`);
    }
    errors.push(...identityContextErrors(validation, "validation", {
      expectedOrgId: ctx.expectedOrgId, pinned: ctx.pinned,
      allowedKeys: VALIDATION_KEYS,
      kind: [ctx.validateKind], stage: null, stageType: null,
    }));
    if (Object.hasOwn(validation, "references")) {
      if (!Array.isArray(validation.references)) {
        errors.push("validation.references is not an array");
      } else {
        const knownIds = new Set([ctx.definitionId,
          CONFIG_IDS.mappingProfileId, CONFIG_IDS.processingPolicyId,
          PINNED.documentTypeId]);
        for (const ref of validation.references) {
          if (!isPlainObject(ref)) {
            errors.push("validation.references[] is not an object");
            continue;
          }
          errors.push(...carrierKeyErrors(ref, "validation.references[]",
            ["id", "kind", "version", "status", "orgId", "tenantId",
             "organizationId"]));
          if (!knownIds.has(ref.id)) {
            errors.push(`validation.references[] id ${safeCarrierShow(ref.id ?? null)} is not a known POC config/type`);
          }
          if (Object.hasOwn(ref, "kind")) {
            // kind and id are one identity (round 10 minor): pan as a
            // mapping-profile reference agreed by each carrier alone.
            const kindsForId = ref.id === PINNED.documentTypeId
              ? ["document-type", "documentTypes"]
              : ref.id === CONFIG_IDS.mappingProfileId
                ? ["mapping-profile", "mappingProfiles"]
                : ref.id === CONFIG_IDS.processingPolicyId
                  ? ["processing-policy", "processingPolicies"] : [];
            if (!kindsForId.includes(ref.kind)) {
              errors.push(`validation.references[].kind ${safeCarrierShow(ref.kind ?? null)} does not name reference id ${safeCarrierShow(ref.id ?? null)}`);
            }
          }
          if (Object.hasOwn(ref, "version")) {
            const expectedVersion = ref.id === PINNED.documentTypeId
              ? PINNED.documentTypeVersion : ctx.configVersion;
            if (!presentEqual(ref.version, expectedVersion)) {
              errors.push("validation.references[].version conflicts with the pinned version");
            }
          }
          if (Object.hasOwn(ref, "status")
              && !["draft", "published", "archived"].includes(ref.status)) {
            errors.push(`validation.references[].status ${safeCarrierShow(ref.status ?? null)} unknown`);
          }
          for (const field of ["orgId", "tenantId", "organizationId"]) {
            if (Object.hasOwn(ref, field)
                && !presentEqual(ref[field], ctx.expectedOrgId)) {
              errors.push(`validation.references[].${field} conflicts with the authenticated org`);
            }
          }
        }
      }
    }
    return errors;
  }, [validation, ctx]);
