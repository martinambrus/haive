import { canonicalModelKey } from '@haive/shared';

export function benchmarkModelKey(
  servedModel: string | null | undefined,
  requestedModel: string | null | undefined,
  providerModel?: string | null,
): string | null {
  return canonicalModelKey(servedModel ?? requestedModel ?? providerModel ?? null);
}
