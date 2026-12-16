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
| `key.correctionLog`       | Empty array; future corrections require dated reasons and whole-cohort replay                                                                                                                                                                  |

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
**actual output grading and adversarial grader acceptance remain S5**, not a claim
that metadata arithmetic proves model-answer correctness.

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
