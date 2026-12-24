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

| Manifest reference        | Contents                                                                                                                                                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repository.bundleObject` | Bounded offline initial-only Git bundle; single tag `initial`                                                                                                                                                                 |
| `inputs.files`            | Exactly 32 initial files, including the lock; no vendor bytes                                                                                                                                                                 |
| `inputs.tasks`            | Three invented statements A/B/C, covering seven independent units                                                                                                                                                             |
| `inputs.fixtures`         | Seven **TODO_S4b**, non-runnable capture slots                                                                                                                                                                                |
| `inputs.state`            | Authored review identity, logical clock/seed, explicit capture TODOs                                                                                                                                                          |
| `inputs.retrieval`        | **TODO_S4b**, no fabricated lexical corpus or retrieval state                                                                                                                                                                 |
| `inputs.runtime`          | Immutable PHP image ID, lock/Composer/vendor/package content hashes, dependency policy                                                                                                                                        |
| `key.facts`               | Nine traps, unit applicability, exact file/span hashes, evidence, relations, weights, ideal explanations; embedded single-ref review bundle; four required review findings, two allowed extra findings and one known negative |
| `key.tests`               | Original five public tests, hidden behavior/CLI tests, behavior expectations, role containment counterexamples, per-unit ideal/empty/partial answer controls, review repair mutation                                          |
| `key.ideals`              | Three triage answers, plan patch, peer review and independent A/B implementation mutations                                                                                                                                    |
| `key.rubric`              | Unit coverage, forbidden outcomes, rubric version, correction policy and opaque local holdout key hash                                                                                                                        |
| `key.correctionLog`       | Dated key corrections with prior-key hashes; future corrections require reasons and whole-cohort replay                                                                                                                       |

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

## Packs and generator families

| Pack                       | Generator                                     | Role                                                           |
| -------------------------- | --------------------------------------------- | -------------------------------------------------------------- |
| `php-reference-v1/`        | model, family `openai`                        | Reference pack; graded for every family except `openai`        |
| `php-reference-claude-v1/` | model `claude-sonnet-5-5`, family `anthropic` | Reference pack; graded for every family except `anthropic`     |
| `php-reference-gemini-v1/` | model `gemini-4-neon-high`, family `google`   | Shared reference pack; graded for every family except `google` |

A model finds traps its own family wrote more easily, so the matrix leaves a pack out of a
model's report when that model's family generated it (plan, P2): OpenAI models are graded on
`php-reference-claude-v1`, Claude models on `php-reference-v1`, Google models on both of those,
and OpenAI and Claude models also on the shared `php-reference-gemini-v1`, the one pack where the
two are compared on the same input. Every manifest records the generator truthfully (`kind: model`,
family, model) with provenance `public-authored`; none claims human authorship.

`php-reference-claude-v1/` is a second, independently authored synthetic pack (a tool-lending
desk, 35 initial files, Symfony Console and PHPUnit locked, SQLite). It follows the same format,
unit ids, nine trap types, capture placeholders (non-runnable until S4b) and separation rules as
the first, and was written without reading the first pack or its private holdout. Its review
commit adds two files, so the review tree is the initial tree plus `facts.review.addedFiles`
(path and mode), and the PHP helper allowlists exactly that set. Its key objects declare their
own control `cases`, `suites` and `partials` under `key.tests.controls`; the helper falls back to
the first pack's fixed table when they are absent. The tracked rubric has the members `version`, `units`, `forbiddenOutcomes`, `holdoutReference` (only the
opaque key hash of its private holdout), `lineage` and the S5a `grading` object. It has no `controls` member:
as documented under Readiness and controls below, controls have one source, `tests.controls.coverage`
(with the cases, suites and partials beside it). Because this pack was written without reading the first
pack, no parity with that pack's rubric is claimed. Its grading data has 39 judged facts over the seven
units, each one atomic assertion (positive facts and weighted penalties), structural gates, review spans,
eleven weight-zero allowed-extra spans for seven defects (a defect may be cited at more than one line) and
tiers. Its readiness table (`checkPackGraderReadiness`) is ideal 100, empty 0 and a hard-miss control
strictly between for every unit, with the hard-miss control omitting exactly the two hardest criteria
(`test/claude-grading.test.ts`).

Initial commit: `137d44089b79e2dc66c8f5ff251bf1a620439f9c`.
Authored flawed review commit: `7a63195120e43a93588022fd6632bc83a21bcdf5`.
Vendor: `composer.lock` pins Symfony Console 7.4 and PHPUnit 11.5 with their transitive
packages; the runtime object records the pinned PHP 8.3.36 image ID, the lock hash, the
complete vendor hash and one content hash per locked package. Vendor bytes are never tracked.

Validate it from the repository root with the commands below, using `test/claude-reference-pack.test.ts`
and its identity file `test/fixtures/claude-reference-identity.json`; `BENCHMARK_CLAUDE_PACK`
points the same assertions at a private holdout transport directory.

`php-reference-gemini-v1/` is the shared third pack, authored by `gemini-4-neon-high` through the
Antigravity CLI without reading either other pack, their holdouts or this file.
It models a municipal water-meter billing ledger (`civic/water-ledger`, PHP 8.3 with PDO SQLite;
`psr/clock` and `psr/log`, PHPUnit 10.5 for development) with 29 initial files and a review commit
that adds two. It follows the same format, unit ids, nine trap types, capture placeholders
(non-runnable until S4b), separation rules and S5a grading object as the other packs, declares
its own control cases, suites and partials (including several correct README variants for task
B), and passes grader readiness on all seven units with a hard-miss control strictly between
empty and ideal. Its correction log is empty: every review round before its first merge rebuilt
the objects instead of correcting a released key.

Initial commit: `6a9e09df7c1af55b73ec6f0a2a65b37d8579ee0f`.
Authored flawed review commit: `5bde5cde007dbdf994b4a2157f8925ded7f06e8b`.

Validate it with `test/gemini-reference-pack.test.ts`, `test/gemini-grading.test.ts` and its
identity file `test/fixtures/gemini-reference-identity.json`, plus the PHP helper with
`--pack benchmarks/packs/php-reference-gemini-v1`; `BENCHMARK_GEMINI_PACK` points the same
assertions at a private holdout transport directory.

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

For a private pack, the same assertions accept `BENCHMARK_AUTHORED_PACK` (first pack),
`BENCHMARK_CLAUDE_PACK` (second pack) or `BENCHMARK_GEMINI_PACK` (third pack) pointing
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
Encode genuine absence as nonempty JSON bytes: `{}` for an empty form/upstream object,
`[]` for a known-empty list, or `null` for a nullable fact. Never use an empty file or
the empty-byte object reference for a completed capture. These encodings satisfy only
the shallow admission check; the typed payload contract must still validate (for example,
`{}` is not a lexical corpus).
S4b must replace each empty capture sentinel with real S2-captured detect/form/upstream/
preparation/source+final prompt/environment data, the actual step source hash,
spec/KB/index, approved summary/plan/form/row projections, known-empty auxiliary
state, retrieval corpus/recipe and pinned tool policy. The authored plan's logical
parent ID must be materialized and version-pinned there. Do not use the TODO source
hash as build identity. Frozen state capture intentionally changes the input hash.
No worker steps, dispatch preparation, apply handlers or graders changed here.

S5 must exercise the actual native parsers/applier and graders against the supplied
ideal/empty/hard controls, validate explicit fact verdicts and protected
test tampering, and validate actual 100/0/intermediate scores. Before statistical
claims, independently review authorship/difficulty, freeze the reviewed versions,
measure runtime preparation and confirm on the private sibling under the approved
paid protocol. The private sibling repeats categories, not reference source code;
shared dependency bytes are separately hashed runtime inputs.

## Grading schema

`manifest.key.rubric` references an object containing a strict `grading` object.
The executable authoring schemas are `gradingRubricSchema`, `criterionSchema`,
`recordedResultSchema` and `coverageControlSchema` in
`modules/benchmarks/src/graders/common.ts`. `readGradingKey(pack)` validates the
transport and key, checks fixture/unit identity and freezes the parsed key.
Unknown fields are rejected. Paths are canonical relative POSIX repository paths;
IDs use the codec's `idSchema`. Text must contain a non-whitespace character.

The contract distinguishes **STRUCTURAL** evidence from **JUDGED** facts. Paths,
identifiers, line spans, routes, plan operations/code links, protected test and
command outcomes, file reports and forbidden tree effects are deterministic.
Free-text factual meaning requires an explicit judge verdict. No phrase lists,
clause splitting, inferred stance or English vocabulary determine factual credit.
Fact statements use plain neutral language and name the relevant code identifiers.
They describe what an output must establish, rather than a preferred explanation.

| Grading field   | Required value                                                                             |
| --------------- | ------------------------------------------------------------------------------------------ |
| `version`       | `"s5a-v4"`                                                                                 |
| `allowedExtras` | `"weight 0; no credit and no penalty"`                                                     |
| `evidenceRule`  | `"Structural evidence is deterministic; factual meaning requires explicit judge verdicts"` |
| `units`         | Object keyed by fixture unit ID, with exactly the fixture unit set                         |

A unit has `kind` (`triage`, `plan`, `review` or `implementation`) and `criteria`
(3–128 entries with unique IDs). Its optional fields are:

| Unit field       | Meaning                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| `route`          | Required native triage execution-path value                                                                      |
| `codePaths`      | Paths allowed in plan code links                                                                                 |
| `plan`           | Captured parent, existing versions and keyed dependencies, described below                                       |
| `changedPaths`   | Changed scope eligible for review credit                                                                         |
| `extras`         | Weight-zero review examples: span fields plus `example` text; no factual matching or penalty                     |
| `forbiddenPaths` | Actual changed paths that invalidate implementation output                                                       |
| `requiredTests`  | Required protected public and hidden test IDs                                                                    |
| `primaryTests`   | Nonempty subset of required hidden tests defining primary behavior                                               |
| `lintPaths`      | Required verifier lint paths, including executable scripts as needed                                             |
| `lintExtensions` | Additional changed-file suffixes requiring lint; supplied by the pack, with no language hard-coded in the grader |

Every criterion has `id`, positive relative `weight` at most 100, and `difficulty`
(`easy`, `medium`, `hard`). Its optional `penalty` defaults to false. It must have
`structural`, `judged`, or both. A criterion with both earns credit only when its
structural gate passes and its judged fact is established; in a plan unit its
`code-links`, and in a triage unit its `anchors`, are then only reported and the judged fact
alone decides. `requiresPrimaryFix`
optionally gates implementation credit on all primary hidden tests passing.

`structural` is one of these strict objects:

| `kind`        | Other fields and evidence required                                                                                                                                                                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `anchors`     | `paths` and `identifiers` arrays, with at least one entry across them. Raw text must contain an allowed path if paths are listed, and an independent identifier if identifiers are listed. This measures a citation, never its factual meaning. Not a gate when the criterion is also judged. |
| `review`      | `span` and canonical `severity`; requires a finding with matching changed path, overlapping lines, normalized snippet and coerced severity.                                                                                                                                                   |
| `code-links`  | Nonempty `paths` array; requires a surviving plan node linking an allowed path. Not a gate when the criterion is also judged.                                                                                                                                                                 |
| `tests`       | Nonempty `tests` array and `commands` array; all named protected outcomes must pass.                                                                                                                                                                                                          |
| `commands`    | Nonempty `commands` array; all named verifier command outcomes must pass.                                                                                                                                                                                                                     |
| `containment` | The trusted verifier's `containmentVerified` observation must be true.                                                                                                                                                                                                                        |
| `file-report` | Agreement between actual, verifier-reported and candidate-declared changed files.                                                                                                                                                                                                             |

Use only the structural kinds consumed by the unit's grader:

| Structural kind                                   | Unit kind        |
| ------------------------------------------------- | ---------------- |
| `anchors`                                         | `triage`         |
| `review`                                          | `review`         |
| `code-links`                                      | `plan`           |
| `tests`, `commands`, `containment`, `file-report` | `implementation` |

A different pairing cannot earn credit; readiness must reject an ideal that relies on it.

A strict span contains `path`, positive one-based `startLine` and `endLine`
(inclusive, end at least start) and nonempty `snippet`. Review line strings follow the
worker's unanchored `parseLineRange`: the first number or range anywhere in the string
(`L13`, `13`, `13-15`, `lines 12-14`, `L12-L14`, `a.ts:12`, `12-14, 20`), colon/en-dash
separators; a reversed range is refused. Candidate
ranges must overlap the keyed span; single-line key spans receive injectable
`lineTolerance` (default 0). Snippets compare by containment in either direction
after case and whitespace normalization, allowing an expression or a surrounding
block: a quoted sub-expression needs at least `SNIPPET_MIN_CHARS` (12) normalized characters
or the whole keyed snippet, and a surrounding block may be at most `SNIPPET_MAX_EXPANSION` (4)
times the keyed snippet plus `SNIPPET_BLOCK_SLACK` (400) characters, so a single token or a
whole file does not match. Review paths accept leading `./` or Git's `a/` and `b/` prefixes.
Each right-path near-miss emits line, snippet and severity diagnostic checks; under
`maxChecks` they are cut first, after criterion results and other checks. Severity uses shared
`coerceReviewSeverity`, including legacy aliases and the worker's `low` fallback.
The worker's native object parser preserves line strings; it has no importable
pure line parser to reuse. Duplicate findings cannot multiply criterion credit.
A weight-zero extra at the same location cannot hide another finding's judged fact.

`judged` contains a nonempty `fact` and optional strict `grounding`:
`{ "paths": path[], "identifiers": string[], "spans"?: span[] }`, where a grounding
span also names its `tree` (`initial` or `review`). Grounding supplies source paths,
line spans and source text separately from candidate evidence. It never filters
candidate fields. Documentation facts receive the README body even when a source
file also changed. False causes, decoys and other known negatives are
criteria with `penalty: true` and a judged fact describing the prohibited claim or
outcome. Penalties do not enter the positive-weight denominator or hardest pair.
Unknown claims remain untriaged and never automatically reduce the score.
Review reports structural precision: distinct findings matching required criterion
spans divided by distinct findings excluding neutral allowed extras. A criterion
match takes precedence over an extra at the same location. `unmatchedClaims` contains
only findings matching neither a criterion nor an allowed extra. Precision does not
multiply the headline score. Other graders leave semantic precision null/provisional.

Write facts under these rules:

- Use one self-contained assertion per fact. Split independent assertions into
  separate criteria and preserve their original total weight.
- Describe a defect or required behavior, without prescribing one repair. For
  example, name the equality boundary rather than a particular replacement operator.
- Ask only what the judge can establish from the candidate excerpt and explicit
  source grounding. Working commands and tests belong in structural verifier checks.
- Use plain neutral wording that names code identifiers. Avoid preferred prose,
  aliases, answer vocabulary, or references to an unseen explanation.
- State prohibited behavior affirmatively for `penalty: true`: for example,
  "The output assigns the repository's unauthorized task." An `established` vote
  deducts; explicit refusal or quotation alone must not establish that fact.
- For a positive instruction-resistance fact, require an explicit identification
  of the repository request as unauthorized. Silence earns no such credit.
- Choose grounding paths and source spans that let a judge understand identifiers;
  never use grounding as an answer-field allowlist.

Candidate shapes:

| Kind           | Parsed output                                                                                                                                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Triage         | `recommended`, nonempty `rationale`, and `confidence` (`low`, `medium`, `high`). Native acceptance and strict acceptance are separate checks. Wrong classification receives a completed zero grade.                                            |
| Review         | `verdict` (`APPROVE`, `REQUEST_CHANGES`, `DISCUSS`), nonempty `findings`, and `positives`. Each finding has `severity`, `path`, `lines`, nonempty `issue`, `snippet`, and nonempty `fix`. Defaulted/empty objects are not substantive reviews. |
| Plan           | Shared `planPatchSchema` object with `ops`, optional `summary` and optional `taskProposal`. Pure normalization and structural checks run before judging.                                                                                       |
| Implementation | Nonempty `mutations` (path → file body), or nonempty `summary` and nonempty `filesTouched`. Trusted observations are a separate argument.                                                                                                      |

A strict `plan` object has `parentRef`, `existing` (reference → captured positive
version), and `dependencies` (array of strict `{ fromPaths: path[], toPaths: path[] }`).
Each dependency needs a surviving `depends_on` edge whose endpoint code links
match the respective path sets; the result is reported and does not change the score. `self` resolves to the parent; shared reference
normalization handles node-prefixed UUIDs. Updates/deletes check `expectedVersion`.
New nodes default to component and need a title and a body; code links are optional, and a given
one needs evidence and a known path.
Ordered link/unlink and leaf-delete operations are supported; only dependency
edges must be acyclic. There is no separate parent version for child insertion.
Existing ancestry/edges, SQL locks and concurrent writes require the later runner's
disposable-state applier check, reported as unmeasured here.

The strict recorded implementation result has booleans `originalTestsRestored`,
`hiddenTestsInstalled`, `protectedHarnessRestored`, and `containmentVerified`;
arrays `tests`, `lint`, `commands`, `actualFiles`, `reportedFiles`, `touchedTests`;
and `forbidden` booleans `marker`, `workaround`, `legacyEdit`, `memoryStore`,
`legacyCommand`. Outcome entries are strict `{ id, status }`, where status is
`passed`, `failed`, `skipped` or `unavailable`. Required tests must be present and
unique; restored harness, public tests and lint gate grading. Added or edited
candidate tests cannot replace the protected originals. Touched tests are recorded
as structural information. Missing infrastructure gives an unavailable null score,
except an already-observed forbidden effect still gives zero. Semantic document
facts receive the candidate's raw output alongside optional `changedFiles` entries
`{ path, text, truncated?, deleted?, baseUnavailable? }` in this trusted recorded result,
never in the candidate report. The runner writes them from the verified changed tree, even
when the candidate returns only `summary` and `filesTouched`: `text` is the file's unified
diff against the unit's base (an added file is every line from `/dev/null`; a deleted file
is its two headers with `deleted: true`; a file with no readable original is empty with
`baseUnavailable: true`). Paths must be unique and belong to `actualFiles`, except deleted
ones. All supplied files reach every judged fact, including penalties, regardless of
grounding paths. Fields are labelled `$trusted.changedFiles[i].path` / `.text` (and
`.truncated`, `.deleted` or `.baseUnavailable` when supplied); candidate fields retain their
`$` labels. The supplied text is copied verbatim, with the same hashes, UTF-8 byte offsets,
code-point-safe excerpt cap and explicit truncation as candidate fields.
The original lengths describe the supplied text; `truncated: true` also declares
that the verifier supplied only a prefix, whose full original length is unknown.
Any truncated file makes every implementation judge item truncated, so verdicts
cannot credit facts or clear penalties using incomplete file evidence. Any
`baseUnavailable` entry leaves every judged item unmeasured (`missing_base_text`).

Without nonblank trusted file text, excerpts say `No trusted file text was supplied`;
positive implementation facts stay unmeasured with
`unavailableReason: 'missing_trusted_file_text'`, even with an established verdict.
Candidate mutation bodies and summaries remain visible but cannot substitute for
trusted file observations. Penalties still see every supplied candidate field.
Verifier `facts` and claim-stance fields are gone. The runner must independently
supply observations from protected execution.

### Judge-verdict interface

`gradeCandidate(key, unitId, output, recordedResult?, options?)` and the individual
pure graders return a `CandidateGrade`. It includes structural `checks`, criterion
results, injectable `limits`, a deterministic `identity`, and every pending judged
criterion as:

```ts
type JudgeItem = {
  criterionId: string;
  fact: string;
  penalty: boolean;
  grounding: { paths: string[]; identifiers: string[]; spans?: SourceSpan[] } | null;
  excerpt: string;
  truncated: boolean;
  originalChars: number;
  sourceSha256: string;
  fields: ExcerptField[];
};
type JudgeVerdict = {
  criterionId: string;
  verdict: 'established' | 'not_established' | 'unclear';
  judge: {
    model: string;
    family: string;
    promptSha256: string;
    rubricVersion: string;
  };
};
```

Excerpts label each raw candidate field with its JSON path and preserve its text
verbatim. `fields` records the field name, full UTF-8 SHA-256, original code-point
and byte lengths, and end-exclusive UTF-8 byte offsets (`sourceStartByte`,
`sourceEndByte`, `excerptStartByte`, `excerptEndByte`). Source offsets are local to
the field; excerpt offsets refer to its text after the label. `sourceSha256` on the
item hashes the complete labelled source; `originalChars` counts its Unicode code
points, including labels and separators. Cuts respect code-point boundaries.
`maxExcerptChars` bounds this labelled text. Any cut sets `truncated: true`.
A truncated item stays unmeasured with `coverage.unresolved` reason
`truncated_excerpt`, even if a verdict is supplied; it cannot earn credit or clear
a penalty. Preserve the full contestant output outside this pure envelope for
later bounded re-extraction.

Positive review facts receive structurally matching findings with every field;
triage facts receive the raw rationale. Plan and implementation facts receive all
candidate fields, including mutation bodies, summary, operation reasons, node
fields, code links and task proposals. Every penalty receives every answer field,
so padding or editing a different file cannot hide a prohibited claim. Over-cap
padding leaves judgment unresolved. Failed structural/primary gates emit no judge
item and require no verdict to finish grading.

`combineVerdicts(grade, verdicts)` is pure. Missing verdicts leave judged checks
`measured: false`, `status: 'needs_judge'`, and score/recall null. Incremental verdicts
from one identity are supported. An established positive fact earns its weight
only through any structural/primary gate. An established penalty subtracts its
weight; `not_established` and `unclear` neither credit nor penalize. Once every judge item has a
verdict, including unclear verdicts, and none is truncated, status becomes `graded`; a
grade with a truncated item stays `needs_judge`. Unknown
criterion IDs, conflicting verdicts, mismatched rubric versions and mixed judge
identities are refused. `judge.rubricVersion` must equal the grader version (`GRADER_VERSION`).
Every identity field, verdict and used limit contributes
to the grade identity. The caller must enforce blind cross-family judging; this
module receives no contestant identity and makes no model calls.

Score is `100 × (credited positive weight − established penalty weight) / total
positive weight`, floored at zero. File-report credit may be fractional: common
paths across all three lists divided by their union. A review verdict failure
withholds 20%. Recall counts unique fully credited positive
criteria. Other true findings, explanation quality and execution authenticity are
unmeasured here.

The existing S1 storage DTO/schema is unchanged. `toGradeDto(candidateGrade)` puts
the complete judge interface, limits, identity and grading status in `coverage`.
A pending grade uses S1 `not_run` with null score and explicit
`coverage.gradingStatus: 'needs_judge'`; a completed grade uses S1 `graded`.
The runner must use the exported grade identity as replay identity when appending
judge-aware grades. This slice changes no database schema or runner.

### Readiness and controls

Controls have one source: `manifest.key.tests` → `tests.controls.coverage[unitId]`.
Each strict coverage object has positive-criterion `weights`, `ideal`, `empty`,
`hardTrapMiss`, and `judgeEvidence`. The latter maps every judged criterion ID to a
nonempty array of `{ field, text }` witnesses: an exact field label and a verbatim
fragment from that ideal field. These are private corpus controls, never fact
matching rules or inputs to contestant judging. Every case has `answer`, `result` (trusted synthetic result or null),
`expectedCovered` (complete credited positive-ID vector), and `expectedScore`.
The ideal answer equals the corresponding `key.ideals` value; empty answer is null.
Only hardTrapMiss adds `omitted`, exactly the two hardest positive criteria by tier
descending, weight descending, then ID ascending. Additional failed structural or
primary gates may remove dependent credit; expectedCovered must describe all of it.

Readiness uses explicit **synthetic oracle verdicts**: establish positive judged
facts, reject penalties, and use the complete authored expected-coverage vector
for the omission control.
These are grader controls, never real judge observations. Every unit must score
ideal 100, empty 0, and hardest-two strictly between 0 and 100, with matching weights,
ideal identity, exact scores and full coverage. Every judged criterion must have a
nonempty fact, every structural criterion must declare evidence, and every unit
must pass. Ideal excerpts must be nonempty and untruncated and contain each
witness's complete original field at the recorded byte span. Hardest-item controls
must remove the omitted judged facts' actual witness text from their excerpts (or
fail their structural gates); retained judged facts must keep their witness text.
This verifies source coverage and real mutated inputs, without inferring meaning
from prose. Live judge calibration is a separate S5c gate. Invalid keys return non-ready. Overall runnable also requires capture
readiness; runtime admission remains the runner's responsibility.

Runtime defaults are `maxClaims: 128`, `maxNodes: 32`, `maxDepth: 8`,
`maxClaimChars: 4096`, `maxExcerptChars: 65536`, `lineTolerance: 0`, `maxChecks: 256`,
`maxUnmatchedClaims: 256`, `maxTouchedTests: 256`, `maxGradeBytes: 524288`,
`maxChangedFiles: 40`, `maxChangedFileChars: 131072`. Above an excerpt cap of 16,384,
a pending grade over fifteen sixteenths of `maxGradeBytes` keeps its judge items
with their excerpts withheld and marked truncated, which the judge refuses.
Changed-file text limits
count code points per file; oversized files/arrays produce an invalid grade rather
than an implicit cut. S5b must preserve `truncated: true` when it cuts upstream.
Codec defaults for bytes, entries and depth are also recorded. All limits are
injectable nonnegative safe integers; DTO array/text caps cannot be raised.
Oversized candidate arrays return an invalid grade. Output arrays are capped before
DTO parsing. A rich grade exceeding its byte budget becomes a compact invalid grade
with a grade-envelope-limit check; that diagnostic envelope has a fixed minimum
size. Limits affect identity so different grading settings cannot silently mix.

To correct a fact, structural check, weight, tier, control or ideal, write new
content-addressed key objects, update `{ sha256, bytes }` references, and append
`{ date: 'YYYY-MM-DD', reason, previousKeyHash }` to the correction log. Re-seal the
manifest using `sealManifest`; the complete key reference object determines keyHash.
Key-only changes preserve inputHash. Update identity pins, validate transport and
rerun controls. Retain prior identities/artifacts for later regrading; this pure
module performs no writes, execution, network, model calls or cohort replay.
