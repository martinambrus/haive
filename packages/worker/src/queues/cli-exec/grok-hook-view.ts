import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { LOG_DETAILS_ONLY, safeErrorDetails } from '@haive/shared/logger';
import { wrapperWorkerRoot, wrapperVolumeName } from '../../sandbox/wrapper-paths.js';
import {
  runInSandbox,
  type SandboxExtraFile,
  type SandboxRunSpec,
  type SandboxRunnerOptions,
  type SandboxRunResult,
} from '../../sandbox/sandbox-runner.js';
import { log } from './_shared.js';
import { logRefusedDispatch } from './project-settings.js';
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
  let kind: GrokProjectSettingsError['kind'] = 'hook view preparation failure';
  try {
    try {
      await ensureDirNoFollow(root, parent, { mode: 0o700 });
      await ensureDirNoFollow(root, subpath, { mode: 0o755 });
      for (const file of view.files) {
        await writeFileNoFollow(
          root,
          subpath + '/' + posix.basename(file.containerPath),
          file.content,
          // World-readable like every wrapper mask file: no chown, so a worker that is not
          // root can write it, and the mount itself is read-only and private to this process.
          { mode: 'create-exclusive', fileMode: 0o444 },
        );
      }
      kind = 'lookup failure';
      const destination = await lstatNoFollow(view.anchor, view.rel, { strict: true });
      if (destination?.kind !== 'directory') throw new Error('Grok hook directory unavailable');
    } catch (cause) {
      await view.record(false);
      const error = new GrokProjectSettingsError(kind, cause);
      logRefusedDispatch('Grok', {
        taskId: options.taskId ?? null,
        invocationId: options.invocationId ?? null,
        kind,
        // Keep the errno on an Error without forwarding filesystem paths or content.
        err: Object.assign(new Error(), error.cause, { [LOG_DETAILS_ONLY]: true }),
      });
      throw error;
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
