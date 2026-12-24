import { and, eq, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { logger, type CliProviderName } from '@haive/shared';
import { defaultDockerRunner, type DockerRunner } from './docker-runner.js';
import { normalizeLspSelection } from './lsp-layer.js';
import type { SandboxExtraFile } from './sandbox-runner.js';
import {
  SERENA_MCP_IMAGE_LABEL,
  SERENA_MCP_LAUNCHER,
  SERENA_MCP_OFF_MARKER,
  SERENA_MCP_PYTHON,
  SERENA_MCP_TOOLS,
  SERENA_MCP_VERSION,
  serenaMcpProviderEligible,
} from './serena-mcp-pin.js';

const log = logger.child({ module: 'serena-navigation' });

export function serenaSelected(run: {
  providerName: CliProviderName;
  ragOnly: boolean;
  hasWorktree: boolean;
  lspServers: unknown;
}): boolean {
  if (!serenaMcpProviderEligible(run.providerName) || run.ragOnly || !run.hasWorktree) return false;
  try {
    return normalizeLspSelection(run.lspServers).some(({ server }) => server === 'intelephense');
  } catch {
    return false;
  }
}

type SerenaProbeVerdict = 'ok' | 'no_layer' | 'probe_failed';

const PROBE_TIMEOUT_MS = 45_000;

const PROBE = `
import asyncio, os, signal, sys, tempfile
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

signal.signal(signal.SIGALRM, lambda *_: os._exit(4))
signal.alarm(int(sys.argv[2]))

async def check(project):
    server = StdioServerParameters(command=sys.argv[1], args=[project])
    with open(os.devnull, "w") as quiet:
        async with stdio_client(server, errlog=quiet) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()
                names = sorted(tool.name for tool in (await session.list_tools()).tools)
                assert names == ${JSON.stringify(SERENA_MCP_TOOLS)}
                result = await session.call_tool("get_symbols_overview", {"relative_path": "probe.php"})
                assert not result.model_dump(by_alias=True)["isError"]
                assert "HaiveProbe" in " ".join(getattr(part, "text", "") for part in result.content)

try:
    with tempfile.TemporaryDirectory() as project:
        with open(os.path.join(project, "probe.php"), "w") as fixture:
            fixture.write("<?php\\nclass HaiveProbe {}\\n")
        asyncio.run(check(project))
except BaseException:
    os._exit(3)
os._exit(0)
`;

const verdicts = new Map<string, SerenaProbeVerdict>();
const running = new Map<string, Promise<SerenaProbeVerdict>>();

async function runProbe(
  imageId: string,
  runner: DockerRunner,
  timeoutMs: number,
): Promise<SerenaProbeVerdict> {
  try {
    const result = await runner.run({
      image: imageId,
      entrypoint: SERENA_MCP_PYTHON,
      cmd: [
        '-I',
        '-c',
        PROBE,
        SERENA_MCP_LAUNCHER,
        String(Math.max(1, Math.floor(timeoutMs / 1000) - 5)),
      ],
      network: 'none',
      user: 'node',
      pull: 'never',
      capDrop: ['ALL'],
      securityOpt: ['no-new-privileges'],
      memoryLimitMb: 1536,
      pidsLimit: 512,
      maxOutputBytes: 8192,
      labels: { 'haive.toolchain-probe': '1' },
      timeoutMs,
    });
    const clean = !result.timedOut && !result.error;
    if (clean && result.exitCode === 0) {
      verdicts.set(imageId, 'ok');
      return 'ok';
    }
    if (clean && [3, 126, 127].includes(result.exitCode ?? -1))
      verdicts.set(imageId, 'probe_failed');
    log.warn(
      { imageId, exitCode: result.exitCode, timedOut: result.timedOut },
      'Serena probe failed',
    );
  } catch (err) {
    log.warn({ err, imageId }, 'Serena probe could not run');
  }
  return 'probe_failed';
}

export async function probeSerenaImage(
  image: string,
  runner: DockerRunner = defaultDockerRunner,
  options: { timeoutMs?: number } = {},
): Promise<SerenaProbeVerdict> {
  let inspected: Awaited<ReturnType<DockerRunner['inspect']>>;
  try {
    inspected = await runner.inspect(image);
  } catch (err) {
    log.warn({ err, image }, 'Serena probe could not inspect the image');
    return 'probe_failed';
  }
  const { exists, imageId, labels } = inspected;
  if (!exists || !imageId) return 'probe_failed';
  if (labels?.[SERENA_MCP_IMAGE_LABEL] !== SERENA_MCP_VERSION) return 'no_layer';
  const cached = verdicts.get(imageId);
  if (cached) return cached;
  let probe = running.get(imageId);
  if (!probe) {
    probe = runProbe(imageId, runner, options.timeoutMs ?? PROBE_TIMEOUT_MS).finally(() =>
      running.delete(imageId),
    );
    running.set(imageId, probe);
  }
  return probe;
}

type NavigationEvent = 'navigation.skipped' | 'navigation.start_failed';

/** Writes in progress. A finished one is found in the database. */
const recording = new Set<string>();

export async function recordNavigationEvent(
  db: Database,
  taskId: string,
  eventType: NavigationEvent,
  payload: { provider: CliProviderName; reason?: string },
): Promise<void> {
  const claim = [taskId, eventType, payload.provider, payload.reason ?? ''].join('|');
  if (recording.has(claim)) return;
  recording.add(claim);
  try {
    const previous = await db.query.taskEvents.findMany({
      where: and(
        eq(schema.taskEvents.taskId, taskId),
        eq(schema.taskEvents.eventType, eventType),
        sql`${schema.taskEvents.payload} ->> 'provider' = ${payload.provider}`,
        payload.reason
          ? sql`${schema.taskEvents.payload} ->> 'reason' = ${payload.reason}`
          : undefined,
      ),
      columns: { id: true },
      limit: 1,
    });
    if (previous.length === 0)
      await db.insert(schema.taskEvents).values({ taskId, eventType, payload });
  } catch (err) {
    log.warn({ err, taskId, eventType }, 'navigation event unavailable');
  } finally {
    recording.delete(claim);
  }
}

export async function resolveSerenaNavigation(
  db: Database,
  run: {
    taskId: string;
    providerName: CliProviderName;
    sandboxImage: string | null;
    ragOnly: boolean;
    hasWorktree: boolean;
    runner: DockerRunner;
  },
): Promise<boolean> {
  const { taskId, providerName, ragOnly, hasWorktree } = run;
  if (!serenaMcpProviderEligible(providerName) || ragOnly || !hasWorktree) return false;
  try {
    const task = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { repositoryId: true, envTemplateId: true },
    });
    if (!task?.repositoryId) return false;
    const repo = await db.query.repositories.findFirst({
      where: eq(schema.repositories.id, task.repositoryId),
      columns: { lspServers: true },
    });
    if (!serenaSelected({ providerName, ragOnly, hasWorktree, lspServers: repo?.lspServers }))
      return false;
    const verdict = run.sandboxImage
      ? await probeSerenaImage(run.sandboxImage, run.runner)
      : 'no_layer';
    if (verdict === 'ok') return true;
    let reason: string = verdict;
    if (verdict === 'no_layer') {
      const env = task.envTemplateId
        ? await db.query.envTemplates.findFirst({
            where: eq(schema.envTemplates.id, task.envTemplateId),
            columns: { status: true, generatedDockerfile: true },
          })
        : undefined;
      if (env?.status !== 'ready' || !env.generatedDockerfile) reason = 'no_environment_image';
    }
    await recordNavigationEvent(db, taskId, 'navigation.skipped', {
      provider: providerName,
      reason,
    });
  } catch (err) {
    log.warn({ err, taskId }, 'Serena navigation could not be resolved');
  }
  return false;
}

export function serenaOffFiles(providerName: CliProviderName): SandboxExtraFile[] {
  return serenaMcpProviderEligible(providerName)
    ? [{ containerPath: SERENA_MCP_OFF_MARKER, content: '' }]
    : [];
}
