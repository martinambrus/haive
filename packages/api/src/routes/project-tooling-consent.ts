import { Hono, type MiddlewareHandler } from 'hono';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { schema, isLockNotAvailable, canonicalUuid } from '@haive/database';
import { configService, CONFIG_KEYS } from '@haive/shared';
import { requireCheckoutAccess } from '@haive/shared/checkout-access';
import {
  captureProjectTooling,
  toolingFingerprint,
  sameFingerprint,
  projectToolingConsentSchema,
  TOOLING_CONTRACTS,
  decisionFamilySchema,
  type DecisionFamily as Family,
  toolingEventContextSchema,
  ToolingCaptureError,
  GrokHookSubdirectoryError,
  toolingDisplayJson,
  toolingInlineCode,
  issueToolingPreview,
  verifyToolingPreview,
  toolingDecisionSchema,
  commitToolingDecision,
  ToolingDecisionConflict,
  ToolingGrantLimitError,
  toolingCheckoutFacts,
  toolingReview,
  toolingRestorableText,
  toolingRevealReceipt,
  type ToolingPreview,
} from '@haive/shared/project-tooling';
import { getDb } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { HttpError, type AppEnv } from '../context.js';
import { isForeignOrigin, trustedOrigins, webOrigin } from '../lib/request-origin.js';

export const projectToolingRoutes = new Hono<AppEnv>();
const noStore: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
};
const changed = () =>
  new HttpError(409, 'Configuration changed; review again.', 'configuration_changed');
const availableFamily = (family: unknown): Family => {
  const parsed = decisionFamilySchema.safeParse(family);
  if (!parsed.success) throw new HttpError(400, 'Invalid tooling family');
  return parsed.data;
};
const familyNames = { claude: 'Claude', gemini: 'Gemini', grok: 'Grok' } satisfies Record<
  Family,
  string
>;
const protection = {
  claude: CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION,
  gemini: CONFIG_KEYS.GEMINI_PROJECT_SETTINGS_PROTECTION,
  grok: CONFIG_KEYS.GROK_PROJECT_SETTINGS_PROTECTION,
} as const satisfies Record<Family, string>;
async function owned(repositoryId: string, ownerId: string) {
  if (!z.uuid().safeParse(repositoryId).success) throw new HttpError(400, 'Invalid repository id');
  const repo = await getDb().query.repositories.findFirst({
    where: and(eq(schema.repositories.id, repositoryId), eq(schema.repositories.userId, ownerId)),
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  return repo;
}
async function context(repositoryId: string, ownerId: string, locator: string, family: Family) {
  if (locator === 'root') return { treeRel: '', cwdRel: '.' };
  if (!z.uuid().safeParse(locator).success) throw new HttpError(400, 'Invalid review context');
  const db = getDb();
  const event = await db.query.taskEvents.findFirst({
    where: and(
      eq(schema.taskEvents.id, locator),
      eq(schema.taskEvents.eventType, 'repository.tooling_policy'),
    ),
  });
  const task =
    event &&
    (await db.query.tasks.findFirst({
      where: and(
        eq(schema.tasks.id, event.taskId),
        eq(schema.tasks.userId, ownerId),
        eq(schema.tasks.repositoryId, repositoryId),
      ),
    }));
  const payload = toolingEventContextSchema.safeParse(event?.payload);
  if (!task || !payload.success || payload.data.family !== family)
    throw new HttpError(409, 'Review context is unavailable', 'unavailable');
  return { treeRel: payload.data.source.treeRel, cwdRel: payload.data.cwdRel };
}
async function capture(
  repositoryId: string,
  ownerId: string,
  source: { treeRel: string; cwdRel: string },
  family: Family,
  format: 'markdown' | 'text',
) {
  const db = getDb();
  const before = await owned(repositoryId, ownerId);
  await requireCheckoutAccess(db, repositoryId, { mode: 'read' });
  const anchor = before.storagePath ?? before.localPath;
  if (!anchor) throw changed();
  const binding = {
    ownerId,
    repositoryId,
    family,
    cwdRel: source.cwdRel,
    loaderContract: TOOLING_CONTRACTS[family],
  };
  let inputs;
  try {
    inputs = await captureProjectTooling(anchor, source.treeRel, binding);
  } catch (error) {
    await requireCheckoutAccess(db, repositoryId, { mode: 'read' });
    if (error instanceof GrokHookSubdirectoryError) {
      const path = toolingDisplayJson(error.path);
      const markdown = format === 'markdown';
      throw new HttpError(
        409,
        `The subdirectory ${markdown ? toolingInlineCode(path) : path} prevents approval of the entire Grok hook set. Move it out of ${markdown ? '`.grok/hooks`' : '".grok/hooks"'} and review again.`,
        'grok_hook_subdirectory',
      );
    }
    throw new HttpError(
      409,
      'Configuration cannot be captured completely; protected mode remains active.',
      'unavailable',
    );
  }
  const after = await owned(repositoryId, ownerId);
  await requireCheckoutAccess(db, repositoryId, { mode: 'read' });
  if (toolingCheckoutFacts(before) !== toolingCheckoutFacts(after)) throw changed();
  let key: string;
  try {
    key = await configService.getEncryptionKey();
  } catch {
    throw new HttpError(
      409,
      'Tooling review key unavailable; protected mode remains active.',
      'unavailable',
    );
  }
  const fingerprint = toolingFingerprint(binding, inputs, key);
  return { repo: after, binding, inputs, key, fingerprint, checkout: toolingCheckoutFacts(after) };
}
async function checkedPreview(repositoryId: string, ownerId: string, token: string) {
  await owned(repositoryId, ownerId);
  let preview: ToolingPreview | null;
  try {
    preview = verifyToolingPreview(token, await configService.getEncryptionKey());
  } catch {
    throw changed();
  }
  if (
    !preview ||
    preview.ownerId !== ownerId ||
    preview.repositoryId !== repositoryId ||
    preview.loaderContract !== TOOLING_CONTRACTS[preview.family]
  )
    throw changed();
  const captured = await capture(repositoryId, ownerId, preview, preview.family, 'text');
  const parsed = projectToolingConsentSchema.safeParse(captured.repo.projectToolingConsent);
  if (
    !sameFingerprint(preview.fingerprint, captured.fingerprint) ||
    (parsed.success ? parsed.data.generation : null) !== preview.generation ||
    captured.checkout !== preview.checkout
  )
    throw changed();
  return { preview, captured };
}
projectToolingRoutes.get('/:id/tooling-consent', noStore, requireAuth, async (c) => {
  const repositoryId = canonicalUuid(c.req.param('id'));
  const ownerId = c.get('userId');
  const currentRepo = await owned(repositoryId, ownerId);
  const family = availableFamily(c.req.query('family'));
  const enabled = await configService.getBoolean(protection[family], true);
  const locator = c.req.query('context') ?? 'root';
  const source = await context(repositoryId, ownerId, locator, family);
  function approval(repo: typeof currentRepo) {
    const parsed = projectToolingConsentSchema.safeParse(repo.projectToolingConsent);
    const stored = parsed.success ? parsed.data.grants.filter((g) => g.family === family) : [];
    const current = (g: (typeof stored)[number]) =>
      g.loaderContract === TOOLING_CONTRACTS[family] && g.acceptedBy === ownerId;
    const grants = stored.filter(current);
    const grant = grants.find((g) => g.cwdRel === source.cwdRel);
    return {
      grant,
      details: {
        family,
        cwdRel: source.cwdRel,
        loaderContract: TOOLING_CONTRACTS[family],
        generation: parsed.success ? parsed.data.generation : null,
        hasGrant: Boolean(grant),
        // A nested worktree grant must remain revocable after its task and files disappear.
        otherGrantCwds:
          locator === 'root'
            ? grants.filter((g) => g.cwdRel !== source.cwdRel).map((g) => g.cwdRel)
            : undefined,
        // Older contracts and former owners still occupy slots, even at a currently approved cwd.
        inactiveGrants:
          locator === 'root'
            ? stored
                .filter((g) => !current(g))
                .map(({ cwdRel, loaderContract, acceptedBy }) => ({
                  cwdRel,
                  loaderContract,
                  reason: acceptedBy !== ownerId ? 'former_owner' : 'older_contract',
                }))
            : undefined,
      },
    };
  }
  let captured: Awaited<ReturnType<typeof capture>>;
  try {
    captured = await capture(repositoryId, ownerId, source, family, 'markdown');
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 409) throw error;
    if (enabled && error.code === 'grok_hook_subdirectory')
      return c.json({
        ...approval(currentRepo).details,
        state: 'unsupported',
        reason: error.message,
        previewToken: null,
      });
    return c.json({
      ...approval(currentRepo).details,
      state: enabled ? 'unavailable' : 'unprotected',
      reason: enabled
        ? 'Configuration cannot be completely reviewed now. Task runs remain protected.'
        : 'The administrator has disabled protection; native configuration loading remains active.',
      previewToken: null,
    });
  }
  const { grant, details } = approval(captured.repo);
  const state = !enabled
    ? 'unprotected'
    : grant
      ? sameFingerprint(grant.fingerprint, captured.fingerprint)
        ? 'applied'
        : 'changed'
      : 'missing';
  let review;
  try {
    review = toolingReview(
      captured.binding,
      captured.inputs,
      captured.fingerprint,
      new Date().toISOString(),
    );
    if (review.empty) {
      const name = familyNames[family];
      return c.json({
        ...details,
        state,
        previewToken: null,
        reason: !enabled
          ? `Protection is disabled. ${name} loads native settings.`
          : family === 'grok'
            ? 'No Grok command hooks were found in this directory.'
            : `There are no ${name} settings to approve in this directory.`,
      });
    }
  } catch (error) {
    const unsupported =
      family === 'grok' && error instanceof ToolingCaptureError && error.reason === 'malformed';
    return c.json({
      ...details,
      state: !enabled ? 'unprotected' : unsupported ? 'unsupported' : 'unavailable',
      reason: unsupported
        ? 'A Grok hook file is malformed or contains an unsupported hook. Review requires a complete set of command hooks.'
        : 'The complete supported projection cannot be reviewed within its type or size limits.',
      previewToken: null,
    });
  }
  const { form, withheld } = review;
  form.infoSections?.unshift({
    title: 'Repository and source',
    body: `Repository ${repositoryId}. ${source.treeRel ? 'Task worktree' : 'Repository root'} review.`,
  });
  return c.json({
    state,
    ...details,
    form,
    withheld,
    previewToken: enabled
      ? issueToolingPreview(
          {
            ...captured.binding,
            ...source,
            fingerprint: captured.fingerprint,
            generation: details.generation,
            checkout: captured.checkout,
          },
          captured.key,
        )
      : null,
  });
});
projectToolingRoutes.get('/:id/tooling-consent/hooks', noStore, requireAuth, async (c) => {
  const { captured } = await checkedPreview(
    canonicalUuid(c.req.param('id')),
    c.get('userId'),
    c.req.query('previewToken') ?? '',
  );
  return c.json({
    markdown: toolingRestorableText(captured.inputs, true, captured.binding.family),
    revealToken: toolingRevealReceipt(c.req.query('previewToken') ?? '', captured.key),
  });
});
projectToolingRoutes.post('/:id/tooling-consent', noStore, requireAuth, async (c) => {
  const repositoryId = canonicalUuid(c.req.param('id'));
  const ownerId = c.get('userId');
  await owned(repositoryId, ownerId);
  // Also enforced globally; retain the boundary when this authenticated router is mounted alone.
  if (
    isForeignOrigin(
      c.req.header('origin'),
      c.req.header('host'),
      trustedOrigins(webOrigin(), c.req.path),
      c.req.path,
    )
  )
    throw new HttpError(403, 'Refused a request from another page');
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, 'Invalid decision');
  }
  const body = toolingDecisionSchema.safeParse(raw);
  if (!body.success) throw new HttpError(400, 'Invalid decision');
  try {
    if (body.data.action === 'revoke') {
      availableFamily(body.data.family);
      return c.json(await commitToolingDecision(getDb(), { ...body.data, ownerId, repositoryId }));
    }
    const { preview, captured } = await checkedPreview(
      repositoryId,
      ownerId,
      body.data.previewToken,
    );
    if (!(await configService.getBoolean(protection[preview.family], true))) {
      const name = familyNames[preview.family];
      throw new HttpError(
        409,
        `The administrator turned off protection for ${name}. You can’t approve ${name} tooling until protection is back on.`,
        'configuration_changed',
      );
    }
    // Parsing the full projection is mandatory even if the HTTP caller fabricated acknowledgement.
    const review = toolingReview(
      captured.binding,
      captured.inputs,
      captured.fingerprint,
      new Date().toISOString(),
    );
    // Only Grok refused empty sets at submission. Honor previously issued
    // Claude and Gemini previews until their normal expiry.
    if (preview.family === 'grok' && review.empty) throw changed();
    if (
      review.withheld &&
      !sameFingerprint(
        body.data.revealToken ?? '',
        toolingRevealReceipt(body.data.previewToken, captured.key),
      )
    )
      throw new HttpError(
        422,
        'Reveal the withheld text for this preview before approving.',
        'reveal_required',
      );
    return c.json(
      await commitToolingDecision(getDb(), {
        action: 'approve',
        ownerId,
        repositoryId,
        family: preview.family,
        cwdRel: preview.cwdRel,
        loaderContract: preview.loaderContract,
        expectedGeneration: preview.generation,
        fingerprint: captured.fingerprint,
        checkout: captured.checkout,
        sourceKind: preview.treeRel ? 'worktree' : 'root',
        inputCount: captured.inputs.length,
      }),
    );
  } catch (error) {
    if (error instanceof ToolingGrantLimitError)
      throw new HttpError(422, error.message, 'tooling_grant_limit');
    if (error instanceof ToolingDecisionConflict || isLockNotAvailable(error)) throw changed();
    throw error;
  }
});
