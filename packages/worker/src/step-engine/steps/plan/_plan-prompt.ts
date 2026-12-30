import { PLAN_PATCH_MAX_OPS, planTaskProposalSchema, type PlanTaskProposal } from '@haive/shared';
import { retryPlanPatch } from '../../../plan/patch-retry.js';
import {
  applyPlanPatch,
  retryPlanConflict,
  stripNodeRefPrefix,
  type ApplyPlanPatchResult,
  type DbOrTx,
} from '@haive/shared/plan';
import { schema } from '@haive/database';
import { and, eq, isNull } from 'drizzle-orm';
import type { StepContext } from '../../step-definition.js';
import { parseAgentJson } from '../workflow/_agent-json.js';

/**
 * The one description of the patch contract every plan agent is given.
 *
 * Written once because three step sets emit it and a drifted copy would mean an
 * agent producing patches the applier rejects — which surfaces as a lost reply
 * rather than an obvious error.
 */
export const PLAN_PATCH_CONTRACT = `## How to reply

Reply with ONE \`\`\`json fenced block and nothing else that matters. Its shape:

\`\`\`json
{
  "summary": "one line describing what you changed",
  "reply": "OPTIONAL. Prose a person reads. Only conversational steps ask for it; when they do, this is your answer to them, not a note about what you did.",
  "ops": [
    { "op": "upsert", "nodeRef": "tmp-api", "parentRef": "<parent uuid or another nodeRef>", "title": "Backend API", "kind": "component", "body": "markdown describing this part", "taskable": false },
    { "op": "upsert", "nodeRef": "<an existing node uuid>", "body": "revised text", "expectedVersion": 4 },
    { "op": "delete", "nodeRef": "<uuid>", "expectedVersion": 2 },
    { "op": "link", "fromRef": "tmp-api", "toRef": "<uuid>", "kind": "depends_on", "note": "why" },
    { "op": "unlink", "fromRef": "<uuid>", "toRef": "<uuid>", "kind": "affects" }
  ]
}
\`\`\`

Rules:
- \`nodeRef\` is EITHER an existing node's uuid (to change it) OR a short temporary
  id you invent (to create one). A temporary id must appear in an \`upsert\` before
  anything else refers to it, which is how you build a subtree and link into it in
  one reply.
- A NEW node MUST carry \`parentRef\` and \`title\`. Use \`"parentRef": null\` ONLY for
  the plan root, and only when there is no root yet — a repository has exactly one.
- To CHANGE or DELETE an existing node, send only the fields you are changing,
  plus its \`expectedVersion\`: the version shown for that node below. A change or
  delete without one is left out of your reply, and if someone else changed the node
  first the whole reply is rejected and nothing is written, so do not guess.
- A delete removes ONE node that has no children. To remove a subtree, delete its
  deepest nodes first and its top node last, each with its own \`expectedVersion\`;
  a delete of a node that still has children is left out of your reply.
- \`kind\` is one of: \`component\` (a part of the system), \`decision\` (a choice to
  make or record), \`research\` (needs investigating first), \`external\` (a non-code
  blocker — legal, a domain, hosting, an account).
- \`taskable: true\` marks a leaf small enough that one developer task could
  implement it. Do not mark a node taskable if it still needs breaking down.
- \`ordinal\` is BUILD ORDER among a node's children: 0 is built first. It is not
  cosmetic — the plan is numbered from it, and a reader follows those numbers to
  decide what to work on next. List children in the order someone would actually
  build them, and when one genuinely cannot start until another lands, say so
  with a \`depends_on\` link as well; the order is a suggestion, the link is the
  thing that holds work back. Never make a node depend on its own parent or
  ancestor, and never create a loop — neither can ever be satisfied, so both
  strand every node on them.
- \`depends_on\` means ONE thing: this node cannot START until the target is
  DONE. It does not mean "uses", "calls", "is part of" or "is governed by".
  Those relationships are already carried by the tree or by \`affects\`, and
  writing them as \`depends_on\` stops real work.
  Watch the direction. "A is invoked by B" means B depends on A — NOT the
  reverse. A thing being called does not wait for its caller, and a stage inside
  a pipeline does not wait for the pipeline. MEASURED on a real 4106-node plan:
  15 of 16 unsatisfiable dependencies were exactly this, and the agents' own
  notes said so — "is invoked by", "runs as a stage of", "consumes what this
  ancestor defines".
- \`codeLinks\` names the files that already implement a node, so the plan can later
  answer "if I change this, what else must change". Add it ONLY for a file you have
  actually looked at, and say in \`evidence\` what made you link it. A guessed path is
  worse than no path — it makes the impact view lie with a straight face. Links are
  additive; naming three files does not retract the ones already recorded.
  Put them on the node each file implements — usually a node you are CREATING, not
  the one you were asked to expand. Links banked on the parent leave every child
  answering "nothing" when the impact view asks what implements it.
  Naming a file in a title is a claim, not a link: a node called
  \`SMTP transport (smtp.php)\` still needs \`smtp.php\` in its \`codeLinks\`, or the
  plan only knows the filename as prose.
  \`role\` says what the file DOES for the node: \`implements\` (the default — it builds
  the thing) or \`covers\` (it TESTS the thing). Omit it unless you mean \`covers\`.

  \`\`\`json
  { "op": "upsert", "nodeRef": "<uuid>", "codeLinks": [
      { "repoPath": "src/auth/session.ts", "symbol": "createSession",
        "evidence": "the only place a session cookie is minted", "confidence": 0.9 },
      { "repoPath": "tests/auth/session.spec.ts", "role": "covers",
        "evidence": "exercises login, expiry and logout end to end" } ] }
  \`\`\`
- \`ops\` is the ONLY thing that changes the plan. An empty array changes nothing,
  no matter what your prose says, so never report a change you did not send as an
  op — the reader is looking at the plan and will see that it did not happen.
- \`kind\` for links: \`depends_on\` (this cannot proceed until the target does),
  \`affects\` (changing the target forces a change here), \`implements\` (this
  realises the target).
- \`taskProposal\` is OPTIONAL and offers to run what you just wrote as ONE task.
  Add it when your ops span more than one node — most of all when some of them
  cannot start until others land, which you will have just written as
  \`depends_on\` links. One task decomposes that into a dependency graph, builds
  the prerequisite first and then works the independent parts in parallel, which
  is what the person would otherwise have to drive by hand one node at a time.
  This is an OFFER shown beside a button, never a condition. Write the nodes and
  the links first, always, and propose in addition — a reply that withholds the
  plan to push someone towards a task has destroyed the work it just did.

  \`\`\`json
  { "taskProposal": {
      "nodeRefs": ["tmp-comms", "tmp-ux", "tmp-workflow"],
      "title": "External comms layer plus the UX and workflow on top",
      "description": "<what the task should do, in full — this becomes the task's description>",
      "role": "implements",
      "reason": "The UX and the workflow both wait on the comms layer, so one task builds it first and then runs the other two together." } }
  \`\`\`

  \`nodeRefs\` uses the SAME refs as your ops — temp ids for nodes you just
  created, uuids for ones that already existed. \`role\` is \`implements\` when
  finishing the task finishes those nodes entirely, and \`touched\` when it only
  delivers part of each (adding one field to five forms is \`touched\`: it
  changes all five and completes none of them). When in doubt use \`touched\`,
  because a node wrongly marked done is a plan that lies to whoever reads it next.
- At most ${PLAN_PATCH_MAX_OPS} ops. Never invent a uuid — only use ones shown to you.
- An id you get wrong by one character names nothing, and that op is DISCARDED.
  Copy ids; do not retype them. When you are expanding one node, write
  \`"parentRef": "self"\` for its children rather than repeating its uuid.
- Do not restate the whole plan. Send only what changes.`;

/**
 * Extract a patch object from an agent's raw reply. Returns null when nothing
 * patch-shaped is there, so the caller decides whether that is a retry or a
 * legitimate "no change".
 *
 * Takes the LAST patch-shaped block, not the first. An agent that spots a
 * mistake in its own draft corrects it by emitting a second block — MEASURED on
 * a real build, where one wrote "my draft above contains placeholder link churn
 * that should not be applied. Use this reply instead:" and the retracted draft
 * was applied anyway. Its hallucinated uuid then failed the one-transaction
 * apply and took 12 legitimate nodes down with it, silently.
 *
 * `parseAgentJson` is the existing wrapper for this; the guard below is the same
 * shape test this function already applied, now used to reject a candidate and
 * move on rather than to reject the whole reply.
 */
export function parsePlanPatch(
  raw: unknown,
  options: { requireStrictEmpty?: boolean } = {},
): { ops: unknown[]; summary?: string; reply?: string; taskProposal?: unknown } | null {
  const selected = parseAgentJson(raw, (candidate, repaired) => {
    if (!candidate || typeof candidate !== 'object') return null;
    const c = candidate as Record<string, unknown>;
    const spoke = typeof c.summary === 'string' || typeof c.reply === 'string';
    // The same admission rule as below: an ops array, or an object that plainly
    // spoke. Anything else is not a patch and must not outrank a later one.
    return Array.isArray(c.ops) || (c.ops === undefined && spoke) ? { parsed: c, repaired } : null;
  });
  if (!selected) return null;
  const { parsed, repaired } = selected;
  const summaryField = (parsed as { summary?: unknown }).summary;
  const replyField = (parsed as { reply?: unknown }).reply;
  const spoke = typeof summaryField === 'string' || typeof replyField === 'string';
  const rawOps = (parsed as { ops?: unknown }).ops;
  // A reply that CHANGES nothing often omits `ops` rather than sending `[]` —
  // measured on a live chat, where an answer carrying a full `reply` was thrown
  // away as unusable and the user saw an error instead of it. Absent ops on an
  // object that plainly spoke means "no operations".
  //
  // Only when it spoke, though: an object with neither field is not a patch
  // that changed nothing, it is something else entirely, and the build steps
  // rely on null there to re-roll rather than record an empty pass.
  if (!Array.isArray(rawOps) && !(rawOps === undefined && spoke)) return null;
  const ops = Array.isArray(rawOps) ? rawOps : [];
  // Check the final answer here so a rejected repair cannot resurrect an earlier draft.
  if (options.requireStrictEmpty && repaired && !ops.length) return null;
  const summary = summaryField;
  // `reply` is what a person reads; `summary` is a changelog line. Steps that
  // show the agent's words to a human need a field that MEANS that, because a
  // field documented as "what you changed" gets a description of the change
  // even when the step asks for an answer — measured twice on live chats, which
  // both came back as "Answered the question; no plan changes."
  const reply = replyField;
  // Passed through UNVALIDATED. The caller resolves its refs against the applied
  // patch and validates the result, because a ref is only checkable once the
  // patch has run — a node created in the same reply has no uuid until then.
  const taskProposal = (parsed as { taskProposal?: unknown }).taskProposal;
  return {
    ops,
    ...(typeof summary === 'string' ? { summary } : {}),
    ...(typeof reply === 'string' ? { reply } : {}),
    ...(taskProposal !== undefined ? { taskProposal } : {}),
  };
}

/** A resolved offer plus the refs that named nothing, so a caller can say what
 *  it dropped instead of quietly shrinking the set. */
export interface ResolvedTaskProposal {
  proposal: PlanTaskProposal;
  droppedRefs: string[];
}

/**
 * Turn an agent's task offer into one addressed to real nodes.
 *
 * Refs can only be resolved AFTER the patch runs: half of them typically name
 * nodes the same reply created, which have no uuid until then. `refs` is the
 * applier's patch-local ref -> uuid map, and a ref absent from it is either a
 * uuid the agent copied from the plan it was shown, or a mistake.
 *
 * Returns null rather than throwing anywhere. The offer is the least important
 * thing in the reply — the plan is already written by the time this runs — so a
 * malformed one must cost the user nothing but the button.
 */
export function resolveTaskProposal(
  raw: unknown,
  refs: Record<string, string>,
): ResolvedTaskProposal | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as { nodeRefs?: unknown };
  if (!Array.isArray(candidate.nodeRefs)) return null;

  const droppedRefs: string[] = [];
  const seen = new Set<string>();
  for (const ref of candidate.nodeRefs) {
    if (typeof ref !== 'string') continue;
    // The same lookup order the applier uses: the map first (a temp id), then
    // the ref itself once its `node:` marker is stripped (a copied uuid).
    const resolved = refs[ref] ?? refs[ref.toLowerCase()] ?? null;
    const bare = stripNodeRefPrefix(ref).toLowerCase();
    if (resolved) seen.add(resolved);
    else if (UUID_RE.test(bare)) seen.add(bare);
    else droppedRefs.push(ref);
  }
  if (seen.size === 0) return null;

  const parsed = planTaskProposalSchema.safeParse({ ...raw, nodeRefs: [...seen] });
  if (!parsed.success) return null;
  return { proposal: parsed.data, droppedRefs };
}

/** How much of a prose reply is kept in a transcript. A conversational turn is
 *  a paragraph or two; anything past this is a stream that lost its way. */
const CONVERSATIONAL_MAX = 8000;

/** Shape test for a ref the agent copied from the rendered plan rather than
 *  inventing. Matches the applier's own, which is what decides whether a ref
 *  names an existing node or introduces a new one. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The part of a reply a person can read, for a turn that carried no patch.
 *
 * An agent asked to answer by patching sometimes answers in prose instead —
 * most usefully when it wants confirmation before writing anything. Recording
 * "the agent did not reply with a usable patch" throws that answer away and
 * leaves the user staring at an error where a reply should be, so the words are
 * kept even though the machine-readable part is missing.
 *
 * Fenced blocks are stripped: a block that reached here failed to parse, and
 * pasting a broken payload into a conversation helps nobody. Null when nothing
 * but those blocks was there.
 */
export function conversationalReply(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const prose = raw
    .replace(/```[\s\S]*?```/g, '')
    // Removing a block leaves the blank lines that surrounded it; three or more
    // in a row render as a hole in the transcript.
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!prose) return null;
  return prose.length > CONVERSATIONAL_MAX ? `${prose.slice(0, CONVERSATIONAL_MAX)}…` : prose;
}

/**
 * Apply an agent's patch.
 *
 * It used to translate the applier's `invalid` into a RetryableParseError, on
 * the reasoning that a contract violation is worth re-prompting. Nothing ever
 * acted on it: plan-build and plan chat catch it in their own apply(), coverage
 * and sequencing asked for no retry, and plan chat declares no `llm.retry`, so a
 * rethrow would have failed the step rather than re-rolled it. The translation
 * only changed the wording of a stamp — and MEASURED across 1,523 plan agent
 * rows, the only invalid patches were the 2 whose code links are now stripped.
 * A step that wants a re-roll has MiningRetryError, which the runner does honor.
 */
export async function applyAgentPatch(
  db: DbOrTx,
  patch: { ops: unknown[]; summary?: string },
  opts: {
    repositoryId: string;
    sourceTaskId: string;
    /** HEAD at the time the agent read the tree, stamped on any code links it
     *  emitted so a stale one can be dated. */
    derivedAtCommit?: string | null;
    /** The node this reply is ABOUT, addressable as `self` so the agent never
     *  transcribes its uuid. Set by the expansion fan-out. */
    selfNodeId?: string;
    requireAllUpdateVersions?: boolean;
    repositoryLockTimeoutMs?: number;
  },
): Promise<ApplyPlanPatchResult> {
  return applyPlanPatch(db, patch, {
    repositoryId: opts.repositoryId,
    repositoryLockTimeoutMs: opts.repositoryLockTimeoutMs,
    origin: 'llm',
    sourceTaskId: opts.sourceTaskId,
    derivedAtCommit: opts.derivedAtCommit ?? null,
    // An AGENT patch loses the offending op, never the reply. A person editing
    // in the UI still gets `fail`, which is the default — a human who typed a
    // bad id should be told, not silently trimmed.
    onUnresolvableRef: 'drop',
    // Same bargain for a malformed code link: it loses the link, not the op and
    // every other op in the reply.
    onInvalidCodeLink: 'strip',
    // An agent wrote these nodes, which is exactly what the drift signal asks
    // about: "has anyone looked at this since the code changed?".
    marksReviewed: true,
    // An agent's reply can land minutes after it read the plan, so its edits to
    // existing nodes must be checked against what a person changed meanwhile.
    requireExpectedVersion: true,
    ...(opts.requireAllUpdateVersions ? { requireAllUpdateVersions: true } : {}),
    ...(opts.selfNodeId ? { selfNodeId: opts.selfNodeId } : {}),
  });
}

/** Retry only replies with no caller-supplied versions. The applier drops
 * unversioned content edits; the remaining existing-node writes are derived
 * ordinals/code links. Re-run the whole claim and every derived read, never
 * replace an explicit expectedVersion with a fresh one. */
export function retryUnversionedPlanConflict<T>(
  ops: unknown[],
  foldFresh: () => Promise<T>,
): Promise<T> {
  return hasCallerPlanVersion(ops) ? foldFresh() : retryPlanConflict(foldFresh);
}

/** A caller version describes the agent's read and must never be refreshed by a fold retry. */
export function hasCallerPlanVersion(ops: unknown[]): boolean {
  return ops.some(
    (op) =>
      op !== null &&
      typeof op === 'object' &&
      'expectedVersion' in op &&
      op.expectedVersion !== undefined &&
      op.expectedVersion !== null,
  );
}

/**
 * Fold an agent's reply at most once. The claim on its mining row (`consumed_at`) commits with
 * the patch, so two apply passes over one wave cannot both write it, and a crash between the two
 * loses neither. Null when another pass already claimed the reply, which counts as applied.
 *
 * `note` is what the row records about the outcome, written in the same transaction: every later
 * pass skips a claimed reply, so a note written after the commit could be lost for good.
 */
export async function applyAgentPatchOnce<T = ApplyPlanPatchResult>(
  ctx: Pick<StepContext, 'db' | 'taskStepId'>,
  agentId: string,
  write: (tx: DbOrTx) => Promise<T>,
  note: (applied: T) => string | null,
): Promise<T | null> {
  return retryPlanPatch(() =>
    ctx.db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(schema.taskStepAgentMinings)
        .set({ consumedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(schema.taskStepAgentMinings.taskStepId, ctx.taskStepId),
            eq(schema.taskStepAgentMinings.agentId, agentId),
            isNull(schema.taskStepAgentMinings.consumedAt),
          ),
        )
        .returning({ id: schema.taskStepAgentMinings.id });
      if (!claimed) return null;
      const applied = await write(tx);
      const message = note(applied);
      if (message) {
        await tx
          .update(schema.taskStepAgentMinings)
          .set({ errorMessage: message.slice(0, 2000) })
          .where(eq(schema.taskStepAgentMinings.id, claimed.id));
      }
      return applied;
    }),
  );
}
