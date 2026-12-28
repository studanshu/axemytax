#!/usr/bin/env node
// Resume a started POC run from persisted local state (separate process
// from run-poc.mjs — the browser-close/restart analogue for the POC; the
// production equivalent is Firestore + Cloud Tasks, unexercised here).
// Bounded polling, Retry-After honored, single-resumer lock, outcome-unknown
// never escapes under a fresh key. awaiting-agent -> instructs the manual
// poll loop (identification authored by an interactive agent acting as
// external AI worker from packet OCR text; unattended production agent
// operation undecided/unproven). awaiting-manual-review -> stop and surface.
import { atomicWriteJson, acquireLock, boundedInt, decideResume, readJson, reconcile } from "./lib/core.mjs";
import { clients, stateDir, stateFile } from "./lib/env.mjs";
import path from "node:path";

const MAX_ITERATIONS = boundedInt(process.env.PHASE0_MAX_POLLS, { fallback: 30, min: 1, max: 200, name: "PHASE0_MAX_POLLS" });
const MAX_WALL_MS = boundedInt(process.env.PHASE0_MAX_WALL_MS, { fallback: 5 * 60 * 1000, min: 10_000, max: 15 * 60 * 1000, name: "PHASE0_MAX_WALL_MS" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Exit extends Error { constructor(code){ super(`exit ${code}`); this.code=code; } }
const lock = acquireLock(path.join(stateDir, "resume.lock"));
if (!lock.acquired) { console.error("phase0: another resumer holds the lock; exiting (concurrent resumers fail closed)"); process.exit(4); }
if (lock.stolen) console.error("phase0: stole stale resume lock (previous holder presumed crashed)");

try {
  const state = readJson(stateFile);
  if (!state?.intent) { console.error("phase0: no persisted intent; run run-poc.mjs first"); throw new Exit(2); }
  const { consumer } = await clients();
  const deadline = Date.now() + MAX_WALL_MS;
  let delayMs = 2000;

  for (let iteration = 0; iteration <= MAX_ITERATIONS; iteration += 1) {
    lock.heartbeat();
    let status = state.receipts?.lastStatus ?? null;
    if (state.receipts?.runId && !state.appliedMarker) {
      try {
        const envelope = await consumer.fullProcessing.status(state.receipts.runId, { timeoutMs: 30_000 });
        status = envelope.status;
        state.receipts.lastStatus = status;
        atomicWriteJson(stateFile, state);
      } catch (error) {
        const retryAfterMs = Number(error?.retryAfterMs ?? (error?.headers?.["retry-after"] ? Number(error.headers["retry-after"]) * 1000 : 0));
        if (error?.status === 429 || retryAfterMs > 0) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) { console.error("phase0: wall-clock bound reached during 429 backoff; state persisted, resume later"); throw new Exit(9); }
          await sleep(Math.min(Math.max(retryAfterMs, delayMs), 60_000, remaining));
          continue;
        }
        throw error;
      }
    }
    const decision = decideResume(state, status);
    console.log(JSON.stringify({ iteration, status, decision: decision.action }));

    if (decision.action === "already-applied") { console.log("phase0: result already applied (applied-marker present); duplicate delivery is a no-op"); break; }
    if (decision.action === "outcome-unknown-upload") {
      // Lookup by externalRef, never re-upload under a fresh key.
      let found = null;
      for await (const doc of consumer.documents.iterate({ limit: 50 }, { timeoutMs: 30_000 })) {
        if (doc.externalRef?.type === state.intent.externalRef.type && doc.externalRef?.id === state.intent.externalRef.id) { found = doc; break; }
      }
      if (!found) { console.error("phase0: outcome-unknown upload not found by externalRef; stop for manual reconciliation (do NOT mint a fresh key)"); throw new Exit(5); }
      state.receipts.documentId = found.id; atomicWriteJson(stateFile, state); continue;
    }
    if (decision.action === "outcome-unknown-start") {
      console.error("phase0: start outcome unknown; replaying start with the SAME deterministic idempotency key (server replays stored acceptance)");
      const { CONFIG_IDS, PINNED } = await import("./lib/core.mjs");
      const started = await consumer.fullProcessing.start(state.receipts.documentId, {
        declaredDocumentTypeId: PINNED.documentTypeId, mappingProfileId: CONFIG_IDS.mappingProfileId,
        mappingProfileVersion: PINNED.mappingProfileVersion, processingPolicyId: CONFIG_IDS.processingPolicyId,
        processingPolicyVersion: PINNED.processingPolicyVersion,
      }, { idempotencyKey: state.intent.keys.start });
      state.receipts.runId = started.fullProcessingRunId ?? started.pipelineRunId;
      state.receipts.startReplayed = true; atomicWriteJson(stateFile, state); continue;
    }
    if (decision.action === "manual-poll") {
      console.log([
        "phase0: run is awaiting-agent. Manual poll loop (bounded):",
        "  node ~/workspace/document-core-agent/poll.mjs status",
        "  node ~/workspace/document-core-agent/poll.mjs claim --limit 1 > .local/claim.json",
        "  Author identification ONLY from packet.input.extractedText (not fixture memory);",
        "  node complete-identification.mjs   # validates evidence binding, then completes via poll.mjs",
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
      atomicWriteJson(stateFile, state);
      // Evidence summary: field actions + conflict kinds only, no raw values.
      console.log(JSON.stringify({
        outcome: first.outcome, changes: first.changes,
        conflicts: first.conflictsAdded.map(({ field, kind }) => ({ field, kind })),
        duplicateDeliveryOutcome: duplicate.outcome,
        partnerFieldSources: Object.fromEntries(Object.entries(state.application.partners[0].fields).map(([k, v]) => [k, { source: v.source, revision: v.revision, hasValue: v.value !== null }])),
      }, null, 2));
      break;
    }
    if (Date.now() > deadline) { console.error("phase0: wall-clock bound reached; state persisted, resume later"); throw new Exit(9); }
    await sleep(delayMs); delayMs = Math.min(delayMs * 1.5, 15000);
  }
} catch (error) {
  if (error instanceof Exit) process.exitCode = error.code; else throw error;
} finally { lock.release(); }
