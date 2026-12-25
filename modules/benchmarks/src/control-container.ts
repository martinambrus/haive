/** A missing cidfile still requires an affirmative check of this run's unique name. */
export function phpContainerListingArgs(name: string, id?: string): string[] {
  if (!/^sb-s4-php-[a-z0-9-]+$/.test(name) || (id && !/^[0-9a-f]{64}$/.test(id)))
    throw new Error('Invalid owned container identity');
  return [
    'ps',
    '-a',
    '--filter',
    id ? `id=${id}` : `name=^/${name}$`,
    '--no-trunc',
    '--format',
    '{{.ID}}',
  ];
}

/** Only a successful, empty Docker listing proves absence; failures are unknown. */
export function phpContainerAbsent(result: {
  status: number | null;
  stdout: string;
  error?: unknown;
  signal?: string | null;
}): boolean {
  return result.status === 0 && !result.error && !result.signal && result.stdout.trim() === '';
}

/** Docker argv for offline authored controls. Host paths are owned scratch paths. */
export function phpControlArgs(options: {
  name: string;
  cidFile: string;
  candidate: string;
  grading?: string;
  image: string;
  command: string[];
  /** False keeps the stopped container for a caller that reads its State and removes it. */
  autoRemove?: boolean;
}): string[] {
  if (!/^sha256:[0-9a-f]{64}$/.test(options.image)) throw new Error('Unpinned PHP image');
  return [
    'run',
    ...(options.autoRemove === false ? [] : ['--rm']),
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
