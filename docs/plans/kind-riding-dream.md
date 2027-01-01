# Deep Project Analysis — a resellable Haive module

> **Read-only slice implemented; remediation not implemented; reviewed 2026-12-31 against host
> `b7b545904` and module `bdf5cf8`.** The module and task-type foundations ship; use
> [Modules](../architecture/modules.md) and [Task types](../architecture/task-types.md)
> as the implementation contracts. Snapshot issuance and mounts, guarded run-list spans, a module
> fix-loop target, record-and-continue DAG outcomes, per-seat fan-out, provider-refusal handling
> and the step-ownership guard ship. The module implements `scan-scope`, `scan-analyze`,
> `scan-verify`, `scan-record`, `scan-group` and `scan-report` for HEAD scans; remediation remains to build.

## Context

Haive's quality machinery is change-scoped: `08c`, `08c2` and `08d` review the diff a task produced,
and only `07_7-secret-sweep` reads the whole tree. Nothing answers "what is wrong with this project",
which is the question `docs/SECURITY-COVERAGE.md` now openly records as uncovered.

The user has a prior workflow for exactly this (`deep_project_analysis.zip`): N CLIs audit a codebase
in parallel across ten dimensions, a synthesis agent consolidates into one report, and the loop
repeats until nobody finds anything. Its taxonomy is excellent. **Its loop failed.** The included
real output reached **v79 with 502 remediation tasks and, by its own header, "ZERO code changes
deployed"**, a 1.35 MB single file it calls an "OPERATIONAL USABILITY CRISIS", and 43 audit sections
escalating into "Black Swan", "Post-Quantum", "Geopolitical" and "Universe Simulation" reviews.

That is a design defect, not model misbehaviour: convergence required agents to return *empty*, while
the synthesis step struck agents that returned empty as "Zero Value". Survival and termination
pointed in opposite directions, and the report was instructed to stay a SINGLE file, so it grew until
it no longer fit a context window.

**This plan ports the taxonomy and discards the loop.** It ships as `@haive-module/deep-analysis`, a
paid module distributed through a private registry.

**Source lives in its own private repository (DECIDED 2026-11-14).** The module is developed in
`martinambrus/haive-module-deep-analysis`, a private GitHub repository created before any module code
is written. The haive repository is public and holds none of it: no module code, prompts, toolbox
image, fixtures or tests. This module and the translator (`translator-module.md`) are the first
external modules, so building them is also the first end-to-end test of the external-module path.
Each gap they find is filed and fixed in core, never worked around inside the module.

- Split: the core changes listed under "Core changes this needs" land in haive as generic,
  module-agnostic capabilities with their own tests, naming no module id. Everything module-specific
  lands in the private repository.
- Core prerequisite: external clones live in ignored `external-modules/<id>/`, with selection and
  dependency resolution in ignored local files; public first-party modules remain under `modules/`.
  The CI public-reference check guards tracked install/runtime wiring, reading the public set from
  `public-modules.json`; unlisted tracked module folders fail, and prose and synthetic test examples
  are exempt.
- Development: clone the private repository into `external-modules/<id>/` of a haive checkout, then
  `pnpm module add <id>`, `pnpm install`, `pnpm build` and `pnpm docker rebuild`.
- Module CI: the core packages are never published (`pnpm.overrides` pins them to `workspace:*`), so
  the module repository's CI checks out haive at a pinned release tag, places the module at
  `external-modules/<id>/`, adds it locally, and builds and tests it there
  (`scripts/templates/module-repo-ci.yml` pins a full SHA or a later tag). The private repository
  has its scaffold and CI workflows. The host's external-module CI reads `HAIVE_EXTERNAL_MODULES`
  and its scoped token from the owner's GitHub configuration, which covers the translator alone
  (TASKS.md T808, 2026-12-18); local CI is accepted for the slice-1 stack (T957, owner #139/#141).
- Release: a tag in the private repository publishes `@haive-module/<id>@<version>` to GitHub
  Packages with restricted access; entitled customers receive it through the vendor channel build
  below. A published-image install can instead pin the private repository as a git install source
  with an access token ([Modules](../architecture/modules.md), "Install sources").

**Foundations now shipped (2026-11-12).** The historical dependencies were: `serialized-chasing-thacker` (module system,
incl. its distribution and module-contributed-steps rules) and `rippling-wibbling-puffin`
(data-driven task types, incl. its module-step composition and dangling-reference rules). Neither is a runtime dependency of the other for this module — it needs `./steps` from
the first and the composable catalog + task-type seed from the second.

`purring-marinating-peacock` (multi-model fan-out) is a third dependency and the only OPTIONAL one:
`deep_scan` must run correctly single-model and merely improve when that plan's Phase 2b exists. See
`scan-analyze`, which is where the two compose.

## What the module ships

Package `@haive-module/deep-analysis`, `files: ["dist"]`, published to GitHub Packages, installed as
a dependency of api + worker (registry token via BuildKit secret — see "Distribution and
entitlement" in `serialized-chasing-thacker.md`).

That install path presumes the customer can REBUILD api+worker, which a published-image install
cannot. DECIDED 2026-09-07 (`serialized-chasing-thacker.md`, "DECIDED — a published-image install
gets PER-CUSTOMER images built by the vendor"): for such a customer the VENDOR builds api+worker
with this module in and publishes a private per-customer tag. So the `pnpm module add` path above is
the DEV-IT story, and the shipping story for a paying customer is a per-customer image derived from
the base release. Nothing about what this module SHIPS changes; what changes is who runs the build,
and that revoking the entitlement stops the next image being built.

- `./manifest` — `schemaVersion`, `composableSteps` (one entry for each of the module's own steps:
  the loader refuses an entry that is not one of them, core steps carry their entries in core, and a
  static seed is composition-checked only when every step has one), `taskTypes` (the `deep_scan` seed),
  `miningSeats`, `nav` + `pages` (dashboard widgets), `taskTabs`, `ownsDatabase`, `hasWebPages`
  and `globalSettings`.
- `./steps` — the pipeline below.
- `./routes` — read API under `/m/deep-analysis` backing its dashboard and report tab, plus its one
  write: lifting an ignore (see `scan-triage`). The loader authenticates these routes; each route
  also constrains finding and task ids by the owner's repository.
- `./web` — the report's task tab (see `scan-report`).
- `./execution-predicates` — the predicates its guarded spans use (remediation; see Core changes).

The stored task type slug is `deep-analysis__deep_scan` and its step ids are
`module.deep-analysis.<local>`; this plan writes the local names. A module task type is selectable
only while the admin switch `config:taskTypes:moduleEnabled` is on (default off). The seed keeps
`selectsOwnProviders` false, so the task-level CLI choice that `scan-group` uses exists.

The dashboard is worth calling out as product value, not decoration: the module would provide a repository scan dashboard, which core does not offer.
Core gates/statistics already consume review findings; do not assume this module is the first
reader or change their telemetry semantics.

## The pipeline

One task type, `deep_scan`, composed of module steps plus core steps from the catalog.

**First slice (DECIDED 2026-12-26: HEAD only, no triage).** It is read-only:
`scan-scope`, `scan-analyze`, `scan-verify`, `scan-record`, `scan-group` and `scan-report` (a task tab
and its read routes), over the repository's checked-out HEAD only. It has no target choice, no triage,
no remediation and no core tail; those come later.

**1 · `scan-scope`** — detect + form, and the only step that runs before any CLI fans out.
**Every dimension is optional.** The set is `REVIEW_DIMENSIONS` (`shared/src/review/dimensions.ts`)
— the same fourteen every reviewing step already scores a change against — plus **coherence**,
**comment-debt** and **dead-code**, which the module owns. Seventeen in total, individually
selectable, none mandatory or implied, and there is no "scan everything" path that skips the form: an
empty selection dispatches nothing rather than falling back to all seventeen.

**Import that constant; do not re-list the names.** This plan was written before it existed
(`3741548b` 13:58, `99c176df` 15:15, both 2026-09-04) and its prose list had already drifted: it
omitted **accessibility, internationalization, backward compatibility and privacy / compliance**,
and wrote `developer-experience` as "DX" — a third spelling of the one name the constant was created
to settle, which is the exact failure it ended (the same fourteen were hardcoded prose in five files
and eleven sites, worded three ways). A module that restates the list reintroduces that drift, and a
fifteenth core dimension would then silently not be scanned. `resolveReviewDimensions` also already
does what the form needs — canonical ordering, unknown-id tolerance, NULL-means-all.

**All three module-owned dimensions stay OUT of the core constant, for three different reasons.**
Coherence, because no change-scoped reviewer can score it (that is the dimension's whole argument,
below): putting it in core would list it on `06-run-config` and in the repo policy where nothing
would ever review it, and 07b's `## Not reviewed` disclosure would then be wrong, since it reports a
dimension as unscored only when it was deliberately excluded. Dead-code, because change-scoped
dead-code detection ALREADY EXISTS outside the fourteen — it is 07b's Step 5, which reports the
code a change made unused and edits nothing — so a core entry would duplicate a protocol step that
is already there and give the same job a second, weaker home. Comment-debt, because adding a fifteenth core entry re-numbers and re-indents
`numberedDimensionBlock`, which `dimensions.test.ts` asserts byte-for-byte against the original 07b
literal precisely because every install that has not touched the setting still renders it — a prompt
regression for everyone, to serve one module. That last reason binds all three.

**Two of the four missed dimensions carry change-scoped criteria and must be restated** for a
whole-tree read, or the agent is handed a prompt pointing at steps `deep_scan` does not have:
`internationalization` is literally "cross-reference Step 6 findings", and `backward-compatibility`
is "renamed functions/hooks/services have all callers updated (cross-reference Step 4)". Whole-tree
those become, respectively, user-facing strings going through the project's translation layer with
no hardcoded locale/currency/date assumptions, and a public surface that is versioned or additive
with a migration path behind every deprecation and schema change. The other twelve read correctly
as-is. Under a diff target (see Scan targets) the restated criteria apply inside the scope fence,
and `backward-compatibility` gets its original question back — callers and consumers of what the
target renamed or removed, wherever they sit, which the fence already counts as blast radius. Keep
the constant's `id` and `label` either way — they are what `review_findings.raw` carries as
`dimension` and what the dashboard filters on.

Detect seeds a proposed set from the repo's own dimension POLICY (`repositories.review_dimensions`,
NULL = all fourteen), read through `ctx.db`, rather than asking cold — a repo that has already scoped
accessibility out of its reviews must not get it pre-ticked here. The onboarding tech inventory
(`onboarding/_tech-inventory.ts`) is worker-only and not exported to modules, so it does not narrow
the seed. `coherence`, `comment-debt` and `dead-code` are not in that policy and seed on. A seed is a
pre-ticked box the user can clear, never a floor. Also on the form: the **target** — the whole
project, one branch's changes, one commit or a range of commits (see Scan targets; the first slice
fixes it at HEAD) — a path scope (whole repo or subtree) that narrows any target (later slice), and
a **budget** in agent invocations.

**2 · `scan-analyze`** — `agentMining` fan-out, **one agent per selected dimension over the whole
target** (not per component). Seventeen dimensions is at most seventeen analysis invocations per slice — a
target is one slice unless it is a diff too large for one prompt (see Scan targets) — queued
under the configured per-task and global resource limits (5 is a historical cap, not promised
parallelism); per-component splitting of a whole-tree read is a later
refinement for a dimension that times out, not v1. Each agent returns structured findings (`path`,
`line`, `severity`, `dimension`, `issue`, `fix`) and carries `REPO_IS_DATA_LINES` from
`@haive/shared/step/prompts`. Every dispatch names the snapshot it reads (`snapshotRef`, see Scan
targets), and analysis and verifier agents declare a `softTimeout`.

**One terminal per dimension, and per CLI where several run it — never one per CLI.** A provider's
server-side filter refuses a whole REQUEST, not one dimension inside it: MEASURED on
codex/gpt-5.6-sol, an 08d adversarial-QA seat was refused outright ("This content was flagged for
possible cybersecurity risk", the text `CONTENT_FILTER_RE` in `failure-class.ts` matches). A prompt
carrying security beside the other sixteen, or one terminal per CLI working through all seventeen,
loses every dimension in it to that one refusal; one agent per dimension loses one terminal. So each
agent's prompt asks for exactly one dimension's findings (the seam clauses still NAME a neighbour),
its `agentTitle` is that dimension's `label` (StepTerminal heads each terminal with it), and its
`roleKey` is the dimension's `id`, which makes every dimension a SEAT: per-seat CLI selection
(`STEP_MINING_SEATS`, stored in `user_step_cli_role_preferences`) already runs each seat of a
fan-out on its own provider, so security can run where it is not refused while the rest run
elsewhere. The seat list is derived from the dimension set, never written out by hand — the rule
the dimensions themselves follow — and reaches the seat picker through the manifest's `miningSeats`
(seat ids are lowercase, at most 32 characters, and `default` is reserved).

**Refusal handling is core's.** The mining barrier and `pickFatalProviderError` use
`isProviderOutage`, which excludes a content-filter refusal. The DAG coder and fix/reviewer paths
detect `PROVIDER_FATAL_HEADLINES.content_filter`, record `failed_unrecoverable`, and do not resend
the refused prompt. `issueRefused` reads the classified invocation's `errorMessage`, not
agent-controlled `concerns`. Reuse those paths. A mining result carries `errorMessage`,
`invocationId` and `providerFatalClass`; the classifiers are worker-only, so the module reads
`providerFatalClass` for the structured refusal class. Apply folds the scan's completed dimensions, records a
refused one as REFUSED and any other failed one as incomplete, never as clean. Resume must retain
completed agents and invalidate downstream scan results before folding the changed wave again.

**REFUSED is only as good as the classifier.** `CONTENT_FILTER_RE` holds one measured refusal text
and two further alternatives. The Claude-family stream also maps `stop_reason: "refusal"` on its
last reply or result to `content_filter`. An unmatched refusal remains an ordinary failed agent —
never a false pass, but reported as "did not complete" rather than REFUSED. Measuring each enabled
CLI's refusal signal, keyed on a structural field where the CLI has one rather than on prose,
remains a coverage requirement. Claude uses its structural
`stop_reason: "refusal"`; Codex retains its wording match.

**Reuse the multi-model fan-out here; do not rebuild it.** This step fans out across **dimensions**
(N different prompts, one model each). `purring-marinating-peacock.md` fans out across **models** (one
prompt, N models, then a consolidator merges the drafts). Orthogonal axes, so nothing here duplicates
it — but leaving the cross-model axis out drops where much of the original workflow's value lived: its
four CLIs all answered the SAME question and disagreed usefully. They compose at that plan's **Phase
2b** (agent-mining nested barrier), where each dimension agent becomes a group of M members plus a
consolidator, giving dimension x model. That is already specified there; this module declares the
dependency and builds none of it. In particular it must NOT introduce a consolidator of its own —
`buildConsolidatorPrompt` is generic by design and lives in core. In that composition every member
is its own terminal as well — dimension x CLI, one terminal each — and a member its provider
refuses drops out of its group the way that plan already drops a failed member (its "one member
fails, consolidator runs with survivor" case): the consolidator merges the members that answered,
the coverage record names the member that refused, and the dimension is REFUSED only when every
member was.

**Optional, never a prerequisite.** Phase 2b is that plan's hardest piece and may be deferred, so
`deep_scan` must run correctly single-model. The scope step's budget knob governs the cost: 17
dimensions x 3 members + 17 consolidators is 68 invocations per slice; at a configured limit of
five concurrent agents that is fourteen serial batches. Multi-model is opt-in per run, and deselecting dimensions is the other
lever on that number.

**A durable budget, not just a scope-form number.** At scope approval persist a budget ledger
with a reservation identity for each planned analysis, verifier, grouping, synthesis, retry and
remediation invocation. Claim a reservation atomically before dispatch and reconcile it after
crash/recovery; repeated apply must not spend it twice. The scope form must distinguish the scan
budget from the remediation budget the person approves at triage. Reserve report/grouping
capacity first. Core has no invocation ledger: its per-task token and USD budget
([model pricing](../architecture/model-pricing.md)) can park fresh dispatches, which the module must
handle, and host re-rolls, timeout-ladder retries, orphan redispatches and step summaries dispatch
without the module. So the module's ledger, in its own database, bounds logical seats only; count
real runs from `cli_invocations`. Each finding's three voters can dwarf the seventeen analysis calls; bound total
findings, bytes and voters as well as findings per file. When verification cannot be afforded,
record UNVERIFIED and carry the claim as unconfirmed, never count an absent voter as a negative.
A fallback theme list is not constrained to twelve themes if seventeen dimensions survive: the
normalization cap applies to the fallback too, preserving every finding in `Other`.

**3 · `scan-verify`** — second mining wave via `MiningWaveError`, on the pattern of the three-lens
refuter panel in `08c-code-review.ts`. `REFUTE_LENSES` and `buildRefutePrompt` are worker-only and
worded for a change review, so the module writes its own three lenses and schema and reuses the
mining wave and the `refuter:<lens>` seat naming. **The dismissal quorum changes here, deliberately.** In `08c` a finding
is kept unless unanimously disproved, because gate 2 auto-approves and a wrong dismissal ships a
vulnerability. A scan report is read by a human and nothing auto-approves, so a false positive costs
attention instead — the plugin's own reasoning, and the reason this module may dismiss on a 2-of-3 quorum. Without two affirmative,
evidence-backed FALSE_POSITIVE votes, retain the finding as unconfirmed; never default missing,
malformed, timed-out or refused votes to FALSE_POSITIVE. Require two voters to identify the
**same claim** and its counter-evidence, not two unrelated reasons attached to one batch. Same shape, different quorum, and the comment must say why.
A refuter its provider refuses is an unreadable voter and so never counts toward a dismissal, and
the refutation lenses are seats as in `08c` (`refuter:<lens>`), their CLIs chosen per lens like the
analysis seats.

**It also re-checks what earlier scans left unconfirmed.** A finding an earlier scan's report
listed as unresolved — attempted, no change made, or never picked — leaves that list only on
affirmative evidence, never on absence (`review-findings.md`: a skipped, budget-cut or rewording
reviewer produces the same absence). So every such finding whose file lies in this scan's target
and whose dimension this scan ran is handed to the same panel as a claim, the lens asking whether
the defect still exists in the snapshot, and it is cleared only when the same 2-of-3 quorum says
it is gone, each voter citing the current `file:line`; an unreadable voter never counts toward
it. One outside the target, in a dimension not run or REFUSED, or in a file the per-file cap
truncated is not re-checked and stays listed, carried into this scan's report as unconfirmed. A
finding a person ignored is none of these: its latest row says so (`raw.decision` or
`raw.ignoredBy`), and it is neither re-checked nor carried.

Every re-check outcome is written down, on a row of THIS scan as every later write is: a re-checked
finding gets one carrying, in `raw`, the scan that first recorded it and the verdict, `cleared` or
`still present`, and one not re-checked gets one marked `carried`. The earlier rows stay as they
are. Loading what is unresolved then reads each finding's latest row, so a finding scan B cleared
is not handed to scan C again, and comes back only if scan C raises it anew — as a new finding,
since the defect was gone in between.

**The same panel says whether a fix is worth its cost.** Severity says how bad a defect is if it
bites, not whether anyone should spend a fix round on it, and that gap is where a found-not-fixed
list goes wrong: it grows fast and fills with real items and nits a product does not need fixed to
be safe, secure, accessible and performant. So every voter, in the dimension-specific lenses too,
answers one more question about a finding it does not refute: would leaving this unfixed cause
concrete harm — to correctness, data, security, safety, accessibility, performance or compliance —
on a path real use reaches, and which harm, in one line citing a `file:line`? A finding is
`diminishing` when at least two voters answer no, and otherwise `worth_fixing`, an unreadable voter
counting toward neither: a wrong `worth_fixing` costs a person a glance, a wrong `diminishing` buries
a defect. `critical` is never `diminishing`. The panel answers rather than the analysis agent
because the agent that raised a finding is the one with a stake in it, and the archive's escalation
into "Black Swan" reviews is what a finder left to judge its own findings produces. The tier and the
one-line reasons ride `review_findings.raw`, so no core schema change, and a finding not re-checked
keeps the tier its earlier row holds. The tier is a label and never a filter: a `diminishing` finding
is recorded, grouped, offered and reported like any other.

**A finding a person ignored stays ignored, and this panel is what recognises it** (`scan-triage`
creates the entries). The fingerprint cannot: MEASURED in `review-findings.md`, it matched across
rounds 0.05% of the time, because two descriptions of one defect are different sentences, and the
coarser `(reviewer, path)` key joins distinct defects in one file, which is tolerable for a counter
and not for hiding something. So an ignored entry is matched in three layers. Each analysis prompt
lists the entries for its dimension whose file is in the target, fenced as data, as known and decided
and not to be reported; that only saves work, and a list that would overrun the prompt is cut.
A finding whose dimension, path and exact issue text equal an entry's is matched with no vote. Any
other finding sharing a dimension and path with an entry goes to this panel with those entries beside
it, and 2-of-3 voters naming one entry as the same defect, each citing the current `file:line`,
matches it. An unreadable voter never counts, and with no quorum the finding is offered at triage
marked as possibly ignored: a wrong match hides a defect, a missed one costs a click. A matched
finding gets a row of this scan marked `raw.ignoredBy` and `dismissed_human`, and from there reaches
no theme, no triage entry and no report list, only the report's count. A file moved since the
entry was written reads as new, the safer of the two mistakes.

**A consolidator does not make this step redundant**, and the prompt should say so where a reader
might assume otherwise. Consolidation reconciles drafts of one answer; refutation checks a claim
against the code and demands a cited `file:line`. `purring-marinating-peacock`'s own caveat is
explicit — consolidator contradiction-validation is "best-effort model judgement, NOT a correctness
guarantee" — so consolidating three models' findings still yields findings nobody verified.
Consolidate first, refute second, and keep the 2-of-3 evidence quorum.

**4 · `scan-record`** — deterministic. Dedups survivors by `findingFingerprint` against existing
`review_findings` rows, writes them with `reviewerId = 'deep-scan:<dimension>'` (no core schema
change; the column is `varchar(128)`), and records coverage — the target (its kind, the names
given and the commits they resolved to), which dimensions ran, which were REFUSED and by which
provider, and what the budget truncated, slices of a large target included — reusing the
disclosure convention (`fileCoverage`, `@haive/shared/step/review`). It removes nothing: core reaps
the snapshot (see Scan targets). A credential finding is redacted before it is written
(`isCredentialCwe` in `shared/src/review/cwe.ts`, `redactCredentialText` in `credential-scan.ts`).

**Deduping decides what is NEW, never what the report covers.** A finding an earlier scan already
recorded is listed as still present, naming the scan that recorded it, not left out: two scans of
overlapping targets — this week's release window and last week's — re-find the same unfixed
defects, and a window report that dropped them would present the window as cleaner than it is. An
earlier scan is another task's: rows this task already wrote, left by an attempt a crash or a Retry
cut short after its transaction committed, are taken as this scan's own rather than as prior
findings, so a re-run never labels its own new findings as still present. A match against an
earlier task's row counts only when that row's issue text is the same text, not merely the same
after the fingerprint's normalization, which drops digits and ids and so can hand a different
defect the earlier row's fingerprint; anything else is new, the safer of the two mistakes, and a
defect that moved lines between scans still matches, since its text did not change.
A still-present finding gets a row of THIS task too, carrying the scan that first recorded it in
`raw`: the dedupe index is per task, so the two rows never collide, and every later write about the
finding — triage's disposition, the issue it was planned into — lands on this scan's row and never
rewrites an earlier task's history, the current-scope rule `review-findings.md` keeps for both of
its UPDATE paths.
Out-of-scope output under a diff target is recorded with `raw.inScope = false` and listed apart.
A finding `scan-verify` matched to an ignored entry is written here too, as `dismissed_human` with
`raw.ignoredBy` naming the entry, and counts as neither new nor still present.

**Its rows are the product, so its write is not the telemetry one.** `recordReviewFindings` is
best-effort by design and never throws, because a core reviewer's findings live in its step output
and the table only informs. Here the rows ARE the state: the dashboard reads them, the report's
NEW and still-present verdicts are computed against them, and the next scan dedups on them. So
`scan-record` writes its findings, with the same row shape and fingerprint, in one transaction
whose failure fails the step, and a Retry writes them again. A finding is never in the step's
output without its row. A Retry of the step must not let a superseded pass write: the worker's
`assertOwnsStep` is not in the module SDK and `ctx.epoch` does not cover a step Retry, so this write
uses `ctx.host.assertStepOwnership(tx)` inside its write transaction. The statistics review-quality figures leave
`deep-scan:` rows out (owner decision 2026-12-26; docs/architecture/statistics.md).

**It assigns distinct fingerprints within a batch**, because templated findings can
collide under normalization — see `comment-debt` below. `recordReviewFindings` writes with
`onConflictDoNothing` against the UNIQUE `review_findings_dedupe_idx`
`(task_id, task_step_id, round, fingerprint)`, so a collision is swallowed with no error and no log. A
collision here gets a letter suffix on the stored issue text until its fingerprint is distinct. A
later scan's match against that row compares the unsuffixed text: the row keeps it in `raw`, and a
test where the second of two colliding defects is the only one found again expects still-present.
Today's match compares the stored text, so that defect is reported as new. Slices add one case that is not
a collision: each sees the whole target, so two of them can raise the same finding, both sides of
one coherence pair falling in different slices being the obvious one. Findings that share a
dimension, path, line, issue text AND second location (`extra.other`, or null) — not the
normalized issue text, which drops digits and so can join two defects on one line — are that same
finding and are recorded once,
before suffixing, keeping the first one's fix; distinct findings with one fingerprint receive
distinct letter suffixes.

**5 · `scan-group`** — one LLM call over the recorded findings, findings fenced under
`REPO_IS_DATA_ANSWER_LINES` and `fencedAgentBlock`. A list of 120 findings is usually a handful of problems repeated, so this step
turns this scan's rows, the ignored and cleared ones excepted, into **themes**. The mining dispatch
carries `snapshotRef: ref`, so this call is mounted on the committed snapshot. It uses
`toolProfile: 'none'`, so no MCP server is wired; built-in tools remain governed by the adapter
([CLI adapters](../architecture/cli-adapters.md)). Its titles,
fixes and checks are model text like any reply; only its finding ids decide the grouping, under the
contract below. A theme is findings that one
approach fixes and one check proves: "admin routes do not check the CSRF token", never "security".
It may cross dimensions and directories. The call returns, per theme, a title, the shared fix, the
shared check and the finding ids, and aims for five to ten themes, hard cap twelve.

The contract is enforced in code, since the output is a model's. Every finding lands in exactly one
theme: an unknown id is dropped, a finding named twice stays with the first theme, one named by none
goes to a theme called `Other`, and past the cap the eleven largest stay and the rest join `Other`.
A call that fails, is refused or returns nothing usable does not fail the scan: each dimension
becomes one theme, and the coverage record says so. A list too long for one prompt takes the
per-dimension fallback without another model call, then is globally normalized to the same twelve-theme cap, preserving every remaining finding
in `Other`. This can yield broader themes, never dropped findings. At most one grouping call runs;
its seat is reserved out of step 1's budget before any analysis agent runs.

Each theme is then split so that `worth_fixing`, `diminishing` and out-of-scope findings never share
one decision, the halves keeping one title. The theme is written to each row's `raw` in one
transaction whose failure fails the step, as `scan-record`'s write does, since triage and remediation
read it. A `carried` row gets a theme for the report; triage offers only what this scan confirmed.

**6 · `scan-triage`** — form. The human picks which findings to fix. **This step is the entire answer
to "502 tasks, 0 fixes"**: nothing proceeds to remediation that a person did not choose. A coherence
finding asks one extra thing — **which side is authoritative** — because "these two disagree" has no
fix until a person says which one is right. Left unanswered it stays recorded and unplanned rather
than guessed at.

**The form decides themes, and opens onto findings.** One `accordion` holds the `worth_fixing`
themes, open, one holds the `diminishing` ones, collapsed, and a third any out-of-scope ones; each
item names its theme, finding count, worst severity and files, and a `diminishing` finding shows the
panel's one-line reason. Each theme has one radio — Fix, Leave for now, Ignore, Choose per finding —
defaulting to Leave for now, so nothing is pre-chosen for a person. Choose per finding reveals, by
`visibleWhen`, one radio per finding with the first three. These are existing field types, so no
step-specific component. A coherence finding's authoritative-side question shows when its theme is
on Fix or Choose per finding. The step sets no form `autoSubmit` and no
`metadata.autoSubmitDefaults`, and lists its decision fields in `humanOnlyFormFields`.

**Leave for now and Ignore are different decisions.** Leave for now is about this moment: the row is
written `dismissed_human`, the finding stays in `Found, not fixed`, a later scan re-checks it and may
raise it again. Ignore is about the defect: keep it in mind, do not worry about it, do not discover it
again. It writes an entry to the module's own table (repository, dimension, path, issue text, the
scan and person that made it), and the row is written `dismissed_human` with `raw.decision =
'ignored'`, so no new enum value; a Retry writes one entry, not two. An entry belongs to the
repository and outlives the task. The dashboard lists every entry and can lift one, after which a
later scan may raise that defect again; lifting rewrites no earlier row. `review-findings.md`'s rule
that a waiver is context and never suppression stands for Leave for now and for all of core: 08d2's
waiver is a person declining to spend a round, and only `deep_scan` reads an ignore, so the tail's
own reviewers are not filtered by it.

**Volume is the failure mode this step must survive**, and the two accretion dimensions are where it
bites: every file has comments, and a long-lived tree collects unreferenced symbols the same way, so
`comment-debt` and `dead-code` can each reproduce "502 tasks" through triage volume rather than
through a loop, and a form rendering two thousand checkboxes is no answer. The budget at step 1 is
per-invocation and bounds no findings, so the cap is per-dimension and per-file — each reports at most
N findings per file, ranked by span, and the coverage record names what it truncated.

**Remediation lands on a branch, and triage names it where the target did not.** Every target
lands on the branch its `to` was named by, which for a full or branch target is the branch it
scanned; whenever `to` was a tag or a bare SHA, which every ref field accepts, triage asks the
person for the branch, whatever the target kind. A name given there is checked the way
`scan-scope` checks every ref (see Scan targets) before it is stored or pre-answered, since
`00a-sync-base` fetches it. The landing branch must contain
the scanned commit (`merge-base --is-ancestor`, through the scan git service, see Core changes),
or triage offers no remediation for that target and says why: a fix for code a branch never had is not a remediation. Remediation works on the
landing branch's current tip, which can be ahead of what was scanned, so a finding in a file that
differs between the scanned commit and that tip is marked — its line numbers describe the scanned
revision, not the one a coder will edit. Findings recorded out of scope, and ones an earlier scan
already recorded, are told apart: out-of-scope ones sit in their own accordion, and re-found
ones are marked inside their themes, since one fix covers them and a new finding alike. A
read-only folder import is mounted read-only end to end, so nothing can remediate it: triage records its findings and offers
no remediation, saying why.

**7 · `scan-plan-remediation`** — deterministic, **no LLM**. Selected findings become DAG rows:
`task_dag_plans` (mode `'dag'`, this step's own `task_step_id`, `maxParallel` set since it defaults
to 1, `reviewEnabled` defaulting to false), `task_dag_levels`, `task_dag_issues` (title at most
512 characters, `issueKey` at most 64) (`title` ← the theme's title,
`description` ← its shared fix plus each picked finding's issue and fix, `filesModified` ← every path
those findings name, `acceptanceCriteria` ← its shared check plus each finding's).
**One issue per theme**, holding only the findings a person picked from it, whichever of its halves
they sit in. This is where grouping
pays: per-issue reviewers took about half of a DAG run's CLI time (MEASURED, `review-scope.md`), and
one fix approach is tested once, where issues cut per file would pay that per file. A finding is
never split across issues, so both sides of a coherence pair stay in one.

**Two issues in one level never name one path, which sequencing guarantees instead of a merge
resolver.** Themes cut across files, so two can name the same file, and running them side by side
would reintroduce the intra-file conflicts the DAG exists to avoid. Themes naming a common path are
placed on different levels by a greedy pass in stable order; themes sharing nothing stay together at
level 0. Each later level branches from a tree holding the earlier merges. The planner writes levels
only, never `depends_on`: the executor reads a `depends_on` edge as blocked-by, and a theme that
failed must not stop an unrelated one that merely shared a file. A theme naming more than 25 files is
cut in path order into parts of at most that many, each its own issue with the theme's title and
check, disjoint and so on one level. A cut never divides a finding, and a pair larger than the limit
keeps its issue whole. The 25 is a named constant and UNMEASURED; the first real run sets it.

Every issue names the commit its
findings were read at, so a coder working on a newer tip knows which revision their line numbers
describe. Each finding's row from THIS scan (see `scan-record`, which gives a still-present
finding one too) records the plan id and `issueKey` it was planned into, in `review_findings.raw`,
written here once and never again — the key alone is unique only within one plan: the issue's own `filesModified` starts as its paths but the
executor overwrites it with what the coder reported (`dag-executor.ts`), so it cannot say which
findings an issue held. A finding's outcome is its issue's; when an advisor split the issue, the
sub-issues it spawned (`parentIssueId`) do not say which of them took which finding, so the
finding counts as merged only when every sub-issue merged and otherwise takes the worst outcome
among them.

One cheap post-check falls out of that: when every finding in an issue is `comment-debt`, the
remediation diff must touch **comment lines only** — a mechanical assertion no other dimension can
make. It is available only when the issue is single-dimension, which a theme does not
guarantee, so it is a bonus gate and must not be turned into a requirement by making the grouping rule
dimension-aware.

**Remediation planning invariants.** Greedy levels are assigned over the actual issue parts,
after splitting themes: a finding owning several paths is indivisible and carries all those
paths into overlap checks. Each level is strictly later than every earlier issue with an
intersecting path set. A simple “different level from the first collision” can still collide
with a second issue. Test overlap chains (A: x, B: x+y, C: y) and one oversized paired finding.
The accepted plan, scan-row associations and approved landing branch must commit atomically in
the main database before any coder is queued, using the current task epoch and the `ctx.host` step
ownership guard. Module
DB ignore/config writes cannot share that transaction: use idempotent intents/reconciliation,
not a fictional cross-database transaction. Store stable finding/scan identities and a snapshot
hash so later reports do not infer lineage from fuzzy fingerprints or timestamps alone.

**8 · `scan-remediate`** — declares the `dagExecute` hook and supplies a fix-oriented coder prompt.
**Reusing the executor needs no core change to find its plan:** `resolveDagPhase`
(`step-engine/dag-executor.ts:3336`) loads its plan by `taskDagPlans.taskId`, not from `06b`, so the
module inherits per-level isolated worktrees, parallel coders, the barrier, level-by-level merge,
checkpointing and crash recovery wholesale. This is the single largest piece of reuse in the plan.
Those worktrees branch from `01-worktree-setup`'s integration worktree, so `00a-sync-base` and
`01-worktree-setup` are composed ahead of this step, and the landing branch has to reach them:
left alone, 00a's detect defaults `base` to the branch the checkout is on and auto-continue
submits it, so a scan of branch B from a checkout on A would remediate, and merge, into A.
`scan-triage` therefore pre-answers 00a's `base` with the landing branch through
`tasks.pre_answers`, the map `06-run-config` pre-answers later steps with (merged into it, never
written over it; 06 merges existing step and field keys, explicitly submitted mapped fields
winning), and `scan-remediate` dispatches no coder until 01 has recorded the landing branch itself as its base and three things hold, each checked with
`merge-base --is-ancestor` in the scratch repository, which sees every commit involved: the
integration worktree's own HEAD contains the scanned commit; the landing branch, re-resolved at
its source just before dispatch, still contains it; and HEAD contains that re-resolved tip. The
name is necessary and proves nothing alone: 00a carries on with the old local branch when its
fast-forward fails, a force-push makes exactly that happen while the old tip still holds the
scanned commit, and in manual mode a pre-answer is only a default a person can change. A root
checked out on a detached HEAD fails the name test outright, since 00a then skips its form,
pre-answer included, and 01 falls back to `HEAD`, so remediation refuses there and says why. Work
built on a tip the source has moved away from is work its push cannot land. A check that cannot
be answered, a history too shallow to connect the commits, refuses rather than guesses.
`dagExecute` has no veto hook (the runner goes straight to `resolveDagPhase`), and `shouldRun`
returning false is not usable, since the step before a guarded span must be `done`; whether
`resolveDagPhase` skips issues a module resolved beforehand is unverified. This needs a core
pre-dispatch refusal path (see Core changes), as the ancestry checks need the scan git service.

**Refusal isolation and partial DAG completion ship.**
`pickFatalProviderError` uses `isProviderOutage`, which excludes `content_filter`, so a refusal
does not cancel sibling coders (`packages/worker/src/step-engine/dag-executor.ts:540`, `:3394`;
`packages/worker/src/queues/cli-exec/failure-class.ts:656`). The refused issue is recorded as
`failed_unrecoverable`, and escalation skips its advisor and never sends it to a replanner
(`dag-executor.ts:3037`, `:3223`, `:3275`): a workflow DAG aborts there, and under
record-and-continue the refusal is recorded as that issue's final failure. Keep those guards; the
scan records its findings as not remediated, naming the refusal.

By default an issue that fails for good fails the step: with per-issue review off,
`resolveDagPhase` fails it as soon as a level has a failed coder, and with it on, an escalation that
cannot replan aborts it, so `scan-remediate` itself would end `failed` and nothing after it would
run, the report included. That fits a workflow task, whose plan is one change that is wrong without
every part of it. A scan's issues are independent fixes a person picked one by one, and an unfixed
one is a line in the report, not a reason to throw the others away. So `scan-remediate` sets
`failurePolicy: 'record-and-continue'` on its `dagExecute` hook ([Fix loop](../architecture/fix-loop.md)):
an issue that ends `failed_unrecoverable`, after the advisor and replanner have run, is recorded on
its row, its level merges what finished, an issue that depends on it is not dispatched and is
recorded as blocked with a marker in `concerns` naming the failed issue, and the step completes. An
issue accepted for merge whose branch holds no change — its coder found the fix already on the
landing tip, which can be ahead of the scanned commit, or reported done without editing — is
recorded unmerged with a no-change marker rather than failing the step, and is never merged as an
empty implementation; its findings are listed as no change made, which a later scan's re-check
settles (see `scan-verify`), since either reading is possible. A refusal before dispatch — the
landing-branch checks above — is recorded the same way through the pre-dispatch refusal path, its
reason on every planned issue, and its findings are listed as offered no remediation. Under the
policy, an interrupted or timed-out reviewer or advisor fix coder fails the step with no automatic
retry.

Which failures take the policy turns on whether the step fails because of one issue's own result.
Those sites do: a failed coder with review off, an escalation that cannot replan or finds
no replanner, a replanner that aborts, and an empty branch. Every other site is a fault a person
or a Retry clears and still fails the step, the report waiting for it rather than recording a
transient fault as a verdict: an environment halt for a coder or a reviewer, an issue killed until
`DAG_INFRA_EXHAUSTED_MARKER`, missing providers, a fatal provider class other than a refusal, a
crash, and a merge halt, whose conflict a person resolves with "Retry with LLM" once the automatic
attempts are spent.

**The fix target and the spans are declarations on the seed.** The seed's
`executionContract.fixTarget` is `{stepId: 'module.deep-analysis.scan-fix', capabilityVersion: 1}`,
and that step declares `fixConsumer: {version: 1}`, sets `editsCodeOrTests`, has no `allowSkip`, is
not a mining step and sits in a static run list; it reads the diagnosis through
`ctx.host.loadFixLoopDiagnosis`. The definition's `fix_loop` column stays NULL, and 07 remains the
only target for existing types. A guarded span names a predicate `module.<id>.<local>` with an
argument schema, a run list holds at most 32, its first step may not lead the list, and the step just
before each evaluated span must end `done`; no predicate code is stored in a task type
([Task types](../architecture/task-types.md), "Pinned execution declarations").

**9 ·** Core steps composed from the catalog after remediation — verify, review, commit — exactly as
a workflow task ends. Several of them emit `loop_back`, and composition refuses a task type whose
loop emitters have no valid target in its run list: each declares `loopTargetStepId` 07, which the
pinned `fixTarget` replaces, and a module step may not use `reviseLoop`. The tail's steps require a
`worktree`, and `08e` needs verification and review and is gate 3's conditional revise target
(optional). `scan-remediate` cannot be that target: once its levels
are checkpointed their issue worktrees are gone and `resolveDagPhase` resolves without dispatching
anything, the reason core does not point its own fix loop at `06c-dag-execute`. Nor can core's
`07-phase-2-implement`: its round-0 skip keys on `06b-sprint-planning`'s DAG mode, which
`deep_scan` never records, so it would also run at round 0 and implement the task's own
description as a brief. So the module ships **`scan-fix`**, composed between `scan-remediate` and
the tail and declared as the seed's `executionContract.fixTarget`. It skips round 0, which
`scan-remediate` owns — the split core makes between `06c-dag-execute` and 07 in DAG mode — and in
each fix round reads the diagnosis (`ctx.host.loadFixLoopDiagnosis`) and edits `01-worktree-setup`'s
integration worktree under `REPO_IS_DATA_ACTING_LINES`, the guard for a pass that edits.

**10 · `scan-report`** — deterministic, **no LLM**, composed last, and the step that holds the
scan's report. It runs whatever triage chose, an empty selection included, since a scan whose
triage picked nothing is a report and nothing else.

A step card renders a step's output only as raw JSON, so the report's surface is a task tab the module
declares (`taskTabs`, `./web`, `hasWebPages`), fed by a `/m/deep-analysis` read route with the
ownership check. The first slice has no triage and no remediation, so every verified finding is
listed.

**Nothing between triage and the report may stand in its way.** Every reviewer in the tail fails
on an empty change set (`assertReviewableChange`, `@haive/shared/step/review`), deliberately, so a
scan whose triage planned nothing, or whose every issue failed to merge, would fail in the tail and
never reach this step. The seed therefore guards three spans of its run list (see
`executionContract` under `scan-remediate`): `00a-sync-base` through `scan-remediate` run only when
`scan-plan-remediation` wrote at least one issue (span `planned`); `scan-fix` through
`12-worktree-cleanup` run only when at least one issue merged (predicate `merged`, `requiresSpan:
planned`); and core's `12-no-change-cleanup` runs when issues were planned and none merged (the same
predicate with `when: false`, `requiresSpan: planned`). `12-worktree-cleanup` requires a commit,
so it sits in the merged span; `12-no-change-cleanup` removes a clean tree. A guarded-out step is
recorded `skipped`, never `done`, so no skipped review reads as an approval, and the commit gate is
skipped with them, so nothing is committed. Completion defers cleanup to this run list because it
contains `12-worktree-cleanup` (`completionWorktreeCleanup`, `task-queue.ts`); it reaps nothing
for this list, even when that step is skipped. Without `12-no-change-cleanup` on the nothing-merged
path, the worktree and branch remain.

**Every report carries a `Found, not fixed` section, and nothing turns it off.** A workflow task
surfaces what it left behind only at review time: an agent MAY add a `## INSIGHTS` block
(`INSIGHTS_INSTRUCTION`), gate 2 shows what 08e did not pick as one collapsed, informational row
(`loadUnactedInsights` / `insightsRow`), and gate 3 offers it as choices. That fits a task
whose deliverable is a change. A scan's deliverable is the list of defects, so what it found and
did not fix is the report's main content, not a side note: the section has no form field, no
setting and no `visibleWhen`, it renders open, and when it is empty it says so in one line rather
than disappearing, since a missing section reads exactly like a clean one. It lists, grouped by
reason and then by theme, each theme one heading with its count over its findings, `worth_fixing`
themes ahead of `diminishing` ones and most severe first within each:

- verified findings triage left for now, neither picked nor ignored, whose rows from this scan are written `dismissed_human`
  the way 08d2 writes what gate 1.5 left out, an earlier scan's row untouched;
- coherence findings left with no authoritative side, so recorded and never planned;
- findings triage could offer no remediation for (a landing branch without the scanned commit, a
  read-only folder import, a detached HEAD), with the reason triage gave;
- findings whose DAG issue did not merge: refused by the provider (the Haive-classified `content_filter` headline in
  `errorMessage`), failed, blocked by a failed issue, split, skipped or unconfirmed, naming which
  (`classifyDagIssue`); an issue a claim holder supplied (`resolution` `supplied_by_holder` or
  `claim_undelivered`) classifies as unconfirmed, so the report names it from its resolution;
- findings whose DAG issue made no change (the no-change marker), as possibly already fixed on the
  landing tip and unconfirmed;
- findings whose DAG issue merged, as remediation attempted and unconfirmed: a merge proves the
  issue's worktree landed, not that its coder repaired each finding grouped into it, so they stay
  listed until a later scan's re-check clears them (see `scan-verify`);
- findings an earlier scan recorded that are still present and were not picked this time, naming
  the scan that first recorded them;
- out-of-scope observations under a diff target (`raw.inScope = false`);
- findings the core tail's own reviewers (07b, 08c, 08c2, 08d) raised in this task and nobody
  resolved. Each reviewer's final step output (`ctx.host.loadPreviousStepOutput`) is the source, since `recordReviewFindings` is
  best-effort and a failed write leaves a finding in the output with no row; the rows supply the
  disposition, joined by fingerprint (08c and 08d already carry `fingerprints[]` on their output),
  and a finding with no row is listed with its disposition unknown, never dropped. By disposition: `accepted_risk` (accepted at
  the fix loop's escalation gate), `dismissed_human` (left out at gate 1.5), and `open` rows of the
  last round each reviewer ran, which no fix round followed. `dismissed_refuted` is left out, since
  a refuter disproved it, and so are an earlier round's `open` rows, which a later round re-reviewed;
- `## INSIGHTS` the remediation coders, `scan-fix` and the core tail noted, read through
  `ctx.host.loadUnactedInsights` with no limit and `includePicked: true` rather than re-parsed: those
  08e did not pick, and those it did as implementation attempted and unconfirmed. Picked means the
  agent reported `applied` or `already_handled` in the durable task-event journal; `not_applied` and
  `unconfirmed` stay selectable, and neither selection nor that report establishes repair.
  `scan-remediate`'s coder prompt and `scan-fix` carry `INSIGHTS_INSTRUCTION` as 07 does.

Each entry's reason is derived from structural state — the triage step's output, the issue's
`task_dag_issues` outcome, marker and `mergeStatus` reached through the plan id and `issueKey` its finding's
`raw` records, `review_findings.disposition` and `raw` — never from a
message column or an agent's prose, the rule `step-banners.ts` keeps for banners. The per-issue
classifier and markers come from `@haive/shared/step`, the code the worker counts outcomes with. The section never
claims a finding was fixed: `fixed` stays unwritten (`review-findings.md`), and only a later
scan's affirmative re-check clears one. What the scan never looked at — a REFUSED dimension, a per-file cap's truncation, an
symlink, a submodule — is a coverage gap, not a found defect, and sits beside the section
in the coverage record, never inside it. Nothing is capped here: the per-file cap upstream already
bounds volume, the step shows counts per reason, and the dashboard lists every entry.

Ignored findings are the one exception to listing, because a person asked not to be shown them:
one line gives how many entries the repository holds and how many this scan re-raised, and links
the dashboard. A count rather than nothing, since a section that quietly shrinks reads as a fix.
Entries `scan-group` never saw, a core reviewer's finding or an insight, sit under their reason's
`Other`.

### Scan targets

The first slice scans the repository's checked-out HEAD, the whole project, with no target field (the
scope decided 2026-12-26): a clone is `--depth 1`, so without new fetch plumbing only HEAD is
available. The four targets below, diffs and remediation included, need the scan git service (see
Core changes).

The form offers four targets, each resolving to the COMMIT the scan reads and, for three of them,
the BASE it diffs against. On the form they are one radio whose options each reveal only their own
ref fields (`visibleWhen`, which also exempts a hidden field from validation), and every ref field
is a picker that takes a typed SHA too (`select-with-text`). The default is the whole project on
the default branch, the scan this plan described before it had targets.

- **Full project** — the whole tree at one branch's tip: the default branch, or any other, which is
  how "all of branch X" is asked for. No base; every file is in scope.
- **Branch** — what branch B changed since it forked from A (the default branch unless another is
  picked): base `merge-base(A, B)`, read at B's tip. The fork point rather than A's tip, because A
  has usually moved on, and a diff against its tip counts A's later work, reversed, as B's.
- **Commit** — what one commit changed: base its FIRST parent, read at the commit. A merge commit
  is what the merge brought in; a root commit diffs against the empty tree.
- **Range** — the difference from `from` to `to`, read at `to`. For the release-window v1
  contract, require `from` to be an ancestor of `to` and use `from` itself as base. Refuse an
  unrelated/diverged pair with a message directing the user to Branch comparison. Silently
  replacing `from` by `merge-base(from, to)` would scan a different window than the one named.

**Names are checked before git sees them, and resolved once.** Every ref the person gave is
validated in code before any git command runs — refused when it starts with `-` or breaks git's
own ref-name rules, and a SHA must be hex — and every git command, the fetch below included, takes
it only after `--end-of-options`, inside a refspec Haive builds from the checked name with its
source fully qualified (`refs/heads/<name>`, `refs/tags/<name>`): a leading `+` is legal in a
branch name and makes a bare refspec a forced fetch of another ref, and no terminator changes
refspec grammar. The fetch runs before resolution, so a check made only there would come too
late: `git fetch` reads an option-shaped refspec as an option, and some of its options name a
command to run. `scan-scope`'s apply then resolves each name to a full commit SHA with
`rev-parse --verify`, peeled with `^{commit}` so a tag of a tree or blob is refused, and records
the names beside the SHAs. Every later step reads the SHAs: a branch that moves mid-run must not
change what the verify wave reads or what the report says was scanned. Prompts name the target by
SHA and ref name only, never by commit message, which is repository-authored prose.

**The scan's git runs in a repository Haive owns, and history is fetched there within a bound.**
Every git command the scan runs works in a scratch bare repository beside the snapshot, whose
config Haive writes, with system and global config off (`GIT_CONFIG_NOSYSTEM`,
`GIT_CONFIG_GLOBAL=/dev/null`); the clone's object store is borrowed through
`objects/info/alternates`, so nothing already on disk is downloaded again, and the repository's
own `.git/config` is never read. That config is not Haive's to trust — a folder import's is the
person's, and a clone's can be written by an agent that had the root mounted — and a denylist of
the keys that make git run something (`remote.*.uploadpack`, `core.sshCommand`,
`credential.helper`, `diff.external`, `core.fsmonitor`, hooks) is never complete. The scratch
repository fetches from the source Haive records rather than from a remote that config names.
Git there runs as hardened host git (`hardenGitArgs`), as the worker user, and reads the borrowed objects
by path like every other host git call (owner, 2026-12-31: running it as uid 65534 through held
descriptors was declined, since git rewrites a `/proc/self/fd` alternates entry to the real path and that
uid cannot enter a 750 home). Before every run it refuses a link in the source's object path, a
non-directory `objects`, `objects/pack` or `objects/info`, and a source `alternates` or
`http-alternates`, and it turns commit-graph and multi-pack-index off, since git takes a commit's
parents from a graph without rehashing the commit. The
shipped snapshot issuer opens `<root>/.git` and refuses `objects/info/alternates`, so it cannot read
such a scratch repository: the diff targets need the issuer to accept a host-owned object source.
The fetch source is the
stored remote URL with Haive's credential helper, the host folder of a writable folder import
(the source `repo/refresh.ts` already picks), or the person's own clone for a read-only folder
import, which is read and never written (a fetch that writes an object the clone already holds may
refresh that object file's mtime, git's freshen; its content never changes; accepted by the owner,
2026-12-31); a repository with no remote is read from its own storage
the same way. A clone is `git clone --depth 1` (`repo/clone.ts`), which is also single-branch, so
another branch, a tag, an older commit or a fork point is usually not on disk. The pickers list
`git ls-remote --heads --tags` against the source, since a clone's local refs would show one
branch, and a listing that fails leaves the fields free-text rather than blocking the form. Before
resolving, apply fetches each ref the target names at `--depth=1`, which marks the scratch
repository shallow with a boundary of its own: the alternates carry the clone's objects but not
its `.git/shallow`, a repository not marked shallow cannot be deepened, and a first fetch with no
depth can pull a whole history. It then deepens in bounded steps until the base is present —
`00a-sync-base`'s rule, never `--unshallow`, since a full history can be huge. A target whose base
is not reached within the bound is refused, naming the depth reached, and so is one whose walk
still meets a missing object, naming the object; neither is ever scanned as the shorter window
that did arrive. Fetching a bare SHA depends on the host allowing it and is UNMEASURED; a SHA
reachable from a ref the target names needs no such allowance. A missing ref is refused by name.

**The code read is the target's own commit, always from a snapshot.** Every target, a full one on
the commit the root has checked out included, reads a committed SNAPSHOT of its commit in the task's
scratch workspace (`repo/scratch-workspace.ts`). Mounting one ships: an agent mining dispatch names
`snapshotRef` (and `baseSnapshotRef` for a diff target), its row keeps both, the invocation mount
honours it ahead of both repository branches, every scan and verify agent is mounted on it alone and
read-only (tool profile `rag_only`, no git MCP and no LSP), and the base tree is bound at
`/haive/diff-base`. `ctx.host.issueHeadSnapshot()` issues a HEAD snapshot and
`ctx.host.readSnapshotFile()` supplies bounded file reads (see Core changes). Reading
the root instead would scan its uncommitted bytes under a commit SHA that does not hold them:
triage's changed-since-scan check compares commits and would call such a finding unchanged, while the
coder, cut from the committed tip, could not see what it describes. The coverage record names the
tracked files the root had changed, since the scan did not read them; `issueHeadSnapshot()` returns
them in `changed`, with `truncated` and `scanError` disclosure. A tree that is gone is rebuilt from
the recorded commit, but a missing inventory is refused. `scan-record` removes nothing: the scratch
reaper takes the snapshot when the task completes or is cancelled, and a failed task keeps it. The
price is a second copy of the tree for as long as the scan runs.

**The snapshot holds exactly the bytes the commit stores, and nothing it writes lands outside it.**
It is written from the object store (every object hashed), never checked out: a checkout falls back to
the live checkout's `.gitattributes` where the target has none and runs whatever smudge filter the
repository's config names, so its bytes need not be the commit's — the rule `captureFixBaseline`
keeps by reading `.gitattributes` from the empty tree — and a git worktree would also write admin
files into the repository's `.git`, which for a read-only folder import is the person's own. Git runs
hardened with `GIT_NO_REPLACE_OBJECTS=1`, since a `refs/replace/` entry, which a folder import can
carry, would otherwise make another commit's tree answer to the SHA the report names. Every path is
held to git's own checkout rule (`verify_path`: no empty, `.` or `..` component, and no `.git`), each
file is written through `@haive/shared/fs-safe` from the snapshot's anchor, and keeps the executable
bit its tree entry records (files are `0555` or `0444`), since a change of mode alone is a change the
line notes list.

The issuer materializes modes `100644` and `100755`; symlinks and submodules are omitted and
listed as `{path, kind}` in `omissions`, without symlink targets. The coverage record names
them as not scanned. Remediation work must add those notices to every agent prompt whose scope
holds an omission. Any other non-directory mode refuses the whole tree as `unsupported_entry`.
Invalid-name and unsupported-mode refusals name the path where available; byte, entry, depth, time, object and
inventory limits name the limit, with a path where available. `.git/objects`, `.git/objects/pack`
and alternates refusals are generic. Also refused: a tree past 256 MiB, 50,000 entries or 300 s (refused, never partially
scanned); a `.git` that is a gitfile, such as a linked-worktree folder import (read from code, not
run); and a repository with no commit. An uploaded archive's behaviour is not verified. Haive's own
tree (6,211 files, 69 MiB, no symlinks or submodules) fits.

A snapshot holds committed files only, the view every worktree run has. Rules and KB that exist
only uncommitted at the root — onboarding's commit is off by default — reach its agents the way
they reach any worktree run: the provider's effective rules in every prompt (`withAgentRules`) and
the KB through `rag_search`. That index describes the checkout it was built from, not the snapshot,
so a hit is a pointer to open in the snapshot and never evidence; grounding on disk is already
mandatory (`_retrieval-guidance.ts`). The coverage record says which rules and KB the scan read.

**A diff target scopes every dimension by LINES, with the fence core already uses.** The changed
lines come from `git diff --unified=0 --no-ext-diff --no-textconv <base> <to>`, run in the scratch
repository with `GIT_ATTR_SOURCE` pinned to the empty tree as `captureFixBaseline` pins it, so no
attribute from any source — a committed `.gitattributes`, `info/attributes`, a
`core.attributesFile` — can mark a changed text file binary and drop its hunks; the notes then
number the bytes the snapshot holds. They are read through `parseChangedLineRanges`, the parser and
the `+`-side numbering a task's own review scope uses, and reach agents through
`changedFilesBlock` (both in `@haive/shared/step/review`). `SCOPE_BOUNDARY`
(`@haive/shared/step/prompts`) then applies as written: the lines the target wrote, the function or
block each sits in, and blast radius. The four worker-only dispositions (`SCOPE_FENCE_INSIGHTS`, `SCOPE_FENCE_IN_SCOPE_FLAG`,
`SCOPE_FENCE_REPORT_ONLY`, `SCOPE_FENCE_DOC_REPORT_ONLY`) are not
reused, because each routes findings against a change to a reimplementation or fix pass, which a
scan does not have. The scan writes its own and keeps core's split — the security dimension reports
everything and marks `in_scope`, the others put out-of-scope observations under `## INSIGHTS` —
and `scan-record` keeps that output apart rather than dropping it. A path scope narrows a diff
target to the changed files under its subtree. A target with nothing to scan — a branch with no
commits of its own, an empty range, a subtree holding no changed file — is refused at
`scan-scope`, for the reason `assertReviewableChange` gives: a scan of nothing renders exactly like
a clean one. The three module-owned dimensions each add a rule of their own, in their sections
below.

**A diff target also carries what it removed.** The sandbox has no git and the snapshot holds only
the target's side, so a rename, a deleted function or a removed call would leave nothing to read — and
`backward-compatibility` and `dead-code` exist to ask about exactly those. The whole base commit is
therefore a second snapshot (`baseSnapshotRef`), which needs the base objects present, and each file's
line note also names the lines the target removed, numbered as in that copy (the hunk headers' `-`
side, which the shared parsers skip). It is bound read-only at `/haive/diff-base`, OUTSIDE the
workdir, so a reference search started in the workdir never counts the base copy as a caller. None of
its text enters a prompt: it is repository content read off disk under the same `REPO_IS_DATA_LINES`
guard as the rest.

**A large diff target is sliced, never truncated.** A task's review caps its list at 100 files and
discloses the rest as unseen (`changedFilesBlock`'s COVERAGE notice); a scan exists to cover its
target, so a diff over that cap is cut into slices of at most 100 files, contiguous in path order so
a directory stays together, and each dimension runs one agent per slice — still one dimension per
terminal, each agent told it holds one slice, so it leaves another slice's files to that slice.
The same holds inside a file: `parseChangedLineRanges` keeps 20 ranges per file and reduces the
rest to `(+N more ranges)`, which the fence would read as out of scope, so the scan parses without
that cap (`parseDiffHunks`, exported but host plumbing rather than module contract, or a max option
exported from the range formatter), and a file whose ranges would still overrun the prompt is listed with no note, which the
fence reads as all of it in scope. No slice is truncated, so the notice never renders; what the
budget cuts is recorded instead. A release window of several hundred files is the case this
exists for.

### The coherence dimension

The other sixteen each ask a question about code in one place. This one asks **"do two parts of this
project contradict each other"**. A rule, a KB page, a doc, a code comment and the code itself all
state intent, and when two of them state OPPOSITE intent every agent that reads them afterwards is
miscalibrated — silently, and in a direction nobody chose. The shape to detect: one place says always
write expanded prose comments, another says never write them, keep comments terse except for named
exceptions. Neither is a defect alone; together they are, and **no change-scoped reviewer can ever see
it**, because the two sides were not touched by one task and `SCOPE_BOUNDARY` correctly excludes the
one that was not.

Not hypothetical in Haive itself: `2fffb947` added a comment-volume rule by hand and had to carve out
the comments other rules DEMAND, so that the rules would not contradict each other. Nothing detected
that — a person noticed.

That example sits at the seam with `comment-debt`, and the two must not both claim it: **coherence owns
rule-vs-rule and doc-vs-doc**, `comment-debt` owns comment-vs-code and comment-vs-nothing. The
`developer-experience` dimension also scores whether a comment's factual claim matches the code it
describes, so the seam has three parties: name all three in both prompts, or each will raise the
other's shape.

Its reading set is wider than code: `.haive-data/knowledge_base/` and `.haive-data/learnings/`
(`KB_DIR`/`LEARNINGS_DIR` in `shared/src/knowledge-paths.ts`), the installed agent rules and
`AGENTS.md`/`CLAUDE.md`, `.claude/skills/` and commands, `README`/`docs/`, and code comments against
the code they sit on. Four directions, and the prompt names all four: doc vs doc, doc vs code, comment
vs code, and code vs code (two modules implementing one contract incompatibly). **Subtree scope
narrows the code side only** — the rules and KB a subtree must agree with live at the repo root, so
those stay in its reading set whatever the scope. A diff target narrows it the same way and one step
further: a conflict is raised only when at least ONE side lies in the lines the target wrote, the
other side anywhere — which is what a release window asks of this dimension, whether the new work
contradicts what the project already says.

Four things this dimension must get right, none of which the core fourteen need (`comment-debt`
needs its own analogue of the second and the fourth, and `dead-code` its own analogue of the second —
see their sections):

- **A finding is a PAIR, not a location.** It cites both sides as `file:line` and quotes the
  incompatible text from each. Without the second side it is neither refutable nor fixable, and a
  reviewer that reports only "the comment rules are inconsistent" has reported nothing actionable.
- **A stated carve-out is not a contradiction.** A rule that names its exceptions, a doc that says
  "except in X", a deliberate divergence with a written reason — those COMPLEMENT. The prompt must
  require checking both sides for such a carve-out before raising. Without that clause the dimension
  flags every rule that has an exception list, which is most of the good ones.
- **Refutation asks a different question.** `scan-verify`'s lens here is not "does this defect exist
  in the code" but "do both quoted texts still say this, and does either state an exception that
  covers the other". Same panel, same 2-of-3 evidence quorum, different check — and the prompt must
  say so, or the refuters will look for a code defect and find none.
- **Deduping needs a canonical side.** `findingFingerprint` hashes `(reviewerId, path, issue)`, so
  the same conflict reported with its sides swapped hashes differently and a re-scan calls it new.
  The pair is ordered lexicographically by path, the lower becomes `path`, and the other side rides
  `review_findings.raw` — which exists for exactly this ("fields this table does not model"), so the
  no-core-schema-change claim above still holds.

### The comment-debt dimension

Three surfaces already bound comments, and all three are **preventive and change-scoped**:
`DEFAULT_AGENT_RULES`' "Comments. Default to none" bullet (`2fffb947`), which binds what an implementing
agent writes; `07a-code-simplify`'s vendored simplifier bullet ("Keeping any comment worth writing
short"), scoped by `collectImplementationFiles` like every reviewing step; and `07b`'s
`developer-experience` lens, whose criteria already say "comments only where non-obvious". Nothing
reads the WHOLE TREE for comments that are already there — written before those rules landed, by a
human, or by another tool. That is the same gap shape as coherence, and the same argument puts the
answer in this module.

The debt has one dominant shape worth naming, because it is what the rule was written against and
what an LLM produces by default: **git history narrated into the code**. A commit message duplicated
above the line it changed, a paragraph explaining what the previous version did and why it was
replaced, a "changed X to Y because Z" block that the log already carries. It clutters the file, ages
badly (the code moves, the story does not), and is read by every agent afterwards as though it were
current intent.

**Its overlap with `developer-experience` is real and is split by ACTION, not ignored.** `deep_scan`
runs DE over the whole tree too, and DE's clause raises the same line. So DE keeps the question
"should this comment exist at all", and `comment-debt` owns the REWRITE — long prose down to one or
two lines, and the delete-vs-compact call. Both raising one line costs triage noise only:
`scan-group` is told to put two findings on one line into one theme, and where it does not, the two
issues run in sequence and the second records no change. Say so in both prompts, or each will
assume the other covered it.

**The policy is the REPO's rules, never a constant in this module.** Scanning Haive with a fixed
style would flag the comments Haive's own rules DEMAND — a shortcut's ceiling and a constant marked
volatile, the carve-outs `DEFAULT_AGENT_RULES` names — and another repository's rules can demand
others. So the agent's policy input is the repo's own effective rules (`resolveEffectiveRules` /
`DEFAULT_AGENT_RULES`, `shared/src/templates/cli-rules.ts`), `AGENTS.md`/`CLAUDE.md`, and the
conventions visible in the tree — and it judges against THOSE, falling back to the shipped default
only when a repo states nothing, and naming in the coverage record which it used. A module that ships
its own comment style imposes a house style on a paying customer's codebase, which is not the product.

**Removal carries a higher bar than compaction.** A comment recording a constraint, a workaround, or
a carve-out a rule requires is the only place that fact lives AT THE POINT OF USE — the git log is not
the reader's index and no agent greps it. A recorded measurement or the story of a fix is a `compact`
candidate under the default rules, which say such text does not belong in code comments. So a finding
proposes one of three verdicts and must say which:

- **delete** — the comment restates the code: narration of the next line, a signature echoed in
  prose, a section banner, a commented-out block. Burden of proof is on delete, and "the code is
  clear" must be shown against the code, not asserted.
- **compact** — a real why buried in prose, or history that should have been a commit message. One or
  two lines out, the rest gone. The finding carries the replacement text; without it, triage is asking
  a person to approve a deletion they cannot picture.
- **keep** — not raised at all.

Delete is opt-in on the scope form; the default is compact-only.

**Under a diff target** the fence decides, as it does for the fourteen: comments on lines the target
wrote, and any comment inside a function or block the target changed — a comment the change left
describing code it rewrote is exactly the stale kind this dimension exists for. A comment the target
never came near is out of scope.

**Its templated findings can collide under normalization.** `findingFingerprint` hashes
`(reviewerId, path, issue-with-digits-stripped)` and `review_findings_dedupe_idx` is UNIQUE on
`(task_id, task_step_id, round, fingerprint)`, with the core telemetry writer using `onConflictDoNothing`.
Distinct descriptions in any dimension can normalize to the same fingerprint. Comment
findings are **templated by nature** — "comment narrates the line below" reads identically for every
instance — and the line number that would separate them is the one thing the normaliser strips. Three
such findings in one file would collapse in the telemetry writer; the module assigns letter suffixes
to keep their stored fingerprints distinct.
The fix is the device coherence uses for its pair, for both of its reasons at once: `issue` carries
the offending comment's own opening text verbatim, which makes the finding unique AND refutable.
(`findingFingerprint` also takes a `'snippet'` content kind that normalizes whitespace only.)

### The dead-code dimension

Dead code is the one gap the codebase names out loud and then declines to close. `07b`'s Step 5 is
**"Dead code detection (SCOPED TO MODIFIED FILES ONLY - do not scan the whole codebase)"**: it reports
the unused functions, variables, unreachable and commented-out code that THIS change made unused, and
edits nothing. The other half is `DEFAULT_AGENT_RULES`' surgical-changes bullet — "Remove only what
your own change made unused; mention unrelated dead code instead of deleting it" — so an agent that
SEES dead code outside its change is told to leave it and say so, and nothing anywhere collects the
mentions. Both rules are right for a change-scoped task, and together they guarantee accretion: every
refactor Haive itself runs can orphan a symbol its own reviewer is forbidden to touch. Same gap shape
as coherence and comment-debt, same argument, same answer.

**Its own remediation is a refactor, so it seeds the next scan.** Deleting an unreferenced function
can leave that function's only helper unreferenced in turn, and one pass sees the tree as it was.
That cascade is deliberately not chased within a run: a re-scan reports what is new (see Convergence),
which is already the mechanism, and a within-run fixpoint is the archive's loop under another name.

Three things this dimension must get right:

- **Zero static references is EVIDENCE, not a verdict.** The dominant false-positive class is code
  reached by something other than a call site: framework hooks matched by NAME (`hook_form_alter`, a
  Rails callback), routes, services and event subscribers declared in config or annotations, DI
  containers, template-resolved functions, anything reached through a computed or interpolated name,
  a public surface consumed outside this repo, test-only helpers, and method overrides — in this
  repository `cliAdapterRegistry.get()` hands out a `BaseCliAdapter`, so every caller invokes the
  base type and a find-references on `ZaiAdapter.effortEnv` lands on nothing. A legacy Drupal tree
  is mostly the first of those. So a finding must state HOW it established there is no caller — a grep for the bare
  symbol name (a snapshot mount has no language server, so no find-references) and an explicit look
  at the project's config, annotations and naming conventions — and the refutation
  lens is "does ANY reference exist, including a dynamic, configured or convention-matched one", not
  "is this code wrong". Same panel, same 2-of-3 evidence quorum, different question, and the prompt
  must say so. **Subtree scope narrows where findings are RAISED, never where references are
  SEARCHED**: a symbol unreferenced inside a subtree is routinely called from outside it, so a scan
  that searches only the subtree reports every one of its exports as dead. A diff target narrows the
  same way, plus the case that makes a change worth scanning for this dimension: a pre-existing
  symbol whose LAST reference the target removed is raised though none of its own lines changed. It
  is the target's blast radius, and exactly the leftovers 07b's Step 5 reports.
- **The verdict set is remove or keep — there is no compaction.** Unlike `comment-debt` there is no
  middle verdict to default to, so removal gets no opt-in of its own on the scope form; the human
  gate is `scan-triage`, which is where every deletion is chosen anyway. What the finding carries
  instead is the BLAST RADIUS — the symbol, its span, and what becomes unreferenced once it goes —
  because approving a deletion whose consequences are not on the form is the one thing triage cannot
  do well.
- **Its templated findings can collide the same way `comment-debt` does, and take the same fix.**
  "unused function, zero references" is templated by nature, and `findingFingerprint` strips exactly
  the line numbers that would separate two instances in one file. `issue` carries the SYMBOL NAME
  verbatim, which makes the finding unique AND refutable at once.

**Its seam with `comment-debt` is commented-out code**, which 07b's Step 5 counts as dead code and
this module's `delete` verdict counts as a comment. **`comment-debt` owns it**: it is a comment, its
removal is already that dimension's verdict, and routing it here would put it behind a
static-reference check that means nothing for text no parser ever sees. `dead-code` owns live,
parsed, unreferenced code. Say so in both prompts, as with the other two seams.

### Convergence

There is none of the archive's kind. The analysis, verification and grouping allocation uses
**the invocation budget chosen at step 1**; Retry or Resume can spend it again, so it is not a
durable task-wide spend ceiling. The allocator reserves one grouping call and caps the retained
findings at 500. It does not allocate remediation calls. Core's per-task token and USD budget
also holds fresh dispatches. Both apply (owner, 2026-12-31): either can hold a dispatch, and a triage
approval never overrides core's limits. Repeat scans dedup against recorded findings, so a second run reports what is *new* — and lists what
it re-found as still present rather than dropping it (see `scan-record`). No agent is ever penalised
for finding nothing. A finding a person ignored does not come back (see `scan-verify`), so what
repeat scans show narrows to what nobody has ruled on. If a "keep going until dry" mode is ever added it must key on *no new findings
after verification*, never on empty output, and still stop at the budget.

## Core changes this needs (small, and in Haive rather than the module)

**Shipped: reuse these and keep their tests.**

- Module `composableSteps` union into `composable_step_catalog`, module-seeded task-type definitions
  and the dangling-reference rule when a module is removed.
- Provider refusal handling (`isProviderOutage`, `issueRefused`, the DAG's content-filter branches).
  Do not broaden workflow success semantics.
- The per-issue DAG classifier `classifyDagIssue`, its three predicates and the host markers in
  `@haive/shared/step`, which the worker's outcome counts use too.
- Snapshot mounts and their mining-row columns, so a replayed or recovered agent reads the same
  revision. The mount carries a Haive-generated inventory of tracked paths from the pinned tree (not a
  boolean supplied by an agent) and keeps the normal tracked-file secret policy, so a committed `.env`
  stays visible to the security dimension, which names file, line and kind and never the value
  (`07_7-secret-sweep`'s contract). `ctx.host.issueHeadSnapshot()` issues the ref for a HEAD scan.
- Module fan-out seats (`miningSeats`), the scratch reaper covering a repository task's snapshot,
  guarded run-list spans, the module fix target, the DAG `record-and-continue` policy,
  `loadUnactedInsights` with `limit` and `includePicked`, `00a-sync-base` ref validation and
  refspec fencing, and the core-row write rule ([Modules](../architecture/modules.md), "Core-row
  writes"): a module may write core rows through `ctx.db` (`review_findings`, `task_dag_*`,
  `tasks.pre_answers`) but must not add core tables; its own schema goes in its own database.

**Shipped prerequisites.**

1. **T958:** agent isolation for snapshot dispatch, with tmpfs masks inside the read-only mount,
   and `ctx.host.issueHeadSnapshot()` and `ctx.host.readSnapshotFile()`. The transient database-fault
   classifier and tool-dialogue settlement cover T683 items 1 and 2; the deadline is 300 s; each issue makes a new copy retained until task
   scratch cleanup (item 6). Rows carrying a snapshot ref need a
   snapshot-capable worker until they are settled, so roll back only after that.
2. **T959:** symlinks and submodules are omitted and listed; invalid-name and unsupported-mode
   refusals name the path where available, limits name the limit, and object-directory and alternates refusals
   are generic (xhigh review).
3. **T960:** `AgentMiningResult.providerFatalClass` carries the structured refusal class (the
   provider is readable through `invocationId`).
4. **T961:** `ctx.host.assertStepOwnership(tx)` fences a superseded pass in the transaction that
   writes; `scan-record` and `scan-group` use it, and remediation planning must too.

The module's read-only slice in the private repository ships `scan-scope`, `scan-analyze`,
`scan-verify`, `scan-record`, `scan-group` and `scan-report` (task tab and read route), with its
repository scaffold and CI workflows. The seed contains those six steps and no execution contract.
Remediation comes later.

**Needed for the later slices.**

- A scan git service: a scratch repository, credentialed fetch, bounded deepen, diff, ancestry and ref
  checks (`originGitRun` and the credential helper are worker-only), with the issuer accepting that
  repository. Diff targets and remediation need it. Its reads include the merge base of two named
  refs, a commit's first parent and a ref peeled to its commit (R5b): the Branch and Commit targets
  resolve through them, since the module never runs git.
- A pre-dispatch refusal path for `dagExecute` (see `scan-remediate`).
- A max option on the changed-range formatter, unless the module uses the host-plumbing
  `parseDiffHunks` (see Scan targets).
- Module CI (owner, 2026-12-31): slice 1's local-CI route stood for remediation until Actions ran on
  the module repository again (2027-01-01). Module PRs now gate on Actions CI on their head; a local
  run is a pre-check.

**Additional acceptance gates.** Module routes scope all core findings/tasks by the authenticated
owner's repository; possession of a finding id alone grants nothing. Ignore/lift operations carry
a revision precondition and an audit, and a material new severity/location/evidence is presented
rather than silently matched to an obsolete ignore. Source-controlled rules are data under the
existing prompt-containment policy; an archived `AGENTS.md` is not a way to override Haive's
operator-approved rules. Build the read-only scan/report slice before remediation and ship its
snapshot/coverage tests independently. Git/object/fetch and filesystem work has byte, entry,
depth and wall-time bounds, including alternates and symlink cycles. Cleanup waits for scan
invocations and recaps to settle; a retained failed task is resumable. Reports are paginated or
streamed with complete counts: a per-file cap alone does not bound a whole repository's output.

## Remediation build units

**H** = `packages/worker/src/`; **S** = `packages/shared/src/`; **M** = `external-modules/deep-analysis/src/`. Proposed filenames are indicative. Sizes include tests and documentation.

A module unit lands after the host units it depends on. Units within each repository land in table order. All 38 units are built before remediation is switched on (owner, 2026-12-31: every target mode; the HEAD-only milestone was declined). Earlier live-check references share R30’s batch; call counts are not additive. A unit that names a consumer landing later ships the helper and its tests: R19 and R21 wire R7c's omission notices and R14b's reservations into the coder and fix dispatches, and R27a mounts R11's ignore views under its nav and pages.

| ID | Repo | Delivers | Main files | Depends on | Files; changed lines | Risk | Review | Real CLI check |
|---|---|---|---|---|---|---|---|---|
| R1 | host | Public per-issue outcome classifiers and markers | `S/step/`, `H/step-engine/dag-outcomes.ts` | — | 4–6; 300–350 | routine | high | No |
| R2 | host | Task-bound scratch git lifecycle and cleanup | `H/repo/scan-git-workspace.ts`, scratch helpers | — | 4–6; 350–550 | permissions | xhigh | No |
| R3 | host | Validated refs, credentialed bounded fetch/deepen | `H/repo/scan-git-fetch.ts`, transport helpers | R2 | 4–6; 350–600 | permissions | xhigh | No |
| R4 | host | Bound source-tip and ancestry reads | `H/repo/scan-git-ancestry.ts`, host services, `S/step/` | R3 | 4–6; 300–500 | concurrency | xhigh | No |
| R5 | host | Scratch-backed snapshot issuance and bounded tree/diff reads | `H/repo/committed-snapshot.ts`, scan-git helpers, `S/step/` | R3–R4 | 4–7; 350–600 | permissions | xhigh | No |
| R5b | host | Bounded merge-base, first-parent and peeled-ref reads for the Branch and Commit targets | `H/repo/scan-git-ancestry.ts`, host services, `S/step/` | R3–R4 | 4–9; 400–600 | permissions | xhigh | No |
| R6 | host | Owned pre-dispatch DAG refusal, durable reason and replay | `S/step/index.ts`, DAG executor, runner | R1 | 5–7; 400–650 | recovery | xhigh | R30: refusal; 0 coders |
| R7 | module | Owner-selected acceptance-check contract and legacy handling | `M/reply.ts`, `findings.ts`, prompt contract | — (owner, 2026-12-31: scan agents write the check; a person writes it for legacy and fallback findings) | 4–6; 350–500 | routine | high | R30: 1 analysis |
| R7a | module | Durable logical-seat ledger, reservation identities and owned atomic claims | Module schema/migrations, `M/budget/ledger.ts` | — | 4–6; 300–500 | migration | xhigh | No |
| R7b | module | Scope ledger initialization, analysis/voter/grouping/synthesis/retry claims and crash reconciliation; actual-run counts | `M/steps/scan-scope.ts`, scan dispatch adapters, `budget/` | R7a | 5–7; 450–700 | recovery | xhigh | R30: retry/recovery, 2–3 calls |
| R7c | module | Scoped omission notices in analysis, verification, grouping, coder and fix prompts | `M/prompts/`, `verify/lenses.ts`, `group/contract.ts`, omission helpers | — | 4–6; 300–500 | routine | high | R30: omission fixture, 1 analysis |
| R8 | module | HEAD pinning and immutable target state; other target choices gated by R9c | `M/steps/scan-scope.ts`, target helpers | R3–R5, R7b | 4–6; 400–650 | recovery | xhigh | No |
| R9a | module | Base snapshots and complete new/removed-line notes | `M/targets/`, snapshot/range adapters | R8 | 4–6; 350–550 | routine | xhigh | R30: 1 diff analysis |
| R9b | module | Path-scope form/state, subtree finding selection and full-tree reference searches | `M/steps/scan-scope.ts`, target helpers, analysis/verification adapters | R8 | 4–6; 300–500 | routine | xhigh | R30: 1 subtree analysis |
| R9c | module | Diff target forms/resolution, 100-file slices, scope dispositions and dimension rules | `M/targets/`, prompts, analysis/verification adapters | R9a, R9b, R5b | 4–6; 400–650 | routine | xhigh | R30: 2 diff analyses |
| R10 | module | Ignore schema, revision/audit records and replayable intents | Module schema, ignore store | — | 4–6; 350–550 | migration | xhigh | No |
| R11 | module | Owner-scoped ignore list/lift routes and dashboard | `M/routes.ts`, `web/`, ignore service | R10 | 5–7; 400–650 | permissions | xhigh | No |
| R12 | module | Exact/quorum ignore matching and material-change handling | `M/steps/scan-verify.ts`, ignore matcher | R10 | 4–6; 450–700 | recovery | xhigh | R30: 3–6 votes |
| R13 | module | Carry-forward rechecks, durable clearing lineage and unsuffixed-text matching of suffixed rows | `M/steps/scan-verify.ts`, `scan-record.ts`, lineage helpers | R8, R9b, R10, R12; full scope also R9a | 5–7; 450–700 | recovery | xhigh | R30: 3–6 votes |
| R14 | module | Theme/finding triage and authoritative-side/check inputs | `M/steps/scan-triage.ts`, form helpers | R7, R12 | 4–6; 400–650 | routine | high | No |
| R14b | module | Triage-approved remediation allowance, durable coder/fix reservations and reconciliation | `M/steps/scan-triage.ts`, `budget/`, remediation dispatch adapters | R7b, R14 (owner, 2026-12-31: the allowance and core's limits both apply) | 4–6; 300–500 | recovery | xhigh | R30: budget hold/retry, 2–3 calls |
| R15 | module | Owned triage decisions, dispositions and ignore reconciliation | Triage step, decision store | R10, R14, R14b | 4–6; 350–550 | recovery | xhigh | No |
| R16 | module | Landing validation, changed-since-scan disclosure and pre-answer merge | Landing helpers, triage step | R4, R5, R15 | 4–6; 350–600 | concurrency | xhigh | No |
| R17 | module | Indivisible theme splitting and stable overlap levels | `M/remediation/planner.ts` | R14 | 3–5; 400–650 | routine | high | No |
| R18 | module | Atomic DAG rows, stable finding associations and replay | `M/steps/scan-plan-remediation.ts`, plan store | R16–R17 | 4–6; 450–700 | recovery | xhigh | No |
| R19 | module | Fix-oriented coder, insight contract and comment-only assertion | `M/steps/scan-remediate.ts`, checks | R1, R5, R18 | 4–6; 350–550 | data loss | xhigh | R30: 2–3 coders |
| R20 | module | Dispatch-time landing/name/ancestry refusal integration | `M/remediation/landing.ts`, remediation step | R4, R6, R19 | 4–6; 400–650 | concurrency | xhigh | R30: moved base; 0 coders |
| R21 | module | Diagnosis-driven `scan-fix` consumer | `M/steps/scan-fix.ts`, prompt helpers | R19 | 4–6; 400–650 | data loss | xhigh | R30: 2–4 fixes |
| R22 | module | Static seed, predicates, guarded tail and cleanup paths | `M/manifest.ts`, predicates, step exports | R7c, R18–R21 | 5–7; 400–650 | recovery | xhigh | R30: tail/cleanup |
| R23 | module | Finding outcomes through plan/issue/split lineage | `M/report.ts`, outcome projection | R1, R18 | 4–6; 350–600 | routine | xhigh | No |
| R24 | module | Tail output/disposition reconciliation, including missing telemetry | `M/report/tail-findings.ts`, report step | R22–R23 | 4–6; 400–650 | recovery | xhigh | No |
| R25 | module | Complete insight/ignore projections and reason counts | `M/report/insights.ts`, report step | R11–R13, R24 | 4–6; 300–500 | routine | high | No |
| R26 | module | Durable paginated report and owner-scoped reads | Report step/store, routes | R23–R25 | 5–7; 400–650 | permissions | xhigh | No |
| R27 | module | Paginated reason groups, attempted/unconfirmed states and coverage | `M/web/report-tab.tsx`, `web/api.ts` | R26 | 3–5; 400–650 | routine | high | No |
| R27a | module | Findings dashboard with nav/pages, owner-scoped paginated inventory, dimension/reason filters and every Found-not-fixed entry | `M/manifest.ts`, `routes.ts`, `web/pages/`, `web/api.ts` | R11, R25–R27 | 5–7; 450–700 | permissions | xhigh | No |
| R28 | module | No-model host integration: empty, partial, refused and failed paths | Host-flow tests, fixtures | R7a–R7c, R14b, R22–R27, R27a | 3–5; 450–700 | recovery | xhigh | No |
| R29 | module | No-model recovery, fix-loop, stale-owner and cleanup controls | Integration tests, fixtures | R28 | 3–5; 400–650 | concurrency | xhigh | No |
| R30 | module | Live scenarios, evidence capture and acceptance record | Fixtures, scripts, runbook | R29; owner go | 3–5; 300–500 | recovery | xhigh | **Yes: about 60–100 total calls** |

The HEAD-only milestone, declined on 2026-12-31, would have deferred R9a and R9c: two units, 750–1,200 lines. R8 exposes HEAD only;
R9b supplies subtree scope without a base snapshot, and R13 rechecks the HEAD tree after ignore
matching. R5 remains for R16's changed-since-scan tree diff and the bounded diff read behind
R19's comment-only assertion. Branch,
commit and range targets, base-tree reads, removed-line notes and diff slices stay unreachable
until R9a and R9c land; their live diff checks run only in the full-scope R30 batch.

### Estimate

| Measure | Full scope | HEAD-only milestone |
|---|---|---|
| Units | **38: 7 host, 31 module** | **35: 6 host, 29 module** |
| Changed lines | **13,800–22,150** | **13,050–20,950** |
| Working time | **20½–41 days** | **19½–39 days** |
| Calendar planning range | **5–9 weeks** | **4–8 weeks** |
| Deferred work | None from table | R9a + R9c: **750–1,200 lines** |

Estimate basis: 2026-12-31, approximately **½–1 working day per unit**, including a Codex build
and one or two review rounds, plus **2–4 working days** for live checks and resulting review.
Units within each repository land in order; the HEAD-only milestone skips the two deferred units.
The ledger and triage-approved remediation budget are included; it and core's token/USD limits both
apply (owner, 2026-12-31). Registry/channel release work is excluded.

## Critical files (reference, not modification)

- Dimension taxonomy to IMPORT (the one exception: this is used, not just read):
  `@haive/shared/review` (`packages/shared/src/review/dimensions.ts`); the repo/task policy context
  (`step-engine/review-dimension-context.ts`) is worker-only, so read the columns through `ctx.db` and
  `resolveReviewDimensions`
- Fan-out + refuter panel to follow: `steps/workflow/08c-code-review.ts`
- Whole-tree step precedent: `steps/onboarding/07_7-secret-sweep.ts`
- Change-scoped dead-code detection that `dead-code` extends whole-tree:
  `steps/workflow/07b-phase-4-validate.ts`, Step 5 and the Step 4 refactoring-impact check
- Findings persistence + fingerprint: `steps/workflow/_review-findings.ts` (its writer is
  best-effort by design, which is why `scan-record` writes strictly), `findingFingerprint` in
  `@haive/shared/step/review`
- Credential redaction for finding rows: `packages/shared/src/review/cwe.ts` (`isCredentialCwe`) and
  `redactCredentialText` in `credential-scan.ts`
- DAG rows + executor: `packages/database/src/schema/task-dag.ts`, `step-engine/dag-executor.ts`
  (`depends_on` is what blocks a dependent, which is why themes are sequenced by level alone), and
  `step-engine/dag-outcomes.ts`
- Waiver rule and measured fingerprint weakness the ignore sits beside:
  `docs/architecture/review-findings.md`; per-issue review cost: `docs/architecture/review-scope.md`
- Field types the themed triage form uses: `packages/shared/src/schemas/form.ts`
- Untrusted-tree clause: `@haive/shared/step/prompts` (`packages/shared/src/step/prompts.ts`), with
  `REPO_IS_DATA_ACTING_LINES` for the editing pass
- Comment policy `comment-debt` judges against: `packages/shared/src/constants/default-agent-rules.ts`
  and `resolveEffectiveRules` in `packages/shared/src/templates/cli-rules.ts`
- Coverage disclosure convention, and the changed-line measurement a diff target reuses
  (`fileCoverage`, `parseChangedLineRanges`, `changedFilesBlock`):
  `packages/shared/src/step/review.ts`
- Scope fence (`SCOPE_BOUNDARY`): `packages/shared/src/step/prompts.ts`
- Module step SDK and host services (`AgentMiningDispatch.roleKey`, `snapshotRef`,
  `StepHostServices`): `packages/shared/src/step/index.ts`; seats come from the manifest, beside
  core's `STEP_MINING_SEATS` in `packages/shared/src/step-engine/types.ts`
- Refusal classification, its three shipped sites, and the retry veto:
  `queues/cli-exec/failure-class.ts`, the mining barrier in `step-engine/step-runner.ts`,
  `pickFatalProviderError` in `step-engine/dag-executor.ts`, `classifyDagIssueFailure` and the
  `DAG_INFRA_EXHAUSTED_MARKER` precedent in `step-engine/dag-failure-class.ts`, the
  `dag_issue_outcome` enum in `packages/database/src/schema/task-dag.ts`,
  `step-engine/mining-failure.ts`
- The fix loop `scan-fix` is the target of: `ctx.host.loadFixLoopDiagnosis`, `FIX_LOOP_TARGET_STEP_ID`
  and `executionContract` in `packages/shared/src/modularity/execution-contract.ts`, 07's round split
  in `steps/workflow/07-phase-2-implement.ts`
- Fan-out Resume, which re-runs only the failed terminals: `packages/api/src/routes/tasks/steps.ts`
- Shallow clone, the fetch source and the bounded-deepen rule: `repo/clone.ts`, `repo/refresh.ts`,
  `steps/workflow/00a-sync-base.ts`; ref validation: `isBranchName` and `hardenGitArgs` in
  `packages/shared/src/git-args.ts`
- The snapshot: issuer and writer `repo/committed-snapshot.ts`, shared types
  `packages/shared/src/committed-snapshot.ts`, agent isolation in `orchestrator/dispatcher.ts`, the
  reaper `repo/scratch-workspace.ts`, the invocation mounts `resolveInvocationRepoMount`
  (`queues/cli-exec/resolvers.ts`) and `queues/cli-exec/exec-core.ts`, the mining row's requirements
  (`dispatchRequirements`/`recordedRequirements` in `step-engine/step-runner.ts`,
  `task_step_agent_minings` in `packages/database/src/schema/tasks.ts`) and step ownership
  (`step-engine/step-ownership.ts`)
- Pre-answering a later step's form: the `tasks.pre_answers` writer in
  `steps/workflow/06-run-config.ts`, the runner's `overlayPreAnswerDefaults`, and 00a's `base`
  field in `steps/workflow/00a-sync-base.ts`
- Conditional form fields: `visibleWhen` in `packages/shared/src/schemas/form.ts`
- What a workflow task reports as found and not fixed, which `scan-report` reads and widens:
  `INSIGHTS_INSTRUCTION` in `@haive/shared/step/prompts`, `loadUnactedInsights`
  (`steps/workflow/_insight-loader.ts`, `ctx.host`), and the `disposition` writers in
  `_review-findings.ts`
- A commit's stored bytes with no attribute or filter applied, the rule the merge snapshots keep:
  `captureFixBaseline` in `step-engine/git-merge.ts`

## Verification

**Unit (in the module's own suite):**
- Dimension selection produces exactly the expected agent fan-out, and an empty selection dispatches
  nothing rather than defaulting to all seventeen. No dimension survives being deselected.
- The fan-out set equals `REVIEW_DIMENSIONS` plus `coherence`, `comment-debt` and `dead-code` —
  asserted against the imported constant, not a literal, so a dimension added to core fails this test
  until the module handles it. No count is hardcoded anywhere but prose.
- The verifier tally: 2-of-3 dismisses (inverted from `08c`), and an unreadable voter does not.
- `scan-plan-remediation` puts a theme's picked findings into ONE issue whatever files they name, and
  two themes into two. Themes naming a common path land on different levels with no `depends_on`
  between them, and a failed earlier one does not stop the later; themes sharing no path share level
  0. A theme over the file limit becomes disjoint parts on one level.
- `scan-group`'s contract: over a fixture reply with an unknown id, a finding named twice, a finding
  named by none and fourteen themes, every finding ends in exactly one theme and at most twelve
  remain. An unusable reply yields one theme per dimension, named in the coverage record.
- A theme holding both tiers becomes two triage items with one title, and an out-of-scope finding
  never shares a decision with an in-scope one.
- The tier: two voters answering no make a finding `diminishing`; one no plus an unreadable voter
  leaves it `worth_fixing`; `critical` is never `diminishing`; a `diminishing` finding is still
  recorded, offered and reported.
- The triage form pre-chooses nothing, and Choose per finding plans only the findings set to Fix.
- Ignore: a reworded re-raise matched by a 2-of-3 panel reaches no theme, triage entry or report
  list and adds to the report's count; exact text matches with no vote; without a quorum the finding
  is offered marked possibly ignored; a Retry writes one entry; an ignored entry is not re-checked;
  a lifted entry lets the next scan raise the defect; Leave for now writes no entry and is re-raised.
- Findings already recorded are labelled still present on a re-scan, never new, and a
  coherence pair reported with its two sides swapped fingerprints identically.
- Coherence raises a pair with both sides cited, and does NOT raise when one side states a carve-out
  naming the other.
- A coherence finding across two files stays in ONE DAG issue owning both, a theme over the file
  limit never divides it, and another theme's finding in either file runs on another level.
- Two comment findings in ONE file on the SAME line, with identical `extra.other` and templated
  issue texts quoting comments that differ only in digits, produce TWO rows with distinct fingerprints,
  suffixing the collision with letters. Mutation-check by dropping the quoted text from both issues: their full identities
  then coincide and the second row disappears; removing suffixing must fail the distinct-fingerprint check.
- A comment the repo's own rules DEMAND is not raised: a constant marked volatile, a shortcut's
  ceiling, licence provenance. Run it against this repository's `07a-code-simplify.ts` provenance
  comment, which must survive.
- A comment restating the line below is raised as `delete`; a history paragraph is raised as `compact`
  with replacement text; with delete not opted in, no finding carries a delete verdict.
- A symbol with zero static references but a non-call-site consumer is NOT raised: fixtures for a
  name-matched framework hook, a service declared in config, and a method override. Run the last
  against this repository's own `cli-adapters/`, where every `override` in `zai.ts` is reached only
  through the `BaseCliAdapter` that `registry.ts` hands out and all of them must survive.
- Two dead-code findings in ONE file on the SAME line, with identical `extra.other` and issue texts
  naming symbols that differ only in digits, produce TWO rows with distinct fingerprints, suffixing
  the collision with letters.
  Dropping both symbol names makes their full identities coincide and removes the second row;
  removing suffixing must fail the distinct-fingerprint check.
- With scope set to a subtree, a symbol referenced only from OUTSIDE that subtree is not raised, and a
  dead-code finding carries the blast radius of its removal.
- The per-file cap: the coverage record names the file and the count it truncated.
- Each selected dimension dispatches as its own agent in its own seat (`roleKey` = the dimension's
  `id`, `agentTitle` = its `label`), and no dispatch asks for two dimensions' findings — asserted on
  the output contract each prompt carries, since the seam clauses rightly NAME the neighbouring
  dimension. A diff target over 100 files dispatches one agent per dimension per slice, and no
  slice is truncated.
- A dimension whose agent was refused (its mining result carrying the refusal class) is recorded
  REFUSED with its provider while apply() folds the others; an unclassified failure is recorded as
  did-not-complete, never as REFUSED and never as a clean dimension.
- Target resolution over a fixture repository holding a root commit, a merge and two branches:
  branch → merge-base, commit → first parent (root commit → empty tree), range → `from` after proving ancestry to `to`; a diverged range refuses. A ref starting with `-` is refused before any git command runs, the fetch
  included, and every git argv carries a person's ref only after `--end-of-options`, inside a
  fully qualified refspec, so a branch named `+topic` is fetched as itself; a tag naming
  a tree is refused before any diff runs; a branch with no commits of its own, an empty range and
  a subtree holding no changed file each refuse at `scan-scope`.
- Moving a branch after `scan-scope` changes nothing `scan-analyze`, `scan-verify` or the report
  reads.
- A full target on the root's own commit reads the snapshot, not the root: a tracked file edited
  at the root is named in the coverage record, and its edit is never scanned.
- A shallow fixture whose range base lies past the deepen bound is refused naming the depth reached,
  never scanned as the part that was fetched.
- The scan git service's first fetch of a ref is `--depth=1`, so its repository holds a shallow
  boundary of its own and deepens from there; a walk that still meets a missing object refuses the
  target, naming the object.
- With security on one CLI and two other dimensions on another, a security run whose stubbed
  invocation exits non-zero with the measured refusal text leaves the two landed and security
  REFUSED in the coverage record, and switching its seat and using Resume re-runs that one terminal.
- The report route returns nothing for another owner's task or finding id.
- Under a diff target: coherence raises a pair only when a side lies in the changed lines;
  `dead-code` raises a pre-existing symbol whose last caller the target removed; `comment-debt`
  raises nothing outside the changed lines and the blocks around them.
- A finding an earlier report left unconfirmed is cleared only by a 2-of-3 re-check citing the
  current `file:line`, and the clearance is a row of the clearing scan: the scan after it neither
  re-checks nor lists that finding, while the earlier rows are unchanged; one in a REFUSED dimension, a cap-truncated file or outside the target stays
  listed as unconfirmed, and its absence from the new findings alone clears nothing.
- A tail reviewer finding present in its step output whose `review_findings` write failed is listed
  with its disposition unknown.
- A scan that re-finds a recorded finding lists it as still present, neither as new nor dropped,
  and writes a row of its own for it; triaging and remediating that finding writes the disposition
  and the plan association on the new row and leaves the earlier task's row byte-for-byte
  unchanged.
- Triage marks a finding whose file differs between the scanned commit and the landing tip, and
  offers no remediation when the landing branch does not contain the scanned commit.
- A diff target that deletes a function and renames a file makes both files' base-side versions
  readable in the base snapshot and names the removed lines as numbered there; `backward-compatibility` then
  raises a remaining caller of the deleted function, and `dead-code` a symbol whose last call the
  target deleted.
- A read-only folder import is scanned from a snapshot filled without writing to its `.git`, and
  triage offers it no remediation.
- A snapshot of a commit whose `.gitattributes` asks for line-ending conversion and a smudge filter
  holds the blob bytes unchanged and runs no filter; a symlink (inside the tree or pointing out of
  it) and a submodule are omitted, listed and named as not scanned.
- A clone whose `.git/config` sets `remote.origin.uploadpack`, `core.sshCommand`, a credential
  helper, `diff.external`, a textconv driver, `core.fsmonitor` or a hook runs none of them during a
  scan, since every git command runs in the scratch repository, and its changed lines come from
  git's own diff.
- A `.gitattributes`, `info/attributes` entry or `core.attributesFile` marking a changed text file
  `binary` changes none of the scan's line notes.
- A tail step's `loop_back` re-enters `scan-fix`, the seed's declared target, which reads the
  diagnosis and edits the integration worktree; `scan-fix` skips round 0, and the seed passes the
  composition validator.
- A malformed tree holding `.`, `..` or `.git` entries (written with `hash-object -t tree
  --literally`) refuses the target with the path named and writes nothing outside the snapshot.
- A folder import carrying a `refs/replace/` entry for the target: the snapshot, the diff and the
  recorded SHA all describe the target's own commit, not the replacement.
- A `scan-record` whose write fails fails the step and leaves no finding in its output without a
  row, and the Retry writes each row once.
- A file with more than 20 changed ranges is listed with all of them, or past the prompt budget
  with none, and never scoped to the first 20 alone.
- A change of mode alone (`100644` to `100755`) arrives in the snapshot with the new mode.
- Two slices raising one finding (the same dimension, path, line, issue text and `extra.other`)
  record one row. Findings sharing a normalized fingerprint but differing in line, exact issue text
  (including digits) or `extra.other` record separate rows with distinct fingerprints, suffixing
  collisions with letters.
  Mutation-check exact deduplication by removing it and expecting the duplicate-row assertion to fail;
  removing suffixing must fail the distinct-fingerprint assertion for each collision fixture.
- A `scan-record` re-run after a crash that followed its commit takes the task's own rows as this
  scan's, and labels none of its findings still present.
- A later scan's finding whose issue differs from an earlier row's only in its digits is new, not
  still present; one whose text is unchanged but whose line moved is still present.
- A full or branch target whose `to` was typed as a tag or a bare SHA asks for a landing branch at
  triage.
- A scan of branch B while the checkout is on A pre-answers 00a's `base` with B, and
  `scan-remediate` dispatches no coder when the integration HEAD lacks the scanned commit (a base
  changed on the form), lacks the landing tip re-resolved at the source (a fast-forward 00a could
  not make), or that tip no longer holds the scanned commit (a branch force-pushed since triage,
  whose old local tip still holds it). A root on a detached HEAD refuses remediation, and a
  landing name that starts with `-` is refused at triage before it is stored.
- A committed `.env` in the snapshot is visible to the security dimension, which reports its
  file, line and kind and never its value.
- `scan-report`'s tab renders `Found, not fixed` for every scan, with no input that hides it: a scan
  whose triage picked nothing lists every verified finding there, and a scan that left nothing
  renders the one-line empty statement rather than omitting the section. Fixtures put one entry in
  each reason group — not picked, no authoritative side, no remediation offered, a refused issue,
  a failed issue, still present from an earlier scan, out of scope, an unpicked coder insight —
  and each lands under its own reason; a merged issue's findings are listed as remediation
  attempted and unconfirmed, and no row is written `fixed`; an insight 08e picked is listed as implementation attempted;
  a tail reviewer's `accepted_risk` row and its last round's `open` row are listed and its
  `dismissed_refuted` row is not; more than 30 unpicked insights are all
  listed; a REFUSED dimension appears in the coverage record and not in the section; a stale
  status message on a step changes no entry's reason.
- A triage that picks nothing, and a remediation whose every issue fails, each reach `scan-report`
  with the guarded steps recorded `skipped`: no reviewer runs `assertReviewableChange` on an empty
  change set, and nothing is committed. Under the record-and-continue policy, a remediation whose
  only issue fails with review off, and one whose escalation cannot replan, each end `scan-remediate`
  `done`, and a refusal before dispatch lists every planned finding as offered no remediation,
  naming the reason. Where an issue was planned, `12-no-change-cleanup` runs when nothing merged and
  `12-worktree-cleanup` when something did, and the integration worktree and its branch are gone
  afterwards.
- An issue holding two findings whose coder reports a different file set still classifies both
  findings by that issue's outcome, and a finding whose issue an advisor split is merged only when
  every sub-issue merged, otherwise taking the worst sub-issue outcome.

**Core (in the worker suite).** Shipped with T958 to T961; keep these green:
- A `ctx.host` issuer gives a step a snapshot ref of HEAD that a mining dispatch mounts, and a snapshot
  dispatch applies agent isolation.
- A tree with a symlink or a submodule yields a snapshot that omits and lists them, and a refusal
  names the path or limit.
- A refused mining result carries the refusal class and an unclassified failure does not.
- A superseded pass's write is refused by the ownership guard.

These exist and stay green:
- The fan-out barrier fails the step on a rate-limit, auth or server-error row and degrades on a
  content-filter row — a table over every `ProviderFatalClass` member, so a class added later has
  to be placed. An `08d` fan-out with one refused seat ends degraded, carrying that seat's "did not
  complete" finding.
- `pickFatalProviderError` returns nothing for a content-filter run, so no sibling coder is
  cancelled; the refused issue ends `failed_unrecoverable` with that classified error and no advisor
  dispatch, and its siblings merge, with per-issue review on and with it off.
- A mining dispatch naming a snapshot mounts it alone and read-only, with committed-file
  masking equivalent to the pinned repository tree and the base tree bound read-only outside the workdir, for a read-only folder
  import as for a clone, and so does the same agent replayed from its row: a reserved agent a dead
  worker never sent, and a wave agent recovered through the retry path.
- Completing or cancelling a repository task reaps its scratch workspace, snapshot included; a
  failed one keeps it.
- `00a-sync-base` refuses a `base` that starts with `-` or breaks git's ref-name rules, and every
  fetch it runs carries its refspec after `--end-of-options` with the source fully qualified, so a
  base named `+topic` updates `refs/heads/+topic` from `refs/heads/+topic` and nothing else.
- A seed span whose predicate is false records each of its steps `skipped` and runs the step after
  it; one whose predicate is true runs as if unguarded.
- Under the record-and-continue policy, a level with one failed issue merges its others and the
  step completes, a dependent of the failed issue is recorded blocked and never dispatched, an
  accepted issue whose branch is empty is left unmerged with the no-change marker while the step
  completes, a replanner abort records its issues and the step completes, and an environment
  halt or a merge halt still fails the step; without the policy, every existing DAG test is unchanged.
- `loadUnactedInsights` with no limit returns every unpicked insight, and the picked ones marked
  when asked; gate 2 uses `INSIGHTS_AT_GATE` (30), counts the rest and lists no picked
  insight, while gate 3 pages the complete selectable inventory.

**End to end on the dev stack.** The first slice runs 1, 3b, 3c, 3d's raising half and 3h's theme half;
2, 2b, 3 and 3d's remediation need remediation, 3e and 3f the diff targets, and 3h's Ignore half triage.
1. Scan this repository with 2 dimensions and a small budget; confirm findings land in
   `review_findings` with `deep-scan:` reviewer ids and the coverage record names the fifteen
   dimensions that did not run.
2. Set one theme of two findings to Fix; confirm remediation creates one DAG issue, one worktree, and
   merges, and that the report's `Found, not fixed` section lists every finding left unpicked, and
   the two merged ones as remediation attempted and unconfirmed.
2b. Run a scan and pick nothing at triage; confirm the task ends on `scan-report` with the
   remediation steps and the tail recorded `skipped` and every verified finding in the section.
3. Re-scan; confirm the remediated findings are re-checked by the verify panel and leave
   `Found, not fixed` only on its quorum, and the report says what is new.
3b. Run coherence alone over this repo's own rules, `AGENTS.md` and KB; confirm every finding cites
   two `file:line` sides, and that the carve-out `2fffb947` added is not raised as a conflict.
3c. Run `comment-debt` alone over this repo; confirm the comments the default rules demand survive (a
   shortcut's ceiling, a constant marked volatile), that two findings in one file are two rows, and
   that coherence and `comment-debt` do not both raise the comment-rule example.
3d. Run `dead-code` alone over this repo; confirm no adapter override or registry-reached symbol is
   raised, that a commented-out block is raised by `comment-debt` and not by this dimension, and that
   remediating one finding and re-scanning surfaces any symbol the deletion newly orphaned.
3e. Scan a commit range of this repository — `from` a commit a few merged PRs back, `to` `main` —
   with two dimensions; confirm every finding cites a file the range changed or its blast radius,
   the coverage record names both refs and both SHAs, and a second run of the same range lists the
   first run's findings as still present rather than reporting a clean window.
3f. Scan one older commit whose files `main` has changed since; confirm the agents read the
   snapshot (a finding's line matches the file at that commit, not at `main`), triage marks the
   finding as changed since the scan, and cancelling a second such scan mid-analysis leaves no
   snapshot on disk and the repository's `git worktree list` unchanged.
3h. Scan this repository with enough dimensions to raise at least thirty findings; confirm they
   arrive as at most twelve themes, nits under `diminishing` with their reasons, and that a theme set
   to Ignore is absent from a re-scan's triage and counted in its report.
4. Install path: publish to the registry, install with a scoped token, verify `docker history` shows
   no token, and the module reaches `active` only on the loader's boot report.

**Adversarial:** remove the module while a `deep_scan` definition exists — the definition must become
non-selectable with a named reason, and an in-flight task must honor the shipped lifecycle: missing steps mark it dead, never
filter the snapshot or complete it; reinstall and boot revival resume only once dependencies
resolve. Ordinary removal keeps data, and purge remains refused while a live/dead task uses it.
