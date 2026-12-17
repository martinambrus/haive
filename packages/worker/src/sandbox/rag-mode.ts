import { ONBOARDING_TOOLING_SCHEMA_VERSION, type OnboardingToolingMirror } from '@haive/shared';

export const CAPTURE_RAG_MODE = 'internal' as const;

export function ragMcpWired(ragMode: string | undefined | null): boolean {
  return !!ragMode && ragMode !== 'none';
}

export function ragModeOfToolingOutput(output: unknown): string | undefined {
  return (output as { tooling?: { ragMode?: string } } | null)?.tooling?.ragMode;
}

export function ragModeFromToolingMirror(mirror: unknown): string | undefined {
  const m = mirror as OnboardingToolingMirror | null | undefined;
  if (m?.schemaVersion === ONBOARDING_TOOLING_SCHEMA_VERSION && m.tooling)
    return ragModeOfToolingOutput({ tooling: m.tooling });
  return undefined;
}

export function assertRagModeMatchesTooling(ragMode: string | undefined, mirror: unknown): void {
  if (ragModeFromToolingMirror(mirror) !== ragMode)
    throw new Error('Frozen ragMode disagrees with seeded onboarding tooling');
}
