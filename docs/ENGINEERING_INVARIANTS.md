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
  before any network *mutation* (read-only credential/org verification
  precedes it); receipts after each step. The starter is retention-aware
  like the resumer: an existing unresolved intent in any receipts state
  is recovered by lookup/reconcile, never overwritten; archive-and-fresh
  only after applied with a changed logical identity. Enforced:
  `run-poc.mjs`, `lib/core.mjs:atomicWriteJson/decideStarter`. Verified:
  staging reruns + script-level expired-no-receipt starter probe
  (`test/review-round2.test.mjs`).
- Idempotency keys are deterministic, namespaced per operation, and bound
  to logical-operation identity (generation + run sequence): retries
  replay, intentional reprocessing differs, A(gen1)→B(gen2)→A(gen3) never
  collides. Outcome-unknown recovery is retention-aware: same-key replay
  inside the 24h horizon, externalRef/run lookup + reconcile at/after
  expiry, never blind resubmission or a fresh key. Expired-start
  adoption requires positive identity (pins present+equal, declared
  type, document, created-at/after-intent); future `writtenAt` beyond
  clock-skew tolerance resolves by lookup, never replay; keys are
  canonical-JSON encoded (pinned key order cannot fork identity).
  Enforced: `lib/core.mjs:idempotencyKey/decideResume/decideStarter/
  selectExternalRefMatch/selectExpiredStartRun`, `resume-poc.mjs`,
  `run-poc.mjs`. Verified: boundary/skew probes (injected clock) +
  script-level crash tests (kill -9 after server commit) + unpinned-run
  adoption probe + staging reruns.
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
  normalized), minimum specificity (no single-letter names), no
  contradictory candidates, confidence present and in (0, 1]. Enforced
  in the completion path itself (`complete-identification.mjs` refuses
  to complete on invalid evidence), not only documented. Verified:
  regression probes + staging manual polls.
- Environment-confusion guard: mutating POC scripts fail closed unless
  base URL = allowlisted staging, SDK = 0.18.0, and EVERY credential
  (org-admin workspace read-back, consumer server read scoped to the
  consumer key, worker task read-back under the worker credential at
  completion) authenticates as the staging org; unverifiable fails
  closed; explicit `PHASE0_ALLOW_NON_STAGING=1` override only.
  Enforced: `lib/env.mjs:clients` + `lib/core.mjs:assertStagingEnvironment`.
  Verified: guard tests + script-level wrong-consumer/wrong-worker-org
  probes (poll never invoked) + staging rerun.
- ONE common lock (`state.lock`) covers every mutation of the same POC
  state (starter/resumer/cleanup/bootstrap/completion); every holder
  heartbeats for the whole hold, ownership is token-checked,
  heartbeat/release/assertOwned reject stale owners, assertOwned is
  validated BEFORE every external mutation and every local-state write,
  and external calls carry bounded timeouts. The owner record is staged
  + renamed into place (protocol never intentionally publishes an empty
  lock); stale takeover (30 min silence, aged empty/corrupt legacy lock
  included) renames the aged lock aside: one winner in tested local-
  POSIX races, moved owner verified, mismatch restores best-effort +
  fails closed (restore-window third claimant displaces the fresh
  owner, whose fencing aborts it before its next mutation —
  availability lost in that window; network filesystems, clock skew and
  paused holders unproven). Enforced:
  `lib/core.mjs:acquireLock/stateLockPath` + all scripts. Verified:
  script-level starter-vs-resumer/cleanup concurrency, 8-way takeover
  races (valid + empty lock), stale-owner and cleanup-ownership-loss
  probes.
- Reconciliation checks applicationId, fences ordering per document slot
  (generation+sequence ≥ 1; PAN+Aadhaar completing sequentially out of
  order both apply, same-slot stale quarantines), and judges field
  freshness against per-field baseRevisions snapshots (scalar
  max-of-revisions removed; NaN/negative snapshots rejected; missing
  snapshot fails closed without advancing the slot sequence; unknown
  field source preserved with conflict; legacy scalar slot state
  quarantines for manual migration, never order-dependent seeding).
  Conflicts (quarantine included) persist documentId. Verified:
  reconciliation class probes.
- Worker completion is bound to the persisted document+run and the actual
  authenticated organization (server-stamped claim org cross-checked
  against workspace identity and persisted intent org); fencing token +
  input fingerprint must be present on the claim and equal on the result
  (absent-on-both is not a match); completion is additionally bound to
  the server-issued packet identity (fingerprint, lease within heartbeat
  drift and unexpired, stage, contract, pinned document type id+version,
  OCR text — present on the server packet and equal two-sided) and the
  token itself is server-validated by the fenced heartbeat probe
  (remaining lease preserved) before any completion mutation, so a
  rotated/stale/absent token fails closed even when local claim/result
  files agree with each other. Enforced:
  `lib/core.mjs:verifyClaimBinding/verifyCompletionFencing/
  verifyServerPacketBinding`, `complete-identification.mjs`,
  `lib/env.mjs:clients` (per-credential org read-back). Verified: unit +
  script-level rotated-lease/rotated-token/wrong-org/unrelated-document/
  absent-token probes (poll never invoked) + staging rerun.
- Polling exhaustion is an explicit non-success outcome (exit 9
  `polling-exhausted`), never silent success. Evidence validation rejects
  empty-normalized values and field-format-invalid values. Verified:
  script-level exhaustion test + evidence probes.
- Absence-as-agreement is prohibited as a class (round 3): identity is
  only established by a value present on both sides and equal
  (`presentEqual` + shape validators in `lib/core.mjs`). Absent/partial
  pinned versions (adoption compares `documentTypeVersion` two-sided),
  externalRef, orgId, keys, receipts, claim identity, or config identity
  fail closed; corrupt persisted/application state (NaN/string/absent
  numbers, status, removed, slot state, field records, duplicate
  partner ids) is rejected before fences are judged; a present-but-
  corrupt state file is never "fresh"; bootstrap preflight 404/truncated
  register and cleanup not-found/absent receipts are failures, never
  success; canonical encoding distinguishes absent/undefined/NaN from
  empty/null. Lock claims are scoped to what probes prove (local POSIX
  races, fencing abort before next mutation; network filesystems, clock
  skew, paused holders unproven). Verified:
  `test/review-round3.test.mjs` (unit + script-level sequences; rotated-
  token sequence reproduced on previous head, poll invoked there,
  rejected after) + staging rerun. Round 4 extends the same class to
  every acceptance/envelope/cleanup identity: one shared
  start-acceptance check (starter + replay), status/result envelopes
  bound to run/document/pins (result: mappingResult org/profile +
  required fields resolved, empty mapping never applies), cleanup
  archives each config at its own pin, bootstrap created/published/
  archived org identity, org-bound starter decision,
  `tenant_mismatch`+404 never not-found, persisted-state shape
  (receipts required, binding/application/externalRef agreement),
  `__proto__` slot fencing persists, adoption status whitelist.
  Fields the real server does not carry (envelope `orgId`,
  `effectiveProcessing.documentTypeVersion`, delete-response `orgId`
  — staging shape probe 2026-12-28) are scoped facts, present-judged
  if they appear, never claimed as verified. Enforced:
  `lib/core.mjs:verifyStartAcceptance/verifyRunEnvelope/
  effectiveProcessingErrors/decideStarter/pocStateErrors`, all
  scripts. Verified: `test/review-round4.test.mjs` (17 tests, suite
  fails on previous head) + staging rerun seed phase0-005/config v5
  (same-key replay acceptance live-exercised after a 429
  idempotency-in-flight outcome-unknown).
  Round 5: deterministic intent identity is RECOMPUTED, never
  shape-trusted (keys from seed+binding+content+pins, externalRef
  type/id derived, SDK pinned, content sha256 hex, application/partner
  ids derive from seed, baseRevisions snapshot never ahead of the
  application field revisions — reconcile also conflicts an ahead
  snapshot and treats same-value extracted re-delivery as a no-op);
  adoption merge never overwrites a present carrier (record/envelope
  id/status/document/effectiveProcessing disagreement poisons the
  candidate); every present identity carrier on acceptance/envelope/
  mapping/extraction/claim/result/server-packet is judged, envelope
  `kind` and `expectedOrgId` are required, statuses are whitelisted
  per surface (acceptance garbage/failed never persists; heartbeat
  live-claim statuses only, real staging value `running`); bootstrap
  compares created/published CONTENT, validation errors fail even with
  `valid:true`, a resolved-null get fails closed; upload receipt
  requires externalRef and judges type/deletedAt; `isNotFound`
  requires 404 AND a compatible code; workspace register must be
  non-empty with exact per-kind truncation coverage; canonical
  encoding distinguishes Date and rejects symbol-keyed/non-plain
  objects; marker outcome/duplicateOutcome/appliedRuns and
  run-receipt acceptance identity are judged. Enforced:
  `lib/core.mjs:deterministicIntentErrors/pocStateErrors/decideStarter/
  reconcile/verifyStartAcceptance/verifyRunEnvelope/
  verifyCompletionFencing/workspaceHashExcludingPhase0`, all scripts.
  Verified: `test/review-round5.test.mjs` (16 tests, every sequence
  fails on previous head 4ab6bfa) + staging rerun seed
  phase0-006/config v6 (bootstrap created/published content verified
  against real responses, upload externalRef required and present,
  heartbeat `running` observed after a fail-closed first attempt,
  envelope/reconcile applied, cleanup document soft-deleted + config
  v6 archived across two invocations after a delete timeout, queue
  empty). Present-judged scoped carriers (envelope `id`/`runId`,
  extraction absence, delete/archive extra fields) remain scoped
  facts, not verified server guarantees.

  Round 6: baseRevisions is bound INTO the idempotency-key/intent
  identity (recomputable hash) — any edit to the snapshot breaks key
  recomputation, closing the tamper-base-to-current overwrite;
  known constants are judged in `pocStateErrors` (slot `partner-pan`,
  pinned `pan@1`, content hash equals the synthetic fixture hash) and
  locally authored state is strict-key at every level (extra carriers
  are corrupt); the starter request carries `baseUrl` and a foreign
  intent baseUrl never reports already-started; adoption uniqueness
  fails closed — any same-document candidate that is unreadable,
  conflicting or garbage blocks adoption, and an adopted
  partial/awaiting-manual-review persists `receipts.adoptionStatus`
  (judged coherently, rerun reaches the same stop, never corrupt);
  every present carrier incl. present-null is judged on acceptance/
  envelope/mapping/extraction/claim/packet/result (type carriers,
  typeResolution, pinnedVersions kinds, externalRef, run/mapping
  status agreement, stage identity), with legit nulls scoped to the
  shape-probed eff fields; `isNotFound` requires every present
  status carrier to agree on 404; cleanup judges archive CONTENT via
  `sameConfigContent`, and bootstrap's derived policy views
  (`stages`/`defaultFallback`) are judged exactly against the
  definition instead of stripped (a stage-config `provider` object is
  drift); `decideStarter`/`decideResume` require valid state — one
  judging path, no weaker decision; the workspace register must match
  the real 7-kind shape with full entries and positively carry
  `pan@1 published`; canonical `-0` is distinct from `0`. The fake
  SDK mirrors the 2026-12-28 shape probe (real register kinds/entries,
  derived policy views, pending derived from seeded runs, unseeded
  `getTask` not-found, heartbeat `running`, no type defaults);
  fake validate remains schema-shape only, not publish-rule parity.
  Verified: `test/review-round6.test.mjs` (15 tests, 0/15 on 66ea016
  before the fix) + full POC 140/140, site 20/20. Staging rerun seed
  phase0-007/config v7 was interrupted: bootstrap created+published
  v7 content-verified, then starter upload returned 429
  idempotency-in-flight (outcome-unknown; intent persisted, no
  receipts) and provider requests stopped for the task — run
  completion, cleanup and queue-empty are NOT verified for round 6;
  recovery is externalRef lookup (unique coherent match adopted,
  not-found exit 5), never an upload-key replay. Pre-round-6 state
  files fail key recomputation by design (manual archive after
  applied+cleaned).
  Round 7: `baseRevisions` judged against the fixture constant
  {panNumber:0,name:3,fatherName:5,dateOfBirth:2} (tamper +
  recomputed keys still corrupt); field source/value/tombstone/
  provenance coherence (empty = null/rev0/no provenance, cleared =
  null/tombstoned, extracted = normalized value with provenance
  naming this operation at base+1 under the applied marker) and the
  reconcile freshness fence covers empty+extracted; adoption merge
  present-null/shared-carrier disagreement poisons; every present
  identity carrier judged via one context judge (org/tenant/document/
  run/application/partner/slot/type/externalRef) on acceptance incl.
  mappingResult/extraction, envelope, eff (provider pinned per
  stage), claim/result/packet (deleted/status/type forms), recovery
  documents, upload/delete/heartbeat/bootstrap-validation, with
  strict typeResolution/pinned-kind/mapping-output shapes and status
  coherence (extraction failed beside complete, runStatus whitelist);
  `isNotFound` every present code/status carrier agrees; explicit-
  undefined/symbol carriers corrupt; foreign starter request never
  fresh; workspace version/latest coherence + duplicate rejection;
  config server timestamps judged; fake SDK fail-closed on negative
  limits/fallback deletion, deleted/other-org/v999 start, failed-run
  result, archived republish, delete restamp. Verified:
  `test/review-round7.test.mjs` (18 tests, 0/18 on ddc2407) +
  full POC suite. Round 7 was offline/fake only — no
  DocumentCore/staging contact after the 429 hard stop; staging
  completion remains UNVERIFIED (gate item 10 partial).
  Round 8: flat and nested pin carriers (mappingProfile/
  processingPolicy id+version and profile/policy aliases),
  deletedAt/deleted stamps, per-surface kind/stage/stageType
  vocabulary, contract/output-schema version `"1"`, parseable and
  coherent server timestamps, and nested `document` records are
  judged in the one identity-context judge on every surface
  (acceptance/envelope/adoption/claim/result/mapping/extraction/
  packet/document/upload-wrapper/heartbeat/bootstrap-validation;
  cleanup delete response is the sole allowDeletedAt surface);
  `documentType` objects require both id and version with no
  explicit-undefined alias laundering; `isNotFound` judges nested
  carriers recursively within bounded depth/node caps, cycle-safe;
  persisted-state coherence requires receipt flags to carry the
  identity they describe, conflicts to name this operation's full
  binding with kind/field/marker-outcome coherence, and
  `appliedRuns` exactly `[]` pre-marker / `[marker runId]` after.
  Verified: `test/review-round8.test.mjs` (11 tests, 0/11 on
  56a433d, script-level starter/resume/heartbeat/state sequences) +
  full POC 169/169, site 20/20. Round 8 was offline/fake only — no
  DocumentCore/staging contact after the 429 hard stop; staging
  seed phase0-007 completion remains UNVERIFIED (gate item 10
  partial).
  Round 9: per-surface carrier ALLOWLISTS replace denylist
  enumeration — the identity judge requires a declared allowlist per
  surface (acceptance/envelope/adoption/eff+stages+attempts/mapping+
  input+provenance/extraction+classification/claim/result/packet+
  input/document/nested document/upload wrapper/heartbeat/bootstrap
  validation, the last three now core judges, not script subsets);
  unknown, symbol-keyed, non-enumerable, inherited and non-plain
  carriers fail closed scoped (an unprobed real carrier is rejected
  until shape-probed and judged); nested document must positively
  carry id + type (packet input `documentId` form is the scoped
  exception); versionless string profile/policy pins are partial
  identity (`documentType` string stays scoped type-only);
  `isNotFound` walks the whole error graph bounded/cycle-safe
  judging code/type/status anywhere; persisted marker outcome must
  cohere with pan field, slotState, conflict kinds, receipts and
  marker time as one atomic reconcile write; server timestamps are
  strict full-ISO and not future; BigInt/circular/throwing-getter
  carriers judge invalid, never throw; cleanup `allowDeletedAt`
  never propagates to nested records. Verified:
  `test/review-round9.test.mjs` (14 tests, 0/14 on bc2a21a,
  script-level upload/heartbeat/validation/cleanup/state sequences)
  + full POC 183/183, site 20/20, build green. Round 9 was
  offline/fake only — no DocumentCore/staging contact after the 429
  hard stop; staging seed phase0-007 completion remains UNVERIFIED
  (gate item 10 partial).

  Round 10: status trio + `mappingRunId`/`extractionId` are judged
  or removed per surface (never identity-base carriers): status
  vocabulary per surface, run/mapping-status coherence against the
  carrying status, `mappingRunId` corroborated across surfaces or
  equal to the mapping id (sole = unbound; corroborated agreement is
  server-consistent identity, not an authority), `extractionId`
  bound to extraction/mapping input; heartbeat `claimId` compared
  to the claim; present extraction positively carries org +
  document + status/resolution; mapping-input singular and
  provenance field/targetPath/source bound to their target
  (confidence-only partial); stages and attempts share one routing
  judge pinning strategy/requestedStrategy/provider/fallback/
  workerPool/source/maxAttempts per stage, attempt status is an
  attempt-outcome vocabulary, stage status trio foreign; non-empty
  `fallbackHistory` unjudgeable (no probed shape), BigInt/non-
  finite/accessor/non-enumerable carriers invalid in the deep walk,
  never throwing out of receipt serialization; `isNotFound` judges
  values whole-graph without spelling enumeration (foreign-token
  string anywhere vetoes, carrier-shaped keys carry absence values,
  containers are containers, Map/Set/array-extra/inherited/
  non-enumerable/symbol carriers walked; foreign-token mentions in
  legitimate message/URL fail closed scoped); validation `id`
  allowlisted+judged with reference kind/id bound; cleanup
  `deleted: true` under the threaded cleanup-only allowance, never
  nested, and cleanup evidence minimized to id/`deletedAt`/status;
  quarantined marker reason follows reconcile precedence; workspace
  summary empty + `defaultPipeline` timestamps-only allowlists,
  register version timestamps coherent, reference kinds judged;
  prototype pollution (enumerable or not) fails judges and
  `isNotFound` closed. Verified:
  `test/review-round10.test.mjs` (12 tests, 0/12 on 10be2e1,
  script-level cleanup/heartbeat/bootstrap sequences) + full POC
  195/195, site 20/20, build green. Round 10 was offline/fake only
  — no DocumentCore/staging contact after the 429 hard stop;
  staging seed phase0-007 completion remains UNVERIFIED (gate item
  10 partial).

  Round 11: `isNotFound` judges values, not foreign tokens — an
  unknown code-shaped string (single token, slash/at forms included)
  or any number other than a status-carrier 404 vetoes absence
  wherever it appears (hint/items/Map/Set included); absence strings
  are exact (substring/prefix/suffix forms veto); functions/bigints/
  symbols/explicit undefined/array holes are invalid carriers;
  scalar carriers carry scalars and strict containers carry
  containers; an aliased node is rejudged under each key context
  (only a true cycle on the visiting stack is not re-entered);
  status proof comes only from a status carrier carrying numeric
  404 or the exact string `"404"` (404 under code/type/hint/items
  vetoes, never proves). Narrow key-scoped vocabularies (id,
  content-type, timestamp, method, URL, error name, prose message/
  detail with foreign-token veto) are the only non-absence values
  judged benign; an unprobed single-token value (server header,
  level, version/retry number, problem-type URI) fails closed
  scoped until shape-probed. Mapping-input `extractionIds` must be
  exactly `[bound extraction id]` and every singular `extractionId`
  exactly that id, bound to the extraction record (sibling record
  id threaded to eff surfaces), never to list membership; a list/
  singular with no bound record is unbound (receipts-eff nested
  mapping input likewise, unprobed shape). Primitive-prototype
  pollution (String/Number/Boolean/BigInt/Symbol) fails judges and
  `isNotFound` closed; explicit undefined anywhere in the deep
  carrier walk (element, property, top level) is corrupt. Verified:
  `test/review-round11.test.mjs` (4 tests, 0/4 on 960d9a4) + full
  POC 199/199, site 20/20, build green. Round 11 was offline/fake
  only — no DocumentCore/staging contact after the 429 hard stop;
  staging seed phase0-007 completion remains UNVERIFIED (gate item
  10 partial).
  Round 12: `isNotFound` judges key NAMES, not only values — a
  foreign-vocabulary object/array-extra/Map key (`tenantMismatch`,
  `quotaExceeded`, `forbidden`, `quota`, `deletedAt`,
  `validationErrors`) or a contradicting polarity key
  (`found/exists/available/success: true`, `missing/absent: false`)
  vetoes absence whatever benign value it carries. Status proof is
  an exact carrier set (`status`/`statusCode`/`status_code`/
  `httpStatus`/`httpStatusCode`/`http_status`/`http_status_code`,
  numeric 404 or exact `"404"`); status-segment neighbours
  (`statusId`/`statusAt`/`statusText`/`fooStatus`/`statusFoo`/
  `responseStatus`) never prove and veto beside a proof, numeric
  and string forms coherent. Prose is only a message/detail/
  details/title/statusText vocabulary; payment/insufficient/
  billing prose and prose mentions of a non-404 status code veto;
  generic prose beside an exact proof is a conscious accept (human
  text, not a carrier). Total entries (scalar properties, Map/Set
  entries, array elements, ≤512) and scalar/key text length are
  bounded whole-graph; judging stops at the bound, own-name
  enumeration of a huge object remains runtime O(n). `stack` is
  judged, not skipped (non-string vetoes; non-frame lines
  foreign-scanned on plain objects as on Errors). Conscious
  fail-closed: full axios errors, RFC 9457 problem details and raw
  header maps are thrown, never absence, until shape-probed.
  Function/Promise/Date/RegExp prototype pollution fails judges
  and `isNotFound` closed (other exotic prototypes out of the set;
  their values fail closed as non-plain/exotic carriers).
  Verified: `test/review-round12.test.mjs` (5 tests, 0/5 on
  bbb5d74) + full POC 204/204, site 20/20, build green. Round 12
  was offline/fake only — no DocumentCore/staging contact after
  the 429 hard stop; staging seed phase0-007 completion remains
  UNVERIFIED (gate item 10 partial).

  Round 13: `isNotFound` key/prose judging is default-deny, not
  denylist — keys are an exact allowlist of shape-probed legit
  carriers (status/code spellings, prose, containers, content-
  type, exact id/timestamp keys, polarity keys) and an unknown key
  vetoes whatever value it carries (boolean/null/absence string/
  container; object, array-extra and Map keys alike), closing the
  synonym-key class (`wrongOrg`/`notAuthorized`/`restricted`/
  `suspended`/`blocked`/`locked`/`notOwner`/`authFailed`/
  `subscriptionLapsed`/`accountClosed`/`unpaid`/`overdue`/
  `disabled`/`inactive`: true/null). Prose must be absence-shaped
  (word allowlist + absence marker or the status-404 phrase
  shape); synonym prose ("not authorized", "wrong org", "access
  restricted", "account suspended", "no access", "belongs to
  someone else") and generic prose ("something went wrong", the
  round-12 conscious accept, now tightened away) veto. Polarity
  keys carry exactly one absence-consistent boolean (null/string/
  container vetoes; `notFound`/`isNotFound: true` is legit and
  passes, as is a real `AggregateError` with judged `errors`).
  Stack frame lines are vocabulary-scanned (token combos,
  `node:internal` stripped; legit `consumerOrgId` frames pass),
  non-frame lines absence-shaped, and a stack accessor is read
  only when it is the genuine V8 Error stack accessor — plain/
  custom getters are never invoked. Proxy nodes (revoked
  included) veto in `isNotFound` and the core carrier judges.
  `AggregateError.prototype` joins the pollution set; other
  exotic prototypes (WeakMap/ArrayBuffer/typed arrays/Intl) stay
  out, disclosed — their values fail closed as exotic carriers.
  Bounds scope disclosed: enumerable overflow bails during
  iteration and Map/Set/array sizes pre-check, but materializing
  a huge object's own non-enumerable/symbol names remains runtime
  O(n) (no bounded own-name API); judging stops at 512 entries.
  Disclosed legit breaks, fail-closed until shape-probed and
  allowlisted with a rule: unknown carriers (`note`/`hint`/
  `documentId`/`createdAt`/server header), subclass error names,
  generic prose. Verified: `test/review-round13.test.mjs` (6
  tests, 0/6 on 1ce39d5) + full POC 210/210, site 20/20, build
  green. Round 13 was offline/fake only — no DocumentCore/
  staging contact after the 429 hard stop; staging seed
  phase0-007 completion remains UNVERIFIED (gate item 10
  partial).
  Round 14: absence prose polarity is structured — a not/no
  governing missing/absent (determiners/copula/nouns intervening
  only) vetoes message/detail/stack alike ("document is not
  missing", "no missing document" assert presence, never
  absence). Allowlisted-key VALUES are judged vocabulary: id/url
  values are synonym segment-scanned (camel/kebab/snake/digit
  segments, adjacent combos either order, concatenated and
  percent-encoded forms; `wrongOrg`/`notAuthorized`/
  `subscriptionLapsed`/`accountSuspended` under id/requestId/
  statusId/x-request-id/url/href veto) and content-type is an
  exact media allowlist (`application/json`,
  `application/problem+json`, `text/plain`, optional charset;
  unprobed media types fail closed, disclosed). Judging never
  invokes judged code: every guarded judge scans its judged
  graph for Proxy carriers (nested/Map/Set/symbol/accessor/
  prototype, descriptor-only, bounded) before reading a field,
  `identityContextErrorsImpl` and the exported `symbolKeyErrors`
  early-return on Proxy — zero trap invocations, no mutation
  side effects from judging. Status carriers are scalar
  carriers (a container under status vetoes, never launders
  proof through its interior) and the prototype-chain
  constructor is judged vocabulary (`TenantMismatchError`/
  `ForbiddenError`/plain/exotic classes beside a 404 veto;
  `NotFoundError` pinned legit as the SDK absence class;
  residual: a constructor renamed to an allowlisted name is
  indistinguishable by name alone). Verified:
  `test/review-round14.test.mjs` (5 tests, 0/5 on a145a10) +
  full POC 215/215, site 20/20, build green. Round 14 was
  offline/fake only — no DocumentCore/staging contact after the
  429 hard stop; staging seed phase0-007 completion remains
  UNVERIFIED (gate item 10 partial).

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

## Phase 1 staging frontend routing

- The opt-in `vercel.staging.json` config maps same-origin `/api/*` to
  the fixed `axemytax-api` Cloud Run service in `axemytax-staging`,
  preserving the `/api/` prefix and the remaining path. The static
  frontend config adds no credentials. The backend verifies Firebase ID
  tokens and authorizes access independently of the proxy.
- The existing root `vercel.json` remains the production config. For the
  manual staging preview, from the frontend repository root linked to
  the intended Vercel project, use
  `vercel deploy --local-config vercel.staging.json` (Preview target).
  The matching Cloud Run deployment is in
  [axemytax-api PR #2](https://github.com/studanshu/axemytax-api/pull/2).
  Its hostname is derived from the registered staging project number,
  service name, and region. Deployed routing and token forwarding
  are UNVERIFIED until the end-to-end staging pass.

## Phase 4 LLP staging form

- The LLP route, navigation links and browser auth are opt-in. The manual
  staging build command requires a Vercel Preview target and uses the
  same-origin Phase 1 API rewrite. The staging build omits GA and the
  marketing icon kit script. Enforced by `vercel.staging.json`,
  `src/api/llpStaging.ts`, the route registry and both site entry points.
  Deployed environment isolation is UNVERIFIED until Phase 8.
- Opening an LLP link issues an owner-only GET. Creating a draft is an
  explicit action with a stable UUID through retries. The pending UUID
  is kept in browser storage scoped to the signed-in user. The
  browser URL carries the UUID in its fragment. Draft values and file
  bytes stay in live form state until sent to the backend. The browser SDK
  manages Google session persistence. Enforced by
  `src/pages/LLPApplication/index.tsx` and `src/api/llpDraft.ts`.
  Browser close and cross-account behavior are UNVERIFIED until Phase 8.
- Saves include only edited fields and partner operations with the
  displayed revision. An explicit blank is sent as null. On a conflict
  or an uncertain save, reload the canonical draft, keep unapplied edits
  and require the owner to save again. A committed partner add is
  recognized by its UUID. Enforced by `DraftEditor.tsx`,
  `src/api/llpDraftEdits.ts` and the backend Phase 2 contract.
  Live conflict recovery is UNVERIFIED until Phase 8.
- Identity uploads are tied to saved designated partners and their slot
  sequence. Same-file retries retain the job UUID and original sequence.
  Status GETs never advance processing or replace in-progress form values.
  The browser keeps only slot status metadata from status responses.
  Enforced by `IdentityUpload.tsx` and `src/api/llpDraft.ts`.
  Live upload and polling are UNVERIFIED until Phase 8.

## Phase 5 identity review

- Review operates on the bounded mapped values from the current document
  slot. The frontend sends type, job and sequence when confirming a
  suggestion; the display value never enters the draft PATCH.
- A reload refreshes the saved draft and slot statuses, preserves
  unapplied manual fields, and requires a fresh choice for any selection
  missing from the saved confirmations. An unsaved choice can be undone
  from its form field even if the original upload was replaced. Enforced
  by `DraftEditor.tsx`, `IdentityReview.tsx` and `src/api/llpDraftEdits.ts`.
  Deployed behavior is UNVERIFIED until Phase 8.

## Phase 6 internal submission

- Submission is available on the existing document review screen. The
  editor requires pending edits and selections to be saved first and sends
  only the known saved revision to the staging API. The API is authoritative
  for checklist validation and snapshot creation.
- An uncertain response requires reloading the same application. A
  submitted application opens with its internal receipt, including the
  application reference and submission time. The form labels the
  outstanding CA-dependent items before submission. Browser and staging
  behavior are UNVERIFIED until Phase 8.

## Phases 1–7 independent review fixes (frontend)

- One unsaved-work predicate (pending edits or in-flight/unresolved
  uploads) guards tab close, in-app anchor navigation, Back (sentinel
  history entry) and manual hash changes; edits are lifted above the
  editor keyed by draft so a guarded hash flip restores them. Enforced by
  `DraftEditor.tsx`, `index.tsx` and `src/api/llpNavigationGuard.ts`.
  Browser behavior UNVERIFIED until exercised in a live session.
- Upload activity is registered in the editor, not only in the slot
  component: submission and partner removal/role change are blocked while
  that partner's upload is unresolved; saving is blocked while any upload
  is actively sending or while removing a partner with an unresolved
  upload. Enforced by `llpDraftEdits.ts` predicates and `DraftEditor.tsx`.
- Every pairing of retained/pending edits with a (re)loaded revision is
  three-way against the base draft the edits were made against — reload,
  close/reopen, hash flip away/back, remount, and draft switch alike.
  Retained edits and their base travel as one record (`RetainedEdits`)
  above the editor; same-field divergence and remove-vs-edit are explicit
  conflicts, dropped from saveable edits and shown with both values, never
  silent overwrites. A missing base fails closed (conflicts, not a blind
  rebase). Retained state dies with the account, so sign-out/in and account
  switch cannot resurrect it. Enforced by `restoreEdits`/`rebaseEdits` in
  `llpDraftEdits.ts`, `DraftEditor.tsx` (initial load and reload), and
  `index.tsx` (retained map keyed by draft, `Drafts` keyed by uid).
  Verified by the B3 close/reopen + sibling-path tests in
  `tests/llp-review-fixes.test.mjs`; live browser behavior UNVERIFIED.
- Slot polling continues while processing is active or the last check
  failed transiently, with bounded backoff; 429 honours Retry-After;
  401/403/404 stop polling. The review step polls and offers refresh like
  uploads. Enforced by `slotPollIntervalMs` in `llpDraft.ts`.
- A manual edit restating the saved value is dropped at edit time, on
  rebase and in the save payload, whatever the saved source, so confirmed
  provenance is never downgraded by a no-op. Enforced by
  `applyFieldEdit`/`remainingFields`/`saveDraft`.
- Draft and submission-problem responses are bounded projections; malformed
  payloads fail closed and unknown submission problems are surfaced, with
  an error boundary instead of a white screen. Enforced by `projectDraft`
  and `projectSubmissionProblems` in `llpDraft.ts` and `index.tsx`.
- 401/403 and ID-token failure map to re-sign-in; the pending-draft
  localStorage marker is cleared on sign-out and on auth loss. Enforced by
  `isAuthError`/`request` in `llpDraft.ts` and `index.tsx`.

## Production LLP enablement (axemytax.in → staging backend)

- Production enablement is env-gated and separate from staging:
  `REACT_APP_LLP_APPLICATION=true` in the production Vercel env turns
  the `/llp-application` route, nav and footer links on; unset/false
  (the default build) leaves them off, so rollback is an env flip plus
  redeploy. `REACT_APP_LLP_STAGING=true` keeps its legacy meaning
  (route on, GA/EventTracking/FontAwesome off sitewide) and is built
  only by `vercel.staging.json`'s preview command; the default
  `npm run build` forces staging off and never touches the production
  flag. Enforced by `src/api/llpStaging.ts:resolveLlpEnablement`, the
  route registry, `src/App.js`, `src/index.tsx` and `package.json`.
  Verified by `tests/llp-prod-enablement.test.mjs` (flag matrix,
  build-script and wiring contracts).
- There is no production backend: axemytax.in points at the staging
  backend/Auth/DocumentCore. Root `vercel.json` rewrites same-origin
  `/api/*` to the same staging Cloud Run API as `vercel.staging.json`,
  rewrites `/llp-application` to `/index.html` for direct loads, and
  sends `X-Robots-Tag: noindex, nofollow` for that route, while
  keeping `git.deploymentEnabled {"**": false, "main": true}` exactly
  (PR/branch previews off, main production auto-deploy on). Firebase
  web config comes from `REACT_APP_LLP_FIREBASE_API_KEY`/`APP_ID`
  against the staging project. Verified by the vercel.json contract
  test; deployed routing is UNVERIFIED until the live pass.
- In production, FontAwesome, GA and EventTracking stay on for the
  existing site, but analytics is suppressed on `/llp-application`:
  a direct landing there never loads the GA script until the visitor
  leaves for a marketing page; while on the route the official
  `ga-disable-<trackingId>` opt-out is set; `trackEvent`,
  `trackPageView`, `setUserId` and `setUserProperties` all no-op
  there, and EventTracking emits no page-view/navigation events for
  it. The draft id travels in the URL fragment and is never sent by
  app code. Enforced by `src/providers/AnalyticsProvider.tsx` and
  `src/providers/EventTrackingProvider.tsx`; verified by contract
  tests, live behavior UNVERIFIED.
  Residual limitation, stated honestly: if GA already loaded on a
  marketing page and the visitor SPA-navigates into
  `/llp-application`, GA's enhanced-measurement history listener can
  fire its page_view on the history change before React's effect sets
  `ga-disable`, so that one page_view (path only from app code's
  perspective; GA may include the fragment in `page_location`) cannot
  be guaranteed suppressed from app code. Symmetrically, the first
  marketing page_view after leaving the LLP route may be undercounted
  while the opt-out clears. Direct landings and all app-emitted
  events are fully suppressed.
- LLP copy is environment-neutral (no "staging" wording) so the same
  strings serve staging and production.

## Partner documents on every card + saved-drafts list

- The identity-document section (PAN, masked Aadhaar, voter EPIC,
  passport slots, each with its own status) renders on every partner
  card — saved or just added, designated or not, role chosen or not —
  and the review step covers every partner. Visibility is never gated
  on saved state or role; the backend's saved-partner requirement is
  met by a silent save before a partner's first upload, through the
  same save path and retained-base adoption as the Save button, behind
  a single-flight gate shared with manual saves. A failed silent save
  aborts the upload, keeps the chosen file, and surfaces the error.
  The silent save waits out any actively-sending upload rather than
  saving mid-PUT (B2). Enforced by `DraftEditor.tsx`
  (`ensurePartnerSaved`/`performSave`), `IdentityUpload.tsx`
  (`savedPartner`/`onBeforeUpload`), and
  `createSaveGate`/`ensurePartnerSavedBeforeUpload` in
  `llpDraftEdits.ts`. Verified by `tests/llp-partner-documents.test.mjs`;
  live sign-in/upload UNVERIFIED.
- PAN is document-derived only: no manual PAN input, a retained manual
  `panNumber` edit never enters the save PATCH (set, restate, or
  clear — the backend rejects any manual `panNumber` in partner
  fields with 400, whole patch, so the strip is load-bearing), and a
  saved/selected PAN is shown read-only. Identity acceptances for
  `panNumber` still travel by slot identity, the only `panNumber` key
  a save payload may carry. Enforced by `partnerFields`/`panField` in
  `src/assets/data/LLPApplication/staging.ts` and `saveDraft` in
  `llpDraft.ts`; verified by the payload tests in
  `tests/llp-partner-documents.test.mjs` and
  `tests/llp-pr14-review-fixes.test.mjs` (restate/clear/add).
- The signed-in homepage automatically lists the account's saved
  drafts (`GET /api/applications?limit=&cursor=`, axemytax-api PR #10
  contract) with resume, loading/empty/error states, `updatedAt`
  display in server (createdAt-desc) order, and cursor load-more that
  follows `nextCursor` even after a short page. The manual draft
  link/ID form is secondary. List responses are bounded projections;
  malformed pages fail closed. Enforced by `listDrafts`/
  `projectDraftList` in `llpDraft.ts` and `index.tsx`.
- Save/upload coordination is shared, not per-slot: a preparing upload
  (Upload click → silent save → sequence read → PUT) is registered in
  the editor activity registry from preparation start, so navigation,
  partner removal/role, submission and manual-save guards see it even
  after the silent save clears the pending edits. Saves (manual and
  silent, single-flight joined) and upload execution (sequence read +
  PUT) never overlap in either order — an existing partner's upload
  clicked during another partner's auto-save queues behind the save,
  and a save requested mid-PUT queues behind the PUTs with writer
  preference; uploads still run parallel to each other. A pending
  partner add already present in the saved draft never renders a
  second card (duplicate keys would remount its slots and drop their
  preparing activity). Enforced by `createSaveUploadCoordinator` and
  the `preparing` activity in `llpDraftEdits.ts`, `IdentityUpload.tsx`
  (synchronous registration, coordinated execution) and
  `DraftEditor.tsx`. Verified by `tests/llp-pr14-review-fixes.test.mjs`
  (interleavings with an overlap detector, guard predicates) and the
  component tests in `src/pages/LLPApplication/llpReviewFixes.test.tsx`;
  live browser/auth/upload UNVERIFIED.
- Saved-drafts pagination never strands drafts behind a cursor: Load
  more renders whenever `nextCursor` exists, independent of how many
  rows the page returned (an empty page means revoked memberships were
  filtered, not that no drafts exist), and "No saved drafts" shows
  only for an empty page with no cursor. Enforced by
  `SavedDraftsList.tsx`; verified by the empty-first-page component
  test (empty page + cursor → Load more → draft reachable/resumable).
- Partner-level processing status follows the backend contract
  (axemytax-api PR #10): `identityProcessing` on draft GET partners[]
  — `{status: empty|processing|partial|complete|conflicts-pending,
  counts{uploaded,pending,terminal,review,failed,superseded},
  documents{pan|masked-aadhaar|epic|passport:{status,sequence,
  terminal}}, reconciliation{status,conflicts[],fields{}}}`. The
  partner card renders status + counts (failed named, since `complete`
  can carry failures) + conflicted field labels in both steps; `empty`
  renders nothing (the slots already say it). Consumption is tolerant:
  absent/unknown/malformed drops (sub-parts individually) and the
  draft loads as before; reconciliation candidate/current identity
  values are not projected. Enforced by `projectIdentityProcessing`
  in `llpDraft.ts` and `DraftEditor.tsx`; verified by
  `tests/llp-pr14-review-fixes.test.mjs` (real shape) and the
  component test. UNVERIFIED against a live backend until PR #10 is
  deployed.
