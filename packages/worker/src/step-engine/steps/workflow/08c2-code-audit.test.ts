import { describe, it, expect, vi } from 'vitest';
import { preReportGate } from '../_pre-report-gate.js';
import { codeAuditStep, parseCodeAuditReport } from './08c2-code-audit.js';

describe('08c2 change-set guard', () => {
  const detect = (implementationFiles: unknown) => ({
    spec: 'the spec',
    implementationFiles,
  });

  it.each([
    ['prose only', 'Everything looks good.', true],
    ['quoted JSON', '```json\n{"name":"example"}\n```', true],
    ['cut before the first finding', '{"findings":[', true],
    ['repaired empty report after a clean draft', '{"findings":[]}\n{"findings":[],}', true],
    ['string findings', '{"findings":["src/a.ts drops the row"]}', true],
    ['missing issue', '{"findings":[{"path":"src/a.ts"}]}', true],
    ['blank issue', '{"findings":[{"issue":"   "}]}', true],
    ['non-text issue', '{"findings":[{"issue":42}]}', true],
    ['unusable report after a clean draft', '{"findings":[]}\n{"findings":[null]}', true],
    ['non-list findings', '{"findings":"unreadable"}', true],
    ['non-list findings after a clean draft', '{"findings":[]}\n{"findings":"unreadable"}', true],
    ['object findings after a clean draft', '{"findings":[]}\n{"findings":{"issue":"x"}}', true],
    ['empty report', '{"findings":[]}', false],
    ['bypass', codeAuditStep.llm!.bypassStub!({} as never), false],
  ] as const)('audit readability for %s', async (_case, llmOutput, incomplete) => {
    const insert = vi.fn();
    const output = await codeAuditStep.apply(
      { round: 0, db: { insert } } as never,
      {
        detected: detect({ files: ['src/a.ts'], total: 1, truncated: false, scanError: null }),
        llmOutput,
      } as never,
    );
    expect(insert).not.toHaveBeenCalled();
    expect(output).toEqual({
      audited: true,
      ...(incomplete ? { incomplete: true } : {}),
      findings: [],
      coverage: { listed: 1, total: 1, truncated: false },
    });
  });

  it('records recovered findings and marks a cut audit after a clean draft incomplete', async () => {
    const values = vi.fn(() => ({ onConflictDoNothing: vi.fn() }));
    const output = await codeAuditStep.apply(
      { round: 0, db: { insert: () => ({ values }) } } as never,
      {
        detected: detect({ files: ['a.ts'], total: 1, truncated: false, scanError: null }),
        llmOutput: '{"findings":[]}\n{"findings":[{"path":"a.ts","issue":"x"',
      } as never,
    );
    const finding = { path: 'a.ts', issue: 'x' };
    expect(output).toMatchObject({ incomplete: true, findings: [finding] });
    expect(values).toHaveBeenCalledWith([expect.objectContaining(finding)]);
  });

  it('keeps a finding recovered from a cut audit reply', () => {
    expect(parseCodeAuditReport('{"findings":[{"issue":"drops the row"}')).toMatchObject([
      { issue: 'drops the row' },
    ]);
  });

  it('refuses to build the audit prompt when no changed file is known', () => {
    // The auditor's prompt used to fall back to "determine the recently-changed files from
    // the workspace and read each in full". It cannot: git is masked inside the sandbox
    // (worktreeGitfileMask), so the only thing it can read is the whole project — which is
    // the repo-wide audit the changed-file list exists to prevent. Guarded in buildPrompt
    // rather than detect() so a replayed detect_output is covered too.
    expect(() =>
      codeAuditStep.llm!.buildPrompt!({
        detected: detect({ files: [], total: 0, truncated: false, scanError: null }),
      } as never),
    ).toThrow(/08c2-code-audit has no changed files to review/);
  });

  it('names the failed scan rather than blaming the implementation', () => {
    // A broken worktree and an implementation that wrote nothing are different facts, and
    // the message is what a human acts on.
    expect(() =>
      codeAuditStep.llm!.buildPrompt!({
        detected: detect({
          files: [],
          total: 0,
          truncated: false,
          scanError: 'fatal: not a git repository',
        }),
      } as never),
    ).toThrow(/the worktree scan failed \(git: fatal: not a git repository\)/);
  });

  it('tells the auditor the list may lack files of the change when the scan of it failed', () => {
    const prompt = (scanError: string | null) =>
      codeAuditStep.llm!.buildPrompt!({
        detected: detect({ files: ['src/a.ts'], total: 1, truncated: false, scanError }),
      } as never);

    expect(prompt('git failed')).toContain('COVERAGE: the change could not be read in full');
    expect(prompt('git failed')).toContain('do NOT report a clean result');
    expect(prompt(null)).not.toContain('could not be read in full');
  });

  it('stores the failed scan on the coverage the gate reads, and leaves the flag off where it ran', async () => {
    const run = (scanError: string | null) =>
      codeAuditStep.apply(
        {} as never,
        {
          detected: detect({ files: ['src/a.ts'], total: 1, truncated: false, scanError }),
          llmOutput: '```json\n{"findings":[]}\n```',
        } as never,
      );

    expect((await run('git failed')).coverage).toEqual({
      listed: 1,
      total: 1,
      truncated: false,
      scanFailed: true,
    });
    expect((await run(null)).coverage).toEqual({ listed: 1, total: 1, truncated: false });
  });

  it('builds the prompt with the changed files listed when there is a change set', () => {
    const prompt = codeAuditStep.llm!.buildPrompt!({
      detected: detect({ files: ['src/a.ts'], total: 1, truncated: false, scanError: null }),
    } as never);
    expect(prompt).toContain('Changed files to review (read each in full):\n- src/a.ts');
    expect(prompt).not.toContain('Do NOT try to work out what changed');
  });
});

describe('pre-report gate: 08c2', () => {
  const SEVERITY =
    'Defend the chosen severity: reserve critical/high for a defect that would break behaviour, lose data or expose a vulnerability; a real finding that leaves the code working is medium or low.';
  const GATE = preReportGate({
    severity: SEVERITY,
    outOfScope: 'Report a valid out-of-scope observation under `## INSIGHTS`, never in `findings`.',
  });

  it('ends the audit prompt with the gate, once', () => {
    const prompt = codeAuditStep.llm!.buildPrompt!({
      detected: {
        spec: 'the spec',
        implementationFiles: { files: ['src/a.ts'], total: 1, truncated: false, scanError: null },
      },
    } as never);
    expect(prompt.split(GATE)).toHaveLength(2);
    expect(prompt.endsWith(GATE)).toBe(true);
    expect(SEVERITY).not.toMatch(/block/i);
  });
});
