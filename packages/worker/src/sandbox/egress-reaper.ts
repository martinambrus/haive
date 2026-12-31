import { ToolOutputError } from '../tool-output-error.js';
import { INSTALL_LABEL, logger, ownsLabelValue } from '@haive/shared';
import { spawnAndCollect } from './docker-runner.js';
import { EGRESS_LABEL } from './egress-gateway.js';

const log = logger.child({ module: 'egress-reaper' });

const DOCKER_TIMEOUT_MS = 30_000;

export interface LabelledEgress {
  id: string;
  name: string;
  role: string;
  install: string;
}

export interface EgressReaperDeps {
  /** Every gateway container (all states) or `net` network carrying the egress label. Rejects when docker fails. */
  listLabelled: (kind: 'container' | 'network') => Promise<LabelledEgress[]>;
  /** Rejects when docker cannot say: unknown never means empty. */
  hasAttachedContainers: (networkName: string) => Promise<boolean>;
  removeContainers: (ids: string[]) => Promise<void>;
  removeNetwork: (id: string) => Promise<void>;
}

async function docker(args: string[]): Promise<string> {
  const r = await spawnAndCollect('docker', args, { timeoutMs: DOCKER_TIMEOUT_MS });
  if (r.exitCode !== 0) {
    throw new ToolOutputError(
      `docker ${args[0]} failed: exit ${r.exitCode}, ${r.stderr.slice(-300)}`,
    );
  }
  return r.stdout;
}

const defaultDeps: EgressReaperDeps = {
  async listLabelled(kind) {
    const nameField = kind === 'container' ? '.Names' : '.Name';
    const role = kind === 'container' ? 'gateway' : 'net';
    const format = `{{.ID}}|{{${nameField}}}|{{.Label "${EGRESS_LABEL}"}}|{{.Label "${INSTALL_LABEL}"}}`;
    const out = await docker(
      kind === 'container'
        ? ['ps', '-a', '--filter', `label=${EGRESS_LABEL}=${role}`, '--format', format]
        : ['network', 'ls', '--filter', `label=${EGRESS_LABEL}=${role}`, '--format', format],
    );
    return out
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        const [id = '', name = '', r = '', install = ''] = line.trim().split('|');
        return { id, name, role: r, install };
      });
  },
  async hasAttachedContainers(networkName) {
    const out = await docker(['ps', '-a', '-q', '--filter', `network=${networkName}`]);
    return out.trim() !== '';
  },
  async removeContainers(ids) {
    await docker(['rm', '-f', '-v', ...ids]);
  },
  async removeNetwork(id) {
    await docker(['network', 'rm', id]);
  },
};

/**
 * Boot-time sweep of what a killed worker left: this install's gateway containers and their empty
 * per-run networks. Never touches the shared upstream network, an unlabelled network or another
 * install's (or a benchmark's) resource. Single-worker assumption, like reapAllCliSandboxes.
 */
export async function reapOrphanedEgress(
  deps: EgressReaperDeps = defaultDeps,
): Promise<{ containers: number; networks: number }> {
  const result = { containers: 0, networks: 0 };
  const owned = (list: LabelledEgress[], role: string): LabelledEgress[] =>
    list.filter((e) => e.role === role && ownsLabelValue(e.install));

  try {
    const gateways = owned(await deps.listLabelled('container'), 'gateway');
    if (gateways.length > 0) {
      try {
        await deps.removeContainers(gateways.map((g) => g.id));
        result.containers = gateways.length;
      } catch (err) {
        log.warn({ err, count: gateways.length }, 'failed to remove orphaned egress gateways');
      }
    }
  } catch (err) {
    log.warn({ err }, 'could not list egress gateway containers');
  }

  let networks: LabelledEgress[] = [];
  try {
    networks = owned(await deps.listLabelled('network'), 'net');
  } catch (err) {
    log.warn({ err }, 'could not list egress networks');
  }
  for (const net of networks) {
    try {
      if (await deps.hasAttachedContainers(net.name)) continue;
      await deps.removeNetwork(net.id);
      result.networks++;
    } catch (err) {
      log.warn({ err, id: net.id, name: net.name }, 'failed to reap egress network');
    }
  }
  if (result.containers > 0 || result.networks > 0) {
    log.warn(result, 'reaped orphaned egress gateway resources');
  }
  return result;
}
