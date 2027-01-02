import { UnrecoverableError } from 'bullmq';
import { ConfigUnavailableError } from '@haive/shared';
import { REDIS_UNAVAILABLE_CODE } from '@haive/shared/constants';
import { safeErrorDetails } from '@haive/shared/logger';

const RETRYABLE_DATABASE_CODES = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECTION_ENDED',
  'CONNECT_TIMEOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  '40001',
  '40P01',
  '57P01',
  '57P02',
  '57P03',
]);

export function retryableDatabaseCode(code: unknown): boolean {
  return (
    typeof code === 'string' && (RETRYABLE_DATABASE_CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code))
  );
}

export function retryableTaskError(err: unknown): boolean {
  if (err instanceof UnrecoverableError) return false;
  if (err instanceof ConfigUnavailableError) return true;
  // Drizzle carries the driver's code on the cause. A message can quote an
  // unrelated failure, including a code supplied by the repository.
  const { code } = safeErrorDetails(err);
  return code === REDIS_UNAVAILABLE_CODE || retryableDatabaseCode(code);
}
