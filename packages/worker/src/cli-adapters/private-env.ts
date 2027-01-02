/** Stored provider secrets and credential-bearing plain environment values must travel
 *  by name through Docker's client environment, including rebuilt sequential calls. */
export function providerPrivateEnvNames(
  env: Record<string, string> | undefined,
  secrets: Record<string, string>,
  explicit: readonly string[] = [],
): string[] {
  return [
    ...explicit,
    ...Object.keys(secrets),
    ...(Object.hasOwn(env ?? {}, 'ANTHROPIC_CUSTOM_HEADERS') ? ['ANTHROPIC_CUSTOM_HEADERS'] : []),
  ];
}
