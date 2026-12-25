import { SHARED_VOLUME, volumeName } from '@haive/shared';

/** Shared by dispatch materialization and boot cleanup; resolve at use time. */
export const wrapperWorkerRoot = () =>
  process.env.SANDBOX_WRAPPER_WORKER_PATH ?? '/var/lib/haive/wrappers';

/** The docker volume that directory is, as a container mounts it. */
export const wrapperVolumeName = () =>
  process.env.SANDBOX_WRAPPER_HOST_VOLUME ?? volumeName(SHARED_VOLUME.wrappers);
