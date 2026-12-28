// Shared script plumbing: env-only credentials, SDK loading via
// DOCUMENT_CORE_SDK_PATH (default: sibling document-core dist), state paths.
// Secrets are read from the environment only — never argv, never printed.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const pocDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const stateDir = process.env.PHASE0_STATE_DIR ?? path.join(pocDir, ".local");
export const stateFile = path.join(stateDir, "state.json");
export const seed = process.env.PHASE0_FIXTURE_SEED ?? "phase0-001";

export function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set in the environment (see README; never pass secrets as arguments)`);
  return value;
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
  const baseUrl = requireEnv("DOCUMENT_CORE_BASE_URL");
  const config = new sdk.ConfigurationClient({ baseUrl, credential: sdk.orgAdminApiKey(requireEnv("DOCUMENT_CORE_ORG_ADMIN_API_KEY")) });
  const consumer = new sdk.ConsumerClient({ baseUrl, credential: sdk.consumerApiKey(requireEnv("DOCUMENT_CORE_CONSUMER_API_KEY")) });
  return { sdk, sdkPath, sdkVersion, baseUrl, config, consumer };
}

export const isNotFound = (error) => error?.status === 404 || error?.statusCode === 404 || error?.code === "not_found" || error?.code === "tenant_mismatch";
export const fail = (message) => { console.error(`phase0: ${message}`); process.exitCode = 1; };
