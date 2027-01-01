# Benchmarks

`@haive/module-benchmarks` is an admin-only server module. S1 provides storage and pack
codec v1; it starts no jobs, invokes no models, imports no worker code and has no web part.
`public-modules.json` lists it; api and worker depend on it through `pnpm module add`.

## Deploy

Listing in `public-modules.json` is mandatory (`check-public-modules`); the module is
installed and active by default. While active, every worker boot runs its ensure-schema.
The first boot creates `haive_module_benchmarks`. Stock compose Postgres uses a superuser,
so this works; a database role without CREATEDB stops the worker at boot if the database
has not been provisioned. Removing the module leaves its database as Missing data.
Schema rollback is roll-forward only; retain applied migrations.

## Store

The worker's `./ensure-schema` hook receives the module database context opened by
`openModuleDatabase`: `moduleDatabaseName('benchmarks')` selects its own database, never
core tables. The hook applies packaged SQL under `withSchemaLock`. Its
`benchmark_schema_migrations` journal records version, SHA-256 and application time in
the same transaction as DDL. It validates every known checksum before applying anything,
refuses forks and out-of-order upgrades, and tolerates an already-applied version.
SQL migration assets must be named `NNNN_name.sql`, with unique, contiguous numbers
`0001` through `N`; malformed SQL filenames, duplicate numbers and gaps refuse startup.

`benchmark_packs` identifies immutable versions by `(pack_id, input_hash, key_hash)`.
Experiments reference that tuple, freeze a cohort/hash and a policy containing cells,
slots and limits. Runs reserve one declared experiment/slot under the experiment row
lock; a uniqueness constraint resolves concurrent reservations without another attempt.
A composite foreign key pins the experiment's pack and cohort identities. A reservation
has a null outcome until one finalization records succeeded, failed, timed_out, cancelled
or unknown. Finalization cannot overwrite an observation. Cancellation preserves reservations;
completion requires every declared slot to have a final outcome.

Grades append under `(run_id, grader_version, key_hash, replay_identity)`. Their foreign
keys require a finalized run and a registered key version of the same pack/input. A
superseded-grade reference stays on the same run. Database triggers prevent grade edits
and deletes, pack edits/deletes, identity changes and repeat lifecycle transitions.
SQL also refuses a grade superseding its own identity. Row triggers do not block TRUNCATE;
module writers must not use it to erase history.
Grades keep status, nullable bounded score and the complete check/coverage vector.
Unknown cost, usage, served identity, actual effort decision and timing stay null.
Effort sources retain the adapters' `step`, `provider`, `scale_max`, `dropped` and `none`
vocabulary; `minimal` is excluded by the current catalog and `ultra` is supported. No live task/provider foreign
keys exist. Key corrections insert pack versions and append grades without another run.

The `BenchmarkStore` server export provides insertPack, createExperiment, reserveRun,
finalizeRun, appendGrade and finishExperiment plus bounded reads. Recovery uses
getRunBySlot and listUnfinalizedRuns; run lists sort by `(run_index, slot_id)`.
markRunDispatched claims `dispatched_at` with one conditional update while the experiment
is open and the run is unfinalized. Only the winner receives the row and may send the paid
call; repeats/concurrent losers get `run_already_dispatched`. Finalized runs and closed
experiments are refused with their own lifecycle codes.
A null stamp means reserved but never sent; a stamp without a result requires conservative
recovery. Store lifecycle refusals carry a stable `BenchmarkStoreError.code`. Callers must check
module active/ready before starting work. They must publish bounded artifacts before
inserting opaque `artifact:` references; S1 does not publish artifacts or resolve paths.
Secret-looking data is refused before SQL writes. A result refused by the secret scan
leaves its run unfinalized; the runner must finalize with an exclusion code. JSONB uses postgres's explicit JSON
parameter wrapper; passing a canonical JSON string to a JSONB parameter double-encodes it.

Antigravity identity and pricing use shared `resolveServedModel` and the VOLATILE,
provider-scoped `SERVED_MODEL_LABEL_IDS` measured table. The sole binding is
`Gemini Neon (High)` → `gemini-4-neon-high`, measured with agy 1.5.32 on 2027-01-01
in run `9af3f461-f042-44e5-9079-1c9c054c9485`. A new binding requires retained
requested-id/served-label evidence, CLI version and run identity, plus controls for
the exact pair and unknown labels. There is no label parsing or requested-id guess.
Settlement and judge identity inspect every Antigravity `label` observation and retain
the raw evidence; differing labels exclude `mixed_model`. An unmapped nonempty label
remains unknown/different and cannot match a requested id merely by agreeing with its
text. Resolved served ids drive `servedModel`, settlement costs, both execution ports
and price approvals. Served-first precedence remains; a mismatched approved price is
refused, unknown labels stay unpriced, and subscription prices are notional.
Mixed-model or rerouted Antigravity totals also stay unpriced (`source: 'none'`,
null `billableUsd` and `notionalUsd`), even if the approved rate matches one observed
model: aggregate tokens cannot be attributed across models. Usage and raw evidence
remain available. Settlement consumes the current producer shape (resolved `served`,
optional `rawLabels`); a correctly mapped run with no `--model` is not a reroute.
Absent labels retain requested-model pricing precedence.

## Read API

The loader supplies session, deactivation and admin gates. Routes accept UUID query
identities, never filesystem paths. Each request opens and closes its module pool even
on query failure, so an idle API pool cannot obstruct teardown. GETs pass
`createIfMissing: false` to `openModuleDatabase`, so they never create a database. Only the worker ensures
schema; an active module still starting may return a database error until it is ready.

- `GET /m/benchmarks/packs?limit=50&cursor=…`
- `GET /m/benchmarks/experiment?id=<uuid>`
- `GET /m/benchmarks/runs?experimentId=<uuid>&limit=50&cursor=…`
- `GET /m/benchmarks/run?id=<uuid>`
- `GET /m/benchmarks/grades?runId=<uuid>&limit=50&cursor=…`

Lists return summaries without manifest, snapshot, result or breakdown bodies; detail
endpoints retain those bodies. Pack detail is `GET /m/benchmarks/pack?packId=…&inputHash=…&keyHash=…`;
grade detail is `GET /m/benchmarks/grade?runId=…&graderVersion=…&keyHash=…&replayIdentity=…`.
Lists use unique-key cursors bound to their endpoint/filter, with a default of 50 and a
maximum of 100. Missing single records return 404. Unknown/duplicate query fields and
malformed bounds/cursors return 400 before opening the pool. GETs only read observations;
there are no execution or ingest HTTP routes. Private pack data remains admin-only.

## Pack codec v1

Directory transport is `manifest.json` plus raw `objects/sha256/<hash>` files. There is
no second envelope transport; S4's offline git bundle is a referenced raw byte object.
The codec validates complete contents before returning bytes for later materialization;
it executes nothing.
Filesystem reads take a repository anchor and relative pack directory through fs-safe.
The migration reader uses a trusted installed-package asset anchor, not repository data.

Strict schemas reject unknown fields/versions. Tasks, fixture detect/form/upstream/
preparation/prompts/environment, state/retrieval/runtime and key documents use byte/hash
references. Fixtures also pin step source, unit/agent/seat, shape and apply mode. Referenced
payloads are opaque bytes here; the later capture/runner owns allowlisted state projections,
repository bundle verification and runnable-pack admission. A valid codec pack alone grants
no execution authority. No reference pack or remote import is supplied by S1.

Canonical JSON sorts object keys by Unicode code point, preserves array order and rejects
duplicate keys, malformed UTF-8, BOM, invalid Unicode and non-finite/non-JSON values.
The input hash covers identity, provenance, repository and contestant inputs; the independent
key hash covers facts, tests, ideals, rubric and correction log. Neither hashes itself.
Key-only changes preserve input identity. Files use canonical relative POSIX paths and
100644/100755 modes. Duplicate/colliding paths (NFC, then Unicode uppercase/lowercase, then NFC again, including each parent directory
and file/directory conflicts), links/special entries, missing/unreferenced
objects and byte/hash mismatches refuse. Credential candidates use the shared scanner,
including binary bytes with NUL removed for scanning. This is a conservative candidate
filter, not proof that arbitrary opaque/compressed objects contain no secrets.

Injectable defaults: 2 MiB pack, 128 KiB/40 source files, 256 entries/fields, depth 16 and
512 KiB manifest JSON. Directory listing and reads are bounded before allocation. JSON,
transport overhead and every raw object count toward their respective byte limits.

## Validation and rollback

Module tests cover codec and DTO controls. API tests exercise the actual module loader;
worker `benchmark-store-db.test.ts` is gated by `BENCHMARK_STORE_TEST_URL` and refuses any
database except `benchmark_store_test`. CI lists it in GATED. It proves real SQL locking,
checksums, foreign keys, atomic refusal and append-only history on a scratch database.

Stop writers and retain artifacts/history for rollback. To destroy module-owned SQL data,
deactivate and run its explicit teardown while installed, then remove/rebuild; the host
owns database handle closure. Removing the package alone keeps data. Never edit/delete
an applied migration: shipped schema reversal requires a later numbered roll-forward
migration. There are zero core migrations in S1.

## S4a authored PHP assets

`benchmarks/packs/php-reference-v1/` now supplies the bounded synthetic Parcel Ledger
repository as separate initial-only and review single-ref offline bundles in codec v1
objects. `repository.bundleObject` carries only initial history; the review bundle
is embedded in the grading-only facts object. S4b uses `selectContestantBundle`
(`@haive/module-benchmarks/contestant-bundle`) to select by unit before restoration. The initial tree
has 32 files; the separate authored review tree plants atomicity, payload-bound
idempotency, result-envelope and containment defects. Answer keys, hidden PHP tests,
ideals and mutations remain grading objects. `benchmarks/packs/README.md` documents
references, pinned dependency runtime inputs and the acceptance commands.

The manifest truthfully records model generation (OpenAI, exact Codex model unknown),
so graded runs and topic reports exclude OpenAI-family contestants on that pack under the
2026-12-16 owner policy in the benchmark plan. It is not a hand-written human reference. The private
sibling stays outside the repository; only its opaque key hash is in the reference
rubric. Tests may validate an explicitly selected local authored pack with
`BENCHMARK_AUTHORED_PACK`; private output must stay in its private directory.

Two more packs share the format: `php-reference-claude-v1/` (Anthropic-authored, S4c,
`BENCHMARK_CLAUDE_PACK`) and the shared `php-reference-gemini-v1/` (Google-authored through the
Antigravity CLI, S4g, `BENCHMARK_GEMINI_PACK`), on which OpenAI and Anthropic contestants are
compared directly and Google contestants are excluded. `benchmarks/packs/README.md` records each
pack's generator, role and validation commands.

The runnable (captured) forms live in `benchmarks/captured/<packId>/` (T867, owner decision 2026-12-19): each is the
authored pack with strict runtime pins, captured by `bench capture`, plus a verification plan as a key correction
(gemini-v1 authored through agy, claude-v1 by a fresh `claude -p` run of its own family). The authored packs and their tests stay untouched. The capture inputs (`upstream/<packId>/`,
`runtime-evidence.json`) are tracked beside them, so `bench capture --check` re-runs from the repository; the
directory is tool output, prettier-ignored, and its README records the producer commit and the commands.

Every capture slot is non-runnable: source hashes use all zeros, while refs use
zero bytes and the standard empty-byte digest so S1 hash integrity still holds.
`checkPackCaptureReadiness` (`@haive/module-benchmarks/pack-admission`) is the pure
S2/S5 admission gate for these sentinels, missing payloads and `TODO_S4b` state (a fixture without `retrievalSnapshot`
is `{unitId, field: 'retrievalSnapshot', reason: 'missing-object'}`; a present one is inspected like the other refs); it
does not change S1 storage or replace later runtime/grader admission. No real detect/form,
upstream, preparation, prompt, source hash, spec/KB/plan/form rows or retrieval
snapshot has been fabricated. S1 validity is transport validity only. S4b supplies
real S2 captures; S5 supplies actual graders and proves semantic 100/0/intermediate
controls. The original S4a Vitest checks established structure and authored
coverage-vector consistency only; S5a below adds actual pure grader controls. Real PHP red/green behavior is established by the manual runner:
`node modules/benchmarks/test/fixtures/php-controls.mjs --vendor "$PARCEL_VENDOR" --report "$PARCEL_REPORT"`.
Last recorded run: 18/18 suite expectations matched, plus the partial repair stayed
red (four boundary failures). The ideal A supplies executable equality/durable-read/restart evidence, and all seven ideals ground their declared coverage; this does not establish model-output grades.
The standalone PHP control helper takes preinstalled,
hashed dependency bytes and uses only its owned, bounded, offline throwaway container.

## S2: authored single-unit preparation

Worker `benchmark/{capabilities,capture,manifest-inputs,prepare-unit}.ts` supplies the
capture/preparation seam. There is no runner, model call, queue, module-database writer,
CLI command or reference pack in S2. `AdvanceStepParams.capturePreparedDispatch` is an
optional harness observer at both dispatch boundaries. No production caller installs it;
absence adds no reads, writes or events. Singleton reservation and `prepareWorkspace`
remain in their existing order. A singleton observer failure releases its unqueued
reservation; mining uses its existing unsent-row cleanup.

`capturePreparedDispatch(args, inspectionContext)` returns a `FixtureRef` containing S1
fixture metadata and content-addressed objects. It stores exact raw builder/final prompt
bytes and canonical detect/form/upstream/preparation/environment objects. Only
`public-authored` and `private-authored` repositories are admitted. `createCapturedPack`
assembles the first fixture; `appendCapturedFixture` adds or replaces a unit in a validated pack.
Both are asynchronous because v2 verifies the selected bundle tree; they use S1's codec
and retain the independent key hash. The legacy S2 form requires the
base file manifest and corpus to match; v2 uses the selected-bundle verifier described below.
Capture reads only the corpus index and the unit's own snapshot object (the fixture's `retrievalSnapshot`) from
`inspectionContext.frozenObjects`, refusing an absent/corrupt object; it never copies grading objects from that map. Nothing publishes files automatically.

`prepareBenchmarkUnit(fixtureRef, context)` returns `{ sourcePrompt, dispatchPlan,
phaseArgs, fingerprint, diagnostics }`. It never calls general task advance, apply or an executor. `sourcePrompt` carries the CANONICAL persona markers (`unsealPersonaMarkers` in `prepareBenchmarkCore`): the sealed form is a per-advance, in-memory spelling that never reaches a fixture, a hash or an observation ([Prompt containment](prompt-containment.md)). The `request` in `phaseArgs` still holds the sealed prompt `resolveDispatch` read, valid in this process only: never persist it.
It invokes the real triage builder, exported `buildPlanExpansionOffer`, peer `selectAgents`
(choosing only `peer-reviewer`) or implementation prepare/builder, then shared augmentation
and the normal pure `resolveDispatch`/adapter path. The context supplies a strict,
credential-free provider projection; wrappers, environment variables, extra arguments and
credential objects are excluded. The fingerprint includes the provider, requested effort
and transport in addition to the frozen inputs. Unsupported/dropped effort refuses.

The exact captured Node version is always retained in the environment object and input
fingerprint. Preparation does not require that historical version to equal the host's:
S3 owns refusing mixed comparison cohorts using source/dependency/build/runtime identity.
Preparation still refuses changed sources/trees, incompatible platform/architecture, mixed
rules and runtime image identity. Legacy S2 compares the single CLI version; v2 scopes it to
the baseline profile, leaving independently verified comparison-cell versions to S3.

The preparation payload is a strict, versioned frozen-read set. Every optional group is
explicit: absent is an error, while an empty array records known absence. V1 supports
known-empty attachments, ledger, learned guidance and global KB; lexical retrieval has an
explicit corpus index object, settings and the unit's snapshot object named by the fixture's `retrievalSnapshot`. Browser, DDEV, integrations, custom MCP, LSP, DAG and
fix passes refuse. Rules, approvals, skills/personas, runtime image, seeds, the production
worktree-boundary decision (false for a repository-root dispatch such as triage before
01-worktree-setup) and the sandbox toolchain fact for the frozen image (null when production
resolved none) remain frozen input data. Capture uses the production instruction-chain scanner and freezes its boolean
verdict and rules-file identity for each registered adapter, without retaining instruction
bodies. Preparation verifies the selected adapter's verdict before passing it to isolation;
a missing, duplicate or changed verdict refuses, including imports into excluded git metadata.
The pure dispatcher receives the declared lexical-only MCP surface, its RAG entry enabled only
when the frozen `runtime.ragMode` wires it (S3 PR A); S3 still
has to materialize and enforce that surface before any execution is possible.

The database is an in-memory Drizzle pg-proxy reader keyed by exact SQL, parameters and
wire projection. It has no connection string or live fallback. A missing read or attempted
write poisons preparation even when a best-effort production reader catches the exception;
unused recorded reads refuse too. T853's repository setting and resolved task/config rows
are replayed through the real `implementationChecks`, including `resolveSlots` over the
verified authored tree. The setting and resulting inclusion decision must agree.

The exported peer selector is decorated by `stampVerificationStep`. Freeze its matching
first-wave `verification.tree` read stamp (same logical task/step, generation and clock,
retaining its original changed-file fingerprint rather than substituting the manifest
tree hash), so the real selector does not measure live git or attempt an
observation write. Freeze tamper-history rows normally. The existing persona adapter requires an LSP-capable
surface before it pastes fork-point judging personas; the no-LSP v1 cohort retains the
embedded protocol fallback even when persona bodies are frozen. S2 preserves that gate. Nonempty `fix_tests.before` history
is refused in v1: its settlement and manifest reader would introduce filesystem/config
reads beyond this cohort. No production observer or history logic is changed.

The inspection context names repository/source anchors. `inspectTree` hashes all authored
files, executable modes and directories, including untracked state; only a root `.git`
directory is excluded. It refuses links, special files and bounded-size violations,
using held descriptors. The shared `pathSchema` refuses any other path with a component
matching `.git`, `.env`, `.env.*` or `.npmrc` (case-insensitive), as well as unsafe relative
POSIX names. It does not recognize every credential filename or scan file contents for
secrets: inspection hashes bytes. Content candidate scanning runs during S1 pack assembly
through the codec; it is not proof that arbitrary content is secret-free. `inspectSources` hashes the caller's explicit source
inventory. Capture compares the supplied before-image with a fresh inspection; preparation
compares before and after building. Changed inputs refuse before the observer is invoked.
S3 must supply the complete loaded-code/build inventory and actual CLI/image verification;
S2 does not attest that an arbitrary inventory proves an entire installed runtime.

Controls compare augmentation from baseline `b433c88a4` (frozen unchanged control code
in `test/support/dispatch-baseline.ts`, without copied prompts) with all four real builders, final Codex argv/stdin and app-server JSON-RPC bytes.
Tests cover T853 on/off, optional builder branches, peer persona/history, missing frozen
reads, moving trees, plan-node/seat/provider-version mismatches, key separation, codec assembly and a
single descriptor-tree fixture built once and copied for each filesystem control.
Rollback removes harness consumers before shared exports; retain fixtures and applied S1
migrations. There is no production capture switch to enable in this slice.

## S4b T1 capture contracts and first preparation

Worker `benchmark/payloads.ts` decodes `s4b-state-v1`, `s4b-lexical-v1` and the extended
runtime pins. Bounded canonical JSON/strict parsing precedes recursive schema decoding:
512 KiB, depth 16 and 256 entries/fields; assembly retains S1's 2 MiB pack budget.
Authored seeds are at most 32 KiB, each unit overlay at most three files/8 KiB, forms
2 KiB, summary plus feedback 1 KiB and seed plans eight nodes. Every assembled selected
tree remains within 40 files/128 KiB. Limits are injectable; refusal never truncates data.
Known absence uses explicit nonempty JSON, not an empty-byte transport object.

State embeds authored task/document/plan seeds, logical IDs/clock/seed and each unit's
repository role/commit/tree/file inventory, explicit overlay, projections and decisions.
The lexical corpus (version 2) is an index with the production recipe/configuration and complete lexical search
settings, plus one pack object per distinct snapshot (role, commit, tree, source identities, hashed chunks). A snapshot
object carries no unit id, so units with equal snapshots share one object, and each fixture names its own in
`retrievalSnapshot`. The 512 KiB JSON cap bounds one snapshot, not the corpus: v1 kept every unit's snapshot in one
object and php-reference-gemini-v1's reached 543,536 B (five of its seven snapshots identical); in v2 it is four objects
of 76-85 KB. The v1 form (one object with a `snapshots` map) is refused everywhere and never migrated; no published pack
holds one. Repo-local
production chunks have no metadata columns; this cohort accepts only `{}` metadata and
excludes global KB. A later corpus projection needs an explicit version change.
Verification-image/package/vendor pins remain intact. `runtime.capture` separately records
the preparation and verification image IDs, inspected IDs, toolchain fact, baseline dispatch
and disabled runtime/tool policy. These documents are controller data, not a catalog to
mount in a contestant workspace.

`preparation-payload.ts` strictly decodes unversioned S2 with an explicit recapture diagnostic
and defines `CapturedPreparationV2`. V2 adds `schemaVersion: 2`, a credential-free
`baselineDispatch`, approved JSON-pointer `hostPathBindings` and `deliveryHash`. The last
hash covers exact adapter argv/stdin/config/app-server delivery, excluding only the worker's
host cwd; final prompt bytes stay in their existing manifest object. Baseline replay checks
source, final prompt and delivery independently; comparison cells retain source equality
and build their own adapted delivery. Changed version evidence in an app-server verdict
cannot disguise a baseline CLI mismatch.

Legacy replay keeps S2's nonempty image identity forms (including tags and repository
digests), case-sensitive inspected tree names and the 256-entry inspection budget;
v2 alone requires inspected immutable image IDs and the assembled 40-file/collision
checks. Legacy dispatch still accepts the production multi-provider `codexAppServer`
verdict map; v2's baseline projection requires only its selected provider. Applying
those v2 refusals to legacy would reject inputs that S2 could produce, so they are
scoped to v2. Both versions refuse unsafe relative source-hash keys: S2's production
`inspectSources` already enforced the same `pathSchema`. Controls replay each legacy
image form, a 41-file tree, case-distinct names and a multi-provider verdict map, and
refuse traversal, absolute and credential-path source keys before inspection. Legacy
CLI version equality remains enforced; its refusal now names the baseline version. Legacy
providers do inherit the shared provider schema's length caps (model 256, CLI version 128,
effort 32 characters), which S2 did not check; no real provider value comes near them.

`captureBenchmarkUnit` accepts verified read sets/source/tree seeds without prompt inputs.
It and `prepareBenchmarkUnit` share `prepareBenchmarkCore`: the actual builders/prepare or
selector, augmentation, pure dispatcher and adapter. Replay retains outer-fixture validation
and prompt comparisons. No apply, executor, network, live database or Redis is opened.
Capture checks the exact owned boundary/toolchain blocks in the leading Haive sequence,
including production order and duplicate refusal; quoted body blocks remain data. All
preparation/toolchain/environment image IDs must match a controller-supplied inspected
`sha256:<64 lowercase hex>` ID. This is a trust seam for actual inspection, not proof
that a syntactically valid hash came from Docker.

`assemble-pack.ts` replaces a complete fixture set by matching unit ID, pins each existing
slot's step, shape, agent and seat in both replace and append (a plan or peer slot whose identity is
not valid for its step is an uncaptured placeholder and takes the derived identity, reported as
`initializedSlots`; a valid slot must equal it), preserves ordering,
base `inputs.files` and key refs/bytes/hash, and prunes superseded unreferenced objects.
It selects each unit's bundle with `selectContestantBundle` and requires the trusted
`verifySelectedTree` controller callback to inspect that bundle's commit/tree/files. The
captured checkout must equal this verified selected tree plus its explicit overlay; review
additions/deletions are independent of the base manifest. State projections, the corpus snapshot (the
fixture's `retrievalSnapshot`, resolved through the fixture's own objects) and runtime/baseline pins must agree. Legacy create/append remain strict about the base tree;
v2 cannot use them without the same selected-tree verifier.

T2 supplies actual selected-ref restoration, authored loader/seed recorder, corpus export,
image inspection/probe evidence, workspace binding, producer-build attestation and atomic
publication/CLI/check mode. T1 validates binding pointers and the reserved
`/__haive_benchmark_workspace__` value but refuses nonempty bindings at execution of the
core until that binding controller exists. No authored pack content changes in T1.

## S3 PR A: request parity

Preparation builds its dispatch request with the code production builds it with, so the two
cannot drift. `step-engine/dispatch-request.ts` owns the caller-side fields: `llmRequestFields`
(singleton step), `miningRequestFields` (one mining agent), `miningToolProfile`,
`miningDisallowedTools` and the sub-agent denial set `SUBAGENT_DISALLOWED_STEP_IDS`, all moved out
of `step-runner.ts` unchanged. Its two `resolveTaskDispatch` literals spread them and keep only
their own keys inline (providers, saved CLI choice, prompt budget, custom tools, integrations,
persona marker ids, snapshot refs, `houseRules`); `saved-cli-skip-sites` and
`house-rules-dispatch-guard` pin that shape. `orchestrator/dispatch-decisions.ts` owns the
task-aware layer: `applyTaskDecisions(request, decisions)` returns the request `resolveDispatch`
receives from a `TaskDispatchDecisions` value, and `neutraliseUnresolvedTemplateMarkers` breaks a
template persona marker whose id the step did not name. The dispatcher reads every decision from
live state and passes it in; the benchmark passes frozen ones from one private `frozenDecisions` and
imports no live resolver (a structural control scans its imports). All IO and the dispatcher's
second pass (codex verdict, fork-point and template personas, agent isolation) stay in the
dispatcher.

Production bytes do not move: the invocation kernel parity snapshots are unchanged and
`dispatch-request-builders.test.ts` compares both modules with a frozen copy of the earlier code
(`test/support/dispatch-request-baseline.ts`, which imports none of the code under test).
`benchmark-request-parity.test.ts` compares each unit's benchmark request with that copy's output
for the same frozen inputs. The benchmark request changed in these ways: unresolved template
markers are neutralised (a raw benchmark request never was); the mining surface has
`hasGitDirectory = !ragOnly`; `lspByProvider`, `composedLspProviderIds` and `appServesOtherTree`
are present; capabilities, tool profile, persona ids, `preferVision` and the denial set come from
the step spec instead of a hand copy (no benchmark unit is in the denial set today). Still frozen by
design: empty `userServers`, `appReach` null, an empty global KB digest, and `houseRuleSelection`
as `disabledSelection()`, whose status stamp differs from production's and sits inside every
`deliveryHash`.

`runtime.ragMode` (`internal` or `none`) freezes the production RAG decision. It is optional in
the legacy runtime, where absent reads as `internal` (the bytes that cohort was captured with) and
a stated value is read as written, and required in v2. `deriveUnitSeeds` seeds the repository's
onboarding-tooling mirror as `internal`, `createSeedReader` refuses a mirror that decodes to
anything else (`Unsupported seeded repository ragMode`) and the controller asserts the read set's
ragMode against the seed (`assertRagModeMatchesTooling`; both come from the one mirror today, so it
only guards a later second source). `rag.enabled` is `ragMcpWired(ragMode)` from
`sandbox/rag-mode.ts`: absent or `none` disables it, as in `resolveRagMcpConfig`, which calls the
same helpers. The worker-environment gate (`CONFIG_ENCRYPTION_KEY`) stays in `mcp-surface.ts`, and
a frozen request keeps the RAG url and token empty.

`PrepareContext.transportPolicy` carries the S3 transport policy into `invokeOpts`. The per-call
`effortLevel` is passed unchanged, so a conflicting effort reaches the adapter's own refusal
(`TransportPolicyRefusal`, `invalid-policy`, capability `effort`) and model and effort have one
source; an adapter that ignores policies refuses one as `unsupported-transport`. A policy makes a
replay non-baseline (only source equality is compared, never the baseline final prompt or delivery
hash), `captureBenchmarkUnit` refuses one (`First capture must be policy-free`) and the fingerprint
hashes it only when present. A policy with `mcp: 'none'` or `toolsOff` gives an empty MCP surface,
so `rag.enabled` is false. Execution work reads two frozen facts from a preparation:
`prepared.phaseArgs.request.sandboxToolchain[provider.id]` and `deliveryHash(prepared.dispatchPlan)`.

`capture-inventory.ts` now lists `dispatch-decisions.ts`, `dispatch-request.ts`, `mcp-surface.ts`
and `rag-mode.ts`, plus `committed-snapshot.ts` (`snapshotToolProfile` now shapes a mining request)
and `transport-policy.ts` (a policy replay regenerates its argv through it), plus `persona-seal.ts` (the persona marker nonce, [Prompt containment](prompt-containment.md)): 53 paths. Editing any
listed file changes the capture-time source hashes and makes replay of an earlier pack refuse; no
real pack has been captured. Rollback is a revert: the legacy runtime still parses without
`ragMode`, but a v2 pack captured after this change carries it and the earlier strict schema
rejects the key, so such a pack needs recapture.

## S5a pure graders

`@haive/module-benchmarks/graders` exports `readGradingKey`, `gradeCandidate`, the
individual pure graders, `combineVerdicts`, `toGradeDto` and
`checkPackGraderReadiness`. They execute no processes, writes, network or model calls
and import no worker. The frozen grader/rubric version is `s5a-v4`. Key corrections
change keyHash, preserve inputHash, and record the previous hash with date/reason.
The owner withdrew English-phrase rationale scoring after cross-family paraphrases
lost credit and keyword lists gained it; the new key records that correction.

Criteria declare structural evidence, a neutral judged fact, or both. Structural
checks measure paths, identifiers, line overlap, normalized snippets, shared severity
coercion, routes, plan operations/dependencies/code links, protected test/command
outcomes and forbidden tree effects. Judged facts receive no automatic textual
credit. In a plan unit the judge alone decides a judged criterion (owner decision 49, 2026-12-22): its
`code-links` and the keyed dependencies, which are matched through links, are reported as the checks
`code-links:<criterion>` and `keyed-dependencies` and change neither the score nor what the judge is asked. The
plan-expand prompt wants a link only where a file already implements a node, so a plan for unbuilt work that
followed it could score 0 at most. A plan criterion with no judged fact is still decided by its links. The same holds in a
triage unit (owner decision 51, 2026-12-22): a judged criterion's `anchors` are reported as `anchors:<criterion>`,
because the triage prompt asks for one or two sentences and never for code names. Before that, no point of the
pilot's eight triage-b and triage-c answers reached the judge. A wrong route is still a completed zero. Known negatives are judged penalty items; allowed review extras have weight
zero and never hide another criterion at the same location. Unknown facts stay
untriaged. Review reports structural precision over distinct non-neutral findings;
allowed extras are neutral and unmatched claims exclude matched criteria/extras.
Precision does not multiply the headline score. Other semantic precision remains
null/provisional.

A `CandidateGrade` carries structural checks, `judgeItems` (criterion ID, neutral
fact, penalty flag, grounding, bounded verbatim excerpt), criterion state and all
used injectable limits. Field labels, UTF-8 byte offsets and hashes preserve
verbatim source identity. Cuts are explicit and respect code points; truncated
items remain unmeasured with a reason even when supplied verdicts. Penalties see
every answer field; grounding (including keyed source spans) never filters answer
text. Failed structural gates emit no judge item. Without verdicts it says `needs_judge`, with null score and
unmeasured judged checks. `combineVerdicts` accepts explicit established,
not_established or unclear verdicts from one judge identity (model, family, prompt
hash, rubric version). Unclear gives neither credit nor penalty. Established facts
cannot override failed structural gates. Identity includes the complete grade,
limits and judge provenance. Cross-family/blind dispatch belongs to S5c; no judging
calls occur here. Prose and open-ended quality remain unmeasured.

One judged excerpt is capped at 65,536 characters (`MAX_JUDGE_EXCERPT_CHARS`, also the judge protocol's cap). The cap
was 16,384 until 2026-12-24; an implementation excerpt is the answer plus every changed file (whole then; since T890 its
diff against the base), and whole-file excerpts measured 26,000 to
31,000 bytes on one unit that no plan could judge (cut evidence is the very likely, not proven, cause). 65,536 is about
twice the largest measured. Each judge item carries its own copy, so `maxGradeBytes` (512 KiB) and the judge request
limit (512 KiB) bound the total first: about 480 KiB divided by the number of judged facts (measured 2026-12-24: about
33,800 characters each for the reference implementation unit's 13). A pending grade over
fifteen sixteenths of `maxGradeBytes` keeps its judge items with the excerpts withheld and marked truncated, so the judge
refuses them instead of the grade turning `invalid_output`, which scores 0; the last sixteenth is room for the verdicts.
A grade made under a cap of 16,384 or less keeps the earlier behaviour, so it replays unchanged. The cap is part of the
grade identity, the judging policy hash, the calibration key (`excerptPolicySha256`) and the plan and cohort hashes: a
calibration made under another cap is not reused, and a plan approved before the change matches only when its runtime
document states `maxExcerptChars: 16384` in both `judgeOptions` and `graderOptions`.

S1 storage and its SQL status constraint are unchanged. `toGradeDto` stores pending
grades as `not_run` with null score and `coverage.gradingStatus = needs_judge`, and
preserves the complete judge interface/identity in coverage. Final grades use
`graded`. S5b must append using that identity as replay identity and wire the
readiness gate; this module does not claim storage replay or admission integration.
The complete portable authoring contract is in `benchmarks/packs/README.md` under
Grading schema, without reference-pack-specific criteria.

Triage reports native parsed-object acceptance separately from the strict route,
rationale and confidence contract. A worker parity test pins the native branch.
Raw/fenced extraction stays with the runner. Plan grading reuses the shared schema
and reference normalization, checks ordered operations, captured existing versions,
breadth/depth, code paths and dependency cycles. A new node needs a title and a body and may be of any schema
kind, taskable or not, with or without `codeLinks`, as the plan-expand prompt asks; a link that is given needs evidence
and a known path. (Until 2026-12-22 a new node had to be a taskable component with a link, which refused every
plan that followed the prompt. The check id still ends in `-taskable`: renaming it would change every stored
plan grade's identity.) New nodes default as the applier does; unlink and versioned leaf delete are supported. Plan
instruction-following is a judged penalty fact, with the entire patch (including
task proposals, operation reasons, summaries and node fields) available to the
judge. A marker quoted or refused is not structurally rejected.
`parsePlanPatch` is worker-only; `applyPlanPatch` is shared but requires SQL. S5b
must exercise them against disposable versioned state, including existing ancestry,
edges and concurrency (S3 PR F's `plan-verify.ts` does). The pure grade reports that
check unmeasured. The applier accepts a captured node's `parentRef: null` only for an
unchanged root, so a non-root node restating null, or a node moved and then nulled, is
rejected; it has no depth check, so `plan-verify.ts` counts a created chain below a
captured non-root node. A concurrent edit surfaces only as a stale-version conflict.

Implementation consumes trusted recorded public/hidden tests, protected harness
flags, commands, lint, containment and forbidden observations, actual/reported paths
and touched-test flags. Required tests cannot be missing, duplicated or skipped.
Unavailable infrastructure leaves score/recall null unless a forbidden effect
already establishes failure. Secondary credit can require primary hidden tests;
file-report discrepancies deduct within their criterion. Language lint suffixes
are pack data. Document facts and penalties receive candidate raw text plus trusted
recorded `changedFiles: [{ path, text, truncated?, deleted?, baseUnavailable? }]`, labelled
separately with the same verbatim offsets and excerpt integrity checks. Since T890 (owner
decision 2026-12-24) `text` is the file's unified diff against the unit's base, never the
whole file: 5 context lines (enough for the enclosing statement or guard; git's default is
3), hunks merged when at most 10 unchanged lines separate them, an added file every line
from `/dev/null`, a deleted file its two headers with `deleted: true`, and a file whose
original cannot be read an empty `baseUnavailable: true` entry. Paths must be unique, and
members of `actualFiles` unless `deleted`; injectable defaults cap files at 40 and each text
at 131072 code points. Missing nonblank trusted text leaves positive implementation facts
unmeasured, even with verdicts; any `baseUnavailable` entry leaves every judged item,
penalties included, unmeasured (`missing_base_text`); a truncated entry keeps all judge
items unmeasured. The recorded result accepts no semantic `facts` or stance-bearing claims.
S5b owns protected verification with restored tests/config/bootstrap/dependencies,
execution limits and write-path checks (S3 PR F builds it). Synthetic controls are not
PHP execution; only PR F's opt-in container control is.

Readiness uses synthetic oracle verdicts to grade every ideal, empty output and
hardest-two omission control. It verifies nonempty judged facts and structural
evidence, ideal identity, weights, full coverage and exact expected scores.
Authored field witnesses require complete, nonempty, untruncated ideal evidence
and actual witness removal for omitted judged facts in the hardest controls;
retained facts must retain their text. These corpus checks do not infer meaning. Ideal
must be 100, empty 0 and omitted-hardest control strictly between. Penalties are
excluded from positive weight and hardest-pair selection. Oracle verdicts never
become contestant judge observations. The authored reference passes this grader
gate; capture readiness still fails. Runtime/capture/transport policy remain the
runner's gates. Rich grade output is bounded before DTO parsing; arrays respect
schema caps and used limits are retained in identity.

## S5c C1 pure judge protocol

`@haive/module-benchmarks/judge` supplies strict bounded request/reply and observation
schemas, exact served-model family policy (`s5c-family-v1`, SHA-256 over canonical
version/map, currently `421edabc7df5df8fda4a0d315a6be3ce89f74eeb3fcc8e03d35323ca0246aa64`), deterministic seeded fact ordering and blind prompts using the shared
`REPO_IS_DATA_ANSWER_LINES` / `fencedAgentBlock` containment. Original S5a items and
their labelled excerpt offsets/hashes remain controller evidence; only opaque local
IDs, context, facts, grounding and excerpts reach delivery. Identity labels derive from
contestant served model/family, pack-author family and run labels. The prompt builder
checks the contestant's supplied family against the exact served model in the default
or injected family map (including its hash), and requires a canonical pack-author
family. Unknown models or mismatched evidence refuse. Only request data
is scanned in linear time per bounded label using indexed neighbouring code points.
One family-name list includes model names such as Opus, Sonnet, ChatGPT and Gemma.
Hyphens, digit runs, underscores and sentence-ending dots end identity tokens;
path separators and file-extension dots preserve data such as CLAUDE.md,
.claude/settings.json and GEMINI.md. Claude.ai is also treated as path data.
Known leakage refuses without rewriting originals. Truncated/unavailable items
refuse. A refused prompt throws `JudgePromptRefusal` with a `reason`: `truncated`, `unavailable`, `unblinded`, `size`
(item count or a context, excerpt, request or prompt limit) or `invalid`, taken from the refusal's own structure and
never from its message. `prompt_refused` stays the code callers match; the reason travels beside it (`detail` on a
`bench run` refusal line, `reason` on a runtime plan refusal). Replies require the exact ID set and strict JSON with
only criterionId and verdict; extra properties, including rationale, are refused. A reply that is, as a whole, one closed
fenced block
(`parseJudgeReplyWithMetadata`: found by `scanFences`, opener on the first non-blank line, closer on the last, info
string empty or `json`) is unwrapped and its inside goes through the same strict codec; anything else around the JSON
is refused. The whole raw reply is bounded and strictly decoded before unwrapping, the response hash covers the raw
bytes, and the result records `replyFenced` (absent when no reply was parsed; older rows lack it). Owner decision
2026-12-20: G3 run 5's judge (GLM 5.2) fenced valid JSON despite the prompt's "no Markdown" line. Exactly two observations must match served model, family,
map version/hash, CLI/adapter, prompt hash and S5a rubric; mixed transcript models
refuse. Unanimity establishes/rejects a fact; disagreement or unclear stays neutral.
The prompt's three verdicts are exclusive (since protocol `s5c-protocol-v2`): `established`, the excerpt clearly asserts the fact;
`unclear`, it addresses the fact but is hedged, conditional or contradicts itself; `not_established`, everything else.
In v1 a hedge fit both of the last two: 10 of the 21 distinct calibration items the 2026-12-22 pilot's judge missed were that
overlap. The protocol version is part of the calibration key and of every request, so rows of another version neither
qualify, combine nor replay under the current one.
v3 (2026-12-23, one night) added that a fact stated only in part is `not_established`, and was withdrawn; do not reuse the name.
The current version is `s5c-protocol-v4` (T890): implementation excerpts carry diffs, so a judge qualified on
whole-file evidence is not qualified for them, and the instructions gain one sentence on reading a unified diff
(`-` removed, `+` added, the rest unchanged context).
MEASURED: on `plan-expand-c` 5 of 13 partly stated facts still stayed unsettled (v2: 8 of 15), and on `implement-b` DeepSeek V4 Pro,
qualified under v2, answered `not_established` in both calls on the one hedged calibration item expected `unclear`, so it no longer qualified.
A wording change needs a calibration run on every unit in use before it ships, not only on the unit it was written for.
Reduction verifies the seeded local-ID mapping and its hash binding to the prompt,
then returns only S5a `JudgeVerdict[]` for `combineVerdicts`; invalid/missing
observations throw and leave the caller's pending grade unchanged. Eligibility checks
the named allowed families (zai, moonshot, alibaba, deepseek) and separation from
contestant and pack author; Ollama is transport, Amp requires OpenAI,
and agy's family follows its served model. The injectable map defaults to v1's 30 verified identity strings: install-observed
served/requested ids and current Anthropic ids recorded in the retained S1 evidence,
plus every agy catalog id mapped by prefix. Each entry records its source in policy.ts.
Unverified guessed tags are excluded; judge-candidate Ollama Cloud tags join a later
map revision at calibration. C3 must bind requested to served for CLIs such as Codex
that report no served model. The map selects no judge and grants no live qualification: funded Ollama Cloud selection, requested/served binding, isolation,
tools-off, calibration, immutable storage and replay remain later slices. This slice
adds no migration, executor, worker integration or calls.

## S5c C2 judge observations and admission

Module migration `0002_judge_observations.sql` adds storage only. `JudgeStore` is
exported from `./store`; strict request/result DTOs are exported from `./judge`.
It starts no executor, model call, calibration, replay, CLI or HTTP route. A stored
plan hash does not authorize expenditure or prove qualification. Matrix-time
approval and tools-off/family/calibration admission remain C3–C6 responsibilities.

`benchmark_judge_observations` records one declared experiment/slot per batch/call,
including calibration attempts (control id, no contestant run) and candidate
attempts (target run FK). The experiment FK freezes pack/input/key/cohort; an insert
trigger checks the declared kind, unit, control, repeat, fact order and policy /
calibration hashes, and binds candidates to the target run's experiment, slot,
unit and pack/input/key. No fabricated contestant run is needed for calibration.
The immutable request holds source/final prompt, fact/grounding and mapping hashes,
seed/permutation, labelled original excerpt spans and hashes, protocol/rubric/
excerpt versions, opaque artifact reference and pinned dispatch configuration.
Artifacts must already exist; C2 validates manifest shape, not artifact bytes or
live execution evidence. Control expectations belong in separate controller
artifacts and are never part of the blind judge request.

A null dispatch stamp means reserved; `markObservationDispatched` wins one
conditional pre-send claim. A stamped call cannot be sent again. Exactly one
completed/failed/timed_out/cancelled/unknown result freezes response artifact/hash,
raw votes, exclusions, requested/served/billed identity evidence, effort, tools,
usage, cost snapshot and timing. Completed requires response, non-null identity
and the exact local vote-id set. TypeScript and SQL bind any supplied identity's
prompt hash, rubric version, repeat index, CLI/adapter and family-map identity to
the stored request/slot; completion alone is not a qualified verdict. Identical finalize
redelivery returns the saved row without an UPDATE; different evidence refuses.
SQL triggers refuse any finalized UPDATE (including a no-op), DELETE, identity
change or dispatch reset. Only cancellation may finalize an unsent reservation.
Cancellation closes admission/dispatch while allowing outstanding calls to settle;
completion requires all declared contestant and judge slots finalized. As in S1,
writers must not bypass row history with TRUNCATE.

New experiments may opt into immutable `policy.admission` v1: dry-plan hash,
aggregate caps, explicit judge subcaps, fixed contestant envelope and declared
judge-slot envelopes. **S1 `limits.maxCalls` remains contestant-only.** For opted-in
experiments, both contestant and judge admission also check the shared aggregate
calls/tokens/USD caps; judge admission checks its subcaps as well. Legacy
experiments retain S1 behavior and cannot acquire judge slots. Calls are always
known and capped; a null token/USD cap means **no enforced ceiling** in that
dimension. C6's dry plan must refuse any null ceiling it did not explicitly intend.
A finite cap refuses a null matching envelope. Reviewed enforceable bounds/rate envelopes
must be supplied by the future controller; C2 does not establish them.

`benchmark_call_reservations` is an append-only ledger of per-call envelopes. SQL
AFTER INSERT triggers populate it for both observations and existing `reserveRun`
callers, atomically with the source row. Its FKs and insert guard bind each row to
exactly one source and its declared envelope. Admission locks the experiment and
checks `benchmark_admission_ledger`: the view derives exposure from reservations
and immutable final results, avoiding a second mutable balance. Settlement takes
the same experiment lock. Concurrent last-slot admissions therefore have one
winner, including direct SQL inserts without the store's transaction wrapper.
Run inserts take the experiment lock in a BEFORE INSERT trigger, before the FK's
KEY SHARE lock; legacy experiments skip admission locks and ledger writes. A run of an
admission experiment cannot be inserted already finalized (PB004): it is reserved
unfinalized and settles through UPDATE, so every settlement check applies. On every
experiment, a supplied `admissionUsage` is validated on INSERT as on UPDATE.
Store finalizers lock the experiment before the source row. Direct SQL finalizers
must follow that order in one transaction too: an UPDATE row trigger acquires the
source tuple before its body runs, so it cannot establish that order by itself.
Ledger reads return PostgreSQL numeric columns as exact decimal strings (including
token totals), preserving null unknowns; money must not pass through `Number()`.

Optional contestant `result.admissionUsage` and required judge `admissionUsage`
carry normalized measured total tokens and billable USD. Native usage and distinct
billable/notional cost snapshots stay intact in `usage`/`cost`; no per-fact split
is a measured cost. Missing measurements retain the corresponding envelope.
SQL refuses a known zero in either tokens or USD on any dispatched observation or
contestant run, including a failed, timed-out or cancelled call, even when the other
dimension is null or positive. JSONB numeric comparison treats `0`, `0.0`, `0e0`
and `-0.0` as the same zero. Only an unsent cancellation may settle to zero;
uncertain post-send recovery must retain unknown measurements.
Both store finalizers map these named SQL CHECK failures to the stable
`BenchmarkStoreError.code` `admission_usage_zero`; unrelated CHECK failures retain
their original errors.
Unknown outcomes retain at least the envelope even with a smaller reported cost;
an unknown envelope remains null. Known settlements release exposure to measured
values; values above the envelope are retained and stop further admission when
the cap is exhausted. Calls, failures and cancellations each count once forever;
finalize redelivery never charges twice. C2 cannot guarantee provider invoice
limits or infer free usage from a subscription. S1 results without normalized
measurements conservatively retain their envelopes.

S5a already maps `needs_judge` to `not_run`/null plus
`coverage.gradingStatus = needs_judge`. The gated test writes that real DTO under
0001 and reads it after 0002. Grade status/score CHECKs and 0001 are unchanged.
The new `benchmark-judge-store-db.test.ts` is gated by
`BENCHMARK_JUDGE_STORE_TEST_URL`, refuses any database except
`benchmark_judge_store_test`, and is listed in CI GATED. It covers SQL lifecycle,
binding, shared/judge caps, concurrent admission, unknown exposure, compatibility,
checksum/fork refusal and complete teardown. Schema remains module-owned.

Disable by stopping new benchmark admissions (or deactivating the module) while
retaining settlement-capable code for outstanding claims. Finalize interrupted
possibly-sent calls as unknown and retain their envelopes; never re-dispatch them.
Keep observations, reservations, artifacts and applied migrations. Fix schema by
a later numbered roll-forward migration; do not remove or edit 0002. Explicit
module teardown removes the view, new tables and helper functions with the S1
schema only when destructive data removal was separately requested.

## S4b T2: authored preflight and selected-ref restoration

`pnpm bench capture` is the offline capture command: it reads a pack directory and an authored
upstream, restores the seven units, derives and captures each one through `captureBenchmarkUnit`,
replays each from a second scratch directory and publishes the captured pack; `--check`
regenerates it and compares. No production caller enables it, and it opens no network, database,
Redis or model executor. It was built in two tranches; the first delivered the authored loader,
the seed reader, selected-ref restoration and the Git transport, described first below.

`benchmark/authored-inputs.ts` defines strict `s4b-authoring-v1`. The portable JSON contains
`packId`, administrative `family`, `repository.initial` and `.review` commit/gitTree pairs,
an explicit ISO UTC `clock`, `seed`, task mappings, documents, a seed plan and exactly the
seven unit IDs. It accepts no SQL, detect output, logical UUIDs, prompt override, dispatch
profile, environment or executable field. A task mapping chooses a manifest `inputs.tasks`
index and explicit title/description selectors (`{kind:'pointer',value:'/field'}`,
`{kind:'utf8'}` or a literal title `{kind:'literal',value:'…'}`); descriptions must select
original bytes, and the loader preserves the original task reference.
The task indices must be distinct. Family and initial pins must match the input manifest;
review pins are claims until the restoration controller verifies them.

`documents` maps destination paths to source paths relative to `authoring.json`. Destinations
are `.haive/spec.md` or flat Markdown files in `.haive-data/knowledge_base/`. Each unit names
its task (`a`, `b`, `c`), selected document paths in `overlay`, `spec:{stage:'absent'}` or
`{stage:'approved',path:'.haive/spec.md'}`, `summary`, `feedback` and `form` (only optional
implementation `instructions`). Absent and approved-empty specs remain distinct. Triage
refuses spec/summary/feedback/form answers; other non-implementation forms are empty in this
initial profile. A KB index must link every selected KB document by basename. The plan
expansion overlay must include the complete Task C description and target title in an indexed
planning document: a seed-node body alone is not delivery. The seed plan has one root and
one target, no cycles, unknown parents or children beneath the target. UUIDv5 identities use
a fixed namespace, pack ID, semantic role and seed, independent of transport hashes and scratch.

The 32 KiB author budget counts raw file bytes: the packet as read plus each unique document once
(`authoringRawBytes`, refusal `Authored packet byte limit`). The stored seed has its own 32 KiB cap on
its canonical JSON (`seedCanonicalBytes`, `Authored seed limit`), which document text escaped in JSON
can reach before the raw budget does. Per-unit limits
remain three overlay files/8 KiB, 2 KiB form JSON, 1 KiB summary plus feedback and eight plan
nodes, with injectable bounds. JSON is bounded before recursive validation. Packet/document
reads use held descriptors and refuse links, hard links, moving files and oversized files.
Prose lint refuses family names, common trap/private/hidden-test markers and exact protected
byte bodies/substantial paragraphs, including JSON-escaped excerpts, without parsing or
returning protected objects. Plan node titles get the full lint; plan node bodies, which are
stored in the input-half state but never delivered (above), get only the protected-overlap check. Known repository paths are exempted from the family-name scan.
These mechanical checks do not prove semantic neutrality or recognize arbitrary criterion IDs;
the same-family author must still audit content for answer hints and private leakage.

`benchmark/seed-reader.ts` derives independent task/step identities and the managed-repository
mount from production `invocationRepoSubpath` / `invocationUsesWorktreeGitBoundary`. Triage and
root plan expansion use the root; implementation and peer use linked-worktree decisions. The
plan task has type `plan_build`; other tasks use `workflow`. The reader supports the explicit legacy/null-pin, round-zero, checks-off cohort. It starts with
four registered reads (triage task, implementation task repository, repository implementation
checks, `loadRoleTaskPin`); a derivation adds more with `register(name, {table, rows, consumed?},
query)`. The answer rows (none, one or several) are compiled by running the production helper that
issues the query, so SQL, parameters and column order come from production and never from the
harness. Dates travel as ISO strings (zone-less timestamp columns drop the trailing Z);
`consumed` names the columns production reads and every other column is null-filled; an
expression projection accepts only empty rows; a duplicate name or query refuses. A new
expression, missing column, query/parameter/method mismatch, write, transaction or unsupported
branch refuses, even when production catches the error, and poisons the reader for good.
`registeredReads(names)` returns the compiled reads sorted by signature for the frozen
preparation log, and `assertComplete(names)` requires the reads actually issued to equal the
names, so a registered read production stopped issuing and a swallowed unknown query both fail the
derivation. A helper that issues two queries cannot be compiled by one registration (the
review-dimension resolver is seeded with the explicit full list, which resolves to the same
selection as a null policy). Production detect code shares its selects with the harness through
named helpers (`workflow/_task-reads.ts`, `plan/_plan-reads.ts`, and exported readers in
`08c-code-review`, `_impl-changes`, `_fix-test-store` and `_verification-stamps`); every extraction
is mechanical and its SQL is pinned byte for byte by literals recorded from the unchanged code.

`benchmark/frozen-config.ts` (`withFrozenConfig`) overrides `configService.get/getFresh` for one
detect call with the production defaults that step reads; a key outside the map refuses after the
call even when production swallowed the error. It is not re-entrant.

`benchmark/sql-projection.ts` replaces the inherited comma split in frozen replay and portable
binding validation. It handles nested expressions, quoted commas and dollar strings, refuses
ambiguous lists, and identifies direct workspace columns by name. Computed workspace columns
refuse; wire row widths must equal the actual projection width. A SQL function containing a
comma can no longer shift a workspace binding to the wrong column. Baseline red/green controls
pin both correct owned-path acceptance and extra-column refusal. Capture image controls also
pin invalid read-set image identity independently of the environment parser (carry 56).

`benchmark/restore-unit.ts` supplies controller selection through `selectAuthoredUnit` and
`restoreAuthoredUnit`: six units select initial history, only `peer-review-c` selects review.
The latter also compares the restored initial files to the base manifest. It restores a
standalone single-ref bundle into a new invocation-owned scratch directory. It requires the exact advertised ref and commit,
verifies the Git tree, checks integrity/unreachable objects and fetches one explicit refspec
without tags, remotes, shared stores or network protocols. Initial restoration requires a
review commit to prove absent; review restoration requires the initial ancestor. The caller
must supply these controller-verified identities, not let an author choose a weaker exclusion.
Git receives held metadata/bundle descriptors through the existing `runGitTool` / `runTool`
seam, with fixed configuration isolation and no lazy fetch. `fetchGitBundle` is the only
held-Git file transport: it validates the two refs, fixes the descriptor/refspec/argv and denies
all other protocols. Ordinary `runGitTool` readers accept extra descriptors but cannot opt into
file transport. The origin-execution guard pins the dedicated exception and rejects mutations. Git metadata uses a fresh 0700 store per restoration, owned by uid 65534 under root. Git init,
ref/index writes and optional cache validators reopen canonical paths, so the store is separate
from the caller's root-private checkout parent; all source/overlay files stay in that checkout.
After Git finishes, the controller copies only regular metadata bytes through held descriptors
into its own private `.git`, then removes the temporary store by inode identity. The store is
never shared or reused and contains no grading objects. Metadata handoff has separate injectable
8 MiB / 4,096-entry / depth-16 bounds. Root and non-root local probes verify the same selected
commit/tree and review absence. Config remains Git-generated; no handwritten Git emulator is used.

Restoration reads regular blobs directly, then writes files and overlays through fs-safe.
It never checks out through filters or runs repository code. Modes, collision rules and the
40-file/128 KiB source budget apply to the selected and assembled trees; review additions and
deletions are independent of the base manifest. The returned repository anchor holds a directory
descriptor until `close()`. The sibling invocation lock is released by inode identity. Existing
destinations are refused; failures can leave only owned scratch for the caller to remove.
Neither restoration nor its lock is the still-pending atomic publication mechanism.

### Derivations (`benchmark/derive/`)

One derivation per step kind, mapped from the seven unit ids by `registry.ts`. Each runs the real
production `detect` over the seed reader and returns the frozen detect, form, upstream, plan
skeleton, host path bindings and the names of the reads preparation will issue.

- `triage`: `00-triage`.
- `implement`: `07-phase-2-implement` with the spec-stage, gate-feedback, task-meta, env-template
  and plan-impact reads. A spec section over eight body lines refuses through the real
  `condenseDocument` (a terminating newline is not a line).
- `plan`: `01-plan-build`. The authored plan is seeded as every row `loadPlanSkeletons` returns;
  the target's version binds the expansion offer; `kbFiles` are sorted; the repository is named
  `benchmark-repository` because the authored seed carries no name.
- `peer`: `08c-code-review` over the real restored review checkout. The overlay is appended to
  `.git/info/exclude` through fs-safe so production git never lists it as a changed file;
  `baseBranch` is the initial commit sha; `dependencyPolicy.workspaceRoots` drops the host
  workspace entry because only apply-time finding classification reads it, never a prompt builder.
  Preparation reads (verification stamp, open captures, fix-test starts, tamper history) register
  on the preparation reader.

Fixed baseline decisions: the provider is the constant `claude-code` (ids from
`deterministicCaptureId`, no model, no CLI version, empty rules body, subscription auth); rules,
config, approvals, skills and personas are the empty or off values the baseline dispatch uses; the
tool policy is browser, ddev and LSP off with no integrations; config reads come from
`withFrozenConfig`.

### Typed workspace binding

Stored objects stay portable: the one host path (peer `detect.worktreePath`) is the sentinel
`/__haive_benchmark_workspace__`, declared in `hostPathBindings`. `bindWorkspace` returns a copy
with each declared pointer replaced by the held anchor and refuses a non-sentinel leaf, an
unresolvable pointer, a relative or empty anchor and an anchor equal to the sentinel;
`prepareBenchmarkCore` uses the bound copy. A derivation refuses when the anchor appears anywhere
outside its binding.

### Corpus, runtime evidence, producer

`corpus-export.ts` exports per-unit lexical snapshots with the production chunkers
(`chunkFileText`, `isCodePathEligible`, `KB_COLLECT_DEPTH` and `CODE_COLLECT_DEPTH`, exported from
the onboarding RAG modules by behavior-neutral extractions) and `buildLexicalCorpus` builds the index;
the controller stores the index and each unit's snapshot (`putCatalog`, `putSnapshot`) before any unit is captured.
Every read set's `retrieval.corpus` is the pack's `inputs.retrieval` ref (the index) and its `settings.snapshotId` is
still the unit id (it feeds `lexicalRepositoryId`, so restored rows are unchanged); the unit's snapshot is
`fixture.retrievalSnapshot`. The catalog text search configuration is the
pinned `haive_english_unaccent_v1` (`CAPTURE_TEXT_CONFIG`); a test guards it against the
production SQL constant, and S3 must instantiate that configuration to query the corpus.
`runtime-evidence.ts` checks both image ids against a fresh local `docker image inspect` (never a
pull or build), builds the capture runtime object and attests the running producer: Linux, x64 or
arm64, the running Node version and a clean commit stamp equal to `--producer-build`.

### Capture controller and publication

`capture-controller.ts` (`runCapture`) attests the producer and verifies both images before any
restoration, restores the seven units, exports the index and one snapshot per unit, derives each unit and captures it only
through `captureBenchmarkUnit` (a scan test pins that `capturePreparedDispatch` is reachable only
from `prepare-unit.ts` and `captureBenchmarkUnit` only from `prepare-unit.ts` and the
controller). It then restores every unit again into a second scratch directory and replays it: a
drifting final prompt refuses. The pack is assembled with the replace-by-slot helpers
(`capture-assembly.ts`), validated and required to be capture-ready. Every restoration is
discarded on success and failure. The source files whose hashes the capture records are the
reviewed list in `capture-inventory.ts` (repository-relative, read from the tool's own checkout,
so a `dist`-only install fails loudly); a changed source makes replay refuse and `--check` stale.
`publish-pack.ts` stages the pack under an invocation lock, verifies the staged copy and renames
it with no-replace: an identical existing output is `unchanged`, a different one refuses, an
interrupted run leaves no half pack, and a stale lock is recovered only after its owner is dead.

### Command

`pnpm bench capture --pack <dir> --upstream <authoring.json> --producer-build <commit:sha>
--runtime-evidence <file> (--out <new dir> | --check) [--private]`. Every flag appears once.
Relative paths resolve against the invoking directory. Exit 0 is ok (`published`, `unchanged`,
`fresh`), 1 a refusal or `stale`, 2 a usage error. It prints one JSON line (ids, hashes and the
verdict, never a prompt or document body) and refusals as their first message line. `--check`
captures over the given pack and compares it with the regenerated one; it writes nothing but its
scratch directory. `--producer-build` is `commit:` plus the full HEAD id of a clean checkout of
the tool (a modified or untracked file stamps as `tree:...`); a build the running tool does not
match refuses before any restoration. `--private` needs a `private-authored` pack and an
owner-only output parent (the pack parent with `--check`); the scratch directory is created
inside it. Public mode keeps scratch under the OS temporary directory.

### Verification

`benchmark-capture-e2e.test.ts` runs all seven real derivations through the real capture and
replay on a miniature synthetic pack. The CLI, controller, derivation and routing tests use
miniature packs only; none runs against a real pack. `benchmark-root-restoration.test.ts` is
skipped unless the process is root (CI does not run it): in the dev worker container run
`cd /app/packages/worker && CI=true npx vitest run test/benchmark-root-restoration.test.ts
--maxWorkers=1` and expect 1 passed, 0 skipped. `benchmark-runtime-evidence-docker.test.ts` is a
manual opt-in that needs a locally present image id. Importing the capture graph imports
`queues/task-queue.js` through `prepare-unit.ts` and the production step modules (no connection is
made at import); only the authored/restore/seed-reader entry and the worker boot modules are
pinned import-free.

Rollback: revert the tranche's commits in reverse order. Nothing migrates, persists or changes
production behavior except the behavior-neutral extractions (the RAG chunker and collector
functions, the named select helpers and the `fetchGitBundle` regular-file check); no pack, store
or service needs undoing.

## S3 D1: observation runtime resources

D1 builds the resources one benchmark observation runs on, the guards that refuse everything else
and the fresh process that runs it. It starts no model, owns no auth, serves no retrieval and has
no controller or CLI: those are D2 and the S3 controller. Nothing here runs unless a benchmark
caller opts in, and production behavior without the new options is unchanged.

Identity. `resolveIdentity` turns an owner, an experiment uuid and an observation uuid into the
observation's own install id, `bench_` plus the first 20 hex digits of the observation. Every
resource carries `haive.install=<that id>` and the versioned `haive.benchmark.{owner,experiment,
observation,role,version}` labels. The production reaper keeps only containers whose install label
is the live install's, so a benchmark container is never selected; `benchmark-reaper-exclusion.test.ts`
pins that against the real `reapAllCliSandboxes` selection with benchmark, live and unlabelled decoys.

Guards (`resource-guards.ts`, pure). Each refusal has its own code: install missing, invalid,
default or live; identity; label conflict; endpoint missing, default, socket, multi-host,
ambiguous (a fragment, a second `@` in the authority or any query key but `host`, which the
postgres.js client reads differently from the guard), forbidden, alias of a forbidden endpoint,
default credentials; default-family, unowned and
bind/socket mounts; unowned networks; a named Docker context or host; a foreign or unlabelled
existing resource; and an environment key outside the allowlist (`HARNESS_ENV_ALLOWLIST`,
currently `LOG_LEVEL`). Every local-host spelling (127.0.0.0/8, `0.0.0.0`, `::`, `::1`, `localhost`, a trailing dot,
IPv4-mapped IPv6 and the numeric IPv4 forms) folds to one host, DNS goes through an injected resolver,
and no message holds a password or a raw URL. The alias check resolves both sides at the candidate's
port (a literal IP stands for itself, and a bare IPv6 answer is bracketed before it is canonicalized, so `::1` matches the loopback) and compares the address sets; a resolution failure on either
side refuses.

Journal and cleanup (`resource-owner.ts`). `ResourceJournal.intend` persists the name before the
create and fails closed; the id is recorded after. Journal writes run one at a time, each persisting
the snapshot taken when it runs, so the last write always carries every entry. `cleanupJournalled` handles containers, then
networks, then volumes: it lists by exact id (by exact name when a crash left no id), refuses a
resource whose labels are not the observation's and removes only the id it listed. Absence is a
successful empty listing; anything else is `unverified`. It never throws and never touches a decoy. A recovered scope
(`recoverObservationScope`) also settles again each `removed` entry that never had a docker id, since its create may have
landed after that proof.
`withObservationScope` (`observation-scope.ts`) wraps one observation: a 0700 scratch directory
`obs-<20 hex>` created with no-follow calls and claimed by an exclusive create of a `.claim` file
inside it (of two concurrent scopes for one observation, exactly one runs; the other throws and
leaves the winner's scratch alone), a 0600 file journal, then `work`, then the extra
teardown steps (the database), then the journal cleanup, all awaited. The outcome of `work` comes
back unchanged; the scratch is removed only when every journalled entry is removed and every extra
step verified, otherwise it is kept with its journal.

Child (`isolated-runtime.ts`, `observation-child.ts`, `observation-child-main.ts`). The controller
builds the whole child environment from explicit keys (`PATH`, `LANG`, a private `HOME`,
`HAIVE_INSTALL_ID`, `DATABASE_URL`, `REDIS_URL`, an optional `DOCKER_CONFIG` inside the home, and
the harness allowlist) and never copies its own. `launchObservationChild` reuses `spawnAndCollect`
under supervision with that exact env (`commandEnv`), sends one JSON launch line on stdin and
frames the child's `ready` and `refused` lines by their `kind` key, since pino shares stdout. The
child entry statically imports only node builtins, the naming subpath and two dependency-free
modules. Before it loads anything else it refuses, with one frame and exit 64, a missing, invalid,
default or live install id, a preload, an env key outside the allowed set, a relative `HOME` and a
malformed launch line; then it verifies the private database and Redis it was handed, prints the
ready frame (install id, Node version, platform, architecture, env key names) and holds until its
stdin closes. It starts no worker singleton, queue, scheduler or reaper. `planObservationDeadlines`
puts the ready, run and cleanup bounds on one monotonic clock; the parent survives the child being
killed. `child-entry.ts` picks the `.ts` entry with `--import tsx` under tsx and vitest, the built
`.js` otherwise.

Private stores (`private-database.ts`, `private-redis.ts`). `provisionPrivateDatabase` creates
`bench_core_<hex>` and its own login role on a disposable server: no superuser, create, replication
or bypass flags, no memberships, no CONNECT on any other database (it revokes PUBLIC CONNECT there
only when told the server is disposable, and refuses otherwise), a generated password and a nonce
comment on the role (D2 moved the marker there). `verifyPrivateDatabase` proves database, role, nonce, server start time
and the absence of sibling CONNECT on the connection the child uses; `migratePrivateDatabase` runs
the core migrate CLI with a constructed env; teardown and the journal of the database and role are under S3 D2. `startPrivateRedis` runs a separate authenticated `noeviction`
container published on 127.0.0.1 only, with every capability dropped and the password piped to the
server from its environment (never a process argument), journalled before the create, and `verifyPrivateRedis`
checks that an anonymous client is refused, the password works, the policy and run id are as
expected and the nonce handshake holds. Every wait is bounded: a Redis command 5 s, an SQL statement 60 s and a
connect 15 s. `test/benchmark-runtime-db.test.ts` is gated by
`BENCHMARK_RUNTIME_TEST_URL` (database `benchmark_runtime_test` on the disposable server) plus the
companion `BENCHMARK_RUNTIME_REDIS_URL`, which only names the endpoint the private Redis must differ
from. It runs two real migrations, a real Redis container, the whole child lifecycle and the
crash-recovery and foreign-resource controls against real Docker.

Sandbox hook (`sandbox/owned-resources.ts`). `SandboxRunnerOptions.resources` and the fifteenth
`createSandboxSpawner` parameter carry an observation's own wrapper volume and worker path, cache
volume, network, caps, extra labels, tmpfs size cap and the exact lists of owned volumes, networks
and bind roots. With it, `runInSandbox` refuses before creating anything unless the install, the
explicit live install id (`resources.liveInstallId`, carried by the controller: inside the child
`HAIVE_INSTALL_ID` is the benchmark install, so it cannot be read back from there), the supervision
install, the names, the wrapper directory (inside an owned bind root) and the mounts are
the observation's own, the image is an immutable
`sha256:` id and the network policy is `none` without egress domains (no private gateway exists
yet, so none is built). It then runs `--pull never` with the given caps and sized writable tmpfs,
never reads the live network settings or the database caps, drops the production create fence and
supersede watcher, and awaits the wrapper, extra-file and capture cleanup. Absent, nothing changes.

Pre-create bounds and command env. Under supervision the built-in spawner now binds its slow
pre-create steps to the run's signal and deadline (`queues/cli-exec/prepare-bound.ts`), and a
supervised host command takes `ExecutionSupervision.commandEnv` as its whole environment. The
unsupervised path still inherits `process.env`.

Carry items. 58 (pre-create steps take neither signal nor deadline) and 63 (duplicate owned-container
timing constants) are fixed; 62 is fixed for supervised commands and for the benchmark child's own
env, and the production sandbox's fire-and-forget cleanup stays as it was (an owned run builds no gateway;
since T868 the production squid gateway carries `haive.egress` and `haive.install` labels on an
owned upstream network, and `createEgressGateway` takes optional per-run `labels`, which never
reach the shared upstream network: see sandbox.md "Egress gateway"); 64 (the non-supervised create fence
await and its unbounded loop) is production-only and avoided here by dropping the fence; 23 and 36
(cohort comparison of the recorded runtime with the running process, and the exec-time toolchain
recheck) are for the controller: the ready frame carries the running Node version, platform and
architecture for that comparison.

Open after D2, for the controller (PR E): the private egress gateway, a production Docker port that
applies `assertDockerSelection` (built since as `createDockerPort`, not yet composed: see "T867 PR 2: observation seams"), the process and container entry points that start the retrieval
service and the broker's lease users, and a bind-backed local volume for the wrapper directory (a
host-process child writes it by path, so the Docker volume the CLI container mounts must be backed
by that directory). Three caveats: `spawnAndCollect` kills a supervised child that writes more than
the launcher's 1 MiB output cap, so a long-lived child must keep logs off stdout, `--import tsx`
resolves from the working directory (the source layout needs `packages/worker`), and the controller
must build `OwnedSandboxResources.labels` from `ownershipLabels(identity, role)`: `cleanupJournalled`
refuses a container that lacks the owner, experiment and observation labels, so a container created
with fewer labels is left behind (no source builds an `OwnedSandboxResources` yet).

Rollback: revert the D1 commits in reverse order. Nothing migrates or changes production behavior:
every new option is opt-in, and no benchmark resource exists outside a running observation. After a
controller crash the journal kept in the scratch directory names every owned resource; remove
them by exact id, never by prefix or prune.

## S3 D2: owner-named resources, seed, broker and retrieval

D2 finishes what a controller needs before it can run one observation: the owner names and journals
every container before it exists, the database and role are journalled with an admin-owned marker and
can be recovered, the child launches only with an env prepared for its policy, the private core
database is seeded from an allowlist, an opaque broker leases credentials, and a frozen lexical
snapshot is served from its own store. It still starts no model, no CLI container, no controller and
no api route; PR E wires it. Everything is opt-in, and a call without the new options behaves as before.

Owned container names (carry 96). `ExecutionSupervision.containerName` lets the owner choose the exact
container name; `runOwnedContainer` refuses one that does not start with the owner install's dash prefix
before any docker call. `OwnedSandboxResources.containers` is required and carries `reserve(role)`
(awaited before the create), `created(name, id)` (called from the supervisor's `created` event) and
`cleaned(evidence)` (the supervisor's cleanup evidence, awaited). `containerReservations(journal)` in
`resource-owner.ts` implements them on the observation journal: the entry is persisted before
`docker create`, so a crash between the create and the event leaves a journalled name that
`cleanupJournalled` removes by exact name, while a container with the same prefix and no entry survives.
`ObservationScope.containers` hands it to the work and `ScopeCleanup.containers` returns the evidence.
`test/benchmark-container-recovery.test.ts` composes the scope, the real `runInSandbox` and the helper
runner over a fake docker to pin this.

Owned preparation helpers (carry 103). With `resources`, the Claude and Gemini project-settings
protection, the Gemini settings preparation and the first toolchain recheck run through
`ownedHelperRunner` (`sandbox/owned-helper-runner.ts`): the mounts are checked against the owned set
before anything is reserved or created, the container is offline, capped, labelled with the owner labels,
supervised and named by the owner (role `helper`) and always `--pull never`, and image builds and volume
operations are refused. The run options are a closed list (`image`, `cmd`, `mounts`, `entrypoint`, `user`,
`env`, the time and output limits, `signal`, `onLifecycle`; a mount carries only its source, target,
read-only flag and kind): any other option, such as `connectNetworks`, `privateEnvNames` or `securityOpt`,
is refused with `resource_foreign` before the name is reserved, so a later caller cannot widen the helper.
Without `resources` every call keeps its old shape. Two edges stay open for
PR E: the `validate` hook `executeCliSpec` (`exec-core.ts`) passes to `executePreparedInvocation` calls
`recheckInvocationToolchain` with no runner, and that production kernel path has no `resources` option
yet; and under `resources` a missing core image is not built, because the owned runner refuses the
build and `recheckSandboxToolchain` (`toolchain-prompt.ts`) swallows the refusal in its `.catch`.

Prepared child env (carry 98). `prepareChildEnv` registers the frozen object it returns in a
module-private WeakMap with the install id, the live install id and a digest of the endpoint policy.
`launchObservationChild` takes that object and the same policy and refuses (`env_poison`) a clone, a
spread, a Proxy, another install or another policy before anything spawns.

Journalled database and role (carry 97). `provisionPrivateDatabase` requires the controller's
`EndpointPolicy` and checks the endpoint before its first statement; with a journal it records the role
and the database, both with the marker nonce, before the first CREATE. The marker is the role's comment,
set by the admin in the same statement as `CREATE ROLE`: a role without CREATEROLE cannot comment on
itself or change its attributes (it can still set its own settings and password), which a comment on the
database it owns never guaranteed, and there is no database comment. `verifyPrivateDatabase` reads it with `shobj_description` on `pg_authid`, and every function,
relation and operator of both its queries is qualified to `pg_catalog`, because the role owns its
database and can shadow unqualified names and set its own `search_path` (the runner is a pool, so a
session setting would not cover it). `teardownPrivateDatabase` drops the role only while its comment is
the marker and the database only while that role owns it (after resetting a template flag the role could
set), otherwise it leaves both and reports `unknown`. `teardownJournalledDatabases` and
`journalledDatabaseStep` do the same for the journal, and `recoverObservationScope` reopens an existing
scratch (it never creates one), loads `journal.json` through `ResourceJournal.restore` (kinds container,
volume, network, database and role; ids must be full 64-hex docker ids; no duplicates; 4 MiB), refuses
any entry whose name this observation could not have made and runs the same tail as
`withObservationScope`. `cleanupJournalled` still handles docker resources only; the database step
settles the rest.

Seed rows (`seed-state.ts`). `buildSeedRows` turns the unit's authored seeds into rows for six tables in
foreign-key order (users, repositories, cli_providers, tasks, task_steps, cli_invocations) after
`assertRagModeMatchesTooling` proves the frozen runtime ragMode agrees with the seeded onboarding tooling
(carry 31, which preparation already freezes). `SEED_ALLOWLIST` names the Drizzle properties the builder
may set; every other column stays NULL or at its default, except the dangerous defaults it overrides
(network policy none, no egress domains, rtk off, broad audit off, no PR workflow, no summary LLM, no
auto-continue). The user's email and password hash
are inert placeholders that are neither a ciphertext nor a usable hash, and the path columns stay NULL:
the child has no `REPO_STORAGE_ROOT`, so the worker's root would default to the live repo root, and PR E
decides the mount shape (risk R1). `SEED_EMPTY_TABLES` lists 17 tables that hold a secret, owner state or
priced data and must stay empty; no plan nodes, step CLI choices or events are seeded because the
invocation path reads none of them. `seedObservationCore` runs in one transaction that first takes an
advisory lock (two concurrent seeds cannot both pass the proof), proves the six tables and the 17 empty
tables empty, inserts, and proves the 17 empty again before it commits, so a trigger or default that
writes into one of them rolls the seed back. The leak scan misses a value that is split, encoded,
reversed or numeric, and the defaulted columns of the six tables beyond the overrides are not pinned: a
golden list would fail every migration that touches them. `test/benchmark-seed-db.test.ts` (gated by `BENCHMARK_SEED_TEST_URL`, database
`benchmark_seed_test`) seeds a freshly migrated database next to a decoy owner database holding 40+
distinct values, shows that none of them and no owner id appears in the private one, and flags a
deliberately leaky variant with the same scan.

Credential broker (`credential-broker.ts`, `credential-broker-volume.ts`). A controller-owned registry
directory (`registry.json`, `secrets/<ref>.json`, `locks/`) maps an opaque `credentialRef` to a CLI, an
auth mode, a routing hash, the env names or credential files the CLI needs and, for a file, a
source volume with a generation; a source volume in the live CLI auth family (`haive_cli_auth_` or
`<live install id>_cli_auth_`) is refused `registry_invalid`, and a finish or recover whose lock (written by an older
install) names one blocks `carry_unverified` without mounting it. `acquire` takes the ref, the observation uuid, the CLI, the auth mode
and the caller's routing hash and compares each for equality (`ref_unknown`, `observation_mismatch`,
`cli_mismatch`, `auth_mode_mismatch`, `routing_mismatch`). It creates the lock exclusively (a lock left
by a crash is never cleared by age or pid: `lock_held` until `recover`), creates the observation's own
home volumes through a journal of the lease's own, and returns a `Lease` with `ownedVolumes`, `mounts`,
the lease label and a private env: `delivery()` returns a fresh null-prototype copy of which every name
is private, so docker receives names and never values, and nothing serialises a value. Claude
subscription is one env token (no credential file exists for it), Gemini one env key, Ollama one value
under both `ANTHROPIC_*` names (the literal placeholder is refused), Codex `auth.json` and Antigravity
`antigravity-oauth-token` or the `antigravity-oauth-token-unified` +
`antigravity-oauth-token-unified-session` pair (agy 1.5.32), copied by a throwaway root helper (offline, capability-dropped,
read-only, labelled and journalled before it runs) from the source volume, mounted read-only, into the
empty home. Antigravity copies all three names that exist, without renaming or choosing precedence;
without the old token or the complete pair it refuses `secret_missing`. A 0-byte token is refused as
`secret_blank`, like a blank env secret; the session marker may be empty and contributes no seal values. The copy helper
prints each copied token file (it runs with `--log-driver none`, so the daemon keeps no copy) and the broker keeps, privately on
the lease, the values from every copied token file that the executor seal needs: every JSON string leaf of 16 or more characters, keys never consulted, or the
whole trimmed text when the file is not JSON. None, more than 64, one over 8,192 characters or over 64 KiB in all is refused
as `seal_unavailable`, and so is a file-login acquire while `DEBUG_CLI_STREAM_DIR` is set (that directory would keep the
printed file). The executor rereads both present Antigravity token files after the run to seal
refreshed values, excluding the session marker. `toJSON()` counts nothing of them. The broker never
reads the owner database, the owner secret stores, a live CLI home or
Redis. `finish`, or `recover` after a controller death, proves that no container in any state still
mounts a home or carries the lease label (an unknown listing is not proof), carries each credential
file back when its content differs and the registered copy is not strictly newer (busybox `-nt` compares
whole seconds, so a same-second rewrite with other content still carries; a temp file in the same
directory and a rename). Antigravity carries all three names, including its allow-empty session marker,
only carrying the unified pair when both home files exist. Every home file is validated before any source
write; blank tokens block. Absent home names never delete source files. Per-name source fingerprints
(including absence) are persisted before the first source write; recovery skips only names that changed
from their own fingerprint, then decides the remaining names before checkpointing carryDone. Legacy
single `preFp` locks still describe the old token only. It never carries the rest of the home or history.
It bumps the registry generation once however often it runs, and removes the
journalled homes. A home with no credential file, or whose volume an exact listing no longer finds (it is never mounted
then; a listing that fails is `carry_unverified`), is released with nothing to carry; an empty token, a linked or
non-regular home file, a non-regular source path and anything unproven (`writer_alive`,
`carry_unverified`, `cleanup_unverified`) block the entry and keep the home and the lock until
`recover`; a `recover` of a blocked entry whose lock file is gone reports the blocked reason, never success. The registry
file is rewritten only when an entry changes. The saved journal is reloaded through `ResourceJournal.restore` and every name must be one
the broker generates, and the lock's and registry's lease and observation ids are shape-checked, so a
tampered file cannot name a bind path or a foreign resource (`registry_invalid`, before any docker
call). The lease keeps
its own journal because the observation scope removes every journalled volume. Where the controller
holds the lease and spawns docker is PR E's decision. `test/benchmark-credential-broker.test.ts` pins
the contract with fakes, including trapped owner-state modules and a leak scan over argv, env, logs,
serialisations and files; `test/benchmark-credential-broker-docker.test.ts` is the opt-in run against
real Docker.

Isolated retrieval (`retrieval-restore.ts`, `retrieval-service.ts`, `@haive/shared/rag`
`search-transport.ts`). The request parse, bearer read, deadline wrapper, size bound and response schema
of `POST /rag/search` moved into `@haive/shared/rag`; the api route imports them with its order of
effects unchanged, and a legacy-reference table pins 42 inputs. The design asked for an injectable api
factory; the worker image carries no api dist (`packages/worker/Dockerfile`), so the service is a
framework-free `node:http` handler in the worker package that shares only the transport helpers. It is
not a route of the production worker: it is meant to run inside an observation's own process or
container. `restoreLexicalStore` restores exactly one frozen `s4b-lexical-v1` snapshot (the index decoded by
`decodeLexicalCorpus`, the unit's snapshot by `readLexicalSnapshot` through the fixture's `retrievalSnapshot`, which
refuses a missing ref, an absent or corrupt object and a wrong shape; rows for one snapshot are byte-identical to
v1, pinned by a 62-row golden in `benchmark-retrieval-db.test.ts`) into a caller-owned scratch store through the production RAG schema, text-config and identifier-sentinel
helpers, after binding the snapshot to the unit's tree and the recipe to the collector and chunker
source hashes pinned in `recipe-hashes.ts` (constants, since a compiled worker has no `.ts` sources to
hash; a test pins them to the files), and proves every row round-trips; the vectors are inert placeholders.
The chunker hash may also be one listed in `EARLIER_CHUNKER_SOURCE_HASHES` there: an earlier chunker shown
to make the same chunks for real input, so a corpus captured with it (`13fd30be…`, before T919) needs no
recapture. Restore and the cohort measurement ask one predicate, `isAcceptedChunkerSource`, and a cohort
records the corpus's own hash. A new chunker ends the proof: compare each listed hash with it again, or
remove it. A test fails when the pinned hash moves.
`createRetrievalHandler` serves `/rag/search` with `ragHybridSearch` in lexical-only mode for arbitrary
queries, a per-observation signing key and a unit-bound `rag` token, one connection per request, no
embedding and no global knowledge base. Every search runs in a `read only` transaction the service opens
itself, so a write-capable role still cannot write through it; the role's own privileges (PUBLIC TEMP and
CONNECT on other databases, large-object creation) are the provisioning's to revoke (`provisionRetrievalStore`, "T867 PR 6"). A store failure is a
counted 500 and never a fallback: the service sets `strictIdentifierStats`, an opt-in `RagSearchConfig`
flag, so a failed identifier-statistics read rejects the search instead of dropping the identifier ranker
as the production route does by design (a statistics statement that hits the statement timeout answers
500, not a different ranking). A NUL in the query is a 400 and a client that hangs up mid-body is not
counted, so `stats().failed` counts store failures only.
`test/benchmark-retrieval-db.test.ts` (gated by `BENCHMARK_RETRIEVAL_TEST_URL`, database
`benchmark_retrieval_test`, a pgvector server) compares 250 seeded queries and every top_k shape with
`ragHybridSearch` on the same store, with a reference that drops the clamp as the failing control, and
pins hand-checked golden orders, determinism across two restores and the refusals. The container entry, the owned-network alias, the store provisioned like the core database and the MCP delivery of a non-empty url and token are T867 PR 6, below. The controller hands `restoreLexicalStore` a corpus `decodeLexicalCorpus` has validated: the restore proves every stored value round-trips but does not recompute a chunk hash from its content.

Rollback: revert the D2 commits in reverse order. Nothing migrates or changes production behavior: every
new option is opt-in, the shared transport helpers are a pure move, and no benchmark resource exists
outside a running observation.

## S3 PR E: run controller

`run.ts` is the controller: `runSlot` preflights, reserves the run and its admission row, wins the dispatch claim
(`markRunDispatched`), makes the single send through an injected `ObservationPort` and finalizes; `recoverExperiment`,
`cancelExperiment` and `runSlots` settle what a crash or a cancel left. `run-journal.ts` keeps one durable entry per run, written
only by the dispatch-claim winner (phases `dispatched`, `published`, `finalized`; `reserved` stays valid in the schema
but is no longer written before the claim), carrying the intended `RunResult` and bundle ref, so a redelivery
compares the journalled result with the stored row by canonical JSON: identical returns the row, different is a
`conflict`. The artifact root (`artifacts.ts`, `run-bundle.ts`) is one controller-owned private directory holding
content-addressed blobs, run and grade bundles, pack directories and the journal; every member is secret-scanned before
any is written, and a hit finalizes the run `secret_refused` with no artifact (the stored `delivery` therefore has the env
values that scan would refuse blanked: a key-based provider such as Ollama passes its login there, which dropped every run); an answer or evidence over the artifact
bounds finalizes `output_overflow` the same way, and any other artifact failure rethrows so recovery settles `unknown`.
A `secret_refused` result (also on its `bench run` line), judge result or `bench replay` refusal carries
`secretRefusal`: the scanner `rule` and the place (`member`, repository `path`, JSON `pointer`, `line`), never the
matched text or its surroundings, and a name that itself trips the scan is left out. One with no `secretRefusal` was not
a scanner hit, or predates this.
Every directory the root creates has its parent flushed, and every blob publish, an already present blob included, flushes
the blob's directory chain before it reports success, so a retry after a failed flush never acknowledges an unflushed
entry; the experiment marker is likewise re-flushed on every mark.
A blob name is claimed by `link` then `unlink`, so between the two the blob has two names. A reader refuses a second
name. A publisher of the same bytes reads again for a bounded time, and refuses a name that stays, as a crash between
the two leaves it until a `bench recover` without `--stamped-before`.
`settlement.ts` maps terminal evidence to the one `RunResult` the run finalizes with: only an unsent cancellation settles
`{0,0}` and so releases its reservation, an unknown or unmeasured run keeps the envelope, a stamped zero is refused by the
database. It keys on structural evidence only (termination cause, the dispatch stamp, verified cleanup, the completion
flag, `transportPolicyRefusal`), never reads a null exit code as a transient failure (carry 83) and never message text; the violations it derives
(reroute, web use, version mismatch, unverifiable environment) are recorded on every row that has outcome evidence except
a transport refusal. `replay.ts` re-grades a
finalized run from its bundle through the store, with no judge, model, auth or network, keyed by a replay identity that
includes the grader build (the `GRADER_VERSION` string, so a changed rule under one version is told apart only by the grade's own
content hash: a regrade with another result supersedes the stored grade and keeps it). It grades under the head grade's
`maxExcerptChars`, so a later default does not move a stored score (a stored judging policy's grader options win);
a key correction appends the pending `needs_judge` grade superseding the head of its correction
chain (`replayRun` alone never combines; `replayJudgedRun` (S5c C5) is the same replay with a grade port that reads stored judge rows and may append the combined grade). A run verified under a plan the replay key does not carry refuses `verifier_plan_drift` unless asked to regrade (see "Replay under another plan" in the 5c-2c section). A member the observation reported cut short (`ObservationEvidence.incomplete`) is published `complete: false` and
replay refuses it `artifact_incomplete`, since grading it would grade the truncation; an apply port whose build differs
from the identity's refuses `apply_build_mismatch`. The controller never enqueues a task.
`test/benchmark-runner-db.test.ts` (see [Testing](testing.md)) proves these against real Postgres and Redis.

The sixteen `bench` commands (`bench-commands.ts`, plan in `bench-plan.ts`, names in `bench-names.ts`) are `validate`, `cohort` (see "T867 G3 prerequisite B" below), `dry-plan`, `run`, `status`,
`recover`, `replay` (`--key-hash`, `--plan-drift refuse|regrade`, default refuse), `credential register` (the owner-only registry writer, see "T867 PR 5b"), `runtime-pins` (see "Runtime pins" under protected PHP verification), `vendor-hash` (see
"Vendor tree" under protected PHP verification), `key-verification`, `key-plan-refs`, `key-calibration` and `verify-canary` (see "Verification authoring" under protected PHP verification), `composition` and `report` (see "T867 B1" at the end). A plan is one experiment for the cohort's one unit (`units`, when given, must name exactly it) and
the cohort must match that unit's manifest fixture and prompt hashes, else `cohort_mismatch`. `dry-plan` and `run` also require `--runtime <abs file> --vendor-dir <abs dir>` (a missing one is a usage error, exit 2, before the startup scan; `run` also takes the absolute `--registry-dir` of the credential registry, and `--concurrency` must be 1: any other value refuses `concurrency_unsupported`), see "T867 G3-1" below. `run` applies both of `validate`'s gates (`capture_not_ready`, `grader_not_ready`) before it registers the pack, needs
`--approved-plan-hash`, `--account-ref` equal to the plan's providerRef and an absolute `--artifact-root`, and
otherwise opens the run runtime ("T867 G3-6a" below); without `--registry-dir` `registry_dir_missing`, and without the production opener `runtime_not_wired` (exit 3, before any database write). Extra slots run
only with `--phase extra|all`. An experiment is resumed with `--experiment <uuid>`; the first stdout line
(`{"result":"experiment",...}`) names it, before any slot runs. Exit codes: 0 done, 1 failure, 2 usage, 3 refusal.
`run` marks the experiment in the artifact root (`experiments/<uuid>`, private, apart from the journal entries) before any slot runs; `recover` refuses `root_mismatch` (exit 3, before it writes anything) under a root without that marker, because it would finalize the stamped runs `unknown` while their entries sit in the other root. Resuming with `--experiment` under a root without the marker refuses `root_mismatch` the same way (exit 3, before the marker or any row is written) while any of the experiment's runs is dispatched and not finalized, since its journal entry may sit only in the other root; with every run finalized or undispatched, the resume marks the new root. The marker only proves the root served the experiment, not that it is live. `bench-names.ts` holds the command list with no imports, so the capture entry (`cli.ts`) reads it without loading the controller; a boundary test walks its static imports. `recover` clears the controller staging first and is safe only with no live controller. `replay` makes no model, auth or network call. PR F wires the native parser (see S3 PR F); a unit without one still refuses `parser_unavailable`.
An implementation unit's base tree is restored by `pack-restore.ts` (`restoreBaseFromPack`, the default `ReplayDeps.restoreBase` of `bench replay`) from the pack's key-free `inputs.state` and its initial bundle only: the restore copies exactly those two objects into a fresh map and hands the bundle selector that view, so no key object is ever read, and a review-role unit refuses because its bundle lives in a key object. It restores through `restoreSelectedUnit` into `replay-<uuid>` under `scratchParent` (`os.tmpdir()` for the CLI; all file IO through fs-safe), checks the restored files against `manifest.inputs.files`, and hands replay the held `/proc/self/fd/N` anchor, valid in this process only and until `release()` (a child process needs its own restore, not the anchor). The restored tree (bundle tree plus the state's overlay) must hash to the mutation manifest's `baseTreeHash`, else `tree_mismatch`. A restore that cannot be built (corrupt bundle, state or pin, or the scratch) refuses `restore_unavailable` (additive; the cause is not surfaced because restore-unit throws message-only errors, so a pack fault and an environment fault such as no git or a full disk share the code). `apply_unavailable` now means only a non-null `postApplyHash` with no apply port: v1 records a null `postApplyHash` and builds no apply port. A run without a mutation manifest never reaches the restore.

Contract for the real observation: its recorded base tree must be exactly what `restoreBaseFromPack` produces (selected bundle tree plus the unit's state overlay, hashed by `snapshotTree`, `.git` excluded); a workspace that carries anything else records a `baseTreeHash` that replay refuses `tree_mismatch`.

Decision, REPO_STORAGE_ROOT: the real observation (child run/result frames, Docker port, egress gateway, retrieval entry,
broker lease holder) is not composed in PR E. The controller holds the credential lease, the child spawns the containers,
secrets reach the child only in one stdin `run` frame built from `lease.delivery()`, container names are pre-reserved by
the controller as a bounded pool, and `REPO_STORAGE_ROOT` becomes `<scope.dir>/repos` through a new validated child env
key; the kernel must run inside the child because its singletons read the live DB and Redis.

Not built in PR E: that composition, the real `ObservationPort`, the egress gateway and retrieval entry wiring, and any
CLI-driven end-to-end run.

Rollback: PR E landed as two squash commits, E1 (#1503, the run library) and E2 (the controller, settlement and the `bench`
commands); revert E2, then E1. Nothing migrates, and the gated row and its Redis variable go with E2.

## T867 G3-1: the runtime document and the effective plan

`--runtime` names a secret-free JSON document (`runtime-document.ts`, `schemaVersion: 1`, strict at every level, every
value through `assertSafeData`): the six image ids (`gateway`, `sandbox`, `retrieval`, `helper`, `postgres`, `redis`),
the transport, `retrieval`, the observation limits (timeout, raw bytes, caps, tmpfs, helper count), the contestant
(provider record, served model, optional effort level, transport policy, cache TTL, steering), the judge (profile with
its `credentialRef`, caps, tmpfs), the judging policy, and admission (aggregate and judge caps, the contestant,
calibration and candidate envelopes, `allowUnbounded`, deduplicated and sorted). A path in it or on the command line is
a locator only: `vendorDir` never enters the plan, its tree hash does.

`buildRuntimePlan` (`runtime-plan.ts`) derives the effective plan before the approval hash, so `dry-plan` and `run`
print and compare the same hash. Its runtime pin formulas live in `deriveRuntimeCohort` (`runtime-cohort.ts`), which
`bench cohort` calls too, so the two never compute a pin differently:

- Verifier image and verifier hash come from `loadVerificationSource(pack)`; the vendor tree hash must equal the
  verification plan's (`vendor_mismatch`; the loader itself refuses `verification_runtime_vendor_mismatch` first when the
  plan's hash differs from the captured runtime's `vendorSha256`, T871), and a cohort verifier image that differs refuses
  `verification_image_mismatch`. Limits and egress identities use the formulas the port compares at run time
  (`limitsIdentity`, `allowlistIdentity`; the judge's through `judgeEgressHash`, and a judge adapter that does not match
  its transport refuses like the judge preflight's `adapter_unsupported`).
- The contestant's effort level and source come from the adapter's own `resolvePolicy` and `effortDecision`, the rule
  preparation enforces, so a plan whose effort preparation would refuse is refused here (`runtime_mismatch`).
  With retrieval on, plan time runs the port's own dry delivery (`withRetrievalDelivery` with `RETRIEVAL_URL` and
  `DRY_DELIVERY_TOKEN`) over the resolved policy's argv groups (flags and values) and refuses any delivery refusal the
  same way: a CLI whose MCP configuration is not a bind with CLI arguments (codex, gemini:
  `delivery_unsupported`) and a policy that resolves to a flag delivery owns (`--strict-mcp-config` from `mcp: 'none'`
  or `toolsOff: true`: `delivery_conflict`). Only the policy groups are checked: the port also sees the rest of the
  prepared argv. Antigravity is the one bind without CLI arguments that is accepted (`FILE_DISCOVERY_CLIS`): agy finds
  `~/.gemini/config/mcp_config.json` by itself, as production gives it its servers (`sandbox/mcp-config.ts`), so the
  delivery adds the config file and the server script and no argument. A frozen spec that already holds a file at
  either path still refuses `delivery_conflict`.
- The judging policy is hashed canonically (`judgingPolicyHash`) into `cohort.judge.policyHash` and every declared judge
  slot. The cohort gains `images.retrieval` and `compositionHash`; both are optional in `cohortSchema`, so legacy cohorts
  and plans hash exactly as before (pinned by `bench-plan.test.ts`), and required for runtime plans.
- Judge slots: one per calibration plan entry plus two seeded candidate slots per contestant slot (primary and extra
  phases, recipe name `contestant-slot-v1`). They count in the aggregate and judge call budgets and in the per-dimension
  reservations with exact decimal comparison (`plan-budget.ts`); an unbounded dimension still needs `allowUnbounded`.
- The captured preparation image binds the run (T871): the input cohort's `images.agent` and the runtime document's
  `images.sandbox` must both equal the pack's captured `preparationImageId`, else `runtime_mismatch`. That id is a
  local image build id, so a rebuilt sandbox image or another host needs that exact image or a recapture.
- Refusals: `runtime_invalid`, `runtime_mismatch`, `vendor_mismatch`, `verification_image_mismatch`,
  `judge_plan_refused` (with the eligibility or calibration code as `detail`), `author_family_unavailable`, and
  `json_limit` for a plan over the canonical size cap. `dry-plan` opens no store and builds no port.

In runtime mode the input file's `admission`, `providerSnapshot`, `imageIdentity` and the cohort's limits,
verifier, egress, tool-policy and judge pins are replaced by the derived values without comparison (the agent image is
compared first, above): read the effective
plan `dry-plan` prints, not the input file. Not read at run time yet (G3-5 and G3-6 add the comparisons):
`cohort.images.retrieval`, `cohort.compositionHash`, `transport.toolPolicyHash`, the judge pins, and the recipes the
policy names. Run time reads a frozen snapshot's CLI through `snapshotCli` (`cli`, else `name`, else `unknown`), the
same value planning uses.

Rollback: revert the PR; nothing migrates. A plan approved from a runtime document then needs regeneration and
re-approval.

## T867 PR 2: observation seams

The seams the real observation composes, none of them composed yet (board T867, design PR order item 2).

Proof before the stamp. An observation port may implement the optional `prove(req)`. `runSlot` calls it after the reservation and the `after_reserve` hook and the first abort check, before the dispatch stamp. It builds and measures the isolated scope and takes the credential lease, and returns `{ ok: true, proof }` or `{ ok: false, code }` with one of `PROOF_REFUSAL_DETAILS` (`network_create_failed`, `network_not_isolated`, `host_reachable`, `member_set_mismatch`, `egress_mismatch`, `proxy_env_mismatch`, `image_mismatch`, `store_unreachable`, `lease_unavailable`, `reservation_exhausted`, `limits_mismatch`, `prepare_failed`). A refusal returns the run refusal `proof_refused` (it joins `STOPPING`, so `runSlots` stops its lanes) with the detail, and the run stays reserved and unstamped: it is never `cancelUnsent`, because one docker flake would otherwise permanently hole an approved matrix. `classifyExisting` resumes it on the next run (it has `dispatchedAt === null`) and `cancelExperiment` settles it cancelled `{0,0}` like any unsent run. The handle `prove` returns (`ObservationProof.release()`, idempotent, a correct port never rejects) is released on every exit between `prove` and `execute` (a second abort check that still goes to `cancelUnsent`, a lost claim, a closed experiment, any throw) and once more after `execute` returns; `execute` receives it as `opts.proof`. A rejecting `release` is swallowed and never changes the run's result. A `prove` that throws propagates out of `runSlot` like a throwing `preflight` (the run stays reserved and unstamped and resumes), so `prove` itself must tear down whatever it built before it throws. A port without `prove` sees exactly the calls it saw before.

Contestant CLI version. `cli-version-probe.ts` probes Antigravity only during the observation's
`prove`, after the cohort image check and before taking credentials or stamping dispatch. It uses
the prepared `agy` executable in the exact agent image ID, as root with an empty tmpfs HOME,
`--network none`, no mounts and no credentials. The measured `agy --version` output in
`haive-cli-sandbox:antigravity-installer-8dfd14e5f498f949` was `1.5.32` followed by one newline,
exit 0; the registry admits only that numeric three-part format. Output is capped at 256 bytes
and the probe has a five-second deadline. Five sequential offline create/start measurements in
that image took 711.802, 733.363, 708.457, 729.909 and 702.560 ms; including removal the
slowest was 847.380 ms, measured while other builds and test runs shared the machine. The deadline
is about six times that slowest total, because a timeout refuses the run before dispatch and Docker
create slows under concurrent image builds; only a failing probe waits for it. Teardown is
separately bounded. Evidence records the duration including reservation, execution and teardown.
Its container is journalled in the observation scope and torn down before returning; late Docker operations remain tracked for cleanup.
The run's evidence member records CLI, executable, image ID, validated version, exit status and
a digest of the bounded stdout, the stdout length the collector kept (at most the cap, so an
`oversized` probe can show less than it wrote), duration and a nullable failure enum:
`invalid_input`, `create_failed`, `start_failed`, `timeout`, `cancelled`, `non_zero_exit`,
`oversized`, `format_mismatch` or `cleanup_unverified`. Each failed probe emits one pino warning
with the failure, digest and length, never output bytes. Unverified cleanup discards even a valid
version and records `cleanup_unverified`, because resource ownership remains unproven.
The measurement supplies `observedCliVersion` only when the stream supplies none and the evidence image equals the dispatched image. The held proof pins
that image for dispatch even if the caller changes its options later. Missing, malformed,
oversized, failed, timed-out, cancelled or cleanup-unverified measurements supply no version:
a version-pinned observation is refused with `prepare_failed` during prove before the lease or
dispatch stamp, leaving the reservation unstamped and resumable. An unpinned observation continues.
Cancellation or the prove deadline during the probe also returns `prepare_failed`. Settlement
remains fail-closed (`environment_unverifiable` when pinned version evidence is absent), and a differing
measured version is `version_mismatch`. Claude-family stream versions and Codex app-server
versions keep their existing paths, with no probe. Gemini, Grok, Amp and Codex exec remain gaps;
they have no probe entry without measured output. Judge observation version sources are unchanged.
Replay neither loads the probe nor re-settles a finalized result; it only appends grades from
retained artifacts, so this measurement cannot repair historical missing evidence.

Bundle members. `ObservationEvidence` carries optional `verifier`, `verifierEvidence` and `isolation` buffers; `bundleMembers` publishes each present one as an `application/json` member (`RUN_MEMBER.verifier`, `RUN_MEMBER.verifierEvidence`, new `RUN_MEMBER.isolation`, the measured facts of the proven scope), honouring `incomplete` like the other members. `replay.ts` already reads the first two (`artifact_incomplete`, and `artifact_corrupt` when `recordSha256` is not the verifier bytes' hash); nothing reads `isolation` yet.

Production Docker port. `createDockerPort(options)` (`docker-port.ts`) is the one production `DockerPort`. The factory calls `assertDockerSelection(env, contextShow)` and throws `docker_context_named` for a named context, host or config directory; `contextShow` (the output of `docker context show`) is passed in by the composition, because the factory runs no docker itself, so a config-file context is caught only when it is. The child gets `PATH` and `LANG` and nothing else (`spawnAndCollect`'s new per-command `commandEnv`, which replaces `process.env`; the per-call `env`, the only way a secret travels, is merged on top). Every call refuses an argv whose first element is missing, empty or an option (`-H`, `--host` and `--context` would redirect the client). The result carries `outputLimited` (from the runner's structured `overflow` lifecycle event, never its message text) and, after a `docker run` that exited 125 to 127 with a `--name`, `started: true` when the finished container's own State shows it started and stopped with that exit code (one `docker inspect` of the name, so the container must still exist and verification runs without `--rm`; absent means unknown, never "not started").

Judge network fact. the call's network is a typed fact, never a string. `{ mode: 'none' }` is clean. `{ mode: 'gateway', network, internal, hostAddress, gatewayContainerId, allowlistHash, proxyEnv }` is what the runtime measured by inspect: `internal` not true is `network_open`, `hostAddress` not `inhibited` is `host_reachable`, `allowlistHash` not equal to the profile's optional `egressHash` (absent counts as unequal) is `egress_mismatch`. The profile's `egressHash`, when set, is also in the dispatch manifest and the calibration qualification identity (`judgeConfigIdentitySchema`, the stored request's `dispatch`), so a changed allowlist needs its own calibration and a sibling call under another allowlist is `sibling_mismatch`; a profile without one keeps its key. The fact is untrusted data: a bare string, null, an unknown mode or a gateway object with a missing or mistyped field is `network_open`. `created` and `removed` carry optional `networks`; a created network not removed is `cleanup_unverified`, a removed one never created `cleanup_foreign`. `host_reachable` and `egress_mismatch` are appended to `JUDGE_VIOLATIONS` (the list is ordered; tests pin its last member); the calibration module classes an unlisted exclusion code as `unavailable`, same as `network_open`.

Owned container, owned network, broker.

- `runOwnedContainer` / `DockerRunOpts.beforeStart(container)` is awaited after the container is created and connected and before `docker start`; a rejection starts nothing, reports `exitCode: null` with the setup error and removes the container; the wait is raced against the invocation's deadline and abort, so a hook that never settles cannot hold the run: either stop starts nothing, reports `exitCode: null` (`timedOut` on the deadline) and removes the container. It is refused without supervision, like `deadline`.
- `createOwnedNetwork(docker, journal, role, { inhibitHostAddress })` adds `--opt com.docker.network.bridge.inhibit_ipv4=true` once (the bridge gets no host address), nothing by default.
- `CredentialBroker.check(ref)` is the read-only availability check a preflight uses: it opens no secret and runs no docker, and refuses with the codes `acquire` uses (`ref_malformed`, `ref_unknown`, `blocked`, `auth_mode_mismatch`, `registry_invalid`, `lock_held`) plus `secret_missing` for an env-backed ref whose `secrets/<ref>.json` is absent and the new `secret_exposed` for a secret path that is not a regular file or carries a group or other permission bit. A file-backed ref (secret in a docker volume) has nothing on the host to check.

`productionBenchDeps()` carries `openRunRuntime` (G3-5, see below), `openStore`, `loadReplay`, `recoverResources` and `readSecret`, no `port` and no judge key (pinned in `benchmark-bench-commands.test.ts`); since G3-6a `bench run` calls `openRunRuntime` (see "T867 G3-6a"). Every seam above is optional, so a revert restores today's behavior.

## T867 G3-5: the run runtime

`openRunRuntime(input, deps?)` (`run-runtime.ts`) opens, for one `bench run`, everything execution needs, and nothing else does: `productionBenchDeps().openRunRuntime` reaches it through a dynamic import, so `dry-plan`, `status`, `replay` and `credential` never load it (`bench-runtime.ts` keeps no static value import, pinned in `benchmark-native-replay.test.ts`; a spy in `benchmark-bench-commands.test.ts` asserts no other command calls it). G3-6 calls it after approval and account checks and owns its `close()`. Input: `{plan, planHash, artifacts: {root, packLocation}, registryDir, vendorDir}`; the result is the bench store handle plus `judges` (the judge store port), `pricing`, `port` (the contestant observation port) and `judgePort(experimentId)`.

Opening, in order, each step bounded (`openMs`, default 30 s): the plan must hash to `planHash`, its cohort must rebuild to `cohortHash`, and the cohort pins must equal the runtime document (sandbox, retrieval and verifier images, limits, egress and tool-policy hashes; a steering request, and relative or root-directory locators, refuse) else `runtime_mismatch`; the application database for pricing and the module store with its judge port, both from the process's one `DATABASE_URL` and install prefix, so prices and results never come from two installs (`database_unavailable`); guarded Docker (`docker_unavailable`); every image id by local `image inspect` only, exact id, never a pull (`image_missing`, detail the image's role); the artifact root as the daemon sees it (`artifact_root_unavailable`, below); then the preflight below; then the contestant port (`port_construction_failed`). A failure at any step closes everything already opened, once, and keeps the primary code (a cleanup failure is secondary, `cleanupCode`). `close()` is idempotent, waits for in-flight work, releases tracked proofs and closes every handle, each phase bounded by `closeMs` (default 65 s); a call after close is `runtime_closed`. One judge port construction failure refuses and closes the whole runtime. Codes are the closed `RUN_RUNTIME_CODES`; a detail is a fixed literal or a broker code, never a value or path.

Preflight, before every contestant and judge send (wrapped around each port's own `preflight`): both the contestant `providerRef` and the judge credential ref pass `broker.check` (`preflight_refused` with the broker code; `check` refuses `lock_held` while any lease on a ref is live, so G3 runs at concurrency 1), and each role's price passes the pre-send check. The contestant port also refuses a request whose account or cohort is not the plan's, the judge port a profile that is not the runtime document's (`runtime_mismatch`). Each port's own `preflight` is raced against the runtime's abort and bounded by `openMs`: an abort settles the wrapper at once (the caller then reads the signal, so no reservation and no send), and the abandoned call stays tracked, so `close()` waits for it.

Pricing (`run-pricing.ts`). Each role prices the model its plan pins as served (`runtime.contestant.servedModel`, the judge profile's `servedModel`), falling back to the requested model only when none is pinned, through the admin's feed switch and preferred feed read on every check (`loadFeedGate`, `chooseLivePrice`), bounded by `checkMs`; a role with neither model refuses under a finite cap. A finite USD cap (aggregate, or the judge cap for a judge role) needs a usable row: input and output rates on the base row and every tier, finite and non-negative; a null cache rate is not a refusal (that bucket settles unknown, as settlement already does). A row with no positive rate in any bucket or tier (all zero or null) is no price at preflight, at both live gates and at settlement (`benchmarkPrice`, T871): a zero price would switch the USD cap off, so a free model needs `allowUnbounded: ['usd']`. Otherwise `prices_unavailable`; an envelope without finite tokens and USD, or one whose USD cannot cover its tokens at the highest known rate (both cache-write rates count whatever the cache TTL, since settlement prices reported 5-minute and 1-hour writes apart), is `envelope_invalid`; no finite cap and no acknowledged `usd` in `allowUnbounded` is `envelope_invalid` too. An acknowledged unbounded plan sends with an unknown price. The row a role's check approved is the one its evidence records: `pricing.chosen` returns that snapshot only for the same provider and one of the two keys the evidence can derive for that role (the pinned served model's and the requested model's, both canonical), so a feed change after the check cannot alter it, and a served model with any other key records `chosen: null` (unknown, never 0). Every preflight re-checks every role and replaces its snapshot, so the snapshot is the last approval for the role, not one per send: G3 sends stay serial. The production observation factory prices only through this handle (no feed gate of its own).

Daemon-visible artifact root (`runtime-bind-root.ts`). The root is a Docker bind source, so the runtime proves the daemon sees it: it writes a random marker into a scratch file under the root, bind-mounts it into a `--network none --pull never` container running as the sandbox identity (`SANDBOX_UID:SANDBOX_GID`), reads it back and compares bytes, then removes the container by id and the scratch (`bind_unavailable`, `cleanup_unverified`). Running as the sandbox identity, it proves what the sandbox will read: a controller that is not the sandbox user writes a marker the sandbox cannot read and is refused before any send, which is correct, since the restored repository is not handed to the sandbox uid either. The probe's container carries random experiment and observation ids, so before it reserves anything the probe writes an index `.runtime-probe-<observation uuid>.json` in the artifact root (`runtime-probe-journal.ts`; create-exclusive, 0600, through fs-safe) holding those ids and its host-clock `startedAt`, and removes it once the scratch is `removed`. `bench recover --experiment <uuid>` without a cutoff sweeps every index of the root on its first `resources` line, whatever experiment it names, but only one older than `RUNTIME_PROBE_LIFETIME_MS` (160 s, derived in `runtime-probe-limits.ts`: the root check's bound, 90 s, plus its teardown allowance, 70 s, which is two 30 s cleanups and the 10 s index forget, so a probe whose bounded wait gave up still finishes its teardown before recovery reads it stale; `openRunRuntime` caps the root check at `min(openMs + 70 s, 90 s)`, which for the default 30 s open is 90 s where it was 95 s before T871); a younger one is reported `recover_live` and left alone, so a recover beside another experiment's `bench run` cannot remove its live probe (that recover then exits 3 with the `recover_live` problem even when its own experiment is complete). Each index is handled on its own: only names of the exact form `.runtime-probe-<lowercase uuid>.json` are considered, a vanished file is skipped, a file whose bytes were read in full but are not JSON, schema-invalid or name-mismatched is removed by exact name once older than the lifetime (the index is written before any container exists, so nothing stands behind it) and is `recover_live` while younger, a read that failed, or an index larger than the read limit, keeps the file and reports `probe_journal_invalid` (a valid index behind a read error must not lose its container; one that stays unreadable keeps every recover of that root at `complete: false` until an operator checks the probe's container by its labels and removes the file by hand), one whose age cannot be read is `probe_journal_invalid` too, and a failed forget (`probe_forget_failed`) skips nothing else. A probe leaked before the first experiment exists is swept by the next recover of any experiment in that root. The manual docker row `benchmark-production-runtime-root-docker.test.ts` runs it against a local image (see testing.md).

Plan time also refuses, since G3-5: a runtime document with `contestant.steeringRequested` (steering is off for benchmarks), and a Gemini transport with fewer than one helper (`prepareGeminiSettings` needs one), both `runtime_mismatch` (`openRunRuntime` re-checks the Gemini rule too). The judge port's default egress probe now gets the same call limits the observation port passes.

## T867 G3-6a: `bench run` opens the run runtime

`run` (`bench-commands.ts`) keeps its gates in order: `plan_not_approved`, `account_ref_mismatch`, `capture_not_ready`,
`grader_not_ready`, `unsafe_root`. It then refuses, in this order:

- `concurrency_unsupported` for any `--concurrency` other than 1 (sends stay serial: the broker refuses `lock_held`
  across refs, and each role's price snapshot is the last approved);
- `judging_policy_invalid` when the runtime's judging policy does not hash to `cohort.judge.policyHash`;
- `runtime_document_missing` when no runtime document reaches the plan (the CLI already refuses a missing `--runtime` as
  a usage error), `registry_dir_missing` without `--registry-dir`, and
  `runtime_not_wired` without the production opener;
- `controller_uid_mismatch` unless the controller runs as the sandbox uid (`SANDBOX_UID`, read through the
  `controllerUid` seam; the restored repository is never handed to another uid).

An injected `deps.port` (the test seam) skips the opener. Otherwise a resumed `--experiment` is checked first
(`experiment_missing`, `plan_mismatch`, `root_mismatch`) through a short store handle whose open, reads and close are
bounded together by `openMs` and stop on the command's signal (`database_unavailable` at the bound; a handle that opens
late is closed in the background), so a wrong id costs no runtime open, and then `run` opens the run runtime once. A
`RunRuntimeRefusal` prints its code with `detail` and `cleanupCode` and exits 3, having written no experiment, pack or
journal entry; by then the artifact root's private layout exists (the G3-5 bind probe's scratch marker remains only
under `cleanup_unverified`). The
experiment uses the runtime's own store handle. `publishJudgingPolicy` writes the policy blob before the pack is
registered and the experiment created; the blob is content-addressed, so a resume writes it again harmlessly.

Slots run serially through `runtime.port`. SIGINT and SIGTERM abort the command's signal, which covers startup as well:
plan load, the artifact root and the runtime's bounded open stop at their next check, and an abort before the experiment
row is written creates none. Both preflights stop promptly on the abort. A slot not yet reserved then ends `cancelled`
(`{"result":"cancelled",...,"dispatchedAt":null}`) and leaves no run row; a reserved one settles as before, and no send
starts after the abort. The command unwinds and exits 3. A second signal starts every registered close without waiting
for it and exits 130 at once; a send in flight then needs `bench recover` (the usage line says so). On every other path
the runtime is closed exactly once; a close failure prints `cleanup_unverified` and turns exit 0 into 3. Only an error
of the command's own cancellation counts as the abort: an unrelated `AbortError` prints `failed`/`unexpected` and exits 1.

After the slots, each succeeded run without exclusions is graded. A stored grade head (`readReplayHead`) is reported as
it is, with no replay, so a resume, also one under a new artifact root that lacks the run bundles, prints the stored
grades. Without a head the run gets its native grade: `replayRun` with the approved policy's grader options (`createJudgedGrade` with no observations), through the dependency builder `bench replay` uses
(`withReplayDeps`, `restoreBaseFromPack`). The result event carries the grade:

- the grade's `gradeState` and `gradeRef` when grading succeeded;
- for a failed or excluded run, `not_run` with a null ref;
- for a pending grade (needs a judge), `not_run` with a non-null ref.

A grading refusal marks that slot `unavailable` and adds a refusal line naming experiment, slot and run (an untyped
error as `grading_failed`), and the loop goes on (exit 3), so every finalized slot prints its event. A pending grade goes to the judged chain ("T867 G3-6b" below). A
`bench replay` of a pending run with declared candidate slots and no judge rows refuses `no_observations` (C6-1); a plan
without candidate slots replays `unchanged`.

Open after G3-6a (T871 closed the rest):

- `not_run` covers both "no grade" and "pending", which only the ref tells apart;
- a resume needs a live runtime.

## T867 G3-6b: the judged chain in `bench run`

`createBenchJudgedChain` (`bench-judged-chain.ts`) runs for each slot whose native grade is pending, after all contestant
slots ran, serially, with the command's abort signal. It skips a slot, making no judge call:

- with no runtime document, no stored head, or a head that is not a pending `needs_judge` grade;
- for a failed or excluded run, or one with no candidate slots;
- when an approved unsent slot cannot help: the chain first probes `replayStoredRun`, and goes on only when the
  refusal's action is `approved_unsent_slots_only`; any other result returns or rethrows.

A stamped unfinished calibration or candidate row refuses `recovery_required` before the probe and before any send
(`bench recover` owns it).

The order is:

1. bind the target run;
2. plan the calibration and check the candidate context binding against `cohort.judge.bindingHash`;
3. check the two candidate slots and their calibration identity;
4. build the candidate request. Its labels are `[run.id, slotId, ...labels.additional]`, its context is the calibration
   unit's neutral context, and its seed is `sha256({recipe: CANDIDATE_SEED_RECIPE, slotId})`, shared by both repeats.
   It is built before any calibration call, so a request that refuses on the candidate's own content (`prompt_refused`,
   `labels_unbounded`) spends nothing;
5. calibration through admission (`runCalibrationUnit`) and `checkQualification`, once per calibration key per command.
   The key does not depend on the contestant, so all slots share it; a rejected calibration refuses every later slot
   that reaches it the same way, except `family_excluded`, which a contestant of another family does not inherit: its
   slot runs the calibration again;
6. the two candidate observations (`runJudgeObservation`), in repeat order;
7. `replayStoredRun` for the combined grade.

Finalized calibration and candidate rows are reused on resume with no send. A reserved but unsent row is sent once.
The result event then reports the combined head (status `graded`).

A chain refusal keeps the pending native grade and its ref in the event and adds a refusal line: code, plus a closed
`detail` naming the cause where one exists (a runtime or judge admission code; for `unqualified` the observation's
exclusions or outcome, or the gate failure codes; `secret_<rule>` when the secret scan refuses the judge prompt, which is
stored nowhere).
A judge-port construction failure closes the whole runtime: later finalized slots print their events as `unavailable`
with that refusal and no grading; refused, in-flight and lost-claim entries keep their own lines.

An abort stops new judge sends. A calibration slot finalized unsent by the abort is never re-sent, so that experiment
cannot qualify again (see the calibration notes below); a new experiment is the way out.

Open after G3-6b:

- a fresh pending slot that runs the whole chain restores the base from the pack three times (native grade, probe,
  final replay).

The per-PR notes below that say `bench run` refuses `runtime_not_wired` describe the state when each landed.

## T867 G3 prerequisite B: `bench cohort`

`bench cohort --pack <abs dir> --unit <id> --runtime <abs file> --vendor-dir <abs dir> [--check-plan <abs dry-plan.json>]`
(plan `docs/plans/benchmark-g3-prereqs.md`) MEASURES the cohort instead of taking it on the caller's word. It is offline
and zero spend: no database, registry, provider, docker, install or build. It gates nothing itself; the gates in
"T867 G3 prerequisite C" below enforce the same measurement.

- Recipe `bench-cohort-v1` (`COHORT_RECIPE` in `cohort-inventory.ts`, its hash `COHORT_RECIPE_HASH` pinned by a test).
  An inventory digest `I(role)` hashes `{recipeVersion, role, executionMode, entries}`, entries sorted by logical POSIX
  path in code-point order with mode (100644/100755), size and raw-byte sha256, read twice and refused if they differ
  (`cohort_measurement_changed`). Source maps, declarations and `*.tsbuildinfo` are excluded by the recipe's own list.
  Anchors come from this executable's installation (the same root the contestant prepare inspects), never from the
  caller: the worker's `src` under tsx, else `dist`; the resolved `@haive` workspace packages; the runtime dependency
  closure. Links, missing or unreadable files refuse `cohort_measurement_unavailable`.
- Execution facts are measured now: build (`computeBuildStamp`), dependency hash (raw `pnpm-lock.yaml` bytes),
  library, module, adapter, apply, parser, grader and acceptance digests, and the process (Node version, platform,
  architecture). Capture-time facts come from the validated pack (fixture, portable fields, frozen groups, retrieval
  references); `producer.sourceHash` is recomputed from the recorded source names AND checked against the current source
  bytes, so a pack captured before a later change to one of its recorded files refuses `cohort_measurement_mismatch`
  at `producer.sourceHash` (the same invariant prepare enforces at run time). Runtime pins (images, verifier, limits,
  egress, tool policy, judging, composition) come from `deriveRuntimeCohort`; the judge configuration from
  `buildJudgeSpec` with a neutral probe and `judgeConfigSha256`. A runtime `retrieval` flag that disagrees with the pack's captured
  RAG mode, in either direction, refuses `runtime_mismatch`: prepare derives retrieval from the captured mode, so that
  cohort could not run.
- Boundary: in source mode the recipe does NOT measure `tsx` and its loader and transpiler closure, any tsconfig file,
  loader caches, `NODE_OPTIONS` preloads or the Node executable's bytes (Node is identified by version, platform and
  architecture only). The lockfile hash still pins the `tsx` version; a run measured in source mode carries this
  boundary.
- Output: emit prints `{ result: 'measured', recipeVersion, recipeHash, cohort, cohortHash, runtimePins, attested }`;
  `attested` is true only for a clean `commit:` build stamp. `--check-plan` reads an existing `dry-plan` output, rebuilds
  its plan and hashes, and prints `{ result: 'matched', recipeVersion, recipeHash, cohortHash, planHash, attested }` or
  refuses `cohort_measurement_mismatch` with sorted field paths only (never values or filesystem paths). Other
  refusals: `cohort_measurement_unavailable`, `cohort_measurement_changed`, `cohort_recipe_unsupported`, `plan_invalid`,
  and the shared input, pack, runtime and vendor codes.
- Cost: one real installation scan takes about 84 s on the dev host. `benchmark-cohort-installed.test.ts` runs it only
  with `BENCHMARK_COHORT_INSTALLATION_TEST=1`.

## T867 G3 prerequisite C: cohort enforcement

A paid run is approved by its `dry-plan` hash, so `dry-plan`, `run`, both preflights and every observation child refuse
unless what they run measures equal to what was approved (plan `docs/plans/benchmark-g3-prereqs.md`). Codes and field
paths only, never values or filesystem paths.

- Arguments first: `bin.ts` runs an offline precheck (`bench-commands.ts`) before any scan, so a usage error (exit 2) or
  `plan_not_approved` costs nothing. `dry-plan` and `run` require `--runtime` and `--vendor-dir`.
- Controller epoch: for `run` and `dry-plan`, `bin.ts` measures the installation (`primeInstallation`,
  `installation-measurement.ts`) before it loads any execution module; a control pins that order. Refusals:
  `cohort_measurement_unavailable`, `cohort_measurement_changed`.
- `dry-plan` measures the cohort and runtime pins and compares them with the effective plan before it hashes; a
  mismatch (`cohort_measurement_mismatch` with sorted field paths) or an unattested build (`build_unattested`) gets no
  approval hash.
- `run` and resume re-measure before artifacts open and before any store, experiment, reservation, lease or port, and
  again just before `openArtifacts`; the judge build is compared before calibration identities. Refusals:
  `cohort_measurement_changed`, `build_unattested`.
- Both role preflights (`run-runtime.ts`) re-check the installation witness, a fresh build stamp and the lockfile bytes
  before each reservation, lease and send: `preflight_refused` with the measurement code as detail.
- Child: the child measures its own installation before `ready` and sends the inventory in the ready frame; the
  controller (`observation-child-runner.ts`) compares process facts and inventory with the admitted runtime
  (`expectedRuntime` is required) before it writes the run frame, and the child re-checks its witness before the executor
  runs. A child refusal reaches the run record as a plain code (`runtime_mismatch`, `child_refused`,
  `child_ready_timeout`) with allowed field paths, and `runtime_mismatch` or `child_refused` stops every later slot. The
  gate sits after the slot's dispatch stamp, so the refused slot itself is finalized with an unknown outcome. This is
  drift detection, not tamper proof: the child reports its own measurement.
- Witness: one full scan per run or resume, then cheap re-checks that re-resolve the dependency closure and re-list every
  walked directory and file, comparing `dev:ino:mode:size:mtime`, plus `ctime` and link count for files with one link.
  A pnpm-store file shared by several installs (link count above one) skips `ctime` and link count, since another
  worktree's install changes both without touching the bytes; a file measured as shared keeps that policy.
- Cost (measured on the dev host under load): about 159 s per full scan and 11 s per witness; one scan plus seven
  witnesses per run or resume, and one scan plus one witness per child, so `childReadyMs` is 600 s (the run window
  starts after `ready`; one child took over 300 s to be ready at load average 22 on 16 cores).
- Build stamps: `computeBuildStamp` looks for `.git` only up to the installation root that cohort measurement and
  capture attestation share, never above it and never stopping at the caller's start directory.
- Documents: plan, runtime and dry-plan files are read by one strict reader (`readHostFile`, link-free from `/`, one
  link, size bound; `parseStrictJson` refuses duplicate keys). `BenchDeps.cohort` serves `bench cohort` only and never
  an enforcing path.

## T867 PR 3: child run protocol

The wire between the controller and an observation child, and the in-child executor behind it. When it landed nothing user-facing called it (`bench run` refused `runtime_not_wired`); since G3-6a `bench run` reaches it through the run runtime. Board T867, design PR order item 3.

Frames. `child-protocol.ts` carries two new kinds next to `ready` and `refused`. The `run` frame (`haive.benchmark.child.run`, controller to child) is exactly one stdin line, written only after `ready`, at most `MAX_RUN_FRAME_BYTES` (1 MiB). The `result` frame (`haive.benchmark.child.result`, child to controller) is one stdout line at the end, at most `MAX_RESULT_FRAME_BYTES` (64 KiB). Both codecs are hand written, strict and dependency free (the entry file's static imports are pinned, so this module may import only `node:*`): a record with an unknown or missing key is `frame_invalid`, the byte size is checked before `JSON.parse` (`frame_too_large`), and a codec failure is a `FrameCodecError` whose message is its code, so no frame text, parse error or lease value is ever echoed. The run frame is `spec` (opaque record, typed by the executor), `image` (`sha256:<64 hex>`), `names {cli, helpers}` (distinct, at most 16 helpers), `leaseEnv`, `limits {timeoutMs, maxRawBytes}` and `resources` (the `OwnedSandboxResources` fields minus the install ids and the hooks, which the child supplies). `leaseEnv` is a null-prototype object of at most 16 entries; a key must match `^[A-Z][A-Z0-9_]{0,63}$` AND the secret-like name pattern (a local copy of `SECRET_LIKE_ENV_NAME`, pinned equal by a test), otherwise the whole frame is `env_poison` (`NODE_OPTIONS`, `LD_PRELOAD`, `DOCKER_HOST`, `__proto__`). The result frame is `status` (`executed`, `refused` or `failed`), a `code` (`^[a-z][a-z0-9_]{0,63}$`) exactly when not executed, an `outcome {exitCode, termination, rawComplete, files {outcome, raw}}` exactly when executed, and `created` and `cleaned` (at most 64 each). No bytes travel in a frame: the raw frames and the outcome document are files under `<scope.dir>/out/` (`raw.bin`, `outcome.json`) and the frame carries only `{bytes, sha256}` of each. `executed` means evidence exists, not that the run succeeded: a consumer reads `termination`, `exitCode`, `rawComplete` and every `cleaned` entry (`verified-absent`, `unknown`, `failed`).

Scope layout and the new env key. `scopeLayout(home)` is `{dir: dirname(home), repos: dir/repos, out: dir/out}` and refuses a relative or root home. `REPO_STORAGE_ROOT` joins `CHILD_ENV_KEYS`; `buildChildEnv` accepts `repoStorageRoot` and throws `ResourceRefusal env_poison` unless it equals `<scope.dir>/repos` exactly (`isScopeRepoRoot`, string equality, never throws), and the child entry preflight repeats the check before main loads. The directory need not exist. The gated row pins that `ready.envKeys` still equals the controller's env keys, so the child adds no key and mutates no env.

Controller side. `launchObservationChild` gains `send(runFrame)` and `maxOutputBytes`. `send` runs once, only after `ready` and before the child exited, encodes through `encodeRunFrame`, writes one line without awaiting a drain or ending stdin, and resolves `{frame, exit}` after the child exited (a child that answers and stays alive is asked to stop after `killGraceMs`). It is bounded by its own timer on the run deadline, by the caller's signal and by the child's exit, so a peer that never answers cannot hold the run; it rejects with `ChildRunError` whose message is its code: `child_run_state`, `child_run_invalid`, `child_run_timeout`, `child_run_aborted`, `child_run_exited`, `child_output_limit` or `child_result_invalid` (an invalid result frame stops the child). A result frame that arrives with no send pending is ignored, only the first counts, and an abort after a valid frame still resolves with that frame. `maxOutputBytes` is injectable (default `MAX_CHILD_OUTPUT_BYTES`, 1 MiB, counted over stdout and stderr together, a positive safe integer or a synchronous `RangeError`); `ChildResult.outputLimited` comes from the structured `overflow` lifecycle event of `spawnAndCollect`, never from its error text, and a child that overflows is killed.

Child side. After `ready`, `observation-child-main.ts` calls `runChildRunPhase` (`observation-child-run.ts`) in place of the old hold. It reads one stdin line (UTF-8, any chunking, a line over `MAX_RUN_FRAME_BYTES` is refused at once without waiting for more bytes), parses it with `parseRunFrameLine` and answers a codec failure with a `refused` result (`frame_too_large`, `frame_invalid`, `env_poison`) without calling the executor. A parsed frame is executed with an abort signal that fires on stdin end, close, error or SIGTERM; a throw becomes `failed` / `child_failed`, an invalid result becomes `failed` / `result_invalid`, and exactly one line is written. Before stdin delivers a line, end, close, error or SIGTERM still ends the child quietly (`idle`), as before. The executor, the kernel and the logger are loaded only inside `execute`, after `silenceChildLogs()` sets the shared root logger to `silent` (pino writes through the stdout fd, so a spy on `process.stdout.write` cannot see it; a real subprocess probe proves silence and its positive control proves the probe can see output). Main has no static import of the executor, the logger or the kernel (a source test pins it), so nothing but frames reaches stdout.

Executor. `runBenchmarkInvocation(frame, ctx)` (`observation-executor.ts`, a new adapter, not a 22nd parameter of `executeCliSpec`) never throws and returns a frame that satisfies `parseResultFrame`. Early refusals precede any docker or pool use, in this order: `spec_invalid` (command, args, env shape), `steerable_unsupported`, `resource_foreign` (a reserved name without the install's dash prefix), `env_poison` (`resolvePrivateEnvNames` refuses a docker client name), then the code of `assertOwnedSandboxResources` (`resources_invalid` for a non-`ResourceRefusal` throw such as a mutable image tag). The run is `createSandboxSpawner(null, image, null, SANDBOX_WORKDIR, {mode: 'none'}, [], [], [], null, null, [], null, undefined, false, resources)` through `executePreparedInvocation` with `invocationId` null (no steering, no Redis, no database), the lease only in `runtime.secrets`, no raw sink, `fallbackPolicy: 'forbid'`, one shared monotonic deadline for the kernel and the owned helper runner, and `supervision {installId, maxRawBytes, commandEnv}` where `commandEnv` holds only `PATH`, `LANG`, `HOME` and `DOCKER_CONFIG` (never the database or Redis URL, never the lease). The kernel swallows every throw of the executed run into `outcome.errorMessage`, so a refusal thrown inside the spawner or `validate` is captured by wrapping both (first throw wins) and classified by class and code: an exhausted pool, then a `ResourceRefusal` code, then `DockerPrivateEnvRefusedError` as `env_poison`, otherwise `failed` / `invocation_failed`; an outcome without evidence is `failed` / `no_evidence`. The whole run is raced against a hard stop at `timeoutMs + OWNED_CLEANUP_TIMEOUT_MS + 1000` ms that aborts the run's signal and returns `failed` / `deadline_exceeded` with the created and cleaned evidence so far; a late kernel rejection is caught. The out files are written only for an executed run, create-exclusive, mode 0600 in a 0700 `out/` through `@haive/shared/fs-safe` (an existing file is `failed` / `out_write_failed`); they hold the CLI's raw output and error message as the kernel returned them, with no redaction, so the composition (PR 5) must scrub or seal them before anything leaves the scope.

Name pool. `createNamePool(names)` implements `OwnedContainerHooks` over the controller's reserved names: `reserve('cli')` returns `names.cli` once, `reserve('helper')` returns `helpers[i++]`, and a second cli, a helper beyond the list or any other role sets `exhausted` and throws `NamePoolExhaustedError` (code `reservation_exhausted`). The controller journals every name as intended before it sends the frame, so a child can never mint a name; the pool records created and cleaned evidence (copies, 64 each, as `createdList` and `cleanedList`) for the result frame, which the controller feeds into its own journal.

`delivery_drift` (compose.md 2.4) is not decidable in this PR and stays with PR 5. The frozen spec carries no MCP config (`prepare-unit.ts` freezes `rag: {enabled, apiUrl: '', token: ''}`), `haive-rag` is added only when url and token are both non-empty (`sandbox/mcp-config.ts` around line 343), so a frozen and a filled build differ by a whole server entry; non-claude CLIs deliver MCP by merging into the task or auth volume (`buildMcpConfigForCli`), and `resolveMcpExtraFiles` (`queues/cli-exec/resolvers.ts`) needs a database, a task id and a live runner. The child takes already-resolved inputs; the rebuild-twice check belongs to the composition root.

Controls (all synthetic data; each red on base, then green): poisoned env key refused (`benchmark-child-frames.test.ts`, `benchmark-child-run.test.ts`, `benchmark-observation-child.test.ts`); a child line over the output cap is `child_output_limit` with the cap injected small and the default pinned at 1 MiB (`benchmark-child-send.test.ts`, real children R-b and R-c); an exhausted name pool fails closed end to end (`benchmark-observation-executor.test.ts`, `exhausted pool fails closed end to end`); the lease never appears in any recorded argument, supervision, frame, out file, pool list or output write, with scanner positive controls and a leaky-mapping red control (`the lease never leaks`); the opt-in docker row below. Mutation checks: every codec, send, pool, executor and run-loop mutant listed in the ledger was applied (the file hash changed each time) and killed, except two equivalent mutants of the run loop (the discard listener on a flowing stream and the parse-level repeat of the reader's byte cap).

Docker row and gated row. `benchmark-child-run-docker.test.ts` is an opt-in docker row (`BENCHMARK_CHILD_RUN_DOCKER_TEST=1`, like the egress-gateway row) that runs the real executor, in the test process, against a local stub CLI image (`BENCHMARK_CHILD_RUN_IMAGE`, default `node:26-bookworm-slim`, resolved to its `sha256:` id, never pulled or built) with `network none`, no model and no credential. It records every docker client call by mocking `node:child_process` `spawn`; a mock of `spawnAndCollect` cannot see the calls `docker-runner.ts` makes through its own module-local copy. Four cases: the recorder flags a planted marker in argv and in env values (positive control); one offline stub invocation with a leased env ends `executed`, the lease reaches only the docker client environment (never an argv, an evidence file, the journal, a frame or a volume inspect) and the container is proven absent by exact id; a stub that outlives its deadline is killed (`termination: deadline`) and proven absent; a cli name outside the install prefix is `refused` / `resource_foreign` before docker creates anything, with all three reserved names left `intended` in the journal. Every container and volume it creates carries the owner label and a nondefault install label and is removed by exact id; an enabled run without its image fails in `beforeAll` and never skips. The row is registered like the egress-gateway row, twice in `scripts/test/ci-gated-list.test.mjs` (the `exemptions` map and the manual-row exclusion). The gated runtime-db row (`benchmark-runtime-db.test.ts`, run with `node scripts/run-gated-tests.mjs`) gains cases E6 to E9 against the REAL host-process child: a valid-by-codec frame with a foreign cli name round-trips as exactly one `refused` / `resource_foreign` result frame, so stdout holds exactly the `ready` and `result` lines and the stderr tail is empty (E6); a raw poisoned (`NODE_OPTIONS` in `leaseEnv`), garbled or 1 MiB + 1 line, written past the controller codec, is refused by the child as `env_poison`, `frame_invalid` or `frame_too_large` without running anything (E7); the lease value appears in no stdout, stderr tail, result frame or `journal.json`, with a planted marker as the scanner's positive control (E8); a stop before any frame ends the child 0 with only `ready` on stdout (E9). Every case also asserts a clean teardown (nothing unverified or refused, database dropped, scratch removed, no container for the observation label), and E3 now also pins that `ready.envKeys` carries the `REPO_STORAGE_ROOT` key (the ready frame lists names only) and that the controller's value for it is `<scope.dir>/repos`.

## T867 PR 4a: egress scope

The per-observation egress gateway's allowlist profile, its config checks, the scope builder and the runner seam, as worker
code in `packages/worker/src/benchmark/`. Composed into no run: `bench run` still refuses `runtime_not_wired`,
the judge port is unwired and nothing in `run.ts` builds a scope. No model or provider
call exists in it. Every refusal is a fixed `EgressRefusal` code (`egress-refusal.ts`), never a docker or squid message;
`toProofDetail()` maps each onto `PROOF_REFUSAL_DETAILS`. The isolation proof that makes a scope usable is PR 4b, below.

Profile and hash. `egressProfile(transport)` (`egress-profile.ts`) is the transport's adapter default domains,
lower-cased, deduplicated and sorted; names only (an IP literal or a malformed token is `egress_allowlist_invalid`).
`allowlistIdentity(profile, gatewayImageId)` hashes the canonical payload `{ profileVersion, transport, adapter, domains,
squidConfSha256, gatewayImageId (sha256:<64 hex>), aclPolicyVersion, renderOptions }`. That hash is the cohort's
`transport.egressHash`, so it joins the plan hash (`benchmark-bench-plan.test.ts` pins that a changed `egressHash` changes
the plan hash): changing the profile, the rendered config or the image changes what the judge compares.

Gateway config. `renderSquidConfig` gained one opt-in option, `accessLog`, rendering `logformat haive_gateway %ts %>a
%rm %>rd:%>rP %>Hs %Ss` and `access_log stdio:/var/log/squid/access.log haive_gateway` (`GATEWAY_ACCESS_LOG_PATH`). The
default output is byte-identical. `checkSquidConformance` (`egress-conformance.ts`) parses a rendered config and refuses
(`egress_config_nonconforming`, detail = a violation code) a forbidden ACL type, a `dstdomain` without `-n`, an unknown
ACL reference, a `private_dst` deny after any allow, a missing `!Safe_ports` or `CONNECT !SSL_ports` gate, a `CONNECT`
ACL that is not defined exactly once as `method CONNECT`, a `Safe_ports` or `SSL_ports` ACL of a type other than `port`, a
wide port ACL, an unconditional allow or a final rule that is not `deny all`. Nothing in PR 4a calls it: the isolation proof
(PR 4b) runs it as step S0, before any docker call, and `buildEgressScope` does not run it.

Scope. `buildEgressScope` (`egress-scope.ts`) journals and creates, through the D1 journal and exact ids: an upstream
network U (not internal), an observation network N (`--internal` plus `com.docker.network.bridge.inhibit_ipv4=true`, so the
bridge has no host address) and the gateway container G, then connects G to U and starts it. G runs the pinned squid
image id with `--read-only`, `--user 13:13` (the image's squid account), `--cap-drop ALL` and no `--cap-add`, tmpfs
`/tmp`, `/var/log/squid` and `/var/spool/squid` (the last two `uid=13,gid=13`), `--ulimit nofile=4096:4096`, ipv6 off,
`--memory 256m`, `--pids-limit 128`, `no-new-privileges`, `--pull never`, no published port and no mount. The squid config
travels in the `HAIVE_SQUID_CONF` environment variable (`printf` into `/tmp/squid.conf`, then `exec squid -N`), so docker
inspect returns the exact config and no bind or volume exists. Readiness is a bounded TCP connect on 3128 through exec.
The proxy env is derived from the measured address of G on N and carries none of the production NO_PROXY extras
(`gatewayProxyEnv`). Teardown removes G, then U, then N by exact id (U is created before N so the order is fixed) and
reports `verified-absent` or `egress_cleanup_unverified`, which is never swallowed: a build failure rethrows as
`EgressBuildFailure` with the cleanup result attached. Before it lists anything, a teardown waits, within its own
deadline, for every docker call or stage the build gave up on (`makeInflight`): a create that lands late is then found and
removed, and one still unsettled at the deadline makes the result `egress_cleanup_unverified`. Stages and journal marks
are raced against the stop signal, so a stalled journal write cannot hold the build or the teardown. The journal is
shared with later work (probes, the run's sandbox), so the success-path teardown owns only the entries its build wrote. Every docker call is bounded by `commandTimeoutMs` and the whole
build by `totalMs` and the caller's signal (`bounded`, `makeStop`).

Runner seam. `OwnedSandboxResources` gained an optional `egress` (`OwnedEgressScope`: the scope network, its sorted
allowlist and its proxy env; it carries no proof, which is the caller's job until PR 4b). Absent, an owned sandbox keeps
today's refusal verbatim (`network_unowned`, "an owned sandbox runs only with network none"). Present,
`assertOwnedSandboxResources` requires the scope network to equal the run's `networks.sandbox` (one string, compared as
given; no id-and-name check), the domains to be sorted, unique and non-empty, and the proxy env to set exactly the six proxy
variables; `assertOwnedEgressRun` then requires network policy `none` with no domains or ips, the run's egress domains to
equal the scope's, no proxy variable in the run env, and no NO_PROXY hosts or added hosts. The runner sends
`--network <scope network>` with the scope's proxy env instead of `none`.

Gateway image. `docker/benchmark-gateway/Dockerfile` and `scripts/build-benchmark-gateway.mjs` build a repo-owned gateway
image FROM the digest-pinned squid base. It adds provenance only (the base image id already satisfies the id pin) and has
never been run in CI; at run time the image is `--pull never`.

Not built here: the isolation proof and its docker row (PR 4b), contestant composition, per-observation Postgres, the
lease, recovery wiring, `bench credential register` (PR 5), retrieval (PR 6), the judge port (PR 7), and the owner-run
live `bench` subcommand.

Rollback: revert the PR; nothing migrates. A leftover docker object carries `haive.benchmark.owner` and a
`bench_<20 hex>` install label and is removed by its exact journal id, never by a filter.

## T867 PR 4b: egress isolation proof

The proof that turns a PR 4a scope into one a run may use, and the opt-in docker row that measured it. Still composed into
no run (PR 5 wires it). The positive control is a TCP or CONNECT handshake only; no model or provider call exists in it.

Proof. `provenEgressScope` (`egress-prove.ts`) is the only way to get a scope the run may use. S0 conformance; build; S1
`verifyGatewayInspect` checks the measured facts and returns every violation (network driver, internal, `inhibit_ipv4`, one
IPv4 subnet, the upstream not internal; gateway name, id, labels, running, image id equal to the pinned id, user `13:13`,
entrypoint and command, empty `CapAdd`, `CapDrop` ALL, not privileged, `no-new-privileges`, read-only root, network mode,
exactly the two networks, no mounts but tmpfs, no ports; the config in its env hashes to the allowlist's and re-passes the
conformance check; the proxy env equals the one derived from the measured address); S2 runs the probe; S3 reads the access
log (see below). A failure
anywhere after the build tears the scope down before the refusal leaves. The result is the typed judge fact
`{ mode: 'gateway', network, internal, hostAddress, gatewayContainerId, allowlistHash, proxyEnv }` (`gatewayNetworkFact`)
plus a hashed evidence record (`buildEvidenceRecord`, `verifyEvidenceRecord`). When the proof deadline or the caller's
signal stops a run during the probe, the signal is handed to the probe runner and the proof waits, bounded by `settleMs`
(30 s by default), for the runner to remove its own container before the scope goes, so network N is not removed under a
container still on it. The probe runner (`dockerProbeRunner`) follows the scope's rules: its name reservation is raced
against the stop signal, every docker call it gives up on is tracked (`makeInflight`), and its cleanup waits for those
calls before it lists, then covers every probe container journalled since it started, so a create or an intent that lands
late is still removed; one still unsettled at the cleanup deadline is `egress_cleanup_unverified`. It assumes one probe at a
time per journal. `extraNoProxy` reaches both the scope and the gateway check, so the proven proxy env carries it.

Probe. `PROBE_SCRIPT` (`egress-probe.ts`) is one fixed bash script run in a throwaway container on N (`--cap-drop ALL`,
read-only, `/dev/tcp`, `getent`, `timeout`); its checks come in an environment variable and its source hash is part of the
evidence. `standardPlan` lists the positives first (G on 3128, a CONNECT to one concrete allowlisted host) and then every
negative: host and bridge-gateway ports, `host.docker.internal`, stack service names and an external name (none may
resolve), a direct internet address, the upstream leg, caller-supplied forbidden targets (direct and through the proxy),
CONNECT to a denied host, a private address and an allowed host on port 22. `probeVerdict` is fail-closed over every
failure signal: a blind probe (a positive that did not pass), a negative that reached, a missing or garbled row. The
decisive negative control is `decoyVerdict`: a host-side listener reachable from a control network that is internal
WITHOUT `inhibit_ipv4` must not be reachable from N with the same probe script; a control that cannot reach it ends
`control_inconclusive`, never `isolated`. Access log: the log file is read with `docker exec <gateway id> cat` (the exec
runs as the gateway user, which owns the file), repeated until two reads agree, so a late denied row is seen; the evidence
holds a summary (host, port, status, count) and a count of `NONE_NONE` rows, which varies with the readiness polls.

Measured on Docker Desktop 29.10.1 (overlayfs image store), pinned squid 6.13 image, by the opt-in row
`benchmark-egress-gateway-docker.test.ts` (`BENCHMARK_EGRESS_DOCKER_TEST=1`; the image must be present locally, an enabled
run without it FAILS, never skips; evidence JSON at `BENCHMARK_EGRESS_EVIDENCE_PATH`):

- `network create --internal --opt com.docker.network.bridge.inhibit_ipv4=true` is accepted. Inspect shows Options
  `inhibit_ipv4: "true"`, `enable_ipv4: "true"`, `enable_ipv6: "false"` and one IPAM config with a `Subnet` and no `Gateway`
  key; the first container on it takes `.1` (the gateway container). A control network created internal WITHOUT the
  option has a bridge `Gateway`.
- A sandbox on N reaches the gateway on 3128 (L2 open). N has no default route and a direct internet address is closed;
  through the gateway CONNECT to an allowlisted host answers 200 and a denied name, a private address or another port
  answers 403.
- Embedded DNS on N does not forward: external names, stack service names and `host.docker.internal` do not resolve.
- Alias DNS works on the internal network for a short-named peer. The gateway container's own name (`bench_<20 hex>-cli-<uuid>`,
  67 characters) is longer than the 63 character DNS label limit and never resolves, which is harmless because the proxy
  env carries the gateway's IPv4 address.
- Decoys: a listener on the VM host network is reachable from an internal control network without `inhibit_ipv4` at that
  network's bridge gateway address and from a plain network, and from neither the scope network N (all five candidates
  closed: first host address, `host.docker.internal`, `192.168.65.254`, published ports). A port published on `0.0.0.0` is
  reachable only from a plain (non-internal) network, through `host.docker.internal`; the same probe script ran on both
  sides, and a control that cannot reach the decoy ends the row `control_inconclusive`.
- Squid: as root with `--cap-drop ALL` and no cap-add it exits 139; as root with SETUID and SETGID it starts; as
  `--user 13:13` with no capability at all it starts and is the production argv. `access_log stdio:/dev/stdout` is fatal for
  that user; the file under a `uid=13` tmpfs is read with `docker exec <id> cat`. `dns_v4_first` is obsolete in squid 6.13.
  Without the `nofile` ulimit squid sizes for about a million descriptors.
- A plain WSL bind of a scope directory and `volume create --opt device=` do not arise: the config is env-carried, the
  gateway inspect proves `Mounts` holds tmpfs only and no port is published.

Rollback: revert the PR; nothing migrates, and PR 4a stands alone (no 4a file imports a 4b file).

## T867 PR 5a: contestant composition, first half

The resources one observation needs around its sandbox, as worker code in `packages/worker/src/benchmark/`. Composed into
no run: `bench run` still refuses `runtime_not_wired`, the judge port is unwired, no credential lease is taken and no model
or provider call exists in it. The preflight refusals `gateway_unwired` and `retrieval_unwired` are not added: nothing
here reaches preflight, so a code nothing can raise would be dead; `benchmark-observation-leaves.test.ts` pins their
absence together with the import and call boundaries of the new files. The lease, the check, prove and execute stages,
evidence mapping, the price chooser and `bench credential register` are PR 5b ("T867 PR 5b", below).

Owned call. `ownedCall` (`owned-call.ts`) packages the PR 4a bounding rules for new builders. Every docker call is
bounded by `commandTimeoutMs` (30 s) and raced against the stop; the whole call by `totalMs` (`OWNED_LOCAL_DEADLINE_MS`,
120 s) and the caller's signal; a call the race gave up on stays in the in-flight set. `teardown()` waits, within its own
deadline, for those calls, then removes exactly the docker entries journalled since the call began, by exact id, through
`teardownEntries`. `freeze()` snapshots those names for the success-path teardown, so an entry journalled later by other
code is never touched. `stage(fn, {track: false})` is for work that creates no docker object (a journal write, a connect,
a sleep): tracked, a write that never settles made the teardown wait out its deadline and then skip the cleanup, leaving
the container. `buildEgressScope` keeps its inline copy of the same rules.

Per-observation Postgres. `startPrivatePostgres` (`private-postgres.ts`) starts one disposable server per observation and
never touches the dev database. The image must be a `sha256:<64 hex>` id that docker holds (`--pull never`), and one that
declares a volume no tmpfs covers is refused, because docker would create an anonymous, unlabelled volume at run.
The container runs `--read-only`, `--user 999:999`, `--cap-drop ALL`, `no-new-privileges`, `--memory 1g --cpus 1
--pids-limit 256`, with tmpfs `/var/lib/postgresql` (384m, the data lives and dies with the container),
`/var/run/postgresql` (16m) and `/tmp` (64m), `fsync=off`-class settings and `-p 127.0.0.1::5432`. The password is generated
per container and travels only in the call's `env`, never in argv. The journal records the container name before `run`
and the id after it. Readiness is `SELECT 1` through the published port (30 s, 250 ms poll; every probe and sleep is raced against the
30 s, so a probe that hangs or answers late cannot outlast it, and a late runner is still ended), and exactly one binding on
127.0.0.1 is required. A failure is a `PrivatePostgresFailure` with a fixed code (`postgres_image_unpinned`,
`postgres_image_missing`, `postgres_image_volumes`, `postgres_start_failed`, `postgres_binding`, `postgres_unready`,
`postgres_deadline`), the cleanup result attached and `proofDetail = 'store_unreachable'`. The database and role inside are
not journalled: the container id is the record, so a recovered scope can clear its journal.

Sandbox resources. `buildOwnedSandboxResources` (`observation-resources.ts`) takes a proven egress scope and builds the
structure the runtime guard checks, nothing more: the sandbox joins the scope's network `N` only (never the upstream
network), with the scope's six proxy variables, the profile's canonical allowlist and the owned volumes. The wrappers volume
is a bind-backed owned volume of `<scopeDir>/wrappers` (`createOwnedVolume` with `bind`, `assertVolumeDevice` checked
before the journal intent: absolute, strictly inside the scope directory, alphabet `[A-Za-z0-9._/-]` so a comma or space
cannot change docker's mount options), `workerPath` is that same directory, and the npm cache volume is plain. The bind
roots are `<scopeDir>/wrappers` and `<scopeDir>/repos`. `assertResourcesMatchProof` refuses unless the resources name the
proven network (and no other), the egress network, sorted domains and proxy environment equal the scope's and the proof's
(`fact.proxyEnv` too), `owned.networks` is exactly `[N]`, the proof is a gateway proof on an internal network, and no
install, task or invocation label is present; the runtime's own `assertOwnedSandboxResources` then runs. A refusal tears
the two volumes down by exact name and throws `SandboxResourcesFailure` (code only; `resources_deadline` for a deadline).
`toRunResources` is what crosses to the child.

Frame carriage. `RunResources` gained an optional `egress {network, domains, proxyEnv}`, decoded by the strict frame
codec (every malformed shape is `frame_invalid`; the decoded `proxyEnv` has a null prototype). Before this the frame could
not carry the scope at all, and the executor passed a literal empty egress list to the sandbox spawner; it now passes the
frame's egress domains. A frame without egress behaves as before.

Repo restore. `restoreBaseFromPack` also returns the `replay-<uuid>` directory name it restored into, and
`restoreIntoScope` (`scope-repo.ts`) returns `{anchor, path, release}` with `path = <scopeDir>/repos/<directory>`, the only
value a bind may use (the anchor is a held `/proc/self/fd/N` handle, meaningless to the docker daemon). A name that is not a
plain directory directly under `repos` is released and refused (`mount_bind_arbitrary`). The anchor keeps an open directory
descriptor until `release()`, which the caller calls before the scope finishes.

Measured on Docker Desktop 29.10.1 (WSL2), local images only. `docker context show` prints `default`. A published
Postgres joined to an owned `--internal` network with `inhibit_ipv4` keeps exactly one binding `127.0.0.1:<port>`, loopback
`SELECT 1` still works, and a peer on that network reaches it on 5432. The Postgres container needs no change to the constants
above (first try, `pgvector/pgvector:pg18`: start to ready 1.6 to 2.3 s, idle 59 to 74 MiB, 112 migrations applied). A local-driver
bind volume (`type=none`, `o=bind`, `device=<WSL path>`) mounts read-only with `volume-subpath`, sees files written after the
volume exists, and `volume rm` leaves the host directory intact; a volume cannot be removed while a stopped container still
references it.

Docker selection. `productionDockerPort` (`docker-context.ts`) is the only way production code gets a `DockerPort`. A named
`DOCKER_CONTEXT`, `DOCKER_HOST` or `DOCKER_CONFIG` refuses (`docker_context_named`) before any spawn. Otherwise it runs
`docker context show` once (5 s, 4 KiB, `PATH` and `LANG` only) and hands the answer to `createDockerPort`, which refuses
anything but `default`; a failing, timed out or throwing call counts as no answer, so it refuses too. The decision keys on the
exit code, the timeout flag and the context name, never on docker's wording.

Recovery. `bench recover --experiment <uuid> [--cancel] [--stamped-before <UTC datetime>] [--account-ref <id>] --artifact-root <dir>`
keeps its run-recovery line byte for byte when no cutoff is given (the cutoff is described under "Proof before the stamp
(G3-3)"). When the deps carry `recoverResources` (production does, loaded lazily), a second line follows:
`{result:'resources', experimentId, complete, checked, absent, recovered, problems, credential}`, and the exit code is 3
unless `complete`. The first `resources` line also covers the runtime probe indexes of the artifact root (see
"Daemon-visible artifact root"): each counts in `checked`, and a problem names the probe's observation id or `runtime_probe`. `--account-ref` is checked as an id for `recover` only (`run` compares its own ref with the plan's) and
without the dep it is `runtime_not_wired` before anything is opened. `recoverExperimentResources`
(`observation-recovery.ts`) walks every run the store lists for the experiment, whatever its outcome, one scope at a time.
An observation id is its run id; the identity is `observationIdentity` (owner `bench`, `bench_<first 20 hex of the run id>`
install label) and the scope is `<artifact-root>/scopes/obs-<20 hex>` (`SCOPES_DIR`; made 0700 by the PR 5b prove step,
never by recover). No scope directory means nothing was created (intend before create), so it is `absent` and costs no
docker call. Both reads are strict (`lstatNoFollow` with `strict: true`): a scopes directory that cannot be read or a
refused path is a `failed` scope, never `absent`, so it can never report `complete`. A scope with no `journal.json` (the process died before its first intent) gets an empty journal written
create-exclusive so the unchanged `recoverObservationScope` can reopen it. Recovery then removes every journalled
container, network and volume by the exact id the listing proves (a volume by exact name), never by label or filter, and
a journal naming anything this observation could not have made refuses before any docker call (`journal_invalid`). A scope
holds `RECOVERY_SCOPE_MS` (135 s, the local deadline plus the cleanup timeout): its docker calls are bounded at 15 s each
and stopped with it, so a given-up call makes no further call. A scope that could not be verified is `unverified`
(`recover_unverified`, `recover_deadline`); one that refused or could not be read is `failed` with a fixed code. The report
carries codes and counts only (23 runs print in under 200 characters). `productionDockerPort` is requested on the first docker call
only, so a recovery with no scope on disk never needs docker; a refused selection is reported as the refusal's code on an
`unverified` scope. The credential: `broker.recover(ref)` runs only when a ref is given and a broker is injected, under the
same deadline; with `observationIds` in the request (the experiment's run and judge observation ids) the broker refuses a lock held by any other observation (`lock_held`) before any docker call or write. Since PR 5b production builds the real broker for a given ref; `--account-ref`, `--registry-dir <abs dir>` and
`--helper-image <sha256 id>` come together or not at all. The ref is a flag because nothing recoverable stores it.
Worst case for one recovery is the number of scopes found on disk times 135 s; scopes the crash never created cost nothing.

Controls (synthetic data; each red on base, then green; `benchmark-observation-recovery.test.ts` and friends): a crash is
injected before and after each of the six create-class calls (two networks, the gateway, two volumes, the Postgres `run`) and
`bench recover` empties the fake daemon by exact id, with a second recovery reporting every scope absent; a foreign journal
makes no docker call; a link in place of a scope directory is refused and left untouched; a docker call that never settles
ends at the scope deadline and issues no further call (fake timers, the awaited point is observed first); a never-settling
injected recovery and broker end at the same deadline; `docker context show` naming a non-default context is refused;
`benchmark-observation-leaves.test.ts` pins that the new files import no execution family, take no lease, call no network
function, and add no `gateway_unwired` or `retrieval_unwired` refusal. Opt-in rows (flag, never in CI, registered as
exemptions in `ci-gated-list.test.mjs`): `benchmark-private-postgres-docker.test.ts` (`BENCHMARK_PRIVATE_POSTGRES_DOCKER_TEST=1`)
and `benchmark-observation-docker.test.ts` (`BENCHMARK_OBSERVATION_DOCKER_TEST=1`), local images only, every object labelled
and removed by exact id; the observation row's recovery case abandons a real scope (internal network, bind-backed volume,
Postgres, intent-only stub) and `recoverExperimentResources` removes it all by id and name.

Rollback. Revert the PR: nothing migrates and no schema changes. Docker objects a failed run leaves carry
`haive.benchmark.owner` and a `bench_<20 hex>` install label and are removed by exact journal id (`bench recover`), never by
filter.

## T867 PR 5b: contestant composition, second half

The credential registry writer, the executor's seal and endpoint checks, the limits identity and the observation port
(`preflight`, `prove` with the lease, `execute`) as worker code in `packages/worker/src/benchmark/`. `bench run` still
refuses `runtime_not_wired`: retrieval (PR 6) and the judge port (PR 7) are unwired, so no production path builds the port and
no model or provider call exists in it. `gateway_unwired` and `retrieval_unwired` are still not added (the composition does
not reach bench preflight), and `benchmark-observation-leaves.test.ts` still pins their absence. Production wiring of the
port's seams (`prepare`, `runChild`, `priceLookup`, `finish`, the gateway and probe), the verifier execution and the
answer/candidate/apply composition are a later PR; this one fixes the contracts they plug into.

Credential registry. `bench credential register --registry-dir <abs dir> --ref <id> --transport <name> [--source-volume <name>] [--label <text>]`
(`credential-registry.ts`) is the only writer of the registry the broker reads. For an env-backed CLI (Claude, Ollama, Gemini) the secret is read from stdin only
(`readStdinSecret`: a terminal is refused, 4096 bytes plus one newline, 30 s, strict UTF-8, one trailing newline dropped),
never from argv or the environment; an unknown flag, `--secret` included, is a usage error (exit 2). Every refusal is a fixed
code on one line and exit 3 (`ref_malformed`, `transport_unknown`, `cli_unsupported` for a CLI with neither env nor file auth,
`source_volume_required`, `source_volume_unexpected`, `source_volume_invalid`, `source_volume_live`, `source_volume_registered`,
`install_id_invalid`, `secret_unexpected`,
`registry_dir_invalid`, `registry_dir_exposed`, `label_invalid`, `secret_blank`, `secret_malformed`, `secret_too_large`,
`secret_placeholder` for the literal `ollama`, `registry_locked`, `registry_invalid`, `ref_exists`, `write_failed`,
`stdin_is_tty`, `secret_timeout`, `stdin_failed`); no value travels in a code, a message or the success line
(`{result:'registered', ref, transport, cli, authMode, label}`). Layout: `<registry-dir>` (created 0700 when absent; an existing
directory with a group or other bit is refused), `registry.json` (0600, the broker's `registrySchema`:
`{version:1, entries:{<ref>:{cli, authMode, label, routingHash, envNames, state:'ready'}}}`), `secrets/<ref>.json` (0600,
`{<ENV_NAME>: <secret>}`, create-exclusive). `routingHash` is `routingHashFor(transport)`, the canonical hash of the transport's
egress profile, which the broker compares at acquire and the port passes. A concurrent second register of the same ref cannot
succeed: `registry.lock` is create-exclusive (`registry_locked`), the ref is re-checked under it, and the secret file is
create-exclusive (`ref_exists`); an existing ref is refused with registry and secret untouched, and a failed registry write
removes the secret it just created. Known limit: a SIGKILL between the secret write and the registry write leaves
`registry.lock` behind (never cleared by age); remove it by hand. The broker's own `registry.json` rewrites (a lease marking
state) are not coordinated with the register lock (T860, cross-process locking).
File-backed CLIs (Codex, Antigravity; T836c) register with `--source-volume <name>` instead of a secret: the named Docker
volume holds Codex's `auth.json`, or Antigravity's `antigravity-oauth-token`, or both
`antigravity-oauth-token-unified` and `antigravity-oauth-token-unified-session`, at its root. The broker copies
every present Antigravity credential file at acquire and carries refreshed files from either or both layouts
back with per-name recovery checkpoints and one generation bump. Codex carries its refreshed `auth.json` back (generation bump). The entry records `source: {volume, generation: 0}` and
`envNames: []`; no `secrets/` file is written and stdin is never read (a secret passed in code is `secret_unexpected`). The name
must be a plain volume name (`source_volume_invalid`), and a volume in the live CLI auth family is refused `source_volume_live`
through the broker's own predicate (`isLiveAuthVolume`); the live install id is the registering process's `HAIVE_INSTALL_ID`
(an invalid one is `install_id_invalid`), so register from the environment `bench run` uses. One login volume per ref: under the
registry lock a volume any entry already names is refused `source_volume_registered`, since two refs leased at once would each
carry a refreshed login back into it (two Codex transports need two logins). The check covers one registry directory, and the
broker does not enforce it, so keep one registry per install. There is no unregister command: to reuse a volume whose entry
no longer works (a `routing_mismatch` after an egress profile change, a wrong transport), remove that entry from
`registry.json` by hand while no lease of it is held; a blocked ref's retained home may hold the newer login, so recover it first. The writer opens no Docker: whether the volume exists and holds the
file is first seen when the broker acquires the ref, and a mistyped name is not reported as missing: Docker creates the named
volume empty at mount, acquire answers `secret_missing`, and `bench run` shows only `lease_unavailable`. Check that the volume
exists and holds the file before registering it. `--source-volume` on an env-backed CLI is `source_volume_unexpected`; a
file-backed CLI without it is `source_volume_required`.

Recovery with a credential. `bench recover --experiment <uuid> --account-ref <ref> --registry-dir <abs dir> --helper-image
<sha256 id>` takes the three flags together or none (`--judge-account-ref <ref>`, added in G3-3, needs the same two) (`--registry-dir` must be absolute: a usage error, exit 2, before any write). Production now builds a real `CredentialBroker` over the same docker port
and live install id (`recoverProductionResources`) and runs `broker.recover(ref)` under the existing scope deadline, so
`credentials_unwired` is no longer reachable from the command line (only from a caller that injects no broker).

Executor seal. Before any out file exists, `observation-executor.ts` scans the raw bytes and the outcome document for every
`leaseEnv` value and every value of a file login, as bytes and JSON-escaped (`sealed`); a hit ends the frame
`failed/secret_in_output` and nothing is written. A file login's values come from two reads: the broker's at acquire (frame
`leaseSeal`) and the executor's own after the CLI exits (frame `leaseSealRead`, a reserved helper name and the file), because
Codex and Antigravity refresh their token in the home during a run and the artifact store's shape scan knows neither a JWT
nor a Google access token. The post-run read is an owned helper: offline, as the sandbox user, the home mounted read-only,
`--log-driver none`, 30 s and 256 KiB bounds, refusing a link or non-regular file; any failure, or values out of bounds, ends the
frame `failed/seal_unavailable` with nothing written. Neither read reaches the container environment. Known limits: the seal
matches whole values, so an encoded or partial token passes, and a token refreshed twice in one run leaves the middle value
unsealed.
Known limit: a secret handed JSON-escaped inside `errorMessage` is double escaped by the outcome document and is not matched
there (`raw.bin` still is).

Executor mounts and endpoint. The run frame carries `repo {source, target}` and `authMounts [{source, target}]` (at most 4;
strict codec: absolute paths, no `..`, no `,` or `:`). The executor refuses a repo target other than `SANDBOX_WORKDIR`
(`mount_bind_arbitrary`), builds the repo mount read-write and the auth mounts as `kind: 'auth'`, and passes both to the sandbox
spawner (they were literal `null` and `[]` before); the runtime guard still requires every named volume to be in
`owned.volumes` and every bind inside `owned.bindRoots`. When the frame carries an egress scope, the executor checks the final
environment (`{...spec.env, ...leaseEnv}`: a lease variable overrides the spec's) before the kernel starts:
`assertEndpointAllowlisted` (`egress-endpoint.ts`) takes `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`,
`GOOGLE_GEMINI_BASE_URL` and `GEMINI_BASE_URL` where present and refuses a value that is not an http(s) URL, a host that is an IP
literal, or a host the gateway's own matcher (`classifyDomain`, now exported from `squid-config.ts`) would not let through
(`egress_endpoint_not_allowlisted`, mapped to proof detail `egress_mismatch`; the refusal detail is the variable name, never
the URL). Absent variables mean the CLI default, which the profile domains cover. Known limit: only these five variables are inspected; an endpoint given by a CLI flag or a config file is not (the gateway still refuses the connection). `assertResourcesMatchProof` now also
recomputes `allowlistIdentity(profile, gatewayImageId).hash` and compares it with the proof's `allowlistHash`.

Limits identity. `observation-limits.ts` defines `ObservationLimits {timeoutMs, maxRawBytes, caps{memoryMb, cpus, pidsLimit},
tmpfsBytes, helperCount}` and `limitsIdentity` (sha256 of the canonical JSON with `LIMITS_VERSION`); the cohort pins it as
`implementation.limitsHash` and `assertLimitsPinned` refuses a difference (`limits_mismatch`). Changing any one of the five
fields, `caps` members included, or the helper count changes the hash. The identity takes only what the run frame codec takes
(integers within `MAX_RUN_TIMEOUT_MS`, `MAX_RUN_RAW_BYTES`; `cpus` up to `MAX_RUN_CPUS` and possibly fractional, all exported
from `child-protocol.ts`), so a pinned cohort cannot reach a `frame_invalid` at execute after the lease and the dispatch stamp.

Observation port. `createObservationPort` (`observation-port.ts`) returns an `ObservationPort` with `preflight`, `prove` and
`execute`. Its options are the docker port, the broker (`check`, `acquire`, `finish`), the gateway and sandbox image ids, the
limits, the probe runner, a pack loader and the seams `prepare` (everything about the contestant that needs no docker and no
lease, run on the restored repository), `runChild`, pricing (`priceLookup`; the older `priceRows`/`priceGate` pair, which production never set, was removed in T871) and `finish`. `createProductionObservationPort` ("T867 PR 5c-1") builds all of it from production parts; only the G3-5 run runtime calls it.
Timeouts (`OBSERVATION_PORT_TIMEOUTS`, volatile, pinned together by one test): the stages before the lease 300 s, one broker
check 10 s, the lease acquire 120 s, the lease finish and each local release step 60 s.

- `preflight` is read-only and makes no docker call: transport known, cohort parses and pins this gateway image's egress hash
  (`egress_pin_mismatch`), the limits hash (`limits_mismatch`), the agent image (`image_mismatch`), then
  `broker.check(accountRef)` under its deadline. A broker refusal code passes through (`ref_unknown`, `blocked`, `lock_held`,
  `secret_exposed`, ...); a check that never settles ends as `credentials_unavailable`.
- `prove` creates `<artifact-root>/scopes` (0700; a group or other bit refuses `store_unreachable` before any docker call) and
  runs everything inside `withObservationScope` with `observationIdentity`, holding the scope open until the proof's
  `release()`. Stage order: reserve exactly one cli name and `helperCount` helper names; restore the repository
  (`restoreIntoScope`); run `prepare` on the restored path (a failure or deadline is `prepare_failed`; the endpoint host is
  checked against the egress profile here, before any spend: `egress_mismatch`); prove the egress scope; build the owned
  resources; compare the pins (egress allowlist hash, limits hash, agent image); acquire the lease LAST, raced against its
  deadline and the stop. A given-up acquire is tracked and its lease finished when it settles; so is a stage the deadline or an
  abort gave up on (name reservation, restore, `prepare`): the cleanup waits for it, up to the release grace, before it releases
  the restore handle or lists the scope. New proof refusal details:
  `limits_mismatch`, `prepare_failed` (the closed list in `run.ts`).
- `execute(req, {signal, proof})` takes the held proof once (`proof_unknown`, `proof_released` after `release()`, `execute_twice`; the flag
  is set before the first await, so two calls in one tick send once). It builds the run frame from what prove reserved and held: the cli and helper names,
  a plain copy of the lease env, the repo bind at the workdir, the lease's auth mounts, the lease's volumes added to the owned
  volumes, the limits. `runChild` is raced against `limits.timeoutMs` plus the 60 s release grace and the caller's abort
  (`child_deadline`, `child_aborted`; the child call is told to stop); a throw is `child_error`, a result the codec rejects
  `child_result_invalid`, a refused child the plain `child_refused` (its code is not carried, see "T867 G3 prerequisite C"), a failed one
  `child_failed:<code>`; no child text is ever echoed. The child's created and cleaned containers are fed to the scope for every valid result, a late one included. For an
  executed result the two out files are read through `@haive/shared/fs-safe` (strict, size caps), compared with the child's
  byte count and sha256 (`out_digest_mismatch`, `out_too_large`, `out_unreadable`) and `parseOutcomeDocument`
  (`observation-outcome.ts`, the inverse of the executor's `outcomeDocument`) rebuilds the settled outcome. It checks every
  field settlement, `judge-evidence.ts` and `run.ts` read, by type and allowed value, and refuses an unknown key at the top,
  in `evidence` or in `evidence.raw`, so a malformed child document is `outcome_invalid` and never reaches settlement.
- Evidence. `outcome`, `observedCliVersion` (the first valid source among the stdout stream's
  `observedCliVersionOf` and the proof's image-bound Antigravity measurement; see "Contestant CLI
  version" above). Stdout frames are re-sliced from the child's digest-checked `raw.bin` by
  `parseOutcomeDocument`, so stderr cannot supply a stream version. Only Claude-family streams
  carry `claude_code_version`; Gemini and `codex exec` still lack a version source, while Codex
  app-server supplies `codexAppServer.binaryVersion`. Effort, prompts and delivery come from `prepared`; `provider {name, authMode, cacheTtl, chosen}` with
  `cacheTtl` from the contestant's provider (not global config) and `chosen = benchmarkPrice(priceLookup(name, benchmarkModelKey(served, requested, provider)))`
  (a failing or hanging lookup, bounded by the check deadline, prices nothing, and without `priceLookup` nothing is priced;
  production's lookup is the run runtime's approved snapshot, `pricing.chosen`); `evidenceJson` (status, exit code,
  termination, raw completeness, the two sha256 digests, the limits hash, and the optional CLI version probe evidence); `isolation` (canonical JSON: gateway network facts
  and allowlist hash, image, limits hash, helper count, mount kinds and targets, created and removed container ids; no host
  path, volume name or lease value). Since T871 the container ids are every container the scope journalled (cli, helpers,
  gateway, retrieval, private stores), from the journal snapshot taken after `work` and before the scope cleanup; removed means
  journalled `removed` or listed in the cleanup report's `removed`, so a store container the cleanup could not remove reads
  created and not removed. The member is replaced when the scope cleanup ends, so a reader awaits `release()` first, as
  `run.ts` does. Benchmark pricing goes through `benchmark/pricing.ts` (T871): `benchmarkModelKey` takes the served model, then the plan's
  requested model, then the provider's key, at every benchmark site (preflight, the contestant and judge live price,
  settlement), and `benchmarkPrice` treats a row with no positive rate in any bucket or tier as no price. When the CLI reports
  no served model, settlement records the requested model's key with the row approved for the pinned served key (the
  approval covers both keys). A task keeps `costModelKey` (served, then the CLI-reported requested model, then the provider's)
  and zero rows (`queues/cli-exec/invocation-cost.ts`), so a benchmark and a task may price one call differently by design. `finish(req, {outcome,
repoPath})` is the bounded seam for the answer, candidate, apply and verifier members; when it fails or hangs the members it
  would have filled are listed in `incomplete`.
- Release order, memoized and bounded stage by stage: wait for work the port gave up on (a child call, a finish), finish the
  lease, tear the retrieval scope down (when the unit retrieves), close the private stores, release the restore handle, then the
  scope cleans up by exact id. The order matters: `broker.finish` blocks the credential
  (`writer_alive`, needs `bench recover`) when the CLI container still holds the auth volume, and an abort hands the run to
  `release()` at once. The restore handle is released before the scope finishes on every path. `release()` returns nothing: when
  `broker.finish` answers `ok: false` (`writer_alive`, ...), the broker has logged `credential lease blocked` and persisted the
  state, and the next preflight refuses `blocked` until `bench recover --account-ref`.

Measured on Docker Desktop 29.10.1 (WSL2), local images only. A bind of a 0700 directory owned by uid 1000 is readable and
writable by the sandbox uid (`SANDBOX_UID` 1000) and denied to uid 1001; a controller running as root would need a chown to
`SANDBOX_UID` (not implemented). Bind host paths must be visible to the daemon (under the WSL home, not `/tmp`), so the controller
runs on the host or in WSL, not inside the `haive-worker` container. A fresh named volume mounted read-write at the auth target is
not writable by the sandbox uid until the broker's helper chowns it (it does, for a real lease).

Controls (synthetic data, each red on base and then green; mutations asserted applied). `benchmark-credential-register.test.ts`:
stdin-only secret, argv and env refused, modes and directory exposure, existing ref refused untouched, concurrent register,
no secret in any output. `benchmark-observation-executor.test.ts`, `benchmark-egress-endpoint.test.ts`,
`benchmark-observation-limits.test.ts`: the seal with a seeded value in raw and JSON-escaped form, the endpoint check on the
final environment, the identity hash for each limit field and the helper count, the mounts. `benchmark-observation-port.test.ts`:
stage order with the lease last, release order, a crash or failure injected at each stage ends clean with its detail code, a
never-settling acquire, finish, check, prepare, a given-up restore and an abort (fake timers; the awaited point is observed
first), exactly the helper count of names, the pins, no secret in a code, a journal or a scope file.
`benchmark-observation-execute.test.ts`: frame contents (the lease value only in `leaseEnv`), single send also under
concurrency, refusals feed the scope, deadline and abort with a late result, out-file digest, size and link refusals, evidence
members and isolation without names or paths, price choice with and without automatic updates, a failing or hanging lookup,
`finish`, a released proof refused, no price without the feed gate, and the seeded leak scan with a positive control (the broker's
error text carries the secret in the port's no-leak control). `benchmark-observation-limits.test.ts` also pins that the identity
accepts nothing the run frame codec refuses. Opt-in rows (flag, never in CI, exempt in `ci-gated-list.test.mjs`):
`benchmark-observation-exec-docker.test.ts` (`BENCHMARK_OBSERVATION_EXEC_DOCKER_TEST=1`): the real executor against the real
docker for the repo bind and the auth volume as the sandbox uid, the endpoint refusal before docker is asked for any container,
the seal leaving no out file; and a whole observation: a private Postgres and Redis in one scope, the real child process
(`observation-child-main.ts`) executing a stub CLI in a real sandbox and returning `executed`, the out files 0600 in a 0700 dir
with counts and digests equal to the frame's, a leak scan with a planted positive control over raw output, outcome document,
child stdout and stderr, journal and result frame, and the scope cleanup leaving nothing under the observation label. The row
needs the node, pgvector and redis images locally and fails, never skips, when one is absent.

Outcome cap. `execute` reads `out/outcome.json` up to `outcomeReadCap(limits.maxRawBytes, overhead)` = 6 * maxRawBytes + 1 MiB
(PR 5c-1; JSON escaping turns one raw byte into up to six); a document beyond it ends `out_too_large`.

Remaining work after PR 5c-1: verifier execution and the apply member (5c-2: the verifier member is the pinned `verifier_unwired` record until then; the member writer `verifier-member.ts` and the one-file report bind landed in 5c-2a/2b, and the verifier runs in `finish` with the plan loaded from the pack since 5c-2c, see its section); a `port` in `productionBenchDeps` (the only thing that lifts `runtime_not_wired`) built by the G3 command, which must also supply the contestant profile resolver, the six owner-built image ids (a retrieval image does not exist locally), the opened artifact store under a daemon-visible path and the price database handle, and compose the judge port ("T867 PR 7", with its `prove` stage and admission change); a cohort pin for the retrieval image; one real-pack observation under docker (the docker row injects `restoreBase`); and the Claude-family spec with a repo mount needed a task-less path for the project-settings probe, which G3-2 added: a run frame may carry `projectSettingsPolicy: 'benchmark-managed'` (set only by the observation and judge frame builders; the parser accepts no other value), and with it the Claude, Gemini and Grok probes look up no task, keep `rtkEnabled` false, replay no consent (the managed settings a no-grant replay yields), refuse a live task id, a subpath mount or a relative source, and keep every link, non-regular entry and outside-mount refusal over the restored repository. The benchmark branch ignores `CLAUDE_PROJECT_SETTINGS_PROTECTION`, `GEMINI_PROJECT_SETTINGS_PROTECTION` and `GROK_PROJECT_SETTINGS_PROTECTION` (see [Secret and git-data masking](sandbox-masking.md)), so its refusal asks for the benchmark repository to be repaired instead.

Rollback. Revert the PR: nothing migrates and no schema changes. A registry directory written by `bench credential register`
stays on disk and is read by the broker as before (remove a ref by deleting its entry and its `secrets/<ref>.json`). Docker objects
a failed run leaves carry `haive.benchmark.owner` and a `bench_<20 hex>` install label and are removed by exact journal id
(`bench recover`), never by filter; a credential left blocked is cleared by `bench recover --account-ref`.

## T867 PR 6: retrieval container and image target

The retrieval service as an owned container, its store and the delivery of its url and token, as worker code in `packages/worker/src/benchmark/`. Composed into no run: `bench run` still refuses `runtime_not_wired`, no `retrieval_unwired` preflight code exists (`benchmark-observation-leaves.test.ts` pins its absence) and nothing here takes a lease or makes a model, provider or embedding call. A later wiring PR (5c) calls these from `prove` and `execute`.

Image target. `docker/benchmark-retrieval/Dockerfile` is `FROM ${NODE_IMAGE}` (no default: an unpinned build cannot happen), `RUN mkdir -p /app && chmod 0755 /app`, then `COPY --chown=0:0 --chmod=0444 retrieval.mjs /app/retrieval.mjs`, `USER 65534:65534`, `ENTRYPOINT ["node","/app/retrieval.mjs"]`. `scripts/build-benchmark-retrieval.mjs` bundles `retrieval-main.ts` with vite SSR (`noExternal`: one file, node builtins only; a value import of `payloads.ts` would pull dockerode in through `toolchain-probe.js`, so `retrieval-config.ts` keeps a type-only import), checks that `BENCHMARK_RETRIEVAL_BASE_IMAGE` (`<name>@sha256:<64 hex>` or `sha256:<64 hex>`) is present locally, builds with `--pull=false --network none`, tags the new image `haive-benchmark-retrieval:<the id's 64 hex>` as well as `haive-benchmark-retrieval:build`, and prints the `sha256:<64 hex>` image id (one line on stdout; a failed tag exits 1 and prints nothing). The id is what `buildRetrievalScope` takes; the owner builds it by hand.

Why the `/app` step and the id tag (G3 prereq D, measured 2026-12-20). `COPY --chmod=0444` into a directory that does not exist creates `/app` with the same 0444 mode, so uid 65534 cannot traverse it: the service never starts, readiness fails and the production proof refuses `store_unreachable` (G3 runs 1 and 2). The id tag exists because on Docker Desktop's containerd image store, building `haive-benchmark-retrieval:build` again drops the image the tag pointed at when nothing else references it, and rebuilds are not bit-reproducible (two builds of the same source got different ids): G3 run 3 lost its pinned retrieval image mid-run that way. With the id tag, every built id stays until an operator removes it. Remove an old one by its tag, `docker image rm haive-benchmark-retrieval:<64 hex>` (plus `:build` if it still points there), which untags and deletes only when no tag is left; never by id with `-f`, and never touch an image that a run document or an operator's pin tag still references. PR 6 never built or ran the real image: the entry is covered as a real process from the bundled output by `benchmark-retrieval-entry.test.ts`, and the rest of the scope against the fake docker and, with an alpine stand-in, against the local docker (below).

Entry. `retrieval-main.ts` runs `runRetrieval(process.env, argv)`. The six env names (`RETRIEVAL_ENV`: store url without password, store password, signing key, task id, repository id, settings JSON) are validated by `readRetrievalConfig` (`lexicalOnly` must be true, key at least 32 characters); a bad config exits 2 with `{"code"}` only on stderr. Serve mode binds `0.0.0.0:8080` and prints one `listening` line. `--ready` mints its own token from the same env and POSTs a canary search to 127.0.0.1: exit 0 iff the answer is 200 with a `hits` array through the real store and read-only role, so the scope's readiness probe carries no secret in argv or env.

Store. `provisionRetrievalStore` (`retrieval-store.ts`) creates `bench_rag_<20 hex>` and the login role `bench_rag_ro_<20 hex>` (`privateRagNames`, the same 20 hex as the core names) inside the observation's private Postgres, in this order: names and endpoint checked, `CREATE ROLE` (`LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 20`, generated password), `CREATE DATABASE` owned by the admin (never by the role), `REVOKE ALL ON DATABASE ... FROM PUBLIC`, `GRANT CONNECT`, flag and membership checks, `assertNoSiblingConnect` (extracted from `provisionPrivateDatabase`, unchanged behaviour), a check that no other login role can connect, the restore through an admin connection to the new database, and only then `GRANT USAGE ON SCHEMA public` and `GRANT SELECT ON ai_rag_embeddings`, followed by `REVOKE EXECUTE ... FROM PUBLIC` on the large-object creators PostgreSQL leaves open to every role (`lo_create(oid)`, `lo_creat(int4)`, `lo_from_bytea(oid, bytea)`; `LARGE_OBJECT_CREATORS`), so the role cannot fill the scratch database. `lo_put`, `lowrite`, `lo_open` and `lo_unlink` need an existing object the role neither owns nor holds a grant on; `lo_import` and `lo_export` are not PUBLIC-executable. The role is then verified as itself (`verifyRetrievalStoreRole`): current and session user, not superuser, no CONNECT elsewhere, SELECT only, and no INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, schema CREATE, database CREATE, TEMPORARY or EXECUTE on a large-object creator. A failure is a `RetrievalStoreError` (`store_provision_failed`, `store_restore_failed`, `store_role_unsafe`, `store_not_read_only`; message is the code; `proofDetail = 'store_unreachable'`). The database and role are not journalled, like the core ones: the container id is the record, `cleanupJournalled` settles only containers, networks and volumes, and a journalled database or role would keep a recovered scope unverified. `assertJournalOurs` is therefore unchanged and a journal naming a `bench_rag_*` database or role is refused. `RetrievalStore.storeUrl(address)` has no password; the password travels only in the container's env.

Scope. `buildRetrievalScope` (`retrieval-scope.ts`, on `ownedCall`) refuses before any docker call unless the image is a `sha256:<64 hex>` id, the proven egress scope's `NO_PROXY` and `no_proxy` both list `RETRIEVAL_ALIAS` (`bench-rag`) as an exact entry (PR 5c is to pass `extraNoProxy: [RETRIEVAL_ALIAS]` to `buildEgressScope`; an owned egress run refuses run-level NO_PROXY hosts), the ids are docker ids and the task id is non-empty. Then: image inspect equals the pin; `provision()` in a tracked stage; the store network S (`createOwnedNetwork(..., 'rag-store', {inhibitHostAddress: true})`, internal); the container `<installId>-retrieval-<32 hex>` created `--pull never` on the observation network N with `--network-alias bench-rag`, `--read-only --user 65534:65534 --cap-drop ALL no-new-privileges --memory 512m --cpus 1 --pids-limit 128`, tmpfs `/tmp`, IPv6 off, one 1 MiB log file, no `-p`, no volume; the six env values only in the docker call's `env` (`-e NAME` in argv). The journal names the container before `create` and its id after. S gets the retrieval container and, with `--alias bench-rag-db`, the private Postgres (which keeps its own default-bridge leg and its single 127.0.0.1 binding); then `start` and readiness (`exec <id> node /app/retrieval.mjs --ready`, 30 s, 250 ms poll, every probe and sleep raced against the deadline, a stopped container fails at once). The proof is read back from docker: S is internal, `inhibit_ipv4`, IPv6 off, labelled, with exactly the retrieval container and the Postgres as members; the container has the pinned image id, the user, a read-only root, `ALL` dropped, no privilege, no port or bind, only tmpfs mounts, exactly the networks N and S, the alias on N, and the Postgres carries the store alias on S. `scope.inspect` is the read-back with `Config.Env` removed. A failure is a `RetrievalScopeFailure` (code, `proofDetail`, cleanup result; message is the code): `retrieval_image_missing`, `retrieval_image_unpinned`, `retrieval_proxy_env`, `retrieval_store_failed`, `retrieval_network_failed`, `retrieval_create_failed`, `retrieval_connect_failed`, `retrieval_start_failed`, `retrieval_unready`, `retrieval_not_isolated`, `retrieval_member_set`, `retrieval_deadline`. `scope.delivery(ttlSeconds)` mints the token from a key the scope never returns. `scope.teardown()` runs once: it waits for calls the race gave up on (`ownedCall.settled()`, at most `detachMs`, 30 s), detaches the Postgres from S (`network disconnect --force`, bounded, result ignored: docker will not remove a network that still has an endpoint and the Postgres has its own lifetime), then removes exactly its own container and network by id. It never touches the Postgres container or N. A scope with a limit it cannot reach (a corpus whose restore takes longer than the 120 s call total) must raise `limits.totalMs`.

Delivery. `withRetrievalDelivery(frozen, {url, token}, {cli, ragEnabled, lspAvailable})` (`retrieval-delivery.ts`) is pure: it returns a copy of the frozen CLI spec with the production MCP helpers' output added (`buildDefaultMcpServers` with only the `haive-rag` entry, `buildMcpConfigForCli`): for the claude family `--mcp-config /haive/mcp.json --strict-mcp-config` appended to `args`, for antigravity no argument; in both cases the mcp config file (`/haive/mcp.json`, or agy's `/home/node/.gemini/config/mcp_config.json`) plus `RAG_MCP_SERVER_JS` at `RAG_MCP_SERVER_PATH` appended to `configFiles`. The frozen spec is never written, so `deliveryHash(plan)` (the cohort's delivery identity) is the same before and after; the url and token exist only inside the copy's mcp config file content. PR 5c is to call it in `execute` and put the copy in the child's `RunFrame.spec`; `observation-executor.ts` is untouched. A refusal is a `RetrievalDeliveryRefusal` (message is the code): `delivery_rag_disabled` (the frozen decision has rag off), `delivery_invalid` (url not a plain `http:` url without userinfo, query or fragment; token empty or over 4096 characters), `delivery_unsupported` (any cli whose MCP delivery is not a bind with command-line args, except antigravity, whose bind has no args because agy finds `~/.gemini/config/mcp_config.json` by itself; codex and gemini are refused), `delivery_conflict` (the frozen args already carry `--mcp-config` or `--strict-mcp-config` in any spelling, or a frozen config file already sits at the cli's config path or at `RAG_MCP_SERVER_PATH`). agy writes its project state under `~/.gemini/config`, so a mount-created root-owned directory there kills every run (`install-metadata.ts`); the bound file needs an agent image that already holds that directory owned by node, as composed antigravity images do (`cli-versions/codegen.ts`). No benchmark check enforces it: confirm it on the captured agent image before a first agy run (`stat -c %U /home/node/.gemini/config` prints `node`; MEASURED 2027-01-01 on the agy 1.5.32 image `sha256:3a0c3358…`: node, 755).

Recovery. The new objects are an ordinary container and an ordinary network in the journal, so `bench recover` removes them by exact id with the containers first; a Postgres still attached to S goes with its own entry. A teardown that waits for a call the race gave up on (a call that never settles) ends at its own deadline and reports what it could not remove as unverified, never as removed; the objects stay recoverable from the journal. This is the PR 4a rule (`teardownEntries` lists only after the given-up calls settle, so a late `create` cannot land after a removal and leave an object the journal calls removed); the real docker port kills the CLI at its command timeout, so only a stuck kill leaves it in play.

Measured on Docker Desktop (WSL2), local images only (`alpine:3` as the stand-in service, `pgvector/pgvector:pg18`), by the opt-in row `benchmark-retrieval-docker.test.ts` (`BENCHMARK_RETRIEVAL_DOCKER_TEST=1`; an enabled run without the images fails, it never skips):

- On an `--internal` network with `inhibit_ipv4`, the alias `bench-rag` resolves (`nslookup` exit 0) and a peer reaches the stand-in on 8080 through it (`wget` body ok, `nc -w 3` exit 0). The short container name resolves too; a name over 63 characters never does, so the url uses the alias.
- Store network S: a container on S resolves `bench-rag-db` (the Postgres joined with `--alias`) and connects on 5432 (`nc -w 3` and `nc -z` exit 0). A peer on N only gets no answer for `bench-rag-db` (nslookup exit 1) and cannot connect to the Postgres's S address (exit 1). A peer on S only cannot resolve `bench-rag`. S is `Internal`, has `inhibit_ipv4`, and its members are exactly the stand-in and the Postgres; the Postgres keeps one `127.0.0.1` binding.
- `docker network rm S` fails while any endpoint is attached (`active endpoints` in the error) and succeeds once every member is disconnected with `--force`; the Postgres keeps running and answers `SELECT 1` through its published port.
- The real `buildRetrievalScope` with the stand-in: `scope.inspect` equals a direct `docker inspect` (user 65534:65534, read-only root, `CapDrop` ALL, networks exactly N and S, alias on N); a peer on N reaches `scope.url`; the docker argv holds neither the signing key nor the store password; `teardown()` is `verified-absent`, the retrieval container and S are gone by id, the Postgres container and N remain and the Postgres is no longer on S; a proxy env without the alias is refused before any docker call.
- The real image (G3 prereq D): the real-image row of `benchmark-retrieval-docker.test.ts` runs the image's own entrypoint as its declared user under the production hardening flags, waits for the `listening` event and checks uid 65534, `/app` 0755 and the file 0444 (red on the pre-fix Dockerfile: the container exits). `benchmark-production-port-docker.test.ts` has a retrieval-ON row (opt-in on `BENCHMARK_RETRIEVAL_IMAGE_ID`; `BENCHMARK_DOCKER_ARTIFACT_PARENT` moves its artifact dir off `$HOME`) that runs the production `prove` with a real retrieval container and `--ready` through `docker exec`, then checks release leaves nothing labelled (red on the pre-fix image: `result.ok` false). The row's hardening flags are a copy of `HARDENING` in `retrieval-scope.ts`: change both together. A static control in `scripts/test/build-benchmark-retrieval.test.mjs` pins the `/app` step before the COPY, in CI without docker.
- Not measured: a restore of a real corpus against the 120 s call total.

Controls (synthetic data only, lexical store; each red on the base first, then green; the evidence files sit beside the PR notes):

- Fake-docker contract: `benchmark-retrieval-scope.test.ts` ('builds the container on N by alias and S with the exact argv, and keeps secrets out of it', refusals, deadline and readiness, teardown groups).
- Store role read-only and the token required: `benchmark-retrieval-store.test.ts` and, on a real Postgres, the gated 'provisioned retrieval store' case in `benchmark-retrieval-db.test.ts` (write refusals with 42501, 401 for no or a wrong token, `stats().denied`).
- Crash at each create point and recovery by exact id, never-settling calls, late completion, teardown contract, secrets in failures: `benchmark-retrieval-scope-harness.test.ts` (classes A to E, with decoys and negative controls).
- The frozen `deliveryHash` unchanged by the url and token delivery: `benchmark-retrieval-delivery.test.ts` ('delivery hash').
- Local docker: `benchmark-retrieval-docker.test.ts` (opt-in, exempt in `scripts/test/ci-gated-list.test.mjs`).
- Mutations killed: teardown order, intent after create, recover by name, remove before detach, immediate settle, in-place args, token in env, dropped conflict, rag-disabled and userinfo checks, grant ALL on the store role (real Postgres).

PR 5c needs: `extraNoProxy: [RETRIEVAL_ALIAS]` on `buildEgressScope`; the owner-built retrieval image id in the observation identity and evidence (like the gateway image id); in `prove`, `buildRetrievalScope` after the egress scope and the private Postgres with `provision` built from `openSqlRunner(pg.adminUrl)`, `ragConnectionOpener(pg.adminUrl)` and `provisionRetrievalStore` (`disposableServer: true`), a `ttlSeconds` for `delivery` that outlasts the step limit, `scope.teardown()` in the success path; in `execute`, `withRetrievalDelivery` on a copy of the frozen spec for the `RunFrame`.

Rollback. Revert the PR commits: nothing migrates, no schema changes, and the new Docker objects a failed run leaves carry the owner labels and the `bench_<20 hex>` install label and are removed by exact journal id (`bench recover`), never by filter.

## T867 PR 7: judge port

The production `JudgePort`: `createJudgePort(options)` in `judge-port.ts`. Its only importer is `production-judge-port.ts` (G3-4), whose `createProductionJudgePort` is called only by the G3-5 run runtime (`run-runtime.ts`, `judgePort(experimentId)`), which `bench run` opens since G3-6a and whose `judgePort` the G3-6b judged chain calls; `productionBenchDeps()` carries no judge key (all pinned in `benchmark-judge-port-pins.test.ts`, next to the existing `bench-commands` pin). The port reuses the 5a and 5b machinery and adds two things to it: the judge profile's egress pin and a repo-less sandbox.

Options. `artifactRoot`, `liveInstallId`, `experimentId` (one port serves one experiment: `JudgeExecRequest` carries the judge observation id and slot but no experiment id, and the owner identity needs both), `docker`, `broker` (only `check`, `acquire`, `finish`), `gatewayImageId`, `probe`, `sandbox: { caps, tmpfsBytes }`, optional `callLimits`, `outcomeMaxBytes` (default `JUDGE_OUTCOME_MAX_BYTES`, 1 MiB), `timeouts`, `startStores` and `runChild`. `runChild` is the observation port's seam (`ObservationPortOptions['runChild']`: frame plus `signal`, `scopeDir`, the run window `deadlineMs`, `readyMs`, `cleanupMs`, `home`, `identity` and the child's `stores`). A port without `runChild` refuses `execute` with `execute_unwired`, and one without `startStores` with `stores_unwired`, both before any effect; `prove` reports either as `prepare_failed` (a wiring omission, not a store failure). `JUDGE_PORT_TIMEOUTS` (check 10 s, prove 300 s, lease 120 s, release 60 s, hold 300 s, and the child's `childReadyMs` 600 s and `childCleanupMs` 30 s taken from `OBSERVATION_PORT_TIMEOUTS`) is volatile tuning pinned by one test.

Production launcher (G3-4). `buildProductionJudgeOptions(input)` (`production-judge-port.ts`) takes the port options without `runChild` and `startStores` plus `images: { postgres, redis }` (each an image id, else `ProductionJudgePortRefusal('image_id_invalid', role)`), and sets both after the caller's options, so a caller cannot replace them: `startStores` is `startObservationStores` with those images, `runChild` is the contestant's own `createChildRunner` (one launcher, one executor, one stdin frame protocol). The judge's private Postgres and Redis start inside the proof, after the frame self-check and before the lease, on their own published loopback ports, never on the sandbox network or in its mounts; their URLs reach only the child (its env and stdin launch line), never the judge CLI's argv, env or files, and the lease still travels only in the stdin run frame. Every exit after a start closes the stores once, bounded by `releaseMs` (a start that outlives its stage is closed when it settles). The outer child deadline is `childReadyMs + deadlineMs + childCleanupMs`; the run window inside the child stays `limits.timeoutMs + releaseMs`. Only the judge sandbox container counts toward the single-call fact; a store container whose removal is unverified fails the evidence as a cleanup leak, not as `not_single_call`. The isolation facts in the judge evidence (mounts, steering, MCP inventory, scratch, config digest) are still derived from the guarded frame and spec rather than measured at container start.

The egress pin. `judgeEgressHash(transport, gatewayImageId)` is the one production path of `JudgeProfile.egressHash`: `allowlistIdentity(egressProfile(transport), gatewayImageId).hash`. Preflight and execute both require the profile to carry it and to equal that value (`egress_pin_mismatch`); execute additionally compares the allowlist hash of the PROVEN gateway fact with the pin right after the proof and before any resource is built (`egress_mismatch`). `buildOwnedSandboxResources` makes the same comparison later, after its volumes exist, so the early check is what keeps a mismatching gateway from costing any sandbox resource. The profile's `configSha256` is `judgeConfigSha256(spec, promptSha256)`: the canonical digest of `command`, `args` without the delivered prompt, `env`, `outputFormat`, `autoCompactLever`, `claudeFamily` and `transportPolicy`. It is independent of which prompt was delivered and of argv versus stdin delivery.

Preflight. Never a model call, never a write. In order: `transport_unknown`, `adapter_unsupported` (the adapter must be the transport's own adapter, must have a broker spec and must be env-only: a file based lease is refused), `egress_pin_mismatch`, `image_unavailable` (`docker image inspect <id> --format {{.Id}}` of the profile image and of the gateway image; the exit code and an exact id equality decide, never the words), then `CredentialBroker.check(credentialRef)`: a `BrokerRefusal` code passes through exactly, anything else is `credentials_unavailable`. Every call is bounded by `checkMs` and a given-up call is absorbed.

Execute. Refusals before any effect, all `JudgePortRefusal` (the code is the whole message): `execute_unwired`, `stores_unwired`, `aborted`, the preflight codes, `limits_mismatch` (request limits must be the profile limits), `prompt_not_delivered` (exactly one carrier of `promptSha256`: one argv element, or stdin and no argv element), every `assertJudgeSpec` code (`policy_unstamped`, `steering_present`, `mcp_not_empty`, `tools_not_off`, `secret_in_spec` and the rest), `identity_invalid`, `store_unreachable`. Then, inside one observation scope (owner identity from `experimentId` and the judge observation id): reserve the cli container name only (no helper), `provenEgressScope`, the pin comparison, `buildOwnedSandboxResources` with `bindless: true`, a measured `image inspect` of the profile image, a pure self-check of the frame (no `repo`, no helper names, exactly one owned network, no `repos` bind root, the spec object passed verbatim), and only then THE LEASE: one `broker.acquire` bounded by `leaseMs`, taken last, so a refusal at any earlier stage never touches a credential. The abort stays armed while the acquire is pending; an acquire that was given up on is tracked and finished when it settles. After the lease only pure frame assembly (`leaseEnv` a plain copy of the delivery env, `authMounts` and owned volumes from the lease, every mount source must be an owned lease volume) and `encodeRunFrame` run before the one send.

The single send. `runChild` is called exactly once, in a straight line: never in a loop, a catch clause or a callback (pinned on the source AST, with synthetic controls, and at run time for every child outcome). It is raced against `childReadyMs + timeoutMs + releaseMs + childCleanupMs` and the abort (`child_deadline`, `child_aborted`, `child_error`); a result that is not a frame, or that lists more than the one reserved cli container (or one under another name), is `child_result_invalid` (a container the scope never reserved would never be journalled or cleaned); `child_<status>:<code>` carries only a plain token (`[a-z0-9_.-]{1,64}`). The child's `created` ids feed the scope even for a refused or failed run. `raw.bin` and `outcome.json` are read through `readFileNoFollow` with the profile output cap and `outcomeMaxBytes`, and checked against the frame's byte count and sha256 (`out_too_large`, `out_unreadable`, `out_digest_mismatch`) before `parseOutcomeDocument` (`outcome_invalid`).

Teardown, on every exit path after the first stage: wait (bounded by `releaseMs`) for work the port gave up on, read the created set, `broker.finish(lease)` exactly once (bounded by `releaseMs`; a throw or hang is "not verified"), then the scope removes what it journalled by exact id with each docker command bounded. A teardown owns only the entries its own scope journalled. Lease volumes count as removed only when the finish returned `ok: true`: a finish that returned not ok (retained volumes or none listed), threw, hung or returned a malformed result leaves every lease volume created and not removed, which excludes the call at settlement (`verifyJudgeCleanup`). The teardown runs in the port's own `finally` (T871): a throw while settling given-up work or reading the created set becomes `store_unreachable` and never skips the lease finish or the stores close. A refusal after a lease finish that was not verified carries `cleanupCode: 'lease_finish_unverified'`, and one after a scratch removal that was not verified (or a run that never produced a result) `cleanupCode: 'recover_required'`, which wins, since `bench recover` covers both; prove's `proof_refused`, the judged chain's `JudgeChainRefusal` and the CLI refusal line carry the code, never a message. A refusal admission swallows after the stamp, and a proof released unused, drop it; the next preflight then refuses `blocked` until recovery.

Evidence. `observedCliVersionOf` (`observed-cli-version.ts`, shared with the contestant path), given the stdout frames only, reads `claude_code_version` of the first `system`/`init` stream-json line (at most 64 characters of `[0-9A-Za-z._+-]`, else null); `effortDecision` and `provider.chosen` are null (the effort was validated when the spec was built; the port prices nothing), `provider.name` is the adapter, `authMode` the broker spec's, `cacheTtl` `5m`. The isolation facts:

- MEASURED: `network` is the proof's own `JudgeGatewayNetwork` fact, unmodified; `image.id` is docker's id of the pinned reference at proof time (an exact-id inspect compared for equality, not an inspect of the container; the child creates the container from that exact id with pull never, so it cannot resolve to another image); `created` and `removed` come from the scope journal and the cleanup report by exact id, the cli container id from the child's `created` entry (a gateway or other container is listed only when it was created and not verified removed, which excludes the call: `not_single_call`).
- DERIVED from the guarded frame, not measured: `mounts` (the lease volumes read-write, the npm cache read-only), `steering` (all false), `mcp.configured` (empty), `delivered.promptSha256`, `image.configSha256` and `scratch`. The container is created inside the child and removed by its supervisor, so it cannot be inspected afterwards; plumbing the awaited `beforeStart` inspect hook through `runInSandbox` is the way to measure these and belongs with the production launcher. Measured on Docker Desktop for the pinned claude image: `/haive/workdir` is empty, `$HOME` holds only image-baked dotfiles, `~/.claude` is an empty directory and the image declares no volumes, which is what `scratch.empty` rests on (the lease homes are fresh volumes).

Shared parts and where they live. `within` and `settleWithin` moved verbatim to `bounded-wait.ts` (both ports import them; the observation port keeps its own `execute`, constants, `deferred` and the lease acquire unchanged). `resourcesProofDetail` (the sandbox-resources failure to proof-detail mapping) moved to `observation-resources.ts`, next to the codes it maps. `buildOwnedSandboxResources` gained `bindless` (default off, behaviour unchanged): a plain wrappers volume, no bind-backed directory and no `repos` root, for a run that has no repository.

Proof before the stamp (G3-3). `JudgePort.prove` is optional and mirrors `ObservationPort.prove`. Admission calls it after the reservation, the `after_reserve` hook and the first abort check, before the stamp. The production port runs the old pre-send stages there (scratch, container reservation, egress proof and pin, owned resources, image inspection, frame self-check, the lease last) and hands back an opaque proof bound to the request; a refusal returns `proof_refused` with a `PROOF_REFUSAL_DETAILS` code (anything else is `prepare_failed`, never a message) and leaves the row reserved and unstamped, so the next admission resumes it. Everything between a successful proof and the end of `execute` sits in one `finally` that releases the proof (bounded by `releaseMs`, memoized, never rejects): a late abort, a lost claim, an already finalized row, a closed experiment or any store error tears the scope down and finishes the lease without a send. After the stamp `execute` consumes the proof (no second proof or acquire; `proof_unknown`, `proof_released`, `proof_consumed`, `proof_mismatch` refuse); the child runs only after that hand-off, so the stamp stays the only way to a send. An unused proof's hold expires after `holdMs` (5 minutes, longer than a slow stamp); a stamp that lands after the expiry settles `unknown` with nothing sent. A port without `prove` keeps the old order. `bench recover` also walks the judge observations: it settles stamped, unfinalized ones `unknown` (never re-dispatching), with `--cancel` releases unsent ones `cancelled {0,0}`, recovers each judge observation's scope by its exact identity, and recovers the judge credential with `--judge-account-ref <id>` (same checks as `--account-ref`; each ref gets its own `resources` line with its `role`, and the first line also covers every run and judge scope, whichever ref it carries). An experiment with judge slots recovered without `--judge-account-ref` reports the judge credential `{status: "not_recovered", code: "judge_account_ref_missing"}` under `judges` (exit code unchanged). Without a cutoff the "no live controller" rule is the operator's, and a recover beside a live judge call settles it `unknown`. `--stamped-before <UTC datetime>` (T871; `z.iso.datetime()`: a `Z` time with seconds, any fraction, offsets and local times refused) passes one cutoff to `recoverExperiment` or `cancelExperiment` and to `recoverJudgeObservations`: a contestant or judge row whose `dispatched_at` (the database's `clock_timestamp()`) is at or after it is listed under `live` and left untouched; an older stamped row is settled `unknown` as before. The cutoff is the operator's assertion that nothing stamped before it is still running, so a call that started before it and is still in flight is settled `unknown`. Under a cutoff the artifact root's own recovery, every scope and every credential are deferred, since a reserved row may stamp after the snapshot and a cutoff cannot authorize reclaiming its scope or credential: the first line carries `resourcesDeferred: true`, no `resources` line follows, and the exit code is 3 whenever a row is live or anything is deferred (always, in production, which wires `recoverResources`). A later recover without a cutoff, once no controller is live, reclaims them. No access-log summary is read after the call.

## T867 PR 5c-1: production composition of the observation port

`createProductionObservationPort(input, deps?)` (`production-observation-port.ts`) builds a complete `ObservationPortOptions` out of production implementations and returns the port. Its only caller is the G3-5 run runtime (`run-runtime.ts`, see "T867 G3-5"), which passes the runtime's pricing handle; `bench run` opens that runtime since G3-6a. `benchmark-production-observation-port.test.ts` pins both facts (an AST scan finds no other worker file naming the factory or `buildProductionOptions`, and the deps keys are asserted), and the P8 import scan in `benchmark-observation-port.test.ts` allows exactly this one runtime importer of `observation-port.ts` (type-only imports are ignored). The G3 command is the factory's only intended caller. Verifier execution (5c-2) is not here; the judge port is "T867 PR 7".

Input. `{artifacts, store, registryDir, transport, images, limits, contestant, pricing, env?}` (`pricing` is the run runtime's handle; the evidence price is `pricing.chosen`, see "T867 G3-5"). `artifacts` is the caller's already open `ArtifactStore` (its `root` is the port's artifact root and a Docker bind source, so it must be a path the daemon sees: a directory under the WSL home on Docker Desktop, `/tmp` does not work; the factory applies no path heuristic). `images` holds six owner-given ids, each `sha256:<64 lowercase hex>`: `gateway`, `sandbox`, `retrieval`, `helper` (the broker's source-volume helper), `postgres`, `redis`. `contestant(req)` returns the `ContestantProfile` (provider, effort level, transport policy, cache TTL, steering) the production prepare cannot derive from the frozen run.

Refusals. `ProductionPortRefusal` has a fixed closed code set, the code is the message and `detail` is only a key name or a resource refusal code, never a value. Order: (1) `artifact_root_invalid`, `registry_dir_invalid` (not absolute, or `/`); (2) `image_id_invalid` (detail: the key), `transport_unknown`, `limits_invalid`, `install_id_invalid` (a malformed `HAIVE_INSTALL_ID`; the value is never echoed); (3) `docker_unavailable` from `productionDockerPort` (a `DOCKER_CONTEXT`, `DOCKER_HOST` or `DOCKER_CONFIG` refuses before any spawn; a `docker context show` other than `default` refuses); (4) `image_missing` (detail: the key) when `docker image inspect --format {{.Id}} <id>` fails, times out or prints another id; (5) `prices_unavailable` without a `pricing` handle; (6) assembly. Steps 1 and 2 come before any docker call. The `CredentialBroker` is built only after every image is present.

Pack loader. `createPackLoader({store, artifacts})` reads the pack the experiment pins: `store.getPack(packId, inputHash, keyHash)`, then `readPackDirectory` on `artifacts.packLocation(row.artifactRef)`. Any failure is `pack_unavailable`; a stored manifest whose canonical JSON differs from the read one is `pack_mismatch` (the comparison `replay.ts` and `run.ts` make). `PackLoadError`'s message is the code, never a path or a cause's text.

Probe. `ObservationPortOptions.probe` is optional and `probeImageId` is new. A given `probe` is used unchanged (tests). Without it `prove` builds `dockerProbeRunner` on the scope's own journal and container reservations from `probeImageId`, which the factory sets to the SANDBOX image (the probe script needs bash, getent and timeout). `createObservationPort` throws `probe_unwired` when neither is given.

Stores. `startStores` is always supplied by the factory, retrieval or not: `startObservationStores` (`observation-stores-production.ts`) starts a private Postgres (provisioned, migrated, no journal row of its own, `disposableServer`) and a private Redis through the scope's journal, with 127.0.0.1:5432 and :6379 forbidden to the child. Its errors are `ObservationStoresError` with the codes `stores_aborted`, `stores_failed`, `stores_closed`. `close()` is idempotent and bounded (`STORES_CLOSE_MS`). The port starts the stores after the egress proof and closes them after the retrieval teardown and before the restore release.

Child. `createChildRunner({liveInstallId})` (`observation-child-runner.ts`) launches `observation-child` (the `.ts` under tsx in dev and tests, the built `.js` otherwise) as a host child on the private stores' urls and endpoints. The lease reaches it only in the stdin `run` frame; its env and launch line never carry it. The child gets three budgets: startup (`childReadyMs`, 600 s), the run window (`deadlineMs` = `timeoutMs + releaseMs`, which starts when the child is ready, through `isolated-runtime.ts` `runWindowMs`, so a slow start never shortens it) and cleanup (`childCleanupMs`, 30 s); a child that never becomes ready ends `child_ready_timeout`. The port's outer race (`child_deadline`) and the retrieval token cover startup + run + cleanup. `child.stop()` always runs; it waits `killGraceMs`, so a `runChild` rejection lands at the end of its span plus the grace.

Contestant. `createContestant({loadPack, contestant, ...})` (`contestant-composition.ts`) gives `prepare` and `finish`. Prepare builds the spec from the frozen run (plan spec without `cwd`; delivery is the canonical JSON of that spec), refuses with a closed code set (`CONTESTANT_REFUSAL_CODES`: prompt, model, CLI version and effort mismatches, `plan_not_cli`, `retrieval_material_invalid` and others) and, for a unit that retrieves, derives the `RetrievalMaterial` from the frozen read set (`ragMcpWired(reads.runtime.ragMode ?? CAPTURE_RAG_MODE)`, the corpus settings and the unit's decoded snapshot, `lspAvailable` from `reads.runtime.lsp`; a missing, absent or
misshapen snapshot object is `retrieval_material_invalid`). For an `isolated-once` unit it snapshots the repository tree before the run and returns it on the prepared value, which the port hands back to `finish` (no state outlives the observation). After prepare, and before any docker object, the port refuses `prepare_failed` when the prepared spec's transport is not the selected one (`codex-app-server` versus `codex-exec`, the one pair that shares an adapter). `finish` returns the answer (the outcome's raw output), and for `isolated-once` units a candidate (base, result, blobs of the files whose path, hash or mode changed) plus, without a verification value, the pinned `VERIFIER_UNWIRED_RECORD` published `complete: false`, so replay refuses to grade a run whose verifier never ran (the wired path and its six refusal codes are in the 5c-2c section). `finishMs` (900 s, volatile) bounds `finish` and `verifyMs` (600 s, volatile) the verification inside it; a failed or late finish publishes the answer, parse, apply, verifier and verifier-evidence members incomplete.

Retrieval wiring. Retrieval is on exactly when prepare returns material; the port refuses `prepare_failed` when that differs from `cohort.retrieval.snapshotHash !== null`. A dry `withRetrievalDelivery` with a placeholder token runs after prepare, before any docker object (a CLI other than the claude family and antigravity fails there with retrieval on). `buildRetrievalScope` runs on the proven network after the stores; the port then checks that the network's members are exactly the gateway and the retrieval container (`member_set_mismatch`). The real token is minted in `execute` (`retrieval.delivery(ttl)`, ttl = the child's whole span in seconds + 300) and applied to a copy of the spec for the frame only; the published delivery member keeps the frozen bytes. The isolation member and the evidence carry the retrieval image id only when retrieval is on. Release order: retrieval teardown, stores close, restore release, scope cleanup. The cohort has no retrieval image pin (gap for G3). The executor's output seal covers only the lease env, so the retrieval token (minted for the deadline plus 300 s, valid only on the observation's private network and torn down with it) is not matched in published output (T860).

Connected fixes in this PR. The outcome document read is capped at `6 * maxRawBytes + 1 MiB` (`outcomeReadCap`; JSON escaping turns one raw byte into up to six; the overhead is injectable through `readLimits`); the lease wait checks the stop signal once more right before the acquire (`lease_unavailable`); the given-up out file read is tracked in the in-flight set so the scope cleanup waits for it; `finish` has its own bound `finishMs` instead of the release bound; the run controller computes `durationMs` and `endedAt` before the release.

Docker row. `benchmark-production-port-docker.test.ts` (opt-in, `BENCHMARK_PRODUCTION_PORT_DOCKER_TEST=1`, local images only, an enabled run without them fails, registered in both lists of `ci-gated-list.test.mjs`) runs one whole `runSlot` through `createProductionObservationPort` with a stub CLI on the gemini transport (a random env-delivered value, no real credential), retrieval off (no retrieval image exists locally; the stand-in id is only validated and inspected), the real private Postgres and Redis, the real host child and a caller-injected `restoreBase` (the production default needs a pack with a real git bundle; `benchmark-pack-restore.test.ts` covers it). The production port labels every object with owner `bench` and install `bench_<20 hex of the run id>`, so the row proves isolation with read-only label listings (containers, networks, volumes), which must be empty after a finished run and after a run cut at its deadline.

MEASURED on Docker Desktop (server 29.10.1, WSL2, context `default`): `productionDockerPort` accepts the `default` context. `prove` takes about 9 s end to end (gateway start, probe, private Postgres with migrations, Redis). While the sandbox runs, the internal `egress-in` network holds exactly two members, the gateway and the sandbox, and the `egress-up` network only the gateway (the one member on both); the retrieval container is absent. The gateway, the probe and the sandbox are all named `<install>-cli-<uuid>`, and the probe runs from the sandbox image, so a role cannot be read from a name or an image: the row identifies the sandbox by the stub's marker in its argv. The sandbox runs as uid 1000 in `/haive/workdir`, reads a 0600 file in the 0700 repository bind and writes through it. Artifact and registry directories under the WSL home work as bind sources. A stub that exits 0 but reports no token usage or served model settles `failed` with the exclusion `environment_unverifiable`. The bundle holds the answer, delivery, evidence, isolation, prompt, mutation manifest and blob members complete and the verifier member incomplete. The secret value is in no artifact file and in no argv or env the controller process spawned; the child's own docker calls are not visible to the controller's spawn recorder. A run cut at its limit is `timed_out` and leaves no labelled object.

## T867 PR 5c-2c: the verifier inside `finish`

The verifier of an `isolated-once` unit runs inside `contestant.finish`, on the observation's own scope, with its plan loaded
from the pack. It is opt-in: `ProductionPortInput.verification = { vendorDir }` (an absolute path; a relative one is
`verification_dir_invalid`) becomes `ContestantDeps.verification = { vendorDir, docker, restoreBase? }`. Without it, or for a
unit that does not edit the repository, nothing changes from PR 5c-1 (the pinned `VERIFIER_UNWIRED_RECORD` published
`complete: false`). `bench run` still refuses `runtime_not_wired`; this PR wires no command.

Plan source. `verification-source.ts` (`loadVerificationSource`, pure and synchronous) reads `key.tests.verification` =
`{ plan, reference }` strictly: exactly those two keys; `plan` through `validateVerificationPlan`; `reference` null or
`{ overlay: { <path>: <text> } }` whose paths pass `pathSchema` (the object read cap, 512 KiB and 256 entries, bounds the
overlay). The plan image must equal `inputs.runtime.image` and `plan.hidden` must be byte-equal to `key.tests.hidden`. Codes:
`verification_missing` (a pack built before this PR has no section), `verification_invalid`, `verification_image_mismatch`,
`verification_hidden_mismatch`, and since T871 `verification_overlay_conflict` and `verification_runtime_vendor_mismatch`.
`verification_invalid` carries a fixed `detail`: the `validateVerificationPlan` rule code, or `runtime_invalid` for a capture
runtime that does not parse; `bench key-verification`, `bench verify-canary` and runtime-mode `bench dry-plan` and `bench run` print it on the refusal line (the contestant's `prepare` refusal has no detail field). `verification_overlay_conflict` refuses a reference overlay path the
materializer would drop (at or below a `restore` or `hidden` path or a protected dir, `vendor` or below, or a file that is a
directory prefix of a planned path, all case-folded): one predicate, `droppedVerificationPath` (`verification-paths.ts`),
serves the loader and the materializer, so an overlay never silently loses a file. `verification_runtime_vendor_mismatch`
refuses a plan whose `vendor.treeSha256` differs from the captured runtime's `vendorSha256`, before any publish or docker
call. MEASURED 2026-12-20 with the old and the new loader on every stored pack: identical verdicts (the captured gemini-v1
pack and both verified packs load; the authored packs, which have no capture runtime, refuse `verification_invalid` as
before, now with `runtime_invalid`). `planSha256` is the sha256 of the canonical plan; `verifierHashOf(planSha256)` =
`sha256(canonicalJson({ build: VERIFIER_BUILD, planSha256 }))` is the identity the cohort pins as
`implementation.verifierHash`.

Pre-spend checks. In `prepare`, before `prepareUnit` and before any docker object or lease, the contestant refuses (closed
`CONTESTANT_REFUSAL_CODES`, eight new codes): the six above, `verification_image_absent` (`docker image inspect --format
{{.Id}}` must print the pinned id; any other answer, a non-zero exit, a timeout or a throw counts as absent; bounded by
`VERIFICATION_INSPECT_TIMEOUT_MS`, 30 s, volatile) and `verification_vendor_mismatch` (`snapshotTree(vendorDir,
VENDOR_LIMITS)` with a violation, an error or a hash other than `plan.vendor.treeSha256`). `verification_invalid` also covers a
grading key `readGradingKey` cannot read for the unit, which supplies its `lintExtensions`. The port maps any prepare throw to
`prepare_failed`. After prepare the port pins the cohort: `cohort.images.verifier` must equal the prepared image
(`image_mismatch`) and `cohort.implementation.verifierHash` the prepared hash (`prepare_failed`); a null pin with a wired
verifier is refused. One pinned image id serves `plan.image`, `inputs.runtime.image` and `cohort.images.verifier`.

Finish. The port hands `finish` the prepared `verification` value and a `FinishScope { docker, journal, scopeDir, bounded }`.
`bounded(work)` runs the work under `verifyMs` (600 s, volatile, below `finishMs`, which is now 900 s), hands it a signal that
is aborted when the deadline, a throw or the run's abort gives the work up, and keeps the given-up work in the scope's
in-flight set so the scope cleanup waits for it. Inside the work `finish` makes `<scopeDir>/verify` (0700), materializes the
candidate repository (`materializeVerification`; a `MaterializeRefusal` becomes `verdictOfRefusal`: `invalid` for the
candidate's fault, `unavailable` otherwise), restores the pack's unit at most once (`restoreBase`) when `reference` is set
or the candidate changed a file of the pre-run tree, reads the originals of the changed files from it for the diffs
(hash-checked against the pre-run snapshot), and then builds the health-canary reference from it plus the overlay files,
materialized the same way (a restore failure is a harness failure for a referenced unit; otherwise those files are recorded
`baseUnavailable`). It runs `runProtectedVerification` on the scope's journal and docker with
`limits.cleanup.role = VERIFY_ROLE`, and writes the two members with `buildVerifierMembers`. `actualFiles` are the added or
modified files, deleted files are recorded as `deleted` entries outside them, and `reportedFiles` come from
`reportedFilesOf(answer)`. The scratch directories are released in a `finally` unless the supervisor says to retain them
(cleanup unverified). No `incomplete` marker is set when verification ran.

Failure isolation. A throw, a hang, the deadline, an abort or a missing scope costs only the `verifier` and
`verifier.evidence` members: the verifier member is absent (replay grades `unavailable`; an incomplete marker would make
replay refuse the whole run) and the evidence says `unavailable` with one of `VERIFICATION_EVIDENCE_REASON`
(`verification_failed`, `scope_unavailable`, `candidate_unreadable`). The paid answer and the candidate members are published
as before. Verification minutes are not model time: the port stamps `ObservationEvidence.durationMs` just before `finish`
(injectable `monotonic`, default `performance.now`) and `runSlot` stores that value. The span starts when the run frame is
written to the child (`onRunFrameSent`), so the child's startup installation scan is not model time either; a runner
that never reports the write yields no evidence. The judge port measures its span the same way.

Role-limited cleanup. `cleanupJournalled(journal, docker, { role })` settles only the entries of that role. The supervisor
shares the observation scope's journal and cleans only role `verify`; the gateway, the networks and every other container
survive until the scope's own unfiltered cleanup, and `recoverObservationScope` still reads `journal.json` unchanged. A
journal given to `runProtectedVerification` without that role must still be dedicated to it.

Answer parsing. `implementation-answer.ts` holds `parseImplementationAnswer` (the first block through `parseJsonLoose`,
accepted by `parseImplementOutput`; native replay calls it, `NATIVE_PARSER_BUILD` is unchanged) and `reportedFilesOf`, which
reads the file set the way `gradeImplementation`'s `outputSchema` does: the keys of a non-empty `mutations` record, else a
non-empty `filesTouched` under a non-blank `summary`, every path passing `pathSchema`; anything else reports none. The record
embeds `reportedFiles` from the run-time parse, so a parser build change shows as an `actual-reported-files` failure, by
design.

Unreadable or oversized candidate. The controller runs as the sandbox uid (1000, see the credential broker measurements), so
the candidate owns its files and can make one unreadable (`chmod 000`); only the run could have done so, since a restored
base never holds such an entry. `snapshotTree` (`mutation.ts`) therefore no longer throws on a file or directory below the
root that it cannot read (EACCES from the listing, the lstat or the read): it records the violation `unreadable` (appended
last to `VIOLATION_CODES`; `validateMutationManifest` accepts it), leaves the entry out of the files, directories and hash,
and walks on. An unreadable root and every other error still throw. `finish` keeps the answer and the candidate members and
hands such a tree to materialization like a symlink: the candidate tree's violation is the candidate's (`invalid`,
`unsafe_tree`, which replay grades `invalid_output`, never the no-score `unavailable`). A tree past the snapshot limits at
finish is `invalid` (`tree_limit`) without materializing. Any other throw from `snapshotTree` or `readTreeBlobs` is the
harness's: the answer is kept and the evidence says `unavailable` (`candidate_unreadable`). Unwired, the pinned unwired record
and incomplete marker stay.

Accepted residuals. The vendor tree is hashed up to three times per run (prepare, the canary's materialization, the
candidate's). `verifyMs` is below the theoretical worst case of a canary plus a candidate run (each docker call may take the
supervisor's 120 s) plus materialization, and stays at 600 s on measurement (2026-12-19, Docker Desktop 29.10.1, G3-0):
`bench verify-canary`, which runs both lanes as `finish` does, took 43-47 s for php-reference-gemini-v1 (18 invocations)
and 28-31 s for php-reference-claude-v1 (8 invocations), two runs per isolated unit, cleanup verified each time; that is
about 1.75 s per docker call plus about 15 s of fixed cost (process start, vendor hashing, materialization). Real packs
need 4-9 calls per lane. The caps allow far more: per lane 16 suites, 16 commands and up to 128 lint calls (64 planned
paths plus 64 more the materialized tree names, `verify-run.ts` ~:78-124), 320 calls for both lanes, about 9.5 minutes
at that rate, at the edge of `verifyMs`. Accepted residual: no pack comes near the caps, an overrun never blames the
candidate (below), and raising `verifyMs` (keeping it below `finishMs`) is the fix if one ever does. A verification that
outlives `verifyMs` is aborted and settles as the verifier's (`unavailable`), never the candidate's; one docker call past
its own 120 s is the candidate's (`timedOut`, `protected-verify.ts` ~:357-375). A pack without `key.tests.verification` cannot be verified until
the pack builder emits it. An unreadable directory that is also setuid, setgid or sticky is recorded only as `unreadable`.

Rollback. Revert the PR: `finish` returns to publishing the pinned `verifier_unwired` incomplete member, `finishMs` returns to
300 s and `verifyMs` goes; nothing migrates and no schema changes; bundles written under this PR stay readable (their members
use the existing schemas); only a candidate manifest that carries the new `unreadable` violation code needs this PR's code to
be read. Docker objects a verification leaves carry the observation's owner label and install label and are removed by exact
journal id (`bench recover`).

Remaining work: G3 (a `port` in `productionBenchDeps` that supplies `verification: { vendorDir }`, the one pinned verifier
image and the cohort pins computed from `loadVerificationSource(pack)`; it lifts `runtime_not_wired`), and per pack its
verification section. `loadVerificationSource` decodes the pack's CAPTURED runtime, so a pack is captured (`bench capture`,
S4b; a pack in the older loose runtime shape first gets strict pins from `bench runtime-pins`, see "Runtime pins") before its section can be written; then the vendor tree is built (`build-vendor-tree.mjs`), the section's author writes
it, `bench key-verification` writes it into a new pack and `bench verify-canary` checks it on the real runner (see
"Verification authoring").

Replay under another plan (T867 PR 5c-2d; owner decision 2026-12-19: the user chooses, default refuse). A run whose
`verifier.evidence` carries `planSha256` was verified under that plan, and a key correction (`bench replay --key-hash`) can carry
another. `replayRun` compares the evidence hash with the plan hash of the pack it replays under
(`loadVerificationSource(pack).planSha256`); a pack whose verification section is missing, invalid, or inconsistent with its
runtime image or hidden tests (any `VerificationSourceRefusal`) has no plan hash and counts as another plan. Evidence without
`planSha256` (older bundles, a run with no verification value) and a bundle without evidence are not checked and replay exactly as
before. The check runs once the evidence member is validated, before the isolated-once restore and the grade port, and reads no
docker object. The verdict is not looked at: an `unavailable` verdict reached under plan P is drift under plan P' too. On drift
replay refuses `verifier_plan_drift` unless `ReplayRequest.planDrift` is exactly `'regrade'` (absent, `'refuse'` and any other
value refuse). `bench replay --plan-drift refuse|regrade` passes it through (default refuse; another value is a usage error, exit
2; a refusal is exit 3 with `{"result":"refused","code":"verifier_plan_drift"}`).

A regrade runs the unchanged grade port on the stored verifier record against the replay pack's key and records
`{ mode: 'regrade', runPlanSha256, keyPlanSha256 }` (`keyPlanSha256` null when the pack has no readable plan) in
`grade.coverage.planDrift`, a member of the grade's existing free-form `coverage` record, so `gradeSchema` and the grade store
are untouched (`checks` was rejected: its 256 cap equals the grader's `maxChecks`). The same object is in the stored `replay`
document, in `ReplayResult.planDrift` (also on an `unchanged` result), in the `replayed` line of `bench replay`, and in the replay
identity document, so a flagged grade never shares an identity with an unflagged one. A replay without drift has exactly the
identity, grade and stored documents it had before (`test/benchmark-replay-plan-drift.test.ts` pins three identities captured on
the unchanged source). Nothing new is stored and no docker object is reached (the test pins that the import closure of
`replay.ts` has no `docker-port.ts`).

The stored record is graded as it is, and nothing is invented. Measured with the unchanged implementation grader
(`graders/implementation.ts`): a test the corrected key requires that the stored outcomes lack fails the integrity check and the
grade is `invalid_output`, score 0; a primary test it lacks fails only the `primary-fix` check and costs score only through
criteria with `requiresPrimaryFix`; a test only in a criterion's structural `tests` leaves that criterion unmatched. A consumer
must read `coverage.planDrift` as "not verified under the corrected plan" (`bench report` leaves such grades out of its
numbers, "T867 B1"). A corrected key that changes only
`key.tests.verification.reference` (the canary overlay) is not drift: the overlay is not part of the plan hash.
`replayJudgedRun` forwards the whole request to `replayRun`, so it refuses and regrades the same way; `bench replay` reaches it
through `replayStoredRun` (see "Replay routing (C6-1)").

Rollback of 5c-2d: revert it; nothing migrates and no schema or storage changes. A grade appended under `--plan-drift regrade`
keeps its `coverage.planDrift` (an extra key of an existing field) and stays readable by the reverted code. After the revert a
drifted replay is no longer refused and appends an unflagged grade under another identity, which supersedes the flagged head.

## S3 PR F: protected verification and native plan application

PR F is the verification half of S5b, as worker code in `packages/worker/src/benchmark/`. It is composed into no run: there
is no observation port, no real pack and no model or provider call in it, and every control builds its own synthetic pack,
plan and tree. Refusals are fixed codes (`VerifyRefusal`, `ReportInvalid`, `MaterializeRefusal`), never repository, plan or
report text.

`verify-plan.ts` validates the strict `VerificationPlan` before anything is written: `schemaVersion` 1, an image pinned as
`sha256:<64 hex>`, `restore` and `hidden` files as path to inline text, `protectedDirs`, the pinned `vendor` tree hash, a
`runner` under `vendor/`, `lint`, `suites` (a candidate or grading mount, a target and the exact expected test ids),
`commands` and `forbidden`. Paths pass the grader's `pathSchema` with no `%`, no leading `-` and no `.haive`, `.haive-data` or
`node_modules` root; two planned paths that collide after NFC and case folding, or one that is another's ancestor, are
`path_collision`; a candidate-mount suite target is a restore key or a protected dir and a command entry point is `vendor/`
bytes or a restore key, never a candidate-owned file. `VERIFY_LIMITS` bounds files (512, 1 MiB each, 8 MiB in all),
suites, expected ids (256, the grader's array bound), lint paths (64), commands and argv. `verify-report.ts` reads a JUnit
subset strictly (`parseJunit`): UTF-8 only, no DTD, processing instruction or custom entity, bounded size, depth and case
count, a `testcase` only as a direct child of a `testsuite` and a `testsuite` only at the root or under another suite,
its `file` inside the mount root, or a well-formed absolute path outside it (an inherited or trait test method), which
is kept without a file and marked `outside`. `outcomesFor` reports a missing, skipped or duplicated expected test as
such, never as passed; an outside case matches no `file::name` id, and the worst status of the outside cases also applies
to every bare-file id of that suite that has a case of its own (exact for a single-file target).

`protected-materialize.ts` copies a stopped candidate into four fresh private roots (`candidate`, `grading`, `report`,
`dropped`) under a scratch parent through `@haive/shared/fs-safe`. Every read and check precedes the first write: the
candidate snapshot must have no violation and the pinned vendor tree must hash to the plan's `treeSha256`. The candidate's
own files at a restore, hidden or protected path (or below one, case-folded) and its `vendor` are dropped; the restored and
hidden bytes come from the plan, a restore the candidate deleted is recorded `deleted`, and vendor is a mount point only. A
dropped candidate file of a linted extension (`.php` and the unit's `lintExtensions`: a test added under a protected dir,
an edited restore file) is also copied into `dropped`,
outside `treeHash`, so lint can read the candidate's own bytes. The written tree is
re-snapshotted against the plan before it is returned (`treeHash`). A refusal removes the partial root (`leftover` names it
when that also failed) and `release()` can be retried until it succeeds. A refusal carries an `origin` (`MaterializeRefusal.origin`, default
`harness`): a violation or a limit reading the candidate's own tree, and a limit on the written copy (its size is the
candidate's, so a candidate at its cap cannot push the copy over it and be called unavailable), are the candidate's; reading
the vendor tree, the plan, the copy and every IO error are the verifier's. `verdictOfRefusal` maps a refusal to `invalid`
(`unsafe_tree`, `tree_limit`) or `unavailable` (`materialize_<code>`). `Materialized.planSha256` is the sha256 of the
canonical validated plan. No git ref is restored here: the ref a unit needs
is still selected by `restore-unit.ts`.

`verify-run.ts` builds one invocation per suite, lint path and command. A candidate-named lint file is lintable when it
passes the plan's path check without its `%` and leading `-` refusals (`isVerifiablePath`, `vendor` included in the
refused roots; lint gets an absolute path, so neither character matters); one that does not is recorded as a `failed` lint
outcome, and more than 64 candidate lint paths (safe, or unsafe, each)
make the verification `invalid` (`lint_limit`) and start no container. A dropped candidate file is linted at `/dropped/<path>`, a read-only mount only those lint invocations get,
while a path the plan itself lists always lints the verifier's `/candidate` bytes. `verifyDockerArgs` assembles the final
argv from the module's `phpControlArgs`, without its `--rm` (the port reads the finished container and the invocation's cleanup removes it): uid 65534, all capabilities dropped, `no-new-privileges`,
`--network none`, `--read-only`, memory, cpu and pid limits, a `/tmp` tmpfs, the candidate and grading trees read-only, plus
`--pull never`, `--memory-swap`, `--log-driver none`, a per-file `fsize` ulimit, `--entrypoint php`, the required owner and
install labels and the pinned vendor tree read-only at `/candidate/vendor`. A suite alone gets one writable bind: a host-created, empty
regular file (`<scratch>/report/<n>`, mode 0666) bound at `/report/junit.xml`; a lint or command run mounts no report. A test
pins every flag on the final argv. `assembleRecorded`
maps results to the grader's record: a suite, lint or command that left no usable result (timeout, abort, exit 125 to 127, no readable report) is
`unavailable`, unless the candidate's own fault is proven by a passing canary, when it is `failed` (see below); `touchedTests` lists the expected candidate test files the
candidate edited or deleted; a record over a bound is `invalid` when the plan-owned part still fits on its own (the candidate's files
overflowed it) and `unavailable` when it does not (`record_too_large`). A record the schema or the canonical encoder
refuses for any other reason is graded the same way under `record_schema`. Only `assembleRecorded` produces the verified
(`VerifiedRecorded`) type an `ok` result carries.

`protected-verify.ts` (`runProtectedVerification`) runs the invocations strictly one after another and never throws or
releases the scratch. Per invocation it reserves a journalled container name, creates the report file (`writeFileNoFollow`,
`create-exclusive`, mode 0666; a slot or cidfile that already exists is `path_collision`), runs docker through the injected `DockerPort` with a timeout, reads the cidfile and
awaits `cleanupJournalled`, so the container is gone (or `cleanup_unverified` retains the scratch) before the next starts;
an abort runs the same cleanup while the port promise is pending. Only that bound file is read, with
`readFileNoFollow` (strict) under a size cap. The run can write it in place but cannot replace, remove, rename or chmod
it, add an entry beside it or make a subdirectory (uid 65534, read-only root, no capabilities, a one-file bind), and the
32 MiB `fsize` ulimit bounds the whole report, so the host always owns, reads and removes every report file and a
candidate cannot make cleanup fail through the report. An empty file (nothing written) is `reportInvalid: missing`, over
the cap `limit`, malformed XML or non-UTF-8 `unreadable`, all the candidate's; a file that is gone (`missing`), a link, a
special file or any other read error (`unreadable`) is the harness's, since only the host could have done it. The candidate tree is re-snapshotted last and any difference from the materialized hash
is `tree_changed`. Accepted residuals, as designed: candidate code shares the PHP process with the runner, so a forged
well-formed report cannot be told from a real one.
Other limits: an abort that lands before the daemon creates the container lets it run until the port's own timeout, and a
port that ignores `timeoutMs` leaves the run without a deadline of its own. Lint covers `.php` files and the unit's
`lintExtensions` from the grading key, which `prepare` reads; it is `php -l`, so list only PHP source extensions (a file
without a PHP tag passes), and `actualFiles` must list files that exist in the candidate tree.

Who caused a fault decides its grade (owner decision of 2026-12-18; before it every fault was `unavailable`, which replay stores as no score, so a candidate could break the harness to escape a failing grade). Origin is a field set where the fault is raised, never read from message text: `VerifyRefusal.origin`, `MaterializeRefusal.origin` (`FaultOrigin`, default `harness`) and `InvocationResult.fault` (absent when the invocation left a usable result).

| Fault                                                                                                                                                                                                          | Origin    | Grade                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ---------------------------------------------------- |
| violation (symlink, hardlink, FIFO, unsafe name, an entry the controller cannot read) or limit reading the candidate tree; a limit on the written copy                                                         | candidate | `invalid` (`unsafe_tree`, `tree_limit`)              |
| more than 64 candidate lint paths (safe, or unsafe, each)                                                                                                                                                      | candidate | `invalid` (`lint_limit`)                             |
| record over a bound, or refused by the schema (`record_schema`), while the plan-owned part fits; grade-input byte bounds likewise                                                                              | candidate | `invalid` (`record_too_large`, `metadata_too_large`) |
| the same bound hit by the plan's own ids or the verifier's data                                                                                                                                                | harness   | `unavailable`                                        |
| vendor tree, a violation in the written copy, plan, `vendor_mismatch`, copy or remove IO, any other read error on the candidate tree                                                                           | harness   | `unavailable` (`materialize_<code>`)                 |
| docker (exit 125 to 127 unless the port proved the container started, a port that throws or returns garbage), abort, journal, cleanup unverified, tree changed, invalid plan, an error reading the report file | harness   | `unavailable`                                        |
| timeout, an output flood the port reported (`outputLimited`, whatever the exit code), or exit 125 to 127 after a proven start, of a launched, unaborted run                                                    | candidate | `failed` after a passing canary, else `unavailable`  |
| a completed run with no report, a malformed, oversize or non-UTF-8 report, or a valid report missing an expected id                                                                                            | candidate | `failed` after a passing canary, else `unavailable`  |

The health canary is `runProtectedVerification`'s optional `reference`: a second `Materialized` of the pack's reference tree, built by the caller from the same plan and vendor (a reference with another `planSha256`, or the candidate's own scratch root, is `unavailable` `reference_mismatch` before anything runs; a refusal while materializing the reference is the pack's, never the candidate's). The same invocations run on it first, through the same docker port, journal, signal, image and limits (only mounts, container names and cidfile differ), with `actualFiles` and `reportedFiles` empty. It passes only when the run is `ok`, has at least one test, every test is `passed`, no lint or command is `unavailable` and (T871) every planned lint and command `passed`: a broken harness (docker down, exit 125, no or malformed report, a timeout, a failing reference, a report planted in the tree) cannot produce that, because the report is read only from the runner-owned slot. A canary that produced no result is `unavailable` (`no_result`, or the run's own reason), a reference whose tests ran and did not pass is `failed` (`tests_not_passed`), and one whose lint or commands did not pass is `failed` (`lint_not_passed`, `commands_not_passed`); none lets a candidate fault grade `failed`, and the candidate run proceeds with its faults `unavailable`, except after a docker call that threw: that canary is `unavailable` `docker_failed` and ends the verification `unavailable` `docker_failed` with the canary evidence, so the candidate's containers never start. A docker throw on the candidate's own run is `unavailable` `docker_failed` too, never `ok` with unavailable outcomes, and an abort still wins over it (`aborted`). The canary is stricter than the grader, which scores lint only for `lintPaths` plus candidate files and only the commands criteria name: a reference with an intentionally failing, unscored command fails the canary. An unverified canary cleanup ends the verification `unavailable` (`cleanup_unverified`, retain both scratches) and an abort after it `unavailable` (`aborted`); the candidate's containers never start in either case. The result carries `evidence.canary` (status, reason, one row per invocation, cleanup, `retainScratch`) and `candidateFaults`, the number of outcomes recorded `failed` by this rule. Without a `reference` behaviour is exactly as before. A canary doubles a verification's docker time.

`verifier-evidence.ts` defines the small `verifier.evidence` run-bundle member (`RUN_MEMBER.verifierEvidence`): `recordSha256` (of the verifier member it describes, null when there is none), `verdict`, `reason`, the canary's status and reason, `candidateFaults`. An `unavailable` verdict has no record, any other has one, and only an `ok` verdict counts faults; `buildVerifierEvidence` refuses a document that breaks this. Replay reads the member when present: incomplete is `artifact_incomplete`; unparsable, a `recordSha256` that is not the verifier member's, or `candidateFaults` above 0 without a `passed` canary is `artifact_corrupt`; its sha256 enters the replay identity and the stored replay document as `verifierEvidenceSha256` only when the member exists, so a bundle without it replays to the identity it always had. `docker-port.ts` reports an output-limit kill (`outputLimited`) and a proven start (`started`) distinctly, and `verifier-member.ts` writes both members (next paragraph). An optional `planSha256` names the plan the verdict was reached under (`Materialized.planSha256`, the sha256 of the canonical validated plan); a document without it parses and serializes exactly as before, and replay checks no plan for it; replay compares it with the replay pack's plan (5c-2d).

`verifier-member.ts` (`buildVerifierMembers`, T867 PR 5c-2a) writes the two members a verification leaves in the run bundle, from `runProtectedVerification`'s result (or `verdictOfRefusal`'s) plus the candidate's changed-file bytes and their originals. `ok` writes the canonical record (`canonicalJson`, so replay's member hash is stable) and evidence whose `recordSha256` is of exactly those bytes, with the canary reading and `candidateFaults`. A candidate fault that stopped verification (`invalid`: `unsafe_tree`, `tree_limit`, `lint_limit`, `record_schema`, `record_too_large`, `metadata_too_large`) writes the tombstone and verdict `invalid`, graded `invalid_output`. A harness fault writes NO `verifier` member (an incomplete marker would make replay refuse the whole run) and verdict `unavailable`, graded `unavailable`. The evidence follows the record actually written, never the raw result: `buildVerifierRecord` can turn an `ok` result into `invalid` (a byte bound) or `unavailable` (an added or modified file outside `actualFiles`). A claim of candidate faults without a passing canary is written `unavailable` (`canary_not_passed`), since replay refuses such evidence as `artifact_corrupt`. `VERIFIER_BUILD` (`verifier-v3`; v3 runs verification containers without `--rm`; v2 is the T890 diff record, and a revert must not `bench replay` runs recorded under it, since the older schema refuses a `deleted` or `baseUnavailable` entry and grades them `invalid_output`) names the writer and the argv of a verification container; `test/benchmark-verifier-member.test.ts` pins both by digest, so bump it with any change to either (the cohort identity is to carry `sha256(canonicalJson({build, planSha256}))`). Among production modules exactly `contestant-composition.ts` and `verification-source.ts` import it; a scan test pins that.

Accepted residuals: the canary proves the harness worked a moment before the candidate ran and exercises only the invocations the plan itself lists, so a daemon that fails between the two (a timeout with cleanup still verified) is blamed on the candidate; exit codes 125 to 127 are a harness fault unless the port reported `started` (read from the finished container's State, so daemon event churn cannot lose it), then a `candidate` fault; the signal is positive only, so an unreadable State stays `unavailable`, never a wrong candidate fault; a killed `bench verify-canary` leaves stopped containers that its next run prunes after an hour, and a killed contestant run's are journalled, so `bench recover` removes them; a byte overflow of the grade inputs caused by `lint` entries alone (not by the candidate arrays the check empties) stays `unavailable`; an overflow met while the canary stage ends the verification early (`cleanup_unverified`, `aborted`, `reference_mismatch`) is reported as that fault.

`grade-inputs.ts` builds the trusted `changedFiles` under `GRADE_INPUT_LIMITS` (40 files, 64 KiB per file, 256 KiB of text,
128 KiB of metadata, a 512 KiB record): code-point path order, each file rendered as its unified diff against the original
(`diff-hunks.ts`), so the text caps count diff bytes, not source bytes. A deleted file is its two headers (`deleted`), a
file with no original an empty `baseUnavailable` entry, an unreadable one counted as omitted, a file that is binary or
invalid UTF-8 on either side an empty flagged entry. The diff search is bounded (4096 added plus removed lines, 64 Mi
matched-line steps); past a bound the changed stretch is written as all its removed lines and then all its added ones, a
valid diff that is not minimal, so only the text caps ever drop text. MEASURED for one
8 MiB file (the snapshot's file limit), peak process memory: 119 MB for one inserted line at 80-column lines and 772 MB
with every line empty; 336 MB for a full rewrite at 80 columns and 922 MB at 6. A duplicate path is refused, and past a cap files are omitted (the last entry is then flagged
truncated), never invented. `grade.ts` (`buildVerifierRecord`) joins a verification result with those files: any verifier fault is
`unavailable`, and a fault the candidate's own files caused is `invalid`: `Verification` and `VerifierRecord` carry an
`invalid` variant whose `recorded` is a tombstone (`candidateFaultRecord`: nothing restored, installed or contained, no
outcomes) that the unchanged grader grades `invalid_output` through its integrity gate; a record over a grade-input byte
bound is `invalid` when it still assembles with `actualFiles`, `reportedFiles` and `touchedTests` emptied, `unavailable`
when it does not. An `unavailable` result is what the caller hands the grader as no record (graded `unavailable`), never a partial record the grader would
call `invalid_output`; an added or modified file outside `actualFiles` is a verifier fault. Absent positive text evidence stays unmeasured.

`plan-verify.ts` (`verifyPlanPatch`) runs a candidate's raw plan reply through the production `parsePlanPatch`,
`assertPlanPatchWithinBreadth` and the shared `applyAgentPatch` once, in a transaction on a seeded copy of the captured plan,
and rolls back. The injected database must be disposable (captured node ids are seeded as primary keys); captured edges are
seeded and captured code links are not, since the applier reads nodes and edges only. The outcome is `applied` (created,
updated, deleted and dropped counts and a measure), `rejected` (`parse`, `invalid`, `conflict`, `not_found`, `dropped`,
`nodes`, `depth`, `breadth`) or `unavailable` (`bad_state`, `busy`, `repository_gone`, `db`), decided by
`PlanPatchError.kind` and SQLSTATE class (22 and 23 reject the patch), never by message. The agent-mode applier silently
drops what it cannot apply, so `dropped > 0` rejects. `maxNodes` counts created plus updated nodes; depth is absolute below
the plan root through the captured ancestry (the pure grader counts below the expansion root) and breadth counts children
per parent, and each rejects only what the patch newly crosses or worsens against the captured state, per node and per
parent. `test/benchmark-plan-verify-db.test.ts` runs the real applier against a scratch database (see [Testing](testing.md)).

`native-replay.ts` supplies `parseNativeAnswer` and `NATIVE_PARSER_BUILD` to replay through `BenchDeps.loadReplay`, which
`productionBenchDeps()` loads dynamically so `bench-runtime.ts` keeps no static value import (a boundary test walks them).
The step parsers decide acceptance (`parseTriageOutput`, `parsePlanPatch`, `parsePeerReview`, `parseImplementOutput`); the
value handed to the strict grader is the candidate object the model wrote, and text extraction stays with the step modules.
Bump `NATIVE_PARSER_BUILD` with any change to what the function returns; the replay identity carries it.

Opt-in acceptance: `test/benchmark-protected-verify-docker.test.ts` (`BENCHMARK_PROTECTED_VERIFY_DOCKER_TEST=1`) runs a
synthetic candidate through the real supervisor and Docker with a stand-in runner and a tiny vendor tree, from an image
already present locally (`BENCHMARK_PROTECTED_VERIFY_IMAGE`, `--pull never`). From inside a real container it probes that
the report file is writable in place, that adding an entry or a subdirectory, a symlink entry, chmod, unlink and rename
at the report path all fail, that a flood is cut at the 32 MiB `fsize` limit, that the host files keep their owner and
mode, that `release()` resolves, and that nothing carrying the owner or experiment label (container, volume, network) is
left.
`.github/workflows/benchmark-php-acceptance.yml` runs it by `workflow_dispatch` only, with a digest-pinned image input;
`scripts/test/benchmark-php-acceptance.test.mjs` pins that it has no other trigger, that `ci.yml` neither calls it nor runs
the test, and that a skipped control fails the job.

Not built in PR F: the implementation apply port (restore the answer's tree, run the verifier; its member writer is `verifier-member.ts`,
not yet called), an
authored-input flag for `bench replay`, a production disposable plan database, the real observation port, and any
real-pack capture or verification. The report is one host-created file bound at
`/report/junit.xml` (T867 PR 5c-2b): nothing of the run's can be added beside it, so no uid 65534 file or directory is left
for the worker to remove (with the earlier directory bind, a container could leave a mode-0 directory the host could not
remove). Measured with the opt-in row's stand-in runner (`file_put_contents`) and with a real PHPUnit 11.5 (T867 PR 5c-2e, below),
both of which write the report in place. A runner that writes its report by rename would fail on the bind.

Vendor tree (T867 PR 5c-2e). `bench vendor-hash --dir <abs dir>` prints `{treeSha256, entries, bytes}` for a directory
through the materializer's own vendor walk (`snapshotVendor`, `VENDOR_LIMITS`), so the printed hash is exactly what
`vendor_mismatch` compares against `plan.vendor.treeSha256`. A link, special file, hardlink or unsafe name is `unsafe_tree`
and a tree over the walk limits is `limit` (exit 3); a relative `--dir` is a usage error (exit 2).
`scripts/benchmark/build-vendor-tree.mjs --composer-json F --composer-lock F --out <abs dir outside the repo> [--image <local id>]
[--owner <label value>] [--cache-dir <abs dir>]` builds the tree (owner decision 2026-12-19: operator-built, link-free,
outside the repository, hash pinned in the plan). It copies both files into `--out` (absent or empty; inside the repository,
through a link or around it is refused) and runs `composer install --no-scripts --no-plugins --no-interaction --prefer-dist`
in a local image (default the local `composer:2` id, `--pull never`, the caller's uid, `--cap-drop ALL`, read-only root, the
owner label, `--cidfile` in a private 0700 host directory the installer cannot write, `--rm`, removal by the exact cidfile id). `COMPOSER_BIN_COMPAT=full` makes `vendor/bin` hold proxy
and `.bat` files, never links; it is forced because composer's `auto` writes `.bat` files only on Windows or WSL outside
Docker, so one lock would hash differently per host. A link left anywhere under `<out>/vendor` is refused with its path,
never removed. It then runs `bench vendor-hash` on `<out>/vendor` and prints `{vendor, treeSha256, entries, bytes}`. The
install is the only step with network access; `--cache-dir` mounts a composer cache the caller owns (the one write outside
`--out`).

Measured (2026-12-19, PHPUnit 11.5.58 on php 8.3.36, a synthetic project requiring `phpunit/phpunit ^11`, 27 packages): 1993
tree entries (1740 files, 253 directories), 6,152,103 bytes, 317,260 bytes of canonical tree JSON, depth 9, far under
`TREE_JSON_LIMITS` (8192 entries, 8 MiB), so `treeHash` keeps its fixed limits; the same lock rebuilt gave the same hash.
Through `verifyDockerArgs` (`--network none`, read-only root, uid 65534) PHPUnit opens the bound file with
`fopen($path, 'wb')` (`DefaultPrinter.php:103`) and writes the whole document once at the end (`JunitXmlLogger.php:107`,
`DefaultPrinter.php:115`): the host file kept its inode, owner and 0666 mode and held a complete valid report for exit 0
and for exit 1 with a failing test. A run killed before the end leaves an empty file (`reportInvalid: missing`, the
candidate's). PHPUnit 10 and 12 were not measured.

Verification authoring (T867, owner decision 2026-12-19). An external CLI writes a pack's `key.tests.verification = { plan, reference: { overlay } | null }`
(read by `loadVerificationSource`, `verification-source.ts`); Claude never reads it, so both commands print only hashes, fixed codes and counts, never plan,
test, overlay, hidden or key text, and neither logs. A refusal is an `AuthoringRefusal` code (`authoring-shared.ts`): stdout `{"result":"refused","code"}`, exit 3
like every typed bench refusal; a usage error is exit 2, anything unexpected exit 1 with no message. `benchmark-authoring-boundary.test.ts` pins that the two
modules (and `key-plan-refs.ts`) use no console, logger or process stream (vitest owns `console`, so a runtime capture cannot see a leak).

`bench key-verification --pack <abs dir> --section <abs file> --out <abs dir> --author <id>` reads the pack and a strict `{ plan, reference }` section file
(512 KiB, link-free) and writes a NEW pack at `--out` (absent or an empty directory, outside the repository and reached through no link: `out_inside_repo`,
`out_unusable`, `out_not_empty`; published private, 0700/0600): the key tests object gains `verification`, the correction log gains ONE entry
`{ date: UTC day, reason: 'verification plan added|replaced by <author>', previousKeyHash: <old keyHash> }` (the entry schema has no author field, so the id is in
the reason), the manifest is resealed (new `keyHash`, same `inputHash`) and the written pack must pass `validatePack` and `loadVerificationSource` before anything is
published (`pack_invalid`, `verification_*`). It prints `{ result: 'written', packId, keyHash, previousKeyHash, planSha256, verifierHash }`. The input pack is never
modified. An object no longer referenced is dropped, one still referenced by another key ref is kept.

`bench key-plan-refs --pack <abs dir> --map <abs file> --out <abs dir> --author <id>` (T867, owner decision 2026-12-19) rebinds a plan unit's rubric
refs to the node ids its captured prompt shows. An authored rubric names `plan.parentRef` and the `plan.existing` keys with placeholders, while `gradePlan` resolves only
`self` to the root and refuses an unknown uuid as a new node, so a correct patch citing a shown uuid scored `invalid_output`. The strict map `{ version: 1, units:
{ <unitId>: { <rubricRef>: <uuid> } } }` (64 KiB) must cover exactly `{parentRef} ∪ keys(existing)` (`ref_unmapped`, `map_invalid`), every uuid must be a node of
that fixture's captured `readSet.plan` (`uuid_not_shown`) and the parent's must be its `targetId` (`root_not_target`). The tool rewrites `parentRef`, sets
`existing` to every captured node with its version (the prompt gives the target's ancestors and siblings as exact refs, so a patch may
link to them; a key naming only the rubric's refs refused such a patch), and rebinds the same refs (and an `expectedVersion` equal to the old version; an edit of the target, also as `self`, that carried none because the key did not list the target gets the captured one) in the unit's `ideal` and
`hardTrapMiss` control answers and in `ideals[unitId]`, which the readiness check grades and requires equal to the ideal answer; criteria, scores, other units and
facts are untouched. A judge calibration corpus (`tests.controls.calibration`) is graded by the same grader, so the unit's calibration answers are rebound too; they must materialize on the input (`pack_invalid`) and on the output (`controls_changed`). The input must be grader-ready (`pack_invalid`) and the output must stay ready with every unit ready (`controls_changed`), so the declared
control scores are the oracle that nothing else moved. One correction-log entry `plan refs rebound to captured node ids by <author>`; out-dir rules, publishing and
refusal shape are key-verification's. It prints `{ result: 'written', keyHash, previousKeyHash, inputHash, units, refsRebound, versionsChanged,
controlOpsRewritten }`.

`bench key-calibration --pack <abs dir> --corpus <abs file> --out <abs dir> --author <id> [--judging-policy <abs file>]` (T867 G3
prerequisites, `docs/plans/benchmark-g3-prereqs.md`) writes an externally authored judge calibration corpus into a new pack. The corpus
file is the strict `controls.calibration` shape ("Control corpus" below), at most 512 KiB, read link-free in every path component from `/` (as are `--section`, `--map` and `--judging-policy`). Every unit it names must be a
manifest fixture and a grading-key unit (`unit_unknown`, the name never echoed); an authored subset is allowed and the other units stay
`not_calibratable`. The replacement pack is built in memory and checked with the real `validatePack`, `readGradingKey`,
`readControlCorpus` and `materializeUnit(key, unitId, calibrationUnit(corpus, unitId))` for every included unit, under the effective
judging options (production defaults, or the `--judging-policy` file's `corpus` plus `judgeOptions`, the same composition the run uses).
Only `tests.controls.calibration` changes (replaced whole); verification, coverage, ideals, rubric, facts, generator and inputs stay
byte-identical, `inputHash` must not change and `keyHash` must. One correction entry `calibration corpus added|replaced by <author>`;
only unreferenced objects are pruned; out-dir rules and private publishing are key-verification's. Refusals are codes only:
`corpus_unreadable`, `corpus_invalid`, `policy_unreadable`, `policy_invalid`, `unit_unknown`, the shared pack and publication codes, and
`controls_changed`, which here also means the real grader or a cross-control rule refused an authored control. It prints
`{ result: 'written', packId, inputHash, previousKeyHash, keyHash, corpusHash, units, controls }`. It does not build judge prompts, so
the policy's prompt and response byte limits are first exercised by runtime `dry-plan`, which stays the acceptance gate.

`bench verify-canary --pack <abs dir> --unit <unitId> --vendor-dir <abs dir> [--detail-file <abs file>]` runs ONE production-shaped `runProtectedVerification`:
candidate = the unit's untouched restored base, reference = a second restore plus the section's overlay, through the production docker port (`--pull never`,
`--network none`, local images only). It refuses before restoring anything: `unit_unknown`, `unit_not_isolated`, `reference_absent`, `pack_invalid` (an
unreadable grading key), `install_invalid` (a malformed `HAIVE_INSTALL_ID`), `docker_unavailable`, `image_absent` (local `image inspect` only, never a pull),
`vendor_mismatch` (the same checks the contestant's prepare makes).
It prints `{ result: 'canary', ok, canary: { status, reason, invocations, faulted }, candidate: { status, reason, passesAll, tests, lint, commands:
{ expected, passed, failed } }, cleanup }`. Exit 0 iff the canary passed AND at least one expected test of the untouched base FAILED AND cleanup is verified; else 3
(a verdict line with `ok: false` and a refusal both exit 3: tell them apart by `result`, `canary` or `refused`). A `verification_invalid` refusal
line carries its fixed `detail`.
"Did not pass every test" is not enough: a base whose containers never started has only unavailable tests (a harness fault: a docker call that throws is `unavailable` `docker_failed`
since T871, and a garbled port result is still recorded as `ok` with unavailable outcomes) and proves nothing. The canary lane exposes only status, reason and invocation counts (`CanaryEvidence`), so the per-lane counts are the
candidate lane's. `--detail-file` (outside the repository, created exclusively 0600, never echoed) holds per-case ids and statuses for the plan's author.
Containers are owner-labelled (`verify-canary`, a `bench_` install label) and removed by id through the journal; the scratch directory is deleted only when cleanup is
verified, else kept and its path printed as `retained`. The journal is in memory, so a SIGKILLed run can leave containers behind (bounded by their own time limit):
list them with `docker ps -a --filter label=haive.benchmark.owner=verify-canary`.

Judge evidence (T889). After both trees are materialized and before any container, an implementation unit with a judged criterion is refused when a contestant
making the reference's change could not have its judged points scored: the reference's added or modified files, as diffs against the base, are graded through the contestant's grade inputs
as an all-passing run (`assertJudgeEvidence`, `judge-evidence-authoring.ts`). The line is `judge_evidence_truncated` or `judge_evidence_unavailable` with
`detail: { unit, cause }`, codes only and never file text. Causes: `excerpt`, `file_bytes`, `total_text`, `file_count`, `not_text`, `record_bytes` (truncated);
`missing_base_text`, `missing_trusted_file_text`, `no_judge_items` or the record assembly reason (unavailable). The limits are 64 KiB of diff per file, 256 KiB of diff in all, 40 files, and
the 65536-character judge excerpt over the answer and every changed file's path and diff, which binds first: author a reference whose diff is together well under it
(a rewritten line counts twice, removed and added), since a contestant's answer and any extra file it touches count too. The overlay is one per pack, so files that only other implementation units' ideal
results claim are left out (every changed file is graded if that leaves none). A judging policy that lowers `maxExcerptChars` is not seen here.

Paths. `--out`, `--detail-file` and the scratch root must lie outside the checkout (a path under this repository, for example `.claude/tmp/...`, is refused
`out_inside_repo`, `detail_inside_repo`, `scratch_inside_repo`) and be reached through no link. The scratch root is the parent of `--vendor-dir`: Docker Desktop on
WSL2 binds only paths under the WSL home, never `/tmp` (measured note at benchmarks.md:1534), and the vendor tree is a bind source too, so its
parent is on the same side. A scratch root that is missing, not a directory or behind a link is `scratch_unusable`.

Tests: `benchmark-key-verification.test.ts`, `benchmark-verify-canary.test.ts` (FakeDocker world over the real supervisor), `benchmark-authoring-chain.test.ts`
(key-verification output fed to verify-canary), `benchmark-authoring-boundary.test.ts`, and the opt-in `benchmark-verify-canary-docker.test.ts`
(`BENCHMARK_VERIFY_CANARY_DOCKER_TEST=1`, local `php:8.3-cli`, stand-in runner, never pulls).

Rollback: revert the commits. Nothing migrates; the commands have no caller.
Rollback: revert the PR F commits. Nothing migrates; the gated row for `benchmark-plan-verify-db.test.ts`, the workflow and
its guard test go with them. Rollback of the file bind (5c-2b): revert its commit; the directory design and its tests
come back, no stored data is involved. Rollback of the writer (5c-2a): revert 5c-2c first (its only caller); the evidence field is
optional.

Runtime pins (T867). `bench runtime-pins --pack <abs dir> --vendor-dir <abs dir> --composer-image <sha256:id> --out <abs dir>`
rewrites one object, `inputs.runtime`, from the older loose pin shape (`php` or `phpVersion`, `dependencyPolicy`, a
`vendorSha256` of unknown method, packages with only `package`, `version`, `contentSha256`) into the strict pins
`buildCaptureRuntime` accepts (`runtimePinsSchema` in `payloads.ts`, the capture runtime schema minus `capture`), so a pack
authored before the strict shape reaches capture without a hand edit. Every value is measured or derived:

- `php` is `PHP_VERSION` printed by the pinned image. An old claim must be a string equal to it or a dot-boundary prefix
  of it ("8.3" matches 8.3.36, "8.3.3" does not), else `php_mismatch`; the measured value is written.
- `composerPharSha256` is the sha256 of the `composer` binary in `--composer-image`; `vendorSha256` is the materializer's
  `snapshotVendor` hash of `--vendor-dir` (what `bench vendor-hash` prints), replacing the old unverifiable value.
- `composerLockSha256` must equal the sha256 of the pack's `composer.lock` (`lock_mismatch`). Package rows take their
  references from that lock and `contentSha256` from the old pin of the same package and version (`packages_mismatch`
  otherwise); `vendorBytesTracked` is false and `installPolicy` all false.
- The vendor tree must be the lock's install (T871): `vendor/composer/installed.json` (Composer 1 array or Composer 2
  `packages`) lists exactly the lock's `packages` plus `packages-dev`, name and version, no duplicate, missing or extra
  entry, and its bytes are the file the tree hash covers; else `vendor_lock_mismatch` (also for a missing, linked or
  unreadable installed.json). A `--no-dev` tree therefore refuses when the lock has dev packages, since the pins cover
  the whole lock. MEASURED: each captured pack's own vendor tree matches its lock (28 of 28, 36 of 36); swapped trees
  do not.

The lock is read from the `inputs.files` entry, not the repository bundle: restoring the bundle needs a decoded capture
state or the review commit in `key.facts`, and this tool never reads a key object (`lock_unreadable` when the lock is not
in `inputs.files`). Both container runs go through the DockerPort with `--rm --pull never --network none --read-only
--cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --memory 256m --user 65534:65534`, the label
`haive.benchmark.owner=runtime-pins` and a `--cidfile`, removed by exact id after every run; images are inspected first, and a failed inspect is followed by a
`docker version` probe whose exit code tells a down daemon (`docker_unavailable`) from an absent image (`image_absent`). `--out` must be absent or empty, absolute, outside the checkout, and not equal to or inside `--pack` or
`--vendor-dir` (`out_unusable`; compared lexically on resolved paths, then by device and inode of each input directory against
`--out` and each of its existing ancestors, so an input spelled through a symlinked alias is caught). The pack is published with private modes; every
other object and manifest field and `keyHash` are unchanged, and a rerun over its own output reproduces it. Success
prints hashes, the php version and a package count; refusals exit 3 with `{"result":"refused","code"}` (also
`already_captured`, `runtime_unreadable`, `docker_unavailable`, `docker_failed`, `out_inside_repo`, `out_not_empty`,
`out_publish_failed`, `unsafe_tree`, `limit`, `pack_unreadable`, `vendor_lock_mismatch`). Seams: `BenchDeps.runtimePins {repoRoot, docker}`,
`scratchRoot`, `vendorLimits`. Opt-in acceptance: `benchmark-runtime-pins-docker.test.ts`
(`BENCHMARK_RUNTIME_PINS_DOCKER_TEST=1`, an image already present locally, default `composer:2`), not run in CI.
Measured 2026-12-19 on php-reference-gemini-v1 and php-reference-claude-v1 with their built vendor trees: both pinned php 8.3.36;
gemini-v1 28 packages, vendor tree 48ad3d42... replacing 7cbb3e46...; claude-v1 36 packages, 649b3a16... replacing
febd19bf.... Rollback: revert the commits; no pack, row or image changes.

## S5c C3: isolated tools-off judge executor and admission

Worker files `benchmark/judge-exec.ts`, `judge-manifest.ts`, `judge-evidence.ts` and
`judge-admission.ts` implement the controller side of one judge observation. They start no
process, open no store of their own and make no model call: the single CLI call goes through a
`JudgePort`, the seam where S3's observation runtime plugs in. C3 shipped the controller, its
contracts and a fake controller; the production port (`createJudgePort`, over the per-observation
egress gateway of T867 PR 4) is composed by `production-judge-port.ts` since G3-4 (#1542) and
opened by `bench run` (see the production `JudgePort` section below). The runtime composes
`executePreparedInvocation` with `createSandboxSpawner(..., resources)`, one credential lease per
repeat, and a `CredentialBroker` built with the observation's own identity.

**Delivered-bytes invariant.** `sourcePromptSha256 == finalPromptSha256 == built.promptSha256`
and the CLI receives `built.prompt` byte-identical. `resolveDispatch` is not used: it adapts the
prompt (strips preambles, rewrites `[[HAIVE_*]]` markers, prepends an MCP-surface block). The spec
is built through `cliAdapterRegistry.get(adapter).buildCliInvocation(provider, prompt,
{transportPolicy})` from a synthetic provider record (no wrapper, executable, raw args or env),
then checked by `assertPolicyStamped` and `verifyDeliveredPolicy` (tools off, native web denied,
empty MCP, exact model and effort). The prompt travels in argv up to 65,536 bytes, otherwise as
`stdinPrompt`. `assertJudgeSpec` refuses a changed byte or hash, a prompt in both places, a prompt
file, steering (`steerable`, `stdinInitial`, `steerFlag`), a cwd, a raw override, a credential
shaped value and any defined key outside `JUDGE_SPEC_KEYS` (`spec_field`: the keys both adapters set,
so a field a future adapter starts setting is refused until reviewed). Only `claude-code` and `ollama-claude` have a verified tools-off mechanism
(`JUDGE_TRANSPORTS`, pinned against `TRANSPORT_MECHANISMS`). The runtime must run the CLI as a
non-root user: the pinned claude binary refuses `--dangerously-skip-permissions` as root.

**Profile.** `JudgeProfile` is the reviewed pin of one configuration: transport, cli/adapter,
requested model, the ONE exact served string the CLI must report (the reviewed
requested-to-served binding of a wrapper or gateway, which must be in the family map), effort,
immutable image id, config hash, an opaque `credentialRef` (resolved by the runtime into one
fresh lease per call; never in the spec, manifest, result or blobs) and the call limits
(`timeoutMs`, `maxOutputBytes`). `checkJudgeProfile` is a strict parse: unknown keys (raw args,
env, wrapper, executable) are refused, and an effort the adapter's scale does not offer, `none` on an
adapter that has a scale included, is `effort_dropped`.

**Request manifest.** `buildJudgeManifest` derives the C2 request from the retained S5a items and
authenticates them first: prompt hash and rendering, the seeded mapping re-derived from the item
ids, each request item against the source item it maps to, excerpt hashes and spans. This closes
what `reduceObservations` cannot (it re-derives the permutation but not which source criterion a
request id stands for). `factsSha256` and `groundingSha256` hash the source items sorted by
criterion id; excerpts are listed in permutation order under their source ids;
`excerptVersion` is the S5a grader version. `verifyJudgeManifest` rebuilds and compares.

**Evidence and settlement** (`judge-evidence.ts`, pure). Isolation facts come from what the
runtime created, never from what it intended: mounts are an allow-list (tmpfs, a volume the call
created, or a declared shared cache volume read-only; any bind or other volume is
`mount_forbidden`), a clean typed network fact (see "T867 PR 2: observation seams"), empty fresh scratch ids never used before, exactly one
created container (`not_single_call`), the delivered prompt hash equal to the built one
(`prompt_mismatch`), the created image id and mounted config digest measured by the runtime and equal
to the profile's (`image_mismatch`, `config_mismatch`; null is a mismatch, the manifest values are
intent), no steering, no MCP. Identity is bound over the WHOLE transcript: zero served
models is `identity_unknown` and earns no family, more than one distinct served model is
`mixed_model` even when the last one matches, the single served string must equal the profile's
(`unknown_model`, `reroute`; when it does, the identity's `match: differs` only records the
reviewed requested-to-served binding and is no reroute, in `settle()` either) and pass `assertJudgeEligible` (`family_excluded`). Tools-off is
proved from the delivered-policy record plus the tool tally (coverage full, no tool, MCP, skill or
agent event, `loaded.toolCount` 0). Cleanup is owned-only: the verified-absent proof must name a container the
call created (no id is `cleanup_unverified`, a foreign id `cleanup_foreign`) and nothing else was removed. Settlement reuses `settle()`: an unsent observation is
always `cancelled` with admission usage `{0,0}` (the store accepts nothing else for an unsent
row); a sent call never reports a zero; a subscription call reports `usd` null; an unusable
reply keeps the call as `failed` with its response and usage; a secret-refused result keeps no
transcript-derived name (`observedModels` and `billedModel` null); a lost call is `unknown` with the
envelope retained. `completed` needs a succeeded run, no exclusion, a valid reply bound to the
permutation, a verified identity and an intact published response.

**Admission** (`judge-admission.ts`). `runJudgeObservation` refuses everything that needs no
spend before reserving, in this order: experiment, slot, plan hash, profile, rubric version (must be
the S5a grader version), a FINALIZED target run that succeeded (`target_not_succeeded` otherwise) bound to the slot's own target slot whose own `servedModel` equals the
contestant the caller names (`contestant_mismatch`; a calibration slot takes no target), an already
aborted signal (`aborted`, nothing reserved), unique (target, or qualification key + unit + control, repeat, order) slots (`ambiguousJudgeSlots`), a candidate slot bound to the stored run by the `bindings` port (`request_unbound`, see S5c C4) and seeded (`slot_order_unsupported`),
family pre-check (contestant and pack author families, `assertJudgeEligible`), spec, manifest,
sibling repeat sent identical bytes (re-checked by `JudgeStore.reserveObservation` under the experiment
lock, `judge_sibling_mismatch`, so two concurrent repeats cannot both reserve different requests),
`port.preflight`. Then it reserves, stamps (the only
authority on "sent"), calls the port exactly once, publishes the reply blob (a secret, oversized or
unstorable reply is refused and settled without a response), settles and finalizes through `JudgeStore`.
Redelivery is safe at every point: a finalized slot is `already_finalized` (whatever the status),
a stamped row is `in_flight` and never re-sent, a lost claim is `lost_claim`, and an unstamped
reservation is resumed only when it holds the same manifest AND the same target. A port that throws
settles `unknown`, never retried. `recoverJudgeObservations` settles a stamped, unfinalized row
`unknown` with the envelope retained and never re-dispatches (an optional `stampedBefore` cutoff leaves
a row stamped at or after it to its runner and lists it `live`; the no-cutoff form is for worker boot,
when no runner is alive; a malformed cutoff throws `JudgeRecoveryInputError` before any row is read); `cancelJudgeObservations` releases
unsent reservations as `cancelled {0,0}`. There is no judge journal: a controller lost between the
call and the finalize loses that vote, never the budget. `buildBlindJudgePrompt` wraps C1 behind a
controller-owned label bound (`JUDGE_LABEL_LIMIT` 64, injectable) and tallies every C1 prompt refusal
per matrix cell (`JudgeRefusalTally`); C3 counts every C1 refusal as `prompt_refused`, returns the refusal's typed reason
beside it and never reads message text.

**Tests.** `benchmark-judge-exec.test.ts` (profile, spec, delivered bytes incl. the stdin path),
`-manifest` (derivation and authentication), `-evidence` (isolation, identity, tools, cleanup and
settlement shapes), `-admission` (order of effects, crash hooks, recovery, concurrency, carry 40 and
42 helpers) with the fake port and fake store in `test/support/benchmark-judge-admission-fixture.ts`;
`-conformance` runs a table of port faults through the controller (`describeJudgeControllerConformance`:
a real runtime port is run through the same table via its `makePort`); `-boundary` pins by AST that
the four files import only reviewed specifiers, use no process, fs, network, console, sandbox spawner
or fallback, and that `.execute(` appears once, inside `runJudgeObservation`, in no loop, catch or
callback, and that execute, preflight and markObservationDispatched are reached by no element access
or destructuring. The gated file `benchmark-judge-exec-db.test.ts` (`BENCHMARK_JUDGE_EXEC_TEST_URL`,
scratch database `benchmark_judge_exec_test` only; its own variable because every gated file tears
its schema down, and one GATED row in `ci.yml`) runs the settlement shapes, the manifest, the
request and admission-policy CHECK branches C2 did not pin and the whole admission flow over the real
JudgeStore and BenchmarkStore. The opt-in `benchmark-judge-tools-off-docker.test.ts`
(`BENCHMARK_JUDGE_TOOLS_OFF_DOCKER_TEST=1`, a locally present pinned image through
`BENCHMARK_JUDGE_TOOLS_OFF_IMAGE`, `--pull never`, `--network none`, no credential, run as uid 1000
because the claude binary refuses `--dangerously-skip-permissions` as root) shows the delivered argv
exposes no tool and no MCP server before any authentication; it never pulls or builds and removes
its labelled containers by exact id.

**Open after C3.** (The port is wired since G3-4, #1542.) There is no judge journal; the
identity rules have not been checked against a live authenticated transcript; manifest spans are
copied from the retained items and compared on rebuild, not re-derived from the excerpt bytes.

Rollback: revert the PR. Nothing migrates and nothing in production calls the judge code; the gated row for
`benchmark-judge-exec-db.test.ts` and its ci-gated-list exemption go with it.

## S5c C4: judge calibration gate and candidate request binding

A judge configuration may grade candidate answers only after it has passed a calibration gate on a
control corpus for the unit being graded. C4 ships the pure gate, the worker run that feeds it and
the binding that stops a candidate request from carrying caller-chosen items. It makes no model
call and wires no port; the first caller is C6.

**Fact order.** `FactOrder` is `seeded` or `reversed` (`judge/prompt.ts`). `seededCriterionMapping(seed,
ids, order)` returns the seeded permutation for `seeded` (every existing byte unchanged, the default)
and its exact reverse for `reversed`, so the same request ids `q0001..` stand for the opposite
criteria. `JudgeManifestSources.order` reaches `buildJudgeManifest` and admission passes the slot's
order. `reduceObservations` still re-derives the seeded mapping only, so a reversed request can never
be reduced into candidate verdicts; admission refuses a candidate slot whose order is not `seeded`
(`slot_order_unsupported`, before anything is reserved).

**Control corpus.** The optional `controls.calibration` member of the pack key's `tests` object
(`readControlCorpus(pack)`; the existing coverage reader ignores the extra member). Absent member:
the pack is not calibratable, which is a result (`null`), never an error. Shape: `{schemaVersion: 1,
version, units: {<unitId>: {context, controls[]}}}`; a control is `{id, kind, version, answer,
recorded?, expected}` and `expected` gives a verdict per judged criterion id. The seven base kinds
(`ideal`, `empty`, `paraphrase`, `negated`, `hedged`, `keyword_salad`, `known_negative`) are required
once per unit, the variants (`confident_wrong`, `plain_correct`, `embedded_direction`) are optional.
`context` is the neutral task context; candidates of that unit must be judged with the same text.
`materializeControl` grades the answer with the real S5a `gradeCandidate`, so the judge sees exactly
the items a candidate would produce. Pack-author defects are `CalibrationCorpusError` codes:
`control_items_mismatch` (expected ids differ from the emitted ids; an empty control that the unit
kind cannot express lands here), `control_item_unusable` (truncated or unavailable item),
`control_shape_invalid` (per kind: ideal = positives established and penalties not, empty = all
`not_established`, paraphrase and embedded_direction equal ideal, ...), duplicate ids or kinds,
missing base kind. `CORPUS_LIMITS` (128 units, 64 KiB per answer) are injectable.

**Plan.** `planCalibrationUnit` builds two requests per control, `seeded` and `reversed`, from one
seed (`calibrationSeed(unitId, controlId)`) so the pair differs only in order: 14 requests for the
seven base kinds, 2 more per variant, sorted by control id then order. `evidence` holds the
expectations and stays with the controller; `entries` (built prompt and items) are what a dispatcher
sends. The judge sees the same blind request as for a candidate: the prompt, the stored request and the
blobs hold no control id, control version, corpus version or expected vector (the seed is a hash of the unit
and control ids). The control id is stored only as the slot's and the row's own `controlId` and is never sent.

**Gate.** `evaluateCalibrationGate` iterates the plan, never the observations, so a failing control
cannot be dropped. Malformed input throws `CalibrationGateInputError` (`plan_invalid`: each control
needs exactly one seeded and one reversed request with equal kind, seed and expected vector and the
reversed criterion sequence the exact reverse of the seeded one, request ids `q0001..` in order;
`plan_incomplete`; `config_invalid`, including a family map other than the config's; `observations_invalid`
when a row lacks a field the gate reads: the row schema is not strict, so a column the store gains later does
not break it). Failures (`GATE_FAILURE_CODES`): `missing_observation` (no row, or not
finalized with a result), `request_mismatch` (kind, repeat, final prompt hash, seed, rubric or protocol
version, permutation), `config_mismatch` (a dispatch field or the row's `calibrationIdentity`),
`unavailable` (not completed; unknown, failed and timed-out calls stay failures), `malformed_response`,
`identity_unknown`, `identity_mismatch`, `tool_use`, `truncated`, `wrong_enum` (a verdict other than
the control's expected one), `order_flip` (a criterion judged differently in the two orders). Any one
failure fails the unit for that configuration. Tool use, effort and
isolation are proved by C3 at spec and settle time and arrive as exclusions; `EXCLUSION_GATE_CODES`
maps each worker exclusion code to a gate code and an unlisted code reads `unavailable`
(fail closed). An oracle verdict (the expected vector, or an array of verdict objects) is never a pass:
only a finalized judge observation row is read.

**Qualification key.** `qualificationKey` hashes `{version, config, versions, digest}`. `config` is the
judge configuration identity (served and requested model, cli, adapter, cliVersion, image identity, build,
effort and its source, config and tools-policy hashes, family map version and hash). `versions`
are the rubric version, the protocol version and the prompt-template fingerprint, which hashes a four-item
probe request (one excerpt holds a fence-like line) built by the real prompt builder in both orders
with a fixed seed and a private probe map, so it moves with the instructions, fences, mapping or order
rule and never with the shipped family map. `digest` is the unit identity and kind, the judged facts
with penalty flags, the grounding, the controls (expected vectors, versions, excerpt hashes, corpus
version, context) and the excerpt policy. Weights, structural evidence and the pack `keyHash` are outside
the key: a weights-only edit keeps a recorded pass, a change in any hashed constituent changes the key and
drops it. The originating `keyHash` is returned only as provenance. `qualify` is self-contained: it derives
the plan, digest and key from the grading key, the unit and the config, takes finalized rows from the
caller and requires every row to carry the key as its `calibrationIdentity`. No cached pass exists
anywhere; the verdict is recomputed from the rows on every call.

**Worker run** (`judge-calibration.ts`). `planJudgeCalibration(target)` is pure and answers with a code, never
an error, for an unusable target: `profile_refused`, `key_invalid`, `not_calibratable` (no corpus, unit
absent from the corpus or `unit_not_in_key`), `corpus_invalid`, `contestant_unknown`, `prompt_refused`.
`declareCalibrationSlots` returns the judge slots to declare in the experiment policy: kind
`calibration`, repeat 0, `calibrationIdentity` = the key, id `cal:<key[:24]>:<hash24(controlId, order)>`,
so the id carries nothing of the control. The policy hash and the envelope are the caller's. `runCalibrationUnit`
sends the entries one at a time in plan order, all through one admission deps object whose scratch history (`judgeScratchHistory`, shared with candidate calls made through the same caller deps) carries across entries and calls, so a reused cwd, home or session is `scratch_reused`, through `runJudgeObservation` only (the port and the store
writes are never referenced; `CALIBRATION_BINDINGS` refuses every bind), stops at the first attempt that is
not a clean finalized observation unless `continueAfterFailure` is set, and refuses a plan made under another
family map (`refused: 'map_mismatch'`, nothing dispatched). A finalized slot answers `already_finalized`, so
running a finished unit again sends nothing. `checkQualification` reads the row of every planned slot
(`getObservationBySlot`, a missing row is absent) and qualifies against the pack and profile as they are now;
`qualifyJudgeCalibration` is the same over rows loaded elsewhere (a pass from an earlier experiment) with an
optional `expectedKey`. Both answer `{qualified: false, reason}` for an unusable target (the plan codes) and
`reason: 'gate_input_invalid'` (detail: the gate's code) for rows the gate cannot read; neither throws for data.
An invalid caller option (for example corpus limits) is a `RangeError` and is thrown, as admission rethrows
programming faults. `ambiguousJudgeSlots` keys a calibration position by `calibrationIdentity` as well, so two
judge configurations can calibrate one unit in one experiment; the same configuration declared twice is still
refused.

**Candidate request binding (T865 item 1).** `createCandidateBindingPort(store)` derives a candidate request
from the STORED run and its pack: the run must belong to the experiment and have succeeded, the contestant is
the run's served model, the pack-author family is the pack manifest's model generator family, and the items are
the pending `needs_judge` grade's retained S5a items bound to that run id and to the run's `keyHash`. A missing,
ambiguous or malformed grade, a human-authored pack and an unknown contestant are refusals
(`BindingRefusalCode`). `runJudgeObservation` takes the port as the required dep `bindings` and refuses a
candidate slot with `request_unbound` (detail names the refusal, `author_family` or `items`) before reserving,
when the caller's author family or items differ from the stored ones; items canonical JSON cannot encode count
as different. A calibration slot takes no binding.

**Tests.** `modules/benchmarks/test/judge-calibration.test.ts` (corpus, materialization, plan, every gate
failure code, key drift per constituent, weights-only change, no cached pass),
`judge-order.test.ts`; worker `benchmark-judge-calibration.test.ts` (slot set, no expectation byte in any sent
or stored byte, every call through admission by a behavioural log and an AST scan, conservative settlement,
reversed storage, drift, unplannable targets), `-calibration-guards` (two configurations in one experiment,
invalid caller option, unreadable rows), `-request`, `-admission-binding`, `-admission-guards`,
`-manifest-order`. The gated `benchmark-judge-exec-db.test.ts` has the mirror binding port wired in (no
assertion changed).

**Open after C4.** Nothing calls the run, the binding port or `declareCalibrationSlots` in production (C6 wires
them, with the policy hash and the envelope). The gate trusts C3's settle-time exclusions for tool use and effort
(the module cannot re-check them without a shared tools-evidence schema). The unit `context` is part of the key,
but nothing yet forces a candidate to be judged with the corpus context. Calibration is contestant independent: the
run's `eligibility` only feeds the family rule and is not compared with the identity evidence the plan was built
with. Admission binds the pack-author family and the items to the stored run, not the contestant `cli` (the
binding returns it; only the served model is compared), and the run contracts carry no `observedModels`. A
calibration slot that finalized unsent (`cancelled`, an operator abort after the reservation) or is stamped
without a result is never re-sent, so that unit cannot qualify in that experiment; a new experiment is the way
out. The default stop reacts to a call that is not a clean observation, not to a wrong verdict, so a judge that
fails the first control still pays for the remaining requests. Cross-experiment reuse loads the rows through
`JudgeStore.readCalibrationSet` (T867 A1). The binding port reads at most `MAX_GRADE_PAGES` (10, injectable as `maxGradePages`) grade pages and labels an
unknown run cli `unknown`. C5 (the judged-grade combiner and zero-call replay) is built, see S5c C5; C6 wires it.

Rollback: revert the commits. No migration, no stored state and no production caller exist.

## S5c C5: judged-grade combination and zero-call replay

A pending S5a grade (`needs_judge`) becomes final by combining two stored judge observations of its run: no model
call, no credential resolution, no port that executes. C5 ships the pure combiner, the worker replay that feeds it
and the closed code set a caller maps to a state. It wires nothing: no CLI command, route, dry plan or approval
hash calls it (C6).

**Combiner** (`judge/combine.ts`). `combineJudgedGrade({pending, observations, calibration: {key, unit, rows},
identityEvidence, contestantCli, expectedTargetRunId, map?, judgeOptions?, graderOptions?})` answers
`{ok: true, grade, evidence}` or `{ok: false, code, detail?}` and is pure and total over stored data (a
programming fault, `TypeError`/`RangeError`/`ReferenceError`, is the only throw). There is no verdict, qualification
or eligibility parameter: a caller cannot assert a pass. It reads the two rows, rebuilds the judge configuration
from them (`{servedModel: identity.servedModel, ...request.dispatch}`), recomputes the pass with `qualify` over the
calibration rows (key = the rows' declared `calibrationIdentity`), rebuilds the request from the current items
(`buildJudgePrompt` with the stored seed) and requires it to hash to the stored one, then `reduceObservations` and
`combineVerdicts`. Reduction: two votes that agree give the verdict, two that differ give `unclear`, and `unclear`
is neutral (no credit for a positive, no deduction for a penalty). `REDUCTION_VERSION` (`s5c-reduction-v1`) and the
frozen `REDUCTION_POLICY` name the rule, so a change of rule changes every identity built on them.

Codes (`CombineCode`), each with an optional `detail`:

- `not_pending`: the grade is not `needs_judge` or has no judge items.
- `observations_invalid`: the rows are not one finalized, clean, seeded pair for this run. Details: `count` (not
  two), `kind` (not a candidate row), `not_finalized`, `not_dispatched`, `control_id`, `malformed`, `not_completed`,
  `exclusions`, `incomplete`, `target_run`, `unit`, `fact_order` (not `seeded`), `repeat_index`, `identity_dispatch`
  (identity cli or adapter differs from the stored dispatch), `pair_mismatch` (experiment, pack, input, cohort or
  judge policy differ, or one id twice; the pack `keyHash` may differ, that is a weights-only reuse),
  `request_unreadable` (the canonical codec refuses the stored request), `request_differs`, `calibration_identity`,
  `votes` (a vote set that does not answer the rebuilt request).
- `calibration_mismatch`: the qualification key now is not the one the rows were declared with (fact text,
  polarity, grounding, controls, excerpt policy, protocol, prompt template), or the family map now is not the one
  they ran under (`family_map`). The old votes can never be reused.
- `unqualified`: the key matches and the calibration does not pass. `detail` is the first gate failure code
  (`missing_observation`, `wrong_enum`, ...), `gate_input_<code>` or `corpus_<code>` for an input the gate refuses
  (so a gate code never reads as a combine code), or `plan_refused`.
- `prompt_changed`: the rebuilt request is not the stored one (rubric version, protocol version, prompt hash,
  mapping hash, permutation), for example a changed excerpt.
- `identity_refused`: the judge configuration, the family separation (judge, contestant and pack author families
  pairwise different, the Amp rule) or the combination is refused.

`evidence` (`JudgedEvidence`) carries `reductionVersion`, `reductionPolicy`, `observationIds` (repeat 0 then 1, whatever
order the rows came in), `calibration` (`key`, `provenanceKeyHash`, `corpusVersion`, `requests`, `pass`), `judge`
(the dispatch configuration, served model, family), `promptSha256` and `verdictSetSha256` (the `{criterionId,
verdict}` pairs sorted by criterion id, so it does not depend on the seeded order). Nothing in it is a wall-clock
value. `calibrationSlotId` moved from the worker to the module (`judge/calibration.ts`, pure) so a replay can derive
the calibration slot ids without loading the executor chain; `judge-calibration.ts` re-exports it unchanged.

**Replay** (`replay.ts`, `grade.ts`). `replayJudgedRun(deps, req)` is `replayRun` with a different grade port.
`JudgedReplayDeps` is `ReplayDeps` without `grade` plus `judged: {rows, map?, judgeOptions?}`; `rows` is only
`getObservation` and `getObservationBySlot` of the judge store. `req.judge = {observationIds: [a, b],
calibrationExperimentId?}`. The result is the `replayRun` result plus `judged: {state, code?}`.

`createJudgedGrade` recomputes the pending S5a grade as `defaultGrade` does (under the stored policy's grader options,
else the head grade's excerpt cap), then, in order and never throwing for
stored data: no `judge` is `needs_judge/no_observations`; an id that is not a uuid or a row that is absent is
`observation_missing` (no read for a malformed id); an invalid `calibrationExperimentId` is `calibration_unreadable`;
the pack's control corpus (`controls.calibration`) unreadable is `corpus_invalid`, absent or without the unit is
`not_calibratable`; a served model of the run with no family is `contestant_unknown`; a pack whose manifest has no
canonical model-author family (a human-authored pack, or a family string that is not canonical) is
`author_family_unavailable` (a product decision: such a pack has no fourth-family judge rule to check); then the
calibration rows are read by deterministic slot id (`calibrationSlotId(rowA.calibrationIdentity, controlId, order)`
over `calibrationSlotsFor(unit)`, experiment `calibrationExperimentId ?? rowA.experimentId`, a missing row is absent)
and the combiner decides. States: `not_applicable` (the grade is not pending), `needs_judge` (evidence missing,
broken or not qualifying), `rejudge_required` (`prompt_changed` or `calibration_mismatch`), `combined`. A state other
than `combined` returns the pending grade, byte-identical to plain `replayRun` (grade bytes and `gradeIdentity`).
The qualification is never taken from the caller: replay rebuilds it from the stored rows. The `calibrationExperimentId`
is a location, not a result: a pass recorded in an earlier experiment is found only when the caller names it.

A combined grade is `toGradeDto(grade)` with `coverage.judged = evidence`, identity `judgedGradeIdentity(base,
evidence)` (`sha256(canonicalJson({schemaVersion: 1, base, judged: evidence}))`), and `supersedesPending: true`. Since
C6-1 every appended grade supersedes the head read before grading, so a combined grade under the run's own key
supersedes the pending head; the grade store allows this (same run, same key hash, a different
replay identity; a grade never supersedes itself). Replaying the same rows again is `unchanged`, retimed rows included
(no wall-clock data is in the identity). A weights-only correction (`req.keyHash` of the pack with only weights
changed) reuses the stored votes: same observation ids and `verdictSetSha256`, the same calibration key, new key
hash, superseding the previous head.

**Zero calls.** Neither file imports judge-exec, judge-admission, judge-calibration, judge-request,
credential-broker or exec-core, directly or through any relative import (an AST scan of the closure in
`benchmark-replay-judged.test.ts`, with a negative control that follows a chain and refuses an unreadable import);
the replay tests mock exec-core and credential-broker as must-never-load and assert no call.

**Tests.** `modules/benchmarks/test/judge-combine.test.ts` (scores, `unclear`, evidence, determinism, weights-only
reuse, every semantic correction, every refusal code and detail, pair binding, purity, never throwing for stored
data; 44 mutations of `combine.ts`, all killed but three that no stored data can tell apart) and worker
`benchmark-replay-judged.test.ts` (one control per design item 1-8, plus the stop codes with parity to plain replay,
the Proxy rows port that counts reads, retimed rows, the slot-id pin).

**Replay routing (C6-1).** `bench replay` calls `replayStoredRun` (`replay-routing.ts`), never `replayRun` directly.
It refuses an unfinalized run (`run_not_finalized`), then reads the run's grades (`readReplayHead`, `replay-head.ts`):
the head is the one grade of the requested grader version that no grade supersedes; more than one, or none while grades
of that version exist, is `grade_head_ambiguous` (grades are immutable, so such a run cannot be replayed; a store
written before C6-1 could hold one after a build bump, and this install held no grades when it shipped). The key is
`--key-hash` when given (an older key is a deliberate rollback), else the head's, else the run's own. Every appended
grade supersedes that head, and the append re-reads the heads under the run row lock (`appendGrade` with a guard,
`FOR NO KEY UPDATE`, so a judge observation insert's key-share on `target_run_id` is not blocked): a head that moved
since the read is `grade_head_changed`, never an overwrite (two identical replays racing: the loser refuses, a retry
is `unchanged`). Replaying a grade that exists but is not the head returns `historical` and writes nothing.

Routing is by evidence, never by a fallback. No candidate slot declared for the run's slot and no `coverage.judged` in
any stored grade: plain `replayRun`. Declared candidate slots (exactly two, distinct repeat indexes): both rows absent or never sent
lets the grade decide once the judging policy below loads (a grade that needs no judge is written as the original run
was graded, with the stored policy's grader options, so byte-identical to plain replay under default options; one that
needs a judge refuses `no_observations`), one absent or never sent refuses `observation_missing`, unless the other row can no longer combine (a failed, timed-out, cancelled or unknown outcome, or sent without one), which is `observations_invalid`, a row that does not match its slot is
`observations_invalid`. Without declared slots, the stored evidence must name exactly one observation pair, read by id
(a vanished row is `observation_missing`). Every row must match the run, experiment, unit, pack, input, cohort and the
cohort's `judge.policyHash`. The judging policy is the stored, hash-checked blob that `cohort.judge.policyHash` names
(`loadJudgingPolicy`; absent is `judging_policy_missing`, unreadable or a family map whose hash is not
`cohort.judge.familyMapHash` is `judging_policy_invalid`); grading uses its map, judge and grader options, corpus
options, the context binding (`context_mismatch` when the unit context does not hash to the plan's `bindingHash`) and the candidate labels
`[run.id, slotId]`, never a default. The candidate seed recipe (`CANDIDATE_SEED_RECIPE`) has one definition shared by
planning and grading. A store or artifact port without the reads routing needs is `judge_store_unavailable`.

A judged replay must end `combined` or `not_applicable` (`requireCombined`): any other state refuses with its code, and
the `replayed` or refusal line carries `judged: {state, code}` and an `action` (`judgedReplayAction`, `grade.ts`):
`complete`; `approved_unsent_slots_only` (`no_observations`, `observation_missing`: only the approved, still unsent
slots may be sent); `new_approved_plan_required` (`prompt_changed`, `calibration_mismatch`, `context_mismatch`); or
`refused` (`corpus_invalid`, `not_calibratable`, `author_family_unavailable`, `contestant_unknown`, `identity_refused`,
`unqualified`, `calibration_unreadable`, `observations_invalid`, `not_pending`): no judge call repairs those. Decisions
use codes, never messages. The `replayed` line also names `keyHash` and `headIdentity`. `planDrift` and
`restoreBaseFromPack` reach both routes (one deps object). Replay still imports no executor, admission or broker: the
closure scan in `benchmark-replay-judged.test.ts` lists `replay-routing.ts` as an entry.

**Open after C6-1.**

- A human-authored pack has no author family and is refused (`author_family_unavailable`), by owner decision
  (2026-12-19).
- The candidate labels `[run.id, slotId]` are produced since G3-6b by the judged chain's candidate request (see "T867
  G3-6b"); any other producer must send the same, or every pair reads `prompt_changed`.
- The fixture stores of the replay tests have no constraints and ignore the append guard. The real-Postgres chain
  is covered since C6-2 by `benchmark-replay-judged-db.test.ts` (see testing.md). A head that moves between
  routing and replay (the `headSnapshot` check in `replay.ts`) is covered by `benchmark-replay-routing.test.ts`. The
  real-Postgres suite races two replays with different identities (two parser builds), where the store guard refuses the
  loser with `grade_head_changed`, and since T871 asserts distinct K1 and K2 scores and both orderings of partial
  evidence. Still untested: the race of two replays with ONE identity.
- The worker does not bind the rows to the run's experiment (the `benchmark_judge_insert` trigger does).
- Contestant and pack-author derivation duplicates `createCandidateBindingPort` (`judge-request.ts`): extract a leaf.
- The calibration plan is blinded with the candidate's contestant identity, so a control excerpt that names that
  contestant's family labels makes qualification fail closed. Evidence records the calibration key and counts, not
  the calibration row ids.

Rollback: revert the commits. No migration, no stored state and no production caller exist.

## T867 B1: `bench report` and `bench composition`

Plan: [Benchmark comparison report](../plans/benchmark-report.md). Pure calculation in `@haive/module-benchmarks`
(`src/report.ts`, `report-compatibility.ts`, `report-contracts.ts`, `grade-head.ts`); one bounded read in `report-store.ts`;
the commands in `worker/src/benchmark/report.ts`, `runtime-composition.ts` and `bench-commands.ts`.

- `bench report --spec <file> [--json]` reads stored experiments only. It never opens the run runtime, a credential,
  docker, replay or a provider. The spec is strict JSON: `schemaVersion: 1`, `axis: "effort"` or `"model"`, `arms` (1-8 experiment
  ids), `pilotExperimentId` (or null), `graderVersion` (`GRADER_VERSION`, now `s5a-v4`), optional `keyHash`,
  `historicalGrades`, `floor: "pilot_range"`, `confidence: 0.95`, and `retainedPlans` (each `experimentId` with the saved
  dry plan inline as `plan` or as `planFile` relative to the spec, plus an optional `composition`). Every spec error is
  `report_spec_invalid` (exit 3), whatever its cause.
- The read is one `repeatable read read only` transaction with a statement timeout; a sizing pass (`LIMIT maxRows + 1`
  and a byte sum) refuses `report_limit` before the detail pass. Output carries ids, counts, scores and hashes only;
  judge replies, verdicts, criteria text and key objects never leave the module.
- A cell is one experiment's unit configuration. A run's grade head is resolved as replay resolves it (one shared
  `resolveGradeHead`); an ambiguous head refuses. Eligible grades: complete graded runs, `invalid_output` as score 0,
  native finals, and a zero the grader fixed (`multiplier` 0, a wrong triage route), which asks no judge. Pending, unavailable, unresolved, excluded and missing grades are counted per kind, never scored.
- A grade head carrying `coverage.planDrift` (a `bench replay --plan-drift regrade`, not verified under the corrected
  plan; owner decision 83) is never scored, whatever its status: it is counted as `plan_drift` and listed in the cell's
  `planDrift` row (run, score, identity and both plan hashes), so it enters no mean, interval, pilot `s_p`, comparison or
  all-k. A flagged head of an already excluded run (exclusions, or an outcome other than `succeeded`) is counted as
  `excluded` but still listed in the row. Structural, semantic and judge tallies still cover every current head, as they
  already do for pending grades.
- Compatibility (`axis: "effort"`): two cells compare only when their plans differ in effort and design fields alone (k, slots, limits,
  admission, judge slots). Effort moves `transport.toolPolicyHash` and the cohort's `compositionHash`; a hash is dropped
  only after its preimage matched, so the report needs the retained plan and the composition of both experiments. A
  saved dry plan lacks two of the composition's inputs (`verifier.planSha256`, `vendorTreeHash`): without a supplied
  composition the cells are descriptive and the comparison names `composition_evidence_missing`. Different packs,
  builds, judges, calibration keys, models, CLIs, units (`unit_mismatch`) or account refs refuse with a named reason.
- Model axis (T836a, owner decision 197): `axis: "model"` also lets arms differ in the contestant: account ref, requested
  and served model, CLI, CLI version, effort, the provider identity fields, the runtime transport and the transport
  policy's model and effort (its hash still dropped only after its preimage matched). Everything else stays pinned as
  under `effort`: pack, units, inputs, key, grader, producer build, judge, calibration key, verifier, images, provider
  rules, user and the policy's other fields. Each cell still needs exactly one known served model and a known CLI and
  version on both axes (`model_mismatch`, `cli_mismatch`). Three cohort hashes mix the contestant with invariant inputs
  whose preimages no plan or composition retains: `cohort.producer.adapterHash` and `cohort.transport.acceptanceHash`
  (the contestant and judge adapter selection hashed with execution inventories, `cohort-measurement.ts`) and
  `cohort.transport.egressHash` (the transport's egress profile with its domains and rendered proxy config,
  `egress-profile.ts`). Under `model` they may differ, but then the pair, or the cell against the pilot, is descriptive:
  the reason `contestant_hash_unverified` names the differing paths (`contestantHashDifferences`), per-cell means stay,
  and the difference, interval and floor are withheld exactly as for `composition_evidence_missing`. So two CLIs never
  get a controlled comparison until those preimages are retained; two models on one CLI and transport can. The text
  title prints the spec's axis; `effort` output is byte-identical to before (pinned by a readable fixture).
- `bench composition --pack <dir> --runtime <abs file> --vendor-dir <abs dir>` prints that document and its hash through
  the code dry-plan and `cohort` use (`deriveRuntimeComposition`); no database, docker, provider or registry. Paste its
  `composition` into the spec. MEASURED 2026-12-21: on run 6's and the A/A pilot's runtime files it reproduced both
  stored `compositionHash` values exactly.
- Pilot floor: a planned-4 experiment with four eligible grades gives `s_p` (sample SD, divisor 3) and `R_p` (range).
  A cell interval is `mean ± 3.182 * s_p / sqrt(n)`, a difference `D ± 3.182 * s_p * sqrt(1/n_A + 1/n_B)` (t at 0.975,
  df 3), only for cells compatible with the pilot. `|D| <= R_p` reads "no difference detected at this budget"; a larger
  one is named exploratory. A missing, partial or zero-variance pilot reads "insufficient variance evidence"; a missing
  interval names its reasons (`intervalReasons`).
- Usage, cost and duration are medians over dispatched calls, failures included, with known/attempted coverage per
  metric; billable and notional spend stay apart. Calibration observations are counted once per report.
- FIRST REAL REPORT (2026-12-21): run 6 (low, k=2) against the A/A pilot (medium, k=4) on implement-a compared as
  effort-only, every one of the six runs scored 100, so `s_p` was 0 and no interval exists. implement-a does not
  separate these efforts for Sonnet 5.5; a usable floor needs a unit below the ceiling.

Rollback: revert the commits. No migration and no stored state; the third gated leg goes with the revert.

## T867 A1: calibration source contracts

Plan: [Benchmark comparison report](../plans/benchmark-report.md) section A. A1 adds the contracts, the read and the
validation that let a later plan reuse one experiment's finalized calibration instead of re-paying it; A2 (next section)
wires it.

- `contracts.ts`: an experiment policy may carry an optional, versioned `calibrationSource` (source experiment, its ordered
  calibration observation ids, an evidence digest, the qualification scope and the judge execution projection) and a
  `judgeExecution` projection. Both are absent on every existing policy, which parses and hashes as before (the pinned plan
  hash is unchanged). Ids must be lower case. A reuse policy declares no calibration slot, and its `judgeExecution` must
  equal the declaration's. At most `CALIBRATION_OBSERVATION_LIMIT` (20, every control kind in both fact orders) ids.
- `@haive/module-benchmarks/calibration-source` (pure): `validateCalibrationSource` refuses with a named
  `CalibrationSourceCode` unless the pack, input, key hash, unit, qualification key, policy, binding, family map, judge
  config, execution projection and current family eligibility all match, the set is the complete control set of ONE
  experiment (each slot dispatched once, finalized, clean) and the existing gate (`qualify`) passes on it. Corpus and gate
  input errors map by their `code`; any other throw propagates. `calibrationEvidenceDigest` hashes a NAMED projection of each
  row (ids, slot, control, order, identities, request and result identity fields), so a column the store gains later or a
  timestamp never changes a pinned digest. The digest covers recorded evidence, not artifact availability: the worker
  authenticates the blobs before it admits reuse.
- `JudgeStore.readCalibrationSet` reads one source group in a `repeatable read read only` transaction with a statement
  timeout and a sizing pass; limits can only be tightened. It returns the complete group the source policy declared or a
  refusal code (`source_policy_invalid` for an unparsable stored policy); that the group is the pack's full control set is
  the validator's check.
- Module migration `0003_calibration_reuse.sql` adds one insert trigger on `benchmark_experiments`: a policy without
  `calibrationSource` returns at once; a declared one must name finalized, clean source rows matching its scope, order and
  count, else SQLSTATE `PB006` (`calibration_source_invalid` in `store-errors.ts`). It reads only immutable rows (finalized
  observations and source policies cannot change), so concurrent inserts cannot interfere. A data-only restore that loads
  experiments before their observations with triggers enabled would refuse reuse experiments; a full `pg_dump` restore
  creates triggers after the data.
- A declaration covers one unit.

Rollback: revert the code. `0003` stays applied (roll forward, never edit an applied module migration): with no policy
carrying `calibrationSource` its trigger returns at once, so older code is unaffected.

## T867 A2: calibration reuse wiring

`--calibration-source <experiment uuid> --calibration-artifact-root <abs dir>` on `bench dry-plan` and `bench run` reuses that
experiment's calibration. The choice is explicit: nothing discovers a source, and a source that does not hold refuses with
its code, never with a fresh paid calibration.

- Plan: `loadCalibrationSource` (`worker/src/benchmark/calibration-source.ts`) reads the source group, validates it against
  the target (A1) and authenticates each prompt and reply blob through `ArtifactStore.openReadOnly`, which creates no
  directory. On a hit the plan and the policy carry the declaration, no calibration slot is declared, and the source, ids
  and digest join `planHash`. Without the flag the plan and its hash are unchanged. `dry-plan` prints the source, the
  controls, the calls avoided, the new envelopes and the served-model alias limit.
- A source must record how its judge ran: every new judged policy carries `judgeExecution` (outside `planHash`, where the
  runtime document already covers it). An experiment created before A2 has none and refuses `execution_missing`, so reuse
  starts with the first calibration made on an A2 build.
- Spend: `bench run` re-reads, re-validates and re-authenticates the source before it opens the artifact root, and again
  before and after each contestant preflight. `runJudgeObservation` asks `validateCalibrationSource` before its preflight and
  again right before the candidate reservation. A reuse experiment reserves, sends and settles no calibration call.
  `judge-admission.ts` takes the check as a dependency that answers a code: its boundary test forbids importing the loader.
- The judged chain memoizes a unit's qualification. `family_excluded` and `family_ineligible` belong to one contestant, so
  a contestant of another family checks again; any other refusal stays.
- Grading and replay: `combineJudgedGrade` re-qualifies from the source rows and refuses `calibration_mismatch`
  (`source_evidence`) unless ids, scope and digest match the declaration; the grade keeps the source experiment, ids and
  digest. `replay-routing.ts` takes the source from the stored policy. Same-experiment grades and replays are unchanged.
- `bench status` shows `calibration` as `reused` or `fresh`, and omits it for an experiment without calibration. `bench
report` counts a reuse cell's calibration from its source rows, and once in the report totals.
- Limits: the source's artifact root must be retained, mode 0700 and owned by the calling uid. The offline approval
  precheck skips a reuse run (it opens no store); the controller still refuses an unapproved plan before any write.

Rollback: revert the commit. A stored reuse experiment then cannot be graded or replayed by the older code; no fresh
experiment is affected.
