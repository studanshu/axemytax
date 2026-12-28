// Shared script plumbing: credentials, SDK loading via
// DOCUMENT_CORE_SDK_PATH (default: sibling document-core dist), state paths,
// and the environment-confusion guard (asserted before any mutation).
// Credentials come from environment variables, or from a credentials file
// whose PATH is in DOCUMENT_CORE_CREDENTIALS_FILE (values are read inside
// this process only — never argv, never printed, never eval'd into a shell).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertStagingEnvironment, boundedInt, isNonEmptyString, isPlainObject, isValidSeed, presentEqual } from "./core.mjs";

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
    // published; a different/absent identity proves nothing about the
    // credential and falls through to the document-list proof.
    if (presentEqual(type?.id, "pan") && presentEqual(type?.version, 1)
        && type?.status === "published" && isNonEmptyString(type?.orgId)) return type.orgId;
  } catch (error) { if (!isNotFound(error)) throw error; }
  const page = await consumer.documents.list({ limit: 5 }, { timeoutMs: REQUEST_TIMEOUT_MS });
  const items = Array.isArray(page?.items) ? page.items : [];
  // Every listed document must carry the same org stamp; picking the
  // first stamped document while others are unstamped/different would
  // agree by absence.
  if (items.length === 0 || items.some((doc) => !isNonEmptyString(doc?.orgId))) {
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
  if (!error || typeof error !== "object") return false;
  // 404 AND code-compatible (round 5 P2-6), with EVERY present carrier
  // agreeing (rounds 6-7 P2-5), including NESTED carriers (round 8
  // P2-2: response.data.code / error.code tenant_mismatch and
  // cause.status 403 all read as plain not-found because only the
  // top level and response.* were judged). The walk is bounded
  // (depth/node caps, cycle-safe) over the carrier containers SDK
  // errors actually nest identity in; exceeding the bound is
  // unjudgeable evidence, never absence. A present container that is
  // null/corrupt is conflicting evidence, not absence.
  const CONTAINERS = ["response", "data", "error", "errors", "cause",
    "body", "details", "payload", "result", "innerError",
    "originalError", "sourceError"];
  const MAX_DEPTH = 6;
  const MAX_NODES = 64;
  let statusCarriers = 0;
  let nodes = 0;
  const seen = new Set();
  const walk = (node, depth) => {
    if (depth > MAX_DEPTH) return false;
    if (typeof node === "string") {
      // A bare error string is a code carrier: only not-found agrees.
      return ["not_found", "not-found"].includes(node);
    }
    if (!node || typeof node !== "object") return false;
    if (seen.has(node)) return true; // cycle: already judged this node
    seen.add(node);
    nodes += 1;
    if (nodes > MAX_NODES) return false;
    if (Array.isArray(node)) return node.every((item) => walk(item, depth));
    for (const field of ["code", "errorCode"]) {
      if (Object.hasOwn(node, field) && node[field] !== "not_found") return false;
    }
    if (Object.hasOwn(node, "type")
        && !["not_found", "not-found", "NotFoundError"].includes(node.type)) {
      return false;
    }
    for (const field of ["status", "statusCode", "httpStatus"]) {
      if (!Object.hasOwn(node, field)) continue;
      if (node[field] !== 404) return false;
      statusCarriers += 1;
    }
    for (const field of CONTAINERS) {
      if (!Object.hasOwn(node, field)) continue;
      if (!walk(node[field], depth + 1)) return false;
    }
    return true;
  };
  return walk(error, 0) && statusCarriers > 0;
};
