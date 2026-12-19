import { randomBytes } from 'node:crypto';
import { INSTALL_LABEL } from '@haive/shared/naming';
import { BENCHMARK_LABEL, type DockerPort } from '../../src/benchmark/resource-owner.js';

export type FakeResult = Awaited<ReturnType<DockerPort>>;

export interface FakeNetwork {
  id: string;
  name: string;
  labels: Record<string, string>;
  internal: boolean;
  options: Record<string, string>;
  index: number;
}

export interface ParsedCreate {
  pull?: string;
  name?: string;
  network?: string;
  labels: Record<string, string>;
  readOnly: boolean;
  tmpfs: string[];
  capDrop: string[];
  capAdd: string[];
  securityOpt: string[];
  memory?: string;
  pidsLimit?: string;
  user?: string;
  ulimits: string[];
  sysctls: string[];
  logDriver?: string;
  logOpts: string[];
  env: string[];
  entrypoint?: string;
  image: string;
  cmd: string[];
}

export interface FakeContainer {
  id: string;
  name: string;
  argv: string[];
  flags: ParsedCreate;
  networks: string[];
  ips: Record<string, string>;
  running: boolean;
}

export type FakeAction = 'fail' | 'hang' | 'crash' | 'late';

/**
 * The `nth` (1-based) call matching `match` fails, never settles, or takes effect and then rejects.
 * `late` takes effect and reports only when `release` is called (the call outlived its caller).
 */
export interface FakeHook {
  match: (args: string[]) => boolean;
  action: FakeAction;
  nth?: number;
  seen?: number;
  release?: () => void;
}

const ok = (stdout = ''): FakeResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
const bad = (exitCode = 1): FakeResult => ({
  exitCode,
  stdout: '',
  stderr: 'fake',
  timedOut: false,
});
const newId = (): string => randomBytes(32).toString('hex');
const LABEL_COLUMNS = [
  INSTALL_LABEL,
  BENCHMARK_LABEL.owner,
  BENCHMARK_LABEL.experiment,
  BENCHMARK_LABEL.observation,
];

const BYTES: Record<string, number> = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
const toBytes = (v: string | undefined): number => {
  const m = /^(\d+)([kmg]?)$/.exec(v ?? '');
  return m ? Number(m[1]) * (m[2] ? BYTES[m[2]]! : 1) : 0;
};

const parseCreate = (args: string[]): ParsedCreate => {
  const f: ParsedCreate = {
    labels: {},
    readOnly: false,
    tmpfs: [],
    capDrop: [],
    capAdd: [],
    securityOpt: [],
    ulimits: [],
    sysctls: [],
    logOpts: [],
    env: [],
    image: '',
    cmd: [],
  };
  let i = 1;
  for (; i < args.length; i += 1) {
    const a = args[i]!;
    if (!a.startsWith('--')) break;
    if (a === '--read-only') {
      f.readOnly = true;
      continue;
    }
    const v = args[(i += 1)]!;
    if (a === '--pull') f.pull = v;
    else if (a === '--name') f.name = v;
    else if (a === '--network') f.network = v;
    else if (a === '--label') f.labels[v.slice(0, v.indexOf('='))] = v.slice(v.indexOf('=') + 1);
    else if (a === '--tmpfs') f.tmpfs.push(v);
    else if (a === '--cap-drop') f.capDrop.push(v);
    else if (a === '--cap-add') f.capAdd.push(v);
    else if (a === '--security-opt') f.securityOpt.push(v);
    else if (a === '--memory') f.memory = v;
    else if (a === '--pids-limit') f.pidsLimit = v;
    else if (a === '--user') f.user = v;
    else if (a === '--ulimit') f.ulimits.push(v);
    else if (a === '--sysctl') f.sysctls.push(v);
    else if (a === '--log-driver') f.logDriver = v;
    else if (a === '--log-opt') f.logOpts.push(v);
    else if (a === '--env') f.env.push(v);
    else if (a === '--entrypoint') f.entrypoint = v;
  }
  f.image = args[i] ?? '';
  f.cmd = args.slice(i + 1);
  return f;
};

/**
 * An in-memory docker for the benchmark egress scope: stateful networks and containers, the six-column
 * listing the journal cleanup reads, and hooks to fail, hang or crash a chosen call.
 */
export class FakeEgressDocker {
  /** Image reference to the id `image inspect --format {{.Id}}` reports. */
  images = new Map<string, string>();
  networks: FakeNetwork[] = [];
  containers: FakeContainer[] = [];
  calls: string[][] = [];
  /** Every network and container ever created, in creation order. */
  created: Array<{ kind: 'network' | 'container'; id: string; name: string }> = [];
  hooks: FakeHook[] = [];
  onCall?: (args: string[], fake: FakeEgressDocker) => void;
  /** Replaces a result after it took effect, e.g. to hand back a malformed inspect. */
  rewrite?: (args: string[], result: FakeResult) => FakeResult;
  /** Exec probes that fail before the first success; Infinity never succeeds. */
  readyAfterPolls = 0;
  /** A started container exits at once. */
  exitOnStart = false;
  /** What `start -a <id>` prints and exits with; the container has exited afterwards. */
  attach?: (c: FakeContainer) => { stdout: string; exitCode?: number };
  /** What `exec <id> cat <path>` prints (the gateway access log file); stderr is ignored. */
  logsOf?: (id: string) => { stdout: string; stderr?: string };
  private probes = 0;
  private nextNetwork = 1;
  private nextHost = new Map<string, number>();

  addImage(ref: string, reportedId: string = ref): void {
    this.images.set(ref, reportedId);
  }

  isEmpty(): boolean {
    return this.networks.length === 0 && this.containers.length === 0;
  }

  port: DockerPort = async (args) => {
    this.calls.push([...args]);
    this.onCall?.(args, this);
    let chosen: FakeHook | undefined;
    for (const hook of this.hooks) {
      if (!hook.match(args)) continue;
      hook.seen = (hook.seen ?? 0) + 1;
      if (hook.seen === (hook.nth ?? 1)) chosen ??= hook;
    }
    if (chosen?.action === 'fail') return bad();
    if (chosen?.action === 'hang') return new Promise<FakeResult>(() => undefined);
    if (chosen) {
      const hook = chosen;
      if (hook.action === 'late') {
        return new Promise<FakeResult>((resolve) => {
          hook.release = () => resolve(this.dispatch(args));
        });
      }
    }
    const result = this.dispatch(args);
    if (chosen?.action === 'crash') throw new Error('docker connection lost');
    return this.rewrite ? this.rewrite(args, result) : result;
  };

  private dispatch(args: string[]): FakeResult {
    const [a, b] = args;
    if (a === 'image' && b === 'inspect') {
      const id = this.images.get(args[2]!);
      return id === undefined ? bad() : ok(`${id}\n`);
    }
    if (a === 'network') {
      if (b === 'create') return this.networkCreate(args);
      if (b === 'ls') return this.listing(args, this.networks, (n, f) => `name=^${n.name}$` === f);
      if (b === 'inspect') return this.networkInspect(args[2]!);
      if (b === 'rm') return this.networkRm(args[2]!);
      if (b === 'connect') return this.networkConnect(args[2]!, args[3]!);
    }
    if (a === 'create') return this.containerCreate(args);
    if (a === 'start' && b === '-a') return this.startAttached(args[2]!);
    if (a === 'start') return this.start(args[1]!);
    if (a === 'inspect' && b === '--format') {
      const c = this.containers.find((x) => x.id === args[3]);
      return c ? ok(`${c.running}\n`) : bad();
    }
    if (a === 'inspect' && b === '--type') {
      const c = this.containers.find((x) => x.id === args[3]);
      return c ? ok(JSON.stringify([this.containerInspect(c)])) : bad();
    }
    if (a === 'exec') {
      const c = this.containers.find((x) => x.id === args[1]);
      if (!c?.running) return bad(126);
      if (args[2] === 'cat') {
        const l = this.logsOf?.(c.id) ?? { stdout: 'squid log\n' };
        return ok(l.stdout);
      }
      this.probes += 1;
      return this.probes > this.readyAfterPolls ? ok() : bad();
    }
    if (a === 'ps') return this.listing(args, this.containers, (c, f) => `name=^/${c.name}$` === f);
    if (a === 'rm' && b === '-f' && args[2] === '-v') {
      const before = this.containers.length;
      this.containers = this.containers.filter((c) => c.id !== args[3]);
      return this.containers.length < before ? ok() : bad();
    }
    return bad(125);
  }

  private listing<T extends { id: string; name: string; labels?: Record<string, string> }>(
    args: string[],
    items: T[],
    byName: (item: T, filter: string) => boolean,
  ): FakeResult {
    const filter = args[args.indexOf('--filter') + 1]!;
    const rows = items.filter((i) =>
      filter.startsWith('id=') ? `id=${i.id}` === filter : byName(i, filter),
    );
    return ok(
      rows
        .map((i) => {
          const labels = this.labelsOf(i);
          return [i.id, i.name, ...LABEL_COLUMNS.map((k) => labels[k])].join('\t');
        })
        .join('\n'),
    );
  }

  private labelsOf(item: { labels?: Record<string, string> } & object): Record<string, string> {
    if (item.labels) return item.labels;
    return (item as FakeContainer).flags.labels;
  }

  private networkCreate(args: string[]): FakeResult {
    const name = args[args.length - 1]!;
    if (this.networks.some((n) => n.name === name)) return bad();
    const net: FakeNetwork = {
      id: newId(),
      name,
      labels: {},
      internal: args.includes('--internal'),
      options: {},
      index: this.nextNetwork++,
    };
    for (let i = 2; i < args.length - 1; i += 1) {
      const v = args[i + 1]!;
      if (args[i] === '--label')
        net.labels[v.slice(0, v.indexOf('='))] = v.slice(v.indexOf('=') + 1);
      if (args[i] === '--opt')
        net.options[v.slice(0, v.indexOf('='))] = v.slice(v.indexOf('=') + 1);
    }
    this.networks.push(net);
    this.created.push({ kind: 'network', id: net.id, name });
    return ok(`${net.id}\n`);
  }

  private networkInspect(id: string): FakeResult {
    const n = this.networks.find((x) => x.id === id);
    if (!n) return bad();
    const members: Record<string, { Name: string; IPv4Address: string }> = {};
    for (const c of this.containers) {
      if (c.running && c.networks.includes(n.name)) {
        members[c.id] = { Name: c.name, IPv4Address: `${c.ips[n.name]}/24` };
      }
    }
    return ok(
      JSON.stringify([
        {
          Id: n.id,
          Name: n.name,
          Driver: 'bridge',
          Scope: 'local',
          Internal: n.internal,
          EnableIPv6: false,
          Options: n.options,
          Labels: n.labels,
          // Docker Desktop lists no Gateway on a network created with inhibit_ipv4.
          IPAM: {
            Config: [
              n.options['com.docker.network.bridge.inhibit_ipv4'] === 'true'
                ? { Subnet: `172.30.${n.index}.0/24` }
                : { Subnet: `172.30.${n.index}.0/24`, Gateway: `172.30.${n.index}.1` },
            ],
          },
          Containers: members,
        },
      ]),
    );
  }

  private networkRm(id: string): FakeResult {
    const n = this.networks.find((x) => x.id === id);
    if (!n || this.containers.some((c) => c.networks.includes(n.name))) return bad();
    this.networks = this.networks.filter((x) => x !== n);
    return ok();
  }

  private networkConnect(netName: string, id: string): FakeResult {
    const n = this.networks.find((x) => x.name === netName);
    const c = this.containers.find((x) => x.id === id);
    if (!n || !c || c.networks.includes(netName)) return bad();
    c.networks.push(netName);
    if (c.running) this.assignIp(c, n);
    return ok();
  }

  private containerCreate(args: string[]): FakeResult {
    const flags = parseCreate(args);
    if (!flags.name || this.containers.some((c) => c.name === flags.name)) return bad();
    if (flags.network && !this.networks.some((n) => n.name === flags.network)) return bad();
    const c: FakeContainer = {
      id: newId(),
      name: flags.name,
      argv: [...args],
      flags,
      networks: flags.network ? [flags.network] : [],
      ips: {},
      running: false,
    };
    this.containers.push(c);
    this.created.push({ kind: 'container', id: c.id, name: c.name });
    return ok(`${c.id}\n`);
  }

  private assignIp(c: FakeContainer, n: FakeNetwork): void {
    const host = this.nextHost.get(n.name) ?? 2;
    this.nextHost.set(n.name, host + 1);
    c.ips[n.name] = `172.30.${n.index}.${host}`;
  }

  private start(id: string): FakeResult {
    const c = this.containers.find((x) => x.id === id);
    if (!c) return bad();
    if (this.exitOnStart) return ok(`${id}\n`);
    c.running = true;
    for (const name of c.networks) {
      const n = this.networks.find((x) => x.name === name)!;
      if (c.ips[name] === undefined) this.assignIp(c, n);
    }
    return ok(`${id}\n`);
  }

  private startAttached(id: string): FakeResult {
    const c = this.containers.find((x) => x.id === id);
    if (!c) return bad();
    const started = this.start(id);
    if (started.exitCode !== 0) return started;
    const out = this.attach?.(c) ?? { stdout: '' };
    c.running = false;
    return { exitCode: out.exitCode ?? 0, stdout: out.stdout, stderr: '', timedOut: false };
  }

  private containerInspect(c: FakeContainer): Record<string, unknown> {
    const f = c.flags;
    const nets: Record<
      string,
      { IPAddress: string; GlobalIPv6Address: string; NetworkID: string }
    > = {};
    for (const name of c.networks) {
      nets[name] = {
        IPAddress: c.ips[name] ?? '',
        GlobalIPv6Address: '',
        NetworkID: this.networks.find((n) => n.name === name)?.id ?? '',
      };
    }
    const tmpfs: Record<string, string> = {};
    for (const t of f.tmpfs) tmpfs[t.slice(0, t.indexOf(':'))] = t.slice(t.indexOf(':') + 1);
    const sysctls: Record<string, string> = {};
    for (const s of f.sysctls) sysctls[s.slice(0, s.indexOf('='))] = s.slice(s.indexOf('=') + 1);
    return {
      Id: c.id,
      Name: `/${c.name}`,
      Image: f.image,
      Config: {
        Labels: f.labels,
        Env: f.env,
        User: f.user ?? '',
        Entrypoint: f.entrypoint === undefined ? null : [f.entrypoint],
        Cmd: f.cmd,
      },
      HostConfig: {
        ReadonlyRootfs: f.readOnly,
        CapDrop: f.capDrop,
        CapAdd: f.capAdd.length === 0 ? null : f.capAdd,
        Privileged: false,
        PidMode: '',
        IpcMode: 'private',
        UsernsMode: '',
        UTSMode: '',
        PortBindings: {},
        Binds: null,
        Devices: [],
        Links: null,
        VolumesFrom: null,
        Tmpfs: tmpfs,
        ExtraHosts: null,
        Dns: [],
        NetworkMode: this.networks.find((n) => n.name === f.network)?.id ?? 'default',
        Memory: toBytes(f.memory),
        PidsLimit: Number(f.pidsLimit ?? 0),
        SecurityOpt: f.securityOpt,
        Sysctls: sysctls,
        Ulimits: f.ulimits.map((u) => ({
          Name: u.slice(0, u.indexOf('=')),
          Soft: Number(u.slice(u.indexOf('=') + 1).split(':')[0]),
          Hard: Number(u.slice(u.indexOf('=') + 1).split(':')[1]),
        })),
      },
      Mounts: [],
      NetworkSettings: { Networks: nets, Ports: { '3128/tcp': null } },
      State: { Running: c.running },
    };
  }
}
