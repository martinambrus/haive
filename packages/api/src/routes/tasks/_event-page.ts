import { HttpError } from '../../context.js';
import { isUuid } from '../../lib/uuid.js';

export const DEFAULT_EVENT_PAGE_LIMIT = 100;
export const MAX_EVENT_PAGE_LIMIT = 200;
/** Keeps a GET URL under default header limits. */
export const MAX_EVENT_HAVE_IDS = 150;

export interface EventPageQuery {
  limit: number;
  before: { at: string; id: string } | null;
  after: { at: string; id: string | null; have: string[] } | null;
}

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d{1,6}$/;

// Date rolls 30 February over, so the round trip is what refuses an impossible value.
function timestamp(name: string, value: string): string {
  const whole = TIMESTAMP.exec(value)?.[1];
  const parsed = new Date(`${whole}Z`);
  if (
    !whole ||
    whole.startsWith('0000') ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 19) !== whole
  ) {
    throw new HttpError(400, `${name} must be YYYY-MM-DDTHH:MM:SS.ffffff`);
  }
  return value;
}

function uuid(name: string, value: string): string {
  if (!isUuid(value)) throw new HttpError(400, `${name} must be a UUID`);
  return value;
}

export function parseEventPageQuery(raw: Record<string, string | undefined>): EventPageQuery {
  const { limit: rawLimit, beforeAt, beforeId, afterAt, afterId, have: rawHave } = raw;
  let limit = DEFAULT_EVENT_PAGE_LIMIT;
  if (rawLimit !== undefined) {
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENT_PAGE_LIMIT) {
      throw new HttpError(400, `limit must be an integer between 1 and ${MAX_EVENT_PAGE_LIMIT}`);
    }
  }
  if ((beforeAt === undefined) !== (beforeId === undefined)) {
    throw new HttpError(400, 'beforeAt and beforeId go together');
  }
  if (afterAt === undefined && (afterId !== undefined || rawHave !== undefined)) {
    throw new HttpError(400, 'afterId and have need afterAt');
  }
  if (beforeAt !== undefined && afterAt !== undefined) {
    throw new HttpError(400, 'before and after cannot be combined');
  }
  const have = rawHave ? rawHave.split(',') : [];
  if (have.length > MAX_EVENT_HAVE_IDS) {
    throw new HttpError(400, `have takes at most ${MAX_EVENT_HAVE_IDS} ids`);
  }
  return {
    limit,
    before:
      beforeAt !== undefined && beforeId !== undefined
        ? { at: timestamp('beforeAt', beforeAt), id: uuid('beforeId', beforeId) }
        : null,
    after:
      afterAt !== undefined
        ? {
            at: timestamp('afterAt', afterAt),
            id: afterId === undefined ? null : uuid('afterId', afterId),
            have: have.map((id) => uuid('have', id)),
          }
        : null,
  };
}
