import {
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import JSZip from 'jszip';
import { statSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXTRACT_UID, FIRST_SLOT, childFd, runTool, toolReadable } from '../src/repo/tool-spawn.js';
import { runGitTool } from '../src/repo/git-tool.js';
import { openDirNoFollow } from '@haive/shared/fs-safe';

/** The mode each tool copy had at the moment its name was removed. */
const modesAtRemoval = vi.hoisted(() => [] as number[]);
vi.mock('@haive/shared/fs-safe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared/fs-safe')>();
  return {
    ...actual,
    removeNoFollow: async (...args: Parameters<typeof actual.removeNoFollow>) => {
      const [anchor, rel] = args;
      if (rel.startsWith('.haive-tool-')) {
        modesAtRemoval.push(statSync(path.join(anchor, rel)).mode & 0o777);
      }
      return actual.removeNoFollow(...args);
    },
  };
});

const have = (tool: string): boolean => {
  try {
    execFileSync('sh', ['-c', `command -v ${tool}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

describe('runTool', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'tool-spawn-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const held = async (name: string, content: string | Buffer) => {
    await writeFile(path.join(dir, name), content, { mode: 0o644 });
    return open(path.join(dir, name), 'r');
  };

  it('reads only held Git metadata behind a private parent after its name is redirected', async () => {
    const repo = path.join(dir, 'repo');
    await mkdir(repo);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    await writeFile(path.join(repo, 'file'), 'held bytes');
    git('add', '.');
    git('commit', '-qm', 'fixture');
    const oid = git('rev-parse', 'HEAD:file');
    const config = await readFile(path.join(repo, '.git/config'), 'utf8');
    const metadata = await openDirNoFollow(repo, '.git');
    try {
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
      // Replacing the name after acquisition must not retarget the child.
      await rename(path.join(repo, '.git'), path.join(repo, 'held-metadata'));
      await mkdir(path.join(dir, 'redirect'));
      await symlink(path.join(dir, 'redirect'), path.join(repo, '.git'));
      await expect(openDirNoFollow(repo, '.git')).rejects.toThrow();
      // Neither ambient repository selection nor command-scope config reaches Git.
      vi.stubEnv('GIT_DIR', '/does-not-exist');
      vi.stubEnv('GIT_WORK_TREE', '/does-not-exist');
      vi.stubEnv('GIT_CONFIG_COUNT', '1');
      vi.stubEnv('GIT_CONFIG_KEY_0', 'core.worktree');
      vi.stubEnv('GIT_CONFIG_VALUE_0', '/does-not-exist');
      const { stdout } = await runGitTool(metadata, ['cat-file', 'blob', oid], {
        maxStdout: 1024,
      });
      expect(stdout).toBe('held bytes');
      await runGitTool(
        metadata,
        [
          '-c',
          'core.commitGraph=false',
          '-c',
          'core.multiPackIndex=false',
          'fsck',
          '--connectivity-only',
          '--no-dangling',
        ],
        { maxStdout: 1024 },
      );
      expect(await readFile(path.join(repo, 'held-metadata/config'), 'utf8')).toBe(config);
      expect(await readdir(path.join(dir, 'redirect'))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await metadata.close();
    }
  });

  it('exchanges multiple requests with one child over a held descriptor', async () => {
    const file = await held('dialogue.txt', 'owned');
    const replies: string[] = [];
    try {
      await runTool(
        process.execPath,
        [
          '-e',
          `
        const fs = require('fs'), readline = require('readline');
        const body = fs.readFileSync(3, 'utf8');
        readline.createInterface({ input: process.stdin }).on('line', line => process.stdout.write(line + ':' + body + '\\n'));
      `,
        ],
        {
          fds: [file],
          interact: async (input, output) => {
            const chunks = output[Symbol.asyncIterator]();
            for (const request of ['first', 'second']) {
              input.write(request + '\n');
              replies.push(String((await chunks.next()).value));
            }
          },
        },
      );
      expect(replies).toEqual(['first:owned\n', 'second:owned\n']);
    } finally {
      await file.close();
    }
  });

  it('hands the child its descriptors in slot order', async () => {
    const a = await held('a.txt', 'first\n');
    const b = await held('b.txt', 'second\n');
    try {
      const { stdout } = await runTool(
        'sh',
        ['-c', `cat ${childFd(FIRST_SLOT)} ${childFd(FIRST_SLOT + 1)}`],
        { fds: [a, b], maxStdout: 1024 },
      );
      expect(stdout).toBe('first\nsecond\n');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('passes the child no descriptor it was not handed', async () => {
    const other = await held('other.txt', 'not for the child');
    try {
      const { stdout } = await runTool(
        'sh',
        ['-c', `[ -e /proc/self/fd/${other.fd} ] && echo inherited || echo clean`],
        { maxStdout: 64 },
      );
      expect(stdout.trim()).toBe('clean');
    } finally {
      await other.close();
    }
  });

  it("gives the child PATH and LANG and none of the worker's environment", async () => {
    process.env.HAIVE_TOOL_SPAWN_SECRET = 'must-not-leak';
    try {
      const { stdout } = await runTool('sh', ['-c', 'env'], { maxStdout: 64 * 1024 });
      const names = stdout
        .split('\n')
        .map((line) => line.split('=')[0])
        .filter((n) => n && n !== 'PWD' && n !== 'SHLVL' && n !== '_');
      expect(names.sort()).toEqual(['LANG', 'PATH']);
    } finally {
      delete process.env.HAIVE_TOOL_SPAWN_SECRET;
    }
  });

  it('streams stdin from the start of the held file', async () => {
    const input = await held('in.txt', 'streamed through stdin');
    try {
      await input.read(Buffer.alloc(4), 0, 4, null);
      const { stdout } = await runTool('cat', [], { stdin: input, maxStdout: 1024 });
      expect(stdout).toBe('streamed through stdin');
    } finally {
      await input.close();
    }
  });

  it('kills a child that writes more than it may and fails', async () => {
    await expect(
      runTool('sh', ['-c', 'yes | head -c 100000'], { maxStdout: 1000 }),
    ).rejects.toThrow(/more than 1000 bytes/);
  });

  it('kills a child when aborted, reporting the abort', async () => {
    await expect(
      runTool('sleep', ['30'], { signal: AbortSignal.timeout(50) }),
    ).rejects.toMatchObject({ code: 'ABORT_ERR' });
  });

  it('fails on an exit it was not told to accept, and accepts one it was', async () => {
    await expect(runTool('sh', ['-c', 'echo nope >&2; exit 3'])).rejects.toThrow(/exit 3\): nope/);
    await expect(
      runTool('sh', ['-c', 'echo careful >&2; exit 1'], { okExits: [0, 1] }),
    ).resolves.toMatchObject({ exitCode: 1, stderr: 'careful\n' });
  });

  it.runIf(process.getuid?.() === 0)(
    'runs the child as the unprivileged extraction uid',
    async () => {
      const { stdout } = await runTool('id', ['-u'], { maxStdout: 64 });
      expect(Number(stdout.trim())).toBe(EXTRACT_UID);
    },
  );

  it.runIf(have('unzip'))('lets unzip read an archive through its slot', async () => {
    const zip = new JSZip();
    zip.file('docs/readme.md', '# held\n');
    const archive = await held('held.zip', await zip.generateAsync({ type: 'nodebuffer' }));
    try {
      const { stdout } = await runTool('unzip', ['-Z1', childFd(FIRST_SLOT)], {
        fds: [archive],
        maxStdout: 4096,
      });
      expect(stdout.split('\n').filter(Boolean)).toContain('docs/readme.md');
    } finally {
      await archive.close();
    }
  });

  it.runIf(process.getuid?.() !== 0)(
    'hands back the file itself when the worker is not root',
    async () => {
      const fh = await held('mine.txt', 'mine');
      try {
        await fh.chmod(0o600);
        expect((await toolReadable(fh)).fh).toBe(fh);
      } finally {
        await fh.close();
      }
    },
  );

  describe.runIf(process.getuid?.() === 0)('toolReadable', () => {
    it('hands the extraction uid a private copy of a file only the worker can read', async () => {
      const fh = await held('private.txt', 'owner only');
      try {
        await fh.chmod(0o600);
        const readable = await toolReadable(fh);
        try {
          expect(readable.fh).not.toBe(fh);
          const { stdout } = await runTool('cat', [childFd(FIRST_SLOT)], {
            fds: [readable.fh],
            maxStdout: 64,
          });
          expect(stdout).toBe('owner only');
          // The copy has no name left, and the original never changed mode.
          expect(await readlink(`/proc/self/fd/${readable.fh.fd}`)).toMatch(/ \(deleted\)$/);
          expect((await stat(path.join(dir, 'private.txt'))).mode & 0o777).toBe(0o600);
        } finally {
          await readable.close();
        }
      } finally {
        await fh.close();
      }
    });

    it('copies a file with a second name without touching either name', async () => {
      const fh = await held('shared.txt', 'two names');
      try {
        await fh.chmod(0o600);
        await link(path.join(dir, 'shared.txt'), path.join(dir, 'other-name.txt'));
        const readable = await toolReadable(fh);
        try {
          const { stdout } = await runTool('cat', [childFd(FIRST_SLOT)], {
            fds: [readable.fh],
            maxStdout: 64,
          });
          expect(stdout).toBe('two names');
          expect((await stat(path.join(dir, 'other-name.txt'))).mode & 0o777).toBe(0o600);
        } finally {
          await readable.close();
        }
      } finally {
        await fh.close();
      }
    });

    it('keeps the copy private until it has no name', async () => {
      modesAtRemoval.length = 0;
      const fh = await held('secret.txt', 'owner only');
      try {
        await fh.chmod(0o600);
        const readable = await toolReadable(fh);
        try {
          expect(modesAtRemoval).toEqual([0o600]);
          expect((await readable.fh.stat()).mode & 0o777).toBe(0o604);
        } finally {
          await readable.close();
        }
      } finally {
        await fh.close();
      }
    });

    it('hands back a file the extraction uid can already read', async () => {
      const fh = await held('open.txt', 'anyone');
      try {
        expect((await toolReadable(fh)).fh).toBe(fh);
      } finally {
        await fh.close();
      }
    });
  });
});
