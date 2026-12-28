#!/usr/bin/env node
// Resume a started POC run from persisted local state (separate process
// from run-poc.mjs — the browser-close/restart analogue for the POC; the
// production equivalent is Firestore + Cloud Tasks, unexercised here).
// Bounded polling with an explicit non-success exhaustion outcome,
// Retry-After honored, ONE common state lock shared with starter/cleanup,
// outcome-unknown recovery retention-aware (24h idempotency horizon:
// same-key replay inside it, lookup/reconcile before any mutation after
// it, never blind resubmission, never a fresh key). awaiting-agent ->
// manual poll loop (interactive agent as external AI worker; unattended
// production agent operation undecided/unproven). awaiting-manual-review
// -> stop and surface.
import { atomicWriteJson, acquireLock, boundedInt, CONFIG_IDS, decideResume, readJson, reconcile, selectExternalRefMatch, stateLockPath } from "./lib/core.mjs";
import { clients, stateDir, stateFile } from "./lib/env.mjs";

const MAX_ITERATIONS = boundedInt(process.env.PHASE0_MAX_POLLS, { fallback: 30, min: 1, max: 200, name: "PHASE0_MAX_POLLS" });
const MAX_WALL_MS = boundedInt(process.env.PHASE0_MAX_WALL_MS, { fallback: 5 * 60 * 1000, min: 10_000, max: 15 * 60 * 1000, name: "PHASE0_MAX_WALL_MS" });
const MAX_SCAN = 10_000; // bounded externalRef recovery scan
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Exit extends Error { constructor(code){ super(`exit ${code}`); this.code=code; } }
const lock = acquireLock(stateLockPath(stateDir));
if (!lock.acquired) { console.error("phase0: common state lock held by another starter/resumer/cleanup; exiting (concurrent writers fail closed)"); process.exit(4); }
if (lock.stolen) console.error("phase0: stole stale state lock (previous holder presumed crashed)");

try {
  const state = readJson(stateFile);
  if (!state?.intent) { console.error("phase0: no persisted intent; run run-poc.mjs first"); throw new Exit(2); }
  const { consumer, authenticatedOrgId } = await clients();
  if (state.intent.orgId && state.intent.orgId !== authenticatedOrgId) {
    console.error("phase0: authenticated org does not match persisted intent org; failing closed");
    throw new Exit(11);
  }
  const deadline = Date.now() + MAX_WALL_MS;
  let delayMs = 2000;
  let exhausted = true;

  const lookupByExternalRef = async () => {
    const found = [];
    let scanned = 0;
    for await (const doc of consumer.documents.iterate({ limit: 50 }, { timeoutMs: 30_000 })) {
      scanned += 1;
      if (scanned > MAX_SCAN) { console.error("phase0: externalRef recovery scan bound reached; stop for manual reconciliation"); throw new Exit(5); }
      if (doc.externalRef?.type === state.intent.externalRef.type && doc.externalRef?.id === state.intent.externalRef.id && !doc.deletedAt) {
        found.push(doc);
        if (found.length > 1) break; // ambiguity established; stop scanning
      }
    }
    return selectExternalRefMatch(found, state.intent.externalRef);
  };

  for (let iteration = 0; iteration <= MAX_ITERATIONS; iteration += 1) {
    if (!lock.heartbeat()) { console.error("phase0: lock ownership lost; refusing to continue"); throw new Exit(12); }
    let status = state.receipts?.lastStatus ?? null;
    if (state.receipts?.runId && !state.appliedMarker) {
      try {
        const envelope = await consumer.fullProcessing.status(state.receipts.runId, { timeoutMs: 30_000 });
        status = envelope.status;
        state.receipts.lastStatus = status;
        lock.assertOwned();
        atomicWriteJson(stateFile, state);
      } catch (error) {
        const retryAfterMs = Number(error?.retryAfterMs ?? (error?.headers?.["retry-after"] ? Number(error.headers["retry-after"]) * 1000 : 0));
        if (error?.status === 429 || retryAfterMs > 0) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) { console.error(JSON.stringify({ outcome: "polling-exhausted", reason: "wall-clock during 429 backoff", status })); throw new Exit(9); }
          await sleep(Math.min(Math.max(retryAfterMs, delayMs), 60_000, remaining));
          continue;
        }
        throw error;
      }
    }
    const decision = decideResume(state, status);
    console.log(JSON.stringify({ iteration, status, decision: decision.action }));

    if (decision.action === "already-applied") { console.log("phase0: result already applied (applied-marker present); duplicate delivery is a no-op"); exhausted = false; break; }
    if (decision.action === "outcome-unknown-upload" || decision.action === "outcome-unknown-upload-expired") {
      // Lookup by externalRef (identity includes generation+sequence),
      // never re-upload. Multi-match fails closed; not-found stops for
      // manual reconciliation — especially after retention expiry, where
      // a resubmission could duplicate a committed upload.
      const selection = await lookupByExternalRef();
      if (selection.outcome === "ambiguous") {
        console.error(`phase0: externalRef matches ${selection.matches.length} documents; ambiguous identity, failing closed for manual reconciliation`);
        throw new Exit(5);
      }
      if (selection.outcome === "not-found") {
        console.error(`phase0: outcome-unknown upload not found by externalRef (${decision.action}); stop for manual reconciliation (do NOT resubmit)`);
        throw new Exit(5);
      }
      state.receipts.documentId = selection.document.id;
      state.receipts.recoveredByExternalRef = decision.action;
      lock.assertOwned();
      atomicWriteJson(stateFile, state);
      continue;
    }
    if (decision.action === "outcome-unknown-start") {
      console.error("phase0: start outcome unknown within idempotency retention; replaying start with the SAME deterministic idempotency key (server replays stored acceptance)");
      const pinned = state.intent.pinned;
      lock.assertOwned(); // fencing before external mutation
      const started = await consumer.fullProcessing.start(state.receipts.documentId, {
        declaredDocumentTypeId: pinned.documentTypeId, mappingProfileId: CONFIG_IDS.mappingProfileId,
        mappingProfileVersion: pinned.mappingProfileVersion, processingPolicyId: CONFIG_IDS.processingPolicyId,
        processingPolicyVersion: pinned.processingPolicyVersion,
      }, { idempotencyKey: state.intent.keys.start });
      state.receipts.runId = started.fullProcessingRunId ?? started.pipelineRunId;
      state.receipts.startReplayed = true;
      lock.assertOwned();
      atomicWriteJson(stateFile, state);
      continue;
    }
    if (decision.action === "outcome-unknown-start-expired") {
      // Retention expired: the same key may no longer dedupe, so replay
      // could start a second run. Reconcile from the document's existing
      // runs first; adopt only a uniquely identified run matching the
      // persisted pins, otherwise stop. Never blind resubmission.
      const runs = await consumer.documents.pipelineRuns(state.receipts.documentId, { timeoutMs: 30_000 });
      const pinned = state.intent.pinned;
      const candidates = (Array.isArray(runs) ? runs : []).filter((run) => {
        const eff = run.effectiveProcessing ?? run;
        return (eff.processingPolicyId === undefined || eff.processingPolicyId === CONFIG_IDS.processingPolicyId)
          && (eff.processingPolicyVersion === undefined || eff.processingPolicyVersion === pinned.processingPolicyVersion)
          && (eff.mappingProfileId === undefined || eff.mappingProfileId === CONFIG_IDS.mappingProfileId)
          && (eff.mappingProfileVersion === undefined || eff.mappingProfileVersion === pinned.mappingProfileVersion)
          && !["failed", "cancelled"].includes(run.status);
      });
      if (candidates.length !== 1) {
        console.error(`phase0: expired start outcome-unknown: ${candidates.length} candidate runs for document; stop for manual reconciliation (do NOT resubmit)`);
        throw new Exit(5);
      }
      state.receipts.runId = candidates[0].fullProcessingRunId ?? candidates[0].pipelineRunId ?? candidates[0].id;
      state.receipts.recoveredAfterRetentionExpiry = true;
      lock.assertOwned();
      atomicWriteJson(stateFile, state);
      continue;
    }
    if (decision.action === "manual-poll") {
      console.log([
        "phase0: run is awaiting-agent. Manual poll loop (bounded):",
        "  node ~/workspace/document-core-agent/poll.mjs status",
        "  node ~/workspace/document-core-agent/poll.mjs claim --limit 1 > .local/claim.json",
        "  Author identification ONLY from packet.input.extractedText (not fixture memory);",
        "  node complete-identification.mjs   # verifies org/document/run binding + evidence, then completes via poll.mjs",
        "Then re-run: node resume-poc.mjs",
      ].join("\n"));
      throw new Exit(3);
    }
    if (decision.action === "stop-manual-review") { console.error("phase0: awaiting-manual-review — stopping and surfacing; a human decision is required, do not poll through it"); throw new Exit(6); }
    if (decision.action === "stop-partial") { console.error("phase0: partial result — stopping and surfacing for human review; never auto-applied"); throw new Exit(10); }
    if (decision.action === "stop-terminal") { console.error(`phase0: run terminal (${status}); no retry under a fresh key`); throw new Exit(7); }
    if (decision.action === "fetch-result-reconcile") {
      const result = await consumer.fullProcessing.result(state.receipts.runId, { timeoutMs: 30_000 });
      const mappingOutput = result.mappingResult?.output ?? null;
      if (!mappingOutput) { console.error("phase0: complete but no mappingResult.output; surfacing envelope keys:", Object.keys(result)); throw new Exit(8); }
      const binding = { ...state.intent.binding, documentId: state.receipts.documentId, runId: state.receipts.runId };
      const first = reconcile(state.application, binding, mappingOutput);
      const duplicate = reconcile(first.application, binding, mappingOutput);
      state.application = first.application;
      state.appliedMarker = { runId: state.receipts.runId, at: new Date().toISOString(), outcome: first.outcome, duplicateOutcome: duplicate.outcome };
      state.receipts.mappingResultId = result.mappingResult?.id ?? null;
      state.receipts.finalStatus = result.status;
      lock.assertOwned();
      atomicWriteJson(stateFile, state);
      // Evidence summary: field actions + conflict kinds only, no raw values.
      console.log(JSON.stringify({
        outcome: first.outcome, changes: first.changes,
        conflicts: first.conflictsAdded.map(({ field, kind }) => ({ field, kind })),
        duplicateDeliveryOutcome: duplicate.outcome,
        partnerFieldSources: Object.fromEntries(Object.entries(state.application.partners[0].fields).map(([k, v]) => [k, { source: v.source, revision: v.revision, hasValue: v.value !== null }])),
        slotState: state.application.partners[0].slotState,
      }, null, 2));
      exhausted = false;
      break;
    }
    if (Date.now() > deadline) {
      console.error(JSON.stringify({ outcome: "polling-exhausted", reason: "wall-clock bound", status, iterations: iteration }));
      throw new Exit(9);
    }
    await sleep(delayMs); delayMs = Math.min(delayMs * 1.5, 15000);
  }
  if (exhausted) {
    // Explicit non-success: bounded polling ran out. State is persisted;
    // a later resume continues. Automation must not read this as success.
    console.error(JSON.stringify({ outcome: "polling-exhausted", reason: "iteration bound", maxIterations: MAX_ITERATIONS }));
    throw new Exit(9);
  }
} catch (error) {
  if (error instanceof Exit) process.exitCode = error.code; else throw error;
} finally { lock.release(); }
