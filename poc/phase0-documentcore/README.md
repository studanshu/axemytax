# Phase 0 DocumentCore POC — NON-PRODUCTION, disposable

Proves the durable shape of AxeMyTax Intelligent Application Engine Phase 0:
write-ahead intent → upload → full-processing start → **process exits** →
separate resume process → manual agent polling → fetch result → reconcile
into a provisional LLP partner model → duplicate-delivery no-op → cleanup.

This is not production code and must not grow into it. Migration path: the
reconcile/idempotency/state semantics in `lib/core.mjs` move into the future
separate backend repo, where Firestore transactions + Cloud Tasks replace
the local `.local/state.json` file and lock. The site (`src/`) has no
dependency on this directory and this directory has none on the site.

## Facts this POC is built on (verified 2026-12-27)

- Staging `https://document-core-api-601209013010.asia-south1.run.app`,
  health v0.18.0, existing org `document-core-agent-staging`.
- `pan` document type v1 published, fields
  `panNumber/name/fatherName/dateOfBirth`. No published mapping profiles,
  use cases, policies or variants existed before this POC (an archived
  specimen profile predates it; read-only check 2026-12-27).
- Worker stages: classification + information-identification (no mapping).
  Providers: external-ai-agent (worker-pull), google-docs OCR, deterministic
  extraction for bank-statement only — so the PAN route here is **AI
  extraction + deterministic mapping**. (The reference tax bundle's
  deterministic PAN route would fail in this org; do not copy it.)
- `@studanshu/document-core-sdk` 0.18.0 is **not published** (GitHub
  Packages 404; stale `.npmrc` tokens 401 — do not mint/fix tokens here).
  The POC loads the local SDK dist via `DOCUMENT_CORE_SDK_PATH`
  (default: sibling `document-core/packages/sdk/dist/index.js`) and records
  SDK version + document-core commit + staging version in run evidence.
- Classification is **skipped via declared document type**;
  identification is the AI stage exercised, mapping is deterministic.
  No AI-mapping claim. Identification is authored by an interactive agent
  acting as external AI worker from packet OCR text; unattended production
  agent operation is undecided/unproven. No accuracy figures.
- Synthetic fixture, format-valid, not verified non-existent; text-layer
  PDF, scanned-image OCR quality unexercised.
- The polling hook stays disabled; only one-off manual polling below.
- Cleanup semantics: document **soft-delete only**; config **archived**
  (published versions are immutable and remain archived — never claim
  deleted/cleaned up).

## Commands (exact)

Secrets are never arguments and never printed. Either set
`DOCUMENT_CORE_BASE_URL` + `DOCUMENT_CORE_ORG_ADMIN_API_KEY` +
`DOCUMENT_CORE_CONSUMER_API_KEY` in the environment, or point
`DOCUMENT_CORE_CREDENTIALS_FILE` at the existing staging credentials file
(values are read inside the script process only — no shell eval, no secret
string in any command):

```bash
cd ~/workspace/axemytax/poc/phase0-documentcore
export DOCUMENT_CORE_CREDENTIALS_FILE=$HOME/workspace/document-core-agent/credentials.json
# optional: export DOCUMENT_CORE_SDK_PATH=$HOME/workspace/document-core/packages/sdk/dist/index.js
# optional fresh fixture namespace after a cleaned-up run: export PHASE0_FIXTURE_SEED=phase0-002

node --test test/*.test.mjs   # offline, no credentials needed
node bootstrap-config.mjs     # discover-first, hash-compare, fail on drift
node run-poc.mjs              # write-ahead intent, upload, start, EXIT
node resume-poc.mjs           # separate process; exits 3 when awaiting-agent
```

When `resume-poc.mjs` reports `awaiting-agent`, run the bounded manual
poll loop. Author identification **only from `packet.input.extractedText`**,
never from fixture memory, and validate evidence quotes programmatically
as verbatim OCR substrings before completing:

```bash
node ~/workspace/document-core-agent/poll.mjs status
(umask 077; node ~/workspace/document-core-agent/poll.mjs claim --limit 1 > .local/claim.json)  # claim carries fencing token: 0600
# read packet.input.extractedText in .local/claim.json; author .local/result.json:
# {fencingToken, inputFingerprint, contractVersion:"1", model:"<model used>",
#  output:{contractVersion:"1", fields:{<path>:[{rawValue, confidence,
#    evidence:{page:null, quote:"<exact OCR line>"}}]}}}
node complete-identification.mjs --validate-only  # required fields + value-quote binding + specificity
node complete-identification.mjs                  # validates again, then completes via poll.mjs; refuses on invalid evidence
node resume-poc.mjs           # poll -> fetch result -> reconcile -> applied-marker
node cleanup.mjs              # soft-delete document, archive config, report leftovers
```

State, evidence and the claim/result files live in `.local/` (gitignored,
state file mode 0600; claim/result chmod 0600 by the completion helper).
Nothing in `.local/` is ever committed.

Environment guard: every mutating script fails closed unless the base URL
is the allowlisted staging URL, the SDK version is exactly 0.18.0, and the
org id (when known) is `document-core-agent-staging`. A deliberate
non-staging run requires `PHASE0_ALLOW_NON_STAGING=1` — reviewed, never
routine.

## Crash points and resume behavior

| Crash point | Persisted before crash | Resume behavior |
|---|---|---|
| Before intent write | nothing | Re-run `run-poc.mjs`; no network happened yet |
| After intent, before/during upload | intent + deterministic keys | Outcome-unknown upload: lookup by `externalRef`; never re-upload under a fresh key; not found → stop for manual reconciliation |
| After upload, before documentId receipt | intent (+ maybe no receipt) | Same externalRef lookup recovers the documentId |
| After documentId receipt, before/during start | intent + documentId | Replay `fullProcessing.start` with the **same** deterministic idempotency key; server replays stored acceptance or starts once |
| After start, before runId receipt | intent + documentId | Same-key replay returns the same runId (deduped, detected — never implicit `force`) |
| After runId receipt (normal exit) | intent + documentId + runId | `resume-poc.mjs` polls status (bounded iterations + wall clock, Retry-After honored) |
| While awaiting-agent | runId | Resume exits 3 with the manual-poll instructions; identification completed out-of-band, then resume again |
| While awaiting-manual-review | runId | Resume stops and surfaces (exit 6); never polls through a human decision |
| After result fetched, before applied-marker | runId | Re-fetch + reconcile; applied-run registry makes re-delivery a no-op |
| After applied-marker | marker + reconciled application | Resume reports already-applied; duplicate delivery is a no-op |
| Concurrent resumers | lock dir + owner token | Second resumer fails closed (exit 4); holder heartbeats each poll; steal only after 30 min silence (>> clamped 15-min max wall clock); ex-holder release cannot remove the new owner's lock (token-checked) |

Idempotency keys are deterministic:
`hash(logical operation + fixture seed + application/partner/slot + content
hash + pinned config versions)`, namespaced per operation (upload ≠ start).
DocumentCore idempotency records have a 24h TTL horizon; the production
backend must dedupe beyond it with its own applied-run registry and
externalRef lookup — a fresh key is never the recovery path.
