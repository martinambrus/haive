import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getTaskEnvTemplate: vi.fn(),
  resolveDdevWorkspace: vi.fn(),
  loadPreviousStepOutput: vi.fn(),
}));
vi.mock('../env-replicate/_shared.js', () => ({ getTaskEnvTemplate: m.getTaskEnvTemplate }));
vi.mock('./_task-meta.js', () => ({ resolveDdevWorkspace: m.resolveDdevWorkspace }));
vi.mock('../onboarding/_helpers.js', () => ({ loadPreviousStepOutput: m.loadPreviousStepOutput }));

import { appBootStep } from './01a-app-boot.js';

let workspace: string;
beforeEach(async () => {
  vi.clearAllMocks();
  workspace = await mkdtemp(path.join(tmpdir(), 'app-boot-framework-'));
  m.getTaskEnvTemplate.mockResolvedValue({
    status: 'ready',
    imageTag: 'img:tag',
    declaredDeps: { containerTool: 'none' },
  });
  m.loadPreviousStepOutput.mockResolvedValue({ output: { worktreePath: workspace } });
  m.resolveDdevWorkspace.mockResolvedValue({ repoSubpath: 'u/r' });
});
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function detect(...files: string[]) {
  for (const file of files) {
    await mkdir(path.dirname(path.join(workspace, file)), { recursive: true });
    await writeFile(path.join(workspace, file), '');
  }
  return appBootStep.detect!({ taskId: 'task-1', repoPath: '/repo' } as never);
}

describe('01a-app-boot framework detection', () => {
  it('serves a root index.php from the repository root', async () => {
    expect(await detect('index.php')).toMatchObject({
      suggestedBootCommand: 'php -S 0.0.0.0:8000',
      suggestedPort: 8000,
      suggestedInstallCommand: '',
    });
  });

  it('installs with composer when a root index.php comes with composer.json', async () => {
    expect(await detect('index.php', 'composer.json')).toMatchObject({
      suggestedInstallCommand: 'composer install',
    });
  });

  it('keeps public/index.php ahead of a root index.php', async () => {
    expect(await detect('public/index.php', 'index.php')).toMatchObject({
      suggestedBootCommand: 'php -S 0.0.0.0:8000 -t public',
      suggestedPort: 8000,
      suggestedInstallCommand: 'composer install',
    });
  });

  it('keeps go.mod ahead of a root index.php', async () => {
    expect(await detect('go.mod', 'index.php', 'composer.json')).toMatchObject({
      suggestedBootCommand: 'go run .',
      suggestedPort: 8080,
      suggestedInstallCommand: 'go mod download',
    });
  });

  it('does not run for a root index.php without browser testing', async () => {
    await writeFile(path.join(workspace, 'index.php'), '');
    const ctx = { taskId: 'task-1', workspacePath: workspace } as never;
    expect(await appBootStep.shouldRun!(ctx)).toBe(false);
  });
});
