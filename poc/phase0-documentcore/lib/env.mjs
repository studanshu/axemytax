// Shared script plumbing: credentials, SDK loading via
// DOCUMENT_CORE_SDK_PATH (default: sibling document-core dist), state paths,
// and the environment-confusion guard (asserted before any mutation).
// Credentials come from environment variables, or from a credentials file
// whose PATH is in DOCUMENT_CORE_CREDENTIALS_FILE (values are read inside
// this process only — never argv, never printed, never eval'd into a shell).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertStagingEnvironment, boundedInt } from "./core.mjs";

export const pocDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const stateDir = process.env.PHASE0_STATE_DIR ?? path.join(pocDir, ".local");
export const stateFile = path.join(stateDir, "state.json");
export const seed = process.env.PHASE0_FIXTURE_SEED ?? "phase0-001";
// Logical-operation identity for a fresh starter run. Intentional new
// processing = new sequence (and/or partner generation); a retry of the
// same logical operation reuses the persisted intent, never new values.
export const configVersion = boundedInt(process.env.PHASE0_CONFIG_VERSION, { fallback: 1, min: 1, max: 99, name: "PHASE0_CONFIG_VERSION" });
export const generation = boundedInt(process.env.PHASE0_GENERATION, { fallback: 1, min: 1, max: 9999, name: "PHASE0_GENERATION" });
export const sequence = boundedInt(process.env.PHASE0_SEQUENCE, { fallback: 1, min: 1, max: 9999, name: "PHASE0_SEQUENCE" });

function credentials() {
  const fromEnv = {
    baseUrl: process.env.DOCUMENT_CORE_BASE_URL,
    orgAdminApiKey: process.env.DOCUMENT_CORE_ORG_ADMIN_API_KEY,
    consumerApiKey: process.env.DOCUMENT_CORE_CONSUMER_API_KEY,
    orgId: process.env.DOCUMENT_CORE_ORG_ID,
  };
  if (fromEnv.baseUrl && fromEnv.orgAdminApiKey && fromEnv.consumerApiKey) return fromEnv;
  const file = process.env.DOCUMENT_CORE_CREDENTIALS_FILE;
  if (file) {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return {
      baseUrl: fromEnv.baseUrl ?? parsed.apiBaseUrl,
      orgAdminApiKey: fromEnv.orgAdminApiKey ?? parsed.orgAdminApiKey,
      consumerApiKey: fromEnv.consumerApiKey ?? parsed.apiKey,
      orgId: fromEnv.orgId ?? parsed.orgId,
    };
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

export async function clients() {
  const { sdk, sdkPath, sdkVersion } = await loadSdk();
  const creds = credentials();
  const override = process.env.PHASE0_ALLOW_NON_STAGING === "1";
  // Fail closed on environment confusion before any mutation: base URL +
  // SDK version first, then the ACTUAL authenticated organization read
  // back from the server under the org-admin credential (never the
  // optionally-supplied env/credentials-file orgId, which is only a
  // cross-check when present).
  assertStagingEnvironment({ baseUrl: creds.baseUrl, sdkVersion, override });
  const config = new sdk.ConfigurationClient({ baseUrl: creds.baseUrl, credential: sdk.orgAdminApiKey(creds.orgAdminApiKey) });
  const consumer = new sdk.ConsumerClient({ baseUrl: creds.baseUrl, credential: sdk.consumerApiKey(creds.consumerApiKey) });
  const workspace = await config.workspace();
  const authenticatedOrgId = workspace?.organizationId;
  if (!authenticatedOrgId) throw new Error("environment guard: authenticated organization could not be read from workspace; failing closed");
  assertStagingEnvironment({ baseUrl: creds.baseUrl, sdkVersion, orgId: authenticatedOrgId, override });
  if (creds.orgId && creds.orgId !== authenticatedOrgId && !override) {
    throw new Error(`environment guard: configured org ${creds.orgId} != authenticated org ${authenticatedOrgId}; failing closed`);
  }
  return { sdk, sdkPath, sdkVersion, baseUrl: creds.baseUrl, orgId: authenticatedOrgId, authenticatedOrgId, config, consumer };
}

export const isNotFound = (error) => error?.status === 404 || error?.statusCode === 404 || error?.code === "not_found" || error?.code === "tenant_mismatch";
