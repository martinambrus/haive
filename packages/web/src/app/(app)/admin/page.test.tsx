import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import AdminPage from './page';
import {
  buttons,
  controls,
  createRenderer,
  findAll,
  fire,
  isDisabled,
  textOf,
  valueOf,
  type Host,
  type Renderer,
} from '../../../../test/render-tree';

// No DOM in this package: the page runs through test/render-tree.ts, and the network is a stub of fetch.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('../../../../test/render-tree')).reactHooks,
}));
const nav = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({
    replace: (url: string) => {
      nav.search = url.includes('?') ? url.slice(url.indexOf('?')) : '';
    },
  }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock('next/link', async () => {
  const { createElement } = await import('react');
  return {
    default: ({ href, children }: { href: string; children?: unknown }) =>
      createElement('a', { href }, children as never),
  };
});
vi.mock('@/components/markdown/markdown-view', () => ({
  MarkdownView: ({ body }: { body: string }) => <p>{body}</p>,
}));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => {} }));

const CUSTOM_TOOLS_PATH = '/admin/config/custom-tools';
const CUSTOM_TOOLS_CARD = /custom\s+(mcp\s+)?tools?/i;
const on = { enabled: true };

const GETS: Record<string, unknown> = {
  '/admin/mail': {
    enabled: false,
    smtpHost: '',
    smtpPort: 587,
    secure: false,
    user: '',
    from: '',
    fromName: 'Haive',
    passwordSet: false,
  },
  '/admin/health': {
    redis: 'up',
    users: { total: 1, active: 1, deactivated: 0, admins: 1 },
    tasks: {},
    containers: {},
    recentFailures: [],
    timestamp: '2026-10-15T09:00:00.000Z',
  },
  '/admin/config/concurrency': { maxParallelAgents: 0 },
  '/admin/config/steering': on,
  '/admin/config/muse-code': { enabled: false },
  '/admin/config/muse-code-acceptance-user-ids': { userIds: [] },
  '/admin/config/codex-app-server': { enabled: true, recentFailures: [] },
  '/admin/config/agent-isolation': on,
  '/admin/config/cli-soft-timeout': { enabled: true, percent: 80 },
  '/admin/config/cli-timeout-ladder': { baseMinutes: 30, ladder: '30,60', rungs: [30, 60] },
  '/admin/config/ide': on,
  '/admin/config/cross-task-claims': {
    enabled: true,
    parkEnabled: false,
    holderIdleMinutes: 60,
  },
  '/admin/config/gate-signals': { checkTamper: 'off', staleCheck: 'off' },
  '/admin/config/plan-canvas': on,
  '/admin/config/task-types': { customEnabled: false, moduleEnabled: false },
  '/admin/config/registration-mode': { mode: 'open' },
  '/admin/config/private-endpoint-allowlist': { allowlist: '' },
  '/admin/config/ollama-model-allowlist': { allowlist: 'qwen3:8b' },
  '/admin/config/debug-mode': on,
  '/admin/config/browser-access': on,
  '/admin/config/db-access': on,
  '/admin/config/ddev-registry-cache': on,
  '/admin/config/allowance-watch': { mode: 'notify' },
  '/admin/config/ddev-control': on,
  '/admin/config/fair-scheduling': on,
  '/admin/config/model-identity-strict': on,
  '/admin/config/claude-project-settings-protection': on,
  '/admin/config/gemini-project-settings-protection': on,
  '/admin/config/grok-project-settings-protection': on,
  '/admin/config/claude-usage-profile-scope-only': { enabled: false },
  '/admin/config/max-agents-per-task': { maxAgentsPerTask: 4 },
  '/admin/config/attachment-max-bytes': { maxBytes: 10_485_760 },
  '/admin/config/prompt-caching-1h': on,
  '/admin/config/cli-pricing': {
    autoUpdateEnabled: true,
    displayCurrency: 'USD',
    currencies: ['USD', 'EUR'],
  },
  '/admin/config/terseness': { level: 'off' },
  '/admin/config/spec-view': { mode: 'rendered' },
  '/admin/config/step-guidance': on,
  '/admin/config/review-refute': { enabled: true, lenses: 3 },
  '/admin/config/qa-verify': { enabled: true, lenses: 3 },
  '/admin/config/usage-window': on,
  '/admin/config/usage-alert': { enabled: true, thresholdPct: 10 },
  '/admin/config/pr-workflow': on,
  '/admin/config/task-outcomes': { enabled: false },
  '/admin/config/runtime-limits': {
    enabled: true,
    memoryMb: 0,
    cpus: 0,
    maxConcurrent: 0,
    idleReapMinutes: 180,
    ddevWeightMb: 0,
    appWeightMb: 0,
    agentWeightMb: 0,
    browserWeightMb: 0,
    agentFloor: 0,
    agentPoolMeasuredEnabled: true,
    agentPoolSafetyMb: 0,
    agentReserveEnabled: true,
    agentReserveMaxHoldMinutes: 3,
    agentPreemptionEnabled: true,
    agentPreemptionMinRunMinutes: 5,
    runtimePreemptionEnabled: true,
    runtimePreemptionMaxWaitMinutes: 10,
    capacity: {
      budgetMb: 8192,
      ddevWeightMb: 1024,
      appWeightMb: 512,
      agentWeightMb: 512,
      browserWeightMb: 512,
      concurrentDdev: 8,
      concurrentDdevWithBrowser: 5,
      concurrentApp: 16,
      agentsIdle: 16,
      agentSafetyMb: 512,
      agentsMeasured: null,
    },
  },
  '/admin/config/cli-stream-log-retention': { retentionDays: 0 },
  '/admin/config/cli-prompt-retention': { retentionDays: 0 },
  '/admin/config/chrome-mcp-timeout': { timeoutMs: 0 },
  '/admin/config/rag-embedding': {
    embedTimeoutMs: 60_000,
    queryTimeoutMs: 10_000,
    warmupTimeoutMs: 120_000,
    batchSize: 16,
    strictEnabled: false,
  },
  '/admin/config/agent-rules-injection': on,
  '/admin/config/house-rules': on,
  '/admin/config/cli-retention-usage': {
    invocations: 0,
    withStreamLog: 0,
    withPrompt: 0,
    streamLogBytes: 0,
    promptBytes: 0,
    withDispatchPrompt: 0,
    dispatchPromptBytes: 0,
  },
};

const net = vi.hoisted(() => ({
  gets: {} as Record<string, unknown>,
  calls: [] as Array<{ method: string; path: string; body: unknown }>,
  unstubbed: [] as string[],
  refused: {} as Record<string, string>,
  getRefused: {} as Record<string, { status: number; body: unknown }>,
}));

const reply = (status: number, body: unknown) => ({
  ok: status < 400,
  status,
  json: async () => structuredClone(body),
});

async function fakeFetch(input: unknown, init?: { method?: string; body?: string }) {
  const path = new URL(String(input), 'http://localhost').pathname;
  const method = init?.method ?? 'GET';
  const body: unknown = init?.body === undefined ? undefined : JSON.parse(init.body);
  net.calls.push({ method, path, body });
  if (method === 'GET' && path in net.getRefused) {
    const failure = net.getRefused[path]!;
    return reply(failure.status, failure.body);
  }
  if (method === 'GET' && path in net.gets) return reply(200, net.gets[path]);
  if (method === 'PUT' && path in net.refused) return reply(400, { error: net.refused[path] });
  if (method === 'PUT' && path.startsWith('/admin/config/')) return reply(200, body);
  net.unstubbed.push(`${method} ${path}`);
  return reply(404, { error: `not stubbed: ${method} ${path}` });
}

beforeAll(() => vi.stubGlobal('fetch', fakeFetch));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  nav.search = '';
  net.calls = [];
  net.unstubbed = [];
  net.refused = {};
  net.getRefused = {};
});

const CODEX_APP_SERVER_PATH = '/admin/config/codex-app-server';

async function mount(
  customTools: unknown,
  codexAppServer: unknown = GETS[CODEX_APP_SERVER_PATH],
  health: unknown = GETS['/admin/health'],
): Promise<Renderer> {
  net.gets = {
    ...GETS,
    [CUSTOM_TOOLS_PATH]: customTools,
    [CODEX_APP_SERVER_PATH]: codexAppServer,
    '/admin/health': health,
  };
  const view = createRenderer(() => <AdminPage />);
  for (let i = 0; i < 5; i += 1) await view.flush();
  expect(net.unstubbed, 'requests the page made that this test does not stub').toEqual([]);
  return view;
}

const checkboxes = (root: Host) =>
  findAll(root, (host) => host.tag === 'input' && host.props.type === 'checkbox');

function switchOf(root: Host, card: RegExp): Host | undefined {
  for (const box of checkboxes(root)) {
    for (let at = box.parent; at; at = at.parent) {
      if (checkboxes(at).length > 1) break;
      if (card.test(textOf(at))) return box;
    }
  }
  return undefined;
}

function findSwitch(view: Renderer, card: RegExp): Host {
  const bar = findAll(view.tree(), (host) => host.tag === 'nav')[0];
  const tabs = bar ? buttons(view.tree(), /./, bar) : [];
  for (const tab of [undefined, ...tabs]) {
    if (tab) {
      fire.click(tab);
      view.draw();
    }
    const found = switchOf(view.tree(), card);
    if (found) return found;
  }
  throw new Error(`no switch on any tab of the admin page sits in a card matching ${card}`);
}

const failure = (taskId: string, ownerId: string, taskTitle: string) => ({
  taskId,
  taskTitle,
  ownerId,
  providerId: `provider-${taskId}`,
  providerLabel: null,
  stage: 'initialize',
  detail: null,
  source: 'runtime',
  binaryVersion: '0.154.0',
  providerCliVersion: null,
  at: '2026-10-15T09:00:00.000Z',
});

function openTabWith(view: Renderer, text: RegExp): void {
  const bar = findAll(view.tree(), (host) => host.tag === 'nav')[0];
  for (const tab of bar ? buttons(view.tree(), /./, bar) : []) {
    fire.click(tab);
    view.draw();
    if (text.test(textOf(view.tree()))) return;
  }
  throw new Error(`no tab of the admin page shows ${text}`);
}

const taskLinks = (view: Renderer): string[] =>
  findAll(view.tree(), (host) => host.tag === 'a')
    .map((host) => String(host.props.href))
    .filter((href) => href.startsWith('/tasks/'));

describe('admin page: Redis health', () => {
  it.each(['up', 'down'])('shows Redis %s beside the other health cards', async (redis) => {
    const view = await mount({ enabled: true }, undefined, {
      ...(GETS['/admin/health'] as object),
      redis,
    });
    const section = findAll(view.tree(), (host) => host.tag === 'section')[0]!;
    expect(section).toBeDefined();
    expect(textOf(section)).toContain(`Redis${redis}`);
    expect(textOf(section)).toContain('Containers');
  });

  it('still shows Redis down when a configuration request reports an outage', async () => {
    net.getRefused['/admin/config/concurrency'] = {
      status: 503,
      body: { error: 'Service temporarily unavailable', code: 'config_unavailable' },
    };
    const view = await mount({ enabled: true }, undefined, {
      ...(GETS['/admin/health'] as object),
      redis: 'down',
    });
    expect(textOf(view.tree())).toContain('Redisdown');
    expect(textOf(view.tree())).toContain(
      'Temporary service outage. Please try again in a moment.',
    );
  });
});

describe('admin page: Codex app-server failure card', () => {
  const own = failure('task-own', 'admin-1', 'My task');
  const theirs = failure('task-theirs', 'user-2', 'Their task');

  it('links a failure only to a task the viewer owns', async () => {
    const view = await mount(
      { enabled: true },
      { enabled: true, viewerId: 'admin-1', recentFailures: [own, theirs] },
    );
    openTabWith(view, /Recorded failures, last 30 days/);
    expect(taskLinks(view)).toEqual(['/tasks/task-own']);
    expect(textOf(view.tree())).toContain('Their task');
  });

  it('links no failure when the payload names no viewer', async () => {
    const view = await mount({ enabled: true }, { enabled: true, recentFailures: [own, theirs] });
    openTabWith(view, /Recorded failures, last 30 days/);
    expect(taskLinks(view)).toEqual([]);
    expect(textOf(view.tree())).toContain('My task');
  });
});

describe('admin page: custom tools switch', () => {
  it('H9 finds the DDEV control switch of the page as it is today', async () => {
    const view = await mount({ enabled: true });
    expect(findSwitch(view, /ddev control/i).props.checked).toBe(true);
  });

  it('W9 shows the custom tools switch as GET reads it and PUTs the flipped value', async () => {
    const enabled = await mount({ enabled: true });
    expect(findSwitch(enabled, CUSTOM_TOOLS_CARD).props.checked).toBe(true);
    expect(net.calls).toContainEqual({ method: 'GET', path: CUSTOM_TOOLS_PATH, body: undefined });

    const disabled = await mount({ enabled: false });
    expect(findSwitch(disabled, CUSTOM_TOOLS_CARD).props.checked).toBe(false);

    net.calls = [];
    fire.check(findSwitch(disabled, CUSTOM_TOOLS_CARD), true);
    disabled.draw();
    await disabled.flush();
    expect(net.calls.filter((call) => call.method === 'PUT')).toEqual([
      { method: 'PUT', path: CUSTOM_TOOLS_PATH, body: { enabled: true } },
    ]);
    expect(findSwitch(disabled, CUSTOM_TOOLS_CARD).props.checked).toBe(true);

    net.calls = [];
    fire.check(findSwitch(disabled, CUSTOM_TOOLS_CARD), false);
    disabled.draw();
    await disabled.flush();
    expect(net.calls.filter((call) => call.method === 'PUT')).toEqual([
      { method: 'PUT', path: CUSTOM_TOOLS_PATH, body: { enabled: false } },
    ]);
    expect(findSwitch(disabled, CUSTOM_TOOLS_CARD).props.checked).toBe(false);
  });
});

describe('admin page: private endpoint allowlist card', () => {
  const PATH = '/admin/config/private-endpoint-allowlist';
  const TYPED = '10.0.0.0/8\nhost.docker.internal';

  async function typeAndSave(view: Renderer): Promise<void> {
    openTabWith(view, /Private endpoint allowlist/);
    const box = findAll(
      view.tree(),
      (host) =>
        host.tag === 'textarea' && host.props['aria-label'] === 'Private endpoint allowlist',
    )[0]!;
    fire.type(box, TYPED);
    view.draw();
    net.calls = [];
    const card = findAll(
      view.tree(),
      (host) =>
        host.tag === 'textarea' && host.props['aria-label'] === 'Private endpoint allowlist',
    )[0]!.parent!;
    fire.click(buttons(view.tree(), /^save$/, card)[0]!);
    view.draw();
    await view.flush();
  }

  it('sends what was typed with a PUT', async () => {
    const view = await mount({ enabled: true });
    await typeAndSave(view);
    expect(net.calls.filter((call) => call.method === 'PUT')).toEqual([
      { method: 'PUT', path: PATH, body: { allowlist: TYPED } },
    ]);
  });

  it('says how a refusal reads and what a hostname entry cannot lift', async () => {
    const view = await mount({ enabled: true });
    openTabWith(view, /Private endpoint allowlist/);
    const text = textOf(view.tree());
    for (const part of [
      'host-not-found',
      '/etc/hosts',
      'hostname entry',
      'except link-local, unspecified, cloud metadata and IPv6 tunnel',
      'addresses (local NAT64, Teredo)',
      'Built-in services need no entry',
      'Applies within about 30 seconds',
    ]) {
      expect(text).toContain(part);
    }
  });

  it('shows the error when the PUT is refused', async () => {
    net.refused[PATH] = 'Allowlist entry "bad host!" refused: not a valid hostname';
    const view = await mount({ enabled: true });
    await typeAndSave(view);
    view.draw();
    expect(textOf(view.tree())).toContain('bad host!');
  });
});

describe('admin page: Ollama model allowlist card', () => {
  const PATH = '/admin/config/ollama-model-allowlist';
  async function save(view: Renderer) {
    openTabWith(view, /Ollama model allowlist/);
    const box = findAll(
      view.tree(),
      (host) => host.tag === 'textarea' && host.props['aria-label'] === 'Ollama model allowlist',
    )[0]!;
    expect(box.props.value).toBe('qwen3:8b');
    fire.type(box, 'qwen3\nnomic-embed-text');
    view.draw();
    const edited = findAll(
      view.tree(),
      (host) => host.tag === 'textarea' && host.props['aria-label'] === 'Ollama model allowlist',
    )[0]!;
    fire.click(buttons(view.tree(), /^save$/i, edited.parent!)[0]!);
    await view.flush();
  }
  it('renders the stored list and saves the edited list', async () => {
    const view = await mount({ enabled: true });
    await save(view);
    expect(net.calls.filter((call) => call.method === 'PUT')).toEqual([
      { method: 'PUT', path: PATH, body: { allowlist: 'qwen3\nnomic-embed-text' } },
    ]);
    expect(textOf(view.tree())).toContain('Administrators can pull any model');
  });
  it('displays a refused save', async () => {
    net.refused[PATH] = 'Invalid model name';
    const view = await mount({ enabled: true });
    await save(view);
    view.draw();
    expect(textOf(view.tree())).toContain('Invalid model name');
  });
});

describe('admin page: allowlist editors during a save', () => {
  for (const [label, PATH] of [
    ['Ollama model allowlist', '/admin/config/ollama-model-allowlist'],
    ['Private endpoint allowlist', '/admin/config/private-endpoint-allowlist'],
  ] as const) {
    it(`locks the ${label} text while its save is in flight`, async () => {
      const view = await mount({ enabled: true });
      openTabWith(view, new RegExp(label));
      const box = () =>
        findAll(
          view.tree(),
          (host) => host.tag === 'textarea' && host.props['aria-label'] === label,
        )[0]!;
      fire.type(box(), 'typed');
      view.draw();
      fire.click(buttons(view.tree(), /^save$/i, box().parent!)[0]!);
      view.draw();
      expect(box().props.disabled).toBe(true);
      await view.flush();
      view.draw();
      expect(box().props.disabled).toBe(false);
      expect(net.calls.some((call) => call.method === 'PUT' && call.path === PATH)).toBe(true);
    });
  }
});

describe('admin page: Claude usage login scope', () => {
  it('renders the switch off and saves both directions', async () => {
    const view = await mount(on);
    expect(findSwitch(view, /Claude usage login scope/).props.checked).toBe(false);
    for (const enabled of [true, false]) {
      fire.check(findSwitch(view, /Claude usage login scope/), enabled);
      view.draw();
      await view.flush();
      expect(net.calls).toContainEqual({
        method: 'PUT',
        path: '/admin/config/claude-usage-profile-scope-only',
        body: { enabled },
      });
      expect(findSwitch(view, /Claude usage login scope/).props.checked).toBe(enabled);
    }
  });
});

describe('admin page: Claude project settings protection', () => {
  it('renders the enabled switch and saves both directions', async () => {
    const view = await mount(on);
    expect(findSwitch(view, /Claude project settings protection/).props.checked).toBe(true);
    for (const enabled of [false, true]) {
      fire.check(findSwitch(view, /Claude project settings protection/), enabled);
      view.draw();
      await view.flush();
      expect(net.calls).toContainEqual({
        method: 'PUT',
        path: '/admin/config/claude-project-settings-protection',
        body: { enabled },
      });
      expect(findSwitch(view, /Claude project settings protection/).props.checked).toBe(enabled);
    }
  });
  it('keeps the previous value and reports a failed save', async () => {
    net.refused['/admin/config/claude-project-settings-protection'] = 'save refused';
    const view = await mount(on);
    fire.check(findSwitch(view, /Claude project settings protection/), false);
    view.draw();
    await view.flush();
    expect(findSwitch(view, /Claude project settings protection/).props.checked).toBe(true);
    expect(textOf(view.tree())).toContain('save refused');
  });
});

describe('admin page: Gemini project settings protection', () => {
  it('renders the enabled switch and saves both directions', async () => {
    const view = await mount(on);
    expect(findSwitch(view, /Gemini project settings protection/).props.checked).toBe(true);
    for (const enabled of [false, true]) {
      fire.check(findSwitch(view, /Gemini project settings protection/), enabled);
      view.draw();
      await view.flush();
      expect(net.calls).toContainEqual({
        method: 'PUT',
        path: '/admin/config/gemini-project-settings-protection',
        body: { enabled },
      });
      expect(findSwitch(view, /Gemini project settings protection/).props.checked).toBe(enabled);
    }
  });
  it('keeps the previous value and reports a failed save', async () => {
    net.refused['/admin/config/gemini-project-settings-protection'] = 'save refused';
    const view = await mount(on);
    fire.check(findSwitch(view, /Gemini project settings protection/), false);
    view.draw();
    await view.flush();
    expect(findSwitch(view, /Gemini project settings protection/).props.checked).toBe(true);
    expect(textOf(view.tree())).toContain('save refused');
  });
});

describe('admin page: Grok project settings protection', () => {
  it('renders the enabled switch and saves both directions', async () => {
    const view = await mount(on);
    expect(findSwitch(view, /Grok project settings protection/).props.checked).toBe(true);
    expect(textOf(view.tree())).toContain(
      'Agent frontmatter hooks remain outside this protection.',
    );
    expect(textOf(view.tree())).toContain('for new task runs');
    for (const enabled of [false, true]) {
      fire.check(findSwitch(view, /Grok project settings protection/), enabled);
      view.draw();
      await view.flush();
      expect(net.calls).toContainEqual({
        method: 'PUT',
        path: '/admin/config/grok-project-settings-protection',
        body: { enabled },
      });
      expect(findSwitch(view, /Grok project settings protection/).props.checked).toBe(enabled);
    }
  });
  it('keeps the previous value and reports a failed save', async () => {
    net.refused['/admin/config/grok-project-settings-protection'] = 'save refused';
    const view = await mount(on);
    fire.check(findSwitch(view, /Grok project settings protection/), false);
    view.draw();
    await view.flush();
    expect(findSwitch(view, /Grok project settings protection/).props.checked).toBe(true);
    expect(textOf(view.tree())).toContain('save refused');
  });
});

describe('admin page: cross-task claims card', () => {
  const PATH = '/admin/config/cross-task-claims';
  const PARK = /wait for work another task claimed first/;
  const MINUTES = /minutes before a blocking task waiting on a person is flagged/;

  async function card(claims: {
    enabled: boolean;
    parkEnabled: boolean;
    holderIdleMinutes: number;
  }) {
    const stock = GETS[PATH];
    GETS[PATH] = claims;
    const view = await mount({ enabled: true });
    GETS[PATH] = stock;
    openTabWith(view, /Cross-task claims/);
    net.calls = [];
    return view;
  }
  const control = (view: Renderer, name: RegExp) => {
    const found = controls(view.tree(), name)[0];
    expect(found, `a control named ${name}`).toBeDefined();
    return found!;
  };
  const puts = () => net.calls.filter((call) => call.method === 'PUT');
  const stored = { enabled: true, parkEnabled: false, holderIdleMinutes: 60 };

  it('disables parking and says why while claims are off', async () => {
    const view = await card({ ...stored, enabled: false });
    expect(isDisabled(control(view, PARK))).toBe(true);
    expect(textOf(view.tree())).toContain('Unavailable while claims are off.');
  });

  it('sends only the park switch with the current claims value', async () => {
    const view = await card(stored);
    expect(isDisabled(control(view, PARK))).toBe(false);
    expect(textOf(view.tree())).not.toContain('Unavailable while claims are off.');
    fire.check(control(view, PARK), true);
    await view.flush();
    expect(puts()).toEqual([
      { method: 'PUT', path: PATH, body: { enabled: true, parkEnabled: true } },
    ]);
    expect(control(view, PARK).props.checked).toBe(true);
  });

  it('saves the idle minutes on Save, and refuses a fraction without a request', async () => {
    const view = await card(stored);
    const save = () => {
      let at = control(view, MINUTES).parent;
      while (at && buttons(view.tree(), /^save/, at).length === 0) at = at.parent;
      fire.click(buttons(view.tree(), /^save/, at!)[0]!);
    };
    expect(valueOf(control(view, MINUTES))).toBe('60');
    fire.type(control(view, MINUTES), '1.5');
    view.draw();
    save();
    await view.flush();
    expect(puts()).toEqual([]);
    expect(textOf(view.tree())).toContain('between 1 and 10080');

    fire.type(control(view, MINUTES), '45');
    view.draw();
    save();
    await view.flush();
    expect(puts()).toEqual([
      { method: 'PUT', path: PATH, body: { enabled: true, holderIdleMinutes: 45 } },
    ]);
  });
});

describe('admin page: gate signals card', () => {
  const PATH = '/admin/config/gate-signals';
  const IDS = { checkTamper: 'gate-signal-checkTamper', staleCheck: 'gate-signal-staleCheck' };
  const byId = (view: Renderer, id: string) =>
    findAll(view.tree(), (host) => host.tag === 'select' && host.props.id === id)[0];

  async function card() {
    const view = await mount({ enabled: true });
    const bar = findAll(view.tree(), (host) => host.tag === 'nav')[0];
    for (const tab of bar ? buttons(view.tree(), /./, bar) : []) {
      fire.click(tab);
      view.draw();
      if (byId(view, IDS.checkTamper)) break;
    }
    expect(byId(view, IDS.checkTamper), 'the check tamper select').toBeDefined();
    net.calls = [];
    return view;
  }

  it('offers off, observe and enforce for each signal', async () => {
    const view = await card();
    for (const id of Object.values(IDS)) {
      const select = byId(view, id)!;
      expect(valueOf(select)).toBe('off');
      expect(findAll(select, (host) => host.tag === 'option').map((o) => o.props.value)).toEqual([
        'off',
        'observe',
        'enforce',
      ]);
    }
  });

  it.each(['checkTamper', 'staleCheck'] as const)(
    'saves only %s when it changes',
    async (signal) => {
      const view = await card();
      fire.type(byId(view, IDS[signal])!, 'enforce');
      view.draw();
      await view.flush();
      const puts = () => net.calls.filter((call) => call.method === 'PUT');
      // A card with its own Save button sends nothing until it is pressed.
      for (let at = byId(view, IDS[signal])!.parent; at && !puts().length; at = at.parent) {
        const save = buttons(view.tree(), /^save/i, at)[0];
        if (!save) continue;
        fire.click(save);
        await view.flush();
        break;
      }
      expect(puts()).toEqual([{ method: 'PUT', path: PATH, body: { [signal]: 'enforce' } }]);
    },
  );
});

describe('admin page: a refused setting read', () => {
  const CONCURRENCY = '/admin/config/concurrency';
  const STREAM_LOG = '/admin/config/cli-stream-log-retention';
  const PROMPTS = '/admin/config/cli-prompt-retention';
  const CLAUDE = '/admin/config/claude-project-settings-protection';

  const refuse = (path: string, message: string, status = 500) => {
    net.getRefused[path] = { status, body: { error: message } };
  };

  function openTab(view: Renderer, key: string): void {
    nav.search = `?tab=${key}`;
    view.draw();
  }

  function cardTitled(view: Renderer, title: string): Host | undefined {
    const heading = findAll(
      view.tree(),
      (host) => /^h\d$/.test(host.tag) && textOf(host) === title,
    )[0];
    return heading?.parent?.parent ?? undefined;
  }

  async function retry(view: Renderer, title: string): Promise<void> {
    const button = buttons(view.tree(), /^retry$/i, cardTitled(view, title)!)[0]!;
    net.calls = [];
    fire.click(button);
    for (let i = 0; i < 5; i += 1) await view.flush();
  }

  const inputOf = (view: Renderer, title: string) =>
    findAll(cardTitled(view, title)!, (host) => host.tag === 'input')[0]!;

  it('hides only the card whose value was not read, and says why', async () => {
    refuse(CONCURRENCY, 'concurrency is down');
    const view = await mount({ enabled: true });
    openTab(view, 'capacity');
    expect(cardTitled(view, 'Per-task agent cap')).toBeDefined();
    const failed = cardTitled(view, 'Performance')!;
    expect(textOf(failed)).toContain('concurrency is down');
    expect(buttons(view.tree(), /^save/i, failed)).toHaveLength(0);
    expect(textOf(view.tree())).toContain('Performance could not be loaded: concurrency is down');
    openTab(view, 'execution');
    expect(cardTitled(view, 'Mid-run steering')).toBeDefined();
  });

  it('retries only the refused read and keeps unsaved input elsewhere', async () => {
    refuse(CONCURRENCY, 'concurrency is down');
    const view = await mount({ enabled: true });
    openTab(view, 'capacity');
    fire.type(inputOf(view, 'Per-task agent cap'), '9');
    view.draw();
    delete net.getRefused[CONCURRENCY];
    await retry(view, 'Performance');
    expect(net.calls).toEqual([{ method: 'GET', path: CONCURRENCY, body: undefined }]);
    expect(valueOf(inputOf(view, 'Performance'))).toBe('0');
    expect(valueOf(inputOf(view, 'Per-task agent cap'))).toBe('9');
    expect(textOf(view.tree())).not.toContain('concurrency is down');
  });

  it.each([
    [STREAM_LOG, 'CLI transcript retention', /Prompts \(days/, /Transcripts \(days/],
    [PROMPTS, 'CLI prompt retention', /Transcripts \(days/, /Prompts \(days/],
  ])('keeps the other retention half when %s is refused', async (path, title, shown, hidden) => {
    refuse(path, 'retention is down');
    const view = await mount({ enabled: true });
    openTab(view, 'data');
    const card = cardTitled(view, 'CLI text retention')!;
    expect(textOf(card)).toMatch(shown);
    expect(textOf(card)).not.toMatch(hidden);
    expect(buttons(view.tree(), /^save/i, card)).toHaveLength(1);
    expect(textOf(cardTitled(view, title)!)).toContain('retention is down');
  });

  it('keeps the Gemini protection switch when the Claude read is refused', async () => {
    refuse(CLAUDE, 'claude is down');
    const view = await mount({ enabled: true });
    openTab(view, 'execution');
    const card = cardTitled(view, 'CLI project settings protection')!;
    expect(textOf(card)).toContain('Gemini project settings protection: Enabled');
    expect(textOf(card)).not.toContain('Claude project settings protection:');
    expect(textOf(cardTitled(view, 'Claude project settings protection')!)).toContain(
      'claude is down',
    );
  });

  it('says admin access is required, with no retry, when the reads are forbidden', async () => {
    for (const path of [...Object.keys(GETS), CUSTOM_TOOLS_PATH]) refuse(path, 'Forbidden', 403);
    const view = await mount({ enabled: true });
    openTab(view, 'capacity');
    expect(textOf(view.tree())).toContain('Admin access required');
    expect(buttons(view.tree(), /^retry$/i)).toHaveLength(0);
  });

  it('keeps a refused save visible after another card is retried', async () => {
    refuse(CONCURRENCY, 'concurrency is down');
    net.refused['/admin/config/steering'] = 'steering save refused';
    const view = await mount({ enabled: true });
    openTab(view, 'execution');
    fire.check(switchOf(cardTitled(view, 'Mid-run steering')!, /./)!, false);
    for (let i = 0; i < 3; i += 1) await view.flush();
    expect(textOf(view.tree())).toContain('steering save refused');
    openTab(view, 'capacity');
    delete net.getRefused[CONCURRENCY];
    await retry(view, 'Performance');
    expect(textOf(view.tree())).toContain('steering save refused');
  });
});

describe('admin page: Muse Code release boundary', () => {
  it('starts disabled with an empty list and saves both controls', async () => {
    const view = await mount(on);
    expect(findSwitch(view, /Muse Code availability/).props.checked).toBe(false);
    fire.check(findSwitch(view, /Muse Code availability/), true);
    view.draw();
    await view.flush();
    expect(net.calls).toContainEqual({
      method: 'PUT',
      path: '/admin/config/muse-code',
      body: { enabled: true },
    });
    expect(findSwitch(view, /Muse Code availability/).props.checked).toBe(true);
    const box = controls(view.tree(), /^acceptance user ids$/)[0]!;
    expect(valueOf(box)).toBe('');
    const id = '00000000-0000-4000-8000-0000000000a1';
    fire.type(box, id);
    view.draw();
    fire.click(buttons(view.tree(), /^save acceptance users$/)[0]!);
    view.draw();
    await view.flush();
    expect(net.calls).toContainEqual({
      method: 'PUT',
      path: '/admin/config/muse-code-acceptance-user-ids',
      body: { userIds: [id] },
    });
  });
  it('keeps the previous switch and reports a refused save', async () => {
    const view = await mount(on);
    net.refused['/admin/config/muse-code'] = 'save refused';
    fire.check(findSwitch(view, /Muse Code availability/), true);
    view.draw();
    await view.flush();
    expect(findSwitch(view, /Muse Code availability/).props.checked).toBe(false);
    expect(textOf(view.tree())).toContain('save refused');
  });
});

it('keeps task outcomes off until the administrator opts in', async () => {
  const view = await mount(on);
  const control = findSwitch(view, /Task outcomes/);
  expect(control.props.checked).toBe(false);
  fire.check(control, true);
  view.draw();
  await view.flush();
  expect(net.calls).toContainEqual({
    method: 'PUT',
    path: '/admin/config/task-outcomes',
    body: { enabled: true },
  });
  expect(findSwitch(view, /Task outcomes/).props.checked).toBe(true);
});
