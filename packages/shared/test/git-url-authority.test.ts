import { randomBytes } from 'node:crypto';
import { normalizeStepFormValues } from '../src/schemas/step-form-values.js';
import { expect, it } from 'vitest';
import {
  credentialFitsGitRemote,
  gitCredentialTarget,
  gitRemoteUrlSchema,
  isAllowedGitRemoteUrl,
  isAllowedGitTransportUrl,
  redactEditableGitUrl,
  redactGitText,
  redactGitUrl,
} from '../src/schemas/git-url.js';

it.each([
  'http://public.test\\@127.0.0.1:1/r.git',
  'https://git\thub.com/r.git',
  'https://git\nhub.com/r.git',
  'https://git\rhub.com/r.git',
  'https://github.com\u007f/r.git',
  'https://user name@github.com/r.git',
  'https://%67ithub.com/r.git',
  'http://127.1/r.git',
  'ssh://git\\@public.test/r.git',
])('refuses raw authorities that disagree with transport parsing: case %#', (remote) => {
  expect(isAllowedGitRemoteUrl(remote)).toBe(false);
  expect(gitRemoteUrlSchema.safeParse(remote).success).toBe(false);
  expect(gitCredentialTarget(remote)).toBeNull();
});

it('does not bind credentials through an ambiguous authority', () => {
  expect(
    credentialFitsGitRemote({ host: 'github.com' }, 'https://github.com\\@evil.example/x'),
  ).toBe(false);
});

it.each([
  'https://USER:password@GitHub.COM:443/a=b/r.git',
  'ssh://git@EXAMPLE.test:2222/r.git',
  'https://[2606:4700:4700::1111]:443/r.git',
])('keeps ordinary authority spelling valid: %s', (remote) => {
  expect(isAllowedGitRemoteUrl(remote)).toBe(true);
  expect(gitRemoteUrlSchema.safeParse(remote).success).toBe(true);
});

it.each([
  '\x01http://h/r',
  ' http://h/r',
  'http://h/r with-space',
  'http://h/r\tpath',
  'http://h/r\x7f',
  'git@h.test:r with-space',
  'https://h/r\u00a0path',
])('refuses controls or whitespace anywhere in a remote: case %#', (remote) => {
  expect(isAllowedGitRemoteUrl(remote)).toBe(false);
});

it.each(['invalid', 'numeric', 'empty'])(
  'withholds slash-split passwords with a %s port prefix',
  (kind) => {
    const user = 'x' + randomBytes(8).toString('hex');
    const prefix =
      kind === 'numeric'
        ? randomBytes(2).readUInt16BE()
        : kind === 'empty'
          ? ''
          : 'x' + randomBytes(4).toString('hex');
    const suffix = randomBytes(8).toString('hex');
    const remote = `https://${user}:${prefix}/${suffix}@example.test/repo`;
    expect(isAllowedGitTransportUrl(remote)).toBe(kind !== 'invalid');
    expect(isAllowedGitRemoteUrl(remote)).toBe(false);
    const parsed = gitRemoteUrlSchema.safeParse(remote);
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues[0]?.message).toMatch(/percent-encode/i);
    expect.soft(redactGitUrl(remote) === 'https: [withheld]').toBe(true);
    expect.soft(redactEditableGitUrl(remote) === 'https: [withheld]').toBe(true);
    expect
      .soft(
        redactGitText(`failed '${remote}' then retry`) === "failed 'https: [withheld]' then retry",
      )
      .toBe(true);
  },
);

it('keeps a slash-split token usable only for stored transport', () => {
  const name = 'x' + randomBytes(8).toString('hex');
  const tail = randomBytes(8).toString('hex');
  const remote = `https://${name}/${tail}@example.test/repo`;
  expect(isAllowedGitTransportUrl(remote)).toBe(true);
  expect(gitRemoteUrlSchema.safeParse(remote).success).toBe(false);
  expect(redactGitUrl(remote) === 'https: [withheld]').toBe(true);
  expect(redactEditableGitUrl(remote) === 'https: [withheld]').toBe(true);
});

it.each([
  'user:A@B/C@example.test/repo',
  'user:A@B#/C@example.test/repo',
  'user:12/A?B@example.test/repo',
  'user:12/A#B@example.test/repo',
  'A/B?C@example.test/repo',
  'A/B#C@example.test/repo',
  '/A/B@example.test/repo',
  'user:pass@host.test/A@v2',
  'user@host/A@v2',
  'user.test:A/B@host',
])('withholds the whole ambiguous address and refuses the write, case %#', (shape) => {
  const raw = 'https://' + shape.replace(/[ABC]/g, () => 'x' + randomBytes(8).toString('hex'));
  expect.soft(isAllowedGitRemoteUrl(raw)).toBe(false);
  const parsed = gitRemoteUrlSchema.safeParse(raw);
  expect
    .soft(!parsed.success && /percent-encode/i.test(parsed.error.issues[0]!.message))
    .toBe(true);
  expect.soft(redactGitUrl(raw) === 'https: [withheld]').toBe(true);
  expect.soft(redactEditableGitUrl(raw) === 'https: [withheld]').toBe(true);
  expect
    .soft(redactGitText(`failed '${raw}' retry`) === "failed 'https: [withheld]' retry")
    .toBe(true);
});

it.each([
  'https://my_git.corp.local/a@b',
  'https://example.test/org/repo@v2',
  'https://example.test/@scope/repo',
  'http://127.0.0.1:3000/hooks/a@ref',
  'http://localhost:3000/@scope',
  'https://[::1]:8443/hooks/a@b',
  'https://example.test:/org@team',
])('keeps the plain host and path visible for %s', (url) => {
  expect(isAllowedGitRemoteUrl(url)).toBe(true);
  expect(gitRemoteUrlSchema.parse(url)).toBe(url);
  expect(redactEditableGitUrl(url)).toBe(url);
  expect(redactGitUrl(url)).toBe(new URL(url).href);
  expect(redactGitText(`failed '${url}'`)).toBe(`failed '${new URL(url).href}'`);
});

it.each([
  ['https://user@host.example/org/repo@v2', 'https://host.example/org/repo@v2'],
  ['ssh://git@host.example/org/repo@v2', 'ssh://git@host.example/org/repo@v2'],
  ['ssh://git@[::1]:2222/a@b', 'ssh://git@[::1]:2222/a@b'],
])('keeps a path @ after a login and plain host, case %#', (url, saved) => {
  expect(isAllowedGitRemoteUrl(url)).toBe(true);
  expect(gitRemoteUrlSchema.parse(url)).toBe(saved);
  expect(redactEditableGitUrl(url)).toBe(saved);
  const display = saved.replace('git@', '');
  expect(redactGitUrl(url)).toBe(display);
  expect(redactGitText(url)).toBe(display);
});

it('keeps prose after an SSH login with a plain host', () => {
  expect(redactGitText('ssh://git@host.example owner@corp.test')).toBe(
    'ssh://host.example owner@corp.test',
  );
});

it.each([' ', '\t', ' #', '? '])('withholds split diagnostic tokens, case %#', (gap) => {
  const left = 'x' + randomBytes(8).toString('hex');
  const right = randomBytes(8).toString('hex');
  const raw = `https://${left}${gap}${right}@example.test/repo`;
  expect(redactGitText(`failed ${raw} then retry`) === 'failed https: [withheld] then retry').toBe(
    true,
  );
});

it.each([
  'git://example.test/a@b',
  'git://token/a@b',
  'file:///path@host',
  'https://user name/x@host',
  'https://127.1/a@b',
  'https://[bad]/a@host',
  'https://user:99999/a@host',
])('keeps the transport refusal for %s', (remoteUrl) => {
  const parsed = gitRemoteUrlSchema.safeParse(remoteUrl);
  expect(!parsed.success && parsed.error.issues[0]!.message).toMatch(/must be an https/);
  expect(normalizeStepFormValues('11a-gate-4-push', { remoteUrl })).toEqual({
    success: false,
    issues: ['remoteUrl: must be a supported Git remote URL'],
  });
});

it.each(['user:A@B/C@host', 'user:12/A?B@host', 'A/B#C@host'])(
  'keeps stored transport for ambiguous case %#',
  (shape) => {
    const url = 'https://' + shape.replace(/[ABC]/g, () => 'x' + randomBytes(8).toString('hex'));
    expect(isAllowedGitTransportUrl(url)).toBe(true);
    const transport = shape.startsWith('user:A@')
      ? 'https://' + url.split('@').slice(1).join('@')
      : url;
    expect(redactGitUrl(url, true) === transport).toBe(true);
    const result = normalizeStepFormValues('11a-gate-4-push', { remoteUrl: url });
    expect(!result.success && result.issues[0]).toMatch(/percent-encode/i);
  },
);

it.each(['ssh://git@host/a@b', 'http://gitea:3000/org/repo@v2'])(
  'explains how to encode a path @ for case %#',
  (remoteUrl) => {
    const parsed = gitRemoteUrlSchema.safeParse(remoteUrl);
    expect(!parsed.success && parsed.error.issues[0]?.message).toContain('%40');
    const gate = normalizeStepFormValues('11a-gate-4-push', { remoteUrl });
    expect(!gate.success && gate.issues[0]).toContain('%40');
    const encoded = remoteUrl.replace(/@([^@]+)$/, '%40$1');
    expect(gitRemoteUrlSchema.parse(encoded)).toBe(encoded);
  },
);

it.each(['numeric', 'empty'])(
  'withholds a dotted name with port type %s and a host in the path',
  (kind) => {
    const name = 'x' + randomBytes(8).toString('hex') + '.test';
    const port = kind === 'numeric' ? randomBytes(2).readUInt16BE() : '';
    const part = randomBytes(8).toString('hex');
    for (const host of [
      'example.test',
      'LOCALHOST',
      'sub.example.test:443',
      '10.0.0.1',
      '[2001:db8::1]',
      '2x.png',
      'example.a2.',
    ]) {
      const url = `https://${name}:${port}/org/${part}@${host}/repo`;
      expect(isAllowedGitTransportUrl(url)).toBe(true);
      expect(redactGitUrl(url, true) === url).toBe(true);
      expect.soft(isAllowedGitRemoteUrl(url)).toBe(false);
      for (const redact of [redactGitUrl, redactEditableGitUrl, redactGitText]) {
        expect.soft(redact(url) === 'https: [withheld]').toBe(true);
      }
    }
  },
);

it.each([
  'https://receiver.test/hooks/a@example.test',
  'https://example.test:8443/org/repo@ref',
  'https://example.test:8443/org/repo@gitserver',
  'https://example.test:8443/org/repo@localhost-dev',
  'https://example.test/org/repo?contact=a@example.test',
  'https://example.test:8443/org/repo@v1.2.3',
  'https://example.test:8443/org/react@18.2.0/index.js',
  'https://example.test:8443/org/repo@300.1.2.3',
  'https://example.test:8443/org/repo@[bad]',
])('keeps an ordinary path or suffix visible, case %#', (url) => {
  expect(isAllowedGitRemoteUrl(url)).toBe(true);
  for (const redact of [redactGitUrl, redactEditableGitUrl, redactGitText]) {
    expect(redact(url)).toBe(url.split('?')[0]);
  }
});

it.each(['10.0.0.1.', '0x7f.0.0.1'])('withholds an IPv4 spelling after a port, case %#', (host) => {
  const part = randomBytes(8).toString('hex');
  for (const separator of ['/', '/repo?', '/repo#']) {
    const url = `https://example.test:8443${separator}${part}@${host}/repo`;
    expect(isAllowedGitTransportUrl(url)).toBe(true);
    expect.soft(isAllowedGitRemoteUrl(url)).toBe(false);
    for (const redact of [redactGitUrl, redactEditableGitUrl, redactGitText]) {
      expect.soft(redact(url) === 'https: [withheld]').toBe(true);
    }
  }
});

it.each(['logo@2x.png', 'repo@1.0.0-rc', '@1.0.0-rc', 'next@15.1.0_react@19.0.0/index.js'])(
  'keeps an ordinary file or version after a port, case %#',
  (path) => {
    const url = 'https://example.test:8443/org/' + path;
    expect.soft(isAllowedGitRemoteUrl(url)).toBe(true);
    for (const redact of [redactGitUrl, redactEditableGitUrl, redactGitText]) {
      expect.soft(redact(url)).toBe(url);
    }
    expect(isAllowedGitRemoteUrl(url + '/part@host.test/repo')).toBe(false);
    expect(isAllowedGitRemoteUrl(url + '?contact=a@host.test')).toBe(false);
  },
);

it.each(['?', '#'])('withholds a second host after a port, path and %s', (separator) => {
  const name = 'x' + randomBytes(8).toString('hex') + '.test';
  const part = randomBytes(8).toString('hex');
  for (const port of [randomBytes(2).readUInt16BE(), '']) {
    for (const host of ['host.test', 'localhost', '10.0.0.1', '[2001:db8::1]']) {
      const url = `https://${name}:${port}/${part}${separator}contact=a@${host}/repo`;
      expect(redactGitUrl(url, true) === url).toBe(true);
      expect.soft(isAllowedGitRemoteUrl(url)).toBe(false);
      for (const redact of [redactGitUrl, redactEditableGitUrl, redactGitText]) {
        expect.soft(redact(url) === 'https: [withheld]').toBe(true);
      }
    }
  }
});

it('withholds a hook with an explicit port and a dotted name in its path', () => {
  const url = 'http://127.0.0.1:3000/hooks/a@example.test';
  expect(isAllowedGitTransportUrl(url)).toBe(true);
  expect(redactGitUrl(url)).toBe('http: [withheld]');
});

it.each(['?', '#', '/repo?', '/repo#', ':part/'])(
  'omits path advice for other encoding refusals, case %#',
  (separator) => {
    const prefix = 'x' + randomBytes(8).toString('hex');
    const suffix = randomBytes(8).toString('hex');
    const gap = separator.replace('part', 'x' + randomBytes(8).toString('hex'));
    const remoteUrl = `https://${prefix}${gap}${suffix}@example.test/repo`;
    const parsed = gitRemoteUrlSchema.safeParse(remoteUrl);
    const gate = normalizeStepFormValues('11a-gate-4-push', { remoteUrl });
    for (const reason of [
      !parsed.success && parsed.error.issues[0]?.message,
      !gate.success && gate.issues[0],
    ]) {
      expect(reason).toMatch(/percent-encode/i);
      expect.soft(reason).not.toContain('%40');
    }
  },
);
