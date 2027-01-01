import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { runBenchCommand } from '../src/benchmark/bench-commands.js';
import { main } from '../src/benchmark/cli.js';
import { reportFixture } from './support/benchmark-report-fixture.js';
import { tempDir, removeTempDirs } from './support/benchmark-bench-support.js';

afterEach(removeTempDirs);
describe('bench report', () => {
  it.each(
    [[], ['--spec'], ['--spec', 'x', '--json', '--json'], ['--spec', 'x', '--unknown']].map(
      (args) => ({ args }),
    ),
  )('rejects invalid arguments before opening anything: $args', async ({ args }) => {
    const openStore = vi.fn();
    const stderr = vi.fn();
    expect(await runBenchCommand(['report', ...args], { openStore, stderr, stdout: vi.fn() })).toBe(
      2,
    );
    expect(openStore).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalled();
  });
  it.each([
    { json: false, axis: 'effort' },
    { json: true, axis: 'effort' },
    { json: false, axis: 'model' },
    { json: true, axis: 'model' },
  ] as const)(
    'renders $axis text/json ($json) using only one store snapshot',
    async ({ json, axis }) => {
      const f = reportFixture();
      f.spec.axis = axis;
      const root = tempDir();
      const file = path.join(root, 'report.json');
      writeFileSync(file, JSON.stringify(f.spec));
      const readReportSnapshot = vi.fn(async () => f.snapshot);
      const close = vi.fn(async () => {});
      const openStore = vi.fn(async () => ({ store: { readReportSnapshot }, close }));
      const forbidden = {
        openRunRuntime: vi.fn(),
        readSecret: vi.fn(),
        loadReplay: vi.fn(),
        recoverResources: vi.fn(),
        runtimePins: { docker: vi.fn() },
      };
      const lines: string[] = [];
      expect(
        await runBenchCommand(['report', '--spec', file, ...(json ? ['--json'] : [])], {
          ...forbidden,
          openStore: openStore as any,
          stdout: (line) => lines.push(line),
        }),
      ).toBe(0);
      expect(openStore).toHaveBeenCalledTimes(1);
      expect(readReportSnapshot).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      for (const fn of [
        forbidden.openRunRuntime,
        forbidden.readSecret,
        forbidden.loadReplay,
        forbidden.recoverResources,
        forbidden.runtimePins.docker,
      ])
        expect(fn).not.toHaveBeenCalled();
      if (json) {
        const result = JSON.parse(lines.join('\n'));
        expect(result.analysisVersion).toBe('benchmark-report-v1');
        expect(result.axis).toBe(axis);
        expect(result.cells).toHaveLength(3);
      } else {
        expect(lines.join('\n')).toContain('Benchmark ' + axis + ' comparison');
        expect(lines.join('\n')).toContain('no difference detected at this budget');
        expect(lines.join('\n')).toContain('recorded CLI duration');
      }
    },
  );
  it('rejects malformed or duplicate specification fields offline and closes on snapshot failure', async () => {
    const root = tempDir();
    const file = path.join(root, 'report.json');
    const openStore = vi.fn();
    writeFileSync(file, '{"schemaVersion":1,"schemaVersion":1}');
    expect(await runBenchCommand(['report', '--spec', file], { openStore, stdout: vi.fn() })).toBe(
      3,
    );
    expect(openStore).not.toHaveBeenCalled();
    writeFileSync(file, JSON.stringify(reportFixture().spec));
    const close = vi.fn(async () => {});
    const readReportSnapshot = vi.fn(async () => {
      throw new Error('private database text');
    });
    expect(
      await runBenchCommand(['report', '--spec', file], {
        openStore: (async () => ({ store: { readReportSnapshot }, close })) as any,
        stdout: vi.fn(),
      }),
    ).toBe(1);
    expect(close).toHaveBeenCalledOnce();
  });
  it('loads retained dry plans by file and reaches the report from the public CLI router', async () => {
    const f = reportFixture(),
      dir = tempDir(),
      file = path.join(dir, 'report.json');
    const saved = f.spec.retainedPlans.map((entry, i) => {
      const name = `plan-${i}.json`;
      writeFileSync(path.join(dir, name), JSON.stringify({ plan: entry.plan }));
      return { experimentId: entry.experimentId, planFile: name };
    });
    writeFileSync(file, JSON.stringify({ ...f.spec, retainedPlans: saved }));
    const output: string[] = [];
    const readReportSnapshot = vi.fn(async () => f.snapshot);
    const close = vi.fn(async () => {});
    expect(
      await main(['report', '--spec', file, '--json'], {
        derivations: {} as any,
        bench: {
          openStore: (async () => ({ store: { readReportSnapshot }, close })) as any,
          stdout: (s) => output.push(s),
        },
      }),
    ).toBe(0);
    expect(JSON.parse(output[0]!).comparisons[0].comparable).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });
});
