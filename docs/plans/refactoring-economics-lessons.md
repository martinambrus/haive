# What "The Economic Benefit of Refactoring" offers Haive: what agents read, and refactors measured by it

> **Re-verified 2026-12-20: P0 shipped and browser-checked.** `c73f39d0e`, view `ebec41a74`. P1 waits for owner decisions D2 and D3.
>
> Implementation review: 2026-11-12 against `3426c8c34`; corrections are folded into the relevant sections.
> **In progress** 2026-11-28. P0 is built: the recording tranche (tally feeds, paths, versioned
> records and a convergent backfill) and the statistics tranche (the "Files read" card; its browser
> check is owed). The original measurement scripts and output are unavailable, so the
> same-population reproduction remains unverified.
> Initially assessed 2026-10-17. One source: Giles Edwards-Alexander, "The Economic Benefit of
> Refactoring", martinfowler.com (Exploring Gen AI), 30 July 2026. Four items, turned into phases.
> Later phases remain undecided. P0 gates the rest: without a record of what agents read there is no hotspot
> to refactor and no number to judge a refactor by. P2 is parked; P3 is the owner's decision. Keep
> this file current by editing the section a change belongs to.

## Context

The user asked what Haive could take from the article. Every Haive claim below was read on `main`
`ba51bf50c` on 2026-10-17. The measurements were taken on the dev install the same day, by scripts
kept untracked in `.claude/tmp/read-cost/` with their outputs; they are the reference P0 must
reproduce.

## The source

An application of ~150k lines (mostly Rust), written entirely by agents, had grown a 17,155-line
data-access file full of duplicated HTTP and JSON handling. The author planned a sequence of
refactorings and, after each one, gave a fresh sub-agent the same representative feature prompt (a
new store trait with three methods, implemented for the fake and the real store), recorded what it
read, and discarded its change.

- Input tokens per change fell from 159,564 to 27,360 (−83%); the largest file went from 17,155 to
  3,695 lines. Total code size stayed roughly the same, and output tokens stayed at ~1.7-2.5k. The
  saving came from the agent reading less code, not from there being less of it.
- Order mattered. The early extractions saved little, and one cost +17k; the large drops came from
  moving code into modules by domain, and the final split alone gave ~80k of the ~132k saved. The
  author's reading: a split helps only once duplication is gone and the code a change needs sits
  together; an arbitrary split makes the agent read several files instead of one.
- The agent chose refactorings poorly and needed a human to steer; the most valuable step was
  missed on the first pass. It applied refactorings with grep/sed scripts that broke indentation.
- Caveats the author states: one greenfield application, one representative change, token counts
  estimated as characters / 4, a price of $3 per million input tokens with no cache discount, and
  the cost of the refactoring itself unmeasured (upper bound ~5M tokens).

## Measured in Haive

Method: each tool result counts as characters / 4 times the number of later model turns in the same
context, since every later API call re-sends it; its life ends at a `compact_boundary` event. It is
attributed to a file through the read tool's path or a `cat`/`sed -n`/`head`/`tail` command line.

- **M1. Repository file content is 13.8% of agent prompt tokens** on the install (all tool results
  19.4%), over 2,722 claude-family runs with turns (16 excluded, M5). The median run is 0% (plan
  steps call no tools), p95 20.3%. By step (these per-step figures include the 16): 08 knowledge
  acquisition 28.7%, 08c review 18.7%, 07b 16.4%, 06c DAG execute 14.9%, 08b 14.3%, 07 14.0%,
  02-plan-coverage 2.0%.
- **M2. It is concentrated.** 1,223 distinct files; the top 20 hold 44% of file-read tokens. One
  file, `sites/all/modules/activit/d_inspection.inc` in one Drupal 7 project (12,797 lines, 712 KB),
  holds ~19% (~57M of ~307M weighted tokens), read ~1,400 times in 26 tasks, all on copies of that
  project: 18 on repositories since deleted, the rest on copies named for a model-comparison series.
  Repetition inflates the figure.
- **M3. Agents read through the shell.** `cat`/`sed -n`/`head`/`tail` results are 58% of tool-result
  tokens, claude's `Read` tool 9.4%, shell search 13.8%, the `haive-rag` MCP server 2.8%. Haive sees none of M1-M3 today:
  `tool_usage` (`cli-executor/tool-usage.ts`) counts calls by tool name, recognises a path only when
  it opens an agent or skill definition (`classifyReadPath`), and is fed `tool_use` blocks only,
  never tool results.
- **M4. Haive's own development sessions are flat.** Over 1,362 Claude Code transcripts (53.6B exact
  prompt tokens), file content is 10.4% of prompt tokens, and the most-read file, `step-runner.ts`
  (5,148 lines), is 1.8% of file-read tokens, about 0.19% of all prompt tokens. The first
  measurement that ignored compactions gave an impossible 231%; one session had 82.
- **M5. Usage of a killed run is wrong.** 16 runs show tool results above 100% of their recorded
  prompt tokens. The 7 claude-code ones all exited 137 with no `result` event, and their usage came
  from the live fallback in `queues/cli-exec/stream.ts`. Of the 25 claude-family runs with no
  `result` event (24 exited 137, one has no exit code), 22 record cache reads as one turn's value (`assistantCacheReadMax`: 2.84M stored
  against 83.7M summed per message) and cache writes about doubled (5.73M against 2.52M), because
  the fallback sums per stream event and one message spans several events. On finished runs the
  CLI's own `result` usage equals the per-message sum exactly (checked on e647071c, 05f88cc1,
  1fd709ca). The 9 grok runs finished normally; their cause was not investigated.
- **M6. The article's price does not transfer.** Cache reads are 73.4% of all tokens on the install
  (`docs/architecture/statistics.md`), so re-sent file content is mostly billed at the cache-read
  rate. Haive's per-invocation `cost` snapshot is the figure to compare, never tokens × the
  uncached price.

## Phases

### P0. Record what each run read

**Goal.** Per invocation: which repository files the agent read, how much, and how long each stayed
in context. Per repository: the files that cost the most, and which steps pay for them.

- **One tally.** Extend `createToolUsageTally`, the pure module the live collectors and the boot
  backfill both feed, so a live record and a backfilled one cannot disagree. New feed points:
  `tool_result` blocks of claude-family `user` events (size, keyed by `tool_use_id`), assistant
  message ids (turns, deduplicated by id), `compact_boundary` (a result's life ends), and codex
  `command_execution` items, which carry the command and its output in one item.
- **Paths.** The read tool's input keys (`CLI_TOOL_NAMES.readTools`), and `readerCommandPaths` on
  reader commands only (`cat`, print-only `sed`, `head`, `tail`, `nl`), with redirect targets such as
  `2>/dev/null` excluded. Normalised as `classifyReadPath` already does: the sandbox mount root and
  `.haive/worktrees/<name>` stripped. A path outside the repository (a CLI's own temp file) goes to
  one `outside` bucket, never dropped silently. Resolve shell paths against per-call absolute
  `cwd` before normalization. Codex exec commands start as fresh processes: if the item omits
  cwd, use the sandbox launch root (`SANDBOX_WORKDIR`, Docker `-w`). App-server uses its reported
  cwd. Persistent Claude-family/Grok shells need a reported cwd; without it, relative paths stay
  unattributed. Invalid cwd also leaves relative paths unattributed. Absolute paths can still
  classify. Cwd-changing chains, here-strings, here-documents and unsupported redirects stay
  unattributed. Any dollar sign, backtick or backslash inside a shell wrapper's outer double
  quotes makes the call unattributed, even inside nested single quotes. Every sed expression
  must be a known print/range form; file reads/writes, execution and unknown script commands
  stay unattributed.
- **Record.** A new `reads` key in `tool_usage`: per file `{ path, reads, chars, weightedChars }`,
  totals for all results and for file reads, `turns`, `compactions`, and `resultSeen` (whether the
  transcript held the CLI's `result` event). `weightedChars` is chars × later turns before the next
  compaction; where turns cannot be observed it is null, never 0. The file list is capped (D1) with
  an `omitted` count, so one runaway run cannot bloat the row. `InvocationToolUsage` and its mirror
  type in `@haive/database` change together. jsonb needs no SQL migration.
- **Backfill.** Implemented with the existing 10-second boot budget and batches of 25. Selects
  unexamined usage and missing, JSON-null, unversioned or older `reads` records. Each examined
  successful repair receives a versioned terminal coverage state, including `none` for
  missing reads when no transcript can be observed. Older numeric-version records without a
  transcript are kept and excluded from upgrade selection. Replay/update failures stay pending
  while later rows continue; an empty first page skips the count. Existing usage fields are preserved; a compare-and-swap lets concurrent writes win.
  No token usage or cost snapshot is rewritten. An elided transcript retains raw character floors
  but has unknown weighted exposure.
- **Statistics.** Built: a "Files read" card on the lazy Tools tab, served by its own endpoint
  `GET /m/statistics/files-read` rather than from `/tool-usage`, so it has its own request and
  failure and the existing payload is untouched. A repository is required: paths of different
  repositories are not comparable. Ranked by weighted tokens: path, reads, runs, tasks, estimated
  weighted tokens, and share of the repository's file-read tokens, plus each step's file-read share
  of its prompt tokens. A share's denominator is exact `token_usage` and counts only runs with
  `resultSeen` (M5). The estimate is labelled as characters / 4 beside the exact totals; n on every
  row, `n=` under `MIN_SAMPLES_FOR_TREND`, a dash where nothing is observable. It draws its own
  rows rather than using `RankedBars`, whose label truncation hides the end of a path. How it
  counts: [Statistics](../architecture/statistics.md), "Files read".

**Check.**
- Tally unit tests: a whole and a ranged read, a `sed -n` and a `cat` chain, a redirect that is not a
  path, a worktree path, an outside path, a compaction ending a result's life, a codex
  `command_execution` with output, an elided transcript.
- A backfill test: a row with `tool_usage` but no `reads` converges in one pass, and a second pass
  finds nothing.
- On the dev install, the backfilled totals reproduce M1-M3 to within a few percent of
  `.claude/tmp/read-cost/read-cost.out`; any difference is explained or fixed.
- Rollup unit test, route test, and a browser check of the section at desktop, tablet and phone
  widths, logged in, with real rows.

**Rollback.** Additive: a jsonb key, tally feeds, a backfill pass and a statistics section. Revert
the commits; rows keep a `reads` key that nothing reads. No migration.

**Measurement semantics.** `weightedChars` estimates repeated context exposure, not billable
tokens or dollars. A truncated transcript is not necessarily a numeric lower bound: missing
compaction boundaries can overstate a result's lifetime. Mark its weighted exposure unknown;
observed raw characters/calls can still be floors. Reconcile numerator and denominator over the
same observable runs, with per-provider coverage stated. Repeated message/content-block and tool
result events are deduplicated by stable ids. A shell call reading several files has one combined
output: unless the result carries file boundaries, put it in an unattributed multi-file bucket,
never charge the whole output to every parsed path. Unknown shell syntax stays unattributed and outside the repository-file total;
never execute shell text to discover a path. No file read is needed just to tally a result.

D1 is decided below. The implemented record has a bounded per-run file list, an aggregated overflow
bucket and explicit omitted counts, with an algorithm version on the record. Backfill selects missing or
older versions with retained transcripts, including JSON-null `reads`, and converges to an
explicit terminal coverage state. Existing numeric-version records survive transcript expiry.
It never rewrites `token_usage` or immutable cost snapshots. M5's fallback defect has since been
fixed (`assistantUsageByMessage` in `queues/cli-exec/stream.ts`); retain the historical caveat for
old rows rather than reimplementing that fix.

### P1. Measure a refactor by replay

**Goal.** The article's protocol, with Haive's exact usage instead of characters / 4: what the same
change costs before and after a refactor.

- **The change.** A past invocation that read the hotspot heavily, picked from P0: its stored prompt
  (`cli_invocations.prompt` holds `plan.effectivePrompt`, what was dispatched), CLI, served model
  (`model_identity`) and effort. A real change on that repository, not a synthetic prompt.
- **The runs.** That prompt in a fresh sandbox on two trees: A, the commit the original run saw, and
  B, the refactored commit. Each is a throwaway checkout that carries the original task's `.haive/`
  inputs the prompt names. Nothing is committed or pushed, and the checkouts are removed. At least
  three runs per tree, each on its own copy.
- **What is read.** Per run: `token_usage`, `cost`, P0's `reads`, turns, wall time, and whether the
  change was completed, judged by the repository's verify commands as 08 resolves them. A run that
  fails its checks is a failure with evidence; one that could not run is unknown, never a failure.
- **Decision rule, written before the run.** B qualifies when its completion rate is at least A's.
  Only then is cost compared: median prompt tokens and `cost` per completed change.
- **Size it first.** Every replay is a full agent run: runs × the source step's median `cost` from
  statistics, stated before running.
- Starts as a script run on the dev install, with no product surface (D3). It shares its machinery
  with `parsimony-lessons` P3, which replays one task with another model where this replays it on
  another tree (D2).

**Check.** One replay pair on a fixture repository with a deliberately split file: both arms
recorded, medians and spread reported. A dry run proves nothing is committed or pushed and every
checkout is removed. Before the first real replay, a zero-token recorder run confirms the stored
prompt is what the CLI receives after the adapter adds the MCP surface and the global-KB digest.

**Rollback.** Replays run in throwaway checkouts and write only their own output; nothing in the
live workflow reads them. Delete the script and its output.

### P2. A refactor task type for read cost (parked)

**Reopen when** P0 shows, on a live repository (not a benchmark copy), a file holding at least 10%
of that repository's file-read tokens across at least five tasks in 30 days.

- An admin-composed task type (`docs/architecture/task-types.md`): prompt-template steps are data
  and need no rebuild.
- Input: one hotspot file from P0's view.
- Steps: an analysis agent proposes an ordered refactor plan under the article's rules (remove
  duplication before splitting; split by domain so the code one change needs sits in one small
  file, never by size alone; keep tests beside their modules; behaviour unchanged and tests green
  after every step; one refactoring per commit). A human gate approves or edits the plan, because
  the article's agent chose refactorings poorly and missed the most valuable one. Then the steps
  are implemented one at a time with verification after each, and the usual review runs.
- The acceptance number is P1's replay, before and after.
- Not built until P3 has run the same rules by hand once.

**Rollback.** One task-type row: disable it, or delete it while no task uses it.

### P3. First use: `d_inspection.inc`

The owner's decision (D4): the file is the user's client code.

- If yes: an ordinary workflow task on that repository, with P2's rules in the task description and
  no new type. Measured with P1, replaying a past invocation from M2.
- It settles whether the article's result holds on a real Haive repository, and its outcome is the
  evidence P2's reopen needs.
- Read P0's per-repository view first: M2 is inflated by benchmark copies, and the live repository's
  own figure decides whether the refactor is worth it.

**Rollback.** An ordinary workflow task; its commit reverts like any other.

## Not taken

- **Splitting Haive's own large files to save tokens.** M4: the ceiling is a fraction of a percent
  per file.
- **The article's dollar figure** (M6).
- **Characters / 4 as the token measure where exact usage exists.** P0 uses characters only to split
  a run's exact total between files.
- **A "file too large" review finding.** M2 rests on one file in one project; nothing shows size
  alone predicts read cost. P0's data first.

## Not verified

- Whether claude-code clears old tool results without logging a compaction. If it does, the
  weighted figures overstate.
- Paths parsed from shell commands are a heuristic. Unknown syntax and missing persistent-shell
  cwd lose attribution. Conversely, Codex exec can override its per-call workdir without echoing
  it in JSONL; the launch-root fallback can then attribute a relative path to the wrong repository
  file or miss that it is outside. Per-file attribution is therefore not a guaranteed floor.
  Codex raw reads are attributed, but its weighted exposure remains unknown without request turns.
- Why 9 grok runs show results above their recorded prompt tokens (M5).
- The article was read through a summarising fetch of its page, not verbatim. Its per-step numbers
  are as reported there.

## Open decisions

- **D2.** One replay harness for P1 and `parsimony-lessons` P3, varying the tree or the model.
- **D3.** P1 as a dev-install script only, or a product surface later.
- **D4.** Whether to refactor `d_inspection.inc` at all (P3).

## Decided

- **D1 (2026-11-16).** Keep at most 50 files per invocation, ranked by `weightedChars`, then
  `chars`, then path for stable ties. Unknown weights rank by raw characters. Aggregate the rest
  in one overflow bucket with its distinct-path `omitted` count and complete counters. The task
  usage panel does not list files in this tranche. Record algorithm version 1; backfill missing,
  JSON-null, unversioned and replayable older versions into explicit terminal coverage states
  without rewriting token usage or cost snapshots. Preserve older versioned evidence when its
  transcript is unavailable.

## Found, not fixed

- The original `.claude/tmp/read-cost/` scripts and `read-cost.out` are absent from this checkout
  and the host paths searched. The original row selection cannot be reconstructed from the plan.
  The historical M1–M6 figures above remain historical, not a claimed reproduction. A fresh
  SELECT-only replay of retained logs started before 2026-10-18 examined 5,819 runs, including
  1,785 Codex runs. Of the 4,034 Claude-family/Grok runs, 3,820 had complete weighted exposure,
  a result event and positive prompt usage. Their known repository-file exposure is 13.33% of
  prompt tokens and all tool exposure 26.38%, against the historical 13.8% and 19.4%.
  Current top-20 path concentration is 71.29%. Reader-like shell output is 15.33% of all tool
  exposure: this parser category includes unsupported or unattributed reader commands and is
  not a file-attribution share. Shell output actually attributed to repository files is 0.57%
  of all tool exposure; native `Read` output is 39.68%. All three shares were recomputed.
  The original population had 2,722 runs, and the replay's retained attributed path lists contain
  no `d_inspection.inc`, its leading hotspot. Truncated logs, missing message ids and runs without a result stay out
  of the weighted denominator. Codex has zero eligible weighted runs and enters none of those
  prompt-share percentages; its raw exposure is reported separately below.

  The same historical window, split by provider (percentages are estimated weighted characters
  / 4 divided by exact prompt usage over that row's eligible runs):

  | Provider | Examined runs | Weighted-eligible runs | File / prompt | All tool / prompt |
  | --- | ---: | ---: | ---: | ---: |
  | claude-code | 3,151 | 2,981 | 9.62% | 16.55% |
  | ollama | 385 | 360 | 22.48% | 27.80% |
  | muse | 257 | 257 | 23.22% | 31.47% |
  | openrouter | 18 | 14 | 29.57% | 34.28% |
  | grok | 223 | 208 | 41.98% | 148.83% |
  | Claude-family, excluding Grok | 3,811 | 3,612 | 11.42% | 18.21% |
  | Codex | 1,785 | 0 | unknown | unknown |

  No retained zai, amp, gemini or antigravity logs occur in this window. Grok's exposure above
  100% remains a diagnostic discrepancy (M5), not a trustworthy prompt decomposition. The replay
  also reports the all-retained population and separates every provider family and Codex transport.
  Across all retained logs, 5,901 runs were examined: 4,074 Claude-family/Grok runs and 1,827
  Codex runs. The 3,858 weighted-eligible runs are all Claude-family/Grok; their file/prompt
  share is 13.31% and all-tool/prompt share 26.33%. Codex comprises 1,615 observed exec runs,
  41 observed app-server runs and 171 without an observable tool-bearing event. Six Codex logs
  are elided; all 1,827 have unknown turn counts. No retained logs from other provider families
  occur in this population.

- **Codex exec launch-root fallback.** A SELECT-only inventory of all 1,827 retained Codex runs
  found no cwd/workdir on 52,498 completed exec command items and no structured function-call
  arguments or other per-call cwd that could be paired with them; all 164 app-server command
  items reported cwd. Before/after is the same retained stream replayed with the previous
  conservative rule and the exec launch-root fallback plus the wrapper guard:

  | Raw file exposure | Before, characters | After, characters | Share of that row's tool output, before → after |
  | --- | ---: | ---: | ---: |
  | Exec command items only | 21,463,938 | 131,474,972 | 4.53% → 27.74% |
  | Exec, commands and MCP | 100,007,129 | 210,018,163 | 16.27% → 34.17% |
  | App-server, commands and MCP | 371,514 | 371,514 | 28.16% → 28.16% |

  Exec command output totals 474.00M raw characters; all exec tool output totals 614.70M.
  The command-only file-read count rises from 2,056 to 13,921. All exec raw totals include
  observed floors from elided logs; excluding elided logs, file exposure moves from 91.85M
  to 201.86M characters out of 603.80M. All command-item output happens to be in non-elided logs.
  These are raw character counts, not weighted exposure or billable tokens. Codex does not
  supply per-request turn counts, so weights remain null. An unreported per-call workdir
  override remains a risk of attributing a relative path to the wrong repository file or
  missing an outside read. A `cd`/`pushd` command stays unattributed. App-server keeps its
  reported cwd and has no launch-root fallback.

- **Persistent-shell cwd remains conservative.** None of 22,021 shell-call events in the
  historical window's weighted-eligible Claude-family/Grok runs reported cwd. A separate
  comparison with the current reader grammar unchanged isolates this rule: it leaves 41.08M
  weighted characters unattributed, 2.99% of otherwise attributable repository-file exposure
  across Claude-family plus Grok, 3.69% for Claude-family alone and 5.00% for claude-code.
  Init and launch directories cannot establish a persistent shell's later cwd. Absolute reads
  still classify. This loss is deliberate; it is not silently extended to fresh Codex exec
  processes.

- **Reader grammar remains conservative.** In the historical weighted-eligible population,
  outside holds 365.85M weighted characters: `/home/…` contributes 363.27M (99.29%), `/tmp/…`
  2.57M (0.70%); `/haive/…` and `/var/…` together contribute 9,215. Unattributed holds 389.53M:
  pipeline/OR syntax contributes 252.24M (64.75% of the bucket, 9.55% of all result exposure),
  other unsupported or mixed syntax 123.52M (31.71%), and expansions 8.18M (2.10%).
  The leading redacted shape is `sed -n <arg> <arg>` at 15.30M (3.93%); the cwd-changing shape
  `cd /haive/… && sed -n <arg> <arg>` holds 11.25M (2.89%). These shapes are not proof of file
  content. Remaining commands containing `>&` hold 3.51M (0.90%); that is a first-match syntax
  label, not a causal diagnosis. Home expansion alone holds 12,040 (0.0031%). Pipelines and
  cwd-changing chains stay unattributed. Widening attribution needs separate evidence because
  combined search/listing/file outputs cannot safely be apportioned. The replay reconciles
  every outside and unattributed character, with Codex raw buckets separate from the weighted
  buckets. Only first path segments, redacted command shapes, field names and aggregate counts
  were saved; no file content or complete argument values were retained. These conservative
  buckets do not prove that file reads dominate prompt cost.

- **Historical killed runs recorded wrong token usage** (M5). Fixed in the current
  `assistantUsageByMessage` fallback; the original defect was in `queues/cli-exec/stream.ts`
  (`getTokenUsage` fallback): cache reads as the largest single turn, other buckets summed per
  stream event. The remedy is to sum the four buckets once per `message.id`, as the CLI's own
  `result` does. That fix is outside this plan; P0 does not wait for a historical rewrite, since its shares
  count only `resultSeen` runs. Stored rows are not rewritten, because `cost` is an immutable
  snapshot.

## Relation to other plans

- `parsimony-lessons`: P3's same-task replay is P1's harness (D2). Its change-size counter (P0
  there) can show whether a refactor kept code size flat, which is the article's "same code, read
  less".
- `rag-retrieval-improvements`: P0's per-run file-read share could serve as an outcome measure for
  retrieval changes, since better retrieval should mean less reading.
