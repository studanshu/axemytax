# AxeMyTax Intelligent Application Engine — Phase 0 Architecture

Status: Phase 0 (architecture + durable staging POC). Nothing here is
merged, deployed, or provisioned beyond the namespaced POC config
described in §10, which was archived after each run. First use case: LLP
incorporation. The LLP model in §7.1 is taken from the authoritative
H Bahety & Co. checklist DOCX supplied by the user (2026-12-28,
`~/workspace/user/files/LLP_INCORPORATION_CHECKLIST_H_Bahety___Co.docx`),
parsed programmatically for structure/fields/fee-table/schedule only.
That file is partially filled with real personal data: no filled value
is reproduced, committed, or logged anywhere in this PR — §7.1 carries
field/document/fee structure labels only, and no fee
figure is reproduced (the fee schedule is capital-dependent business
configuration needing CA confirmation of currency before any
customer-facing estimate; registered-office documents likewise need CA
confirmation — the checklist says they "shall be informed shortly").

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
site's MK*/data-driven conventions (field model is the checklist
model of §7.1, LLP-specific, with CA-deferred items flagged); reserve `document-core-react` for review/collections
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
   (identity includes generation+sequence). No network *mutation* before
   this commits — read-only credential/organization verification precedes
   it (the intent records the authenticated org), and the starter is
   retention-aware exactly like the resumer: an existing unresolved
   intent in any receipts state is recovered by lookup/reconcile, never
   overwritten with a fresh timestamp or resubmitted blind. All
   mutations of one application/job aggregate run under one fenced
   lock/lease — starter, resumer, cleanup, bootstrap and worker
   completion share it, heartbeat for the whole hold, and ownership is
   validated before each external mutation and each local-state write.
   Stale takeover renames the aged lock aside; in the tested races on
   a local POSIX filesystem one contender wins that rename and losers
   fail closed, the moved owner is verified, and a mismatch restores
   best-effort and fails closed — a third process claiming in the
   restore window displaces the fresh owner, whose fencing then aborts
   it before its next mutation (availability is lost in that window;
   fencing is the only barrier). The POC lock stages its owner record
   and renames it into place, so the protocol never intentionally
   publishes an empty lock; an aged empty/corrupt legacy lock is still
   takeover-able. Not proven: network filesystems, clock skew between
   contenders, or a holder paused past the stale horizon mid-mutation
   (only its next fencing check aborts). Production uses Firestore
   transactions, not this file lock.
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
   *positively* identified run — every pin present on BOTH sides and
   equal, `documentTypeVersion` included (absence on either side fails
   closed; if the server run record carries the type version nowhere,
   adoption stops for manual reconciliation rather than agreeing by
   absence), run naming this document with one consistent run id and a
   present non-terminal status, created at/after the intent
   (clock-skew tolerance) — never blind resubmission. A `writtenAt` far in the
   future (clock skew) resolves by lookup too, never by replay.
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
   persisted binding; fencing token and input fingerprint must be
   present on the claim and equal on the result (absent on both sides is
   not a match). Local-file agreement is not enough: completion is bound
   to the **server-issued packet identity** — the packet fetched fresh
   under the worker credential must carry the same fingerprint, lease
   (within heartbeat drift; expired lease refused), stage, contract,
   pinned document type id+version and OCR text as the local
   claim/result/intent, and the fencing token itself is server-validated
   by the fenced heartbeat probe (preserving the remaining lease)
   before any completion mutation. A rotated/stale/absent token fails
   closed before completion. Every credential is bound, not only
   org-admin: the consumer credential's org is read back by a server
   read scoped to it. In a shared org this is what stops completing
   another application's task, or completing under a dead claim.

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
  A complete result whose mapping output leaves a profile-required
  field (`panNumber`, `name`) absent/unresolved — including an empty
  mapping output — is surfaced for manual reconciliation, never
  applied with an applied-marker over nothing (round 4).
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
- Binding validation fails closed: generation/sequence ≥ 1, per-field
  snapshots non-negative integers (NaN would silently disable the
  stale-base check), a field with an unrecognized `source` is preserved
  with an `unknown-source-preserved` conflict (never treated as
  overwritable), and a missing-snapshot delivery does not advance the
  slot sequence (a corrected redelivery at the same sequence can still
  apply). Corrupt application state is rejected outright before any
  fence is judged: NaN/string/absent slot generation or sequence, field
  revision, application status, `removed`, slot state or field record
  never bypass a comparison by making it false; duplicate partner ids
  and absent binding documentId/mappingProfileVersion likewise fail
  closed. Nested and flat mapping representations that disagree are
  ambiguous and fail closed; a nested null never resurrects a flat
  value. Absence-as-agreement is the named class: identity is only
  ever established by a value present on both sides and equal. Legacy partner-level scalar `lastAppliedSequence` carries no
  slot identity, so it quarantines (`legacy-slot-state-unmigrated`,
  scalar retained) until a human migrates it to per-slot state —
  seeding whichever slot arrives first would be order-dependent.
- Identification evidence specificity: contradictory candidates for one
  field, confidence missing/zero/out-of-range, and single-letter names
  are rejected in the completion path, alongside the verbatim-quote and
  value-quote binding checks.

### 7.1 LLP model (H Bahety & Co. checklist DOCX, structure only)

Source: the authoritative checklist DOCX (see header), parsed for
structure only; no filled value from it appears here. Where the
checklist is silent or defers ("shall be informed shortly"), that is
recorded as a CA-confirmation item, not filled in by assumption.

Business information (checklist table 1): proposed full name of the LLP;
main objects of the proposed LLP (at least three paragraphs; manual
entry + optional AI-assisted drafting); proposed capital contribution
of the LLP (total); proposed capital contribution held by each partner
(per-partner amounts — allocated/remaining/percentage computed with
deterministic decimal-safe arithmetic; percentages are not
profit-sharing ratios); registered office address in India (documents
required "shall be informed shortly" per the checklist — CA confirmation
required before encoding a document set); designated partners of the
LLP, minimum two (dynamic partner list, no hardcoded maximum; initial
validation minimum two designated partners, role partner/designated
partner per person).

Per-partner DIN table (checklist table 2, one column per designated
partner, fields required to obtain DIN): name of director (first/
middle/last), father's name (first/middle/last), nationality, date of
birth, place of birth, gender, DIN if already available, income-tax PAN
if available, passport number, driving licence number, permanent
residential address (city, state, country, PIN/ZIP), present
residential address (same components, or same-as-permanent), phone
number, mobile number, e-mail ID, occupation, years residing at present
address, educational qualification, passport-size photograph
(GIF/JPEG). Existing-DSC availability is captured per partner because
the fee table waives DSC charges when a digital signature is already
obtained (below).

Resident-individual documents (checklist table 3, "documents required
for resident Director for preparation of incorporation documents"):
PAN card; ID proof (passport); address proof (Aadhaar **and** latest
utility bill/bank statement). Alternatives vs mandatory distinctions
beyond this list, non-resident document sets, and the registered-office
set are not specified in the checklist — CA confirmation required.
Existing completed checklists may be imported (repeated partner records
presented for association, never auto-created from uncertain
extraction).

Fee structure (checklist table 4, "fee structure towards incorporation
of LLP"): a two-column table — particulars × capital contribution —
i.e. amounts are a function of the LLP's capital contribution, held as
versioned business configuration, never hardcoded in UI or this
document and never reproduced from the filled checklist. Rows: ROC
filing fee on name availability; professional fee for name
availability; ROC filing fee on incorporation including PAN & TAN
filing fee; ROC filing fee on Form 3; stamp duty fee on LLP agreement;
professional fee for incorporation; DSC application fee per individual;
DSC processing fee per individual. Footnotes: ROC filing fee / stamp
duty fee vary based on capital contribution; DSC charges not applicable
if digital signature already obtained. Estimated government fees/stamp
duty stay separate from fixed professional charges; whether amounts are
tax-inclusive and whether the schedule is current need CA approval
before any customer-facing estimate.

Schedule (checklist table 5, "schedule for incorporation" — particulars
× date of completion, durations are estimates, never guaranteed dates):
digital signature (days from receipt of ID & address proof of the
applicant); name availability (working days from filing of form);
obtaining certificate of incorporation from MCA (working days from
filing of form). Exact day counts are configuration confirmed with the
CA, not reproduced here.

### 7.2 Conflict retrieval and comparison contract

Conflicts persist **ids and kinds only** (`runId, field, kind, partnerId,
generation, slot, documentId, sequence` — quarantine conflicts included) — never raw identity values, so conflict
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

### Rerun after review round 2 (2026-12-28, staging)

Independent round-2 review (NOT READY: starter retention bypass,
expired-start adoption identity, absent fencing tokens + consumer/worker
credential orgs, lock crash point; plus P2s and the checklist DOCX) was
fixed as classes with script-level regression tests
(`test/review-round2.test.mjs`), then the POC re-run end-to-end on
staging, seed `phase0-003`, config **v3** (v1/v2 stay archived):
bootstrap created+published v3, re-run already-published-identical,
use-case count 0 unchanged; consumer-credential org verified by server
read in `clients()`. Document `doc_9b2054a26eb240eb8edcb3630906e5a5`
(upload deduplicated — same synthetic content), run
`run_2db88de971ed48bbbabecd50c03c75e7`, starter exited, resume →
`awaiting-agent` (exit 3), task `task_bbd1d91d502e24f64376562806f01f8f`
claimed, identification authored only from packet OCR, completion only
after org/document/run binding + present-and-equal fencing tokens +
worker-credential task read-back + evidence validation; resume →
`complete`, mapping `map_2f1ce7514109a725b2d5f1e29602ba1e` reconciled
(populated / manual-preserved-conflict / confirmed-preserved-conflict /
preserved-cleared; duplicate `duplicate`), third resume
already-applied. Cleanup: document soft-deleted, config v3 archived,
worker queue empty. Limits unchanged: declared type (classification
skipped), deterministic mapping, synthetic text-layer PDF,
interactive-agent worker (unattended operation unproven), local state
file (Firestore/browser-close unexercised), polling hook disabled,
outcome-unknown/expired branches exercised against the fake SDK at
script level, not against staging.
Limits unchanged: declared type (classification skipped), deterministic
mapping, synthetic text-layer PDF, interactive-agent worker, local state
file (Firestore/browser-close unexercised), polling hook disabled.

### Rerun after review round 3 (2026-12-28, staging)

Independent re-review of round 2 (NOT READY narrowly:
absence-as-agreement residuals — worker fencing not bound to the server
packet, one-sided adoption identity, absent externalRef/orgId/
bootstrap-404 paths, reconcile corrupt-state NaN bypasses, lock claim
wording) was fixed as a class with a full POC audit
(`test/review-round3.test.mjs`, 20 tests; rotated-token sequence
reproduced on the previous head, where completion passed and poll was
invoked, and rejected after). Staging re-run, seed `phase0-004`, config
**v4**: bootstrap mapping created+published; policy create timed out
(outcome-unknown), discover-first rerun found the identical draft and
published it, third run already-published-identical, use-case count 0.
Document `doc_db5c7baf48a0455eae075c8bb148c910` (deduplicated), run
`run_9ab8e62421ee4299868a19c40b60e947`, resume → `awaiting-agent`,
task `task_6715cba3a53e87361238a74e8f6cd8da` claimed, identification
authored only from packet OCR. First validate-only passed server-packet
binding + heartbeat probe, but the default-length heartbeat shortened
the lease by minutes and the subsequent completion correctly refused
on lease mismatch; the heartbeat now preserves the remaining lease
(±120s drift tolerance, token probe is the fencing authority), the
task was re-claimed after lease expiry, and validate-only → complete
succeeded (`sr_6867b9c14a62168007557ee49bf40e7c`). Resume → `complete`,
mapping `map_377f9ff168751417422abe9e0096cf70` reconciled (populated /
manual-preserved-conflict / confirmed-preserved-conflict /
preserved-cleared; duplicate `duplicate`), third resume
already-applied. Real-shape probe before cleanup: `pipelineRuns`
records carry org/declared type/`typeResolution` (incl.
`documentTypeVersion`) but no `effectiveProcessing` — adoption now
merges the status envelope per candidate. Cleanup: document
soft-deleted (`deletedAt` returned), config v4 archived, worker queue
empty. Limits unchanged: declared type (classification skipped),
deterministic mapping, synthetic format-valid text-layer PDF,
interactive-agent worker (unattended operation unproven), local state
file, polling hook disabled (one-off manual polling only),
outcome-unknown/expired branches script-tested against the fake SDK,
not against staging.

### Rerun after review round 4 (2026-12-28, staging)

Independent re-review of round 3 (NOT READY narrowly: cleanup archived
both configs at the policy pin; resume replay acceptance judged only
runId; status/result envelope identity unbound; plus P2s) was fixed as
a class (`test/review-round4.test.mjs`, 17 tests; suite fails on the
previous head). Read-only staging shape probe first: status/result
envelopes carry `fullProcessingRunId`/`pipelineRunId`/`documentId`/
`effectiveProcessing` and no envelope `orgId` (org in
`mappingResult.orgId`); `effectiveProcessing` carries no
`documentTypeVersion` — those absences are scoped and present-judged,
required carriers are present-and-equal. Staging re-run, seed
`phase0-005`, config **v5**: bootstrap created+published both configs
(created/published org identity verified against the real responses),
use-case count 0. Starter upload deduplicated
(`doc_670e4104979c4e1abe0ab913ebacfd1d`); `fullProcessing.start`
returned 429 idempotency-in-flight (outcome-unknown), resume replayed
the same key and the shared acceptance identity verified the replayed
acceptance live (run `run_d844ed015c724008846da1310dd47dbd`) →
`awaiting-agent` (exit 3), task
`task_a8e060a13c027021360fa5d80d9198e6` claimed, identification
authored only from packet OCR, validate-only → complete succeeded
(`sr_3819e43797b3696e429b3d97ad4fad46`). Resume → `complete`,
envelope identity verified, reconciled (populated /
manual-preserved-conflict / confirmed-preserved-conflict /
preserved-cleared; duplicate `duplicate`), third resume
already-applied. Cleanup: document soft-deleted (real delete response
carries only `id` + `deletedAt`), config v5 archived each at its own
pin, worker queue empty. Limits unchanged: declared type
(classification skipped), deterministic mapping, synthetic
format-valid text-layer PDF, interactive-agent worker (unattended
operation unproven), local state file, polling hook disabled (one-off
manual polling only); expired-adoption branches script-tested against
the fake SDK, not staging (same-key replay now also live-exercised).

### Rerun after review round 5 (2026-12-28, staging)

Independent re-review of round 4 (NOT READY narrowly: deterministic
intent identity never recomputed — other-operation keys, foreign
externalRef type, unpinned SDK, inflated baseRevisions all persisted
as well-formed; adoption merge erasing conflicting carriers;
acceptance/envelope extra carriers agreeing present-but-wrong;
bootstrap created/published content uncompared; status presence
instead of whitelist; upload receipt identity unjudged; code-only
`isNotFound`; fake-SDK defaults) was fixed as a class
(`test/review-round5.test.mjs`, 16 tests importing only pre-existing
exports, every sequence failing on 4ab6bfa before the fix).
Deterministic identity is now recomputed on the one judging path,
adoption merge never overwrites a present carrier, every present
identity carrier is judged with required envelope kind/org and
per-surface status whitelists, and bootstrap compares
created/published content. Staging re-run, seed `phase0-006`, config
**v6**: bootstrap created+published both configs with created/
published CONTENT verified against the real responses, use-case count
0. Starter upload deduplicated
(`doc_5dd326307bd143aeb14a07179b0a2881`, externalRef required and
present on the real receipt), start acceptance `waiting` (run
`run_4c3b6e7e68794ecba69d1b41685b870a`) → `awaiting-agent` (exit 3),
task `task_198f2cad38cf213208174cb5a09e3c12` claimed, identification
authored only from packet OCR. The heartbeat status whitelist first
failed closed on the real staging heartbeat status `running` (added
on that evidence); validate-only → complete succeeded
(`sr_b10e4fd7c0eea0e27bcf1d5aa9434846`). Resume → `complete`,
envelope identity verified, reconciled (populated /
manual-preserved-conflict / confirmed-preserved-conflict /
preserved-cleared; duplicate `duplicate`), already-applied on
re-resume. Cleanup across two invocations: first document delete
timed out outcome-unknown (config v6 archived), second soft-deleted
the document (already-archived config errors), worker queue empty.
Scoped, present-judged only — not verified server guarantees:
envelope `id`/`runId` carriers, extraction absence, delete/archive
extra fields, heartbeat live-status spellings other than `running`.
Limits unchanged: declared type (classification skipped),
deterministic mapping, synthetic format-valid text-layer PDF,
interactive-agent worker (unattended operation unproven), local state
file, polling hook disabled (one-off manual polling only);
expired-adoption branches script-tested against the fake SDK, not
staging.

### Review round 6 (2026-12-28, staging interrupted)

Independent re-review of round 5 (NOT READY: `baseRevisions` not bound
into key identity — tampering the snapshot to current revisions let a
stale run overwrite newer extracted values; known constants and extra
carriers unjudged, foreign intent `baseUrl` already-started;
unidentifiable second adoption candidate not blocking; adopted
partial/manual-review persisting a validator-rejected status; every
carrier false in real shape and present-null treated as absent;
conflicting `isNotFound` carriers; cleanup archive content unjudged
and bootstrap stripping derived views wholesale; decisions weaker
than state validation; fake SDK overstated) was fixed as a class
(`test/review-round6.test.mjs`, 15 tests, 0/15 on 66ea016 before the
fix; full POC 140/140, site 20/20). Two prior assertions were
strengthened per the reviewer, not weakened: valid+unpinned-second
adoption is now ambiguous, and fake `getTask` unseeded is not-found
instead of `{}`. Staging rerun seed `phase0-007`, config **v7**:
bootstrap created+published both configs content-verified against the
real responses; the starter then failed closed on the pre-round-6
phase0-006 state (old keys no longer recompute — archived manually
after verifying applied+cleaned), and the fresh upload returned 429
idempotency-in-flight (outcome-unknown, intent persisted, no
receipts). Provider requests stopped for the task at the 429, so run
completion, identification, reconcile, cleanup and queue-empty are
unverified for round 6. Recovery is externalRef lookup, never an
upload-key replay: a unique coherent match is adopted, not-found
stops exit 5 for manual reconciliation. Round 7 addressed the
re-review of `ddc2407` offline/fake only (no DocumentCore/staging
contact after the 429 hard stop, so staging completion remains
unverified and gate item 10 stays partial): fixture-constant
`baseRevisions` judging, field coherence, present-null adoption-merge
poisoning, every-present-carrier judging across acceptance/envelope/
eff/claim/result/packet/recovery/upload/delete/heartbeat/validation,
agreeing-carrier `isNotFound`, foreign-starter and symbol/undefined
rejection, workspace version coherence, and a tighter fake SDK
(`test/review-round7.test.mjs`, 18 tests, 0/18 on `ddc2407`). Round 8
addressed the re-review of `56a433d` offline/fake only (no
DocumentCore/staging contact after the 429 hard stop, staging seed
`phase0-007` completion still unverified, gate item 10 partial):
flat/nested pin carriers, `deletedAt`, kind/stage vocabulary,
contract version and server timestamps judged in the one identity-
context judge across acceptance/envelope/adoption/claim/result/
mapping/extraction (nested document included)/packet/document/
upload/heartbeat/validation, versionless/undefined-alias
`documentType` rejection, recursively bounded nested-carrier
`isNotFound`, and persisted-state coherence for receipt flags,
conflicts and `appliedRuns` (`test/review-round8.test.mjs`, 11
tests, 0/11 on `56a433d`; full POC 169/169, site 20/20).
Round 9 addressed the re-review of `bc2a21a` offline/fake only (no
DocumentCore/staging contact after the 429 hard stop, staging seed
`phase0-007` completion still unverified, gate item 10 partial):
per-surface carrier allowlists over denylist enumeration on every
judged surface including judge-only upload/heartbeat/validation
core judges, unknown/symbol/inherited carriers failing closed
scoped until shape-probed, nested-document positive id+type,
versionless string pin rejection, whole-graph bounded `isNotFound`,
persisted marker/field/slot/conflict/receipt/time coherence, strict
non-future server timestamps, and BigInt/circular carriers judging
invalid without throwing (`test/review-round9.test.mjs`, 14 tests,
0/14 on `bc2a21a`; full POC 183/183, site 20/20, build green).
Round 10 addressed the re-review of `10be2e1` offline/fake only (no
DocumentCore/staging contact after the 429 hard stop, staging seed
`phase0-007` completion still unverified, gate item 10 partial):
status-trio/`mappingRunId`/`extractionId` carriers judged or removed
per surface (corroboration/binding, sole carriers unbound),
heartbeat `claimId` compared, positive extraction identity,
mapping-input singular and provenance binding, one stage/attempt
routing judge with pinned interiors, non-empty `fallbackHistory`
and BigInt carriers invalid without throwing, whole-graph VALUE
judging in `isNotFound` with no spelling enumeration (Map/Set,
array extra props, inherited/non-enumerable/symbol carriers;
foreign-token mentions fail closed scoped), validation `id` and
cleanup `deleted: true` legit breaks fixed with allowances threaded
and cleanup evidence minimized to the soft-delete proof, marker
quarantine precedence, workspace summary/`defaultPipeline`
allowlists with register timestamp coherence, validation reference
kind/id binding, and prototype-pollution carriers failing closed
(`test/review-round10.test.mjs`, 12 tests, 0/12 on `10be2e1`; full
POC 195/195, site 20/20, build green).
Round 11 addressed the re-review of `960d9a4` offline/fake only (no
DocumentCore/staging contact after the 429 hard stop, staging seed
`phase0-007` completion still unverified, gate item 10 partial):
`isNotFound` value judging completed — unknown code-shaped strings/
numbers anywhere veto absence, exact not-found only, functions/
undefined/holes invalid, aliasing rejudged per key, status proof
only from status carriers (numeric or exact-string 404), unprobed
single-token values failing closed scoped; mapping-input
`extractionIds` exactly the bound extraction and `extractionId`
bound to the extraction record, never list membership/self-
corroboration; primitive-prototype pollution and deep explicit
undefined failing closed (`test/review-round11.test.mjs`, 4 tests,
0/4 on `960d9a4`; full POC 199/199, site 20/20, build green).
Round 12 addressed the re-review of `bbb5d74` offline/fake only (no
DocumentCore/staging contact after the 429 hard stop, staging seed
`phase0-007` completion still unverified, gate item 10 partial):
`isNotFound` judges key names (foreign-vocabulary and polarity keys
veto whatever benign value they carry, object/array-extra/Map
alike) and status proof is an exact carrier set
(`status`/`statusCode`/`status_code`/`httpStatus`/`httpStatusCode`/
`http_status`/`http_status_code`) — status-segment neighbours
(`statusId`/`statusText`/`fooStatus`/`responseStatus`) never prove
and veto beside a proof, numeric/string coherent; prose restricted
to message/detail/details/title/statusText with
payment/insufficient/billing foreign vocabulary and non-404 status
mentions vetoing (generic prose beside an exact proof is a
conscious accept); total scalar/Map/Set/array entries and text
length bounded whole-graph (own-name enumeration of a huge object
remains runtime O(n)); `stack` judged (non-string vetoes, non-frame
lines foreign-scanned, plain-object laundering closed); axios/
problem-detail/raw-headers shapes consciously fail closed until
shape-probed; Function/Promise/Date/RegExp prototype pollution
fails closed (`test/review-round12.test.mjs`, 5 tests, 0/5 on
`bbb5d74`; full POC 204/204, site 20/20, build green).
Round 13 addressed the re-review of `1ce39d5` offline/fake only
(no DocumentCore/staging contact after the 429 hard stop, staging
seed `phase0-007` completion still unverified, gate item 10
partial): `isNotFound` key/prose denylists replaced by default-deny
— exact key allowlist (unknown key vetoes whatever it carries,
synonym keys included) and absence-shaped prose only (synonym and
generic prose veto; round-12 generic-prose accept tightened away,
legit break disclosed); polarity keys exact-boolean only
(`notFound`/`isNotFound: true` legit), `AggregateError` legit with
judged `errors`, stack frame lines vocabulary-scanned and only
the genuine V8 stack accessor read (plain/custom getters never
invoked), Proxy nodes veto in `isNotFound` and core carrier
judges, `AggregateError.prototype` pollution fails closed with
remaining exotic-prototype and bounds-enumeration scope disclosed
(`test/review-round13.test.mjs`, 6 tests, 0/6 on `1ce39d5`; full
POC 210/210, site 20/20, build green).
Round 14 addressed the re-review of `a145a10` offline/fake only
(no DocumentCore/staging contact after the 429 hard stop, staging
seed `phase0-007` completion still unverified, gate item 10
partial): structured prose polarity (not/no governing
missing/absent vetoes message/detail/stack), allowlisted-key
value judging (id/url synonym segment scan, exact media
allowlist with unprobed media types failing closed disclosed),
zero-Proxy-trap judging (descriptor-only Proxy scan of every
guarded judge's graph before any field read, identity/symbol
judges early-return), scalar status carriers, and judged
prototype-chain constructors (`TenantMismatchError`/
`ForbiddenError` veto beside a 404, `NotFoundError` pinned
legit, renamed-constructor residual disclosed)
(`test/review-round14.test.mjs`, 5 tests, 0/5 on `a145a10`; full
POC 215/215, site 20/20, build green).
Limits unchanged: declared type, deterministic mapping, synthetic
text-layer PDF, interactive worker, polling hook disabled;
expired-adoption branches script-tested against the fake SDK, not
staging; fake validate is schema-shape only.

Unexercised: Firestore state/transactions, browser-close resume,
Cloud Tasks/sweep, Firebase auth/membership/invitations, scanned-image
OCR quality, classification stage, AI mapping, manual-review branch
against staging, outcome-unknown/expired branches against staging
(script-level fake-SDK + unit only), full CRA build with
document-core-react, any real document or real client data.

## 11. Open decisions

1. CA confirmations on the checklist model (§7.1, from the authoritative
   DOCX): registered-office document set (checklist defers it), fee
   schedule currency + tax treatment + payment flow, schedule day
   counts, non-resident document sets, Aadhaar handling (collect or
   not, masking, retention).
2. Production AI-agent operator (who/what runs worker-pull stages
   unattended; polling hook stays disabled until decided and live).
3. SDK publishing + `.npmrc` token refresh (owner action) — Phase 1
   blocker for a clean backend install.
4. Durable AxeMyTax DocumentCore org + secret storage provisioning
   (before any real data).
5. `min-instances` for the backend (+~$9.86/month) vs cold starts.
6. Email provider for invitations/notifications.
7. Backend repo creation and the `/api/*` Vercel rewrite (Phase 1).

## 12. Phases 1–9 acceptance criteria (sketch, each gated)

- **Phase 1 — Backend skeleton**: separate repo, gate docs seeded,
  Cloud Run staging scale-to-zero, Firebase auth verify + membership,
  Firestore deny-all, `/api/*` rewrite from a preview frontend.
  Accept: unauthenticated/cross-application probes behave as not-found;
  idle cost observed, not assumed.
- **Phase 2 — Applications + partners CRUD**: checklist model (§7.1)
  behind CA-confirmation flags for the deferred items, field records with revision/provenance/tombstone,
  invitations (hashed + verified email + transactional claim).
  Accept: invitation race/replay tests; A→B→A generation fencing tests.
- **Phase 3 — Durable DocumentCore orchestration**: §6 protocol on
  Firestore + Cloud Tasks + sweep, pinned config in a durable staging
  org, SDK from published package. Accept: crash-point matrix executed
  against staging; duplicate/outcome-unknown probes; no fresh-key path
  exists in code.
- **Phase 4 — Partner form + upload UX**: for the minimal staging POC,
  use the [Phase 4 form handoff](phase-4-staging-form.md) with staging Google
  Sign-In, durable explicit save, per-partner upload slots and read-only
  status polling. Review decisions are Phase 5 and deployed acceptance is
  Phase 8 under the backend README's minimal staging scope.
- **Phase 5 — Review/collections surfaces**: document-core-react after
  the broaden-peers PR + CI leg; manual-review branch wired.
  Accept: CRA build + browser exercised; awaiting-manual-review stops
  and surfaces.
- **Phase 6 — Checklist-complete LLP model**: encode the H Bahety & Co.
  checklist model (§7.1) in full; CA confirmations (§11.1) encoded.
  Accept: CA sign-off recorded; no deferred item remains unlabeled.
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
