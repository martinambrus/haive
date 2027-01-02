import { PlanOrderingConflictError } from '../lib/plan-ordering-conflict.js';
import {
  ComposedLspProviderLockedError,
  ComposedLspProviderDisabledError,
  ComposedLspWriteBusyError,
} from '@haive/shared/composed-lsp-provider-lock';
import { GlobalKbConfigOutcomeUnknownError } from '../lib/global-kb-config-outcome.js';
import { GlobalKbDeadlineError, classifyGlobalKbError } from '@haive/shared/global-kb';
import { DataEdgePlanError } from '@haive/shared/data-edge-plan';
import { DerivedRunPlanError } from '@haive/shared/modularity';
import { DerivedTaskAdmissionError } from '../lib/derived-errors.js';
import { DerivedCatalogBusyError, ModuleAdmissionError } from '@haive/shared/modularity-server';
import type { ErrorHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ZodError } from 'zod';
import {
  isLockNotAvailable,
  hasPgCode,
  isUniqueViolationOf,
  ONE_LIVE_UPGRADE_INDEX,
} from '@haive/database';
import { ConfigUnavailableError, SECRET_KEYS, SecretUnreadableError, logger } from '@haive/shared';
import { ClaimRevivalRaced } from '@haive/shared/task-claims';
import { UserPostgresDsnError } from '@haive/shared/egress';
import { PlanMergeConflictError } from '../lib/plan-merge-conflict.js';
import { TaskBudgetExceededError } from '../lib/task-budget-exceeded.js';
import { HttpError, type AppEnv } from '../context.js';
import { REPOSITORY_BUSY } from '../lib/repository-busy.js';
import { isUuid } from '../lib/uuid.js';

const INVALID_TEXT_REPRESENTATION = '22P02';

export const errorHandler: ErrorHandler<AppEnv> = (err, c) => {
  if (err instanceof GlobalKbConfigOutcomeUnknownError) {
    logger.warn({ errorClass: err.errorClass }, 'Global KB config confirmation unavailable');
    return c.json({ error: err.message, code: err.code, retryable: false }, 503);
  }
  if (err instanceof GlobalKbDeadlineError) {
    logger.warn({ errorClass: classifyGlobalKbError(err) }, 'Global KB call timed out');
    const retryable = ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method);
    if (retryable) c.header('Retry-After', '1');
    return c.json(
      {
        error: retryable
          ? err.message
          : 'Global KB call timed out; the operation may have completed. Check its state before trying again.',
        code: err.code,
        retryable,
      },
      503,
    );
  }
  if (err instanceof ComposedLspProviderDisabledError)
    return c.json({ error: err.message, code: err.code }, 400);
  if (err instanceof ComposedLspProviderLockedError)
    return c.json({ error: err.message, code: err.code }, 409);
  if (err instanceof ComposedLspWriteBusyError) {
    c.header('Retry-After', '1');
    return c.json({ error: err.message, code: err.code, retryable: true }, 503);
  }
  if (err instanceof ClaimRevivalRaced) {
    logger.warn({ errorClass: err.name }, 'a request raced claim revival twice');
    return c.json({ error: REPOSITORY_BUSY, code: null }, 409);
  }
  if (isLockNotAvailable(err)) {
    logger.warn({ code: '55P03' }, 'a request gave up waiting for a repository lock');
    return c.json({ error: REPOSITORY_BUSY, code: null }, 409);
  }
  if (hasPgCode(err, '40P01')) {
    c.header('Retry-After', '1');
    return c.json(
      {
        error: 'This action conflicted with another update. Retry this action.',
        code: 'transaction_retry_required',
        retryable: true,
      },
      503,
    );
  }
  if (err instanceof UserPostgresDsnError)
    return c.json({ error: err.message, code: err.code }, 400);
  if (err instanceof ModuleAdmissionError)
    return c.json(
      { error: err.message, code: err.code, moduleId: err.moduleId },
      err.code === 'module-busy' ? 503 : 409,
    );
  if (err instanceof DerivedRunPlanError || err instanceof DataEdgePlanError)
    return c.json({ error: err.message, code: err.code }, 409);
  if (err instanceof DerivedTaskAdmissionError || err instanceof DerivedCatalogBusyError)
    return c.json({ error: err.message, code: err.code, issues: err.issues }, 409);
  if (err instanceof TaskBudgetExceededError)
    return c.json({ error: err.message, code: err.code, budget: err.budget }, 409);
  if (err instanceof PlanMergeConflictError)
    return c.json(
      {
        error: err.message,
        code: err.code,
        ...('taskId' in err.refusal ? { taskId: err.refusal.taskId } : {}),
        retryable: true,
      },
      409,
    );
  if (err instanceof PlanOrderingConflictError)
    return c.json({ error: err.message, code: err.code, taskId: err.taskId }, 409);
  if (err instanceof HttpError) {
    return c.json(
      { error: err.message, code: err.code ?? null },
      err.status as ContentfulStatusCode,
    );
  }
  // Not logged per request: the config service logs an outage once per interval.
  if (err instanceof ConfigUnavailableError) {
    return c.json({ error: 'Service temporarily unavailable', code: 'config_unavailable' }, 503);
  }
  // Only the string an admin can type again. Any other unreadable secret is a server fault.
  if (
    err instanceof SecretUnreadableError &&
    err.secretKeys.length === 1 &&
    err.secretKeys[0] === SECRET_KEYS.GLOBAL_KB_CONNECTION_STRING
  ) {
    return c.json({ error: err.message, code: 'secret_unreadable' }, 409);
  }
  if (err instanceof HTTPException) {
    // A thrown response keeps its own body and headers (WWW-Authenticate, Retry-After).
    if (err.res) {
      return c.newResponse(err.res.body, { status: err.status, headers: err.res.headers });
    }
    return c.json({ error: err.message, code: null }, err.status);
  }
  if (err instanceof ZodError) {
    return c.json(
      {
        error: 'Validation failed',
        issues: err.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      },
      400,
    );
  }
  if (isUniqueViolationOf(err, 'users_email_blind_index_idx')) {
    return c.json({ error: 'Email already registered', code: null }, 409);
  }
  // Every route that revives a failed task reaches this index, so it answers here once.
  if (isUniqueViolationOf(err, ONE_LIVE_UPGRADE_INDEX)) {
    return c.json(
      { error: 'An upgrade or rollback is already in progress for this repository', code: null },
      409,
    );
  }
  // 22P02 from a path id that is not a uuid is an unknown id, not a server fault.
  if (hasPgCode(err, INVALID_TEXT_REPRESENTATION)) {
    const malformed = Object.entries(c.req.param())
      .filter(([, value]) => !isUuid(value))
      .map(([name]) => name);
    if (malformed.length > 0) {
      logger.warn(
        { method: c.req.method, route: routePath(c), params: malformed },
        'Malformed path id answered 404',
      );
      return c.json({ error: 'Not found', code: null }, 404);
    }
  }
  logger.error({ err }, 'Unhandled API error');
  return c.json({ error: 'Internal server error' }, 500);
};
