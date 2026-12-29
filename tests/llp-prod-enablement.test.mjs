import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  isLlpApplicationPath,
  llpDraftPath,
  resolveLlpEnablement,
} from "../src/api/llpStaging.ts";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const readJson = (path) => JSON.parse(read(path));

test("flag matrix: off by default, staging unchanged, prod env-gated", () => {
  // Default build (no env): route off, marketing scripts on.
  assert.deepEqual(resolveLlpEnablement(undefined, undefined), {
    stagingEnabled: false,
    applicationEnabled: false,
    marketingScriptsEnabled: true,
  });
  // Production enablement: route on, marketing scripts stay on.
  assert.deepEqual(resolveLlpEnablement(undefined, "true"), {
    stagingEnabled: false,
    applicationEnabled: true,
    marketingScriptsEnabled: true,
  });
  assert.deepEqual(resolveLlpEnablement("false", "true"), {
    stagingEnabled: false,
    applicationEnabled: true,
    marketingScriptsEnabled: true,
  });
  // Staging: route on, marketing scripts off sitewide (unchanged).
  assert.deepEqual(resolveLlpEnablement("true", undefined), {
    stagingEnabled: true,
    applicationEnabled: true,
    marketingScriptsEnabled: false,
  });
  assert.deepEqual(resolveLlpEnablement("true", "true"), {
    stagingEnabled: true,
    applicationEnabled: true,
    marketingScriptsEnabled: false,
  });
  // Only the exact string "true" enables anything (rollback = unset/false).
  for (const junk of ["", "1", "TRUE", "yes", "false"]) {
    assert.equal(resolveLlpEnablement(junk, junk).applicationEnabled, false, junk);
  }
});

test("LLP route path matching is exact", () => {
  assert.equal(llpDraftPath, "/llp-application");
  assert.equal(isLlpApplicationPath("/llp-application"), true);
  assert.equal(isLlpApplicationPath("/llp-application/"), true);
  assert.equal(isLlpApplicationPath("/"), false);
  assert.equal(isLlpApplicationPath("/llp-application-extra"), false);
  assert.equal(isLlpApplicationPath("/about"), false);
});

test("vercel.json keeps previews off and rewrites /api to the staging API", () => {
  const prod = readJson("vercel.json");
  const staging = readJson("vercel.staging.json");
  assert.deepEqual(prod.git, { deploymentEnabled: { "**": false, main: true } });
  const prodApi = prod.rewrites.find((r) => r.source === "/api/:path*");
  const stagingApi = staging.rewrites.find((r) => r.source === "/api/:path*");
  assert.ok(prodApi, "prod /api rewrite present");
  assert.equal(prodApi.destination, stagingApi.destination);
  // Direct load / bookmark of the SPA route, mirroring staging.
  assert.deepEqual(
    prod.rewrites.find((r) => r.source === "/llp-application"),
    { source: "/llp-application", destination: "/index.html" }
  );
  const robots = prod.headers.find((h) => h.source === "/llp-application");
  assert.deepEqual(robots.headers, [
    { key: "X-Robots-Tag", value: "noindex, nofollow" },
  ]);
});

test("build script never force-disables the prod flag", () => {
  const pkg = readJson("package.json");
  assert.ok(!pkg.scripts.build.includes("REACT_APP_LLP_APPLICATION"));
  // The default/prod build still forces staging mode off, so a stray
  // staging env var can never kill GA/icons on axemytax.in; staging is
  // built only through vercel.staging.json's preview command.
  assert.ok(pkg.scripts.build.includes("REACT_APP_LLP_STAGING=false"));
  const staging = readJson("vercel.staging.json");
  assert.ok(staging.buildCommand.includes("REACT_APP_LLP_STAGING=true"));
  assert.ok(staging.buildCommand.includes('"$VERCEL_ENV" = preview'));
});

test("route, nav and footer gate on application enablement, not staging", () => {
  for (const file of ["src/routes.tsx", "src/routeDict.ts", "src/footer.routes.tsx"]) {
    const source = read(file);
    assert.ok(source.includes("llpApplicationEnabled"), file);
    assert.ok(!source.includes("llpStagingEnabled"), file);
  }
});

test("marketing scripts gate on staging only, so prod keeps GA and icons", () => {
  const app = read("src/App.js");
  assert.ok(app.includes("trackingId={llpStagingEnabled ? undefined :"));
  assert.ok(app.includes("{llpStagingEnabled ? <AppRoutes /> : ("));
  assert.ok(!app.includes("llpApplicationEnabled"));
  const entry = read("src/index.tsx");
  assert.ok(entry.includes("if (!llpStagingEnabled)"));
  assert.ok(entry.includes("kit.fontawesome.com"));
});

test("analytics is suppressed on the LLP route", () => {
  const provider = read("src/providers/AnalyticsProvider.tsx");
  assert.ok(provider.includes("isLlpApplicationPath(pathname)"));
  assert.ok(provider.includes("ga-disable-${trackingId}"));
  // trackEvent/trackPageView/setUserId/setUserProperties all guard.
  assert.ok(provider.split("if (isSuppressedNow())").length - 1 >= 4);
  const tracking = read("src/providers/EventTrackingProvider.tsx");
  assert.ok(tracking.includes("if (isLlpApplicationPath(location.pathname))"));
});

test("LLP copy carries no staging wording", () => {
  const copy = read("src/assets/data/LLPApplication/staging.ts");
  assert.ok(!/staging/i.test(copy));
  assert.ok(copy.includes("create or reopen a draft"));
});
