/** Stored provider secrets and credential-bearing plain environment values must travel
 *  by name through Docker's client environment, including rebuilt sequential calls. */
export function providerPrivateEnvNames(
  env: Record<string, string> | undefined,
  secrets: Record<string, string>,
  explicit: readonly string[] = [],
): string[] {
  const names = new Set([
    ...explicit,
    ...Object.keys(secrets),
    ...(Object.hasOwn(env ?? {}, 'ANTHROPIC_CUSTOM_HEADERS') ? ['ANTHROPIC_CUSTOM_HEADERS'] : []),
  ]);
  for (const [source, target] of [
    ['Z_AI_MODEL', 'CLAUDE_MODEL'],
    ['Z_AI_API_URL', 'ANTHROPIC_BASE_URL'],
  ] as const) {
    if (names.has(source) && Object.hasOwn(env ?? {}, target)) names.add(target);
  }
  return [...names];
}
