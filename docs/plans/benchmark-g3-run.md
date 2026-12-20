# Benchmark G3: the real `bench run` chain (T867 G3, C6)

> **Built** 2026-12-20, zero spend (PRs #1538-#1547; leftovers #1548-#1553, board T871/T872). The first paid run waits for
> the owner's approval. The status below is the plan as approved.
> Blocked 2026-12-20 on two prerequisites (no judge calibration corpus in the gemini-v1 pack; caller-typed cohort fields):
> `docs/plans/benchmark-g3-prereqs.md`.
>
> Status: approved 2026-12-19 night (owner Q&A: design and build zero spend overnight, recommendations auto-accepted).
> Design from a Codex read-only map on main `de146aa5e` (`.claude/tmp/codex-run/SB-PREQ/t867/g3/design-1/last.txt`);
> session re-checked the null task id at `observation-executor.ts` ~:289, `execute_unwired` at `judge-port.ts` ~:254 and the
> replay key default at `replay.ts` ~:161. Board T867 tracks progress. No real run, credential or spend happens in any PR.

## Goal

`bench run` composes a real contestant observation, its protected verification and its judged grade through production
code, so the only things left before a paid run are the owner's `bench credential register`, the owner's choice of judge
model and budgets, and the owner's approval of the plan hash. Today `bench run` refuses `runtime_not_wired`
(`bench-commands.ts` ~:508) because `productionBenchDeps()` has no port (`bench-runtime.ts` ~:31), the judge port has no
`runChild`, and plans record `judgeSlots: []`.

## Facts the design rests on

- `createProductionObservationPort` (`production-observation-port.ts` ~:241) already builds broker, pack loader,
  preparation, finish, private stores and the child runner from `ProductionPortInput` (~:65-78); it has no caller.
- Pricing needs the application `Database`; `openProductionStore` closes it after opening the module database
  (`bench-runtime.ts` ~:8-23).
- Verifier pins come only from `loadVerificationSource(pack)` (image, plan digest, verifier hash; `verification-source.ts`
  ~:70-113); the observation port compares them with `cohort.images.verifier` and `cohort.implementation.verifierHash`.
- The cohort has no retrieval-image field; `buildCohort` hashes caller-supplied values (`cohort.ts` ~:59-105).
- Benchmark execution passes a null task id (`observation-executor.ts` ~:289); Claude-family project-settings protection
  refuses a null task id (`project-settings.ts` ~:25), so a Claude contestant with a repository mount cannot run.
- The judge dispatch stamp precedes scope proof and credential acquisition (`judge-port.ts` ~:444,
  `judge-admission.ts` ~:469), so a proof failure settles `unknown` instead of leaving the slot resumable.
- `bench replay` calls plain `replayRun` (`bench-commands.ts` ~:706); `replayJudgedRun` (`replay.ts` ~:489) exists.
- `verifyMs` is 600,000 and `finishMs` 900,000, unmeasured (`observation-port.ts` ~:91; benchmarks.md "measure before G3").

## Decisions (recommended options, auto-accepted)

1. A lazy `openRunRuntime` dependency in `productionBenchDeps()`, called only inside `bench run` after the approval and
   account checks; `deps.port` stays the test seam. `dry-plan`, `status`, `replay` and `credential` never build an
   execution port.
2. A secret-free `--runtime <file>` document (six image ids, transport, limits, contestant profile, judge profile and
   account ref, judge limits, judging options, envelopes) plus `--vendor-dir`; `run` also takes `--registry-dir`. Both
   `dry-plan` and `run` derive the same effective plan from it before the approval hash.
3. The judging policy (family map, judge options, corpus and context-admission recipe) is a versioned content-addressed
   artifact blob referenced by the existing `cohort.judge.policyHash`; replay loads it and refuses specifically when it is
   missing. No migration.
4. Candidate context must equal the selected calibration unit's neutral context (checked before admission).
5. Replay key: explicit `--key-hash` wins; else the run's unique unsuperseded head key; the run key only when no grade
   exists; ambiguous heads refuse.
6. Refusals no judge call repairs (`corpus_invalid`, `not_calibratable`, `author_family_unavailable`,
   `contestant_unknown`, `identity_refused`, `unqualified`) never schedule a call; routing branches on `code`.
7. Human-authored packs keep refusing `author_family_unavailable` (owner, C6 item 5). Concurrency 1 for the first G3.
8. Retrieval-on cells run as separate approved plans where cohort or transport differ; a new retrieval-image cohort pin
   and a composition digest are optional for legacy cohorts (legacy hashes unchanged) and required for new plans.

Owner decisions before the paid run (not needed to build): judge model, CLI version, image and account; contestant,
calibration and candidate budgets.

## PR order (each reverts alone, none migrates, inert until G3-6 connects the command)

| PR | Scope | Review effort |
| --- | --- | --- |
| G3-0 | Verifier timing: measure `bench verify-canary` cold and warm on both captured packs' units plus a synthetic changed-file candidate through the production finish path; set `verifyMs`/`finishMs` from the measurement with margin. **As built** (2026-12-19): 28-47 s per two-lane canary for real packs (4-9 calls per lane); the caps' worst case (320 calls, about 9.5 minutes) sits at the edge of `verifyMs`, accepted since no pack nears it, so both bounds stay; recorded in benchmarks.md, no code change. | high |
| G3-2 | Task-less project-settings protection for benchmark invocations over the held repository and frozen policy; settings-write denies and containment kept; no live repository grant borrowed. | xhigh |
| G3-1 | Runtime document and judging-policy blob schemas; `dry-plan`/`run` flags; derived verifier, egress, limits, retrieval and composition pins; judge and calibration slots and budgets in the approved plan. | high |
| G3-3 | Judge `prove` before the dispatch stamp, releaseable proof, judge scope and credential recovery in `bench recover`. | xhigh |
| G3-4 | Production judge launcher on the existing isolated child launcher, executor and stdin frames; private stores outside the judge sandbox. | xhigh |
| G3-5 | `openRunRuntime`: command-scoped pricing handle, judge store port, image inspection, every handle closed on every path; pre-send price and envelope check for both roles. | xhigh |
| G3-6 | The `bench run` chain: native replay, pending grade, calibration through admission, qualification, candidate pair, `replayJudgedRun`, result event; policy publication; resume never resends a stamped call. | xhigh |
| C6-1 | Replay routing: judged route when judge evidence exists, no plain fallback on partial evidence, the decision 5 key rule, the stored policy, `restoreBaseFromPack` shared by both routes, `code`-aware refusals. | high |
| C6-2 | Gated DB-backed judged-replay chain test (`worker test/benchmark-replay-judged-db.test.ts BENCHMARK_REPLAY_JUDGED_TEST_URL benchmark_replay_judged_test pg`) plus its CI row. | high |

G3-0 and G3-2 touch disjoint files and may build in parallel; C6-1 follows G3-1 (it loads the policy blob).

## Zero spend

Every control uses synthetic packs, stub CLIs, scratch databases and local images; no test registers a credential. The
existing gates stay: plan approval hash (now covering judge runtime and budgets), account match, broker preflight
(`ref_unknown` on the empty registry), image inspection, contestant proof before the stamp (judge proof added in G3-3),
judge admission, the admission ledger. G3-5 adds a pre-send price and envelope check: a missing price is unknown, never
zero.

## Rollback

Revert in reverse order. G3-6 first: stop admissions, run `bench recover` for owned resources, then revert the command
connection; observations, artifacts and grades stay readable. No migration, no rewritten grade. Plans approved under a
reverted runtime schema need regeneration and re-approval.
