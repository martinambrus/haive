import { randomBytes } from 'node:crypto';
import { SECRET_LIKE_ENV_NAME } from '@haive/shared';
import { describe, expect, it } from 'vitest';
import {
  CHILD_ENV_KEYS,
  CHILD_OUTCOME_FILE,
  CHILD_OUT_DIR,
  CHILD_RAW_FILE,
  CHILD_READY_KIND,
  CHILD_REFUSED_KIND,
  CHILD_REPOS_DIR,
  CHILD_RESULT_KIND,
  CHILD_RUN_KIND,
  CHILD_SECRET_ENV_NAME,
  FrameCodecError,
  MAX_RESULT_FRAME_BYTES,
  MAX_RUN_FRAME_BYTES,
  MAX_RUN_HELPER_NAMES,
  MAX_RUN_SEAL_VALUES,
  MAX_RUN_SEAL_VALUE_CHARS,
  MAX_SEAL_TOTAL_CHARS,
  MIN_SEAL_CHARS,
  encodeResultFrame,
  encodeRunFrame,
  isScopeRepoRoot,
  parseFrameLine,
  parseResultFrame,
  parseRunFrameLine,
  scopeLayout,
  sealValuesOf,
} from '../src/benchmark/child-protocol.js';

const hex = (n = 6): string => randomBytes(n).toString('hex');
const id64 = (): string => hex(32);

const runFrame = (): Record<string, any> => ({
  kind: CHILD_RUN_KIND,
  spec: { anything: [1, 2, { x: null }], n: 3 },
  image: `sha256:${id64()}`,
  names: { cli: 'cli-one', helpers: ['helper.a', 'helper_b'] },
  leaseEnv: Object.assign(Object.create(null), { CLAUDE_CODE_OAUTH_TOKEN: hex(16) }),
  leaseSeal: [] as string[],
  leaseSealRead: null,
  limits: { timeoutMs: 60_000, maxRawBytes: 1024 },
  resources: {
    labels: { 'haive.benchmark.owner': 'x' },
    wrappers: { volume: 'vol-1', workerPath: '/w/path', sandboxPath: '/s/path' },
    npmCacheVolume: 'npm-vol',
    networks: { sandbox: 'net-1' },
    caps: { memoryMb: 512, cpus: 1.5, pidsLimit: 256 },
    tmpfsBytes: 1024,
    owned: { volumes: ['v1'], networks: ['n1'], bindRoots: ['/b'] },
  },
});

const line = (f: unknown): string => JSON.stringify(f);
const code = (f: unknown): string | undefined => {
  const r = parseRunFrameLine(line(f));
  return r.ok ? undefined : r.code;
};

const resultFrame = (): Record<string, any> => ({
  kind: CHILD_RESULT_KIND,
  status: 'executed',
  outcome: {
    exitCode: 0,
    termination: 'exit',
    rawComplete: true,
    files: {
      outcome: { bytes: 10, sha256: id64() },
      raw: { bytes: 0, sha256: id64() },
    },
  },
  created: [{ name: 'c1', id: id64() }],
  cleaned: [
    { status: 'verified-absent', id: id64(), name: 'c1', installId: 'bench_x', reason: 'r' },
  ],
});
const rcode = (f: unknown, max?: number): string | undefined => {
  const r = parseResultFrame(f, max);
  return r.ok ? undefined : r.code;
};

describe('run frame codec', () => {
  it('round trips the explicit benchmark settings policy', () => {
    const frame = { ...runFrame(), projectSettingsPolicy: 'benchmark-managed' };
    const parsed = parseRunFrameLine(encodeRunFrame(frame as never));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.frame.projectSettingsPolicy).toBe('benchmark-managed');
  });

  it.each([null, false, {}, 'task', ''])('refuses an invalid settings policy %j', (policy) => {
    expect(code({ ...runFrame(), projectSettingsPolicy: policy })).toBe('frame_invalid');
  });

  it('round trips with a null-prototype leaseEnv', () => {
    const f = runFrame();
    const text = encodeRunFrame(f as never);
    expect(text).not.toContain('\n');
    const r = parseRunFrameLine(text);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(Object.getPrototypeOf(r.frame.leaseEnv)).toBeNull();
    expect(JSON.parse(JSON.stringify(r.frame))).toEqual(JSON.parse(JSON.stringify(f)));
    expect(r.frame.leaseEnv).toEqual(f.leaseEnv);
  });

  it('accepts the absent and empty cases', () => {
    const f = runFrame();
    f.leaseEnv = {};
    f.names.helpers = [];
    f.resources.labels = {};
    f.resources.networks = {};
    f.resources.owned = { volumes: [], networks: [], bindRoots: [] };
    expect(parseRunFrameLine(line(f)).ok).toBe(true);
  });

  it.each([
    'NODE_OPTIONS',
    'LD_PRELOAD',
    'DOCKER_HOST',
    'PATH',
    'HOME',
    'BASH_ENV',
    '__proto__',
    'constructor',
    'lower_token',
    'A=B_TOKEN',
    '',
    `A${'B'.repeat(60)}_TOKEN`,
  ])('refuses the env key %j as env_poison', (key) => {
    const f = runFrame();
    f.leaseEnv = JSON.parse(`{${JSON.stringify(key)}:"v"}`);
    expect(code(f)).toBe('env_poison');
    try {
      encodeRunFrame(f as never);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(FrameCodecError);
      expect((e as FrameCodecError).code).toBe('env_poison');
    }
  });

  it('accepts a valid secret-like name and refuses a 65-char one', () => {
    const f = runFrame();
    f.leaseEnv = { CLAUDE_CODE_OAUTH_TOKEN: 'v' };
    expect(code(f)).toBeUndefined();
    f.leaseEnv = { [`T${'A'.repeat(58)}_TOKEN`]: 'v' };
    expect(Object.keys(f.leaseEnv)[0]!.length).toBe(65);
    expect(code(f)).toBe('env_poison');
    f.leaseEnv = { [`T${'A'.repeat(57)}_TOKEN`]: 'v' };
    expect(Object.keys(f.leaseEnv)[0]!.length).toBe(64);
    expect(code(f)).toBeUndefined();
  });

  it('refuses a bad leaseEnv value and too many entries', () => {
    for (const v of ['', 'a\0b', 'x'.repeat(8193), 5, null]) {
      const f = runFrame();
      f.leaseEnv = { A_TOKEN: v };
      expect(code(f)).toBe('frame_invalid');
    }
    const ok = runFrame();
    ok.leaseEnv = { A_TOKEN: 'x'.repeat(8192) };
    expect(code(ok)).toBeUndefined();
    const many = (n: number): Record<string, string> =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`K${i}_TOKEN`, 'v']));
    const f = runFrame();
    f.leaseEnv = many(16);
    expect(code(f)).toBeUndefined();
    f.leaseEnv = many(17);
    expect(code(f)).toBe('frame_invalid');
  });

  it('round trips the lease seal and holds it to its bounds', () => {
    const f = runFrame();
    f.leaseSeal = [hex(16), `${hex(8)}"\\${hex(8)}`];
    const r = parseRunFrameLine(encodeRunFrame(f as never));
    expect(r.ok && r.frame.leaseSeal).toEqual(f.leaseSeal);
    const bounds = { values: 2, chars: 20 };
    const sealCode = (): string | undefined => {
      const parsed = parseRunFrameLine(line(f), undefined, undefined, bounds);
      return parsed.ok ? undefined : parsed.code;
    };
    f.leaseSeal = ['x'.repeat(16), 'x'.repeat(20)];
    expect(sealCode()).toBeUndefined();
    for (const over of [['x', 'x', 'x'], ['x'.repeat(21)]]) {
      f.leaseSeal = over;
      expect(sealCode()).toBe('frame_invalid');
    }
    for (const bad of [[''], ['a\0b'], [5], {}, null, 'x']) {
      f.leaseSeal = bad as never;
      expect(code(f)).toBe('frame_invalid');
    }
    delete f.leaseSeal;
    expect(code(f)).toBe('frame_invalid');
  });

  it('pins the production seal bounds', () => {
    expect([
      MIN_SEAL_CHARS,
      MAX_RUN_SEAL_VALUES,
      MAX_RUN_SEAL_VALUE_CHARS,
      MAX_SEAL_TOTAL_CHARS,
    ]).toEqual([16, 64, 8192, 64 * 1024]);
  });

  it('seals every long string leaf of a login file, within its bounds', () => {
    const [a, b] = [hex(8), hex(8)];
    expect(sealValuesOf(JSON.stringify({ k: a, n: { deep: [b, 'short'] } }))?.sort()).toEqual(
      [a, b].sort(),
    );
    expect(sealValuesOf(` ${a} \n`)).toEqual([a]);
    // Each case breaks exactly one bound.
    const small = { minChars: 2, maxValues: 2, maxValueChars: 6, maxTotalChars: 10 };
    expect(sealValuesOf(JSON.stringify(['abcd', 'efghij']), small)?.sort()).toEqual([
      'abcd',
      'efghij',
    ]);
    for (const [what, content] of [
      ['nothing long enough', JSON.stringify(['a'])],
      ['too many values', JSON.stringify(['ab', 'cd', 'ef'])],
      ['one value too long', JSON.stringify(['abcdefg'])],
      ['too much in total', JSON.stringify(['abcdef', 'ghijkl'])],
    ] as const) {
      expect(sealValuesOf(content, small), what).toBeNull();
    }
  });

  it('round trips the seal read and refuses a path that leaves the auth home', () => {
    const f = runFrame() as Record<string, any>;
    f.authMounts = [{ source: 'auth-vol', target: '/home/node/.codex' }];
    f.leaseSealRead = { file: 'auth.json', name: 'seal-read' };
    const r = parseRunFrameLine(encodeRunFrame(f as never));
    expect(r.ok && r.frame.leaseSealRead).toEqual(f.leaseSealRead);
    for (const file of [
      '',
      '/auth.json',
      '../auth.json',
      'a/../b',
      'a/..',
      '.',
      'a//b',
      'a\0b',
      5,
    ]) {
      f.leaseSealRead = { file, name: 'seal-read' };
      expect(code(f)).toBe('frame_invalid');
    }
    for (const bad of [{ file: 'auth.json' }, { file: 'auth.json', name: 'cli-one' }, 'x', []]) {
      f.leaseSealRead = bad;
      expect(code(f)).toBe('frame_invalid');
    }
    f.leaseSealRead = { file: 'auth.json', name: 'seal-read' };
    delete f.authMounts;
    expect(code(f)).toBe('frame_invalid');
  });

  it('refuses an unknown key at every level', () => {
    const paths: string[][] = [
      [],
      ['names'],
      ['limits'],
      ['resources'],
      ['resources', 'wrappers'],
      ['resources', 'networks'],
      ['resources', 'caps'],
      ['resources', 'owned'],
    ];
    for (const p of paths) {
      const f = runFrame();
      let o: any = f;
      for (const k of p) o = o[k];
      o.extra = 1;
      expect(code(f), p.join('.') || 'top').toBe('frame_invalid');
    }
  });

  it('refuses a wrong kind, a missing key, and non-objects', () => {
    expect(code({ ...runFrame(), kind: CHILD_RESULT_KIND })).toBe('frame_invalid');
    const f = runFrame();
    delete f.limits;
    expect(code(f)).toBe('frame_invalid');
    for (const t of ['', 'not json', '[]', 'null', '5', '"s"']) {
      const r = parseRunFrameLine(t);
      expect(r.ok ? undefined : r.code, t).toBe('frame_invalid');
    }
  });

  it('checks spec and image', () => {
    for (const spec of [[], null, 'x', 4]) {
      const f = runFrame();
      f.spec = spec;
      expect(code(f)).toBe('frame_invalid');
    }
    for (const image of ['sha256:abc', `sha256:${id64().toUpperCase()}`, `x${id64()}`, 7]) {
      const f = runFrame();
      f.image = image;
      expect(code(f)).toBe('frame_invalid');
    }
  });

  it('checks names: pattern, bounds and distinctness', () => {
    const t = (cli: string, helpers: string[]): string | undefined => {
      const f = runFrame();
      f.names = { cli, helpers };
      return code(f);
    };
    expect(t('a', ['b'])).toBeUndefined();
    expect(t('a', ['a'])).toBe('frame_invalid');
    expect(t('a', ['b', 'b'])).toBe('frame_invalid');
    expect(t('-a', [])).toBe('frame_invalid');
    expect(t('', [])).toBe('frame_invalid');
    expect(t('a/b', [])).toBe('frame_invalid');
    expect(t('a'.repeat(128), [])).toBeUndefined();
    expect(t('a'.repeat(129), [])).toBe('frame_invalid');
    const helpers = (n: number): string[] => Array.from({ length: n }, (_, i) => `h${i}`);
    expect(t('a', helpers(16))).toBeUndefined();
    expect(t('a', helpers(17))).toBe('frame_invalid');
  });

  it('bounds helper names at an injected limit and pins the default', () => {
    expect(MAX_RUN_HELPER_NAMES).toBe(16);
    const f = runFrame();
    f.names = { cli: 'a', helpers: ['h0', 'h1', 'h2'] };
    expect(parseRunFrameLine(line(f), MAX_RUN_FRAME_BYTES, 3).ok).toBe(true);
    expect(parseRunFrameLine(line(f), MAX_RUN_FRAME_BYTES, 2)).toEqual({
      ok: false,
      code: 'frame_invalid',
    });
  });

  it('checks limits at their edges', () => {
    const t = (limits: unknown): string | undefined => {
      const f = runFrame();
      f.limits = limits;
      return code(f);
    };
    expect(t({ timeoutMs: 1, maxRawBytes: 0 })).toBeUndefined();
    expect(t({ timeoutMs: 86_400_000, maxRawBytes: 268_435_456 })).toBeUndefined();
    expect(t({ timeoutMs: 0, maxRawBytes: 0 })).toBe('frame_invalid');
    expect(t({ timeoutMs: 86_400_001, maxRawBytes: 0 })).toBe('frame_invalid');
    expect(t({ timeoutMs: 1, maxRawBytes: -1 })).toBe('frame_invalid');
    expect(t({ timeoutMs: 1, maxRawBytes: 268_435_457 })).toBe('frame_invalid');
    expect(t({ timeoutMs: 1.5, maxRawBytes: 0 })).toBe('frame_invalid');
    expect(t({ timeoutMs: '1', maxRawBytes: 0 })).toBe('frame_invalid');
  });

  it('checks resources at their edges', () => {
    const t = (mut: (r: Record<string, any>) => void): string | undefined => {
      const f = runFrame();
      mut(f.resources);
      return code(f);
    };
    const labels = (n: number): Record<string, string> =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`l${i}`, 'v']));
    expect(t((r) => (r.labels = labels(16)))).toBeUndefined();
    expect(t((r) => (r.labels = labels(17)))).toBe('frame_invalid');
    expect(t((r) => (r.labels = { 'Bad Key': 'v' }))).toBe('frame_invalid');
    expect(t((r) => (r.labels = { '': 'v' }))).toBe('frame_invalid');
    expect(t((r) => (r.labels = { k: 'x'.repeat(256) }))).toBeUndefined();
    expect(t((r) => (r.labels = { k: 'x'.repeat(257) }))).toBe('frame_invalid');
    expect(t((r) => (r.labels = { k: 'a\0' }))).toBe('frame_invalid');
    expect(t((r) => (r.labels = { k: '' }))).toBeUndefined();
    expect(t((r) => (r.npmCacheVolume = 'x'.repeat(512)))).toBeUndefined();
    expect(t((r) => (r.npmCacheVolume = 'x'.repeat(513)))).toBe('frame_invalid');
    expect(t((r) => (r.npmCacheVolume = ''))).toBe('frame_invalid');
    expect(t((r) => (r.wrappers.volume = 'a\0'))).toBe('frame_invalid');
    expect(t((r) => (r.networks = {}))).toBeUndefined();
    expect(t((r) => (r.networks = { sandbox: '' }))).toBe('frame_invalid');
    expect(t((r) => (r.caps.memoryMb = 0))).toBe('frame_invalid');
    expect(t((r) => (r.caps.pidsLimit = -1))).toBe('frame_invalid');
    expect(t((r) => (r.caps.memoryMb = 1.5))).toBe('frame_invalid');
    expect(t((r) => (r.tmpfsBytes = 0))).toBe('frame_invalid');
    expect(t((r) => (r.tmpfsBytes = Number.MAX_SAFE_INTEGER))).toBeUndefined();
    expect(t((r) => (r.caps.cpus = 1024))).toBeUndefined();
    expect(t((r) => (r.caps.cpus = 1025))).toBe('frame_invalid');
    expect(t((r) => (r.caps.cpus = 0))).toBe('frame_invalid');
    expect(t((r) => (r.caps.cpus = '1'))).toBe('frame_invalid');
    const arr = (n: number): string[] => Array.from({ length: n }, (_, i) => `a${i}`);
    expect(t((r) => (r.owned.volumes = arr(64)))).toBeUndefined();
    expect(t((r) => (r.owned.volumes = arr(65)))).toBe('frame_invalid');
    expect(t((r) => (r.owned.bindRoots = [5]))).toBe('frame_invalid');
  });

  it('never echoes the frame text', () => {
    const marker = randomBytes(16).toString('hex');
    const f = runFrame();
    f.leaseEnv = { A_TOKEN: marker };
    f.limits.timeoutMs = 0;
    const r = parseRunFrameLine(line(f));
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(marker);
    let err: unknown;
    try {
      encodeRunFrame(f as never);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(FrameCodecError);
    const e = err as FrameCodecError;
    expect(e.message).toBe(e.code);
    expect(e.message).not.toContain(marker);
    for (const k of Object.getOwnPropertyNames(e)) {
      expect(String((e as any)[k])).not.toContain(marker);
    }
    const broken = `{"leaseEnv":{"A_TOKEN":"${marker}"`;
    const b = parseRunFrameLine(broken);
    expect(b).toEqual({ ok: false, code: 'frame_invalid' });
    const poisoned = runFrame();
    poisoned.leaseEnv = { NODE_OPTIONS: marker };
    expect(JSON.stringify(parseRunFrameLine(line(poisoned)))).not.toContain(marker);
  });

  it('pins and enforces the size cap', () => {
    expect(MAX_RUN_FRAME_BYTES).toBe(1_048_576);
    expect(MAX_RESULT_FRAME_BYTES).toBe(65_536);
    const text = line(runFrame());
    const size = Buffer.byteLength(text);
    expect(parseRunFrameLine(text, size).ok).toBe(true);
    const r = parseRunFrameLine(text, size - 1);
    expect(r).toEqual({ ok: false, code: 'frame_too_large' });
    expect(parseRunFrameLine('x'.repeat(600), 512)).toEqual({ ok: false, code: 'frame_too_large' });
    expect(() => encodeRunFrame(runFrame() as never, size - 1)).toThrow(
      expect.objectContaining({ code: 'frame_too_large' }),
    );
    expect(encodeRunFrame(runFrame() as never, size + 100).length).toBeLessThanOrEqual(size + 100);
  });
});

describe('result frame codec', () => {
  it('accepts executed, refused and failed', () => {
    expect(rcode(resultFrame())).toBeUndefined();
    const nullOutcome = resultFrame();
    nullOutcome.outcome.exitCode = null;
    nullOutcome.outcome.termination = null;
    expect(rcode(nullOutcome)).toBeUndefined();
    for (const status of ['refused', 'failed']) {
      const f: Record<string, any> = {
        kind: CHILD_RESULT_KIND,
        status,
        code: 'some_code',
        created: [],
        cleaned: [{ status: 'unknown' }, { status: 'failed' }],
      };
      expect(rcode(f), status).toBeUndefined();
    }
    const round = parseResultFrame(JSON.parse(encodeResultFrame(resultFrame() as never)));
    expect(round.ok).toBe(true);
  });

  it('enforces code iff status is not executed, and outcome iff executed', () => {
    const a = resultFrame();
    a.code = 'x_y';
    expect(rcode(a)).toBe('frame_invalid');
    const b: Record<string, any> = {
      kind: CHILD_RESULT_KIND,
      status: 'failed',
      created: [],
      cleaned: [],
    };
    expect(rcode(b)).toBe('frame_invalid');
    const c = { ...b, code: 'ok_code', outcome: resultFrame().outcome };
    expect(rcode(c)).toBe('frame_invalid');
    const d = resultFrame();
    delete d.outcome;
    expect(rcode(d)).toBe('frame_invalid');
    for (const bad of ['Bad', '1a', 'a-b', '', 'a'.repeat(65)]) {
      expect(rcode({ ...b, code: bad }), bad).toBe('frame_invalid');
    }
    expect(rcode({ ...b, code: 'a'.repeat(64) })).toBeUndefined();
    expect(rcode({ ...b, status: 'weird', code: 'x' })).toBe('frame_invalid');
    expect(() => encodeResultFrame(b as never)).toThrow(FrameCodecError);
  });

  it('refuses unknown keys, bad hex and bad shapes', () => {
    const muts: Array<(f: Record<string, any>) => void> = [
      (f) => (f.extra = 1),
      (f) => (f.outcome.extra = 1),
      (f) => (f.outcome.files.extra = 1),
      (f) => (f.outcome.files.raw.extra = 1),
      (f) => (f.created[0].extra = 1),
      (f) => (f.cleaned[0].extra = 1),
      (f) => (f.outcome.files.raw.sha256 = 'abc'),
      (f) => (f.outcome.files.raw.sha256 = id64().toUpperCase()),
      (f) => (f.outcome.files.raw.bytes = -1),
      (f) => (f.outcome.files.raw.bytes = 1.5),
      (f) => (f.outcome.termination = 'weird'),
      (f) => (f.outcome.exitCode = 1.5),
      (f) => (f.outcome.rawComplete = 'yes'),
      (f) => (f.created[0].id = 'xyz'),
      (f) => (f.created[0].name = '-bad'),
      (f) => (f.cleaned[0].status = 'gone'),
      (f) => delete f.cleaned[0].status,
      (f) => (f.cleaned[0].id = 'xyz'),
      (f) => (f.cleaned[0].installId = 'x'.repeat(129)),
      (f) => (f.cleaned[0].reason = 'x'.repeat(257)),
      (f) => (f.kind = CHILD_RUN_KIND),
    ];
    for (const [i, m] of muts.entries()) {
      const f = resultFrame();
      m(f);
      expect(rcode(f), `mutation ${i}`).toBe('frame_invalid');
    }
    for (const v of [null, [], 'x', 5]) expect(rcode(v)).toBe('frame_invalid');
    const edge = resultFrame();
    edge.cleaned[0].installId = 'x'.repeat(128);
    edge.cleaned[0].reason = 'x'.repeat(256);
    expect(rcode(edge)).toBeUndefined();
  });

  it('bounds created and cleaned at 64', () => {
    const entry = (): { name: string; id: string } => ({ name: 'n', id: id64() });
    const f = resultFrame();
    f.created = Array.from({ length: 64 }, entry);
    f.cleaned = Array.from({ length: 64 }, () => ({ status: 'unknown' }));
    expect(rcode(f)).toBeUndefined();
    f.created.push(entry());
    expect(rcode(f)).toBe('frame_invalid');
    f.created.pop();
    f.cleaned.push({ status: 'unknown' });
    expect(rcode(f)).toBe('frame_invalid');
  });

  it('enforces an injected size cap', () => {
    const f = resultFrame();
    const size = Buffer.byteLength(JSON.stringify(f));
    expect(rcode(f, size)).toBeUndefined();
    expect(rcode(f, size - 1)).toBe('frame_too_large');
  });
});

describe('parseFrameLine', () => {
  it('recognises ready, refused and result and ignores everything else', () => {
    for (const kind of [CHILD_READY_KIND, CHILD_REFUSED_KIND, CHILD_RESULT_KIND]) {
      expect(parseFrameLine(JSON.stringify({ kind }))?.kind).toBe(kind);
    }
    for (const t of [
      JSON.stringify({ kind: CHILD_RUN_KIND }),
      JSON.stringify({ kind: 'other' }),
      '{"level":30,"msg":"hi"}',
      '[{"kind":"haive.benchmark.child.result"}]',
      'plain text',
      '{broken',
    ]) {
      expect(parseFrameLine(t), t).toBeUndefined();
    }
  });
});

describe('constants and scope layout', () => {
  it('pins the names and the secret pattern', () => {
    expect(CHILD_OUT_DIR).toBe('out');
    expect(CHILD_OUTCOME_FILE).toBe('outcome.json');
    expect(CHILD_RAW_FILE).toBe('raw.bin');
    expect(CHILD_REPOS_DIR).toBe('repos');
    expect(CHILD_SECRET_ENV_NAME.source).toBe(SECRET_LIKE_ENV_NAME.source);
    expect(CHILD_SECRET_ENV_NAME.flags).toBe(SECRET_LIKE_ENV_NAME.flags);
    expect(CHILD_ENV_KEYS).toContain('REPO_STORAGE_ROOT');
  });

  it('lays a scope out beside its home', () => {
    expect(scopeLayout('/s/abc/home')).toEqual({
      dir: '/s/abc',
      repos: '/s/abc/repos',
      out: '/s/abc/out',
    });
    expect(scopeLayout('/s/abc/home/')).toEqual({
      dir: '/s/abc',
      repos: '/s/abc/repos',
      out: '/s/abc/out',
    });
    expect(() => scopeLayout('relative/home')).toThrow(RangeError);
    expect(() => scopeLayout('/')).toThrow(RangeError);
  });

  it('accepts only the exact repos path', () => {
    const home = '/s/abc/home';
    expect(isScopeRepoRoot(home, '/s/abc/repos')).toBe(true);
    for (const root of [
      'repos',
      '../repos',
      '/s/abc/repos/',
      '/',
      '/s/abc/other',
      '/s/abc/repos/x',
      '/s/abc/../abc/repos',
      '/s/abc/repos2',
      '',
    ]) {
      expect(isScopeRepoRoot(home, root), root).toBe(false);
    }
    expect(isScopeRepoRoot('relative/home', '/s/abc/repos')).toBe(false);
    expect(isScopeRepoRoot('/', '/repos')).toBe(false);
  });
});

describe('frame codec anchors, bounds and byte sizes', () => {
  const runImageCode = (image: string): string | undefined => {
    const f = runFrame();
    f.image = image;
    return code(f);
  };

  it('anchors the image digest at both ends', () => {
    const d = id64();
    expect(runImageCode(`sha256:${d}`)).toBeUndefined();
    for (const bad of [
      `sha256:${d}x`,
      `sha256:${d}\n`,
      `sha256:${d.slice(1)}`,
      `sha256:${d}0`,
      `xsha256:${d}`,
      ` sha256:${d}`,
    ]) {
      expect(runImageCode(bad), JSON.stringify(bad)).toBe('frame_invalid');
    }
  });

  it('anchors every result hex id at the end', () => {
    const places: Array<[string, (f: Record<string, any>, v: string) => void]> = [
      ['created id', (f, v) => (f.created[0].id = v)],
      ['cleaned id', (f, v) => (f.cleaned[0].id = v)],
      ['outcome sha256', (f, v) => (f.outcome.files.outcome.sha256 = v)],
      ['raw sha256', (f, v) => (f.outcome.files.raw.sha256 = v)],
    ];
    for (const [label, set] of places) {
      const ok = resultFrame();
      set(ok, id64());
      expect(rcode(ok), label).toBeUndefined();
      for (const bad of [`${id64()}x`, `${id64()}0`, `${id64()}\n`]) {
        const f = resultFrame();
        set(f, bad);
        expect(rcode(f), `${label} ${JSON.stringify(bad.slice(64))}`).toBe('frame_invalid');
      }
    }
  });

  it('refuses a label key with upper case', () => {
    for (const key of ['UPPER', 'Mixed.Key']) {
      const f = runFrame();
      f.resources.labels = { [key]: 'v' };
      expect(code(f), key).toBe('frame_invalid');
    }
  });

  it('bounds every resource name at 512', () => {
    const setters: Array<[string, (r: Record<string, any>, v: string) => void]> = [
      ['wrappers.volume', (r, v) => (r.wrappers.volume = v)],
      ['wrappers.workerPath', (r, v) => (r.wrappers.workerPath = v)],
      ['wrappers.sandboxPath', (r, v) => (r.wrappers.sandboxPath = v)],
      ['networks.sandbox', (r, v) => (r.networks.sandbox = v)],
      ['owned.volumes', (r, v) => (r.owned.volumes = [v])],
      ['owned.networks', (r, v) => (r.owned.networks = [v])],
      ['owned.bindRoots', (r, v) => (r.owned.bindRoots = [v])],
    ];
    const t = (set: (r: Record<string, any>, v: string) => void, v: string): string | undefined => {
      const f = runFrame();
      set(f.resources, v);
      return code(f);
    };
    for (const [label, set] of setters) {
      expect(t(set, 'x'.repeat(512)), `${label} 512`).toBeUndefined();
      expect(t(set, 'x'.repeat(513)), `${label} 513`).toBe('frame_invalid');
      expect(t(set, ''), `${label} empty`).toBe('frame_invalid');
    }
  });

  it('measures the run frame cap in bytes, not characters', () => {
    const f = runFrame();
    f.spec = { text: '€'.repeat(200) };
    const text = line(f);
    const bytes = Buffer.byteLength(text);
    expect(text.length).toBeLessThan(bytes);
    expect(parseRunFrameLine(text, text.length)).toEqual({ ok: false, code: 'frame_too_large' });
    expect(parseRunFrameLine(text, bytes).ok).toBe(true);
  });

  it('measures the result frame cap in bytes, not characters', () => {
    const f = resultFrame();
    f.cleaned[0].reason = '€'.repeat(256);
    const parsed = parseResultFrame(f);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const text = JSON.stringify(parsed.frame);
    const bytes = Buffer.byteLength(text);
    expect(text.length).toBeLessThan(bytes);
    expect(rcode(f, text.length)).toBe('frame_too_large');
    expect(rcode(f, bytes)).toBeUndefined();
  });
});

describe('run frame mounts', () => {
  const withMounts = (): Record<string, any> => ({
    ...runFrame(),
    repo: { source: '/scope/repos/replay-1', target: '/workspace' },
    authMounts: [{ source: 'bench_x_authhome', target: '/home/node/.claude' }],
  });

  it('round trips a repo and auth mounts', () => {
    const f = withMounts();
    const r = parseRunFrameLine(encodeRunFrame(f as never));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.frame.repo).toEqual(f.repo);
      expect(r.frame.authMounts).toEqual(f.authMounts);
    }
    const none = parseRunFrameLine(encodeRunFrame(runFrame() as never));
    expect(none.ok && none.frame.repo === undefined && none.frame.authMounts === undefined).toBe(
      true,
    );
  });

  const mutations: Array<[string, (f: Record<string, any>) => void]> = [
    ['unknown key on the repo', (f) => void (f.repo.kind = 'auth')],
    ['readOnly on the repo', (f) => void (f.repo.readOnly = true)],
    ['unknown key on an auth mount', (f) => void (f.authMounts[0].extra = 1)],
    ['kind on an auth mount', (f) => void (f.authMounts[0].kind = 'auth')],
    ['readOnly on an auth mount', (f) => void (f.authMounts[0].readOnly = false)],
    ['relative repo source', (f) => void (f.repo.source = 'scope/repos/x')],
    ['repo source with ..', (f) => void (f.repo.source = '/scope/../etc')],
    ['repo source with a comma', (f) => void (f.repo.source = '/scope/a,b')],
    ['repo source with a colon', (f) => void (f.repo.source = '/scope/a:b')],
    ['repo source with NUL', (f) => void (f.repo.source = '/scope/a\0b')],
    ['repo source too long', (f) => void (f.repo.source = `/${'a'.repeat(512)}`)],
    ['relative repo target', (f) => void (f.repo.target = 'workspace')],
    ['repo target with ..', (f) => void (f.repo.target = '/a/../b')],
    ['repo target with a comma', (f) => void (f.repo.target = '/a,b')],
    ['repo target with a colon', (f) => void (f.repo.target = '/a:b')],
    ['repo target too long', (f) => void (f.repo.target = `/${'a'.repeat(256)}`)],
    ['auth source as a path', (f) => void (f.authMounts[0].source = '/var/lib/x')],
    ['auth source with a slash', (f) => void (f.authMounts[0].source = 'a/b')],
    ['auth source with a comma', (f) => void (f.authMounts[0].source = 'a,b')],
    ['auth source empty', (f) => void (f.authMounts[0].source = '')],
    ['auth target relative', (f) => void (f.authMounts[0].target = 'home')],
    ['auth target with ..', (f) => void (f.authMounts[0].target = '/home/../x')],
    ['auth target with a colon', (f) => void (f.authMounts[0].target = '/home:x')],
    ['auth target with a comma', (f) => void (f.authMounts[0].target = '/home,x')],
    [
      'five auth mounts',
      (f) =>
        void (f.authMounts = Array.from({ length: 5 }, (_, i) => ({
          source: `vol${i}`,
          target: `/t${i}`,
        }))),
    ],
    ['auth mounts not a list', (f) => void (f.authMounts = { source: 'v', target: '/t' })],
    ['repo missing target', (f) => void delete f.repo.target],
  ];
  it.each(mutations)('refuses %s as frame_invalid', (_n, mutate) => {
    const f = withMounts();
    mutate(f);
    expect(code(f)).toBe('frame_invalid');
    expect(() => encodeRunFrame(f as never)).toThrow(FrameCodecError);
  });

  it('accepts four auth mounts and leaves a non-workdir repo target to the executor', () => {
    const f = withMounts();
    f.authMounts = Array.from({ length: 4 }, (_, i) => ({ source: `vol${i}`, target: `/t${i}` }));
    f.repo.target = '/somewhere/else';
    expect(code(f)).toBeUndefined();
  });
});
