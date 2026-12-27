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
  logicalCwdSchema,
  issueToolingPreview,
  verifyToolingPreview,
  toolingDecisionSchema,
  commitToolingDecision,
  ToolingDecisionConflict,
  ToolingGrantLimitError,
  toolingCheckoutFacts,
  toolingPreviewForm,
  toolingRestorableText,
  toolingPreviewWithheld,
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
const protection = {
  claude: CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION,
  gemini: CONFIG_KEYS.GEMINI_PROJECT_SETTINGS_PROTECTION,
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
  const payload = event?.payload as
    | {
        family?: unknown;
        cwdRel?: unknown;
        contract?: unknown;
        reason?: unknown;
        source?: { treeRel?: unknown };
      }
    | undefined;
  const treeRel = payload?.source?.treeRel;
  if (
    !task ||
    payload?.family !== family ||
    payload.reason === 'snapshot' ||
    payload.contract !== TOOLING_CONTRACTS[family] ||
    !logicalCwdSchema.safeParse(payload.cwdRel).success ||
    typeof treeRel !== 'string' ||
    (treeRel !== '' && !/^\.haive\/worktrees\/[^/\\\0]+$/.test(treeRel))
  )
    throw new HttpError(409, 'Review context is unavailable', 'unavailable');
  return { treeRel, cwdRel: payload.cwdRel as string };
}
async function capture(
  repositoryId: string,
  ownerId: string,
  source: { treeRel: string; cwdRel: string },
  family: Family,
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
  } catch {
    await requireCheckoutAccess(db, repositoryId, { mode: 'read' });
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
  const captured = await capture(repositoryId, ownerId, preview, preview.family);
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
  const source = await context(repositoryId, ownerId, c.req.query('context') ?? 'root', family);
  let captured: Awaited<ReturnType<typeof capture>>;
  try {
    captured = await capture(repositoryId, ownerId, source, family);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 409) throw error;
    const parsed = projectToolingConsentSchema.safeParse(currentRepo.projectToolingConsent);
    return c.json({
      state: enabled ? 'unavailable' : 'unprotected',
      reason: enabled
        ? 'Configuration cannot be completely reviewed now. Managed calls remain protected.'
        : 'The administrator has disabled protection; native configuration loading remains active.',
      family,
      cwdRel: source.cwdRel,
      loaderContract: TOOLING_CONTRACTS[family],
      generation: parsed.success ? parsed.data.generation : null,
      hasGrant:
        parsed.success &&
        parsed.data.grants.some(
          (g) =>
            g.family === family &&
            g.cwdRel === source.cwdRel &&
            g.loaderContract === TOOLING_CONTRACTS[family] &&
            g.acceptedBy === ownerId,
        ),
      previewToken: null,
    });
  }
  const parsed = projectToolingConsentSchema.safeParse(captured.repo.projectToolingConsent);
  const generation = parsed.success ? parsed.data.generation : null;
  const grant = parsed.success
    ? parsed.data.grants.find(
        (g) =>
          g.family === family &&
          g.cwdRel === source.cwdRel &&
          g.loaderContract === TOOLING_CONTRACTS[family] &&
          g.acceptedBy === ownerId,
      )
    : undefined;
  const state = !enabled
    ? 'unprotected'
    : grant
      ? sameFingerprint(grant.fingerprint, captured.fingerprint)
        ? 'applied'
        : 'changed'
      : 'missing';
  let form;
  try {
    form = toolingPreviewForm(
      captured.binding,
      captured.inputs,
      captured.fingerprint,
      new Date().toISOString(),
    );
  } catch {
    return c.json({
      state: enabled ? 'unavailable' : 'unprotected',
      reason:
        'The complete supported projection cannot be reviewed within its type or size limits.',
      family,
      cwdRel: source.cwdRel,
      loaderContract: TOOLING_CONTRACTS[family],
      generation,
      previewToken: null,
      hasGrant: Boolean(grant),
    });
  }
  form.infoSections?.unshift({
    title: 'Repository and source',
    body: `Repository ${repositoryId}. ${source.treeRel ? 'Task worktree' : 'Repository root'} review.`,
  });
  return c.json({
    state,
    family,
    cwdRel: source.cwdRel,
    loaderContract: TOOLING_CONTRACTS[family],
    generation,
    hasGrant: Boolean(grant),
    form,
    withheld: toolingPreviewWithheld(captured.inputs, captured.binding.family),
    previewToken: enabled
      ? issueToolingPreview(
          {
            ...captured.binding,
            ...source,
            fingerprint: captured.fingerprint,
            generation,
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
    if (
      toolingPreviewWithheld(captured.inputs, captured.binding.family) &&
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
    // Parsing the full projection is mandatory even if the HTTP caller fabricated acknowledgement.
    toolingPreviewForm(
      captured.binding,
      captured.inputs,
      captured.fingerprint,
      new Date().toISOString(),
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
