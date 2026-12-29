# Review Learnings

Historical mistakes, root causes, prevention strategies, and regression
tests. Every significant review finding gets an entry before its fix is
called done, so later phases inherit earlier lessons instead of
re-discovering them. Read this file before coding in any category it
covers; the pre-PR gate requires regression coverage for prior findings.

## Entry format

### {YYYY-MM-DD} — {short finding title} ({phase/PR})
- **Finding:** {what was wrong, with the concrete scenario}
- **Category:** {authorization/tenancy | concurrency | atomicity/crash |
  idempotency | state machine | versioning/immutability | contract |
  performance/bounds | backward compatibility | integration | negative
  testing}
- **Root cause:** {the underlying assumption or missing invariant, not
  just the symptom}
- **Pattern audit:** {where else the same pattern was searched for and
  what was found/fixed}
- **Prevention:** {invariant added, checklist/contract change, or
  centralized enforcement introduced}
- **Regression test:** {test name/path reproducing the real sequence}

Seeded 2026-12-27 with Phase 0 findings only. No earlier history is
claimed — this repo had no learnings file before Phase 0, and inventing
one would be fabrication.

## Entries

### 2026-12-27 — Adversarial review NOT READY: 4 P1s in POC durability claims (Phase 0, PR #7)
- **Finding:** (1) Lock steal after 10 min with unconditional release let a
  stolen-from holder delete the new owner's lock, admitting a third
  resumer. (2) Evidence validator accepted `{}`/missing fields and quotes
  unbound to values (generic label vouching for any value), and was only a
  README snippet. (3) No environment-confusion guard: mutating scripts
  would run against any base URL/org/SDK version. (4) `baseRevision` was
  recorded but never enforced; a stale run could overwrite a newer
  extracted value, and late older runs were unfenced.
- **Category:** concurrency | contract | negative testing | idempotency
- **Root cause:** POC-scope claims written at production strength;
  mechanisms present (lock, validator, binding) without the fencing/
  binding/enforcement half that makes them guarantees.
- **Pattern audit:** all POC scripts audited — resume/run/cleanup locks,
  completion path, every mutating entry point behind the env guard,
  reconcile input validation, poll bounds, outcome-unknown pagination,
  bootstrap hash labeling, gitignore coverage, credential loading
  (eval removed). P2s fixed in the same change.
- **Prevention:** invariants updated with exact enforcement points;
  gate claims in the PR body downgraded to what probes prove.
- **Regression test:** `poc/phase0-documentcore/test/review-fixes.test.mjs`
  (P1-1..P1-4 sequences + P2 probes), 28/28 POC tests.


### 2026-12-27 — `process.exit()` inside `try` leaked the resume lock (Phase 0 POC)
- **Finding:** `resume-poc.mjs` exited 3 (awaiting-agent) via
  `process.exit()` inside the `try` block; the `finally` lock release
  never ran, so the next resume failed closed as "another resumer holds
  the lock" even though no resumer was alive.
- **Category:** atomicity/crash
- **Root cause:** `process.exit()` terminates immediately and skips
  `finally` blocks — cleanup written as `finally` is not cleanup on
  explicit-exit paths.
- **Pattern audit:** all seven `process.exit` sites inside the resume
  `try` converted to a thrown `Exit` error caught outside, so `finally`
  always releases; the one pre-lock exit (lock not acquired) is correct
  as-is. Other POC scripts hold no locks.
- **Prevention:** never `process.exit()` while holding a lock/lease;
  return/throw an exit code and set `process.exitCode`.
- **Regression test:** staging sequence itself (awaiting-agent exit 3 →
  manual poll → resume succeeded, lock dir gone); lock semantics covered
  by `poc/phase0-documentcore/test/core.test.mjs` concurrent/stale tests.

### 2026-12-27 — Reference tax bundle's deterministic PAN route is a trap in this org (Phase 0 research)
- **Finding:** The DocumentCore reference tax bundle routes PAN
  deterministically end-to-end, but the staging org has no deterministic
  PAN extraction provider (deterministic extraction exists for
  bank-statement only; worker stages are classification +
  information-identification). Copying the bundle route would fail at
  runtime, not at publish.
- **Category:** contract
- **Root cause:** Example bundles encode a provider landscape that may
  not exist in the target org; publish-time validation does not prove a
  compatible provider is registered.
- **Pattern audit:** Phase 0 policy routes PAN as AI extraction +
  deterministic mapping instead; architecture doc records the trap.
- **Prevention:** check provider discovery (`GET /v1/providers`) in the
  target org before copying any example routing; explicit strategies
  never silently downgrade, so a wrong route fails loudly — plan for it.
- **Regression test:** staging POC run under
  `axemytax-phase0-processing@1` (AI identification claimed/completed,
  deterministic mapping produced `partner.*` output).

### 2026-12-27 — Persist order is the durability protocol, not an implementation detail (Phase 0 design)
- **Finding:** Upload/start receipts persisted only after success leave
  outcome-unknown windows where a crash makes "did it commit?" unanswerable
  and tempts a fresh-key retry that duplicates work.
- **Category:** idempotency
- **Root cause:** Treating local state as a log of what happened instead
  of a write-ahead intent that makes every crash point resumable.
- **Pattern audit:** POC persists intent (deterministic keys, binding,
  externalRef) before network, receipt after each step; resume decisions
  enumerate every crash point (README table).
- **Prevention:** invariant recorded in `docs/ENGINEERING_INVARIANTS.md`;
  backend design carries the same protocol into Firestore transactions.
- **Regression test:** `decideResume` crash-point tests + write-ahead
  ordering test in `poc/phase0-documentcore/test/core.test.mjs`.

### 2026-12-27 — `legacy-peer-deps` masks real peer incompatibility (Phase 0 research)
- **Finding:** `document-core-react` declares React 19 / MUI 9 peers
  while this site runs React 18.3 / MUI 5.14. Installing with
  `--legacy-peer-deps` would silence the conflict without proving
  compatibility; research instead showed no 19/9-only APIs, its 57 tests
  passing on 18.3/5.14, clean typecheck, webpack 5 bundling —
  compatibility *indicated*, full CRA build/browser unexercised.
- **Category:** contract
- **Root cause:** Peer ranges are a claim; suppressing the installer
  warning converts an unproven claim into a silent runtime risk.
- **Pattern audit:** verdict is broaden-peers via a separate
  document-core PR + CI leg (zero source changes), not a local install
  flag. Not done in Phase 0.
- **Prevention:** never land `--legacy-peer-deps` to force a package in;
  prove compatibility or fix the peer range upstream.
- **Regression test:** none yet — belongs to the document-core
  broaden-peers PR CI leg (React 18/MUI 5).

### 2026-12-28 — External review: split locks, key identity, worker isolation, slot fencing (Phase 0, PR #7)
- **Finding:** (1) Starter used `run.lock`, resumer/cleanup `resume.lock`
  on the same state — starter+resumer and starter+cleanup could mutate
  concurrently; stale takeover was rm+mkdir (two contenders could both
  proceed / one crashed on EEXIST). (2) Idempotency keys omitted
  generation+sequence (A gen1 → B gen2 → A gen3 same content collided)
  and outcome-unknown start replay ignored the 24h retention expiry.
  (3) Worker completion validated evidence but not that the claimed task
  belonged to the persisted document/run/org in the shared staging org.
  (4) Reconciliation never checked applicationId, fenced ordering at
  partner level (PAN+Aadhaar out of order would quarantine one), and the
  starter computed scalar `baseRevision` as max of field revisions.
  P2s: silent polling exhaustion (exit 0), externalRef first-match
  adoption, empty-normalized/format-invalid evidence, no conflict
  retrieval contract.
- **Category:** concurrency | idempotency | authorization/tenancy |
  atomicity/crash | contract | negative testing
- **Root cause:** mechanisms fixed instance-by-instance in the first
  review round without re-deriving the invariants from the second
  writer / crash point / retry / identity-switch interleavings; identity
  (logical operation, slot, org/document/run) was present in bindings
  but not bound into keys, fences, or completion checks.
- **Pattern audit:** every mutating script moved to the one common
  `state.lock` with assertOwned before each external mutation (bootstrap
  and completion included, beyond the three named scripts); every
  idempotency-key call site carries generation+sequence; every
  outcome-unknown branch is retention-aware; externalRef identity
  includes generation+sequence and adoption requires a unique live
  match; authenticated org is read back from the server in `clients()`
  for all scripts, not only completion.
- **Prevention:** invariants updated (common fenced lock, logical-
  operation key identity + retention-aware recovery, slot fencing +
  per-field snapshots, worker binding, explicit polling exhaustion);
  architecture §6/§7/§7.2 rewritten to the same contract.
- **Regression test:** `poc/phase0-documentcore/test/external-review-fixes.test.mjs`
  (unit interleavings + script-level concurrency/crash: starter vs
  resumer/cleanup exit 4, 8-way stale takeover exactly one winner,
  kill -9 after upload/start commit with exactly-once effects, expired
  multi-match fail-closed with zero mutations, expired-start unique-run
  adoption, polling exhaustion exit 9, wrong-org/unrelated worker claim
  never reaching poll). Fail-before confirmed for key collision on the
  previous head's core (A gen1 == A gen3 key); new code differs.

### 2026-12-28 — Independent review round 2: retention bypass, absent-value identity, lock crash point (Phase 0, PR #7)
- **Finding:** (1) Starter archived an existing intent only if it had
  receipts; an expired no-receipt intent whose upload had committed
  server-side was overwritten with a fresh `writtenAt` and re-uploaded
  blind — the retention protocol existed only in the resumer. (2)
  Expired-start adoption treated absent pins as matching
  (`undefined === undefined`): an unrelated unpinned run would be
  adopted. (3) Completion fencing passed with tokens absent on both
  sides; only the org-admin credential's org was ever verified —
  consumer/worker keys from another org were unbound. (4) Lock claim
  was mkdir-then-write-owner: a crash (or torn write) left an
  empty/corrupt lock that aged takeover could never win
  (`takeover-lost` forever); only the resumer heartbeated. P2s: future
  `writtenAt` replayed, documented `PHASE0_SEQUENCE=2` reprocessing did
  not actually work end-to-end, legacy scalar slot migration seeded
  whichever slot arrived first, NaN `baseRevision`/unknown source/
  generation 0 accepted, missing snapshot advanced the slot sequence,
  contradictory/confidence-0/single-letter evidence accepted,
  quarantine conflicts lacked `documentId`, bootstrap preflight
  swallowed workspace-read failure as null, cleanup swallowed ownership
  loss into a per-item error and still wrote evidence, local-state
  writes unfenced, pinned-object key order forked idempotency keys, and
  doc claims overreached (§6.1 "no network before intent", takeover
  wording, "simultaneous" PAN+Aadhaar that was sequential).
- **Category:** idempotency | authorization/tenancy | concurrency |
  atomicity/crash | contract | negative testing
- **Root cause:** absence was treated as agreement wherever identity was
  compared (absent receipts = nothing happened, absent pin = matching
  pin, absent token = matching token, absent workspace = unchanged
  workspace), and each script implemented only the half of the protocol
  its own happy path needed (starter vs resumer, resumer heartbeat vs
  everyone else).
- **Pattern audit:** every absence-comparison in the POC audited —
  starter/resumer decisions, adoption selection, fencing, claim
  binding, evidence candidates/confidence, reconcile snapshots/sources/
  legacy state, bootstrap preflight, cleanup error handling; every
  script now heartbeats, bounds external calls with timeouts, and
  fences local-state writes; every credential (org-admin/consumer/
  worker) is org-bound by a server read scoped to it. Checklist §7.1
  rebuilt from the authoritative H Bahety & Co. DOCX structure only
  (partially filled with real personal data — no filled value copied,
  committed, or logged; diff grepped for digit/name leakage).
- **Prevention:** invariants updated (retention-aware starter, positive
  adoption identity, per-credential org binding, atomic lock claim +
  aged empty/corrupt takeover with honest restore-window limits,
  absence-fails-closed as the stated rule); architecture/README claims
  downgraded to what probes prove.
- **Regression test:** `poc/phase0-documentcore/test/review-round2.test.mjs`
  (21 tests: decideStarter matrix, positive-identity adoption incl.
  unpinned-run probe, absent-token fencing, empty/corrupt lock takeover
  + 8-way race, heartbeat loss, reconcile/evidence P2s, script-level
  starter-over-expired-intent with zero duplicate uploads then resume
  recovery, sequence-2 reprocessing, wrong consumer/worker org never
  reaching poll, bootstrap preflight failure, cleanup ownership loss).
  Suite failed on the previous head (new decision exports absent; the
  script sequences reproduced the reviewer's interleavings), passes
  after; staging POC re-run end-to-end (seed phase0-003, config v3).

### 2026-12-28 — Independent re-review round 3: absence-as-agreement residuals (Phase 0, PR #7)
- **Finding:** All named round-2 P1 sequences passed; NOT READY narrowly
  on the same class one level deeper. (1) Worker fencing compared two
  local files — a rotated token copied consistently into claim+result
  passed the gate; nothing bound completion to the server packet.
  (2) Adoption identity one-sided: `documentTypeVersion` uncompared, an
  absent pinned side matched an absent run side. (3) Absent
  externalRef/orgId/bootstrap-404 paths agreed by default. (4) Reconcile
  corrupt-state NaN bypasses (slot generation/sequence, field revision)
  disabled every fence comparison. (5) Lock claim wording overstated
  probe evidence.
- **Category:** authorization/tenancy | concurrency | idempotency |
  contract | negative testing
- **Root cause:** absence treated as agreement wherever identity was
  compared, including comparisons between two local artifacts and
  between a value and its own default; corrupt shapes reached
  comparisons that NaN/absent values silently pass. Also: adoption was
  built against an invented server shape — real `pipelineRuns` records
  carry org/declared type/`typeResolution` but no
  `effectiveProcessing` (pins live in the status envelope), so adoption
  could never have positively identified a real run.
- **Pattern audit:** full POC audit of optional-field equality,
  `undefined === undefined`, NaN comparisons, missing-side matches,
  `||`/`??` defaults that agree, and optional-chaining equality —
  canonical encoding, idempotency/pinned defaults, starter/resumer
  decisions, adoption, externalRef selection, claim/server-packet
  binding, evidence, normalize/equal, nested/flat mapping extraction,
  reconcile state/binding shapes, config drift defaults, workspace
  hash/truncation, env guard org phase, boundedInt coercion, credential
  presence, consumer-org proof, upload/start receipt identity, result
  envelope status, bootstrap identity/status/404 paths, cleanup
  absence-as-cleaned, lock timing inputs. Each instance fixed or listed
  proven-safe with reason in the PR description.
- **Prevention:** `presentEqual` + shape validators as the only identity
  comparison path; persisted-state validation at every script boundary;
  server-packet binding + heartbeat fencing probe (remaining lease
  preserved — a default-length heartbeat shortened the lease by minutes
  on staging and broke lease identity, found and fixed in the rerun);
  adoption rebuilt on observed server shapes with status-envelope
  enrichment; lock claims downgraded to probe scope; invariants updated.
- **Regression test:** `poc/phase0-documentcore/test/review-round3.test.mjs`
  (20 tests: server-packet/rotated-lease/rotated-token script sequences
  with poll counts, two-sided adoption, absent externalRef/org/bootstrap
  paths, NaN corrupt-state matrix, class-audit probes). Fail-before:
  rotated-token sequence reproduced on previous head `e7a5808` in a
  worktree — completion exited 0 and poll was invoked; after the fix
  both rotated-lease and rotated-token variants are rejected before
  poll. Staging re-run end-to-end (seed phase0-004, config v4).

### 2026-12-28 — Independent re-review round 4: acceptance/envelope/cleanup identity residuals (Phase 0, PR #7)
- **Finding:** Named round-3 findings passed; NOT READY narrowly.
  (P1-1) Cleanup archived both configs at the policy pin — mapping v2 /
  policy v1 archived mapping@1, pinned mapping@2 stayed published,
  exit 0. (P1-2) Resume replay acceptance judged only runId — absent
  status + all-wrong `effectiveProcessing` persisted as started.
  (P1-3) Status/result envelope identity unbound — other
  run/document/org + empty mapping applied a marker, exit 0. P2s:
  bootstrap created/published org unchecked while claims said identity
  verified; acceptance `documentTypeVersion` unjudged; `isNotFound`
  true for `tenant_mismatch`+404 (the real server sends both);
  starter other-org already-started exit 0 with zero network;
  `pocStateErrors` accepted absent receipts (resumer TypeError),
  binding version ≠ pin, `application:{}`; slot `__proto__` fencing
  lost to prototype assignment/JSON; adoption garbage status unique;
  API absence defaults (`pinnedFor`/`configDefinitions`/
  `sampleApplication`); `sameConfigContent` expectedOrgId omitted
  agreed on mismatch; heartbeat judged only taskId; fake SDK absence
  agreement (getTask defaults, heartbeat any token when unseeded,
  status/result defaults); `deletedAt` ""/false read live, cleanup
  any-string `deletedAt`; unsanitized seed in archive filename.
- **Category:** authorization/tenancy | idempotency | versioning |
  contract | negative testing
- **Root cause:** round 3 fixed absence-as-agreement where identity was
  compared, but acceptance/envelope/cleanup paths still judged a
  subset of the identity (one pin for two configs, runId without pins,
  status without run/document/org) — partial identity reads as full
  identity. The fake SDK encoded the same absence agreement, so
  script tests could not catch it.
- **Pattern audit:** every acceptance/envelope/cleanup/bootstrap/
  heartbeat/delete/archive response in the POC; starter/resume/
  adoption decisions; persisted-state shape; API/env defaults
  inventory. Real-shape evidence before judging: read-only staging
  envelope probe (run ids/documentId/effectiveProcessing present,
  envelope orgId absent, mappingResult org/profile present,
  effectiveProcessing has no documentTypeVersion) + SDK types;
  bootstrap created/published org requirement then proved against real
  staging responses in the rerun; delete response carries only
  id+deletedAt, so org there is present-judged and worded as scoped.
- **Prevention:** shared `verifyStartAcceptance`/`verifyRunEnvelope`/
  `effectiveProcessingErrors` as the only acceptance/envelope identity
  path (present-and-equal required carriers, present-judged scoped
  absences, empty mapping never applies per architecture §7);
  own-pin cleanup; org-bound starter (authenticated org read back
  before already-started/applied); `isNotFound` rejects any non-
  `not_found` code; tightened `pocStateErrors`; defineProperty slot
  fencing; adoption status whitelist; API defaults removed, operator
  env defaults inventoried as explicit choices bound into identity;
  fake SDK tightened to real-shape standard (unknown run not-found,
  unseeded packet/token never agree).
- **Regression test:** `poc/phase0-documentcore/test/review-round4.test.mjs`
  (17 tests: reviewer P1 sequences script-level — own-pin cleanup with
  archive call versions, replay wrong-pins exit 5 with no runId
  persisted then valid replay recovers, other-identity/empty-mapping
  result exit 8 with no marker, other-run status exit 11 — plus P2
  unit/script probes). Suite fails on previous head `f4565f8`.
  Staging re-run end-to-end (seed phase0-005, config v5): bootstrap
  org identity verified live; starter start hit 429
  idempotency-in-flight, resume same-key replay acceptance verified
  live; envelope identity, reconcile, own-pin cleanup, queue empty.

### 2026-12-28 — Independent re-review round 5: deterministic identity never recomputed (Phase 0, PR #7)
- **Finding:** Named round-4 findings passed; NOT READY narrowly.
  (P1-1) Persisted intent identity was shape-checked only: keys
  `OTHER-*`, externalRef.type `other`, sdkVersion `9.9.9`,
  baseRevisions 999 all passed; resume replayed another operation's
  start key and persisted its run; an inflated base snapshot bypassed
  the stale fence and overwrote a newer extracted value. P2s: adoption
  merge overwrote conflicting record carriers with the envelope
  (id/full/pipeline disagreement adopted, status disagreement merged);
  acceptance/envelope extra carriers present-but-wrong agreed
  (id/runId, nested eff carriers, mappingResult document/run ids,
  garbage extraction skipped, wrong-org mappingResult on a status
  envelope, unvalidated/absent envelope kind, absent expectedOrgId
  disabling org judging); bootstrap created/published content never
  compared (drifted mapping published exit 0), `valid:true`+errors
  proceeded, resolved-null get took the create path; status presence
  not whitelist (acceptance garbage/failed persisted, heartbeat
  `expired` + result.taskId other completed); upload receipt
  type/deletedAt/externalRef unjudged; `isNotFound` code-only
  (500/403+`not_found` true, and a round-4 test asserted it); fake SDK
  defaults (start documentId echoed from request, workspace
  truncated/resources defaults, validate-anything) and
  `truncated:{}` hashing as complete evidence. Minor: canonical
  Date/symbol-key collapse, marker outcome/appliedRuns and
  receipts-without-effectiveProcessing unjudged. Round-4 fail-before
  evidence was import-only for part of the suite.
- **Category:** idempotency | authorization/tenancy | contract |
  negative testing
- **Root cause:** identity that is a pure function of other persisted
  fields was trusted as stored instead of recomputed; merge/envelope
  code judged the carriers it knew and ignored the rest, so a
  present-but-wrong carrier agreed by omission — the same class one
  level deeper again. Test fixtures themselves seeded hand-made keys
  and inflated snapshots, encoding the assumption.
- **Pattern audit:** every persisted-identity field (keys, externalRef,
  sdk, content hash, derived ids, base snapshot vs application),
  adoption merge carriers, acceptance/envelope/mapping/extraction/
  claim/result/server-packet/heartbeat/delete/archive carriers,
  bootstrap create/publish/validate/get, upload receipt, status
  surfaces, isNotFound callers, workspace register shape, canonical
  encoding, marker/receipt coherence, and the fake SDK's defaults.
  Prior-round fixtures updated to deterministic identity (computed
  keys, hex content, snapshots derived from the application) rather
  than weakening assertions; the one stricter assertion
  (`isNotFound({code:"not_found"})` now false) is the reviewer's.
- **Prevention:** `deterministicIntentErrors` recomputes intent
  identity on the one path `pocStateErrors`/`decideStarter` judge
  through; base snapshot bounded by application revisions in state
  validation, starter and reconcile; adoption merge only adds absent
  carriers and poisons disagreement; present-carrier judging +
  required kind/org + status whitelists in the shared
  acceptance/envelope/fencing checks; bootstrap content comparison;
  fake SDK tightened to real shapes (full config records, register
  shape, judged validate, run-record acceptance identity).
- **Regression test:** `poc/phase0-documentcore/test/review-round5.test.mjs`
  (16 tests importing only exports that existed on 4ab6bfa; every
  sequence failed on that head before the fix — 0/16 — including
  script-level other-operation start key, adoption carrier conflict,
  bootstrap drift/validate/get-null, acceptance/upload identity, and
  heartbeat-expired completion). Staging re-run end-to-end (seed
  phase0-006, config v6): bootstrap created/published content
  verified live; upload externalRef required and present on the real
  receipt; acceptance `waiting`; heartbeat whitelist first failed
  closed on the real status `running` (added on that evidence, then
  validate-only + complete succeeded); envelope identity, reconcile
  applied + duplicate no-op, already-applied; cleanup document
  soft-deleted and config v6 archived across two invocations (first
  delete timed out outcome-unknown, second succeeded with
  already-archived config errors), worker queue empty.

## 2026-12-28 — PR #7 review round 6 (head 66ea016, NOT READY)

- **Finding:** P1 `baseRevisions` was bounded by application revisions
  but not bound into identity — tampering the snapshot 0→2 (current)
  kept keys recomputing and let resume overwrite newer extracted rev2
  with stale rev3, exit 0. P2s: known constants unjudged (slot
  `partner-aadhaar`, pinned `aadhaar@9` with consistent keys started);
  starter never compared intent `baseUrl` to the authenticated env;
  extra carriers (`pinned.extraPin`, `binding.orgId`,
  `receipts.orgId`) passed; an unidentifiable/conflicting second
  adoption candidate did not block adoption; adopted
  partial/awaiting-manual-review persisted a `startStatus` the
  validator rejects (rerun corrupt exit 11, not the same stop); every
  carrier was false in real shape and present-null was treated as
  absent across acceptance/envelope/mapping/extraction/claim/packet/
  result; `isNotFound` accepted conflicting status/statusCode;
  cleanup archive content unjudged beyond name and bootstrap stripped
  `stages`/`defaultFallback`/`provider` wholesale; `decideStarter`/
  `decideResume` were weaker than `pocStateErrors`; fake SDK
  overstated (validate drift, workspace entries, documentTypes echo,
  pending 0, `getTask {}`, heartbeat claimed, type defaults,
  hardcoded typeResolution version, all-empty workspace complete,
  canonical `-0` collapsed).
- **Category:** idempotency | authorization/tenancy | contract |
  state machine | negative testing
- **Root cause:** identity recomputation covered the fields named in
  round 5 but not the snapshot the fence actually trusts; judging
  enumerated known carriers instead of strict shape + present-incl-
  null, so unknown/extra/null carriers agreed by omission; adoption
  uniqueness counted only positively-identified candidates; decisions
  re-implemented a weaker state check instead of sharing the one
  validator; the fake encoded the implementation's assumptions
  instead of the probed server shape.
- **Pattern audit:** key/intent identity inputs, strict-key shape at
  every locally authored level, known constants, starter env binding,
  adoption candidate set (record + envelope + externalRef siblings),
  adopted-status persistence/rerun, all present carriers incl. null
  on acceptance/envelope/eff/mapping/extraction/claim/packet/result/
  heartbeat/delete/archive, `isNotFound` carriers, cleanup/bootstrap
  content comparison incl. derived views, decision entry points,
  workspace register shape, canonical encoding, fake SDK surfaces.
  Prior fixtures moved to a shared valid-state helper; two assertions
  strengthened per reviewer (valid+unpinned-second adoption now
  ambiguous; fake unseeded `getTask` not-found, not `{}`), none
  weakened.
- **Prevention:** `baseRevisions` inside the key hash; strict-key +
  known-constant judging in `pocStateErrors`; starter `baseUrl`
  binding; adoption blockers for any incoherent same-document
  candidate; `receipts.adoptionStatus` judged coherently; present-
  incl-null carrier judging with scoped shape-probed legit nulls;
  agreeing-404 `isNotFound`; archive content via `sameConfigContent`
  and derived policy views judged exactly; decisions require valid
  state; real 7-kind workspace register carrying `pan@1 published`;
  fake mirrors the 2026-12-28 shape probe, validate scoped to
  schema-shape.
- **Regression test:** `poc/phase0-documentcore/test/review-round6.test.mjs`
  (15 tests importing only exports that existed on 66ea016; 0/15
  before the fix, including script-level tampered-base resume,
  foreign-baseUrl starter, valid+conflicting-second adoption,
  adoption partial/manual rerun, cleanup archive drift). Full POC
  140/140, site 20/20 after. Staging seed phase0-007/config v7:
  bootstrap created+published v7 content-verified; starter failed
  closed on pre-round-6 state (archived manually after applied+
  cleaned verified), fresh upload 429 idempotency-in-flight
  (outcome-unknown, intent persisted, no receipts), provider
  requests stopped for the task — completion/cleanup/queue-empty
  unverified for round 6; recovery is externalRef lookup (not-found
  exit 5), never an upload-key replay.

## 2026-12-28 — Phase 0 PR #7 review round 7 (NOT READY on ddc2407)

- **Finding:** P1 baseRevisions known constant unjudged (tamper base
  0->2 + recompute keys; resume overwrote newer extracted rev2) and
  field incoherence (extracted->empty with value/rev2 overwrote;
  fence extracted-only). P2s: adoption merge present-null erasure;
  acceptance/envelope/eff extra carriers (mappingResult/extraction in
  acceptance, tenant/app/slot, extraction failed beside complete,
  runStatus banana, mapping input/provenance/output identity, foreign
  provider); claim/result/packet carriers (deleted/status/type);
  externalRef recovery incoherent document adopted and
  upload/delete/heartbeat/bootstrap-validation carrier subsets;
  isNotFound errorCode/type/httpStatus/response conflicts, decide
  appliedMarker undefined, foreign starter fresh, symbol keys; fake
  SDK laxity (negative limits, fallback deletion, deleted/other-org/
  v999 start, failed-run complete result, archived republish, delete
  restamp) and docs claiming an upload-key replay on resume (it
  externalRef-lookups, exit 5); workspace pan version incoherence/
  duplicates and garbage config timestamps stripped.
- **Root cause:** each round judged the carriers the previous round
  named; identity vocabulary (tenant/application/partner/slot/type/
  status/stage/provider spellings) and known-constant/coherence
  judging lagged one surface behind the reviewer.
- **Pattern audit:** one identity-context judge threaded through
  acceptance/envelope/eff/mapping/extraction/claim/result/packet/
  adoption/recovery/upload/delete/heartbeat/validation; strict
  shapes for typeResolution/pinned kinds/mapping output; status
  coherence per surface; local-state deep symbol/undefined walk;
  starter request known constants; workspace/config server-field
  coherence; fake SDK surfaces. Prior fixtures tightened (starter
  seed-derived ids, register latestPublishedVersion), none weakened.
- **Prevention:** fixture-constant baseRevisions + field coherence in
  pocStateErrors/applicationShapeErrors; present-null merge
  poisoning; every-present-carrier judging with unjudgeable =
  error; agreeing-carrier isNotFound; foreign request never fresh.
- **Regression test:** `poc/phase0-documentcore/test/review-round7.test.mjs`
  (18 tests importing only exports that existed on ddc2407; 0/18
  before the fix, script-level tampered-base/empty-source resume,
  present-null adoption, incoherent externalRef recovery, and
  upload/delete/heartbeat/validation extra carriers). Round 7 was
  offline/fake only: no DocumentCore/staging contact after the 429
  hard stop; staging completion remains unverified (gate 10 partial).

## 2026-12-28 — Phase 0 PR #7 review round 8 (NOT READY on 56a433d)

- **Finding:** P2-1 flat pin carriers (`mappingProfileId/Version`,
  `processingPolicyId/Version`) unjudged on acceptance/envelope/
  adoption/completion-result (foreign id / version 999 valid beside
  a correct effectiveProcessing); `deletedAt` on acceptance and
  mappingResult valid; extraction nested `document` naming another
  document valid; acceptance kind `result`, stage `classification`,
  contractVersion 999 and garbage `createdAt` valid. P2-2
  `isNotFound` nested carriers unjudged (`response.data.code` /
  `error.code` tenant_mismatch, `cause.status` 403 all true). P2-3
  persisted-state incoherence valid: `receipts.startReplayed`
  without runId, `recoveredByExternalRef` without documentId, a
  conflict naming a foreign run/partner/document/slot/generation,
  and `appliedRuns` carrying an extra foreign run beside the
  marker. Minor: `documentType` object with no version, and
  explicit-undefined id/version aliases laundered by `??`.
- **Category:** authorization/tenancy | contract | state machine |
  negative testing
- **Root cause:** the one context judge enumerated org/document/run/
  application/partner/slot/type/externalRef but not the pin,
  deletion, vocabulary, contract and timestamp spellings of the
  same identity, so each surface inherited the same blind spot;
  `isNotFound` judged two nesting levels of an error graph that
  nests deeper; state validation judged receipt/conflict/registry
  shapes field-by-field instead of the atomic writes the protocol
  actually persists.
- **Pattern audit:** identity-context judge and every caller
  (acceptance/envelope/adoption/eff+stages+attempts/mapping+input+
  provenance/extraction+classification/claim/result/packet+input+
  document/document/upload-wrapper/heartbeat/bootstrap-validation),
  nested pin/document objects, documentType aliases, `isNotFound`
  container graph, receipt-flag/conflict/appliedRuns/marker-outcome
  coherence. No assertion weakened; fake gained extra-carrier hooks
  for acceptance/status/result/upload surfaces (test infrastructure).
- **Prevention:** flat+nested pins, deletedAt/deleted, per-surface
  kind/stage/stageType vocabulary declared by each caller, contract
  `"1"`, parseable/coherent timestamps and nested-document judging
  inside `identityContextErrors` so no surface can forget a carrier
  class; cleanup delete response is the sole allowDeletedAt
  surface; recursively bounded, cycle-safe nested `isNotFound`;
  receipt flags require their identity, conflicts require the full
  binding, `appliedRuns` is exactly the marker run or empty.
- **Regression test:** `poc/phase0-documentcore/test/review-round8.test.mjs`
  (11 tests importing only exports that existed on 56a433d; 0/11
  before the fix, including script-level starter acceptance/upload/
  validation extras, resume result-envelope extras, incoherent-state
  exit 11, and heartbeat flat-pin refusal with poll untouched).
  Full POC 169/169, site 20/20 after. Round 8 was offline/fake
  only: no DocumentCore/staging contact after the 429 hard stop;
  staging seed phase0-007 completion remains unverified (gate 10
  partial).

## 2026-12-28 — Round 9 re-review of bc2a21a (NOT READY, no P1; POC 169, site 20 named pass)

- **Finding:** P2-1 foreign carriers still read as valid wherever the
  denylist had not enumerated the spelling: nested containers
  (`run`/`pipelineRun`/`application`/`partner`/`org`/`organization`/
  `tenant`/`workspace`/`task`/`claim`/`mappingRun`/`references`/
  `metadata`/`context`/`meta`) and flat aliases (`org_id`,
  `document_id`, `run_id`, `slotId`, `workspaceId`,
  `environment: "production"`, evil `baseUrl`, `sdkVersion`,
  `configVersion`, `provider`, `strategy`, `aiProhibited`, `useCase`,
  `runtimeOverride`, `variant`, `limits`, `extraction`, …) on judged
  surfaces; empty/type-only/documentId-only/id-only nested `document`
  partial identity; judge-only upload/heartbeat/bootstrap-validation
  surfaces allowing nested mapping/extraction/eff/run/references and
  upload `status: "deleted"`; symbol-keyed and inherited carriers
  invisible on some surfaces. P2-2 `isNotFound` container enumeration
  lagged again (`meta`/`context`/`extra`/`response.meta`/`cause.meta`
  tenant mismatch, `error_code`, symbol/inherited code read as plain
  not-found). P2-3 persisted marker outcome incoherent with the
  atomic reconcile write (applied + pan empty/rev0 + `slotState {}`
  + no `receipts.lastStatus`; quarantined + pan extracted; applied +
  manual-preserved conflict on panNumber beside pan extracted from
  the same run; `appliedMarker.at` 2020/2999). Minor: BigInt/circular
  carriers threw during judge error formatting; cleanup `deletedAt`
  before `createdAt` and nested deleted identity laundered by the
  top-level `allowDeletedAt`; acceptance `createdAt` future/year-only;
  versionless string profile/policy pins.
- **Category:** authorization/tenancy | contract | state machine |
  negative testing
- **Root cause:** denylist enumeration of identity spellings lagged
  one surface/spelling behind every round; judge-only surfaces kept
  script-local subsets; nested containers and aliases agreed by
  omission; marker/field/slot/conflict/receipt shapes were judged
  separately instead of the atomic reconcile write they persist;
  error-graph containers were enumerated instead of walking the
  graph; timestamp parseability was treated as coherence; error
  formatting assumed JSON-serializable carriers.
- **Pattern audit:** every judged surface moved to a per-surface
  carrier allowlist declared at the call site (identity judge fails
  closed without one): acceptance/envelope/adoption/eff+stages+
  attempts/mapping+input+provenance/extraction+classification/
  claim/result/packet+input/document/nested document, plus new core
  judges for the judge-only upload wrapper, heartbeat and bootstrap
  validation (scripts no longer keep subsets); neighbouring class
  audit covered workspace register/summary/defaultPipeline,
  identification output/candidate/evidence, reconcile binding,
  starter request, consumer org proof (document-type record and
  document list), config content comparison, resume adoption merge
  (every shared carrier compared canonically, not a named subset),
  and cleanup delete response judged whole without status stripping.
  Unknown carriers fail closed scoped: a real server carrier not yet
  shape-probed is rejected until a probe evidences it and a judging
  rule is added — deliberate, documented in core and README.
- **Prevention:** per-surface allowlists including shape-probed
  legitimate carriers (real eff present-null routing carriers, packet
  input `documentId` form as the scoped exception, heartbeat
  `running`); symbol/non-enumerable/inherited/non-plain carriers
  rejected in the shared carrier judge and deep-carrier walk;
  nested document must positively carry id + type; versionless
  string profile/policy pins invalid (`documentType` string remains
  scoped type-only identity like flat `type`); whole-graph bounded
  cycle-safe `isNotFound` judging code/type/status anywhere;
  marker/field/slot/conflict/receipt/time coherence mirroring the
  atomic reconcile write and the fixture field constants; strict
  full-ISO non-future server timestamps; BigInt/circular/throwing-
  getter carriers judge invalid via guarded judges and safe
  formatting, never throw; cleanup `allowDeletedAt` never propagates
  to nested records and `deletedAt` must cohere with
  `createdAt`/`updatedAt`.
- **Regression test:** `poc/phase0-documentcore/test/review-round9.test.mjs`
  (14 tests importing only exports that existed on bc2a21a; 0/14
  before the fix, including script-level upload/heartbeat/validation
  foreign-carrier refusal with poll untouched, cleanup leftover, and
  incoherent applied-state resume exit 11). No assertion weakened;
  fixtures strengthened to coherent shapes where they encoded the
  bug class (canonical applied state in `valid-state.mjs`, round-5
  hand-built applied state now uses it, round-3 completion result
  output is the contract `"1"` shape instead of `{}`). Full POC
  183/183, site 20/20, `CI=false npm run build` green after. Round 9
  was offline/fake only: no DocumentCore/staging contact after the
  429 hard stop; staging seed phase0-007 completion remains
  unverified (gate 10 partial).

## 2026-12-28 — Round 10 re-review of 10be2e1 (NOT READY, no P1; POC 183, site 20 named pass)

- **Finding:** P2-1 allowlisted-but-unjudged carriers: `mappingRunId`/
  `extractionId`/status trio foreign valid on all surfaces, heartbeat
  `claimId` uncompared, extraction `{}`/`{id other}`/`{status
  complete}` adoption-unique, provenance field/targetPath/source
  unbound with confidence-only valid, mapping input `extractionId`
  singular uncompared. P2-2 eff attempt interiors (provider object/
  fallback/requestedStrategy/status trio/workerPool/source)
  adoption-unique, `fallbackHistory` foreign/BigInt valid then
  throwing out of receipt JSON, stage status/runStatus failed valid.
  P2-3 `isNotFound` spelling enumeration lagged again
  (reason/errorType/error_type/kind/detail/title/message tenant,
  `httpStatusCode`/`responseCode` 403, `statusText` Forbidden, array
  extra prop, Map, inherited non-enumerable/symbol/`meta: true`).
  P2-4 legit breaks: validation `id` rejected (`VALIDATION_KEYS`
  omits `id`, dead judge), cleanup `deleted: true` rejected
  (allowance not threaded). Minor: marker precedence (quarantined
  post-submission+removed, stale+submitted+removed+legacy valid);
  workspace summary/`defaultPipeline`/register timestamps denylist;
  Object.prototype pollution carriers; validation references kind/id
  mismatch; cleanup evidence printing the whole delete response
  (mapping output).
- **Category:** authorization/tenancy | contract | state machine |
  negative testing
- **Root cause:** round-9 allowlists declared carriers without a
  judging rule for each — an allowlist entry is a promise to judge,
  and unjudged entries agreed exactly like denylist omissions;
  attempts were judged by a weaker subset than stages; error-graph
  judging enumerated spellings instead of judging values; allowances
  existed in one judge and were not threaded to the judge that
  actually rejected the legitimate shape; evidence persisted the
  server response instead of the proof.
- **Pattern audit:** every surface allowlist re-audited carrier by
  carrier (acceptance/envelope/adoption/eff+stages+attempts/mapping+
  input+provenance/extraction+classification/claim/result/packet+
  input/document/nested document/upload/heartbeat/validation, plus
  consumer-org document-type proof): status trio and
  `mappingRunId`/`extractionId` removed from the identity base and
  re-added only where judged; stage/attempt/packet-stage interiors
  unified in one routing judge; `isNotFound` rewritten as
  whole-graph value judging (foreign-token strings, carrier-shaped
  keys, containers, Map/Set, array extra props, inherited/
  non-enumerable/symbol/accessor carriers, prototype pollution);
  deep-carrier walk now flags BigInt/non-finite/accessor/
  non-enumerable/hole carriers; workspace summary/`defaultPipeline`
  allowlisted and register timestamps/reference kinds judged;
  cleanup evidence minimized.
- **Prevention:** status vocabulary per surface and run/mapping-
  status coherence against the carrying status; `mappingRunId`
  corroborated across surfaces or equal to the mapping id (sole
  carrier unbound; corroborated agreement is server-consistent
  identity, not an authority — disclosed scoped); `extractionId`
  bound to extraction/mapping input, input singular compared and
  alone unbound; heartbeat `claimId` compared with the claim
  threaded from the script; extraction positively carries org +
  document + status/resolution; provenance bound to its target;
  pinned stage/attempt routing interiors, non-empty
  `fallbackHistory` unjudgeable until shape-probed; validation `id`
  allowlisted+judged and reference kind/id bound; cleanup
  `deleted: true` under the threaded cleanup-only allowance, never
  nested; marker reason by reconcile precedence; prototype
  pollution fails judges closed. Scoped fail-closed disclosures:
  unprobed summary/`fallbackHistory`/stage source/workerPool
  vocabulary, `isNotFound` foreign-token mentions in legitimate
  message/URL, and carrier-shaped error fields describing something
  other than the error.
- **Regression test:** `poc/phase0-documentcore/test/review-round10.test.mjs`
  (12 tests importing only exports that existed on 10be2e1; 0/12
  before the fix in a clean 10be2e1 worktree, including script-level
  cleanup deleted:true + evidence redaction, heartbeat foreign
  claimId refusal with poll untouched, and bootstrap validation-id
  sequences). No assertion weakened. Full POC 195/195, site 20/20,
  `CI=false npm run build` green after. Round 10 was offline/fake
  only: no DocumentCore/staging contact after the 429 hard stop;
  staging seed phase0-007 completion remains unverified (gate 10
  partial).

## 2026-12-28 — Round 11 re-review of 960d9a4 (NOT READY, no P1; POC 195, site 20 named pass)

- **Finding:** P2-1 `isNotFound` token enumeration: hint
  quota/gone/something_else, http/meta numeric 403, function code,
  substring `not_found_gone`/prefix forms, slash/at exemption,
  items/Map/Set quota, aliasing (shared seen-set skips the second
  occurrence's carrier context), and code/type 404 counting as
  status proof all read as plain absence. P2-2 mapping input
  `extractionIds` extras (ext-OTHER beside ext-1) valid; envelope
  `extractionId` other self-corroborates via list membership.
  Minor: String.prototype pollution unjudged; `deepCarrierErrors`
  `[undefined]` returned `[]`; status `"404"` string carried no
  proof.
- **Category:** authorization/tenancy | contract | negative testing
- **Root cause:** round-10 value judging still keyed benignity to
  carrier-shaped keys and a foreign-token list, so unknown values
  under non-carrier keys (or in items/Map/Set) agreed by omission;
  a global seen-set judged a node once instead of per key context;
  any carrier-shaped 404 counted as status proof. Extraction
  binding used list membership (`includes`/bound-set) instead of
  exact equality with the extraction record, so extras rode along
  and the list corroborated itself. Prototype-pollution coverage
  stopped at container prototypes; explicit undefined was only
  corrupt under a caller flag.
- **Pattern audit:** `isNotFound` rewritten to judge values whole-
  graph (unknown code-shaped strings/numbers anywhere veto, exact
  absence, functions/bigints/symbols/undefined/holes invalid,
  scalar-carrier vs strict-container shapes, Map/Set extra
  properties, aliasing rejudged per key with cycle-only visiting
  stack, status proof only from status carriers incl. exact
  `"404"`); neighbouring surfaces re-audited for the same
  membership/self-corroboration pattern — mapping input list and
  every singular `extractionId` (record/mapping/extraction/input,
  acceptance/envelope/adoption/eff-nested) now bind exactly to the
  extraction record, with the sibling record id (never the
  carrying record's own assertion) threaded to eff surfaces;
  prototype-pollution set extended to String/Number/Boolean/
  BigInt/Symbol; deep carrier walk flags explicit undefined at
  element/property/top level unconditionally.
- **Prevention:** unknown values veto by construction, not by
  token list; only narrow key-scoped vocabularies (id, content-
  type, timestamp, method, URL, error name, prose message/detail
  with foreign-token veto) carry benign non-absence values, and
  unprobed single-token values (server header, level, version/
  retry number, problem-type URI) fail closed scoped until shape-
  probed — disclosed in core/env comments, invariants and README.
  Extraction list/singular with no bound record is unbound
  (receipts-eff nested mapping input likewise, unprobed shape).
  Hardcoded standard-prototype members: a future runtime member
  fails closed until added deliberately.
- **Regression test:** `poc/phase0-documentcore/test/review-round11.test.mjs`
  (4 tests importing only exports that existed on 960d9a4; 0/4
  before the fix, envelope/acceptance/adoption sequences for the
  extraction binding included). No assertion weakened. Full POC
  199/199, site 20/20, `CI=false npm run build` green after. Round
  11 was offline/fake only: no DocumentCore/staging contact after
  the 429 hard stop; staging seed phase0-007 completion remains
  unverified (gate 10 partial).

## 2026-12-28 — Round 12 re-review of bbb5d74 (NOT READY, no P1; POC 199, site 20, build named pass)

- **Finding:** P2-1 `isNotFound` key names unjudged —
  `tenantMismatch: true`, `quotaExceeded: null`,
  `meta: {forbidden: true}`, `errors: {quota: ..}` and array-extra
  foreign keys read as plain absence; status proof came from any
  status-segment key (`statusId`/`statusAt`/`statusText`/
  `fooStatus`/`statusFoo` 404) and `responseStatus` numeric proved
  while the string vetoed. Minors: prose token enumeration
  (payment/insufficient/billing prose true); scalar entries
  unbounded (200k props/Map ~364ms, only containers counted);
  `stack` skipped for plain objects (laundering); legitimate
  axios/problem-detail/headers shapes fail closed undisclosed as a
  conscious choice; Function/Promise/Date prototype pollution out
  of scope.
- **Category:** authorization/tenancy | contract | performance/
  bounds | negative testing
- **Root cause:** round-11 value judging left the key name itself
  unjudged — a foreign signal moved from the value into the key
  (with a benign boolean/null) agreed by omission, exactly the
  Map-key pattern already judged in one container kind but not
  object/array keys. Status-carrier recognition by segment
  substring made neighbouring carriers (`statusId`, `fooStatus`)
  into proof, and the container rule made `responseStatus`
  numeric/string incoherent. Bounds counted containers, not the
  scalar entries that dominate cost; `stack` was skipped by key
  name for every node kind instead of judged.
- **Pattern audit:** every key-bearing surface in the error graph
  re-audited — object keys, array extra properties, Map keys (now
  one `keyVetoes` judge: foreign vocabulary + polarity keys),
  inherited carriers (already vetoed), symbol keys (already
  vetoed); status carriers enumerated exactly with neighbours
  keeping their own id/timestamp/prose vocabularies; prose keys
  enumerated exactly; entry counting across properties/Map/Set/
  array elements whole-graph; stack judged on Error and plain
  object alike (V8 accessor stack read and judged, non-frame lines
  foreign-scanned); prototype-pollution set extended to
  Function/Promise/Date/RegExp with the remaining exotic-prototype
  scope disclosed.
- **Prevention:** judge names and values as one carrier; proof
  carriers are exact sets, never segment substrings; bounds count
  total work (entries/text), not container count; no key name is
  a skip list. Conscious accepts/fail-closed disclosed in code,
  README, architecture and invariants: generic prose beside an
  exact proof; axios/problem-detail/raw-headers shapes and
  foreign-key-name errors (`deletedAt`, `validationErrors`) thrown
  until shape-probed; own-name enumeration of a huge object
  remains runtime O(n) (~0.1s at 200k) though judging stops at the
  512-entry bound.
- **Regression test:** `poc/phase0-documentcore/test/review-round12.test.mjs`
  (5 tests importing only exports that existed on bbb5d74; 0/5
  before the fix). No assertion weakened; no `src/` or package
  files touched; synthetic only. Full POC 204/204, site 20/20,
  `CI=false npm run build` green after. Round 12 was offline/fake
  only: no DocumentCore/staging contact after the 429 hard stop;
  staging seed phase0-007 completion remains unverified (gate 10
  partial).

## 2026-12-28 — Round 13 re-review of 1ce39d5 (NOT READY, no P1; POC 204)

- **Finding:** P2-1 `isNotFound` key/prose denylist synonyms:
  `wrongOrg`/`notAuthorized`/`restricted`/`suspended`/`blocked`/
  `locked`/`notOwner`/`authFailed`/`subscriptionLapsed`/
  `accountClosed`/`unpaid`/`overdue`/`disabled`/`inactive` keys
  carrying true/null and prose "not authorized" / "wrong org" /
  "access restricted" / "account suspended" / "no access" /
  "belongs to someone else" read as plain absence. Minors: stack
  frame-line laundering ("at tenant mismatch (...)"), plain-object
  stack getter invoked (mutation), Proxy ownKeys hiding a carrier,
  polarity null (`found`/`success`/`exists: null`), legitimate
  `notFound`/`isNotFound: true` and `AggregateError` breaking
  undisclosed, bounds-enumeration scope, exotic-prototype scope.
- **Category:** authorization/tenancy | contract | negative testing
- **Root cause:** rounds 11–12 judged values and key names against
  foreign-vocabulary lists, so any synonym the list had not named
  agreed by omission — the same enumeration lag as rounds 6–10,
  one level up (keys/prose instead of values/spellings). The
  round-12 generic-prose conscious accept made prose a carrier
  with no vocabulary at all. Stack judging skipped frame lines
  and invoked accessors by key name; enumeration trusted
  `ownKeys`, which a Proxy controls; polarity was judged only on
  the contradicting boolean, leaving null/string unknown.
- **Pattern audit:** every key-bearing surface in the error graph
  (object/array-extra/Map keys, nested containers, headers) now
  shares one exact allowlist; every prose surface (message/
  detail/details/title/statusText, stack non-frame lines) shares
  absence-shaped judging; key-class vocabularies judge before the
  exact-absence shortcut (absence string under polarity/status/
  name/timestamp/method keys no longer launders); Proxy veto
  audited into the core carrier judges (`carrierKeyErrors`/
  `deepCarrierErrors`, revoked included, checked before any
  trap-invoking enumeration); stack accessor identity audited
  (genuine V8 getter only); prototype-pollution set extended to
  `AggregateError.prototype` with the remaining exotic scope
  disclosed in code/invariants/README.
- **Prevention:** default-deny allowlists replace denylists
  wherever the legit vocabulary is enumerable — an unknown key
  vetoes whatever it carries and prose must be absence-shaped by
  construction; a conscious accept for unjudged text is a carrier
  in disguise and gets tightened, with the legit break disclosed
  (generic prose, unknown carriers, subclass error names fail
  closed until shape-probed). Judging never invokes judged code
  (custom getters, Proxy traps) except the genuine V8 stack
  accessor whose materialization is the judged evidence.
- **Regression test:** `poc/phase0-documentcore/test/review-round13.test.mjs`
  (6 tests importing only exports that existed on 1ce39d5; 0/6
  before the fix). No assertion weakened; round-12 fixtures that
  encoded the tightened shapes (generic-prose accept, arbitrary
  `k*` bounds filler) were strengthened to the new contract. Full
  POC 210/210, site 20/20, `CI=false npm run build` green after.
  Round 13 was offline/fake only: no DocumentCore/staging contact
  after the 429 hard stop; staging seed phase0-007 completion
  remains unverified (gate 10 partial).

## 2026-12-28 — Round 14 re-review of a145a10 (NOT READY, no P1; POC 210)

- **Finding:** P2-1 prose polarity inversion — "document is not
  missing/absent", "not missing", "no missing document" read as
  absence in message/detail/stack. P2-2 synonym values under
  allowlisted keys — id `wrongOrg`, requestId `notAuthorized`,
  statusId `subscriptionLapsed`, headers x-request-id `wrongOrg`,
  url reason `accountSuspended`, href `not-authorized`,
  content-type `application/account-suspended` read as absence.
  P2-3 identity judge invoked ~60 Proxy traps (mutation from
  judging); exported `symbolKeyErrors` trapped and returned []
  agreement. P2-4 status container laundering
  (`{status:{code:"not_found"}}` beside a proof,
  `{status:[{status:404}]}`) and subclass constructor laundering
  (`TenantMismatchError`/`ForbiddenError` instances reading name
  "Error") read as absence.
- **Category:** authorization/tenancy | contract | negative testing
- **Root cause:** round-13 default-deny judged key names and prose
  words, but not prose polarity (the marker counted without its
  governing negation), not the values of allowlisted id/url/
  content-type carriers (shape-only vocabularies), and not the
  constructor on the prototype chain (skipped as a method-like
  carrier); status was missing from the scalar-carrier set, so a
  container interior laundered proof. Proxy handling recorded
  the error in one judge and then kept judging through the traps
  in the next — a verdict without an early return is still
  reading judged code.
- **Pattern audit:** every prose surface (message/detail/details/
  title/statusText, stack non-frame lines) shares structured
  polarity; every id/url carrier (id/requestId/statusId/
  x-request-id/url/href/link, nested/Map/array alike) shares the
  segment scan (camel/kebab/snake/digit segments, combos either
  order, concatenated and repeatedly percent-decoded forms);
  content-type/contentType exact media allowlist; every status
  spelling scalar; every prototype-chain constructor judged
  (plain/exotic/subclass classes veto, `NotFoundError` pinned
  legit). Proxy audit across all judges: central descriptor-only
  scan in the guarded wrappers (nested/Map/Set/symbol/accessor/
  prototype carriers, bounded) before any impl reads a field,
  early return in `identityContextErrorsImpl`/`symbolKeyErrors`,
  and the unguarded judges (pinned/baseRevision/presentField/
  carrier/deep/canonical/partnerValues/reconcile/decideStarter/
  select*/sameConfig/derivedPolicyStages/workspaceHash) audited
  to the same zero-trap rule, Proxy-prototype included.
- **Prevention:** polarity is part of the phrase, not a word
  count; an allowlisted key never makes its value benign — value
  vocabularies are exact or segment-judged, never shape-only;
  scalar carriers carry scalars, including status; class
  identity is vocabulary and is judged, with the legit subclass
  pinned explicitly; judging never invokes judged code — a
  Proxy anywhere in the judged graph is one error and zero trap
  invocations. Disclosed legit breaks/residuals: unprobed media
  types and synonym-segment ids/urls fail closed until
  shape-probed; a constructor renamed to an allowlisted name is
  indistinguishable by name alone.
- **Regression test:** `poc/phase0-documentcore/test/review-round14.test.mjs`
  (5 tests importing only exports that existed on a145a10; 0/5
  before the fix, counting-Proxy zero-trap assertions included).
  No assertion weakened; no `src/` or package files touched;
  synthetic only. Full POC 215/215, site 20/20, `CI=false npm
  run build` green after. Round 14 was offline/fake only: no
  DocumentCore/staging contact after the 429 hard stop; staging
  seed phase0-007 completion remains unverified (gate 10
  partial).

### 2026-12-28 — Upload attestation and save controls must bind to their inputs (Phase 4)

- **Finding:** Selecting a different Aadhaar file could carry over the
  first file's masking confirmation. The shared input wrapper styled
  disabled controls, but did not pass `disabled` to the underlying input.
- **Category:** state machine | atomicity/crash | negative testing
- **Root cause:** UI flags outlived the file they described, or affected
  appearance without disabling keyboard editing during a write.
- **Pattern audit:** All four slots use one file chooser. The draft
  editor uses the same input wrapper for text, dates and role selection.
  An uncertain upload keeps a single captured file, sequence and job ID.
- **Prevention:** Selecting a file clears confirmation. The wrapper now
  forwards disabled and error state to MUI. An upload response must echo
  the attempted job ID and the next slot sequence. Draft-create recovery
  stores only a pending UUID scoped to the signed-in user.
- **Regression coverage:** The Phase 4 contract suite covers the upload
  receipt and save recovery. Phase 8 browser checks include replacing a
  confirmed file and attempting keyboard edits mid-save.

### 2026-12-28 — The staging navbar still needs analytics context (Phase 4)

- **Finding:** Omitting the analytics provider broke the navbar's
  interaction hooks and prevented the staging form from rendering.
- **Prevention:** Keep the provider and omit its tracking ID on staging.
  Mount the route event tracker only in the main site build.
- **Regression probe:** Rendered the actual app and LLP route in Chromium
  with local auth and API fixtures. The navbar, saved draft and all four
  upload slot states rendered. Live Google Sign-In and backend verification
  remain in Phase 8.

### 2026-12-28 — Review undo must survive slot replacement (Phase 5)

- **Finding:** An old pending suggestion could remain in its form field
  after upload replacement removed the original card's Undo action.
- **Prevention:** The form field retains its own Undo action for every
  pending document choice. The draft save still verifies the slot on
  the server, and reload discards unapplied choices while retaining
  manual edits. Phase 8 should exercise replacement after selection.

### 2026-12-28 — Preserve the manual comparison value until save

- **Finding:** Choosing a document suggestion could erase an unsaved
  manual value before the owner had finished comparing the options.
- **Prevention:** Keep the manual edit as the comparison baseline and
  omit it from the save payload while a document choice is selected.
  Reload discards the manual alternative only when it finds the same
  confirmation saved. The draft contract regression covers both outcomes.

### 2026-12-29 — Phases 1–7 frontend review: guards covered one surface each (draft PR)

- **Findings (all verified in code before fixing):** B1 unsaved edits lost
  on SPA navigation/Back (only `beforeunload` + button confirm existed);
  B2 upload state local to the slot, racing save/submit/remove; B3 reload
  rebase had no base, silently overwriting newer saved values and pending
  removes; B4 polling was success-only inside a 10-minute window and the
  review step never refreshed; M1 a no-op edit restating a confirmed value
  was kept as "manual", downgrading provenance; M3 draft response
  validation was shallow enough to white-screen on nested access and
  unknown submission problems were dropped; M4 401/403 stranded the user
  and the pending-draft marker survived sign-out; M2 CI never built the
  frontend — and the production build was in fact broken on `main`
  (`Object.hasOwn` vs the ES2020 lib), undetected.
- **Root cause:** each protection was implemented on the one surface where
  it was first needed (tab close, slot component, happy-path reload,
  success polling) instead of as a shared predicate/registry/policy.
- **Pattern audit / prevention:** single unsaved-work predicate for every
  exit path; upload registry lifted to the editor with explicit
  save/submit/remove decisions; three-way rebase with conflicts surfaced;
  one bounded poll policy shared by upload and review; no-op edits dropped
  at edit time, rebase and payload; bounded response projections plus an
  error boundary; auth errors mapped to re-sign-in with marker clearing;
  CI now installs and builds. Lockfile decision left open:
  `package-lock.json` stays gitignored, so CI installs within semver
  ranges until the owner decides to track a lockfile.
- **Regression coverage:** `tests/llp-review-fixes.test.mjs` (B1–B4, M1,
  M3, M4 decision tables, projections and wiring assertions); existing
  contract expectations updated for `conflicts: []` and for M1 dropping an
  explicit clear of an already-blank field. Live browser/auth/staging
  behavior remains UNVERIFIED (Phase 8).
- **Open:** M5/M6 were not defined in the brief handed to the implementer,
  so they are documented here as open rather than guessed at.

### 2026-12-29 — B3 recurrence: close/reopen paired stale edits with a fresh revision (draft PR #12)

- **Finding (external review, verified):** B1 lifted unsaved edits above
  the editor keyed by draft, but without the base draft they were made
  against. Closing and reopening (or hash flip away/back, remount, draft
  switch A→B→A) loaded a fresh revision and paired the retained edits with
  it unchecked; Save then sent the stale value with the fresh revision,
  overwriting a newer saved value — the exact B3 class, through the
  restore path instead of reload.
- **Root cause:** the three-way rebase was wired to the one surface where
  B3 was found (`reload()`), while B1's retention created a second pairing
  surface (initial load) that carried edits without their base. A
  protection is only as wide as the state it travels with.
- **Pattern audit (every edits↔revision pairing):** initial load on
  close/reopen, hash flip, remount, draft switch — was blind, fixed via
  `restoreEdits`; reload — already three-way, now falls back to the
  retained base when the current draft was cleared (denied load) instead of
  rebasing base-less; save refetch and submit receipt — clear edits and
  adopt the fresh draft as base atomically; slot polling/refetch — never
  touches draft or edits, pass; sign-out/in and account switch A→B→A —
  retained state is keyed by uid and unmounts, pass; full page reload —
  retained state is in-memory only, pass. Partner edit/remove/add aimed at
  a partner absent from the base, and any rebase without a base, now fail
  closed as conflicts (a genuinely new partner add and already-applied
  edits still reconcile).
- **Prevention:** edits and base are one retained record
  (`RetainedEdits`); every fresh-draft adoption goes through
  `restoreEdits` or clears edits with the new base in the same update.
  When lifting state above a component to survive unmount, lift its
  provenance/base with it and audit the restore path as a new write path.
- **Regression coverage:** exact close/reopen sequence (stale edit
  conflicts, save payload carries fresh revision without the stale value,
  non-diverged sibling edit survives), partner divergence/remove,
  absent-in-base edit/remove/add, missing-base fail-closed, draft-switch
  A→B→A isolation, and wiring assertions (initial-load restore, retained
  base fallback, uid keying, stable `setRetained` identity) in
  `tests/llp-review-fixes.test.mjs`; the three new tests failed pre-fix.
  Contract tests now pass an explicit base. Live browser/auth/staging
  remains UNVERIFIED (Phase 8).

### 2026-12-29 — Upload section gated on saved designated partner hid documents from new partners

- **Finding:** `canUpload()` required a saved partner whose saved role
  was `designatedPartner`, so a just-added partner (pending edit, empty
  saved fields) never showed the Identity documents section until a
  manual save + reload, and non-designated partners never got slots at
  all. The homepage likewise offered only Start/Sign out/manual
  draft-link, with no saved-drafts list, and PAN was a manual input.
- **Root cause:** a backend precondition (documents need a saved
  partner) was implemented as a UI visibility gate instead of being
  satisfied at upload time; role, which the backend fence no longer
  requires for uploads, was part of that gate.
- **Pattern audit / prevention:** document visibility is unconditional
  per partner card (upload + review); the saved-partner precondition is
  met by a silent, single-flight save before the first upload, sharing
  the manual save path so retained-edits/base (B3) and upload-registry
  (B2) protections are inherited, not re-implemented. PAN moved to
  document-derived read-only, with manual `panNumber` edits stripped
  at the payload boundary so retained edits cannot overwrite a
  confirmed PAN. Homepage list follows the backend cursor contract
  (short page ≠ end).
- **Regression coverage:** `tests/llp-partner-documents.test.mjs`
  (visibility wiring for new/unsaved/non-designated/designated, four
  slots, no manual PAN + payload strip, auto-save sequence/failure/
  concurrency, B3 adoption, list contract/projection/homepage states).
  Live browser/auth/upload remains UNVERIFIED.

### 2026-12-29 — PR #14 review: preparing uploads invisible to guards; empty page stranded drafts

- **Findings (external review):** (P2a) Upload preparation (silent
  save, sequence read) was slot-local state, never registered in the
  editor activity registry: once the silent save cleared the pending
  edits, navigation/removal/submission guards dropped while the upload
  was still preparing, and an existing partner's upload clicked during
  another partner's auto-save PUT immediately, racing the save's
  PATCH/refetch. (P2b) Load more rendered only inside the non-empty
  list and "No saved drafts" keyed on row count alone, so an empty
  first page with a non-null `nextCursor` (revoked memberships
  filtered server-side) stranded every draft behind the cursor.
- **Root causes:** the B2 registry modelled only the PUT itself, not
  the preparation the auto-save feature added in front of it; the save
  gate single-flighted saves against each other but nothing
  coordinated saves against upload execution. The list UI treated
  "rows returned" as "drafts exist", ignoring that the cursor contract
  (short page ≠ end) extends to empty pages.
- **Pattern audit:** every guard consumer of the registry (unsaved/
  navigation, removal/role, submission, manual save) now sees
  `preparing`; reload/step-switch/sign-out paths re-checked (reload
  and controls disable while a save action runs; slots stay mounted
  hidden in review; leave confirms via the same unsaved predicate).
  The component test also exposed a duplicate-card intermediate render
  (saved partner + still-pending add) remounting upload slots and
  dropping their activity — pending adds already in the draft no
  longer render a second card. Pagination: the drafts list is the only
  cursor surface; load-more dedupe and error/retry paths unchanged.
- **Prevention:** preparation is part of the upload's registered
  lifetime, registered synchronously at click; save vs upload
  execution is one shared readers/writer coordinator (writer
  preference, synchronous reservations) instead of per-path waits;
  pagination affordances key on the cursor, never the row count.
- **Regression coverage:** `tests/llp-pr14-review-fixes.test.mjs`
  (coordinator interleavings both orders + same-tick + failure release
  with an overlap detector, preparing guard predicates, wiring order,
  empty-page cursor projection, tolerant `processingStatus`
  projection) and `src/pages/LLPApplication/llpReviewFixes.test.tsx`
  (empty page + cursor → Load more → resume; saved-partner upload
  queues behind a save; full editor interleaving: auto-save held open,
  existing-partner upload clicked mid-save does not PUT, guards hold
  after edits clear until the preparing upload's PUT finishes). The
  P2b component test failed pre-fix. Live browser/auth/upload remains
  UNVERIFIED.
- **Dependency noted:** partner-level processing status
  (processing/partial/complete/conflicts-pending) has no backend shape
  yet (axemytax-api PR #10 sends no such field); the frontend consumes
  a known `processingStatus` tolerantly and renders nothing otherwise,
  pending backend confirmation of the field name/enum.

### 2026-12-29 — Contract alignment: guessed `processingStatus` vs real `identityProcessing`; manual PAN now 400

- **Finding:** the backend contract landed (axemytax-api PR #10,
  029891d) with a different shape than the tolerant guess:
  `identityProcessing` object on draft GET partners[] (status incl.
  `empty`, counts, per-document summaries, reconciliation with
  conflicted field names), and manual `panNumber` in partner fields
  now rejects the whole patch `400` (set/restate/clear).
- **Root cause / pattern audit:** a guessed field name is a silent
  no-op forever — tolerant consumption hid the mismatch instead of
  surfacing it. Audited every `processingStatus`/`panNumber` site:
  projection, card rendering, copy, component + node tests, docs; and
  every save-payload path (single `saveDraft` PATCH boundary; manual
  and silent saves share it; acceptances are the only `panNumber`
  key allowed). The existing payload strip already covered
  restate/clear, but no test proved it — now pinned.
- **Prevention:** align to the named contract in the same round it
  lands; keep tolerance for absent/malformed (older backend) but test
  with the real shape verbatim, and assert the guessed field is no
  longer consumed. Deploy coupling: this PAN-stripping frontend must
  be live no later than the backend that 400s manual PAN, and the
  backend (with its Firestore index built) goes first for the list /
  ordinary-partner upload / `identityProcessing` surfaces.
- **Regression coverage:** `tests/llp-pr14-review-fixes.test.mjs`
  (real-shape projection incl. degraded sub-parts and
  candidate-value non-projection; save payload never sends
  `panNumber` in fields across set/restate/clear/add/acceptance) and
  the component test (status + counts + conflict label render). Live
  backend remains UNVERIFIED until PR #10 deploys.
