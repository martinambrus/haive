# Review findings and waivers

`review_findings` is the durable record of what every reviewing step raised — 07b's validator, 08c/08c2, 08d's adversaries. Findings otherwise live only in `task_steps.output`, which a manual retry nulls, so nothing could say whether a reviewer change helped. `recordReviewFindings` (`_review-findings.ts`) is the only core insert (a module may record its own rows under the rules in [Modules](modules.md#core-row-writes)), and its historical readers inform: `loadFindingRecurrence` counts earlier rounds for `recurrence_count`, and `GET /stats/quality` aggregates it. Those aggregates never decide a verdict. Every write there is best-effort and never throws — telemetry must not fail the review that produced it.

`disposition` is the verdict on a finding. Every value that is written has exactly one core writer (module writes follow [Modules](modules.md#core-row-writes)):

- `open` — default. Nobody has ruled on it.
- `dismissed_refuted` — 08c's refuter panel disproved it. Written at INSERT, because the insert happens on the final apply() after refutation ran.
- `dismissed_human` — the developer picked a subset at gate 1.5 (`08d2`) and left this one out. Written by `dispositionReviewFindings`.
- `accepted_risk` — the fix loop hit its round cap (or oscillated), and the developer accepted the remainder at the escalation gate. Written by `acceptRemainingReviewFindings` from the queue's gate resolver, which is why that one takes a database or transaction handle rather than a `StepContext`. Accept with a next step calls it inside the gate's transaction, so the findings are accepted only if the gate closes and the task moves; its own savepoint keeps a failed telemetry statement from aborting that transaction. Accept with no next step still writes it as a separate statement after the gate closes, so a crash between the two leaves the findings open on a finished gate.
- `fixed` / `recurred` — declared, SUPERSEDED, and must stay unwritten. Recurrence lives on `recurrence_count` instead (below); `fixed` should never be written at all, because absence of a finding is not evidence it was fixed — a reviewer that was skipped, budget-killed, or simply reworded it produces an identical absence. Do not read `open` as "still outstanding".

Both UPDATE paths are scoped to the CURRENT round and guarded on `disposition = 'open'`. The round scope matters because the same fingerprint recurs on its own row every round, so an unscoped update rewrites the history of rounds the developer never saw — and because with no `fixed` writer, an earlier round's rows are `open` whether they were fixed or recurred. The `open` guard keeps the more specific verdict: a refuter's disproof and a gate-1.5 waiver both outrank a blanket acceptance. Findings raised AFTER the acceptance stay `open` and are NOT swept into it — the developer accepted the remainder they had been shown, not findings nobody had seen yet. That is the normal case, not an edge one: acceptance stands down the FIX loop only, while `restartLoop` (a gate-2 reject) is suppression-immune, so a later round runs and records more. MEASURED on the dev install, every accepted task has findings past its accepted round (accepted 7 / findings to 9, 4 to 5, 5 to 7, 6 to 9). Those surface at gate 2, where the call is the developer's again.

For an alternate QA result producer, gate 1.5 checks payload fingerprint references
against physical rows for the same task, actual producer row and current round.
Its detect snapshot carries that host-resolved producer row id separately from
role data, and the physical disposition UPDATE adds a `task_step_id` guard.
The same fingerprint can exist under two producers, so filtering references alone
would still allow one producer's waiver to update the other's row. Canonical QA
retains the existing update scope. Fingerprint generation, earlier-round history,
recurrence and the current-round/open guards stay unchanged.

A waiver is CONTEXT, never SUPPRESSION. Nothing reads `dismissed_human` back, and 08d2's detect deliberately does not fold on it. A verdict is about a MOMENT, not about the defect — the reason 08d gives where it carries its disproved set forward, and a human declining to spend a round on something is far weaker evidence than a PoC a verifier actually ran and could not reproduce. What a partial fix round leaves behind instead is a task-ledger entry (`formatWaiverLedgerEntry`) whose wording invites a re-raise and asks what changed; `augmentPromptWithLedger` already carries it into the next round's prompts, so it needs no plumbing of its own. Accept-as-is at gate 1.5 records NOTHING — those findings still surface advisorily at gate 2, so the call is deferred rather than made.

`recurrence_count` records how many EARLIER rounds of the task already saw that reviewer flag that FILE, stamped at insert by `recordReviewFindings` from `loadFindingRecurrence`. A counter beside the verdict rather than a disposition value, for two reasons: recurrence is orthogonal to a ruling (a finding can be both refuted and recurring, and `disposition` holds one value), and both disposition UPDATE paths are guarded on `disposition = 'open'`, so a `recurred` written there would hide exactly the most-repeated findings from a gate-1.5 waiver and from the escalation gate's acceptance. Surfaced two ways: `recurrenceTag` prefixes gate 2's finding lines with `[repeat xN]` plus a one-line legend, and `buildRecurringNote` (08c) hands the next fix round an "Already tried" block, since each round is a fresh `claude -p` and `loadPriorFixContext` dedupes prior diagnoses by prose.

The key is `(reviewerId, normalised path)` — deliberately NOT `fingerprint`. MEASURED across 9,750 findings in 68 multi-round tasks: the fingerprint matches across rounds 5 times (0.05%) because it hashes the issue TEXT and two rounds' descriptions of one defect are different sentences, while (reviewer, path) matches 1,408 of 3,294 (42.7%) and reading the rows confirms those are one complaint re-raised — one across 19 rounds, every row still `open`. The cost of the coarser key is that two DISTINCT defects in one file count as a repeat, which is why every surface says "this reviewer already flagged this file" and never "the same defect". Nothing branches on the count; it informs a human and a prompt.

`fingerprint` is `sha256(reviewerId, path, normalised issue)` — line numbers and ids stripped, path KEPT, since the same defect in two files is two findings. Rows are written PRE-merge, one per adversary that reported a finding, while every later step sees only the survivor of 08d's location merge and has no reviewer id to rebuild a key from. That is why 08d attaches the collapsed set to each surviving finding as `fingerprints[]` (same shape and reason as 08c's `RefutableFinding.fingerprints`), on the OUTPUT copy only so the merge's own objects and `raw` stay untouched.

08c's reviewer-agnostic refuter `dispatchKey` is separate from durable identity. It
hashes the normalised path and a whitespace-collapsed, trimmed snippet, preserving
code case, numbers and ids. A snippet shorter than 16 non-whitespace characters, an
absent snippet, or a credential finding uses issue identity in the internal
`refuter-fallback` reviewer namespace instead. That dispatch domain is separate from
both snippet keys and legacy empty-reviewer issue keys; durable reviewer identities
stay unchanged.
Credential classification shares `isCredentialFinding` with durable raw redaction:
credential CWEs (`isCredentialCwe`) and credential reviewers (`CREDENTIAL_REVIEWERS`)
use the issue fallback. A peer or lens finding with no CWE is keyed on its snippet
when that snippet meets the length threshold; classification does not inspect its text.
The dispatch key never enters prompts, logs, events or titles; only its hash prefix
addresses the agent. A snippet panel lists every merged distinct claim, deduped by
`findingFingerprint('', path, issue)`, with its reviewer, worst severity, every distinct
location of the claim (in first-seen order), issue and proposed fix. Its header and
title use the entry's worst severity. Refutation is all-or-nothing: `refuted: true`
is allowed only if EVERY listed claim is not a real defect; if any one stands, the
panel must answer `refuted: false`. A single claim at one location retains the
existing prompt. Snippets never enter the prompt.
One panel's unanimous cited verdict applies to every eligible row with that dispatch key,
not every row with its durable fingerprint: identical issue prose can name different snippets.
On deploy-straddling reads, any current-panel result takes precedence. With none,
08c accepts results only under legacy issue-panel ids, requiring unanimous cited
refutations from every old panel merged into the new entry. Only old code produces
those ids: every new dispatch, including an issue fallback, uses a separate domain.
The existing refuter-prefix wave check permits one wave and prevents a second dispatch,
so a new wave cannot supply legacy evidence for an undispatched overflow finding.
Old-wave overflow findings also stand without their own legacy results. On rollback,
an old reader cannot match new panel ids, so those findings stand. No durable
fingerprint, recurrence key or persisted shape changes.

The canonical `findingFingerprint` implementation lives in
`packages/shared/src/step/review.ts`, re-exported by the worker's `_review-findings.ts`.

## Pre-report gate

`preReportGate({ severity, outOfScope })` (`steps/_pre-report-gate.ts`) builds one
shared assignment contract for 07b's initial and repeat validators (code and
documentation), every 08c reviewer (peer, security and all four lenses), every
08d finding-producing adversary, 04a's spec audit, 05's review passes, 08c2's code
audit and the DAG per-issue reviewer. It requires file:line evidence (08d may instead
cite the URL it tested and the response it observed, as its reply shape allows; 04a
and 05 cite the spec section, plus the file and line read for a claim about code), a
concrete input/state-to-failure account, and reading callers/readers before claiming a broken
contract. Five false-positive checks cover impossible inputs, style or narration
preferences, established patterns without demonstrated failure, speculative
performance, and unrequested features. Every finding that passes is still reported
in full; no findings is valid.

Each step supplies its own severity sentence: 08c defends severity against its
existing guidance, including lens-specific rules; 07b sends critical/high to the fix
agent and treats medium/low as advisory, reserving critical/high for behaviour,
data-loss or security impact, or an unmet spec requirement (the documentation
protocol instead reserves them for a claim a reader would act on that the tree does
not support, an undisclosed weakness that could expose data, credentials or access, or
an omission without which a reader would act wrongly or get stuck, and its Step 4 and
coverage rows carry the same two rules); 08d blocks on critical/high and treats medium/low as advisory,
reserving critical/high for an attack that succeeds, shown against the running app
where one is available, with a data, security or user-visible effect. Verification still removes `not_reproduced` findings from 08d's blocking set;
untestable findings remain blocking.
04a and 05 use only high and medium, reserving high for a gap that would leave an
implementation wrong, incomplete or stuck (05's sentence names it the tier that keeps
its review/correct loop iterating). 08c2 reserves critical/high for broken behaviour,
lost data or a vulnerability. The DAG reviewer uses high for broken behaviour, lost
data, a vulnerability or an unmet acceptance criterion, medium for a real defect that
leaves every criterion met and low for a cosmetic point. The report-only 04a and 08c2
sentences never say a finding blocks.

Out-of-scope routing is separate from the false-positive checks. 08c follows its
scope fence: peer/lens observations go to `## INSIGHTS`, while security still reports
every out-of-scope vulnerability in full as a finding with `in_scope: "no"`; only the
security reviewer's gate says so.
07b routes out-of-scope observations to its markdown report, never to in-scope
`issues`; its verdict key lists every issue and identifies critical/high as the
ones sent to the fixer. 08d has no scope fence and supplies no routing line:
pre-existing weaknesses its adversaries reach remain findings. 04a and 08c2 route
out-of-scope observations to `## INSIGHTS`; the DAG reviewer does the same, and one
it lists in `issues` anyway needs `in_scope: "no"`. 05's strict reply has no other
channel, so the reviewer's own unrequested ideas are left out.

Placement is part of the contract: append the gate after the fallback persona,
beside the assignment/reply shape and severity guidance. `agentDefinitionGuidance`
gives a repository's own reviewer definition precedence over the embedded protocol;
putting the gate inside that protocol loses it on onboarded repositories. 07b has no
agent pointer and appends the gate in its shared output contract, after either inline
protocol. 04a, 08c2 and the DAG reviewer have no agent pointer: 04a places the gate
before the spec text, and the other two end with it. 05 appends it after its persona
block and dimension scope override on both review passes; its corrector is not a
producer. 08d2 is a human decision form over existing findings, not a finding producer;
08c refuters and 08d PoC verifiers return verdicts on existing findings.
Finding shapes, severity coercion, blocking thresholds and refutation stay unchanged.

## Insight application journal

`insight.batch` task events are required state, separate from review telemetry. Protocol
and envelope version 1 record `manual_08e`, `auto_08e` or `gate3` intent, reservation, invocation and outcome stages.
The intent names the source step row, explicit rerun generation, stable occurrence ids and
loader identities, and starts every selected item as unconfirmed. Each stage is deduplicated
by batch/stage/generation while holding the owned source-row lock and the task owner/epoch
fence; dead and terminal task states refuse writes. Pause lets an existing intent finish; a new automatic intent is held. A failed required write prevents
dispatch. Reservation references share the mining insert transaction.

The editor reports exactly the selected id set, with `applied`, `already_handled` or
`not_applied`, change descriptions and a reason. Applied requires a nonempty change list.
Malformed replies and legacy scalar reports remain unconfirmed per item; the editor is never
automatically rerolled. Write and replay paths refuse unknown or unreadable stored records.
The acted-insight projection skips those records with a payload-free warning, leaving the
items unacted so they are offered again. Selecting such an item still fails at the strict
intent write while the unreadable record remains; only an empty submit passes. Reports describe agent
claims, never verified repairs, and never write `review_findings` dispositions. The journal
survives output-clearing Retry; an intent without a settled report remains unconfirmed.
Gate-3 intents additionally store bounded host evidence as
`worktreeBeforeDigest: { sha256, incomplete }`. SHA-256 binds sorted path/stamp pairs;
each stamp already binds the file hash, kind and executable bits. No per-file map is
written to new journal records. Historical maps are accepted for recovery and stripped
before any new publication; their old writer-local equality cannot authorize a shortcut.
The API also omits historical maps from browser event copies without rewriting storage.
The comparison baseline is the continuation's original gate-3 intent, captured before
any 08e writer pass. Retry of 08e never replaces it with that writer attempt's own start.
Outcomes record `worktreeUnchanged` after a complete digest comparison of the final Git
deliverables, including dirty/untracked files, deletions, type and executable-bit changes.
Ignored runtime artifacts are excluded. Missing or incomplete evidence is unknown,
never proof of no edits. An entirely `not_applied` batch with that host proof takes its
ordinary successor and records the structural `checksSkipped` reason
`all_not_applied_unchanged` in step output. The required outcome journal preserves the
decision across a lost done write. Any applied, uncertain or changed outcome retains the
checks continuation.

## Insight continuation state

A nonempty settled manual outcome containing an applied report can authorize a v1
`insight_revise` continuation. Its source row, generation, batch and fresh check round
are persisted in the output/routing verdict and required `insight.continuation` event.
The event and any `validation.recheck_requested` return address commit with the task
pointer under owned fences; neither is best-effort telemetry. Continuations never alter
review dispositions or report an item as verified merely because its writer said applied.
The configured check tail returns to an owned 08e checkpoint. Manual applications end
there without another selection; automatic applications refresh the inventory for the
next bounded cohort. Gate-3 picks use the same journal and the gate-3 continuation mode described below.

`insight.auto_round_started` is required protocol-v1 state. The owned source-row lock
precedes a task-row lock, serializing task-wide admission and the event insert.
Each task has at most three claims, including failed classifier opportunities. Retry
and Resume retain these events; epoch takeover reuses the same source generation.
Claim reads pick their known input fields and tolerate additive loader metadata;
unknown claim protocol versions and invalid required fields still refuse replay.
`insight.classified` records the exact id set, normalized consequence, host eligibility
and classifier invocation references before an `auto_08e` writer intent is dispatched.
Missing, duplicate, invented or malformed classifications get at most one second
classifier attempt, then a manual reoffer with unclassified items. Security, data-loss
and regression kinds are forced consequential on the host. Unknown ownership,
unsafe/protected/missing/linked locations and upstream/framework source cannot authorize
automatic edits. Minor and nit results remain listed, never selected automatically.
New identities after the third claim remain unclassified with `cap_reached`.
These are agent classifications and application reports, never verified-repair telemetry.

A justified `not_applied` is a settled decline, not an interruption: it stays selectable
manually and does not prevent new identities from being classified in the next round.
Only `unconfirmed` or a missing writer outcome holds new automatic work for inspection.
Claims without results and eligible consequential results without a journal selection
are reoffered manually after explicit Retry, with `pending_writer`; spending a classifier
opportunity never silently settles an unwritten improvement.

## Insight summary reports

`InsightSummary` is a deterministic protocol-v1 projection of inventory, classifications
and the required batch journal. Class is independent of outcome. Shifted aliases are
grouped, every selected occurrence retains its attempt, legacy picks stay unconfirmed,
and conflicting reports within one batch show mixed rather than an applied claim.
Item, field, provenance and attempt display copies are bounded with explicit omissions.
Neither the summary nor an agent's applied report writes a review disposition or claims
that checks passed without evidence.

For tasks with insight identities, gate-3 FormSchema sections show the summary and
apply persists `findingsSummary`. Zero-identity tasks retain their existing LLM recap.
Automatic history is loaded in `(created_at, id)` order; the summary uses the shared
`INSIGHT_AUTO_ROUNDS` bound for both its stop reason and cap-reached item outcomes.
A generic report link remains readable after completion, including quick paths without
learning. Required `task.markdown_report` events hold complete immutable snapshots,
one per source generation, written under source ownership and task owner/epoch/dead/
terminal fences. Each insight and each attempt is a separate bounded report entry. Full original
occurrence fields and every source reference follow in deterministic chunks of at
most 2,000 source characters before escaping; clipped form copies do not replace
complete report evidence.
The owner-scoped `GET /tasks/:id/reports/:reportId` pages entries, and `/events` bounds
its item copies too. Unsupported report payloads return typed HTTP 422 rather than
an internal-server error. The generic reader renders every body through MarkdownView.
`insight.page` and `task.markdown_report` stay available through the events API with `?type=`
and are hidden from the human Activity feed alongside insight batch records.
