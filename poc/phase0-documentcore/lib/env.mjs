// Shared script plumbing: credentials, SDK loading via
// DOCUMENT_CORE_SDK_PATH (default: sibling document-core dist), state paths,
// and the environment-confusion guard (asserted before any mutation).
// Credentials come from environment variables, or from a credentials file
// whose PATH is in DOCUMENT_CORE_CREDENTIALS_FILE (values are read inside
// this process only — never argv, never printed, never eval'd into a shell).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
export const isNotFound = (error) => {
  if (!error || typeof error !== "object" || Array.isArray(error)
      || error instanceof Map || error instanceof Set) return false;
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
  // absence because only values were judged. Every object/array/Map
  // key name is checked against the same foreign vocabulary (plus
  // polarity keys: found/exists/available/success true, or
  // missing/absent false, contradict absence). Status proof is an
  // EXACT carrier set (status/statusCode/status_code/httpStatus/
  // httpStatusCode/http_status/http_status_code): statusId/
  // statusAt/statusText/fooStatus/statusFoo/responseStatus 404
  // never proves and vetoes beside a proof, numeric and string
  // forms coherent (responseStatus numeric previously proved while
  // the string vetoed via the container rule). Minors: prose is
  // only a message/detail/details/title/statusText vocabulary,
  // foreign prose vocabulary includes payment/insufficient/billing,
  // and a prose mention of a non-404 status code vetoes (generic
  // prose beside an exact proof is a conscious accept — human text,
  // not a carrier); total ENTRIES (scalar properties, Map/Set
  // entries, array elements) are bounded whole-graph, not only
  // containers, and scalar/key text length is bounded; stack is
  // judged, not skipped (non-string stack vetoes; non-frame stack
  // lines are foreign-scanned, frame lines carry paths like
  // node:internal, not semantics — plain-object stack laundering
  // closed). Conscious fail-closed, disclosed: full axios errors
  // (AxiosError name, ERR_BAD_REQUEST code, raw headers/config),
  // RFC 9457 problem details (type URI, instance) and raw header
  // maps (server/date/x-*) are not shape-probed shapes and are
  // thrown, never treated as absence, until a probe evidences them.
  if (prototypePollutionErrors("error").length > 0) return false;
  const FOREIGN = /tenant|mismatch|forbidden|unauthor|permission|denied|conflict|validation|rate.?limit|too.?many|unavailable|bad.?request|unprocessable|internal|another\s+(org|organization)|cross.?org|other.?org|foreign|lease.?lost|stale|expired|archived|already.?exists|duplicate|quota|gone|exceeded|throttl|payment|insufficient|billing|unauthenticated|invalid|deleted|revoked/i;
  const ABSENCE = new Set(["not_found", "not-found", "notfound",
    "notfounderror", "not found"]);
  const CARRIER_SEGMENTS = new Set(["code", "type", "reason", "kind",
    "detail", "details", "title", "status", "error", "errors", "outcome",
    "classification"]);
  const SCALAR_CARRIER_SEGMENTS = new Set(["code", "type", "reason",
    "kind", "title", "status", "outcome", "classification"]);
  const CONTAINER_SEGMENTS = new Set(["meta", "context", "extra", "info",
    "detail", "details", "data", "body", "payload", "result", "response",
    "cause", "error", "errors", "headers", "items"]);
  // Containers that may also carry a string (problem-detail style);
  // every other container carrying a scalar is not a container.
  const STRING_CONTAINER_SEGMENTS = new Set(["detail", "details",
    "error", "errors"]);
  const segments = (key) => (typeof key === "string" ? key : "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const hasSegment = (key, set) => segments(key)
    .some((segment) => set.has(segment));
  const isCarrierKey = (key) => hasSegment(key, CARRIER_SEGMENTS);
  const isContainerKey = (key) => hasSegment(key, CONTAINER_SEGMENTS);
  // Exact status carrier set (round 12): a key merely CONTAINING a
  // status segment (statusId, fooStatus, responseStatus) is some
  // other carrier with its own vocabulary, never status proof.
  const STATUS_KEYS = new Set(["status", "statusCode", "status_code",
    "httpStatus", "httpStatusCode", "http_status", "http_status_code"]);
  const isStatusKey = (key) => STATUS_KEYS.has(key);
  const PROSE_KEYS = new Set(["message", "detail", "details", "title",
    "statusText"]);
  const PRESENCE_KEYS = new Set(["found", "exists", "present",
    "available", "ok", "success"]);
  const ABSENCE_KEYS = new Set(["missing", "absent"]);
  // A key NAME carrying foreign vocabulary vetoes whatever benign
  // value it carries; polarity keys veto on the contradicting
  // boolean. Applies to object/array-extra/Map keys alike.
  const keyVetoes = (key, value) => {
    if (typeof key !== "string" || key.length > 256) return true;
    if (FOREIGN.test(key)) return true;
    if (value === true && hasSegment(key, PRESENCE_KEYS)) return true;
    if (value === false && hasSegment(key, ABSENCE_KEYS)) return true;
    return false;
  };
  const isIdKey = (key) => {
    const parts = segments(key);
    return ["id", "uuid", "guid"].includes(parts[parts.length - 1]);
  };
  const isTimestampKey = (key) => {
    const parts = segments(key);
    return ["at", "date", "time", "timestamp"]
      .includes(parts[parts.length - 1]);
  };
  const isContentTypeKey = (key) => segments(key).join("") === "contenttype";
  const isScalarKey = (key) => hasSegment(key, SCALAR_CARRIER_SEGMENTS)
    || isIdKey(key) || isTimestampKey(key) || isContentTypeKey(key)
    || key === "name" || key === "method" || key === "url"
    || key === "href" || key === "link";
  let statusProof = 0;
  const stringOk = (value, key) => {
    if (FOREIGN.test(value)) return false;
    if (value === "404") {
      if (!isStatusKey(key)) return false;
      statusProof += 1;
      return true;
    }
    if (/^\d+$/.test(value)) return false; // numeric code anywhere else
    if (ABSENCE.has(value.toLowerCase())) return true; // exact only
    if (value === "") return key === "message";
    if (key === "name") return value === "Error";
    if (isContentTypeKey(key)) {
      return /^[\w.+-]+\/[\w.+-]+(;\s*[\w-]+=[\w.+-]+)?$/.test(value);
    }
    if (isIdKey(key)) return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value);
    if (isTimestampKey(key)) {
      return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/
        .test(value);
    }
    if (key === "method") {
      return ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]
        .includes(value);
    }
    if (key === "url" || key === "href" || key === "link") {
      return /^https?:\/\/\S+$/.test(value);
    }
    // Prose (a human message/detail) is not a code, but only under
    // a prose key (round 12): multi-word text under any other key
    // is unjudged carrier text. A single token is code-shaped and
    // unknown single tokens veto wherever they appear, slash/at
    // forms included (no exemption). A prose mention of a non-404
    // status code is incoherent with the proof and vetoes.
    return PROSE_KEYS.has(key) && /\s/.test(value.trim())
      && !/[_/@]/.test(value) && !/\b(?!404\b)\d{3}\b/.test(value);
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
      if (isContainerKey(key)
          && !hasSegment(key, STRING_CONTAINER_SEGMENTS)) return false;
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
      return !isCarrierKey(key) && !isContainerKey(key);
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
        // Judged, not skipped (round 12 minor): a non-string stack
        // or foreign vocabulary on a non-frame line vetoes, on a
        // plain object exactly as on an Error. Frame lines carry
        // paths (node:internal/...), not error semantics. A V8
        // Error stack is an accessor until first read, so the value
        // is read (materializing it) and judged; a throwing stack
        // getter is caught by the outer guard and vetoes.
        const stack = descriptor.get || descriptor.set
          ? node[key] : descriptor.value;
        if (typeof stack !== "string" || stack.length > 32_768) {
          return false;
        }
        const judged = stack.split("\n")
          .filter((line) => !/^\s+at\s/.test(line)).join("\n");
        if (FOREIGN.test(judged)) return false;
        continue;
      }
      if (descriptor.get || descriptor.set) return false;
      const isIndex = Array.isArray(node) && /^\d+$/.test(key);
      if (!isIndex && keyVetoes(key, descriptor.value)) return false;
      if (!judgeValue(descriptor.value, isIndex ? keyContext : key,
          depth + 1)) return false;
    }
    return true;
  };
  const walk = (node, depth, keyContext = null) => {
    if (depth > MAX_DEPTH) return false;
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
              if (keyVetoes(entryKey, entryValue)) return false;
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
          if (key === "constructor") continue;
          const descriptor = Object.getOwnPropertyDescriptor(ancestor, key);
          if (!descriptor) continue;
          if (descriptor.get || descriptor.set) return false;
          if (typeof descriptor.value === "function") continue;
          if (key === "name" && typeof descriptor.value === "string"
              && stringOk(descriptor.value, "name")) continue;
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
