# Step 11 reconcile measurements

`11-phase-8-learning` records one `learning.reconciled` task event (payload version 1)
for each logical apply attempt, including refinement submissions and failed applies.
The event is measurement telemetry. It changes no prompt, form, learning bytes, promotion,
or step output. Learning files now carry separate P1.2 provenance (below); P1.3 RAG attribution remains separate work.

## Identity and replay

`_learning-outcome.ts` derives the event's UUID primary key from the event name, task id,
step-row id, round, invocation id (null on bypass), and `rerun_generation`. The runner
captures that generation in `StepContext` from its row, rather than reading mutable state
at the end of apply. Explicit resets increment it; recovery preserves it, even when it
bumps the orchestration epoch (see [Worker restarts](worker-restarts.md)). An epoch is
therefore deliberately absent from the key. No schema change is needed.

The insert uses `ON CONFLICT (id) DO NOTHING`. Concurrent inserts and a replay cannot
create a second event. A deliberate Retry with the same retained invocation/form gets a
new event through its generation. The first recorded observation wins: replay must not
replace an earlier failure's counts with a reconciliation against files it already wrote.
Filesystem replay is separate: learning provenance carries a stable operation id (below),
so an earlier successful write is reused even if telemetry was never recorded. A hard process kill before
`finally` cannot record its unfinished observation; replay records its observation under
the same key. Counts describe completed operations observed by the recorded apply, not
an atomic filesystem/database commit or a reconstruction of writes before a hard kill.

## Payload v1

Only counts, fixed rule ids/ops, status and the bounded invocation/round/generation
identity are recorded. No title, learning id, body, repository path, instruction or
transcript is copied into the event. The task and step ids occupy their existing columns.

- `listed`: `total` includes only ids the prompt can list; `withExcerpt` counts nonblank,
  collapsed excerpts among them; `omitted` includes cap omissions and unlistable ids.
- `learnings.proposed` counts raw array entries. `parsed` counts structurally valid
  entries before admission; `invalid` counts malformed entries. `rejected.file_line_evidence`
  counts only structurally valid insert/update entries rejected for missing file:line
  evidence. Deletes require a target but no citation. Prompt advice such as general
  training or CI coverage is not machine checked and has no rejection counter.
- `learnings.kept` counts admitted agent ops by insert/update/delete. `downgraded`
  separates unknown updates becoming inserts from unknown deletes dropped by the planner.
  `planned` counts the resulting operations, including deterministic fallback entries
  when `source = stub`; fallback entries are never counted as agent proposals.
- `learnings.human` separates inline clears and planned removals the reviewer
  unticked (`removed`), body changes (`edited`, ignoring
  trailing newlines) and the surviving ops excluded by the writeFiles checkbox
  (`excluded`). `approved` counts the final enabled ops by kind. Edited and excluded may
  overlap. `reviewed = false` means apply failed before staged review completed, or the
  person asked for a refinement (`status = refine_requested`); zeros there are not evidence
  that the person accepted or rejected everything.
- `investigation` counts a proposed nonnull block, valid parsed blocks, final `kept`,
  inline `humanRemoved` and `humanEdited`. The staged frontmatter date and trailing
  newlines do not count as edits. `reviewed` distinguishes failure before its staged
  review. Bug-fix eligibility, the write checkbox and the local/global destination keep
  their existing behavior.
- `globalCandidates` has separate proposed/parsed/invalid/file-line rejection counts.
  Its `kept` is the valid selected set, gated by repo-stack availability; it is known
  before filesystem writes so a later failure does not erase the person's approval.
- `writes` separates attempted, succeeded and failed operations. Learning counters are
  by op; investigation and global counters also have `notWritten` for a promotion that
  returns null. A failure records completed earlier writes and the failing operation,
  then rethrows the original error. A failed filesystem operation may have partially
  changed its target; success counts only an operation that returned successfully.
- `status` is `completed`, `refine_requested`, or `failed`. Refinement records proposals
  but no approvals or writes. `source` identifies parsing versus deterministic fallback.

The event insert runs in `finally`; a refused insert warns and never replaces a step
result or its original failure. This is not a required security/audit write.

## Readers and checks

The authenticated events API returns these rows unmodified, only when asked with
`?type=learning.reconciled` (benchmark consumers). The web Activity feed filters this
measurement type through `activityEvents`; an all-measurement list uses the normal empty
state. Task history, steering, learning refinement, merge/dead/stop recovery, estimates,
statistics and timing backfills already select their own event types. Event types and
payloads in the database/API/web contracts are open strings/records; there is no closed
union or exhaustive switch to extend. Readers checked: learning refine and accepted
(`_learning-feedback.ts`), the history digest, fix loop, merges, the statistics module and
the timing backfill scripts all filter by type; the only unfiltered reader is
`GET /tasks/:id/events`, which without `?type=` leaves out `HIDDEN_ACTIVITY_EVENT_TYPES`.

`11-phase-8-learning-outcome.test.ts` exercises each stage, replay and deliberate Retry,
partial insert/update/delete/investigation/promotion failures, failed event insertion,
and body-free payloads. Its snapshot was captured on unchanged production code: prompt,
form, apply output, learning content and promotion arguments compare identically after
normalizing the investigation clock and excluding the separately tested P1.2 footer and 11b write hashes. `step-runner-park-fold.test.ts` pins captured
generation delivery. The committed tests pin deduplication through a fake store; the real
`ON CONFLICT` path was checked once on a throwaway PostgreSQL before merge (one row after
replay, two after an explicit Retry) and has no committed test.

## Reading the events

A step can carry several events: one per round and per `rerun_generation`. For counts of
what a run finally did, read the latest generation per (step row, round). A recovery or re-drive of the same invocation reuses its learning files (a Retry supersedes the
invocation, so it is a fresh one); already completed operations do not increment filesystem-write
counters again. A fresh invocation or changed proposal is
distinct and still suffixes a colliding insert. Do not sum generations as unique learning counts. Drafts rejected in full are
re-rolled before the form (`shouldRetryPreForm`); only the final invocation's reply is
counted, so machine rejections on earlier re-rolls leave no trace.

## Learning provenance (P1.2)

Each learning written by `applyLearningOps` carries a trailing HTML comment in the reserved
`haive-learning-provenance` namespace. Its JSON has `version: 1`, `origin` and `updates`. An
insert's origin records the writer's task id, UTC ISO timestamp and `bodyHash`; an update
retains that origin and appends its own task id, UTC timestamp, `beforeHash` and `afterHash`.
Each new origin and update also records `cli` (the provider family id, up to 64 characters)
and `model` (the adapter's `model_identity.served`, up to 256 UTF-16 code units). Step 11
looks up the invocation that supplied the approved proposal by invocation, task and step-row
id. Requested, configured and billed models are never substitutes for the served model.
Missing or invalid values become `null` independently. Neither field accepts line breaks
or HTML comment delimiters. Deterministic fallback entries have two nulls.

Both fields are optional in version 1 so existing origins and updates keep their original
shape. A correction attributes only the new update. Neither field participates in operation
identity, and replay never rewrites an earlier stamp to add them.

A new origin or a content-changing update may also carry `motivation`: the incident that
prompted it, as optional ids only (`findingId`, `gateRejectionEventId`, `prEventId`,
`prNumber`, `landedSha`, `revertEventId`; `learningMotivation` in `learning-provenance.ts`).
An absent id is omitted, and a stamp with no motivation has no key. Step 11 labels the
displayed digest items (review findings and actual gate rejections), the P7 outcome list while
`taskOutcomesEnabled` is on, and the `PROMPT-DEFECT` reports 11e triages. Each learning,
investigation, global candidate and defect link resolves only the labels it cites: finding and
gate labels against the refs `detect` saved, outcome and defect labels against the snapshot
checkpointed in `llm.prepare`, never a newly ranked list. An invalid or foreign label drops
alone, and a P7 event is re-read for switch, scope and supersession at apply. Step 11 strips
labels from every article, title and file name it writes, at render and at write, never from the
hashed entry. Knowledge-base sync edits the agent makes itself are not stripped; only the prompt
forbids labels there. Skill-sync capabilities and rationales are stripped when parsed. A marker that starts inside the digest's kept head widens the tier cap by
its own length, so the unlabelled history keeps its full budget. Resolved ids go to a new global
draft and, through `defectLinks`, to 11e.

`LEARNING_UPDATE_HISTORY_MAX` is **5**: origin is retained indefinitely, the last five updates
are retained, and older update records are dropped. Stamps optionally carry an `operationId`:
two SHA-256 hashes separated by a colon. The prefix identifies the task/step row, round and
invocation; the suffix also includes the proposal's original ordinal and entry. Original
unprefixed operation hashes remain readable and reusable for the same proposal. Recovery epochs
and Retry generations are excluded, as are reviewer edits. An insert reuses the file whose
origin records that operation, including its collision suffix and staged-draft id.

Target decisions use the pre-apply set: files inserted by this same apply are excluded from
update/delete lookup, while all on-disk filenames remain reserved for collision allocation.
An unknown delete that was dropped on the first pass stays dropped on replay, and an unknown
update stays an insert. This also holds for supersession expressed as delete plus insert.
Before executing a planned delete, apply atomically publishes write-ahead intent under
`.haive/learning-deletions/<apply hash>/<entry hash>.json`, using the same operation identity
as learning provenance. The record retains the target id, title and last pre-unlink bytes so
later updates can preserve their provenance chain. This recovery directory is outside
learning readers, RAG sources, knowledge diffs, committed KB paths and staged drafts. The
repository setup excludes `.haive/` through `.git/info/exclude`; ordinary staging honours that
exclude. The directory is not deleted when drafts are regenerated and needs no database migration.

Replay reads only its apply's directory and uses a record only when its exact delete entry
and target still match. It restores pre-apply target membership and reserves the removed slug:
updates cannot turn into resurrecting inserts, and a delete-plus-insert replacement keeps the
collision suffix whose staged draft the reviewer edited or cleared. A deletion intent proves
that earlier operations on its target finished. If the target is absent, unlink finished too;
if it is still present, replay skips the earlier prefix and retries unlink. Later recorded
updates can prove a longer completed prefix. Repeated replay therefore preserves files and
bounded history even if no reconcile event was written.

Intent is published before unlink because a crash between unlink and a later event or record
would otherwise lose the only identity. A refused intent write prevents unlink. Recovery reads
the directory and every hash-named record strictly, including symlinks: containment refusals,
EACCES/EIO and resource errors propagate and fail apply; absence remains absence. Malformed
records, a target id that is not a single file name (empty, `.`, `..`, or holding `/`, `\` or
NUL) and mismatched operation identities also fail apply rather than silently restoring a
deleted learning. Any other name is accepted, since a pre-existing learning may be named
anything.
Records remain until their workspace is removed; they are not pruned. When no worktree row
exists, apply uses the repository workspace, so its `.haive/` records persist there.
Existing deletions without a record cannot be reconstructed retroactively. Rollback reverts
the code commits in reverse order; older code ignores the records, but pending/replayed applies
then lose these deletion and staged-filename protections. Retain records if restoring the fix.

A recorded update proves that target's preceding operations in the same proposal completed;
replay skips that prefix, preserving bytes and history. The default atomic filesystem write
publishes content and identity together, independently of the best-effort reconcile event.
Legacy records without an operation id remain readable but cannot prove an earlier write's identity.
Within one apply, repeated updates to one
target chain from the bytes the preceding operation successfully wrote. An update whose
after-hash equals its before-hash returns the prior file byte-for-byte, without a new date or
history slot, including for legacy files.

Hashes are SHA-256 over the heading and prose with reserved metadata removed, CRLF normalised
to LF, and exactly one final LF. Rendering and both sides of an update use that same
normalisation, so the origin and successive update hashes form one chain. They identify
content, not a signature against direct file changes. No new telemetry is added, and no body
or transcript is copied into a telemetry event. A file without supported provenance reads as
`origin: "unknown"`; updating it keeps that unknown origin while recording the correction.
Never infer an origin from a filename, commit date, task title or the task that first reads
it. Malformed, duplicate, non-trailing or unsupported metadata is also unknown.

The deterministic writer owns the footer. It strips reserved blocks from proposed content to a
fixpoint: removing an inner block can reassemble a marker, so stripping repeats until no
further block can be removed. It stops after eight passes: a body nested deeper takes one pass a
level, so it is cut from its first remaining marker instead. This includes malformed/unclosed
blocks and quoted samples.
Origin comes only from the prior stored file. Removing or forging metadata in a proposed or
staged full-body rewrite cannot remove or replace that origin. A staged draft cleared of prose
is removed even if its footer remains; metadata-only edits do not count as human body edits.
Apply rebuilds the footer after reviewer edits, so hashes describe approved content and dates
for content-changing updates describe the write rather than its earlier preview.

A trailing comment alone leaks into a short learning's 200-character excerpt and RAG chunks.
`learningContent` strips it before `learningExcerpt` takes its heading-free excerpt and before
`extractMarkdownSections` extracts learning sections. Onboarding's `10-rag-populate` and the
workflow's pre-sync/reindex use that same extractor: metadata reaches neither indexed text,
embeddings, chunk hashes nor the step-11 listing. Legacy text without a reserved marker stays
byte-identical. Adding the footer leaves its indexed chunks and hashes identical: **no reindex
is required**. Body corrections use the normal incremental sync.

The existing human knowledge diff shows origin task/date in the step-11 preview and the stored
file at the 11b commit gate. Raw file downloads and Editor/Terminal retain the record. An
agent opening the raw file also sees the footer; provenance is absent from listed and
retrieved text, not from raw-file reads. There is no separate learning management UI/API to
extend. Retrieval and the playground keep showing learning content only. Step 11 accepts optional
`sources` labels from the checkpointed prompt for each proposal and returns explicit
`defectLinks` for 11e to match by fingerprint and reporting invocation. The labels stay
outside operation hashes, and the form, admission rules, reconciliation decisions and
event counts retain their contracts.

Learnings remain repository markdown, not database rows. Commit/push/merge,
clone/import/export, legacy relocation and reset carry or remove the whole file, including
provenance. Learning bodies are not onboarding templates; no manifest or schema-version change
is needed. Local investigations are distinct KB runbooks. Global candidates/promoted
investigations already carry `sourceTaskId`, `createdAt` and supersession links in the global
KB and may carry optional incident identifiers in `motivation`. Files authored outside the deterministic writer have no
trustworthy task stamp and read as unknown unless they already carry a supported record;
import never invents one.

`shared/test/learning-provenance.test.ts` pins origin, bounded history, before/after identity,
unknown legacy records, nested-marker stripping at depths 3 and 6, unchanged-update replay,
CRLF hash continuity and stable parse/render. Worker `11-phase-8-learning-provenance.test.ts`
pins actual file writes, staged edits, both reader exclusions, nested markers through preview
and staged full-body replacement, unchanged indexed hashes, repeated-target updates and
clearing prose with a footer left. The outcome tests cover all 32 two-operation
sequences across insert/update/delete/supersession and new/pre-existing targets, identical insert
ordinals, apply-prefix isolation and original unprefixed identities. Deletion controls cover
crashes before and after unlink with telemetry refused, intent-write refusal, damaged records,
task/step/round/invocation/proposal isolation, and staged replacement suffixes and cleared drafts
through repeated replay. The provenance tests also recover deletion intent from real disk and
verify that the normal learning reader and index remain empty after deletion. Real-filesystem
`11-phase-8-learning-deletion-read.test.ts` controls run the step apply path against symlinked
records, apply directories and `.haive`, an unreadable record (non-root only), and invalid stored
target ids; recovery fails without resurrecting the learning. Generated collision suffixes and
truncated trailing hyphens remain readable on replay. The original reconcile snapshot remains
unchanged after excluding the separately tested footer and `knowledgeWriteHashes`. Step 11b
uses these hashes to check local learning and investigation bytes before committing them.
