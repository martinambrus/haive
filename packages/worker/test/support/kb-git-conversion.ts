import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';
import { gitRun } from '../../src/repo/git-exec.js';

export const conversions = ['* text=auto', 'core.autocrlf=true', 'core.fileMode=false'] as const;

export async function writeConvertedKnowledge(
  dir: string,
  file: string,
  conversion: (typeof conversions)[number],
) {
  const target = path.join(dir, file);
  const executable = conversion === 'core.fileMode=false';
  if (conversion === '* text=auto') {
    await writeFile(path.join(dir, '.gitattributes'), '* text=auto\n');
  } else {
    expect((await gitRun(dir, ['config', ...conversion.split('=')])).code).toBe(0);
  }
  const body = executable ? 'a\nb\n' : 'a\r\nb\r\n';
  await writeFile(target, body);
  if (executable) await chmod(target, 0o755);

  return async function checkCommit() {
    expect(await readFile(target, 'utf8')).toBe(body);
    expect(await gitRun(dir, ['show', 'HEAD:' + file])).toMatchObject({
      code: 0,
      stdout: 'a\nb\n',
    });
    if (executable)
      expect((await gitRun(dir, ['ls-tree', 'HEAD', '--', file])).stdout).toMatch(/^100644 /);
  };
}
