# Translator review converges: errors only after the first sweep, edge checks for neighbours (T819)

> **Shipped** 2026-12-15: module #38 (`7a59c4e`, migration 0020) and #40 (`eceb103`). Leftovers on board T830. The
> status below is as written.
>
> Status: design approved by the owner 2026-12-13 (T819); this plan written 2026-12-14; nothing built. Build after T767
> activation slice 1 (module migration 0019 is taken by it; this plan's migration is the next free number).
> Evidence: Codex read-only design `.claude/tmp/codex-run/T819/analysis/design.md` (module main `e37640b`, file:line
> throughout). Resolve references by symbol; line numbers drift.

## Context

On the owner's 2-unit sample (ae8fb29c) every applied review correction re-opened the other unit through its edge window,
so each sweep re-reviewed both units and found about one more change: 13 sweeps, 25 review calls, 25 proposals (12
fluency, 8 accuracy, 4 terminology, 1 omission), the last five sweeps one proposal each, until the doubled call budget ran
out. The reviewer is asked for all five categories (accuracy, omission, terminology, fluency, style) on every sweep
(`src/protocol/review.ts`, `src/prompts/review.ts`), and a unit re-opened only because a neighbour's facing window changed
gets a full re-review (`seamInvalidations`, `src/protocol/patch.ts`; reasons `own` / `before` / `after` in
`translator_review_invalidations`).

Owner decision 2026-12-13: (1) after the first sweep a re-review asks only for errors (accuracy, omission, terminology);
(2) a neighbour re-opened only because its edge text changed gets an edge check of that window, not a full re-review. Goal:
most reviews end in one or two rounds. Keep the review hash and replay rules, the call ceiling and consent.

## Approach

**Review policy.** A versioned, optional `reviewPolicy` descriptor in the stored review intent parts:
- absent: legacy full review, all five categories, the exact old prompt;
- `{version:1, kind:'errors-full'}`: the whole unit, errors only;
- `{version:1, kind:'errors-edge', sides:'before'|'after'|'both', anchorInvocationId, scopeHash}`: errors only, editable only
  inside the recipient's facing edge(s).
Unknown versions, extra keys and invalid combinations are refused, never read as a full review.

**Selection.** One store-level resolver, used by derive, reserve, budget derivation, bind and accept. A unit at context
version 0 (first coverage) keeps the legacy policy, retries included. A positive context version gets errors only:
`errors-edge` when every outstanding reason since its last satisfied coverage is `before` and/or `after` (both sides one
call), `errors-full` when any reason is `own` or no verified full coverage exists. The resolver first honours a policy
already pinned for that exact task, step, revision, unit and context: an existing intent of any state, or a call-budget
wait (T820) whose stored key matches the legacy candidate, including a granted wait before its first intent. Never select
from attempt number, Retry generation or the proposal round hash.

**Errors only, enforced.** The new prompts allow only accuracy, omission and terminology, require a concrete source or
approved-term error and welcome an empty list. `validateReview` rejects fluency and style in a new-policy reply
(`CORRECTION_INVALID`), at both the step's direct call and the store's acceptance. The category SQL check stays wide for
historical rows; a legacy reply keeps all five.

**Edge check.** For recipient B, the changed neighbour window stays read-only (as today); B's facing edge is editable:
`before` gives B's head window, `after` its tail window, both gives their union. Windows keep today's 300-word / 4,000-
character bounds. An offset-aware companion of `edgeWindows` returns the same text with original block coordinates (UTF-16,
separators excluded, no `indexOf`), frozen and hashed at reservation. The prompt carries the changed neighbour window(s),
the editable fragments with up to 80 characters of read-only context, the complete matching source blocks, glossary, style
and headings; the mandatory parts are never dropped by the prompt-budget loop (refuse before spending instead). Validation
runs today's full-block checks, then requires each correction to lie wholly inside one permitted interval of its target
block. Apply rechecks containment from the accepted policy, never from freshly computed windows (out-of-mask: refusal code
`range`).

**Coverage.** An edge acceptance proves an already covered unit stays covered after a changed seam; it never proves first
coverage. Its descriptor names the previous satisfied coverage, and the lineage must reach a full acceptance in the same
owner, task, step, revision, unit and polish lineage, with a strictly older context and every intervening reason handled.
The shared cursor verifies this (metadata only, bounded), so progress, forms, Finish (T773) and rendering agree; a missing,
foreign or stale anchor fails closed.

**Hash and replay.** The legacy branch is byte-identical: `REVIEW_PROTOCOL`, key formula, hash algorithm, result hash and
correction fingerprint unchanged, and an absent policy is omitted from the hash object (adding a default field would change
every historical hash). A new policy enters the dependency hash, so the semantic key differs for different policies on
identical inputs. Literal prompt bytes are not hashed; a later semantic prompt change needs a new policy version.

**Calls.** An edge or errors-only review spends one ordinary review call and one bound attempt through the existing
admission; no new allowance, ceiling or consent. Invalidation is unchanged: an applied edge correction can re-open the next
unit. This bounds each sweep, not the number of sweeps.

## Convergence

Expected, if the reviewer finds the material errors at first and introduces none: a clean book takes N calls in one sweep;
one corrective batch then clean checks takes N + |A| calls in two sweeps, where |A| <= min(N, 3K) for K changed units. Not
a guarantee: a reviewer can keep proposing plausible accuracy edits on alternating sides of a seam, and the owner can keep
applying them. The finite bound stays the call allowance (T772, T820). No hard sweep cap in this plan: a cap is a new owner
policy (a truthful stop reason and a Finish authority, since today's Finish needs a call-budget wait), decided after
measurement.

## PRs (module repo; xhigh review: replay keys, coverage, compatibility)

1. **Errors-only follow-ups.**
   - Migration (next free number): one nullable `review_policy jsonb` column LAST on `translator_review_results`, with a
     bounded CHECK for null or a recognised versioned object; no backfill. Result accounting keeps today's row projection
     for null policies (adding a column changes `octet_length(r::text)`); new rows pay their descriptor bytes.
   - Policy parsing, the legacy hash branch, the pinned-policy resolver (intents and pre-intent T820 waits), errors-full
     prompt and validator, metadata-only cursor hashing, waiver snapshot compatibility (legacy snapshots unchanged; new
     histories add a bounded policy digest). All re-reviews stay full-unit in this slice.
   - Controls red on `e37640b`: identical bodies with different policies give different keys; the old hash and prompt
     golden are unchanged; a positive-context review rejects fluency and style while a first-sweep retry permits them; old
     bound, unbound and terminal intents and a no-intent budget wait resume with the exact old key, attempts, grants and
     reply; the 6-unit fluency-churn script ends after one clean follow-up.
2. **Neighbour edge checks.**
   - Offset-aware window masks, mandatory edge prompt projection, reason classification (own dominates, both sides one
     call), containment at validate and apply, the edge descriptor and lineage verification in cursor, render and Finish.
     Reuses PR1's column.
   - Controls red on `e37640b`: the exact editable fragment; an interior or read-only-margin correction is rejected; a
     missing or wrong anchor fails progress and render; own plus neighbour gets errors-full; seam propagation, short
     overlapping windows and a cross-batch seam still invalidate; the measurement shows narrower prompts and fewer unrelated
     proposals without claiming fewer calls in every case.

## Compatibility

- Old consent: provider permission, maximum calls and storage quota untouched; narrower scope needs no new consent.
- Old Apply / Ignore / Later pages keep their hashes, tokens and parsing.
- A pinned legacy request (intent or T820 wait) finishes in legacy mode; later unpinned re-reviews use the new policy.
  Mixed history is valid; it is never rewritten.
- No host change: the existing pre-form continuation and form re-entry suffice.

## Rollback

Module migrations roll forward only (an older executable refuses an unknown receipt). The rollback is a compatible release
that keeps the migration, the policy decoders and hash branches, honours pinned requests and accepted edge coverage, and may
stop selecting new policies for future unpinned contexts. Never deploy raw `e37640b` after the migration, never read an edge
acceptance as a full review, never revert a migration file. Text already applied stays applied.

## Measurement (no spend)

The disposable core + module PostgreSQL harness (`node scripts/test-ingest.mjs`), a fake provider writing strict JSON into
fake `cli_invocations`, and one generated sample reused for base and candidate: at least 6 units (and 8, to cross the
four-unit scheduling batch), unique `randomBytes` tokens, about 900 words per unit plus a short overlapping-window variant;
no real text. Start with `review:false` so the production store drives the first reviews. Scripts: fluency churn on one seam
(base: 13 sweeps until the budget; candidate: 2 sweeps, 1 proposal); long-unit scope control (an unrelated interior
proposal offered to an edge check is rejected); genuine seam accuracy (still accepted; an alternating-forever script still
reaches the T820 wait on both, showing no two-sweep guarantee); coalescing and geometry; compatibility and interruption.
Record per accepted invocation: sweep, unit, context, policy and sides, key, calls (translate and review apart), proposals by
category and outcome, prompt characters. Evidence: `comparison-input.json`, `base.json`, `candidate.json`, `comparison.md`.

## Open decisions

- **D1.** A hard sweep cap and its stop form: not in this plan; decide after the measurement (recommendation: none unless the
  measurement shows long tails on real tasks).
