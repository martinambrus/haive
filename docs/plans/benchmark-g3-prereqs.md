# Benchmark G3 approval prerequisites: calibration corpus and measured cohort (T867)

> Status: approved 2026-12-20 (owner Q&A decisions 33 and 34; recommendations auto-accepted). Zero spend throughout.
> Progress: PR A (`bench key-calibration`) merged 2026-12-20 (PR 1557, `97651569f`); PR B (`bench cohort`) merged
> (PR 1559, `eccb53d7e`); PR C (enforcement) in its PR; the `implement-a` corpus authored by agy and accepted by
> `bench key-calibration` outside the repo.
> Design from a Codex read-only map on main `de295921d` (`.claude/tmp/codex-run/SB-PREQ/t867/prereq/design-1/last.txt`).
> The first paid plan (`docs/plans/benchmark-g3-run.md`) waits on both.

## Why

The first runtime `bench dry-plan` (pack `php-reference-gemini-v1`, contestant Sonnet 5.5 low on claude-code, judge GLM
5.2 on ollama-claude) refuses `judge_plan_refused / not_calibratable`: the pack's key has no
`tests.controls.calibration` corpus (7 units, 3 to 8 judged facts each, 0 controls). And about 15 cohort fields
(producer library, module and adapter hashes, apply, parser and grader hashes, transport acceptance, portable and
frozen hashes, build stamps, the judge profile build) are typed by whoever writes the plan: `buildCohort` hashes what it
is given (`cohort.ts` ~:110) and `run` compares only document-derived pins (`run-runtime.ts` ~:97), so two runs cannot be
shown to use the same code.

## Decisions (recommended answers, auto-accepted)

1. Corpus coverage: an authored subset is allowed; every included unit is validated; corpus v1 covers `implement-a`
   (the first plan's unit). Units without controls keep refusing `not_calibratable`.
2. A corpus replaces the whole `controls.calibration` member, like verification authoring; the previous key stays
   reachable through the source pack and the correction log.
3. The mechanical writer keeps the pack's generator family; agy authors outside it, `--author` records attribution only.
4. Capture `--check` runs under the original attested capture build; freshness is never weakened.
5. Cohort build and inventory fields describe the EXECUTING tool; the captured producer environment stays separate
   provenance. Paid runs need a clean `commit:` build stamp; a dirty build may emit diagnostics, never run.
6. v1 inventories are conservative whole-runtime trees (worker src or dist by execution mode, resolved shared,
   database and benchmarks artifacts, runtime dependencies), domain-separated per role and recipe version. A narrower
   recipe is a new recipe version with coverage controls.
7. Legacy plans stay readable and replayable; a plan that fails measurement is regenerated and re-approved. No bypass.
8. Offline measurement proves local code, packed facts and deterministic configuration only; served-model identity and
   image readiness stay with execution evidence.

## PR order (each reverts alone, none migrates)

| PR | Scope | Review |
| --- | --- | --- |
| A | `bench key-calibration --pack --corpus --out --author [--judging-policy]`: strict corpus file, real `readControlCorpus` + `materializeUnit` for every included unit, capture- and grader-ready output, one correction entry, resealed key (inputHash unchanged), private no-replace publication, codes-only refusals. | high |
| B | `bench cohort` emit (`--pack --unit --runtime --vendor-dir`) and check (`--check-plan`): the measurement recipe per field (design map table), shared runtime-cohort derivation extracted from `buildRuntimePlan`, recipe version and hash in the receipt. No run gate yet. | xhigh |
| C | Enforcement: `dry-plan` verifies measured fields before the approval hash; `run` measures and compares before any store, experiment, reservation or port; preflight rechecks on resume; the child's ReadyFrame runtime facts checked by `verifyChildRuntime` before its run frame; judge build compared before calibration identities. | xhigh |
| R | Re-capture (added 2026-12-20): both captured packs fail source equality on main, because four of the 53 Haive worker files they record changed after capture commit `204d2c73` (PR 1540, PR 1551, PR 1555). After C lands, re-capture the sealed captured pack at one pinned commit (`bench capture --pack <sealed pack> --upstream <authoring.json> --producer-build commit:<sha>`, then `--check`); capture keeps the key and its corrections when seeds and pins are unchanged, and makes no model calls. Any later merge touching those files stales it again, so the paid run executes from the same pinned commit. | session |
| D | agy authors the `implement-a` corpus (Claude never reads it); `bench key-calibration` writes a new captured pack; capture `--check`, `bench validate`, the canary and runtime `dry-plan` pass; the pack lands in a PR left open for owner review (decision 26). Then `bench cohort` and `dry-plan` produce the plan hash for approval. | owner |

A and B are independent and may build in parallel; C follows B.

## Rollback

Revert C, then B, then A; nothing migrates. Disable paid admissions before reverting C. Plans built under a reverted
recipe need regeneration and re-approval; stored packs, observations and grades stay readable.
