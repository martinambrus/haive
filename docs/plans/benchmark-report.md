# Benchmark comparison report and calibration reuse (T867, after G3)

> Status: approved 2026-12-21 under the owner's overnight rule (decisions 42, 44 and 45: recommendations auto-accepted; zero
> spend). Design from a Codex read-only map on main `ca01f84c7` (`.claude/tmp/codex-run/SB-PREQ/t867/report/codex-1/last.txt`).
> B1 (`bench report`) is built first; A1/A2 (calibration reuse) follow. No paid call happens in any PR.
> B1 built 2026-12-21 with `bench composition` added (a saved dry plan cannot reproduce the composition hash), a
> `unit_mismatch` reason and a third gated CI leg; merged #1569. A1 built 2026-12-21 (contracts, validator, bounded
> read, migration `0003`; see benchmarks.md "T867 A1"); merged #1570. A2 built 2026-12-22 (see benchmarks.md "T867 A2").
> B2 not started.

## Why

G3 run 6 (plan `16fd4e3e`, Sonnet 5.5 low, k=2) gave the first judged grades, and the A/A pilot (plan `ee43dc59`, medium, k=4)
measures the noise floor on the same pin. Two things stand between those runs and an effort comparison:

- Nothing reads them as a comparison. The module's routes (`modules/benchmarks/src/routes.ts` `/pack` .. `/grades`) list rows;
  P4 item 6 and P5/P6 of `step-benchmark-suite.md` require per-cell means, coverage, the pilot floor and intervals.
- Every experiment re-pays its judge calibration (14 calls per unit on `implement-a`): reuse exists only on resume
  (`benchmarks.md` "Finalized calibration and candidate rows are reused on resume"). A k=2 cell costs 20 calls fresh, 6 reused.

## Decisions (recommended answers, auto-accepted)

1. Calibration source: explicit and pinned in the approved plan; discovery may suggest one; no execution-time substitution.
2. Reuse requires the full key hash; the existing weights-only replay is unchanged.
3. No calendar expiry: disclose source timestamps and the cloud-alias drift limit; known drift needs fresh calibration under a
   new approval; never an automatic paid fallback.
4. Floor: the pilot's observed range `R_p` (frozen before comparisons are read), with the sample SD `s_p` shown too; intervals
   are exploratory 95% t with the pilot's 3 degrees of freedom (`t = 3.182`).
5. The running pilot gives the floor only to experiments whose recorded comparison identities match (same build, pack, judge);
   build pins are never weakened to carry it across.
6. Report inputs include the saved dry plans; where a plan is missing, cells are descriptive with a stated limitation.
7. B1 first, then A1/A2, before the next matrix build. Web page, topic aggregation and sharing come later.

## B. Comparison report

The calculation is pure and lives in the benchmarks module (new report contracts and calculation files, exported on a
subpath); the worker's `bench report` command loads a strict specification (arm experiment ids, the pilot experiment, the
comparison axis = effort within one model and CLI configuration, retained dry plans) and reads the stored rows in one
read-only snapshot. It never opens the run runtime, credentials, Docker or replay.

- **Cell:** one contestant configuration over one pack/input/key, unit, environment and grading protocol; effort and its
  source are part of it. Experiments are separate cells unless explicitly pooled and compatible; runs deduplicate by id.
- **Compatibility:** a versioned effort projection keeps every pin fixed except effort and its representations (provider,
  runtime, tool policy, the composition and cohort hashes they move) and design fields (k, slots, caps, calibration source).
  Retained plans are checked against the stored plan hash; missing evidence gives descriptive cells and a refusal to compare.
- **Grades:** the current head per run (ambiguous heads refused); the mean counts complete eligible grades, structural
  `invalid_output` zeros and native final grades; pending, unavailable and unresolved grades are excluded and counted.
- **Per cell:** mean, n, contributing ids and planned coverage; outcomes; structural breakdown; judge identity; calibration
  provenance and coverage; disagreement versus unanimous `unclear`; median tokens, billable and notional cost and recorded
  CLI duration, each with its coverage. Calibration observations are counted once across the report.
- **Pilot:** four distinct eligible grades or "insufficient variance evidence"; `s_p`, `R_p`; cell interval
  `mean ± t·s_p/√n`; difference `D ± t·s_p·√(1/n_A + 1/n_B)`. Inside the floor reads "no difference detected at this budget";
  beyond it names the floor and is still exploratory.
- **Output:** readable text and canonical JSON; ids, counts and scores only, never key, rubric, fact, control or reply text.

PRs: **B1** the calculation and `bench report` (this plan's first PR). **B2** bounded api reads, a module page and the P5
HTML snapshot from the same DTO. Deferred: bundle ingest, topic aggregation, bootstrap and holdout views.

## A. Calibration reuse across experiments

A plan may declare a calibration source: the source experiment, its ordered calibration observation ids and a digest of their
request/result identities and artifact hashes. `dry-plan` loads the source read-only, recomputes qualification with the
existing gate and, on a hit, declares no calibration slots (candidate slots unchanged); a miss refuses rather than turning
fresh. The source choice and digest join the plan hash. A hit requires identical pack id, input and key hash, unit, the
complete control set from one experiment (each control and order dispatched once, finalized, clean, exact vector), the same
qualification key, policy, binding and family map, the same judge model, CLI, image, build, effort and execution projection,
and current family eligibility. Admission re-checks the source before candidate reservation; the combiner re-qualifies.
Historical calibration spend stays on its own rows; a consumer adds none.

PRs: **A1** source contracts, bounded reads, pure validation and an additive module migration `0003`; no dispatch change.
**A2** dry-plan, run, admission, replay provenance and status wiring. Deferred: automatic source selection, cross-install
reuse, semantic-only key matches.

Build caveat: the qualification key binds the judge build, so calibration made before A ships is not reusable after it;
reuse pays off from the first calibration on the new build.

## Rollback

B is read-only: revert the PR. A: stop new reuse admissions while code that settles outstanding calls stays; a migration is
never reverted (roll forward); an approved reuse plan is never reinterpreted as fresh.

## Docs to update

`docs/architecture/benchmarks.md`: the read API and `bench report`, the calculation contract, the G3-1 slot claims and resume
reuse (A). `step-benchmark-suite.md` P4 item 6 (floor, confidence, formulas, missing data) and line ~1195 ("exact live
calibration" means evidence from qualified live calls, not repeated per experiment).
