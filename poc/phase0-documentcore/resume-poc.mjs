#!/usr/bin/env node
// Resume a started POC run from persisted local state (separate process
// from run-poc.mjs — the browser-close/restart analogue for the POC; the
// production equivalent is Firestore + Cloud Tasks, unexercised here).
// Bounded polling, Retry-After honored, single-resumer lock, outcome-unknown
// never escapes under a fresh key. awaiting-agent -> instructs the manual
// poll loop (identification authored by an interactive agent acting as
// external AI worker from packet OCR text; unattended production agent
// operation undecided/unproven). awaiting-manual-review -> stop and surface.
import { atomicWriteJson, acquireLock, decideResume, readJson, reconcile } from "./lib/core.mjs";
import { clients, stateDir, stateFile } from "./lib/env.mjs";
import path from "node:path";

const MAX_ITERATIONS = Number(process.env.PHASE0_MAX_POLLS ?? 30);
const MAX_WALL_MS = Number(process.env.PHASE0_MAX_WALL_MS ?? 5 * 60 * 1000);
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
    let status = state.receipts?.lastStatus ?? null;
    if (state.receipts?.runId && !state.appliedMarker) {
      try {
        const envelope = await consumer.fullProcessing.status(state.receipts.runId);
        status = envelope.status;
        state.receipts.lastStatus = status;
        atomicWriteJson(stateFile, state);
      } catch (error) {
        const retryAfter = Number(error?.headers?.["retry-after"] ?? error?.retryAfterSeconds ?? 0);
        if (error?.status === 429 || retryAfter > 0) { await sleep(Math.max(retryAfter * 1000, delayMs)); continue; }
        throw error;
      }
    }
    const decision = decideResume(state, status);
    console.log(JSON.stringify({ iteration, status, decision: decision.action }));

    if (decision.action === "already-applied") { console.log("phase0: result already applied (applied-marker present); duplicate delivery is a no-op"); break; }
    if (decision.action === "outcome-unknown-upload") {
      // Lookup by externalRef, never re-upload under a fresh key.
      const page = await consumer.documents.list({ limit: 50 });
      const found = (page.items ?? []).find((d) => d.externalRef?.id === state.intent.externalRef.id);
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
        "  validate evidence quotes as verbatim OCR substrings (lib/core.mjs validateIdentification);",
        "  node ~/workspace/document-core-agent/poll.mjs complete <taskId> --file .local/result.json",
        "Then re-run: node resume-poc.mjs",
      ].join("\n"));
      throw new Exit(3);
    }
    if (decision.action === "stop-manual-review") { console.error("phase0: awaiting-manual-review — stopping and surfacing; a human decision is required, do not poll through it"); throw new Exit(6); }
    if (decision.action === "stop-terminal") { console.error(`phase0: run terminal (${status}); no retry under a fresh key`); throw new Exit(7); }
    if (decision.action === "fetch-result-reconcile") {
      const result = await consumer.fullProcessing.result(state.receipts.runId);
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
