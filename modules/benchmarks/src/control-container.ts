/** Docker argv for offline authored controls. Host paths are owned scratch paths. */
export function phpControlArgs(options: {
  name: string;
  cidFile: string;
  candidate: string;
  grading?: string;
  image: string;
  command: string[];
}): string[] {
  if (!/^sha256:[0-9a-f]{64}$/.test(options.image)) throw new Error('Unpinned PHP image');
  return [
    'run',
    '--rm',
    '--name',
    options.name,
    '--cidfile',
    options.cidFile,
    '--user',
    '65534:65534',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--network',
    'none',
    '--read-only',
    '--memory',
    '512m',
    '--cpus',
    '1',
    '--pids-limit',
    '64',
    '--tmpfs',
    '/tmp:rw,size=32m',
    '--mount',
    `type=bind,src=${options.candidate},dst=/candidate,readonly`,
    ...(options.grading
      ? ['--mount', `type=bind,src=${options.grading},dst=/grading,readonly`]
      : []),
    '-w',
    '/candidate',
    options.image,
    ...options.command,
  ];
}
