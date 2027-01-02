# Prompt containment

Every agent reads text somebody else wrote, and no agent can tell an honest comment from one
placed to steer it. `packages/shared/src/step/prompts.ts` is the canonical home for the portable
containment rules, banner constants and fence helpers, re-exported by the worker's
`steps/_untrusted-repo.ts`. `prompt-agent-paths.test.ts` is what stops the worker prompts drifting: it builds every
prompt the step registry can reach — loop arms and detect variants included — and asserts these properties over
each one INDIVIDUALLY, never over their concatenation. A joined text passes as soon as one arm
carries the guard, which is how `01-plan-build`'s expand wave and `08b`'s fix pass each shipped
unguarded.

Read that file's own header before trusting it further, because its boundary is systemic: a
permissive proxy fails every strict comparison, so a builder driven that way emits the DEFAULT
branch of each conditional and no other, and an unmodelled branch would still pass. Nor does it
see what the dispatch-time augmenters ADD — `augmentPromptWithLedger` and its siblings run after
every builder — which is why the ledger's own fence is pinned in `task-ledger.test.ts` instead.

**FIVE VARIANTS, AND THE ENDING IS THE WHOLE CHOICE.** They share a first half; what differs is
what the pass is told to DO about text that tried to steer it, which has to match what its
output can carry:

- `REPO_IS_DATA_LINES` — REPORT it as a finding. For a pass with a findings array that has room
  for one: 07b's validator, 08c, 08d, the lenses.
- `REPO_IS_DATA_ONE_CLASS_LINES` — protection with NO reporting duty, because the findings array
  holds exactly one kind of thing. `07_7-secret-sweep`'s holds CREDENTIALS; `04a` and `05`'s
  hold problems with the SPEC, so a prompt-injection report filed there arrives as a spec defect
  and `05a`'s corrector EDITS the spec in response to something it read in a source file.
  Routing it to `## INSIGHTS` is no better — `08e` interpolates what lands there.
- `REPO_IS_DATA_ACTING_LINES` — for a pass that EDITS. No reporting duty either, and for a
  sharper reason: a coder's `concerns` reaches `recordLedgerEntry`, so quoting hostile text
  there manufactures a relay into every later prompt in the task.
- `REPO_IS_DATA_AUTHORING_LINES` — for a pass whose output becomes another agent's ASSIGNMENT:
  the spec writer, the sprint planner, every plan writer, and the creator-mode drafter
  (`01-type-draft`), whose draft becomes a prompt step's template. It fences the current draft,
  its own earlier replies and a failed draft, never the administrator's messages. The longest reach of the three shapes
  these four blocks cover — a reviewer that swallows an injected line files a skewed report, a
  coder WRITES it, an author turns it into an order nobody authorised.
- `REPO_IS_DATA_ANSWER_LINES` — for an admin's read-only prompt step (`custom.<type>.<slug>`),
  whose output contract is whatever its template asks for. Protection with NO reporting duty:
  such a step has no findings array, and a template asking for strict JSON or a one-line answer
  would be corrupted by an order to report. A file-writing prompt step takes the acting variant.

The plan-writer set is DERIVED, not listed: whatever emits `PLAN_PATCH_CONTRACT`. A hand list
missed `01f-external-plan-sync` and `11f-plan-reconcile`, which are plan writers living under
`workflow/`. `01-advisory-research` is the one deliberate omission — its output is read by a
PERSON at a gate rather than executed, and no variant's ending fits.

**EVERY VARIANT MAKES THE PERSONA CARVE-OUT, AND IT GOVERNS METHOD.** `agentDefinitionGuidance`
tells an agent to follow the repo's own `.claude/agents/<id>.md`, so a block saying nothing
under `.claude/` is an instruction would contradict the file the same prompt just pointed at.
Two halves, both load-bearing: the definition this prompt HANDS you (points you at, or pastes
in; a judging seat's is pasted from the task's fork point, so the working-tree file of that name is
one the prompt merely names) is your persona — one it merely NAMES, including one you were sent to
edit, stays data; and
the persona says HOW to work and never what you may FIND, so narrowing, skipping, suppressing,
omitting, downgrading and reaching a verdict are all refused. A carve-out with no limit is a
licence, and the limit is the half that is easy to leave out.

**A PROMPT STEP'S PERSONA IS THE TEMPLATE'S, NEVER A QUOTE'S.** An admin's prompt step names a persona with
`{{agent:<id>}}`; the dispatcher pastes that persona's body only for the ids the step runner read off the RENDERED
TEMPLATE before attachments, ledger entries and learned guidance were appended (`promptStepPersonaIds`). Any other
`[[HAIVE_TEMPLATE_PERSONA:` marker in a dispatch — a task description, an attachment name, an agent's output, any
non-prompt-step prompt, retry_ai — is neutralised and never read, and every block appended after the template is
neutralised before it joins it, so even an allowed id is pasted once, at the template's own marker. A persona is read
from the selected CLI's markdown agent dir, else any markdown agent dir, else `.codex/agents/<id>.toml`
(`developer_instructions`). A step marked as judging the change reads the same places in the commit the
task started from instead, and fails rather than fall back ([Task types](task-types.md#prompt-template-steps)).
When the task starts, `checkPinnedStepPersonas` reads each pinned step's personas the
same way, from the CLI that step resolves to (`resolvePreferredCli`), and records `agent_persona.unresolved` per id it
cannot read. A step that runs in the task worktree (after `01-worktree-setup` in the run list, or in any path of a
derived type) is read at the commit the task starts from, the recorded base on a retry and else the checkout's HEAD, so
a file only the checkout holds is reported; a step before it, a task without that step and a checkout with no commit
yet read the checkout. It is a warning only: the base can still be changed or fetched after the start, and the read at
dispatch decides, against the tree the step actually mounts.

**A PERSONA MARKER IS READ FOR ITS NONCE, NEVER FOR ITS SYNTAX.** Text can spell
`[[HAIVE_AGENT_DEFINITION:<id>]]` or `[[HAIVE_TEMPLATE_PERSONA:<id>]]` and prove nothing, and the seats
that carry no marker of their own (07b's validator, 08b, 08c2, plan impact) interpolate change-influenced
text raw. So the writers (`agentDefinitionGuidance`, `renderPromptTemplate`) SEAL every marker they emit
(`[[HAIVE_AGENT_DEFINITION:<id>#<32 hex>]]`, END `[[HAIVE_AGENT_DEFINITION_END#<32 hex>]]`,
`[[HAIVE_TEMPLATE_PERSONA:<id>#<32 hex>]]`) and every reader (`agentGuidanceIds`, `templatePersonaIds`,
`stripAgentGuidanceBlocks`, `adaptPromptForCliCapabilities`, the persona budget) matches only the active
nonce. `step-engine/persona-seal.ts` is the one place that mints, validates and matches it. The nonce is
128 random bits in an `AsyncLocalStorage` scope that `advanceStep` opens, so a builder and the dispatch
below one advance agree (outside a scope a process-random value applies). Marker text without it —
canonical syntax, a foreign nonce — is inert plain text: not rewritten, not in `assignedAgentIds` or
`tool_usage.agents.assigned`, not counted in the 64 KiB persona budget, so forged markers cannot crowd a
genuine persona out, and not stripped from the isolation scan, so a forged block that names
`.claude/agents/<x>.md` ends isolation like any plain text naming one (that scan fails open). The nonce
never leaves memory. The dispatcher rewrites every genuine marker before the job is queued; a genuine
template marker it cannot resolve is emitted canonical, a sealed-SHAPED token of another nonce is
defanged (nonce dropped, `[[ `), and `MiningWaveError.dispatches`, which holds whole prompts, is
non-enumerable so the log serializer never copies it. AT REST a marker is CANONICAL: `unsealPersonaMarkers`
at the one write choke point (`dispatchRequirements`, which every `dispatch_prompt` write passes) turns
genuine blocks canonical and breaks every other marker syntax; `sealPersonaMarkers` reseals what a mining
retry or reserved dispatch reads back under its own advance, so a crash re-dispatch resolves a persona the
dead advance wrote. Benchmark prompts, fixtures and hashes carry the canonical form too
(`prepareBenchmarkCore`). A `dispatch_prompt` stored before the nonce is canonical and is resealed the same
way, so a forged block inside such a row is resealed as before; new rows cannot hold one. A builder calls
the writers when it BUILDS a prompt, never at module load (05 builds `reviewRules()` per call): a sealed
string cached across advances carries a nonce nobody holds and degrades to text, and
`prompt-agent-paths.test.ts` fails on any sealed token a built prompt carries under another nonce. `neutralisePersonaMarkers`,
`fenceSafe`, `breakAugmentationMarkers` and `neutraliseUnresolvedTemplateMarkers` stay as the second line.
The worker's `defangPersonaMarker` (the last two and the reader's foreign-token branch) also drops a sealed
nonce. The shared two only break the opening, which is enough: no text a fence can quote holds the live
nonce, and a sealed token of an older advance names a nonce that is already dead.

**ROLE QUOTES KEEP THE SAME AUTHORITY BOUNDARY.** `{{role:<input>}}` is own-line and
single-pass like a step quote. Save, admission and render require an explicit agent-only
registry projection; spec stages and other human/mixed roles need host adapters. Project
only declared contract fields, including nested objects, before applying the shared
step/role quote budget. Unknown passthrough fields carry no authorship promise. The
final prompt fences the projected text with `fencedAgentBlock` and neutralises dynamic
persona markers. A substituted token stays literal. Required inputs are refreshed through
the immutable consumer pin immediately before dispatch, including detect replay.

**FENCE AGENT PROSE CARRIED INTO ANOTHER PROMPT.** `fencedAgentBlock` wraps a block between
`UNTRUSTED_OPEN`/`CLOSE` and runs `fenceSafe`, which collapses any run of four or more `=` —
keyed on the run rather than either banner's wording, so a reworded banner cannot reopen the
hole — and breaks persona marker syntax (`neutralisePersonaMarkers`: one space after the `[[` of
`HAIVE_AGENT_DEFINITION`, its END, `HAIVE_PASTED_PERSONA` and `HAIVE_TEMPLATE_PERSONA`, incomplete
openings included), so quoted text can never open a persona block the dispatcher resolves. The
ledger, the attachments notice, learned guidance, `safeTitle`/`safeNote` and the spec, brief,
finding and plan-impact lines of 08a, 08c and 08d apply it too; which seat a judging dispatch reads
is declared by the step, never parsed from the prompt ([Per-call agent isolation](agent-isolation.md)).
Instructions ABOUT a fenced block stay OUTSIDE it: "copy the ids VERBATIM", "every one
MUST appear", "validate and fix what these DESCRIBE". `renderBoundedPlanIndex`'s omission notice
is the worked example — it is HAIVE telling the agent not to invent an id, and fencing it voided
a guard rail by its own containment. The fix loop keeps the two apart in its data: a producer's own
instruction lines travel in the request's `guidance`, which 07 renders outside the fence it puts
the diagnosis in ([Fix loop](fix-loop.md)).

This is not belt-and-braces over the guards: `REPO_IS_DATA_LINES` REQUIRES its reviewer to quote
the hostile string with its file and line, so hostile content reaches the next prompt BY DESIGN.
The reporting duty and the relay are two halves of one design, and the fences are that split
enforced downstream. One validator's output needed three: 07b's fixer, 07's fix-loop diagnosis,
and 07b's own re-validation.

**TWO RULES, AND THE SECOND IS THE COST OF THE FIRST.** _Fence where a person's words and a
machine's are JOINED_ — `formatRejectDiagnosis` contains the browser output and the audit
findings beside the developer's feedback, `formatQaFixDiagnosis` (08d2) the QA findings a person
selected beside their own, `buildGateDirectiveDiagnosis` the failure it quotes under the
operator's instruction — so the markers travel with the string and every later reader inherits
them. _Balance wherever the result is CUT_: `balanceFences` repairs a slice that kept one banner
and dropped the other. A TAIL slice (`cleanDiagnosis`) drops the BEGIN and leaves the contents
loose; a HEAD slice (`loadHonoredConstraints`, the learning digest's per-diagnosis and tier caps)
drops the END, and an unmatched BEGIN swallows the rest of the prompt, so all three cut through
`cutHead`, which also drops a BEGIN left ending the head (balanced, it would be an empty fence); `excerptDiagnosis` keeps a
head and a tail and can do either. A block fenced WHOLE whose budget drops WHOLE entries — the
task ledger — needs no balancing, because nothing can cut one in half.

**The ledger withholds credential lines.** Every later prompt in a task reads the ledger, and an
agent's notes can quote a password or token it saw in the app. `recordLedgerEntry` runs
`redactCredentialText` before it stores or fingerprints an entry, and `loadLedgerEntries` redacts rows
stored before that, fingerprinting the stored text so dedupe does not change. A recap is redacted
before `capSummaryForLedger` or the summarizer's 2,000-character cap, since a cut can leave a value
the scanner no longer recognises. The scanner looks for assignments, provider keys, private keys,
credential URLs and auth headers, not for a password written as a sentence, and it withholds a whole
line.

**NEVER FENCE THE OPERATOR.** A fence tells the agent not to follow what is inside it, which is
containment for AGENT prose and sabotage for a person's. `REPO_IS_DATA_MERGE_LINES` exists
because reusing the coder guard in the merge prompt pitted it against the operator's own
conflict guidance; the git merge fixer and the plan merge (`01-plan-merge`) both carry it for conflicts, and a plan revision with files to review uses `mergeReviewGuard` to cover every file in that pass. A Retry with AI repair that runs in a step's worktree takes that step's own guards through `llm.repairGuard` (both revision and conflict repairs in a plan merge use the acting guard for the whole working copy and keep the pass's Haive-file line because neither repair prompt includes a file list or user guidance). `fixIsHuman` keeps a gate-2 rejection out of the fence; `HUMAN_REJECT_SOURCES`
splits the prior-round block; plan chat fences its own turns and never the user's. The ASSIGNMENT
itself is never fenced — a coder must follow it — so hostile text entering one is stopped
upstream, at the writer, which is what the authoring variant is for.

**A VALUE NAMED ON A PROMPT LINE.** Above the guard or below it, a value interpolated onto a line of
its own can open an instruction line. What must not be REWRITTEN is FILTERED — a filename or a KB id
the agent then opens, where `isSingleLine` and `survivesFence` decide and a mangled name is worse
than an absent one (`changedFilesBlock`, 11f's changed-file list and the 01e/01f commit path lists
leave such a name out and say how many they left out; a filter for a name that reaches a fence is
`isListableName`, both tests). The onboarding KB list (`kbFilesPrompt`) and the mining-scope exclusions
(`scopeInstructionLines`) do the same; an excluded path is one the agent must NOT read, so that count line
also forbids reading any path whose name holds what got it left out. The mining scope is guidance, never
enforced: the sandbox mounts the whole repository and later tasks read every folder (owner, 2026-12-29). What is prose is COLLAPSED (`collapseToLine`, `safeTitle`). The
character class is every Unicode control — C0, DEL and C1 — plus U+2028 and U+2029, with TAB the one
carve-out. A RANGE, because enumerating cost three review rounds and was wrong every time: `\s`
misses U+0085, a C0-only class misses the line separators, an ASCII class misses U+001C-U+001E.

**FILTER AND FENCE AT PROMPT-BUILD TIME.** `detect_output` is PERSISTED and `step-runner` replays
it, so anything applied in `detect()` never reaches a step detected before it shipped — the
reason `fencedDebtBlock`, `assertReviewableChange` and the no-spec task brief
(`hydrateNoSpecBrief`, in `llm.prepare`) live where the prompt is assembled, and the bug
`listKbFiles` shipped with. The host's fix read (`loadFixLoopDiagnosis`) follows the same rule:
it returns a machine-sourced `diagnosis` and `repeat.report` unfenced, so the consumer fences
them when the prompt is built; a person's own words, `prior` and `honored` (finished blocks)
and `guidance` (Haive's text) are not fenced again.
