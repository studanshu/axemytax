// Shared script plumbing: credentials, SDK loading via
// DOCUMENT_CORE_SDK_PATH (default: sibling document-core dist), state paths,
// and the environment-confusion guard (asserted before any mutation).
// Credentials come from environment variables, or from a credentials file
// whose PATH is in DOCUMENT_CORE_CREDENTIALS_FILE (values are read inside
// this process only — never argv, never printed, never eval'd into a shell).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { types } from "node:util";
import { assertStagingEnvironment, boundedInt, carrierKeyErrors, deepCarrierErrors, identityContextErrors, isNonEmptyString, isPlainObject, isValidSeed, PINNED, presentEqual, prototypePollutionErrors } from "./core.mjs";

export const pocDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const stateDir = process.env.PHASE0_STATE_DIR ?? path.join(pocDir, ".local");
export const stateFile = path.join(stateDir, "state.json");
export const seed = process.env.PHASE0_FIXTURE_SEED ?? "phase0-001";
if (!isValidSeed(seed)) throw new Error("PHASE0_FIXTURE_SEED must be a path-safe seed (it is embedded in ids and archive filenames)");
// Logical-operation identity for a fresh starter run. Intentional new
// processing = new sequence (and/or partner generation); a retry of the
// same logical operation reuses the persisted intent, never new values.
export const configVersion = boundedInt(process.env.PHASE0_CONFIG_VERSION, { fallback: 1, min: 1, max: 99, name: "PHASE0_CONFIG_VERSION" });
export const generation = boundedInt(process.env.PHASE0_GENERATION, { fallback: 1, min: 1, max: 9999, name: "PHASE0_GENERATION" });
export const sequence = boundedInt(process.env.PHASE0_SEQUENCE, { fallback: 1, min: 1, max: 9999, name: "PHASE0_SEQUENCE" });

function credentials() {
  // Presence is validated explicitly: an absent/blank credential must
  // fail here with a named error, never flow into a client constructor
  // or a server read that might agree by absence. Values never printed.
  const requirePresent = (creds) => {
    for (const field of ["baseUrl", "orgAdminApiKey", "consumerApiKey"]) {
      if (!isNonEmptyString(creds[field])) {
        throw new Error(`credentials: ${field} missing or blank; set DOCUMENT_CORE_BASE_URL + DOCUMENT_CORE_ORG_ADMIN_API_KEY + DOCUMENT_CORE_CONSUMER_API_KEY, or DOCUMENT_CORE_CREDENTIALS_FILE=<path> (never pass secrets as arguments)`);
      }
    }
    if (creds.workerCredential !== undefined && !isNonEmptyString(creds.workerCredential)) {
      throw new Error("credentials: workerCredential present but blank; refusing");
    }
    if (creds.orgId !== undefined && !isNonEmptyString(creds.orgId)) {
      throw new Error("credentials: configured orgId present but blank; refusing");
    }
    return creds;
  };
  const fromEnv = {
    baseUrl: process.env.DOCUMENT_CORE_BASE_URL,
    orgAdminApiKey: process.env.DOCUMENT_CORE_ORG_ADMIN_API_KEY,
    consumerApiKey: process.env.DOCUMENT_CORE_CONSUMER_API_KEY,
    workerCredential: process.env.DOCUMENT_CORE_WORKER_CREDENTIAL,
    orgId: process.env.DOCUMENT_CORE_ORG_ID,
  };
  if (fromEnv.baseUrl && fromEnv.orgAdminApiKey && fromEnv.consumerApiKey && !process.env.DOCUMENT_CORE_CREDENTIALS_FILE) return requirePresent(fromEnv);
  const file = process.env.DOCUMENT_CORE_CREDENTIALS_FILE;
  if (file) {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!isPlainObject(parsed)) throw new Error("credentials: credentials file must contain a JSON object");
    return requirePresent({
      baseUrl: fromEnv.baseUrl ?? parsed.apiBaseUrl,
      orgAdminApiKey: fromEnv.orgAdminApiKey ?? parsed.orgAdminApiKey,
      consumerApiKey: fromEnv.consumerApiKey ?? parsed.apiKey,
      workerCredential: fromEnv.workerCredential ?? parsed.workerCredential,
      orgId: fromEnv.orgId ?? parsed.orgId,
    });
  }
  throw new Error("set DOCUMENT_CORE_BASE_URL + DOCUMENT_CORE_ORG_ADMIN_API_KEY + DOCUMENT_CORE_CONSUMER_API_KEY, or DOCUMENT_CORE_CREDENTIALS_FILE=<path> (see README; never pass secrets as arguments)");
}

export async function loadSdk() {
  const sdkPath = process.env.DOCUMENT_CORE_SDK_PATH
    ?? path.resolve(pocDir, "../../../document-core/packages/sdk/dist/index.js");
  if (!existsSync(sdkPath)) throw new Error(`SDK not found at ${sdkPath}; set DOCUMENT_CORE_SDK_PATH (SDK 0.18.0 is not published — see README)`);
  const sdk = await import(pathToFileURL(sdkPath).href);
  let sdkVersion = sdk.SDK_VERSION ?? "unknown";
  try {
    const pkg = JSON.parse(readFileSync(path.resolve(path.dirname(sdkPath), "../package.json"), "utf8"));
    sdkVersion = pkg.version ?? sdkVersion;
  } catch { /* version from SDK export stands */ }
  return { sdk, sdkPath, sdkVersion };
}

/** Bounded timeout for every external call a POC script makes. */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Read back the organization a CONSUMER credential actually authenticates
 * as, via a server read scoped to that credential (published document-type
 * discovery; document list as fallback). Unverifiable = fail closed: a
 * consumer key from another org must never upload into it while the
 * org-admin workspace check passes for staging.
 */
async function consumerOrgId(consumer) {
  try {
    const type = await consumer.configuration.documentTypes.get("pan", 1, { timeoutMs: REQUEST_TIMEOUT_MS });
    // The record must be the type that was asked for, org-stamped and
    // published, with no foreign carrier (round 9 class audit: a type
    // record naming another tenant/workspace proved the credential
    // org by subset). A record with unknown carriers proves nothing
    // and falls through to the document-list proof — fail closed for
    // this proof, never agreement by subset.
    if (presentEqual(type?.id, "pan") && presentEqual(type?.version, 1)
        && type?.status === "published" && isNonEmptyString(type?.orgId)
        && deepCarrierErrors(type, "document type").length === 0
        && identityContextErrors(type, "document type", {
             expectedOrgId: type.orgId, pinned: PINNED,
             allowedKeys: ["id", "name", "description", "version",
               "status", "orgId", "tenantId", "organizationId",
               "createdAt", "updatedAt", "kind", "documentTypeId",
               "documentTypeVersion", "documentType", "deletedAt",
               "deleted", "contractVersion", "outputSchemaVersion",
               "type", "declaredDocumentTypeId",
               "declaredDocumentTypeVersion", "declaredType",
               "externalRef", "pinnedVersions", "typeResolution",
               "mappingProfileId", "profileId", "mappingProfileVersion",
               "profileVersion", "processingPolicyId", "policyId",
               "processingPolicyVersion", "policyVersion",
               "mappingProfile", "profile", "processingPolicy", "policy",
               "orgPolicy", "stage", "stageType", "startedAt",
               "completedAt", "finishedAt", "submittedAt", "claimedAt",
               "expiresAt", "leaseExpiresAt", "archivedAt", "publishedAt",
               "timestamp", "document", "documentId", "runId",
               "fullProcessingRunId", "pipelineRunId", "applicationId",
               "partnerId", "slot"],
             kind: ["document-type", "documentType"], stage: null,
             stageType: undefined }).length === 0) return type.orgId;
  } catch (error) { if (!isNotFound(error)) throw error; }
  const page = await consumer.documents.list({ limit: 5 }, { timeoutMs: REQUEST_TIMEOUT_MS });
  const items = Array.isArray(page?.items) ? page.items : [];
  // Every listed document must carry the same org stamp; picking the
  // first stamped document while others are unstamped/different would
  // agree by absence. Org aliases must agree with the stamp and no
  // symbol/inherited carrier may ride along (round 9).
  if (items.length === 0 || items.some((doc) => !isNonEmptyString(doc?.orgId)
      || deepCarrierErrors(doc, "listed document").length > 0
      || ["tenantId", "organizationId", "org_id"].some((f) =>
           doc && Object.hasOwn(doc, f) && !presentEqual(doc[f], doc.orgId)))) {
    throw new Error("environment guard: consumer credential organization could not be verified by server read; failing closed");
  }
  const orgIds = new Set(items.map((doc) => doc.orgId));
  if (orgIds.size !== 1) throw new Error("environment guard: consumer document list carries multiple organizations; failing closed");
  return items[0].orgId;
}

export async function clients({ requireWorker = false } = {}) {
  const { sdk, sdkPath, sdkVersion } = await loadSdk();
  const creds = credentials();
  const override = process.env.PHASE0_ALLOW_NON_STAGING === "1";
  // Fail closed on environment confusion before any mutation: base URL +
  // SDK version first, then the ACTUAL authenticated organization read
  // back from the server under the org-admin credential (never the
  // optionally-supplied env/credentials-file orgId, which is only a
  // cross-check when present).
  assertStagingEnvironment({ baseUrl: creds.baseUrl, sdkVersion, orgIdPending: true, override });
  if (typeof sdk.ConfigurationClient !== "function" || typeof sdk.ConsumerClient !== "function"
      || typeof sdk.orgAdminApiKey !== "function" || typeof sdk.consumerApiKey !== "function") {
    throw new Error("environment guard: SDK lacks ConfigurationClient/ConsumerClient credential factories; failing closed");
  }
  const config = new sdk.ConfigurationClient({ baseUrl: creds.baseUrl, credential: sdk.orgAdminApiKey(creds.orgAdminApiKey) });
  const consumer = new sdk.ConsumerClient({ baseUrl: creds.baseUrl, credential: sdk.consumerApiKey(creds.consumerApiKey) });
  const workspace = await config.workspace({ timeoutMs: REQUEST_TIMEOUT_MS });
  const authenticatedOrgId = workspace?.organizationId;
  if (!isNonEmptyString(authenticatedOrgId)) throw new Error("environment guard: authenticated organization could not be read from workspace; failing closed");
  if (["orgId", "tenantId", "org_id"].some((f) =>
        workspace && Object.hasOwn(workspace, f)
        && !presentEqual(workspace[f], authenticatedOrgId))) {
    throw new Error("environment guard: workspace org aliases conflict with organizationId; failing closed");
  }
  assertStagingEnvironment({ baseUrl: creds.baseUrl, sdkVersion, orgId: authenticatedOrgId, override });
  if (creds.orgId && creds.orgId !== authenticatedOrgId && !override) {
    throw new Error(`environment guard: configured org ${creds.orgId} != authenticated org ${authenticatedOrgId}; failing closed`);
  }
  // Bind EVERY credential, not only org-admin: the consumer key that
  // uploads/starts must authenticate as the same organization.
  const consumerOrg = await consumerOrgId(consumer);
  if (consumerOrg !== authenticatedOrgId) {
    throw new Error(`environment guard: consumer credential org ${consumerOrg} != authenticated org ${authenticatedOrgId}; failing closed`);
  }
  assertStagingEnvironment({ baseUrl: creds.baseUrl, sdkVersion, orgId: consumerOrg, override });
  // Worker credential (completion path): verified per task by a server
  // read under the credential itself (AgentClient.getTask) in
  // complete-identification.mjs — pending() carries no org identity.
  let agent = null;
  if (creds.workerCredential) {
    if (typeof sdk.AgentClient !== "function" || typeof sdk.workerCredential !== "function") {
      throw new Error("environment guard: SDK has no AgentClient/workerCredential; worker org unverifiable, failing closed");
    }
    agent = new sdk.AgentClient({ baseUrl: creds.baseUrl, credential: sdk.workerCredential(creds.workerCredential) });
  } else if (requireWorker) {
    throw new Error("environment guard: no worker credential (DOCUMENT_CORE_WORKER_CREDENTIAL or credentials-file workerCredential); refusing to complete unverified");
  }
  return { sdk, sdkPath, sdkVersion, baseUrl: creds.baseUrl, orgId: authenticatedOrgId, authenticatedOrgId, consumerOrgId: consumerOrg, config, consumer, agent };
}

// Plain not-found only. A tenant_mismatch is an authorization signal,
// not absence: treating it as not-found let bootstrap "create" over a
// cross-tenant record and cleanup report a cross-tenant archive as
// not-found success. It must fail closed everywhere. The real server
// sends tenant_mismatch WITH status 404 (SDK errorFromResponse maps it
// to NotFoundError), so a 404 carrying any code other than not_found
// is not absence (round 4: status-only check returned true for it;
// round 5: code-only check returned true for 500/403+not_found).
// Genuine V8 Error stack accessor identity, captured from a fresh
// Error at load: the only stack getter isNotFound will ever read.
const V8_STACK_DESCRIPTOR = Object.getOwnPropertyDescriptor(
  new Error(), "stack");
const V8_STACK_GETTER = V8_STACK_DESCRIPTOR?.get;
const V8_STACK_SETTER = V8_STACK_DESCRIPTOR?.set;
export const isNotFound = (error) => {
  if (!error || typeof error !== "object" || types.isProxy(error)
      || Array.isArray(error)) return false;
  // Proxy prototype check before instanceof (round 14 audit):
  // instanceof walks the chain through the Proxy's traps.
  for (let proto = Object.getPrototypeOf(error); proto;
       proto = Object.getPrototypeOf(proto)) {
    if (types.isProxy(proto)) return false;
  }
  if (error instanceof Map || error instanceof Set) return false;
  // Whole-graph VALUE judging (round 11 P2-1): rounds 6-10 enumerated
  // foreign tokens/spellings and each round a new value read as plain
  // absence (hint quota/gone/something_else, http/meta numeric 403,
  // function code, not_found_gone substring, slash/at exemption,
  // items/Map/Set quota, aliased node skipped under its carrier key,
  // code/type 404 counting as status proof). Now the VALUE is judged
  // wherever it appears, whatever the key: an unknown code-shaped
  // string (single token) or any number other than a status-carrier
  // 404 vetoes absence; absence strings are exact (no substring/
  // prefix/suffix forms); functions/bigints/symbols/explicit
  // undefined are invalid carriers; scalar carriers (code/type/
  // status/...) must carry scalars and strict containers must carry
  // containers; Map/Set entries, array extra properties, inherited
  // and non-enumerable carriers are walked; symbol/accessor/polluted-
  // prototype carriers are unjudgeable; an aliased node is REJUDGED
  // under each key context (only a node on the current visiting
  // stack — a true cycle — is not re-entered). Status proof comes
  // only from a status carrier carrying numeric 404 or the exact
  // string "404"; 404 anywhere else vetoes. Narrow key-scoped
  // vocabularies remain for values that are not error codes by
  // construction: id carriers, content type, timestamps, HTTP
  // method, URL, error name, and prose (multi-word)
  // messages/details — prose carrying a foreign token still vetoes.
  // Scoped fail-closed: a legitimate error carrying an unprobed
  // single-token value (a server header, a level, a version number,
  // a retry count) is thrown, never treated as absence, until a
  // probe evidences that shape. Bounded depth/nodes; exceeding the
  // bound, a throwing getter, or no status proof is never absence.
  // Round 12 P2-1: key NAMES are judged too — tenantMismatch:true,
  // quotaExceeded:null, meta:{forbidden:true}, errors:{quota:..} and
  // array-extra foreign keys carried benign values and read as
  // absence because only values were judged. Status proof is an
  // EXACT carrier set (status/statusCode/status_code/httpStatus/
  // httpStatusCode/http_status/http_status_code): statusId/
  // statusAt/statusText/fooStatus/statusFoo/responseStatus 404
  // never proves and vetoes beside a proof, numeric and string
  // forms coherent. Total ENTRIES (scalar properties, Map/Set
  // entries, array elements) are bounded whole-graph, not only
  // containers, and scalar/key text length is bounded; stack is
  // judged, not skipped. Conscious fail-closed, disclosed: full
  // axios errors (AxiosError name, ERR_BAD_REQUEST code, raw
  // headers/config), RFC 9457 problem details (type URI, instance)
  // and raw header maps (server/date/x-*) are not shape-probed
  // shapes and are thrown, never treated as absence, until a probe
  // evidences them.
  // Round 13 P2-1: the key/prose DENYLIST lagged again — synonym
  // keys (wrongOrg/notAuthorized/restricted/suspended/blocked/
  // locked/notOwner/authFailed/subscriptionLapsed/accountClosed/
  // unpaid/overdue/disabled/inactive carrying true/null) and
  // synonym prose ("not authorized", "wrong org", "access
  // restricted", "account suspended", "no access", "belongs to
  // someone else") read as plain absence because neither list
  // named them. Enumeration is replaced by default-deny: keys are
  // an EXACT allowlist of shape-probed legit carriers (status/code
  // spellings, prose, containers, content-type, exact id/timestamp
  // keys, polarity keys) and an unknown key vetoes WHATEVER value
  // it carries — boolean, null, absence string or container — on
  // objects, array extras and Map keys alike. Prose must be
  // ABSENCE-SHAPED (word allowlist + absence marker, or the exact
  // status-404 phrase shape); generic prose ("something went
  // wrong") is no longer a conscious accept. Minors: stack frame
  // lines are vocabulary-scanned (node:internal paths stripped),
  // non-frame stack lines must be absence-shaped, and a stack
  // accessor is read only when it is the genuine V8 Error stack
  // accessor — a plain-object or custom getter is never invoked
  // (judging must not mutate); Proxy nodes veto whole-graph
  // (ownKeys/getPrototypeOf traps can hide carriers); polarity
  // keys carry exactly one absence-consistent boolean (null/
  // string/container vetoes; notFound/isNotFound:true is legit
  // absence polarity and passes); AggregateError is a legit shape
  // (name vocabulary + errors judged, inner foreign vetoes).
  // Disclosed legit breaks, fail-closed until shape-probed and
  // allowlisted with a judging rule: unknown carriers of any kind
  // (note/hint/documentId/createdAt/server header/subclass error
  // names/generic prose), however benign. Bounds scope: enumerable
  // overflow bails during iteration past 512 entries and Map/Set/
  // array sizes are checked before walking, but materializing a
  // huge object's own (non-enumerable/symbol) names remains
  // runtime O(n) (~0.1s at 200k) — no bounded own-name API exists;
  // judging itself stops at the entry bound.
  // Round 14 residuals on a145a10: (P2-1) absence-shaped prose
  // counted the missing/absent marker without judging polarity —
  // "document is not missing", "not missing" and "no missing
  // document" read as absence; a not/no governing missing/absent
  // (structured phrase: intervening determiners/copula/nouns only)
  // now vetoes in message/detail/stack alike. (P2-2) synonym
  // VALUES under allowlisted keys (id "wrongOrg", requestId
  // "notAuthorized", statusId "subscriptionLapsed", x-request-id
  // "wrongOrg", url reason "accountSuspended", href
  // "not-authorized") were shape-only vocabularies; id/url values
  // are now segment-scanned (camel/kebab/percent-decoded segments
  // and adjacent combos) and content-type is an exact media
  // allowlist (application/json, application/problem+json,
  // text/plain, optional charset) — "application/account-
  // suspended" and any unprobed media type fail closed, disclosed.
  // (P2-4) status carriers are scalar carriers: a container under
  // status ({status:{code:"not_found"}}, {status:[{status:404}]})
  // vetoes instead of laundering proof through its interior, and
  // the prototype-chain constructor is judged vocabulary —
  // TenantMismatchError/ForbiddenError (and any other subclass or
  // plain/exotic class) beside a 404 is not absence whatever its
  // name reads; NotFoundError is pinned legit (the SDK absence
  // class, name already allowlisted round 13). Residual, scoped:
  // a constructor deliberately renamed to an allowlisted name is
  // indistinguishable from that class by name vocabulary alone.
  if (prototypePollutionErrors("error").length > 0) return false;
  const FOREIGN = /tenant|mismatch|forbidden|unauthor|permission|denied|conflict|validation|rate.?limit|too.?many|unavailable|bad.?request|unprocessable|internal|another\s+(org|organization)|cross.?org|other.?org|foreign|lease.?lost|stale|expired|archived|already.?exists|duplicate|quota|gone|exceeded|throttl|payment|insufficient|billing|unauthenticated|invalid|deleted|revoked/i;
  const ABSENCE = new Set(["not_found", "not-found", "notfound",
    "notfounderror", "not found"]);
  // Stack frame lines cannot be allowlisted (real frames carry
  // arbitrary function names/paths), so they are vocabulary-
  // scanned for foreign + synonym terms; a novel benign-named
  // frame carries only a location name, disclosed residual.
  // Token-combo form: a legit frame name like consumerOrgId
  // (consumer/org/id) is a location, not a signal; wrongOrg
  // (wrong/org), accountSuspended, authFailed and kin are.
  const STACK_SYNONYMS = /\b(wrong org|not authorized|access restricted|account (suspended|closed)|no access|subscription lapsed|auth failed|not owner|restricted|suspended|blocked|locked|unpaid|overdue|disabled|inactive|belongs|someone else)\b/;
  // Exact key allowlist (round 13): shape-probed legit carriers
  // only, each with its judging rule below. Anything else — a
  // synonym key, a benign-looking note/hint, an unprobed id or
  // timestamp spelling — is unjudged vocabulary and vetoes
  // whatever value it carries.
  const STATUS_KEYS = new Set(["status", "statusCode", "status_code",
    "httpStatus", "httpStatusCode", "http_status", "http_status_code"]);
  const isStatusKey = (key) => STATUS_KEYS.has(key);
  const SCALAR_KEYS = new Set(["code", "errorCode", "error_code",
    "type", "errorType", "error_type", "reason", "kind", "outcome",
    "classification"]);
  const PROSE_KEYS = new Set(["message", "detail", "details", "title",
    "statusText"]);
  const CONTAINER_KEYS = new Set(["cause", "response", "data", "body",
    "payload", "result", "meta", "context", "extra", "info",
    "headers", "items", "errors", "error", "detail", "details"]);
  // Containers that may also carry a string (problem-detail style);
  // every other container carrying a scalar is not a container.
  const STRING_CONTAINER_KEYS = new Set(["detail", "details",
    "error", "errors"]);
  const ID_KEYS = new Set(["id", "requestId", "statusId",
    "x-request-id"]);
  const TIMESTAMP_KEYS = new Set(["statusAt", "timestamp"]);
  const isContentTypeKey = (key) => key === "content-type"
    || key === "contentType";
  // Polarity keys carry exactly one absence-consistent boolean:
  // presence/success denied, absence affirmed. Null/string/
  // container polarity is unknown and vetoes (round 13 minor:
  // found/success/exists: null read as absence; notFound/
  // isNotFound: true is legit absence polarity and passes).
  const POLARITY_VALUES = new Map([
    ["found", false], ["exists", false], ["present", false],
    ["available", false], ["ok", false], ["success", false],
    ["missing", true], ["absent", true], ["notFound", true],
    ["isNotFound", true],
  ]);
  const ALLOWED_KEYS = new Set([...STATUS_KEYS, ...SCALAR_KEYS,
    ...PROSE_KEYS, ...CONTAINER_KEYS, ...ID_KEYS, ...TIMESTAMP_KEYS,
    ...POLARITY_VALUES.keys(), "name", "stack", "content-type",
    "contentType", "method", "url", "href", "link"]);
  // detail/details may carry a judged container as well as prose;
  // every other prose key is scalar-only.
  const isScalarKey = (key) => SCALAR_KEYS.has(key)
    || STATUS_KEYS.has(key)
    || key === "message" || key === "title" || key === "statusText"
    || ID_KEYS.has(key) || TIMESTAMP_KEYS.has(key)
    || isContentTypeKey(key) || key === "name" || key === "method"
    || key === "url" || key === "href" || key === "link"
    || POLARITY_VALUES.has(key);
  // Absence-shaped prose (round 13): every word allowlisted and an
  // absence marker present (or the status-404 phrase shape).
  // Synonym prose and generic prose fail by construction, not by
  // being named on a foreign list.
  const PROSE_WORDS = new Set(["a", "an", "the", "this", "that",
    "requested", "request", "document", "resource", "record",
    "file", "item", "entity", "object", "configuration", "config",
    "version", "run", "task", "profile", "policy", "type", "not",
    "found", "does", "doesnt", "do", "dont", "exist", "exists",
    "missing", "absent", "no", "such", "was", "is", "are", "were",
    "be", "been", "error", "failed", "failure", "with", "status",
    "code", "http", "response", "returned", "404"]);
  const absenceProseOk = (value) => {
    if (/[_/@]/.test(value)) return false;
    const tokens = value.toLowerCase().replace(/['\u2019]/g, "")
      .replace(/-/g, " ").replace(/[.,:;!?()[\]]/g, " ")
      .split(/\s+/).filter(Boolean);
    if (tokens.length === 0
        || !tokens.every((token) => PROSE_WORDS.has(token))) return false;
    // Polarity (round 14 P2-1): a not/no governing missing/absent
    // inverts the marker — "document is not missing", "no missing
    // document" assert presence. Structured phrase only: the
    // negation sits within three tokens before missing/absent with
    // nothing but determiners/copula/nouns intervening, so legit
    // "no such document" / "document not found, missing" (such /
    // found intervening) still pass.
    const GOVERNED_FILLER = new Set(["a", "an", "the", "is", "was",
      "are", "were", "be", "been", "requested", "document",
      "resource", "record", "file", "item", "entity", "object",
      "configuration", "config", "version", "run", "task",
      "profile", "policy", "type", "request"]);
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i] !== "missing" && tokens[i] !== "absent") continue;
      for (let j = Math.max(0, i - 3); j < i; j += 1) {
        if ((tokens[j] === "not" || tokens[j] === "no")
            && tokens.slice(j + 1, i)
              .every((token) => GOVERNED_FILLER.has(token))) {
          return false;
        }
      }
    }
    const joined = tokens.join(" ");
    return joined.includes("not found") || joined.includes("not exist")
      || joined.includes("doesnt exist") || joined.includes("dont exist")
      || joined.includes("no such") || tokens.includes("missing")
      || tokens.includes("absent")
      || (tokens.includes("404")
        && (tokens.includes("status") || tokens.includes("http")));
  };
  // Synonym segment scan for id/url values (round 14 P2-2): the
  // allowlisted key does not make its value benign — segments are
  // split on camelCase/kebab/snake/digit boundaries after percent-
  // decoding, single synonym segments and adjacent combos veto,
  // and concatenated forms (wrongorg/notauthorized) veto joined.
  const SYNONYM_SEGMENTS = new Set(["wrong", "restricted",
    "suspended", "blocked", "locked", "unpaid", "overdue",
    "disabled", "inactive", "lapsed"]);
  const SYNONYM_COMBOS = [["not", "authorized"], ["not", "owner"],
    ["no", "access"], ["access", "restricted"],
    ["access", "denied"], ["account", "suspended"],
    ["account", "closed"], ["account", "locked"],
    ["account", "disabled"], ["subscription", "lapsed"],
    ["auth", "failed"], ["auth", "failure"],
    ["tenant", "mismatch"], ["wrong", "org"],
    ["wrong", "organization"], ["wrong", "tenant"],
    ["someone", "else"]];
  const SYNONYM_JOINED = ["wrongorg", "notauthorized", "notowner",
    "noaccess", "accessrestricted", "accountsuspended",
    "accountclosed", "subscriptionlapsed", "authfailed",
    "tenantmismatch"];
  const synonymSegmentsOk = (value) => {
    let decoded = value;
    try {
      // Bounded repeated decoding: double-encoding (%252D) must
      // not launder a segment boundary.
      for (let i = 0; i < 3; i += 1) {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      }
    } catch { return false; }
    const segments = decoded
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .replace(/([a-zA-Z])([0-9])/g, "$1 $2")
      .replace(/([0-9])([a-zA-Z])/g, "$1 $2")
      .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    if (segments.some((segment) => SYNONYM_SEGMENTS.has(segment))) {
      return false;
    }
    for (let i = 0; i + 1 < segments.length; i += 1) {
      if (SYNONYM_COMBOS.some(([a, b]) => (segments[i] === a
          && segments[i + 1] === b) || (segments[i] === b
          && segments[i + 1] === a))) return false;
    }
    const joined = segments.join("");
    return !SYNONYM_JOINED.some((phrase) => joined.includes(phrase));
  };
  // Exact media allowlist (round 14 P2-2): shape-probed error
  // media only, optional charset; any other type/subtype or
  // parameter is unjudged vocabulary and fails closed.
  const MEDIA_TYPES = new Set(["application/json",
    "application/problem+json", "text/plain"]);
  const mediaTypeOk = (value) => {
    const match = value.match(
      /^([a-z]+\/[a-z0-9.+-]+)(\s*;\s*charset=(utf-8|us-ascii))?$/i);
    return Boolean(match) && MEDIA_TYPES.has(match[1].toLowerCase());
  };
  let statusProof = 0;
  const stringOk = (value, key) => {
    if (FOREIGN.test(value)) return false;
    if (value === "404") {
      if (!isStatusKey(key)) return false;
      statusProof += 1;
      return true;
    }
    if (/^\d+$/.test(value)) return false; // numeric code anywhere else
    // Key-class vocabularies judge before the absence shortcut
    // (round 13 class audit): an absence string under a polarity/
    // status/name/id/timestamp/method/url/content-type key is not
    // that carrier's vocabulary and must not launder through the
    // exact-absence rule.
    if (POLARITY_VALUES.has(key) || isStatusKey(key)) return false;
    if (value === "") return key === "message";
    if (key === "name") {
      return value === "Error" || value === "AggregateError"
        || value === "NotFoundError";
    }
    if (isContentTypeKey(key)) return mediaTypeOk(value);
    if (ID_KEYS.has(key)) {
      return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
        && synonymSegmentsOk(value);
    }
    if (TIMESTAMP_KEYS.has(key)) {
      return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/
        .test(value);
    }
    if (key === "method") {
      return ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]
        .includes(value);
    }
    if (key === "url" || key === "href" || key === "link") {
      return /^https?:\/\/\S+$/.test(value)
        && synonymSegmentsOk(value);
    }
    if (ABSENCE.has(value.toLowerCase())) return true; // exact only
    // Prose is only a message/detail/details/title/statusText
    // vocabulary and must be absence-shaped (round 13): multi-word
    // text under any other key is unjudged carrier text, a single
    // unknown token is code-shaped and vetoes wherever it appears
    // (slash/at forms included, no exemption), and prose carrying
    // any non-allowlisted word — synonym or generic — vetoes.
    return PROSE_KEYS.has(key) && absenceProseOk(value);
  };
  const MAX_DEPTH = 8;
  const MAX_NODES = 128;
  // Total entries bound (round 12 minor): scalar properties, Map/
  // Set entries and array elements count whole-graph, not only
  // containers — 200k benign scalar props previously took ~364ms.
  const MAX_ENTRIES = 512;
  const MAX_TEXT = 8192;
  let nodes = 0;
  let entries = 0;
  const countEntry = () => { entries += 1; return entries <= MAX_ENTRIES; };
  const visiting = new Set();
  const judgeValue = (value, key, depth) => {
    if (typeof value === "string") {
      if (value.length > MAX_TEXT) return false;
      if (CONTAINER_KEYS.has(key) && !STRING_CONTAINER_KEYS.has(key)) {
        return false;
      }
      return stringOk(value, key);
    }
    if (typeof value === "number") {
      // The only judged number in an error graph is a status 404;
      // every other number (403 under http/meta, a retry count, a
      // version) is an unknown code-shaped value and vetoes.
      if (value !== 404 || !isStatusKey(key)) return false;
      statusProof += 1;
      return true;
    }
    if (typeof value === "function" || typeof value === "bigint"
        || typeof value === "symbol" || value === undefined) {
      return false;
    }
    if (value === null || typeof value === "boolean") {
      // Only a polarity key carrying its exact absence-consistent
      // boolean is judged evidence; every other boolean/null is a
      // benign-looking value under a carrier that could mean
      // anything (round 13: unknown boolean/null keys veto).
      return POLARITY_VALUES.get(key) === value;
    }
    if (isScalarKey(key)) return false; // scalar carrier, container value
    return walk(value, depth, key);
  };
  const walkOwnProperties = (node, depth, keyContext) => {
    if (Object.getOwnPropertySymbols(node).length > 0) return false;
    if (Array.isArray(node)) {
      if (node.length > MAX_ENTRIES) return false;
      for (let i = 0; i < node.length; i += 1) {
        if (!Object.hasOwn(node, i)) return false; // hole carrier
      }
    }
    if (!Array.isArray(node)) {
      // Bail on enumerable overflow before materializing every own
      // name; enumerating a huge object's names is itself O(n) in
      // the runtime (~0.1s at 200k), which no count API avoids.
      let enumerable = 0;
      for (const key in node) {
        if (Object.hasOwn(node, key)) {
          enumerable += 1;
          if (enumerable > MAX_ENTRIES) return false;
        }
      }
    }
    const names = Object.getOwnPropertyNames(node);
    if (names.length > MAX_ENTRIES) return false;
    for (const key of names) {
      if (Array.isArray(node) && key === "length") continue;
      if (!countEntry()) return false;
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (!descriptor) return false;
      if (key === "stack") {
        // Judged, not skipped (round 12 minor; round 13 minors):
        // a non-string stack vetoes; non-frame lines must be
        // absence-shaped (an optional Error/AggregateError/
        // NotFoundError prefix is the error name, not prose) and
        // frame lines are vocabulary-scanned with node:internal
        // location paths stripped — "at tenant mismatch (...)" or
        // "at wrongOrg (...)" is laundering, not a location. A
        // stack accessor is read ONLY when it is the genuine V8
        // Error stack accessor on an Error instance (reading it
        // materializes V8's lazy stack, which is how a stack set
        // through the V8 setter is judged); a plain-object or
        // custom stack getter is never invoked, so judging cannot
        // mutate the judged graph through it — it vetoes unjudged.
        let stack;
        if (descriptor.get || descriptor.set) {
          if (!(node instanceof Error)
              || descriptor.get !== V8_STACK_GETTER
              || descriptor.set !== V8_STACK_SETTER) return false;
          stack = node[key];
        } else stack = descriptor.value;
        if (typeof stack !== "string" || stack.length > 32_768) {
          return false;
        }
        for (const line of stack.split("\n")) {
          if (/^\s+at\s/.test(line)) {
            const judged = line.replaceAll("node:internal", "")
              .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
              .toLowerCase().replace(/[^a-z0-9]+/g, " ");
            if (FOREIGN.test(judged) || STACK_SYNONYMS.test(judged)) {
              return false;
            }
          } else {
            const text = line.trim()
              .replace(/^(Error|AggregateError|NotFoundError):\s*/, "");
            if (text === "" || text === "Error"
                || text === "AggregateError"
                || text === "NotFoundError") continue;
            if (!ABSENCE.has(text.toLowerCase())
                && !absenceProseOk(text)) return false;
          }
        }
        continue;
      }
      if (descriptor.get || descriptor.set) return false;
      const isIndex = Array.isArray(node) && /^\d+$/.test(key);
      if (!isIndex && (key.length > 256 || !ALLOWED_KEYS.has(key))) {
        return false; // unknown key: default-deny, whatever it carries
      }
      if (!judgeValue(descriptor.value, isIndex ? keyContext : key,
          depth + 1)) return false;
    }
    return true;
  };
  const walk = (node, depth, keyContext = null) => {
    if (depth > MAX_DEPTH) return false;
    // A Proxy's ownKeys/getPrototypeOf/getOwnPropertyDescriptor
    // traps can hide carriers from every enumeration below; it is
    // unjudgeable evidence wherever it appears (round 13 minor).
    if (types.isProxy(node)) return false;
    // A Proxy prototype traps through instanceof/enumeration
    // (round 14 audit: Object.create(proxy) read as absence with
    // 10 trap calls); walk the chain by getPrototypeOf only,
    // stopping at the Proxy itself without invoking it.
    for (let proto = Object.getPrototypeOf(node); proto;
         proto = Object.getPrototypeOf(proto)) {
      if (types.isProxy(proto)) return false;
    }
    if (visiting.has(node)) return true; // true cycle on this path
    visiting.add(node);
    try {
      nodes += 1;
      if (nodes > MAX_NODES) return false;
      if (node instanceof Map || node instanceof Set) {
        if (node.size > MAX_ENTRIES) return false;
        for (const entry of node.entries()) {
          if (!countEntry()) return false;
          if (node instanceof Map) {
            const [entryKey, entryValue] = entry;
            if (typeof entryKey === "string") {
              if (entryKey.length > 256 || !ALLOWED_KEYS.has(entryKey)) {
                return false;
              }
              if (!judgeValue(entryValue, entryKey, depth + 1)) return false;
            } else if (entryKey && typeof entryKey === "object") {
              if (!walk(entryKey, depth + 1, keyContext)) return false;
              if (!judgeValue(entryValue, keyContext, depth + 1)) return false;
            } else return false; // numeric/symbol/function map key
          } else if (!judgeValue(entry[1], keyContext, depth + 1)) {
            return false;
          }
        }
        return walkOwnProperties(node, depth, keyContext);
      }
      const proto = Object.getPrototypeOf(node);
      const plainOrError = proto === Object.prototype || proto === null
        || proto === Array.prototype || node instanceof Error;
      if (!plainOrError && !Array.isArray(node)
          && Object.getOwnPropertyNames(node).length === 0
          && !(node instanceof Date) && !(node instanceof RegExp)) {
        return false; // exotic container with invisible carriers
      }
      // Inherited carriers: any non-standard data/accessor/symbol
      // carrier on a custom prototype is unjudgeable evidence, however
      // it is enumerated. Methods and the class name are not carriers.
      let ancestor = proto;
      while (ancestor && ancestor !== Object.prototype
             && ancestor !== Error.prototype
             && ancestor !== Array.prototype) {
        if (Object.getOwnPropertySymbols(ancestor).length > 0) return false;
        for (const key of Object.getOwnPropertyNames(ancestor)) {
          const descriptor = Object.getOwnPropertyDescriptor(ancestor, key);
          if (!descriptor) continue;
          if (key === "constructor") {
            // Constructor name is judged vocabulary (round 14
            // P2-4): TenantMismatchError/ForbiddenError instances
            // read name "Error" and passed beside a 404 because
            // the constructor was skipped. Only the shape-probed
            // error/container classes pass; NotFoundError is the
            // pinned legit SDK absence class. The name is read by
            // descriptor, never through a getter.
            if (descriptor.get || descriptor.set
                || typeof descriptor.value !== "function") return false;
            const nameDescriptor = Object.getOwnPropertyDescriptor(
              descriptor.value, "name");
            const constructorName = nameDescriptor
              && !nameDescriptor.get && !nameDescriptor.set
              ? nameDescriptor.value : null;
            if (!["Object", "Array", "Map", "Set", "Error",
                  "AggregateError", "NotFoundError"]
                .includes(constructorName)) return false;
            continue;
          }
          if (descriptor.get || descriptor.set) return false;
          if (typeof descriptor.value === "function") continue;
          if (key === "name" && typeof descriptor.value === "string"
              && stringOk(descriptor.value, "name")) continue;
          // Standard Error/AggregateError prototype message.
          if (key === "message" && descriptor.value === "") continue;
          return false;
        }
        ancestor = Object.getPrototypeOf(ancestor);
      }
      return walkOwnProperties(node, depth, keyContext);
    } finally {
      visiting.delete(node);
    }
  };
  try {
    return walk(error, 0) && statusProof > 0;
  } catch {
    return false; // throwing getter etc: unjudgeable, never absence
  }
};
