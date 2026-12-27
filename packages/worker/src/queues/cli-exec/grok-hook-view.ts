import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { safeErrorDetails } from '@haive/shared/logger';
import { SANDBOX_UID, SANDBOX_GID } from '../../sandbox/sandbox-identity.js';
import { wrapperWorkerRoot, wrapperVolumeName } from '../../sandbox/wrapper-paths.js';
import {
  runInSandbox,
  type SandboxExtraFile,
  type SandboxRunSpec,
  type SandboxRunnerOptions,
  type SandboxRunResult,
} from '../../sandbox/sandbox-runner.js';
import { log } from './_shared.js';
import { GrokProjectSettingsError } from './grok-project-settings.js';

export interface GrokHookView {
  anchor: string;
  rel: string;
  target: string;
  files: SandboxExtraFile[];
  record: (applied: boolean) => Promise<void>;
}

/** Mount only this process's captured JSON. A directory replacement also hides
 * unapproved siblings created after capture. Its private parent stays outside the mount. */
export async function runWithGrokHookView(
  view: GrokHookView | undefined,
  spec: SandboxRunSpec,
  options: SandboxRunnerOptions,
): Promise<SandboxRunResult> {
  if (!view) return runInSandbox(spec, options);
  const root = wrapperWorkerRoot();
  const parent = randomUUID();
  const subpath = parent + '/hooks';
  try {
    try {
      await ensureDirNoFollow(root, parent, { mode: 0o700 });
      await ensureDirNoFollow(root, subpath, { mode: 0o755 });
      for (const file of view.files) {
        await writeFileNoFollow(
          root,
          subpath + '/' + posix.basename(file.containerPath),
          file.content,
          {
            mode: 'create-exclusive',
            fileMode: 0o400,
            owner: { uid: SANDBOX_UID, gid: SANDBOX_GID },
          },
        );
      }
      const destination = await lstatNoFollow(view.anchor, view.rel, { strict: true });
      if (destination?.kind !== 'directory') throw new Error('Grok hook directory unavailable');
    } catch (cause) {
      await view.record(false);
      throw new GrokProjectSettingsError('lookup failure', cause);
    }
    await view.record(true);
    const mount = { source: wrapperVolumeName(), subpath, target: view.target, readOnly: true };
    return await runInSandbox(spec, {
      ...options,
      extraMounts: [...(options.extraMounts ?? []), mount],
    });
  } finally {
    await removeNoFollow(root, parent, { recursive: true }).catch((cause: unknown) => {
      log.warn({ cause: safeErrorDetails(cause) }, 'Failed to remove private Grok hook view');
    });
  }
}
