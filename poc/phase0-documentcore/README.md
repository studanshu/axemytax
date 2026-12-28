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
# after cleanup archived config v1, a rerun publishes v2 (never resurrects v1):
# export PHASE0_CONFIG_VERSION=2
# intentional new processing of the same slot AFTER the prior run applied:
# PHASE0_SEQUENCE=2 (new logical operation; starter archives the applied
# state and starts fresh — script-tested). Partner replacement:
# PHASE0_GENERATION=2. While a prior intent is unresolved (any receipts
# state) the starter fails closed and directs to resume-poc.mjs; retries
# reuse the persisted intent — never bump these to escape an
# outcome-unknown.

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
node complete-identification.mjs --validate-only  # state shape + org/document/run binding + server-packet identity + heartbeat fencing probe + evidence validation (extends lease by preserving remaining time; completes nothing)
node complete-identification.mjs                  # re-verifies everything, then completes via poll.mjs; refuses on any mismatch, rotated/stale token included
node resume-poc.mjs           # poll -> fetch result -> reconcile -> applied-marker
node cleanup.mjs              # soft-delete document, archive config, report leftovers
```

State, evidence and the claim/result files live in `.local/` (gitignored,
state file mode 0600; claim/result chmod 0600 by the completion helper).
Nothing in `.local/` is ever committed.

Environment guard: every mutating script fails closed unless the base URL
is the allowlisted staging URL, the SDK version is exactly 0.18.0, and the
**actual authenticated organization** (read back from the server under the
org-admin credential, cross-checked against any configured org id) is
`document-core-agent-staging`. The consumer credential's org is likewise
read back by a server read scoped to it, and completion additionally
requires the worker credential (`DOCUMENT_CORE_WORKER_CREDENTIAL` or the
credentials file's `workerCredential`) whose org is verified by fetching
the task packet under it — mismatch or unverifiable fails closed. A
deliberate non-staging run requires `PHASE0_ALLOW_NON_STAGING=1` —
reviewed, never routine.

Locking: starter, resumer, cleanup, bootstrap and completion all take the
ONE common `state.lock`, heartbeat for the whole hold, and assert
ownership before every external mutation and every local-state write;
every external call carries a bounded timeout. The owner record is
staged and renamed into place, so the protocol never intentionally
publishes an empty lock; an aged empty/corrupt legacy lock is still
takeover-able. Stale takeover (30 min heartbeat silence) renames the
aged lock aside — in the tested races on a local POSIX filesystem one
contender wins that rename, the moved owner is verified, and a mismatch
restores best-effort and fails closed (a third process claiming in the
restore window displaces the fresh owner, whose fencing aborts it
before its next mutation; availability is lost in that window). A stale
owner's heartbeat/release/assert are rejected in the tested
interleavings. Not proven: network filesystems, clock skew between
contenders, a holder paused past the stale horizon mid-mutation. A
crashed holder therefore blocks resume until the silence horizon; that
is the protocol, not a leak.

Absence-as-agreement rule (rounds 3–5): identity is only ever
established by a value present on both sides and equal. Absent
externalRef/orgId/pins/tokens/lease/receipts, corrupt persisted state
(NaN/string/absent numbers or shapes), a present-but-corrupt state
file, bootstrap preflight 404s, and cleanup not-founds all fail closed
with named errors — never default, never agree, never report success.
Every acceptance/envelope/cleanup identity is judged the same way
(round 4): one shared start-acceptance check (starter + same-key
replay: runId/status/documentId/effectiveProcessing pins
present-and-equal), status/result envelopes bound to the persisted
run/document/pins (result also mappingResult org + pinned profile,
required mapping fields resolved — an empty mapping never applies),
cleanup archives each config at its own pin, bootstrap
created/published/archived records carry org identity, and the
starter decision is org-bound (authenticated org read back before any
already-started/applied report). Fields the real server does not carry
are scoped facts, present-judged if they ever appear (staging shape
probe 2026-12-28): no envelope-level `orgId` (org lives in
`mappingResult.orgId`), no `documentTypeVersion` in
`effectiveProcessing` (adoption compares it via `typeResolution`), no
`orgId` on the delete response (`id` + parseable `deletedAt` judged).
Round 5: deterministic intent identity is recomputed, never
shape-trusted (keys, externalRef type/id, pinned SDK, content hash,
seed-derived ids, baseRevisions snapshot bounded by the application);
adoption merge never overwrites a present carrier (disagreement
poisons the candidate); every present identity carrier on
acceptance/envelope/mapping/extraction/claim/result is judged, with
required envelope kind/org and per-surface status whitelists
(acceptance garbage/failed and heartbeat `expired` fail closed; real
staging heartbeat status is `running`); bootstrap compares
created/published content, validation errors fail even with
`valid:true`, and a resolved-null get fails closed; the upload
receipt must carry this operation's externalRef (type/deletedAt
judged); `isNotFound` requires 404 AND a compatible code; the
workspace register must be non-empty with exact truncation coverage.
Scoped present-judged carriers (envelope `id`/`runId`, extraction
absence, delete/archive extra fields) are not verified server
guarantees.
Round 6: `baseRevisions` is bound into the idempotency-key identity
(any snapshot edit breaks recomputation); known constants (slot
`partner-pan`, pinned `pan@1`, fixture content hash) and strict-key
local state shape are judged, and the starter compares the intent
`baseUrl` against the authenticated environment; adoption fails
closed when any same-document candidate is unreadable/conflicting,
and adopted partial/manual-review stops persist
`receipts.adoptionStatus` so a rerun reaches the same stop; present
carriers incl. present-null are judged everywhere (scoped legit
nulls only where shape-probed); `isNotFound` requires agreeing 404
carriers; cleanup judges archive content and bootstrap judges the
derived policy views exactly instead of stripping them; decisions
require valid state (one judging path); the workspace register must
match the real 7-kind shape carrying `pan@1 published`. Fake-SDK
validate is schema-shape only, not server publish-rule parity.
Staging seed phase0-007/config v7: bootstrap published v7
content-verified; starter upload then hit 429 idempotency-in-flight
(outcome-unknown, intent persisted) and provider requests stopped —
completion/cleanup/queue for round 6 are unverified. Recovery from
that state is externalRef lookup, never an upload-key replay: resume
adopts a unique coherent document match, and not-found stops exit 5
for manual reconciliation (never re-upload). Pre-round-6 state files
fail key recomputation by design.
Round 7 (offline/fake only — no DocumentCore/staging contact this
round after the 429 hard stop; staging completion remains unverified,
gate item 10 partial): `baseRevisions` is judged against the fixture
constant `{panNumber:0,name:3,fatherName:5,dateOfBirth:2}` so
tamper-plus-key-recomputation cannot launder it; field
source/value/tombstone/provenance coherence is judged and the
reconcile freshness fence covers empty as well as extracted;
adoption merge present-null carriers poison instead of being
merge-erased; every present identity carrier is judged on acceptance
(mappingResult/extraction included), envelope, eff, claim/result/
packet, externalRef-recovery documents, upload/delete/heartbeat/
bootstrap-validation (tenant/application/partner/slot/type/status/
stage/provider forms included, strict typeResolution/pinned-kind
shapes); `isNotFound` requires every present code/status carrier to
agree on absence; explicit-undefined and symbol-keyed carriers are
corrupt; a foreign starter request is never fresh; the workspace
register judges version coherence/duplicates and config comparison
judges server timestamps; the fake SDK rejects negative limits,
deleted/other-org/v999 starts, complete results for failed runs,
archived republishing and delete restamping.
Round 8 (offline/fake only — no DocumentCore/staging contact this
round after the 429 hard stop; staging seed phase0-007 completion
remains unverified, gate item 10 partial): flat pin carriers
(`mappingProfileId/Version`, `processingPolicyId/Version`, profile/
policy aliases, nested pin objects) are judged in the one identity-
context judge on every surface — acceptance, envelope, adoption
candidate, completion claim/result, mapping/extraction (nested
`document` record included), packet, document, upload wrapper,
heartbeat and bootstrap validation; `deletedAt`/`deleted` stamps on
live records fail closed (cleanup's delete response is the sole
allowDeletedAt surface); kind/stage/stageType vocabulary is declared
per surface (acceptance kind `result` / stage `classification` are
foreign identity); contract/output-schema version must be `"1"` and
server timestamps must parse and cohere; a `documentType` object must
carry both id and version with no explicit-undefined alias
laundering. `isNotFound` judges nested carriers recursively within
bounded depth/node caps (response.data / error / cause / body /
details …, cycle-safe). Persisted-state coherence: receipt flags
(`startReplayed`, `recoveredByExternalRef`,
`recoveredAfterRetentionExpiry`) require the identity they describe,
conflicts must name this operation's run/partner/generation/
document/slot/sequence with kind/field/marker-outcome coherence, and
`appliedRuns` is exactly `[]` before the marker and exactly
`[marker runId]` after it. Regression suite
`test/review-round8.test.mjs` (11 tests, 0/11 on 56a433d before the
fix, script-level starter/resume/heartbeat/state sequences included).
Round 9 (offline/fake only — no DocumentCore/staging contact this
round after the 429 hard stop; staging seed phase0-007 completion
remains unverified, gate item 10 partial): per-surface carrier
allowlists replace denylist enumeration. Every judged surface —
acceptance, envelope, adoption candidate, eff/stages/attempts,
mapping/input/provenance, extraction/classification, claim/result,
packet/input, document/nested document, and the judge-only upload
wrapper, heartbeat and bootstrap validation (now core judges, not
script-local subsets) — declares its legitimate carriers, including
shape-probed ones (real eff present-null routing carriers, packet
input `documentId` form, heartbeat `running`). Unknown carriers
fail closed scoped: a real server carrier that has not been
shape-probed is rejected until a probe evidences it and a judging
rule is added. Symbol-keyed, non-enumerable, inherited and non-plain
carriers are corrupt; a nested document must positively carry id +
type; versionless string profile/policy pins are partial identity
(`documentType` string remains scoped type-only, like flat `type`);
upload `status: "deleted"` and nested mapping/extraction/eff/run/
references foreign carriers refuse before any receipt persists or
poll runs. `isNotFound` walks the whole error graph (bounded,
cycle-safe) judging code/type/status carriers anywhere, including
`meta`/`context`/`extra` and `error_code`. Persisted marker outcome
must cohere with the pan field, slotState, conflict kinds, receipts
and marker time as the one atomic reconcile write. Server
timestamps are strict full-ISO and not future (year-only/date-only/
impossible/future refuse); BigInt/circular carriers judge invalid
instead of throwing during error formatting; cleanup judges the
delete response whole (no status stripping), `deletedAt` must
cohere with `createdAt`/`updatedAt`, and the `allowDeletedAt`
allowance never propagates to nested records. Regression suite
`test/review-round9.test.mjs` (14 tests, 0/14 on bc2a21a before the
fix, script-level upload/heartbeat/validation/cleanup/state
sequences included; full POC 183/183, site 20/20).
Round 10 (offline/fake only — no DocumentCore/staging contact this
round after the 429 hard stop; staging seed phase0-007 completion
remains unverified, gate item 10 partial): allowlisted-but-unjudged
carriers are judged or removed per surface — the status trio
(`status`/`runStatus`/`mappingStatus`) and `mappingRunId`/
`extractionId` are no longer identity-base carriers; each surface
re-adds only what it judges (status vocabulary, run/mapping-status
coherence against the carrying status, `mappingRunId` corroborated
across surfaces or equal to the mapping id — a sole carrier is
unbound, corroborated agreement is server-consistent identity, not
an authority — and `extractionId` bound to the extraction/mapping
input). Heartbeat `claimId` is compared to the claim (threaded from
the completion script); a present extraction must positively carry
org + document + status/resolution (id optional, round-8 shape);
mapping input singular `extractionId` is compared against the
plural list/extraction and alone is unbound; provenance
field/targetPath/source must bind to the target (confidence-only is
partial identity). Eff stages and attempts share one stage-routing
judge (strategy/requestedStrategy/provider object+id/fallback/
workerPool/source/maxAttempts pinned per stage; attempt status is an
attempt outcome vocabulary; stage status trio is foreign);
non-empty `fallbackHistory` is unjudgeable routing history (no
probed entry shape) and BigInt/non-finite/accessor/non-enumerable
carriers judge invalid in the deep walk, never throw out of receipt
serialization. `isNotFound` judges VALUES whole-graph with no
spelling enumeration: any foreign-code token string anywhere
vetoes absence, carrier-shaped keys must carry absence values,
containers must be containers, Map/Set entries, array extra
properties and inherited/non-enumerable/symbol carriers are walked
(scoped: a legitimate error mentioning a foreign token in
message/URL, or a carrier-shaped field describing something other
than the error, fails closed until shape-probed). Legit breaks
fixed: validation `id` is allowlisted and judged (references
kind/id bound together), and cleanup `deleted: true` is judged
under the threaded cleanup-only allowance (never nested); cleanup
evidence persists/prints only id + `deletedAt` + status, never the
whole delete response or mapping output. Quarantined marker reason
must follow reconcile precedence (partner-removed >
post-submission > legacy > stale sequence); workspace summary must
be empty and `defaultPipeline` timestamps-only (allowlisted, not
denylisted), register version timestamps cohere with the entry, and
reference kinds are vocabulary-judged; prototype pollution
(Object/Array/Error/Map/Set, enumerable or not) makes judged
records and `isNotFound` fail closed. Regression suite
`test/review-round10.test.mjs` (12 tests, 0/12 on 10be2e1 before the
fix, script-level cleanup/heartbeat/bootstrap sequences included;
full POC 195/195, site 20/20).
Round 11 (offline/fake only — no DocumentCore/staging contact this
round after the 429 hard stop; staging seed phase0-007 completion
remains unverified, gate item 10 partial): `isNotFound` judges
VALUES, not foreign tokens — unknown code-shaped strings (single
token, slash/at included) and numbers other than a status-carrier
404 veto absence anywhere (hint/items/Map/Set), absence strings are
exact, functions/explicit-undefined/holes are invalid carriers,
scalar carriers and strict containers are shape-judged, aliased
nodes are rejudged per key context (true cycles only are not
re-entered), and status proof comes only from a status carrier
(numeric 404 or exact `"404"`; code/type 404 vetoes). Only narrow
key-scoped vocabularies (id, content-type, timestamp, method, URL,
error name, prose message/detail) carry benign non-absence values;
unprobed single-token values fail closed scoped. Mapping input
`extractionIds` is exactly `[bound extraction id]` and singular
`extractionId` exactly that id, bound to the extraction record —
never list membership, never self-corroborating without a record.
String/Number/Boolean/BigInt/Symbol prototype pollution fails
closed; explicit undefined in the deep carrier walk is corrupt.
Regression suite `test/review-round11.test.mjs` (4 tests, 0/4 on
960d9a4 before the fix; full POC 199/199, site 20/20, build green).
Round 12 (offline/fake only — no DocumentCore/staging contact this
round after the 429 hard stop; staging seed phase0-007 completion
remains unverified, gate item 10 partial): `isNotFound` judges key
NAMES as well as values — foreign-vocabulary object/array-extra/Map
keys (`tenantMismatch: true`, `quotaExceeded: null`,
`meta: {forbidden: true}`, `errors: {quota: ..}`) and polarity keys
(`found/exists/available/success: true`, `missing/absent: false`)
veto absence whatever benign value they carry. Status proof is an
exact carrier set (`status`/`statusCode`/`status_code`/`httpStatus`/
`httpStatusCode`/`http_status`/`http_status_code`, numeric or exact
`"404"`); `statusId`/`statusAt`/`statusText`/`fooStatus`/
`statusFoo`/`responseStatus` 404 never proves and vetoes beside a
proof, numeric/string coherent (those keys still carry their own
id/timestamp/prose vocabularies). Prose is only a
message/detail/details/title/statusText vocabulary, foreign prose
vocabulary includes payment/insufficient/billing, and a prose
mention of a non-404 status code vetoes; generic prose beside an
exact proof is a conscious accept (human text, not a carrier).
Total entries (scalar properties, Map/Set entries, array elements,
≤512) and scalar/key text length are bounded whole-graph — judging
stops at the bound, though enumerating a huge object's own names
remains O(n) in the runtime (~0.1s at 200k). `stack` is judged, not
skipped: non-string stack vetoes and non-frame stack lines are
foreign-scanned on plain objects exactly as on Errors (frame lines
carry paths, not semantics). Conscious fail-closed, disclosed:
full axios errors, RFC 9457 problem details and raw header maps are
not shape-probed and are thrown, never treated as absence, until a
probe evidences them; likewise an error carrying `deletedAt`/
`validationErrors`-style foreign key names. Function/Promise/Date/
RegExp prototype pollution joins the fail-closed set (other exotic
prototypes stay out — values of those types fail closed as
non-plain/exotic carriers). Regression suite
`test/review-round12.test.mjs` (5 tests, 0/5 on bbb5d74 before the
fix; full POC 204/204, site 20/20, build green).
Round 13 (offline/fake only — no DocumentCore/staging contact this
round after the 429 hard stop; staging seed phase0-007 completion
remains unverified, gate item 10 partial): `isNotFound` key/prose
judging is default-deny, not denylist — keys are an exact allowlist
of shape-probed legit carriers and an unknown key vetoes whatever
value it carries (boolean/null/absence string/container; synonym
keys like `wrongOrg`/`notAuthorized`/`suspended`/`accountClosed`
included, object/array-extra/Map alike), and prose must be
absence-shaped (word allowlist + absence marker or the status-404
phrase shape; synonym prose and generic prose veto — the round-12
generic-prose conscious accept is tightened away). Polarity keys
carry exactly one absence-consistent boolean (`notFound`/
`isNotFound: true` legit, null/string/container vetoes);
`AggregateError` is a legit shape with judged `errors`; stack
frame lines are vocabulary-scanned (token combos, `node:internal`
stripped), non-frame lines absence-shaped, and only the genuine
V8 Error stack accessor is ever read (plain/custom getters never
invoked); Proxy nodes (revoked included) veto in `isNotFound` and
the core carrier judges; `AggregateError.prototype` pollution
fails closed (other exotic prototypes disclosed out of set, their
values fail closed as exotic carriers). Bounds scope: enumerable
overflow bails during iteration and Map/Set/array sizes pre-check,
but materializing a huge object's own non-enumerable/symbol names
remains runtime O(n); judging stops at 512 entries. Disclosed
legit breaks, fail-closed until shape-probed and allowlisted with
a rule: unknown carriers (`note`/`hint`/`documentId`/`createdAt`/
server header), subclass error names, generic prose. Regression
suite `test/review-round13.test.mjs` (6 tests, 0/6 on 1ce39d5
before the fix; full POC 210/210, site 20/20, build green).
Round 14 (offline/fake only — no DocumentCore/staging contact this
round after the 429 hard stop; staging seed phase0-007 completion
remains unverified, gate item 10 partial): prose polarity is
structured (a not/no governing missing/absent vetoes
message/detail/stack — "document is not missing" and "no missing
document" assert presence); allowlisted-key values are judged
vocabulary (id/url synonym segment scan incl. camel/kebab/
concatenated/percent-encoded forms, content-type exact media
allowlist `application/json`/`application/problem+json`/
`text/plain` with optional charset — unprobed media types fail
closed, disclosed); judging never invokes Proxy traps (every
guarded judge descriptor-scans its judged graph for Proxy
carriers — nested/Map/Set/symbol/accessor/prototype — before
reading a field, `identityContextErrors`/`symbolKeyErrors`
early-return, zero trap calls); status carriers are scalar (a
container under status vetoes) and the prototype-chain
constructor is judged (`TenantMismatchError`/`ForbiddenError`
beside a 404 veto whatever their name reads, `NotFoundError`
pinned legit as the SDK absence class; renamed-constructor
residual disclosed). Regression suite
`test/review-round14.test.mjs` (5 tests, 0/5 on a145a10 before
the fix; full POC 215/215, site 20/20, build green).
Operator env defaults that remain (seed, config/generation/sequence,
state dir, SDK/poll paths) are explicit operator choices bound into
persisted identity and fail-closed decisions, not agreement by
absence; API-level defaults (`pinnedFor`/`configDefinitions`/
`sampleApplication`) were removed.

## Crash points and resume behavior

| Crash point | Persisted before crash | Resume behavior |
|---|---|---|
| Before intent write | nothing | Re-run `run-poc.mjs`; no network mutation happened yet (read-only org verification may have) |
| Starter re-run over existing intent (any receipts state, incl. expired no-receipt) | intent (+ maybe receipts) | Starter fails closed and directs to `resume-poc.mjs`; intent is never overwritten/archived while unresolved, so a committed-but-unreceipted upload is recovered by lookup, never duplicated. Archive-and-fresh only after applied (new sequence/generation/seed) |
| After intent, before/during upload | intent + deterministic keys | Outcome-unknown upload: lookup by `externalRef` (identity includes generation+sequence), adopt only a unique live match, multi-match fails closed; never re-upload; not found → stop for manual reconciliation |
| After upload, before documentId receipt | intent (+ maybe no receipt) | Same externalRef lookup recovers the documentId |
| After documentId receipt, before/during start | intent + documentId | Inside 24h retention: replay `fullProcessing.start` with the **same** key. At/after expiry (or `writtenAt` far in the future — clock skew): look up the document's runs, adopt only a uniquely *positively* identified run (pins present+equal, declared type, document identity, created at/after intent); an unpinned unrelated run is never adopted; never blind resubmission |
| After start, before runId receipt | intent + documentId | Same-key replay (inside retention) returns the same runId (deduped, detected — never implicit `force`); expired → run lookup as above |
| After runId receipt (normal exit) | intent + documentId + runId | `resume-poc.mjs` polls status (bounded iterations + wall clock, Retry-After honored) |
| While awaiting-agent | runId | Resume exits 3 with the manual-poll instructions; identification completed out-of-band, then resume again |
| While awaiting-manual-review | runId | Resume stops and surfaces (exit 6); never polls through a human decision |
| After result fetched, before applied-marker | runId | Re-fetch + reconcile; applied-run registry makes re-delivery a no-op |
| After applied-marker | marker + reconciled application | Resume reports already-applied; duplicate delivery is a no-op |
| Concurrent starter/resumer/cleanup | one common `state.lock` + owner token | Second writer fails closed (exit 4) in tested interleavings; every holder heartbeats for the whole hold; steal only after 30 min silence by renaming the aged lock aside (one winner in tested local-POSIX races; aged empty/corrupt lock also takeover-able); ex-holder heartbeat/release/assert rejected; ownership loss mid-cleanup aborts with no evidence write |
| Polling bound exhausted | runId + last status | Explicit non-success: exit 9 `polling-exhausted`; state persisted, later resume continues |

Idempotency keys are deterministic:
`hash(logical operation + fixture seed + application/partner/slot +
generation + sequence + content hash + pinned config versions +
baseRevisions snapshot)`,
namespaced per operation (upload ≠ start). A retry reuses the key;
intentional new processing (new sequence/generation, including
A(gen1)→B(gen2)→A(gen3) with identical content) gets a different key.
DocumentCore idempotency records have a 24h retention horizon: inside it
the same key replays; at/after expiry recovery reconciles by
externalRef/run lookup before any mutation — blind resubmission and
fresh keys are never the recovery path.
