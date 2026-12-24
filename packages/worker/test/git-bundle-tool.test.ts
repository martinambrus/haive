import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileHandle } from 'node:fs/promises';
const tool = vi.hoisted(() =>
  vi.fn(async () => ({ stdout: '', stdoutBytes: Buffer.alloc(0), stderr: '', exitCode: 0 })),
);
vi.mock('../src/repo/tool-spawn.js', () => ({
  runTool: tool,
  childFd: (slot: number) => `/proc/self/fd/${slot}`,
}));
import { fetchGitBundle, runGitTool } from '../src/repo/git-tool.js';
const metadata = { fd: 99 } as FileHandle;
const bundle = { fd: 100, stat: async () => ({ isFile: () => true }) } as unknown as FileHandle;
describe('fixed offline bundle transport', () => {
  beforeEach(() => tool.mockClear());
  it.each(['refs/tags/initial', 'refs/tags/review'] as const)(
    'fetches only the held bundle and explicit %s refspec with every other protocol denied',
    async (ref) => {
      await fetchGitBundle(metadata, bundle, ref, { maxStdout: 32 });
      const [command, args, options] = tool.mock.calls[0]! as unknown as [
        string,
        string[],
        { fds: FileHandle[] },
      ];
      expect(command).toBe('sh');
      expect(options.fds).toEqual([metadata, bundle]);
      expect(args.some((arg) => arg.includes('GIT_NO_LAZY_FETCH=1'))).toBe(true);
      expect(args).toEqual(
        expect.arrayContaining([
          'protocol.allow=never',
          'protocol.file.allow=always',
          '--no-tags',
          '--no-recurse-submodules',
          '--no-write-fetch-head',
        ]),
      );
      expect(args.slice(-3)).toEqual(['--', '/proc/self/fd/4', `${ref}:${ref}`]);
      expect(args).not.toContain('protocol.file.allow=never');
    },
  );
  it.each(['origin', 'https://example.invalid/repo', 'refs/tags/initial:other', 'refs/tags/other'])(
    'rejects a caller-controlled remote/ref before starting a tool: %s',
    async (ref) => {
      await expect(fetchGitBundle(metadata, bundle, ref as never, {})).rejects.toThrow(
        'bundle ref',
      );
      expect(tool).not.toHaveBeenCalled();
    },
  );
  it('refuses a handle that is not a regular file before starting a tool', async () => {
    const directory = {
      fd: 101,
      stat: async () => ({ isFile: () => false }),
    } as unknown as FileHandle;
    await expect(fetchGitBundle(metadata, directory, 'refs/tags/initial', {})).rejects.toThrow(
      'not a regular file',
    );
    expect(tool).not.toHaveBeenCalled();
  });
  it('keeps file transport disabled for ordinary held Git readers', async () => {
    await runGitTool(metadata, ['cat-file', 'blob', 'a'.repeat(40)], {});
    expect((tool.mock.calls[0]! as unknown as [string, string[]])[1]).toContain(
      'protocol.file.allow=never',
    );
  });
  // Only git 2.56 as root fails on the wrong order, so the argv itself is pinned.
  it.each([
    ['ordinary reader', () => runGitTool(metadata, ['cat-file', '-e', 'a'.repeat(40)], {})],
    ['bundle fetch', () => fetchGitBundle(metadata, bundle, 'refs/tags/initial', {})],
  ])('names the git dir before --bare for the %s', async (_name, run) => {
    await run();
    const args = (tool.mock.calls[0]! as unknown as [string, string[]])[1];
    const at = args.indexOf('--git-dir=.');
    expect(at).toBeGreaterThan(-1);
    expect(args[at + 1]).toBe('--bare');
  });
});
