import { expect, it } from 'vitest';
import { phpControlArgs } from '../src/control-container.js';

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
  const grade = phpControlArgs({ ...options, grading: '/owned/grading' });
  expect(grade).toContain('type=bind,src=/owned/grading,dst=/grading,readonly');
});
