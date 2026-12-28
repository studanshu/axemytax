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
import { atomicWriteJson, acquireLock, boundedInt, canonical, CONFIG_IDS, decideResume, documentCarrierErrors, isNonEmptyString, pocStateErrors, presentEqual, readStateFile, reconcile, selectExpiredStartRun, selectExternalRefMatch, stateLockPath, verifyRunEnvelope, verifyStartAcceptance } from "./lib/core.mjs";
import { clients, REQUEST_TIMEOUT_MS, stateDir, stateFile } from "./lib/env.mjs";

const MAX_ITERATIONS = boundedInt(process.env.PHASE0_MAX_POLLS, { fallback: 30, min: 1, max: 200, name: "PHASE0_MAX_POLLS" });
const MAX_WALL_MS = boundedInt(process.env.PHASE0_MAX_WALL_MS, { fallback: 5 * 60 * 1000, min: 10_000, max: 15 * 60 * 1000, name: "PHASE0_MAX_WALL_MS" });
const MAX_SCAN = 10_000; // bounded externalRef recovery scan
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Exit extends Error { constructor(code){ super(`exit ${code}`); this.code=code; } }
const lock = acquireLock(stateLockPath(stateDir));
if (!lock.acquired) { console.error("phase0: common state lock held by another starter/resumer/cleanup; exiting (concurrent writers fail closed)"); process.exit(4); }
if (lock.stolen) console.error("phase0: stole stale state lock (previous holder presumed crashed)");
lock.startHeartbeat();

try {
  const { exists: stateExists, value: state } = readStateFile(stateFile);
  if (!stateExists) { console.error("phase0: no persisted intent; run run-poc.mjs first"); throw new Exit(2); }
  // Corrupt/partial persisted state fails closed before any network
  // call: absent externalRef/orgId/keys/pinned/binding never agree by
  // default and never crash mid-recovery.
  const stateErrors = pocStateErrors(state);
  if (stateErrors.length) {
    console.error(JSON.stringify({ outcome: "corrupt-state", stateErrors }, null, 2));
    throw new Exit(11);
  }
  const { consumer, authenticatedOrgId, baseUrl } = await clients();
  if (!presentEqual(state.intent.baseUrl, baseUrl)) {
    console.error("phase0: persisted intent baseUrl does not match the authenticated environment; failing closed");
    throw new Exit(11);
  }
  if (!presentEqual(state.intent.orgId, authenticatedOrgId)) {
    console.error("phase0: authenticated org does not match persisted intent org (or intent org absent); failing closed");
    throw new Exit(11);
  }
  const bindingCtx = { applicationId: state.intent.binding.applicationId,
    partnerId: state.intent.binding.partnerId, slot: state.intent.binding.slot };
  const deadline = Date.now() + MAX_WALL_MS;
  let delayMs = 2000;
  let exhausted = true;

  const lookupByExternalRef = async () => {
    const found = [];
    let blockers = 0;
    let scanned = 0;
    for await (const doc of consumer.documents.iterate({ limit: 50 }, { timeoutMs: 30_000 })) {
      scanned += 1;
      if (scanned > MAX_SCAN) { console.error("phase0: externalRef recovery scan bound reached; stop for manual reconciliation"); throw new Exit(5); }
      // Any document carrying this externalRef id is a candidate: a
      // deleted/conflicting/garbage second candidate blocks adoption
      // exactly like a second live match (round 6 P2-2 class).
      if (presentEqual(doc.externalRef?.id, state.intent.externalRef.id)) {
        // Full document coherence (round 7 P2-4): status deleted,
        // declared aadhaar, version 9, foreign tenant, externalRef
        // extra key — any incoherence blocks adoption, never adopts.
        const coherent = presentEqual(doc.externalRef?.type, state.intent.externalRef.type)
          && isNonEmptyString(doc.id)
          && (doc.deletedAt === undefined || doc.deletedAt === null)
          && documentCarrierErrors(doc, { expectedOrgId: authenticatedOrgId,
               pinned: state.intent.pinned, externalRef: state.intent.externalRef,
               requireOrgId: true,
               uploadIdempotencyKey: state.intent.keys.upload,
               ...bindingCtx }).length === 0;
        if (coherent) found.push(doc);
        else if (doc.deletedAt === undefined || doc.deletedAt === null) blockers += 1;
        if (found.length + blockers > 1) break; // ambiguity established; stop scanning
      }
    }
    if (blockers > 0) return { outcome: "ambiguous", matches: found };
    return selectExternalRefMatch(found, state.intent.externalRef,
      { expectedOrgId: authenticatedOrgId, pinned: state.intent.pinned,
        requireOrgId: true,
        uploadIdempotencyKey: state.intent.keys.upload, ...bindingCtx });
  };

  for (let iteration = 0; iteration <= MAX_ITERATIONS; iteration += 1) {
    if (!lock.heartbeat()) { console.error("phase0: lock ownership lost; refusing to continue"); throw new Exit(12); }
    let status = state.receipts?.lastStatus ?? null;
    if (state.receipts?.runId && !state.appliedMarker) {
      try {
        const envelope = await consumer.fullProcessing.status(state.receipts.runId, { timeoutMs: 30_000 });
        // Envelope identity bound to the persisted run/document/pins
        // (round 4 P1-3): another run's status must never drive this
        // state machine. Exit is not a retryable poll error.
        const envelopeCheck = verifyRunEnvelope(envelope, {
          runId: state.receipts.runId, documentId: state.receipts.documentId,
          pinned: state.intent.pinned, expectedOrgId: authenticatedOrgId, kind: "status",
          externalRef: state.intent.externalRef, ...bindingCtx,
        });
        if (!envelopeCheck.valid) {
          console.error(JSON.stringify({ outcome: "status-envelope-identity-unproven", errors: envelopeCheck.errors }));
          throw new Exit(11);
        }
        status = envelope.status;
        state.receipts.lastStatus = status;
        lock.assertOwned();
        atomicWriteJson(stateFile, state);
      } catch (error) {
        if (error instanceof Exit) throw error;
        const rawRetryAfter = error?.retryAfterMs ?? (error?.headers?.["retry-after"] ? Number(error.headers["retry-after"]) * 1000 : 0);
        // NaN Retry-After must not become a zero-delay busy loop.
        const retryAfterMs = Number.isFinite(rawRetryAfter) && rawRetryAfter > 0 ? rawRetryAfter : 0;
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

    if (decision.action === "corrupt-state" || decision.action === "stop-unknown-status") {
      console.error(JSON.stringify({ outcome: decision.action, status: decision.status ?? status, note: decision.note }));
      throw new Exit(11);
    }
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
      if (!presentEqual(selection.document.orgId, authenticatedOrgId)) {
        console.error("phase0: externalRef match carries no org stamp or a different org; failing closed for manual reconciliation");
        throw new Exit(5);
      }
      if ((Object.hasOwn(selection.document, "type")
            && !presentEqual(selection.document.type, state.intent.pinned.documentTypeId))
          || (Object.hasOwn(selection.document, "documentTypeId")
            && !presentEqual(selection.document.documentTypeId, state.intent.pinned.documentTypeId))) {
        console.error("phase0: externalRef match carries a different document type; failing closed for manual reconciliation");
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
      }, { idempotencyKey: state.intent.keys.start, timeoutMs: REQUEST_TIMEOUT_MS });
      // Same acceptance identity as the starter (round 4 P1-2): replay
      // previously judged only runId, so absent status + all-wrong pins
      // persisted as started.
      const acceptance = verifyStartAcceptance(started, {
        documentId: state.receipts.documentId, pinned, expectedOrgId: authenticatedOrgId,
        externalRef: state.intent.externalRef, ...bindingCtx,
      });
      if (!acceptance.valid) {
        console.error(JSON.stringify({ outcome: "start-replay-acceptance-identity-unproven", errors: acceptance.errors, note: "stop for manual reconciliation (never a fresh key)" }));
        throw new Exit(5);
      }
      state.receipts.runId = acceptance.runId;
      state.receipts.startStatus = started.status;
      state.receipts.effectiveProcessing = started.effectiveProcessing;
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
      const rawRuns = await consumer.documents.pipelineRuns(state.receipts.documentId, { timeoutMs: REQUEST_TIMEOUT_MS });
      if (!Array.isArray(rawRuns) || rawRuns.length > 100) {
        console.error("phase0: expired start outcome-unknown: run list absent or beyond bounded adoption scan; stop for manual reconciliation");
        throw new Exit(5);
      }
      // Real shapes (staging 2026-12-28): pipelineRuns records carry
      // org/declared type/typeResolution but no effectiveProcessing;
      // policy/mapping pins live in the fullProcessing.status envelope.
      // Merge that envelope per candidate; a candidate whose envelope
      // cannot be read is unidentifiable and never adopted.
      const runs = [];
      // A candidate whose envelope cannot be read, disagrees with the
      // record, or carries conflicting identity is unidentifiable and
      // never adopted. Merging must never ERASE a conflicting carrier
      // (round 5 P2-1: record id run_fake_1 / full run_OTHER /
      // pipeline run_OTHER2 adopted after the merge overwrote both;
      // a status disagreement merged the same way). Poisoned
      // candidates keep their record but fail selection's whitelist.
      const unidentifiable = (run) => ({ ...run, status: "__unidentifiable__" });
      for (const run of rawRuns) {
        // Present-null id carriers poison (round 7 P2-1): filtering
        // nulls out let the envelope merge erase them and adoption
        // proceeded over a carrier that said "no identity".
        const idCarriers = ["id", "fullProcessingRunId", "pipelineRunId", "runId"]
          .filter((f) => run && Object.hasOwn(run, f)).map((f) => run[f]);
        const candidateId = idCarriers[0];
        if (!isNonEmptyString(candidateId) || new Set(idCarriers).size !== 1) {
          runs.push(run); continue; // selection rejects conflicting/absent ids
        }
        try {
          const envelope = await consumer.fullProcessing.status(candidateId, { timeoutMs: REQUEST_TIMEOUT_MS });
          // The envelope must positively be THIS candidate run on THIS
          // document with the persisted pins; a mismatched envelope is
          // unidentifiable, never merged as adoption evidence.
          const envelopeCheck = verifyRunEnvelope(envelope, {
            runId: candidateId, documentId: state.receipts.documentId,
            pinned: state.intent.pinned, expectedOrgId: authenticatedOrgId, kind: "status",
            externalRef: state.intent.externalRef, ...bindingCtx,
          });
          if (!envelopeCheck.valid) { runs.push(unidentifiable(run)); continue; }
          // Record/envelope disagreement on ANY shared carrier rejects
          // the candidate — present-null included (round 7 P2-1: null
          // fullProcessingRunId/effectiveProcessing were merge-erased
          // by ?? and the candidate adopted). The merge below only
          // ADDS carriers the record truly lacks (hasOwn), it never
          // overwrites or fills a present one.
          // Every shared carrier, not a named subset (round 9 class):
          // record/envelope disagreement on any own key poisons the
          // candidate. Canonical comparison distinguishes absent/null/
          // NaN/-0 and never throws formatting BigInt/circular into
          // agreement — unencodable disagreement poisons too.
          const sharedCarriers = Object.keys(run)
            .filter((field) => Object.hasOwn(envelope, field));
          const disagrees = sharedCarriers.some((field) => {
            try {
              return canonical(run[field]) !== canonical(envelope[field]);
            } catch { return true; }
          });
          if (disagrees) { runs.push(unidentifiable(run)); continue; }
          const merged = { ...run };
          for (const field of ["fullProcessingRunId", "pipelineRunId", "effectiveProcessing"]) {
            if (!Object.hasOwn(merged, field)) merged[field] = envelope[field];
          }
          runs.push(merged);
        } catch { runs.push(unidentifiable(run)); }
      }
      // Positive identity only, two-sided: every pin present on both
      // sides and equal (documentTypeVersion included), org/document
      // identity, created at/after intent. An unpinned unrelated run is
      // never adopted (absent pin != matching pin).
      const selection = selectExpiredStartRun(runs, {
        pinned: state.intent.pinned, documentId: state.receipts.documentId,
        expectedOrgId: authenticatedOrgId,
        intentWrittenAt: state.intent.writtenAt,
        externalRef: state.intent.externalRef, ...bindingCtx,
      });
      if (selection.outcome !== "unique") {
        console.error(`phase0: expired start outcome-unknown: ${selection.candidates.length} positively-identified candidate runs (${selection.outcome}); stop for manual reconciliation (do NOT resubmit)`);
        throw new Exit(5);
      }
      state.receipts.runId = selection.run.fullProcessingRunId ?? selection.run.pipelineRunId ?? selection.run.id;
      // Adoption identity persists with the run receipt in its own
      // carrier: the status at adoption (partial/awaiting-manual-review
      // included) is not a start-acceptance status, and writing it as
      // startStatus made the rerun read corrupt instead of the same
      // stop (round 6 P2-3).
      state.receipts.adoptionStatus = selection.run.status;
      state.receipts.effectiveProcessing = selection.run.effectiveProcessing;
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
      // Result identity bound to run/document/org/pinned profile, and
      // required mapping fields resolved (round 4 P1-3): another run's
      // result, or an empty mapping, never applies a marker.
      const resultCheck = verifyRunEnvelope(result, {
        runId: state.receipts.runId, documentId: state.receipts.documentId,
        pinned: state.intent.pinned, expectedOrgId: authenticatedOrgId, kind: "result",
        externalRef: state.intent.externalRef, ...bindingCtx,
      });
      if (!resultCheck.valid) {
        console.error(JSON.stringify({ outcome: "result-envelope-identity-unproven", errors: resultCheck.errors, note: "surfacing, never reconciling an unproven result" }));
        throw new Exit(8);
      }
      const mappingOutput = result.mappingResult.output;
      const binding = { ...state.intent.binding, documentId: state.receipts.documentId, runId: state.receipts.runId };
      const first = reconcile(state.application, binding, mappingOutput);
      const duplicate = reconcile(first.application, binding, mappingOutput);
      state.application = first.application;
      state.appliedMarker = { runId: state.receipts.runId, at: new Date().toISOString(), outcome: first.outcome, duplicateOutcome: duplicate.outcome };
      state.receipts.mappingResultId = result.mappingResult.id;
      state.receipts.finalStatus = result.status;
      lock.assertOwned();
      atomicWriteJson(stateFile, state);
      // Evidence summary: field actions + conflict kinds only, no raw values.
      console.log(JSON.stringify({
        outcome: first.outcome, changes: first.changes,
        conflicts: first.conflictsAdded.map(({ field, kind }) => ({ field, kind })),
        duplicateDeliveryOutcome: duplicate.outcome,
        partnerFieldSources: state.application.partners[0]
          ? Object.fromEntries(Object.entries(state.application.partners[0].fields).map(([k, v]) => [k, { source: v.source, revision: v.revision, hasValue: v.value !== null }]))
          : {},
        slotState: state.application.partners[0]?.slotState ?? null,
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
