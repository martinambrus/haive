import { expect, it } from 'vitest';
import {
  phpContainerAbsent,
  phpContainerListingArgs,
  phpControlArgs,
} from '../src/control-container.js';

it('lists by owned id or the exact unique name when Docker did not leave a cidfile', () => {
  const name = 'sb-s4-php-recorded-run';
  const id = 'a'.repeat(64);
  expect(phpContainerListingArgs(name, id)).toEqual([
    'ps',
    '-a',
    '--filter',
    `id=${id}`,
    '--no-trunc',
    '--format',
    '{{.ID}}',
  ]);
  expect(phpContainerListingArgs(name)).toContain(`name=^/${name}$`);
  expect(() => phpContainerListingArgs('unowned')).toThrow();
  expect(() => phpContainerListingArgs(name, 'invalid')).toThrow();
});

it.each([
  ['successful empty listing', { status: 0, stdout: '' }, true],
  ['whitespace-only successful listing', { status: 0, stdout: '\n' }, true],
  ['owned container still listed', { status: 0, stdout: `${'a'.repeat(64)}\n` }, false],
  ['daemon unreachable (also inspect exit 1)', { status: 1, stdout: '' }, false],
  ['timeout', { status: null, stdout: '', error: new Error('ETIMEDOUT') }, false],
  ['spawn failed', { status: null, stdout: '', error: new Error('ENOENT') }, false],
  ['error despite zero status', { status: 0, stdout: '', error: new Error('read') }, false],
  ['signal despite zero status', { status: 0, stdout: '', signal: 'SIGTERM' }, false],
] as const)('proves container absence only from %s', (_label, result, absent) => {
  expect(phpContainerAbsent(result)).toBe(absent);
});

it('bounds owned containers and exposes grading only for a grading invocation', () => {
  const options = {
    name: 'sb-s4-php-test',
    cidFile: '/owned/id',
    candidate: '/owned/candidate',
    image: `sha256:${'a'.repeat(64)}`,
    command: ['php', '-l', 'entry.php'],
  };
  const lint = phpControlArgs(options);
  expect(lint).toEqual(
    expect.arrayContaining([
      '--rm',
      '--user',
      '65534:65534',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--network',
      'none',
      '--read-only',
      '--cidfile',
      '/owned/id',
    ]),
  );
  expect(lint.filter((arg) => arg.startsWith('type=bind'))).toEqual([
    'type=bind,src=/owned/candidate,dst=/candidate,readonly',
  ]);
  expect(phpControlArgs({ ...options, autoRemove: false })).toEqual(
    lint.filter((arg) => arg !== '--rm'),
  );
  const grade = phpControlArgs({ ...options, grading: '/owned/grading' });
  expect(grade).toContain('type=bind,src=/owned/grading,dst=/grading,readonly');
});
