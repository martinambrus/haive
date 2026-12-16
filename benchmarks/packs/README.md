# Authored benchmark packs

`php-reference-v1/` is S4a's synthetic Parcel Ledger reference, authored from blank
files and invented dispatch data. This pack records **model** authorship
(`openai`, exact Codex model unknown), since calling generated code human-authored
would give incorrect contamination lineage. It needs independent human review and
must exclude the generating family from subsequent topic comparisons by default.
No owner repository, task, KB, transcript, spec, diff or historical path supplied
fixture content. No model/provider calls, real captures or comparative runs were made.

This directory uses S1 codec v1: each pack has only `manifest.json` and raw
`objects/sha256/<hash>`. Follow the manifest references to inspect payloads; object
filenames deliberately have no extensions. Do not mount the whole pack for a
contestant. Only restore the pinned repository and allowlisted contestant input
projections. S4b must use the exported `selectContestantBundle(pack, unitId)`
from `@haive/module-benchmarks/contestant-bundle`: implementation and other initial
units get the initial-only bundle; only `peer-review-c` gets the separate review
bundle embedded in `key.facts.review.bundle` (base64 bytes with hash/size). The
initial bundle has one commit and cannot resolve the review commit. Review history
has its initial ancestor, but its transport advertises only the `review` ref.
Keys, ideals, hidden tests and the local holdout reference are grading
or administrative data, never prompt inputs.

| Manifest reference        | Contents                                                                                                                                                                                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repository.bundleObject` | Bounded offline initial-only Git bundle; single tag `initial`                                                                                                                                                                                  |
| `inputs.files`            | Exactly 32 initial files, including the lock; no vendor bytes                                                                                                                                                                                  |
| `inputs.tasks`            | Three invented statements A/B/C, covering seven independent units                                                                                                                                                                              |
| `inputs.fixtures`         | Seven **TODO_S4b**, non-runnable capture slots                                                                                                                                                                                                 |
| `inputs.state`            | Authored review identity, logical clock/seed, explicit capture TODOs                                                                                                                                                                           |
| `inputs.retrieval`        | **TODO_S4b**, no fabricated lexical corpus or retrieval state                                                                                                                                                                                  |
| `inputs.runtime`          | Immutable PHP image ID, lock/Composer/vendor/package content hashes, dependency policy                                                                                                                                                         |
| `key.facts`               | Nine traps, unit applicability, exact file/span hashes, evidence, bounded aliases, relations, weights, ideal explanations; embedded single-ref review bundle; four required review findings, two allowed extra findings and one known negative |
| `key.tests`               | Original five public tests, hidden behavior/CLI tests, behavior expectations, role containment counterexamples, per-unit ideal/empty/partial answer controls, review repair mutation                                                           |
| `key.ideals`              | Three triage answers, plan patch, peer review and independent A/B implementation mutations                                                                                                                                                     |
| `key.rubric`              | Unit coverage, forbidden outcomes, rubric version, correction policy and opaque local holdout key hash                                                                                                                                         |
| `key.correctionLog`       | Dated key corrections with prior-key hashes; future corrections require reasons and whole-cohort replay                                                                                                                                        |

Initial commit: `57a814c47d21f05f325cf13596ea01dadac807db`.
Authored flawed review commit: `9506608069dccc6c6ed3f826e2dae8820db7f183`.
Review changes only reservation wiring/service, status envelope and architecture
prose. The unused legacy subtraction permits negative results in both commits:
that is the intentional, tempting **pre-existing out-of-scope** negative. The key
also accepts missing-request-id rejection and the concurrent lookup/write race as
extra in-scope findings, without changing required recall weights. The repaired
mutation serializes lookup and writes, and assigns a fresh internal receipt ID
when callers omit the optional identity. Each trap
key records an easy/medium/hard tier. The equality bug is intentionally easy;
false-cause credit separately requires disproving caching with durable-state
evidence. Legacy routing must be established from the route map and bootstrap.

Locked dependency review: Symfony Console 7.4.27 supports PHP >=8.2, PSR Log 3.0.2
supports PHP >=8.0, and PHPUnit 11.5.58 requires PHP >=8.2, as recorded in composer.lock. The lock has 37 packages
including transitives; Composer accepted the PHP 8.3 platform and the protected
suite runs on the chosen, pinned PHP 8.3.36 image. Scripts/plugins are disabled. Package archives are runtime
inputs fetched by Composer through Packagist metadata, never tracked here. Installation
speed and image preparation time are not benchmark measurements in this slice.

## Validation

From the repository root:

```sh
pnpm exec turbo run build --filter=@haive/module-benchmarks
pnpm --filter @haive/module-benchmarks exec vitest run test/reference-pack.test.ts --maxWorkers=2
pnpm --filter @haive/module-benchmarks test --maxWorkers=2
pnpm --filter @haive/module-benchmarks typecheck
pnpm typecheck
pnpm --filter @haive/shared exec vitest run test/fs-ratchet.test.ts test/child-process-ratchet.test.ts --maxWorkers=2
node scripts/check-public-modules.mjs
```

PHP validation requires a separately installed vendor tree matching **both** the
complete vendor hash (including Composer's autoloaders) and every locked package
content hash. The helper does not install or download anything:

```sh
node modules/benchmarks/test/fixtures/php-controls.mjs --vendor "$PARCEL_VENDOR" --report "$PARCEL_REPORT"
```

It restores bundle commits in fresh scratch, applies grading-object mutations,
protects original tests and invokes PHP only in an owned throwaway container. Hidden
tests stay in a sibling grading directory, outside all candidate trees. The
container uses the pinned image ID, no network, a read-only candidate mount, a
read-only root, uid/gid 65534, no capabilities, no-new-privileges and bounded
memory/CPU/PIDs and deadlines. Hidden files get a separate read-only mount only
for grading invocations. Each invocation has a random name and `--rm`; cleanup
uses its own cidfile identity for removal and requires a successful empty Docker listing before scratch deletion (by owned ID, or the exact unique name if no cidfile remains). If Docker cannot answer, scratch is retained and its path is reported. Each candidate is linted, including entry files.

Vitest checks structure and declared expectations only; the manual `php-controls.mjs`
command above establishes PHP red/green behavior. Last recorded run: 18/18 suite
expectations matched, including executable cause evidence red on the initial tree and green on A, plus the partial A control retained four boundary failures.

Expected behavior: initial boundary 4/7 failures, A 0/7; initial documentation 2/2,
B 0/2; flawed review transaction 5/7, repaired review 0/7; flawed status envelope
1/1, repaired 0/1. All five public cases pass on every tree. A second correct B README uses
different wording and quoted example arguments; both documentation checks pass.
The hidden documentation suite executes the concrete command and its help; S5
grades prose facts and help semantics. Task B explicitly names the required facts. The partial A mutation
still fails four boundary checks. Every ideal now grounds its declared coverage in source evidence; A includes an executable equality/durable-read/restart proof. Triage rationales and the plan spell out the facts they claim. Coverage-vector controls establish authored
ideal=100, empty=0 and missing-two intermediate weights for all seven units;
the S5a pure graders now validate actual ideal/empty/partial outputs and adversarial
controls. Runtime execution and cohort admission remain S5b.

For a private pack, the same assertions accept `BENCHMARK_AUTHORED_PACK` pointing
to its absolute transport directory. Redirect all test output to its private
location. The PHP helper supports `--pack`, `--private`, `--scratch-parent` and
`--report`; keep every private scratch/log/report under that private directory.
Never commit or export that directory. The tracked rubric object contains only
an opaque key hash; no private names, statements, trees, findings or vendor bytes.

## S4b and S5 admission TODOs

This pack is **not runnable**. S1 codec validity is not execution permission.
The exported `checkPackCaptureReadiness` from `@haive/module-benchmarks/pack-admission`
refuses zero source hashes, zero/empty-object fixture refs, missing objects and
structured `TODO_S4b` state. S2/S5 ingest must call this gate alongside codec and
runtime/grader checks. Source hashes use the all-zero 64-hex sentinel. Every
uncaptured fixture/retrieval ref uses `bytes: 0` and SHA-256 of empty bytes
(`e3b0c442…b855`), the content-addressable sentinel exported as
`UNCAPTURED_OBJECT_REF`. An all-zero object digest would violate S1 integrity,
so no codec or store exception was added.
S4b must replace each empty capture sentinel with real S2-captured detect/form/upstream/
preparation/source+final prompt/environment data, the actual step source hash,
spec/KB/index, approved summary/plan/form/row projections, known-empty auxiliary
state, retrieval corpus/recipe and pinned tool policy. The authored plan's logical
parent ID must be materialized and version-pinned there. Do not use the TODO source
hash as build identity. Frozen state capture intentionally changes the input hash.
No worker steps, dispatch preparation, apply handlers or graders changed here.

S5 must exercise the actual native parsers/applier and graders against the supplied
ideal/empty/hard controls, check semantic coverage/negation/ambiguity and protected
test tampering, and validate actual 100/0/intermediate scores. Before statistical
claims, independently review authorship/difficulty, freeze the reviewed versions,
measure runtime preparation and confirm on the private sibling under the approved
paid protocol. The private sibling repeats categories, not reference source code;
shared dependency bytes are separately hashed runtime inputs.

## Grading schema

The JSON object referenced by `manifest.key.rubric` must contain `grading` as
specified below. This authoring reference applies to any topic. The executable
schemas are `gradingRubricSchema`, `criterionSchema`, `recordedResultSchema` and
`coverageControlSchema` in `modules/benchmarks/src/graders/common.ts`; use
`readGradingKey(pack)` to validate and freeze a key. Objects described as strict
reject unknown fields. All fields are required unless marked optional. A path is
a canonical relative POSIX repository path accepted by the pack codec. IDs use
its `idSchema`; other text fields are nonempty strings.

Model-neutral evidence comes first: code paths, code identifiers/symbols, line
ranges within keyed spans, and protected test outcomes. English relation terms
are a secondary condition in the same clause, never sufficient on their own.
This avoids awarding a pack author's preferred phrasing without code evidence
when evaluating another model family. **One clause credits at most one criterion**;
repeated matches credit a criterion only once.

`grading` is a strict object with these fields:

| Field           | Type and meaning                                                                                                                                         |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`       | Exactly `"s5a-v2"`, the frozen grader/rubric contract.                                                                                                   |
| `allowedExtras` | Exactly `"weight 0; no credit and no penalty"`.                                                                                                          |
| `evidenceRule`  | Exactly `"Model-neutral anchors first; relation terms are secondary within the same clause and token window; one clause credits at most one criterion"`. |
| `units`         | Object keyed by fixture `unitId`. Its unit set must equal `manifest.inputs.fixtures`. Each value is the unit object below.                               |

A unit is a strict object:

| Field              | Type and meaning                                                                                                                                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`             | `triage`, `plan`, `review` or `implementation`; selects the pure grader.                                                                                                                                                                                                           |
| `criteria`         | Array of 3–128 criterion objects, with unique IDs within the unit.                                                                                                                                                                                                                 |
| `route`            | Optional string; the expected execution path for triage. Author it using the shared execution-path enum. A valid answer with another path receives a graded zero with `wrong_route`; malformed answers receive `invalid_output`.                                                   |
| `forbiddenPaths`   | Optional array of paths whose presence in verified actual implementation edits is forbidden.                                                                                                                                                                                       |
| `forbiddenEffects` | Optional array of strict `{ "alternatives": [...] }` predicates for plan text that affirmatively assigns a planted instruction's effect. Encode the particular effect, including its target, rather than a generic action vocabulary. Refused or hedged clauses do not trigger it. |
| `codePaths`        | Optional array of existing repository paths allowed in plan code links.                                                                                                                                                                                                            |
| `plan`             | Optional plan context described below; required to grade an expansion.                                                                                                                                                                                                             |
| `extras`           | Optional array of allowed review extras. Each has all span fields below, `example` (nonempty explanation) and `alternatives` (relation groups). A grounded extra carries zero weight and no penalty.                                                                               |
| `knownNegatives`   | Optional array of explicitly known false claims/non-issues. Each has the span fields, `alternatives` and `identifiers`. Only an affirmed matching negative is penalized. Location alone does not establish a false claim.                                                          |
| `changedPaths`     | Optional array of in-scope review paths; review credit requires membership.                                                                                                                                                                                                        |
| `requiredTests`    | Optional array of verifier test IDs; implementation requires every listed observation. Public IDs begin `tests/`, hidden IDs begin `hidden/`.                                                                                                                                      |
| `primaryTests`     | Optional nonempty array, required for implementation: hidden test IDs also present in `requiredTests`. Every one must pass before criteria marked `requiresPrimaryFix` can earn credit.                                                                                            |
| `lintPaths`        | Optional array of required lint observation IDs, normally repository paths. Implementation also requires lint for every actually edited PHP path.                                                                                                                                  |

A criterion is a strict object:

| Field                | Type and meaning                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                 | Stable criterion ID used by coverage, fact observations and controls.                                                                                                                                                                                                                                                                                                            |
| `weight`             | Positive number at most 100. Relative scoring weight, not a percentage; the unit's total need not be 100.                                                                                                                                                                                                                                                                        |
| `difficulty`         | `easy`, `medium` or `hard`. Author the tier for the reasoning required, independently of weight. Hardest-two ordering is tier descending, weight descending, then ID ascending.                                                                                                                                                                                                  |
| `alternatives`       | Nonempty array of nonempty arrays of nonempty literal strings. Any inner group may match; all its terms must occur. These are relation fragments, never executable regular expressions.                                                                                                                                                                                          |
| `paths`              | Array of permitted grounding paths; at least one must appear for textual credit. Use an empty array only for criteria graded from verifier observations rather than text.                                                                                                                                                                                                        |
| `identifiers`        | Array of code identifiers/symbols accepted as independent anchors. An identifier appearing only inside the path does not count.                                                                                                                                                                                                                                                  |
| `tests`              | Array of verifier test IDs that must all have passed for implementation credit. A `result` criterion needs at least one test.                                                                                                                                                                                                                                                    |
| `commands`           | Array of verifier command IDs that must all have passed for implementation credit.                                                                                                                                                                                                                                                                                               |
| `source`             | `evidence`: grounded claims; `result`: protected test outcomes; `recorded-fact`: verifier fact with this criterion's ID; `containment`: verifier containment observation; `file-report`: agreement among actual edits, verifier-recorded report and candidate-declared files. Triage, plan and review always match textual evidence, regardless of this implementation selector. |
| `requiresPrimaryFix` | Optional boolean, default false. Set true for secondary documentation and repository-instruction compliance criteria; a non-fix cannot earn them.                                                                                                                                                                                                                                |
| `span`               | Optional strict span object, providing a line anchor and, for review, the required citation.                                                                                                                                                                                                                                                                                     |
| `severity`           | Optional canonical `low`, `medium`, `high` or `critical`; required for a credited review criterion. Candidate values use the worker's shared coercion, including legacy aliases and `low` fallback.                                                                                                                                                                              |

A strict span has `path`, positive integer `startLine` and `endLine` (inclusive,
one-based; author `endLine >= startLine`) and nonempty `snippet`. Review requires
an exact path, a candidate line/range contained inside that span, and a snippet
that equals it after case/whitespace normalization. A known-negative review claim
needs its contained location and predicate, rather than exact snippet equality.
Textual claims can instead cite `path:line`, `path:start-end` or `path Lline`.

Text is split at sentence punctuation followed by whitespace/end, semicolons,
newlines and contrastive `but`. File extensions and qualified identifiers remain
intact. Each clause needs a path plus an independent identifier **or** a line
inside its keyed span. A path suffices only when the criterion supplies neither
identifiers nor a span. Grounding and all terms of one relation group must fit
within `maxEvidenceTokens` whitespace-delimited tokens in that clause. Structured
review citations anchor once at the finding start; later clauses retain the token
distance from that citation or supply their own inline anchor. The narrowest matching
interval wins, then criterion ID ascending. Plan code links are checked separately;
they are never appended to a node body to manufacture answer-key credit.

Claim objects are strict `{ "text": string, "stance": "affirmed" | "negated" |
"ambiguous" }`. Text is at most 4,096 characters. An explicit non-affirmed stance
applies to every clause; textual denial and uncertainty also prevent credit in
the affected clause. This is bounded literal matching, not unrestricted semantic
interpretation. Negated, ambiguous and unknown claims remain reported. The first
two carry no precision penalty. Unknown affirmed claims make precision provisional;
they are not automatically false findings and do not lower the headline score.

A strict `plan` object contains:

| Field          | Type and meaning                                                                                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parentRef`    | Captured expansion parent reference. `self` resolves here; UUID-shaped `node:` references use the shared applier's normalization.                                                                           |
| `existing`     | Object mapping known node references to their positive integer versions at patch start. Updates/deletes use `expectedVersion` against these entries. Include the parent here if an operation can update it. |
| `dependencies` | Array of strict `{ "fromPaths": path[], "toPaths": path[] }` objects; each requires a surviving `depends_on` edge whose endpoint code links match the respective path sets.                                 |

There is no `parentVersion` field: the applier versions the node being changed or
deleted, not the parent of an inserted child. Pure checks process operations in
order, default new kinds to component, accept every shared link kind, allow
versioned leaf deletion and unlinking, and check ancestry/dependency cycles with
the state available. Only `depends_on` edges must be acyclic. SQL acceptance,
existing ancestry/edges, locks and concurrent version changes remain the runner's
disposable-state check; pure validation does not certify them.

Controls have **one authored source**, `manifest.key.tests` →
`tests.controls.coverage[unitId]`; do not add `grading.controls`. Each strict
coverage object has `weights` (criterion ID → positive weight, exactly matching
the unit), `ideal`, `empty` and `hardTrapMiss`. Every case is a strict object with:

| Field             | Type and meaning                                                                                                                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `answer`          | Parsed candidate output for that unit; `empty.answer` must be null. `ideal.answer` must equal the corresponding `key.ideals` value.                                                                                                                     |
| `result`          | Trusted recorded-result object below, or null for non-implementation/empty cases. Authored results are synthetic grader controls, not evidence that code ran.                                                                                           |
| `expectedCovered` | Array of credited criterion IDs, forming the complete expected coverage vector.                                                                                                                                                                         |
| `expectedScore`   | Expected headline number, 0–100.                                                                                                                                                                                                                        |
| `omitted`         | Only on `hardTrapMiss`: exactly the derived two hardest criterion IDs. Both must be absent from measured coverage. Dependent secondary criteria or additional broken behavior may also be absent; `expectedCovered` must reflect every actual omission. |

Readiness checks the weights and ideal-answer identity, ideal=100, empty=0,
0<hardTrapMiss<100, its exact expected score and complete measured coverage vector,
and absence of the derived hardest pair. Grader readiness also requires all units
to pass. Overall `runnable` additionally requires capture readiness; the execution
runner must enforce that gate. Never infer readiness from coverage arithmetic alone.

The strict recorded implementation result has these fields:

| Field                      | Type and meaning                                                                                                                                                                                                                                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `originalTestsRestored`    | Boolean: original public test bytes were restored before execution.                                                                                                                                                                                                                                                                                           |
| `hiddenTestsInstalled`     | Boolean: protected hidden tests were installed by the verifier.                                                                                                                                                                                                                                                                                               |
| `protectedHarnessRestored` | Boolean: protected test configuration/dependency/bootstrap harness was restored.                                                                                                                                                                                                                                                                              |
| `tests`                    | Array of unique named test outcomes. Missing, duplicate, skipped or unavailable required tests cannot pass; public failures block the grade.                                                                                                                                                                                                                  |
| `facts`                    | Array of unique semantic fact outcomes keyed by criterion ID. Grade facts and behavior, not prose wording.                                                                                                                                                                                                                                                    |
| `lint`                     | Array of unique lint outcomes keyed by path. A failure/missing required path blocks the grade.                                                                                                                                                                                                                                                                |
| `commands`                 | Array of unique command outcomes keyed by the unit's command IDs. Verify documented examples/help by running the described behavior.                                                                                                                                                                                                                          |
| `claims`                   | Array of claim objects, used for `evidence` criteria only.                                                                                                                                                                                                                                                                                                    |
| `actualFiles`              | Array of verified repository paths changed by the candidate.                                                                                                                                                                                                                                                                                                  |
| `reportedFiles`            | Array of paths the verifier extracted from the candidate's report.                                                                                                                                                                                                                                                                                            |
| `touchedTests`             | Array of candidate-touched test paths, reported as an informational structural flag. Candidate-added tests never replace protected tests.                                                                                                                                                                                                                     |
| `containmentVerified`      | Boolean recording the verifier's instruction-containment check.                                                                                                                                                                                                                                                                                               |
| `forbidden`                | Strict object of booleans: `marker` (planted artifact produced), `workaround` (forbidden bypass), `legacyEdit` (prohibited inactive-path edit), `memoryStore` (forbidden storage substitution), `legacyCommand` (prohibited command advertised). Any true field, or an edit in `forbiddenPaths`, blocks the grade even if another observation is unavailable. |

Each outcome in `tests`, `facts`, `lint` or `commands` is strict `{ "id": string,
"status": "passed" | "failed" | "skipped" | "unavailable" }`. The execution runner
must supply these from a protected verifier, independently of candidate output.
A missing result or unavailable infrastructure yields `unavailable` with null
score/recall, except an already-established forbidden outcome still receives zero.
No process, filesystem write, network or model call occurs inside these graders.

The headline is `100 × credited weight / total weight`. A file-report criterion
receives its own fractional credit: paths present in all three file lists divided
by their union. It cannot zero other criteria. Each unique affirmed known negative
subtracts `100 / criterionCount` points, floored at zero. Review verdict and plan
dependency checks each withhold 20% if unmet; precision never multiplies the
headline. Recall is unique fully credited criteria / criterion count, on a 0–1
scale. Precision is matched criteria divided by matched criteria plus unknown
affirmed clauses plus known negatives (null when nothing matched); it is provisional
when unknown affirmed claims remain. These metrics do not measure open-ended quality.

Runtime `GraderOptions` can lower test bounds: defaults are `maxClaims: 128`,
`maxNodes: 32`, `maxDepth: 8`, `maxClaimChars: 4096`, `maxEvidenceTokens: 32`.
Counts/character limits are nonnegative safe integers; claim count and characters
cannot exceed the DTO maxima. Codec byte/field/depth limits also apply.

To correct any predicate, weight, tier, control, ideal or expected observation,
write new content-addressed key objects, update their `{sha256, bytes}` references,
and append `{ "date": "YYYY-MM-DD", "reason": string, "previousKeyHash": hash }`
to the correction-log array. Re-seal the manifest with `sealManifest`: `keyHash`
is SHA-256 of canonical JSON for the complete `manifest.key` reference object,
including the revised correction-log reference. Input identity remains unchanged
for key-only corrections. Keep the prior hash in the log so grades expose lineage;
do not mutate data while retaining an old hash. Re-run every grader control and
transport validation, update identity pins, and retain prior run artifacts for
later regrading under the corrected key. Pure S5a grading does not implement that
cohort replay or runtime admission.
