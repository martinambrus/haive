import { ToolOutputError, toolFailureDetails } from '../tool-output-error.js';
import { onChildText } from '../child-output.js';
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  CONTAINER_FAMILY,
  SHARED_VOLUME,
  containerName,
  INSTALL_LABEL,
  installLabel,
  logger,
  networkName as sharedNetworkName,
  ownsLabelValue,
  volumeName,
} from '@haive/shared';
import { renderSquidConfig } from './squid-config.js';

const log = logger.child({ module: 'egress-gateway' });

/**
 * ubuntu/squid:latest as measured 2026-12-18 (squid 6.13). To bump it: pull the new tag, run
 * `docker image inspect <image> --format '{{json .RepoDigests}}'`, and paste that digest here.
 */
export const DEFAULT_SQUID_IMAGE =
  'ubuntu/squid@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029';
const CONFIG_VOLUME =
  process.env.SANDBOX_SQUID_CONFIG_VOLUME ?? volumeName(SHARED_VOLUME.squidConfigs);
const CONFIG_WORKER_ROOT =
  process.env.SANDBOX_SQUID_CONFIG_WORKER_PATH ?? '/var/lib/haive/squid-configs';
const CONFIG_SANDBOX_ROOT = '/haive/squid-config';
const SQUID_PORT = 3128;
export const DEFAULT_SQUID_READY_TIMEOUT_MS = 15_000;
export const DEFAULT_SQUID_READY_POLL_MS = 250;
const SQUID_PROBE_TIMEOUT_MS = 5_000;

export const EGRESS_LABEL = 'haive.egress';
export type EgressRole = 'gateway' | 'net' | 'upstream';

export interface EgressGatewayOptions {
  domains: string[];
  ips: string[];
  /** Extra labels for the per-run network and container; these keys win over ours. */
  labels?: Record<string, string>;
}

export interface EgressGateway {
  networkName: string;
  proxyHost: string;
  proxyPort: number;
  proxyUrl: string;
  cleanup: () => Promise<void>;
}

type LifecycleStage =
  | 'init'
  | 'config_written'
  | 'network_created'
  | 'squid_created'
  | 'squid_connected'
  | 'squid_started';

export interface EgressGatewayLimits {
  readyTimeoutMs?: number;
  pollMs?: number;
}

export async function createEgressGateway(
  opts: EgressGatewayOptions,
  limits: EgressGatewayLimits = {},
): Promise<EgressGateway> {
  const id = randomUUID();
  const networkName = containerName(CONTAINER_FAMILY.egress, id);
  const squidName = containerName(CONTAINER_FAMILY.squid, id);
  const configWorkerDir = join(CONFIG_WORKER_ROOT, id);
  const configWorkerPath = join(configWorkerDir, 'squid.conf');
  const configSandboxPath = `${CONFIG_SANDBOX_ROOT}/squid.conf`;

  let stage: LifecycleStage = 'init';

  const cleanup = async (): Promise<void> => {
    const remove = async (args: string[], name: string, what: string): Promise<void> => {
      try {
        const result = await runDocker(args, { ignoreFailure: true });
        if (result.exitCode !== 0) {
          log.warn({ name, ...toolFailureDetails(result) }, `failed to remove ${what}`);
        }
      } catch (err) {
        log.warn({ err, name }, `failed to remove ${what}`);
      }
    };
    if (stage === 'squid_started' || stage === 'squid_connected' || stage === 'squid_created') {
      await remove(['rm', '-f', '-v', squidName], squidName, 'squid container');
    }
    if (stage !== 'init' && stage !== 'config_written') {
      await remove(['network', 'rm', networkName], networkName, 'egress network');
    }
    try {
      await rm(configWorkerDir, { recursive: true, force: true });
    } catch (err) {
      log.warn({ err, configWorkerDir }, 'failed to clean up squid config dir');
    }
  };

  try {
    await mkdir(configWorkerDir, { recursive: true });
    const config = renderSquidConfig({ domains: opts.domains, ips: opts.ips });
    await writeFile(configWorkerPath, config, 'utf8');
    stage = 'config_written';

    const upstreamNetwork = await ensureUpstreamNetwork();

    await runDocker([
      'network',
      'create',
      '--internal',
      ...labelArgs('net', opts.labels),
      networkName,
    ]);
    stage = 'network_created';

    await runDocker([
      'create',
      '--name',
      squidName,
      '--network',
      networkName,
      ...labelArgs('gateway', opts.labels),
      '--mount',
      `type=volume,source=${CONFIG_VOLUME},destination=${CONFIG_SANDBOX_ROOT},volume-subpath=${id},readonly`,
      process.env.SANDBOX_SQUID_IMAGE ?? DEFAULT_SQUID_IMAGE,
      '-N',
      '-d',
      '1',
      '-f',
      configSandboxPath,
    ]);
    stage = 'squid_created';

    await runDocker(['network', 'connect', upstreamNetwork, squidName]);
    stage = 'squid_connected';

    await runDocker(['start', squidName]);
    stage = 'squid_started';

    await waitForSquidReady(
      squidName,
      limits.readyTimeoutMs ?? DEFAULT_SQUID_READY_TIMEOUT_MS,
      limits.pollMs ?? DEFAULT_SQUID_READY_POLL_MS,
    );

    log.info(
      { networkName, squidName, domains: opts.domains.length, ips: opts.ips.length },
      'egress gateway ready',
    );

    return {
      networkName,
      proxyHost: squidName,
      proxyPort: SQUID_PORT,
      proxyUrl: `http://${squidName}:${SQUID_PORT}`,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

function labelArgs(role: EgressRole, extra: Record<string, string> = {}): string[] {
  const labels = {
    [INSTALL_LABEL]: installLabel().slice(INSTALL_LABEL.length + 1),
    [EGRESS_LABEL]: role,
    ...extra,
  };
  return Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
}

/**
 * The shared, owned, non-internal network the gateways reach the internet through. Created lazily,
 * never removed per run and never reaped. SANDBOX_SQUID_UPSTREAM_NETWORK names one verbatim.
 */
async function ensureUpstreamNetwork(): Promise<string> {
  const override = process.env.SANDBOX_SQUID_UPSTREAM_NETWORK;
  if (override) return override;
  const name = sharedNetworkName('egress-upstream');
  const listed = async (): Promise<boolean> => {
    const ls = await runDocker([
      'network',
      'ls',
      '--filter',
      `name=${name}`,
      '--format',
      '{{.Name}}',
    ]);
    return ls.stdout.split('\n').some((line) => line.trim() === name);
  };
  if (!(await listed())) {
    const created = await runDocker(['network', 'create', ...labelArgs('upstream'), name], {
      ignoreFailure: true,
    });
    if (created.exitCode === 0) return name;
    if (!(await listed())) {
      throw new ToolOutputError(
        `could not create the egress upstream network ${name}: ${tail(created.stderr, 300)}`,
      );
    }
  }
  const inspect = await runDocker([
    'network',
    'inspect',
    name,
    '--format',
    `{{.Internal}}|{{index .Labels "${EGRESS_LABEL}"}}|{{index .Labels "${INSTALL_LABEL}"}}`,
  ]);
  const [internal, role, owner] = inspect.stdout.trim().split('|');
  if (internal !== 'false' || role !== 'upstream' || !ownsLabelValue(owner)) {
    const reason =
      internal !== 'false'
        ? 'not external'
        : role !== 'upstream'
          ? 'wrong role'
          : 'different install';
    throw new Error(
      `network ${name} exists but is not this install's egress upstream (${reason}); refusing to use or modify it`,
    );
  }
  return name;
}

/**
 * Ready = the container runs and its squid port accepts a connection. Docker's boolean `Running`
 * and the probe's exit code are the contract; the log tail is only text for the error. The probe
 * runs `bash` (`/dev/tcp`) inside the gateway container, so an image set through
 * SANDBOX_SQUID_IMAGE must contain bash.
 */
export async function waitForSquidReady(
  containerName: string,
  timeoutMs: number,
  pollMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const inspect = await runDocker(['inspect', '--format', '{{.State.Running}}', containerName], {
      ignoreFailure: true,
    });
    if (inspect.exitCode === 0 && inspect.stdout.trim() === 'false') {
      throw new ToolOutputError(
        `squid container exited before becoming ready:\n${await logTail(containerName)}`,
      );
    }
    const probe = await runDocker(
      ['exec', containerName, 'bash', '-c', `exec 3<>/dev/tcp/127.0.0.1/${SQUID_PORT}`],
      { ignoreFailure: true, timeoutMs: SQUID_PROBE_TIMEOUT_MS },
    );
    if (probe.exitCode === 0) return;
    if (Date.now() >= deadline) {
      throw new ToolOutputError(
        `squid not ready after ${timeoutMs}ms; last logs:\n${await logTail(containerName)}`,
      );
    }
    await new Promise((res) => setTimeout(res, pollMs));
  }
}

async function logTail(containerName: string): Promise<string> {
  const result = await runDocker(['logs', containerName], { ignoreFailure: true });
  return tail(`${result.stdout}\n${result.stderr}`, 1000);
}

function tail(text: string, length: number): string {
  return text.length > length ? text.slice(-length) : text;
}

interface DockerResult {
  timedOut: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

interface DockerOpts {
  ignoreFailure?: boolean;
  timeoutMs?: number;
}

function runDocker(args: string[], opts: DockerOpts = {}): Promise<DockerResult> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    onChildText(child, 'stdout', (text) => {
      stdout += text;
    });
    onChildText(child, 'stderr', (text) => {
      stderr += text;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const result: DockerResult = { exitCode: code, timedOut, stdout, stderr };
      if (code === 0 || opts.ignoreFailure) {
        resolve(result);
        return;
      }
      reject(
        new ToolOutputError(
          `docker ${args.join(' ')} failed: exit ${code}${stderr ? `, stderr: ${tail(stderr, 500)}` : ''}`,
        ),
      );
    });
  });
}
