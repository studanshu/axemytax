export const llpDraftPath = "/llp-application";

/**
 * Flag matrix for the LLP application:
 * - staging (REACT_APP_LLP_STAGING=true): route on, marketing scripts
 *   (GA/EventTracking/FontAwesome) off sitewide. Unchanged legacy mode,
 *   built only by vercel.staging.json's preview build command.
 * - production (REACT_APP_LLP_APPLICATION=true): route on, marketing
 *   scripts on for the existing site; analytics is suppressed on the
 *   LLP route itself (see AnalyticsProvider/EventTrackingProvider).
 * - neither: route off (default build). Production enablement is
 *   env-gated so rollback is an env flip plus redeploy.
 */
export function resolveLlpEnablement(
  stagingValue: string | undefined,
  applicationValue: string | undefined
) {
  const stagingEnabled = stagingValue === "true";
  return {
    stagingEnabled,
    applicationEnabled: stagingEnabled || applicationValue === "true",
    marketingScriptsEnabled: !stagingEnabled,
  };
}

const enablement = resolveLlpEnablement(
  process.env.REACT_APP_LLP_STAGING,
  process.env.REACT_APP_LLP_APPLICATION
);

export const llpStagingEnabled = enablement.stagingEnabled;
export const llpApplicationEnabled = enablement.applicationEnabled;

export function isLlpApplicationPath(pathname: string): boolean {
  return pathname === llpDraftPath || pathname === `${llpDraftPath}/`;
}
