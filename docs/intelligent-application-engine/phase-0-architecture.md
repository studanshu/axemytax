# AxeMyTax Intelligent Application Engine — Phase 0 Architecture

Status: Phase 0 (architecture + durable staging POC). Nothing here is
merged, deployed, or provisioned beyond the namespaced POC config
described in §10, which was archived after the run. First use case: LLP
incorporation. The LLP model in §7.1 is taken from the checklist-derived
specification the user pasted into the AxeMyTax chat (2026-12-27, §10/§18
of that spec, itself derived from the H Bahety & Co. checklist). The
checklist PDF itself was **not found** despite searching: `~/workspace/
user/files` (the CamScanner PDF is a Mahabir invoice), all workspace PDFs
(maxdepth 5), full-workspace grep for "H Bahety|LLP incorporation
checklist" (only conversation/memory/doc mentions), memory search, the
AxeMyTax chat's turns/attachments, and `agent.context_text_segments` via
muse.db. Until the PDF is re-attached, §7.1 is authoritative-by-spec but
**provisional against the original document** — fee figures in particular
are never reproduced here (the spec carries none; the schedule needs CA
approval before any customer-facing estimate).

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
   idempotency keys bound to logical-operation identity (generation +
   run sequence); outcome-unknown resolved by same-key replay inside
   DocumentCore's 24h idempotency retention and by lookup/reconcile
   after it — never blind resubmission, never a fresh key. One fenced
   lock/lease per state aggregate; ownership validated before every
   external mutation.
3. Manual/confirmed/cleared field values are never overwritten by
   extraction; null never clears; duplicate results are no-ops.
4. Partner generation fencing (including A→B→A) and per-document-slot
   generation+sequence fencing (PAN and Aadhaar for one partner may
   complete out of order; same-slot stale results quarantine);
   removed-partner and post-submission results quarantine, never apply.
   Reconciliation checks applicationId and per-field revision snapshots.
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
   `(applicationId, partnerId, slot, generation, sequence,
   baseRevisions-per-field)`, authenticated org, content hash, pinned
   config versions, deterministic idempotency keys, opaque `externalRef`
   (identity includes generation+sequence). No network before this
   commits. All mutations of one application/job aggregate run under one
   fenced lock/lease — starter, resumer, cleanup and worker completion
   share it; ownership is validated before each external mutation, and
   stale-lease takeover is atomic (exactly one contender wins).
2. **Deterministic keys**: `hash(logical operation + application +
   partner + slot + generation + sequence + content hash + pinned
   versions)`, namespaced per operation (upload ≠ start). Same logical
   work (retry) → same key → server replay; intentional new processing
   (new sequence, or partner replaced at a new generation — A(gen1) →
   B(gen2) → A(gen3) with identical content) → different key.
3. **Upload** with the upload key + `externalRef`; persist documentId
   receipt. Crash before receipt → outcome-unknown: look up by
   `externalRef` and adopt only a **unique** live match (multi-match
   fails closed); never re-upload under a fresh key; not found → stop
   for manual reconciliation.
4. **Start** `fullProcessing` with declared type, explicit mapping
   profile + version + policy pin, start key, never implicit `force`.
   Crash before runId receipt → inside the 24h retention horizon, replay
   start with the **same** key and detect new-vs-deduped runId from the
   replayed acceptance; at/after expiry the record may be gone, so first
   look up the document's existing runs and adopt only a uniquely
   identified run matching the persisted pins — never blind resubmission.
5. **Poll** from Cloud Tasks (status only): bounded attempts, exponential
   backoff with jitter, `Retry-After` honored, per-job max duration →
   escalate to a human-visible `needs-attention` state. Polling
   exhaustion is an explicit non-success outcome (POC exit 9,
   `polling-exhausted`), never a silent success. A bounded sweep
   re-enqueues jobs whose task was lost (query by status+nextAttemptAt,
   paginated, starvation-free ordering). **No webhooks** — polling keeps
   the trust boundary one-directional.
6. **Apply** result in one Firestore transaction: applied-run registry
   create-if-absent + reconciliation (§7) + conflict records + job
   completion. A job is never marked complete before its result is
   persisted.
7. **TTL horizon**: DocumentCore idempotency records expire after 24h
   (boundary treated as expired). The backend's own job/applied-run
   records are the dedupe authority beyond that horizon; a retry after
   24h resolves by externalRef/run lookup and reconciliation before any
   further mutation, still never by fresh key or blind replay.
8. **Worker completion binding**: a claimed AI task is completed only
   after verifying org (actual authenticated organization, server-stamped
   on the claim and cross-checked against the persisted intent — never an
   optional env var), document, run, task and stage type against the
   persisted binding; any mismatch fails closed. In a shared org this is
   what stops completing another application's task.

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
generation, sequence, baseRevisions-per-field)`. Rules (all POC-tested):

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
- `applicationId` in the binding must match the application, else the
  result quarantines (`application-mismatch`) — a result can never land
  on the wrong application.
- Ordering fences are per document **slot**: each slot records its own
  `(generation, lastAppliedSequence)`. PAN and Aadhaar for the same
  partner completing out of order both apply; a stale generation or
  sequence for the *same* slot quarantines. Partner-level ordering (the
  first POC version) wrongly fenced independent documents.
- Extracted-sourced fields may be refreshed only when the field's own
  revision is at or below its own snapshot in `baseRevisions`; a field
  that moved since the run started is preserved-against with a
  `stale-base-revision` conflict, never an overwrite. A missing snapshot
  fails closed. The scalar max-of-field-revisions `baseRevision` is
  removed: a high revision on one field must not license overwriting a
  different, moved field. Manual/confirmed/cleared are never refreshed.
  Together with generation/slot fencing, the applied registry, and
  submission state, no stale result can move a field backwards.
- Invalid extracted shapes are unresolved, never stored: PAN must match
  the 5-letter/4-digit/1-letter shape after normalization, DOB must be a
  real calendar date, object/array values are rejected not coerced.

### 7.1 LLP model (checklist-derived spec; PDF not located — see header)

Business information: proposed full LLP name, main objects (manual entry
+ optional AI-assisted drafting; checklist requests at least three
paragraphs), proposed capital contribution, registered office address in
India. Dynamic partners (no hardcoded maximum; initial validation
minimum two designated partners): legal name (first/middle/last),
father's name, nationality, date/place of birth, gender, DIN, PAN,
passport number, driving licence number, permanent address, present
address or same-as-permanent, phone/mobile/email, occupation,
educational qualification, years at present address, passport-size
photograph, role (partner/designated partner), individual capital
contribution, existing DSC availability. Capital: per-partner
contribution records, allocated/remaining/percentage computed with
deterministic decimal-safe arithmetic; percentages are not profit-sharing
ratios. Documents (configuration, alternatives distinguished from
mandatory): for resident individuals PAN, passport identity proof,
Aadhaar, and recent utility bill or bank statement address proof;
registered-office document set unspecified in the attachment — CA
confirmation required. Existing completed checklists may be imported
(repeated partner records presented for association, never auto-created
from uncertain extraction). Fees: versioned business configuration only
(name availability, incorporation, Form 3, stamp duty, DSC per
individual, GST treatment; estimated government fees/stamp duty kept
separate from fixed professional charges; schedule not verified current;
CA approval before any customer-facing estimate; timeline is an
estimate, never a guaranteed date). No fee figure is hardcoded in UI or
in this document.

### 7.2 Conflict retrieval and comparison contract

Conflicts persist **ids and kinds only** (`runId, field, kind, partnerId,
generation, slot, documentId`) — never raw identity values, so conflict
records are safe to list, index and log. Retrieval for resolution is a
backend operation, authorized and field-projected per role: it returns
the conflict, the field's current value+source+revision, and the
extracted candidate fetched at read time from DocumentCore's mapping
result (`runId`/`mappingResultId`) — the candidate is compared
server-side after normalization (equal-after-normalization auto-resolves
as confirmation), is never written to logs/analytics, and is shown only
to members authorized for that partner's identity fields. Resolution
actions (`accept-extracted`, `keep-current`, `clear`) apply under
compare-and-set on the field revision observed at retrieval; a revision
that moved in between re-renders the comparison instead of applying
blind. Audit entries record conflict id, action, actor and resulting
revision — ids and outcomes only. DocumentCore remains the source of
truth for the extracted candidate; the backend stores only the applied
outcome and provenance ids.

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
- Offline tests: 28/28 after the first adversarial-review fixes (13
  original + 15 regression probes in `test/review-fixes.test.mjs`).

### Rerun after external review fixes (2026-12-28, staging)

The external review (architecture accepted, changes requested: split
locks, key identity + 24h expiry, worker isolation, slot fencing, P2s)
was fixed as classes and the POC re-run end-to-end on staging with fresh
seed `phase0-002` and config **v2** (`axemytax-phase0-pan-to-partner@2`,
`axemytax-phase0-processing@2`; v1 stays archived, never resurrected).
First bootstrap attempt created+published v2 then tripped its own
workspace preflight (the register legitimately changed, and
`defaultPipeline` timestamps are synthesized per read); the preflight
now excludes own-config entries and volatile timestamps, and the rerun
reported already-published-identical, use-case count 0 unchanged.
Document `doc_0031888c7e21409ea4db842132bbc435` (server reported
upload deduplicated — same synthetic content as run 1), run
`run_9a1d714813ad451aae2e17c97f4ecaef`, starter exited, resume →
`awaiting-agent` (exit 3), task `task_965dd9ff8872242b7da35a0f444b3538`
claimed and completed only after org/document/run binding + evidence
validation (interactive agent as worker, authored from packet OCR),
resume → `mapping` → `complete`, mapping
`map_3dd9a04c0733084201ffac4aabdc924e` reconciled (populated /
manual-preserved-conflict / confirmed-preserved-conflict /
preserved-cleared; duplicate `duplicate`; slot state recorded), third
resume already-applied. Cleanup: document soft-deleted, config v2
archived, worker queue empty. SDK 0.18.0 = document-core `82d0754`.
Offline tests after fixes: 51/51 POC (incl. script-level concurrency/
crash against a fake SDK), 20/20 site node tests; `src/` untouched.
Limits unchanged: declared type (classification skipped), deterministic
mapping, synthetic text-layer PDF, interactive-agent worker, local state
file (Firestore/browser-close unexercised), polling hook disabled.

Unexercised: Firestore state/transactions, browser-close resume,
Cloud Tasks/sweep, Firebase auth/membership/invitations, scanned-image
OCR quality, classification stage, AI mapping, manual-review branch
against staging, outcome-unknown branches against staging (unit-tested
decisions only), full CRA build with document-core-react, any real
document or real client data.

## 11. Open decisions

1. H Bahety & Co. LLP checklist PDF still not located (searched surfaces
   listed in the header); §7.1 follows the checklist-derived spec the
   user pasted 2026-12-27. Re-attach the PDF to verify §7.1 against the
   original, especially fees.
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
