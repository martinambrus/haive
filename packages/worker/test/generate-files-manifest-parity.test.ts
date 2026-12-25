import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { logger } from '@haive/shared';
import type { StepContext } from '../src/step-engine/step-definition.js';
import {
  type AgentRenderTarget,
  type AgentSpec,
  BASELINE_AGENT_SPECS,
  FRAMEWORK_AGENT_SPECS,
  stubCustomAgent,
} from '../src/step-engine/steps/onboarding/_agent-templates.js';
import {
  generateFilesStep,
  type GenerateFilesDetect,
} from '../src/step-engine/steps/onboarding/07-generate-files.js';
import { expandManifestFor, REFERENCE_CONTEXT } from '../src/step-engine/template-manifest.js';
import { RULES_TASK, RULES_USER, rulesOverrideDb } from './support/rules-override-db.js';

// What 07 writes and what the manifest renders for the same context must be the same bytes: 12
// records the manifest's render as the row of the file 07 wrote.

let repo: string;
beforeEach(async () => {
  repo = await mkdtemp(path.join(os.tmpdir(), 'haive-parity-'));
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

const TARGETS: AgentRenderTarget[] = [
  { dir: '.claude/agents', format: 'markdown', supportsLsp: true },
  { dir: '.codex/agents', format: 'toml', supportsLsp: false },
];
const CUSTOM: AgentSpec = { ...stubCustomAgent('billing'), description: 'Billing agent' };

describe('07 and the manifest render the same bytes', () => {
  it.each([null, ...Object.keys(FRAMEWORK_AGENT_SPECS)])('framework %s', async (framework) => {
    const known = [
      ...BASELINE_AGENT_SPECS,
      ...(framework ? FRAMEWORK_AGENT_SPECS[framework]! : []),
    ].map((s) => s.id);
    const context = {
      projectInfo: { ...REFERENCE_CONTEXT.projectInfo, framework },
      framework,
      acceptedAgentIds: [...new Set(known), CUSTOM.id, 'no-body-agent'],
      customAgentSpecs: [CUSTOM],
      agentTargets: TARGETS,
      lspLanguages: ['php-extended'],
      rtkEnabled: true,
      enabledCliProviders: [
        { name: 'claude-code', rulesFile: 'CLAUDE.md', rulesFileMode: 'import' },
        { name: 'codex', rulesFile: 'AGENTS.md', rulesFileMode: 'native' },
        { name: 'gemini', rulesFile: 'GEMINI.md', rulesFileMode: 'import' },
      ],
    } satisfies Parameters<typeof expandManifestFor>[0];
    const detected: GenerateFilesDetect = {
      ...context,
      language: null,
      projectName: 'demo',
      mcpSettingsJson: '',
      cliProviders: [{ name: 'claude-code' }],
      plannedAgents: [],
      existingFiles: [],
      unmanagedAgentFiles: [],
    };
    const ctx = {
      db: rulesOverrideDb(null).db,
      taskId: RULES_TASK,
      taskStepId: '00000000-0000-4000-8000-0000000000d1',
      userId: RULES_USER,
      repoPath: repo,
      workspacePath: repo,
      cliProviderId: null,
      logger: logger.child({ test: 'generate-files-manifest-parity' }),
      emitProgress: async () => {},
    } as unknown as StepContext;

    const out = await generateFilesStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected,
      formValues: {},
    });
    const written = out.wroteFileHashes ?? {};
    const both = expandManifestFor(context).filter((r) => r.diskPath in written);

    expect(both.map((r) => r.diskPath)).toEqual(
      expect.arrayContaining(['.claude/agents/README.md', '.codex/agents/README.md']),
    );
    expect(
      both.filter((r) => r.writtenHash !== written[r.diskPath]).map((r) => r.diskPath),
    ).toEqual([]);
  });
});
