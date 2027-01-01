export interface DefaultProviderCandidate {
  readonly id: string;
  readonly name?: string;
  readonly enabled: boolean;
  readonly createdAt: Date;
}

/** Enabled providers, oldest first; the lower id breaks a createdAt tie. */
export function orderByDefaultPriority<T extends DefaultProviderCandidate>(
  providers: readonly T[],
): T[] {
  return providers
    .filter((p) => p.enabled)
    .sort((a, b) => {
      const byAge = a.createdAt.getTime() - b.createdAt.getTime();
      if (byAge !== 0) return byAge;
      if (a.id < b.id) return -1;
      return a.id > b.id ? 1 : 0;
    });
}

/** The oldest enabled provider (id breaks ties), excluding native Muse Code unless the
 * caller supplies the fresh owner gate verdict. */
export function resolveDefaultCliProvider<T extends DefaultProviderCandidate>(
  providers: readonly T[],
  museCodeAllowed = false,
): T | null {
  return (
    orderByDefaultPriority(providers.filter((p) => p.name !== 'muse-code' || museCodeAllowed))[0] ??
    null
  );
}

/** The CLI a task runs on: its own when it names one (even a disabled one), else the default. */
export function resolveTaskCliProviderId(
  taskCliProviderId: string | null,
  providers: readonly DefaultProviderCandidate[],
  museCodeAllowed = false,
): string | null {
  return taskCliProviderId ?? resolveDefaultCliProvider(providers, museCodeAllowed)?.id ?? null;
}
