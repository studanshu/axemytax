# Engineering Invariants

System guarantees that must never be violated. Every implementation and
review agent reads this file before coding. Add a guarantee in the same
change that establishes it; never list one the code does not enforce —
mark unverified guarantees `UNVERIFIED` until a probe/test proves them.

Format per invariant: statement, why it matters, where enforced
(file/module), how verified (test/probe name).

Seeded 2026-12-27 (Phase 0, Intelligent Application Engine). The site
itself predates this file; only guarantees with a named enforcement point
are asserted. Future-backend invariants are design targets, explicitly
marked, until the backend repo exists and proves them.

## Site (enforced today)

- Page content lives in `src/assets/data/`; components contain no
  hardcoded content. Enforced: convention + `.claude/rules/data-separation.md`
  review. Verified: review only — no automated probe yet (`UNVERIFIED`
  by test).
- Routes are registered in all three files (`src/routes.tsx`,
  `src/routeDict.ts`, `src/footer.routes.tsx`) together. Enforced:
  `.claude/rules/route-consistency.md` review. Verified: review only
  (`UNVERIFIED` by test).
- No secrets in frontend env vars or bundles. Enforced: architecture
  (frontend-only repo, no server handlers). Verified: `docs/document-extraction.md`
  contract; no automated scan yet (`UNVERIFIED` by test).

## Phase 0 POC (enforced in `poc/phase0-documentcore/`, disposable)

- Write-ahead intent is persisted (atomic temp+fsync+rename, mode 0600)
  before any network call; receipts after each step. Enforced:
  `run-poc.mjs`, `lib/core.mjs:atomicWriteJson`. Verified: POC run
  2026-12-27 + `test/core.test.mjs` atomic-write/write-ahead tests.
- Idempotency keys are deterministic and namespaced per operation
  (hash of operation + fixture/application/partner/slot + content hash +
  pinned versions); outcome-unknown never escapes under a fresh key.
  Enforced: `lib/core.mjs:idempotencyKey/decideResume`. Verified: unit
  tests + staging run (single document/run created).
- Config bootstrap is discover-first with content-hash comparison and
  fails closed on drift; org defaults and use-case bindings are never
  touched (hash-snapshotted before/after). Enforced:
  `bootstrap-config.mjs`. Verified: two consecutive staging bootstraps
  (create+publish, then already-published-identical; use-case count 0
  unchanged).
- Reconciliation never overwrites manual/confirmed/cleared values, null
  never clears, duplicate run delivery is a no-op, conflicts dedupe on
  (runId, field), generation fencing and removed/post-submission
  quarantine hold, provenance carries ids only (no raw identity values).
  Enforced: `lib/core.mjs:reconcile`. Verified: 13 offline tests +
  staging reconcile (populated / manual-preserved-conflict /
  confirmed-preserved-conflict / preserved-cleared / duplicate).
- Identification evidence is bound to its value: required fields present,
  every quote a verbatim OCR substring containing the rawValue (exact or
  normalized), minimum specificity. Enforced in the completion path
  itself (`complete-identification.mjs` refuses to complete on invalid
  evidence), not only documented. Verified: P1-2 regression probes +
  staging manual poll.
- Environment-confusion guard: mutating POC scripts fail closed unless
  base URL = allowlisted staging, SDK = 0.18.0, org (when known) =
  staging org; explicit `PHASE0_ALLOW_NON_STAGING=1` override only.
  Enforced: `lib/env.mjs:clients` + `lib/core.mjs:assertStagingEnvironment`.
  Verified: P1-3 guard tests.
- Lock ownership is token-checked with heartbeat; steal requires 30 min
  silence (>> clamped 15-min resumer wall clock); an ex-holder's release
  cannot remove the new owner's lock. Enforced: `lib/core.mjs:acquireLock`.
  Verified: P1-1 regression sequence.
- Reconciliation enforces baseRevision (stale run cannot overwrite a
  newer extracted value) and run-sequence fencing (late older run
  quarantined). Verified: P1-4 regression tests.

## Future backend (UNVERIFIED — design targets, not guarantees)

These bind the separate backend repo when it is built; nothing in this
repo enforces them today. Source: `docs/intelligent-application-engine/phase-0-architecture.md`.

- `UNVERIFIED` Authorization is centralized server-side per request
  (Firebase ID token, `verifyIdToken(checkRevoked=true)`, membership
  checked per request); cross-application access behaves as not-found.
- `UNVERIFIED` Firestore is backend-only (deny-all client rules);
  DocumentCore credentials live only in backend secret storage, never in
  the browser.
- `UNVERIFIED` Durable orchestration: write-ahead intent in Firestore,
  deterministic idempotency keys, outcome-unknown resolved by externalRef
  lookup, backend dedupe beyond DocumentCore's 24h idempotency TTL,
  Cloud Tasks + bounded sweep, Retry-After/backoff/max-duration
  escalation, no webhooks.
- `UNVERIFIED` Partner generation fencing (including A→B→A), removed-
  partner and post-submission quarantine, applied-run registry.
- `UNVERIFIED` Invitations are hashed-token + verified-email +
  transactional claim; no self-signup into an application.
