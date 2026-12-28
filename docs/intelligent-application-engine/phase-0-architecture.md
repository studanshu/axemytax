# AxeMyTax Intelligent Application Engine — Phase 0 Architecture

Status: Phase 0 (architecture + durable staging POC). Nothing here is
merged, deployed, or provisioned beyond the namespaced POC config
described in §10, which was archived after the run. First use case: LLP
incorporation. The LLP field model is **provisional** — the H Bahety & Co.
checklist attachment was not in the workspace, so partner/document/field
shapes below are placeholders to be replaced by the checklist, not
requirements.

Wording cautions that apply throughout: config cleanup is **archived,
not deleted** (published versions are immutable and remain archived);
document cleanup is **soft-deleted** only; the POC proves a resume
*protocol* against a local state file (Firestore/browser-close
unexercised); identification was authored by an interactive agent acting
as external AI worker from packet OCR text (unattended production agent
operation undecided/unproven); React compatibility is *indicated*, not
proven; the synthetic fixture is format-valid, not verified
non-existent, text-layer PDF (scanned-image OCR quality unexercised);
costs exclude AI/queue/email unless stated.

## 1. Requirements

- A client (and invited partners) completes an LLP incorporation
  application in the browser: partner details, document uploads per
  partner/slot, review of extracted values, conflict resolution,
  submission to the CA firm.
- Uploaded identity documents (PAN first) are processed by DocumentCore:
  OCR → information identification → deterministic mapping into partner
  fields, reconciled against what the user typed/confirmed — extraction
  never silently overwrites human intent.
- Work is durable: browser close, backend restart, duplicate delivery,
  and provider outage never lose an application, duplicate a run, or
  apply a stale result to a changed partner.
- The existing marketing site is untouched by engine work; no secrets in
  the browser; staging before production, production only on explicit
  approval.

Non-goals for Phase 0: building the backend, auth, UI, or any
production provisioning; publishing packages; deciding the production
AI-agent operator.

## 2. Invariants

Enforced today (POC): see `docs/ENGINEERING_INVARIANTS.md`. Design
targets for the backend (UNVERIFIED until built and probed):

1. Authorization centralized server-side, per request; cross-application
   access behaves as not-found.
2. Write-ahead intent before every external mutation; deterministic
   idempotency keys; outcome-unknown resolved by lookup, never a fresh
   key; backend dedupe beyond DocumentCore's 24h idempotency TTL.
3. Manual/confirmed/cleared field values are never overwritten by
   extraction; null never clears; duplicate results are no-ops.
4. Partner generation fencing (including A→B→A); removed-partner and
   post-submission results quarantine, never apply.
5. Exact config versions pinned per run; published config immutable;
   completed results never overwritten.
6. Every scan/poll/queue is bounded; Retry-After and backoff honored;
   max-duration escalation to a human-visible state, never an infinite
   loop.
7. Provenance and logs carry ids, never raw identity numbers or document
   contents. Document content is untrusted data, never instructions.

## 3. Architecture

```
Browser (axemytax CRA site, React 18 / MUI 5)
  │  same-origin /api/*  (Vercel rewrite)
  ▼
Backend (SEPARATE repo, Cloud Run asia-south1, scale-to-zero)
  ├─ Firebase Auth verification (Google + email-link, bearer ID token,
  │    verifyIdToken(checkRevoked=true), membership per request)
  ├─ Firestore (backend-only, deny-all client rules)
  │    applications / partners / fields / memberships / invitations /
  │    processingJobs / appliedRuns / conflicts
  ├─ Cloud Tasks + bounded sweep (durable orchestration, no webhooks)
  └─ DocumentCore consumer client (credentials in Secret Manager only)
        │  upload (externalRef) → fullProcessing.start (pinned versions)
        │  status/result polling from tasks, never from the browser
        ▼
     DocumentCore (staging org today; durable AxeMyTax org is an open
        decision) — OCR, AI identification (worker-pull), deterministic
        mapping, review tasks
```

Source-of-truth boundaries:

| Concern | Source of truth | Not |
|---|---|---|
| Application/partner/field state | Backend Firestore | Browser state, DocumentCore |
| Document processing + extraction/mapping results | DocumentCore (immutable runs/results) | Backend copies (backend stores ids + applied outcome) |
| Identity | Firebase Auth | Backend passwords (none exist) |
| Authorization/membership | Backend Firestore, checked per request | Token claims alone, UI hiding |
| Config (types/mapping/policies) | DocumentCore published versions, pinned per run | Backend constants |
| Secrets | Secret Manager (backend) | Env in frontend, Firestore, git |

## 4. Decisions

### 4.1 Backend in a separate repo (recommended, Phase 1 decision point)
This repo is a CRA single package: no workspaces, no `vercel.json`.
An in-repo backend would trigger Vercel production deploys on backend
changes and CRA's ModuleScopePlugin blocks sharing types between
`src/` and server code. A separate repo (Cloud Run, asia-south1)
deploys independently, keeps secrets and Firestore rules out of the
marketing site, and lets the frontend stay a static build. Frontend
calls same-origin `/api/*`; a Vercel rewrite proxies to Cloud Run, so
the browser never sees backend credentials or CORS surface. Cost of the
split: two repos, shared types via the published SDK or a small contract
package — accepted.

### 4.2 Auth: Firebase Google + email-link, bearer ID token
Backend verifies the ID token on every request with
`verifyIdToken(checkRevoked=true)` and checks application membership in
Firestore per request (revocation and membership removal take effect
immediately, not at token expiry). Invitations: hashed token (only the
hash stored) + verified-email match + transactional claim, so a leaked
link alone cannot join an application and a claim race converges to one
member. No self-signup into an existing application.

### 4.3 AccessCore 0.6.1: rejected as the auth system, borrow primitives
AccessCore models one business, one protected owner, pre-authorized
emails, static default grants, no self-signup — a mismatch for
multi-client applications with invited partners; its React package
targets MUI 6/7 + Vite, not this site's MUI 5/CRA. Precedents: Apex
hand-rolled its auth; Mahabir used AccessCore and still rewrote around
it. Borrow the primitives/patterns instead — condition evaluation,
field projection, audit redaction, `checkRevoked`, deny-all rules —
each with adversarial tests in the backend repo.

### 4.4 document-core-react: broaden peers upstream, don't force-install
`document-core-react` peers React 19 / MUI 9 but uses no 19/9-only APIs;
its own 57 tests pass on React 18.3 / MUI 5.14, typecheck is clean, and
webpack 5 bundles it. Compatibility is *indicated*; full CRA
build/browser is unexercised. Verdict: a separate document-core PR
broadens the peer ranges with a React 18/MUI 5 CI leg, zero source
changes, plus `sideEffects`/subpath exports and a `validateDOMNesting`
fix. **Not done in Phase 0** and never via `--legacy-peer-deps` here
(see `docs/REVIEW_LEARNINGS.md`).
Probe summary (Phase 0 research, 2026-12-27; not re-run in this PR):

| Probe | Result |
|---|---|
| document-core-react peer ranges | React 19 / MUI 9 declared |
| 19/9-only API usage in source | none found |
| Its own test suite on React 18.3 / MUI 5.14 | 57 tests pass |
| Typecheck against 18.3/5.14 | clean |
| webpack 5 bundle | succeeds |
| Full CRA build + browser in this site | **unexercised** |
| SDK `@studanshu/document-core-sdk@0.18.0` on GitHub Packages | 404 (unpublished) |
| Local `.npmrc` token | 401 (stale) |
| Local SDK dist version / staging health / document-core commit | 0.18.0 / 0.18.0 / `82d0754` (matched) |

Usage split: the partner form itself should be a **custom form** in the
site's MK*/data-driven conventions (field model is provisional and
LLP-specific); reserve `document-core-react` for review/collections
surfaces where DocumentCore's own DTOs dominate.

### 4.5 SDK unpublished is a Phase 1 blocker, not a Phase 0 workaround
`@studanshu/document-core-sdk` 0.18.0 is not on GitHub Packages (404)
and local `.npmrc` tokens are stale (401). Phase 0 loads the local SDK
dist via `DOCUMENT_CORE_SDK_PATH` and records SDK version (0.18.0) +
document-core commit (`82d0754`) + staging version (0.18.0) — all three
matched for the POC run. Phase 1 needs the package published and tokens
refreshed by the owner; do not mint/fix tokens as a side effect.

### 4.6 Staging org for Phase 0/1, durable org before real data
Phase 0 bootstrapped minimal namespaced config
(`axemytax-phase0-*`) into the existing staging org
`document-core-agent-staging` with the existing org-admin credential —
no new org, no new credential, no org defaults or use-case bindings
touched (hash-snapshotted). A durable AxeMyTax org + secret storage is
required before any real client document; that provisioning is an open
decision (§11), not Phase 0 work.

### 4.7 PAN route: AI extraction + deterministic mapping
Staging providers: external-ai-agent (worker-pull classification +
identification), google-docs OCR, deterministic extraction for
bank-statement only. The reference tax bundle's deterministic PAN route
would fail here. Phase 0 policy `axemytax-phase0-processing@1`:
classification AI with manual-review fallback (declared type skips
classification in the POC), PAN route AI extraction + deterministic
mapping via `axemytax-phase0-pan-to-partner@1`.

## 5. Firestore model (hybrid)

- `applications/{id}` — status, owner, timestamps, submission state.
  Kept small: no partner arrays, no field blobs (hot-document and 1 MiB
  pitfalls).
- `applications/{id}/partners/{partnerId}` — generation, removed flag,
  slot bindings. Fields as a map of field records (§7) on the partner
  doc while small; split to a subcollection if a partner's field count
  or write contention grows.
- `memberships/{applicationId}_{uid}` (top-level) — role, invited-by,
  claimed-at; per-request lookup by deterministic id, no collection
  scans on the auth path.
- `invitations/{tokenHash}` (top-level) — application, email, expiry,
  claimed-by; claim is a transaction.
- `processingJobs/{jobId}` (top-level) — write-ahead intent, binding,
  idempotency keys, externalRef, document/run ids, status, attempts,
  nextAttemptAt, deadline. Top-level so the sweep can query by
  `(status, nextAttemptAt)` with a composite index, bounded pages,
  narrowing-first.
- `applications/{id}/appliedRuns/{runId}` + `conflicts/{runId}_{field}`
  — dedupe registries with deterministic ids; create-if-absent in the
  same transaction as the field writes.
- PII: PAN and friends live only in partner field records; indexes and
  logs exclude them; provenance stores ids only. Firestore rules deny
  all client access — the backend service account is the only writer.

## 6. Durable orchestration

Protocol per document slot (POC-proven shape, Firestore in production):

1. **Write-ahead intent** in one transaction: binding
   `(applicationId, partnerId, slot, generation, baseRevision)`,
   content hash, pinned config versions, deterministic idempotency keys,
   opaque `externalRef`. No network before this commits.
2. **Deterministic keys**: `hash(logical operation + application +
   partner + slot + content hash + pinned versions)`, namespaced per
   operation (upload ≠ start). Same logical work → same key → server
   replay; different work → different key.
3. **Upload** with the upload key + `externalRef`; persist documentId
   receipt. Crash before receipt → outcome-unknown: look up by
   `externalRef`, never re-upload under a fresh key; not found → stop
   for manual reconciliation.
4. **Start** `fullProcessing` with declared type, explicit mapping
   profile + version + policy pin, start key, never implicit `force`.
   Crash before runId receipt → replay start with the **same** key;
   detect new-vs-deduped runId from the replayed acceptance.
5. **Poll** from Cloud Tasks (status only): bounded attempts, exponential
   backoff with jitter, `Retry-After` honored, per-job max duration →
   escalate to a human-visible `needs-attention` state. A bounded sweep
   re-enqueues jobs whose task was lost (query by status+nextAttemptAt,
   paginated, starvation-free ordering). **No webhooks** — polling keeps
   the trust boundary one-directional.
6. **Apply** result in one Firestore transaction: applied-run registry
   create-if-absent + reconciliation (§7) + conflict records + job
   completion. A job is never marked complete before its result is
   persisted.
7. **TTL horizon**: DocumentCore idempotency records expire after 24h.
   The backend's own job/applied-run records are the dedupe authority
   beyond that horizon; a retry after 24h resolves by externalRef/run
   lookup, still never by fresh key.

Statuses handled explicitly: `uploaded`, `waiting`, `queued`,
`processing`, `mapping` (poll, bounded, heartbeat-held lock, per-request
timeout, deadline-capped Retry-After), `awaiting-agent` (wait; agent
operation is out-of-band), `awaiting-manual-review` and `partial` (stop,
surface, human decides — never poll through, never auto-apply),
`complete`, `failed`, `cancelled` (terminal; no fresh-key retry).

## 7. Reconciliation contract

Field record: `{ value, source, revision, provenance, tombstone }` where
`source ∈ empty | extracted | manual | confirmed | cleared`,
`provenance` is ids only (`documentId, runId, slot, mappingProfileId,
mappingProfileVersion` — never a raw PAN), and `tombstone` marks an
explicit clear.

Binding per result: `(applicationId, partnerId, slot, documentId, runId,
generation, baseRevision, sequence)`. Rules (all POC-tested):

- Empty field → populated from extraction (`source: extracted`,
  revision + 1, provenance recorded).
- Manual or confirmed field → preserved; differing extracted value
  records a conflict deduped on `(runId, field)`; equal-after-
  normalization is a no-op confirmation.
- Explicitly cleared (tombstone) → never restored by extraction.
- Null/missing/empty extracted value → skipped; never clears anything.
- Duplicate delivery (runId in applied-run registry) → no-op, including
  after a manual edit that followed the first application.
- Generation mismatch (including A→B→A partner replacement), removed
  partner, or post-submission application → quarantined: recorded,
  never applied, still marked applied so redelivery dedupes.
- Normalization before comparison/storage: PAN uppercased, spaces/
  hyphens stripped; DOB to ISO (`DD/MM/YYYY` accepted); names trimmed,
  whitespace collapsed, compared case-insensitively.
- Extracted-sourced fields may be refreshed only by a run whose
  `baseRevision` is at or above the field's current revision; a stale
  run (field revision > baseRevision) is preserved-against with a
  `stale-base-revision` conflict, never an overwrite. Manual/confirmed/
  cleared are never refreshed. Run-sequence fencing quarantines a late
  older run after a newer one applied. Together with generation fencing,
  the applied registry, and submission state, no stale result can move a
  field backwards. (Enforced + regression-tested in the POC after the
  PR #7 adversarial review; the first POC version recorded baseRevision
  without enforcing it.)
- Invalid extracted shapes are unresolved, never stored: PAN must match
  the 5-letter/4-digit/1-letter shape after normalization, DOB must be a
  real calendar date, object/array values are rejected not coerced.

## 8. Security and privacy

- Browser holds only a Firebase ID token; DocumentCore and Firestore
  credentials exist only in the backend (Secret Manager). Same-origin
  `/api/*` rewrite; no CORS trust in third-party origins.
- Per-request membership check; cross-application ids behave as
  not-found; low-privilege members cannot invite, submit, or read other
  partners' identity fields beyond their role (field projection).
- Invitations: hashed token + verified email + transactional claim;
  expiry; single-use.
- Uploads: type/size limits enforced server-side before DocumentCore;
  document content untrusted; extraction output schema-validated by
  DocumentCore and treated as untrusted until reconciled.
- Logs/metrics/audit: ids and outcomes only — no PAN, no OCR text, no
  prompts. Audit entries redacted by construction.
- Aadhaar handling, registered-office documents, and fee flows are
  **undecided** pending CA confirmation (§11); nothing in Phase 0
  collects them.

## 9. Costs (unsourced estimates — verify in Phase 1, exclusions labeled)

These figures are order-of-magnitude estimates from Phase 0 research
(2026-12-27), not sourced pricing: no vendor price page was captured and
no bill was observed. Phase 1 acceptance includes observing idle cost on
the staging backend before any figure here is quoted as fact.

- Idle: ~$0.50–2/month for staging + production scale-to-zero
  (Cloud Run + Firestore + Tasks), **excluding** AI, queue-heavy usage,
  and email.
- Per application, non-AI: ~$0.04 typical / ~$0.20 heavy, after free
  tiers. AI identification cost is dominant and **unpriced** — it depends
  on the undecided production agent operator (§11).
- `min-instances=1` would add ~$9.86/month to remove cold starts;
  deferred decision, not assumed.

## 10. POC evidence (2026-12-27, staging)

Executed end-to-end with `poc/phase0-documentcore/` (see its README for
exact commands and crash-point table):

- Bootstrap: `axemytax-phase0-pan-to-partner@1` and
  `axemytax-phase0-processing@1` created+published; immediate re-run
  reported already-published-identical (content-hash compare); use-case
  count 0 before/after — no org defaults or use-case bindings touched.
- Run: synthetic text-layer PDF uploaded as
  `doc_0487decec1c34d27ade3b800bba2a903` (not deduplicated),
  `fullProcessing.start` returned `run_ed308814a2c54dd4aed25d7fda477b96`,
  starter process exited. Declared type `pan` — classification skipped;
  identification is the AI stage exercised, mapping deterministic.
- Resume (separate process): `processing` → `awaiting-agent` (exit 3
  with manual-poll instructions). One pending
  information-identification task claimed
  (`task_c347453f203e61102260c8e99ce8fb92`); identification authored
  only from packet OCR text, evidence quotes validated as verbatim OCR
  substrings before completion; completion succeeded against the same
  runId. A lock leak found here (`process.exit` skipping `finally`) was
  fixed as a class and recorded in `docs/REVIEW_LEARNINGS.md`.
- Resume again: `mapping` → `complete`, mapping result
  `map_163abf716de4391d28bdf6142a17697e` reconciled — `panNumber`
  populated, `name` manual-preserved + conflict, `fatherName`
  confirmed-preserved + conflict, `dateOfBirth` preserved-cleared;
  duplicate delivery outcome `duplicate`; third resume reported
  already-applied.
- Cleanup: document soft-deleted (`deletedAt` returned); both config
  versions **archived** — published versions are immutable and remain
  archived, not deleted. Run/extraction/mapping records remain per
  DocumentCore retention. Worker queue empty; staging health v0.18.0.
- Versions matched: SDK 0.18.0 (local dist), document-core commit
  `82d0754`, staging API 0.18.0.
- Offline tests: 28/28 after adversarial-review fixes (13 original + 15 regression probes in `test/review-fixes.test.mjs`; the staging run above predates those fixes and was not re-run — fixes are offline-verified, staging config already archived),
  no network/credentials.

Unexercised: Firestore state/transactions, browser-close resume,
Cloud Tasks/sweep, Firebase auth/membership/invitations, scanned-image
OCR quality, classification stage, AI mapping, manual-review branch
against staging, outcome-unknown branches against staging (unit-tested
decisions only), full CRA build with document-core-react, any real
document or real client data.

## 11. Open decisions

1. H Bahety & Co. LLP checklist (attachment missing) — field/document
   model stays provisional until it lands.
2. CA confirmations: registered-office document set, government/professional
   fees and payment flow, Aadhaar handling (collect or not, masking,
   retention).
3. Production AI-agent operator (who/what runs worker-pull stages
   unattended; polling hook stays disabled until decided and live).
4. SDK publishing + `.npmrc` token refresh (owner action) — Phase 1
   blocker for a clean backend install.
5. Durable AxeMyTax DocumentCore org + secret storage provisioning
   (before any real data).
6. `min-instances` for the backend (+~$9.86/month) vs cold starts.
7. Email provider for invitations/notifications.
8. Backend repo creation and the `/api/*` Vercel rewrite (Phase 1).

## 12. Phases 1–9 acceptance criteria (sketch, each gated)

- **Phase 1 — Backend skeleton**: separate repo, gate docs seeded,
  Cloud Run staging scale-to-zero, Firebase auth verify + membership,
  Firestore deny-all, `/api/*` rewrite from a preview frontend.
  Accept: unauthenticated/cross-application probes behave as not-found;
  idle cost observed, not assumed.
- **Phase 2 — Applications + partners CRUD**: provisional model behind
  the checklist flag, field records with revision/provenance/tombstone,
  invitations (hashed + verified email + transactional claim).
  Accept: invitation race/replay tests; A→B→A generation fencing tests.
- **Phase 3 — Durable DocumentCore orchestration**: §6 protocol on
  Firestore + Cloud Tasks + sweep, pinned config in a durable staging
  org, SDK from published package. Accept: crash-point matrix executed
  against staging; duplicate/outcome-unknown probes; no fresh-key path
  exists in code.
- **Phase 4 — Partner form + upload UX**: custom MK* form, per-slot
  upload, status polling from backend, conflict review UI.
  Accept: browser-close/resume exercised; manual/confirmed/cleared
  preservation visible and tested end-to-end.
- **Phase 5 — Review/collections surfaces**: document-core-react after
  the broaden-peers PR + CI leg; manual-review branch wired.
  Accept: CRA build + browser exercised; awaiting-manual-review stops
  and surfaces.
- **Phase 6 — Checklist-complete LLP model**: replace provisional model
  with the H Bahety & Co. checklist; CA confirmations (§11.2) encoded.
  Accept: CA sign-off recorded; no provisional field remains unlabeled.
- **Phase 7 — Production agent operation**: decided operator runs
  worker-pull stages unattended with bounds/alerts; polling hook
  decision revisited explicitly. Accept: unattended run on synthetic
  set; idle cost zero when queue empty.
- **Phase 8 — Hardening**: adversarial suite (forged/replayed tokens,
  stale fencing, cross-tenant ids, oversized/malformed uploads,
  environment confusion), audit redaction probes, load/bounds checks.
  Accept: 12-point gate with executed probes, independent review.
- **Phase 9 — Production readiness**: durable org, secrets, backups/
  retention decisions, runbook, cost alarms. Accept: explicit user
  approval for production; no real data before it.
