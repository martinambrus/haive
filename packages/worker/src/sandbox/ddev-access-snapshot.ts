import type { Stats } from 'node:fs';

// The worker checks receipts while the runner may be down. The runner scripts
// embed this same test before publishing, so it must have no free variables.
// Avoid inner functions too. tsx can wrap them in a __name helper that
// Function.toString() leaves behind when the script runs in plain Node.
export function snapshotReadable(
  stat: Pick<Stats, 'uid' | 'gid' | 'mode'>,
  directory: boolean,
  uid: number,
  gid: number,
  supplementary?: readonly number[],
): boolean {
  // POSIX selects exactly one class. A directory needs both read and search.
  const required = directory ? 0o5 : 0o4;
  let bits = stat.mode;
  if (stat.uid === uid) bits >>= 6;
  else if (stat.gid === gid || supplementary?.includes(stat.gid)) bits >>= 3;
  else if (!supplementary && stat.gid !== 0) {
    // The image adds docker and sudo by name, with no fixed GIDs. Offline we
    // can exclude root, but any other unknown group must allow both classes.
    bits &= stat.mode >> 3;
  }
  return (bits & required) === required;
}

export const snapshotAccessScript = `
const groups = process.getgroups();
const readable = (stat, directory) =>
  (${snapshotReadable.toString()})(stat, directory, process.getuid(), process.getgid(), groups);
`;

/** Runs as ddev inside the task runner, under its lifecycle flock. Selection, cleanup,
 * snapshot creation and promotion must stay in this process when the host worker dies.
 * Filesystem paths here belong to that container; host repository IO remains fs-safe. */
export function accessSnapshotProgram(taskId: string): string {
  return String.raw`
const taskId = ${JSON.stringify(taskId)};
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
${snapshotAccessScript}
const directory = '.ddev/db_snapshots';
const prefix = 'haive-access-' + taskId + '-';
const pending = 'haive-access-pending-' + taskId;
function isPending(entry) {
  return entry.name.startsWith(pending + '-') && !entry.name.startsWith(pending + '-live-');
}
async function entries() {
  for (const name of ['.ddev', directory]) {
    try {
      const stat = await fs.lstat(name);
      if (!stat.isDirectory() || !readable(stat, true)) throw new Error('Cannot read snapshot directory');
    }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  const result = [];
  const listing = await fs.opendir(directory, { bufferSize: 32 });
  for await (const entry of listing) {
    if (result.length === 1024) throw new Error('Snapshot directory exceeds the 1024-entry limit');
    const stat = await fs.lstat(directory + '/' + entry.name);
    result.push({
      name: entry.name, modified: stat.mtimeMs, plain: stat.isFile() || stat.isDirectory(),
      nonempty: stat.isDirectory() || stat.size > 0, readable: readable(stat, stat.isDirectory()),
    });
  }
  return result;
}
async function ddev(args) {
  await new Promise((resolve, reject) => {
    const child = spawn('ddev', args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error('DDEV snapshot command failed: ' + code)));
  });
}
async function cleanup(name) { await ddev(['snapshot', '--cleanup', '--name=' + name, '--yes']); }
async function main() {
  const before = await entries();
  const names = new Map();
  for (const entry of before) {
    const stamp = entry.plain && entry.name.startsWith(prefix) && /^(\d+)-/.exec(entry.name.slice(prefix.length));
    if (stamp) {
      const name = prefix + stamp[1];
      // A newer empty slot must be cleaned without displacing the last usable backup, and a
      // backup ddev can read outranks a newer one it cannot, which a restore could not use.
      const rank = entry.nonempty ? (entry.readable ? 2 : 1) : 0;
      const prior = names.get(name) ?? { rank: 0, modified: -Infinity };
      const better = rank > prior.rank || (rank > 0 && rank === prior.rank && entry.modified > prior.modified);
      names.set(name, better ? { rank, modified: entry.modified } : prior);
    }
  }
  const ordered = [...names.keys()].sort(
    (a, b) => names.get(b).rank - names.get(a).rank || names.get(b).modified - names.get(a).modified || 0,
  );
  const previous = ordered.find(name => names.get(name).rank > 0) ?? null;
  const next = previous === prefix + '0' ? prefix + '1' : prefix + '0';
  for (const stale of ordered) if (stale !== previous) await cleanup(stale);
  // DDEV refuses the base name even when only a provisional Keep matches
  // its prefix. The lifecycle lock excludes the writer of that partial copy.
  for (const entry of before) {
    if (entry.plain && entry.name.startsWith(pending + '-live-'))
      await fs.rm(directory + '/' + entry.name, { recursive: true });
  }
  if (before.some(isPending)) await cleanup(pending);
  // Provisional names never qualify as completed access snapshots. A failed or
  // interrupted command cannot displace the previous valid recovery point.
  await ddev(['snapshot', '--name=' + pending]);
  const created = (await entries()).filter(entry => entry.plain && isPending(entry));
  if (created.length !== 1 || !created[0].nonempty) throw new Error('DDEV did not create exactly one plain snapshot');
  if (!created[0].readable) throw new Error('Cannot read new access snapshot');
  const source = created[0].name;
  await fs.rename(directory + '/' + source, directory + '/' + next + source.slice(pending.length));
  process.stdout.write('HAIVE_ACCESS_SNAPSHOT=' + JSON.stringify({ next, previous }) + '\n');
}
main().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
`;
}

/** The restore name of a completed access snapshot file of this task, or null. */
export function accessSnapshotName(taskId: string, fileName: string): string | null {
  const prefix = `haive-access-${taskId}-`;
  const stamp = fileName.startsWith(prefix)
    ? /^(\d+)-/.exec(fileName.slice(prefix.length))?.[1]
    : null;
  return stamp ? `${prefix}${stamp}` : null;
}

/** A completed, superseded or provisional access snapshot of this task. */
export function isTaskAccessSnapshot(taskId: string, fileName: string): boolean {
  // This matches every Keep, including an unpublished snapshot left behind if the
  // task changed while the runner was saving it; the terminal pruner spares only
  // the newest slot of the latest committed Keep.
  // Only pruning recognises superseded copies. They must never win slot selection.
  const slot = fileName.replace(/^superseded-/, '');
  if (slot !== fileName && !/-[a-zA-Z0-9]+_\d+(?:\.\d+)*\.[a-zA-Z0-9]+$/.test(slot)) return false;
  const livePrefix = `haive-access-${taskId}-live-`;
  return (
    (slot.startsWith(livePrefix) &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}-\d+-/.test(slot.slice(livePrefix.length))) ||
    accessSnapshotName(taskId, slot) !== null ||
    fileName.startsWith(`haive-access-pending-${taskId}-`)
  );
}

export function parseAccessSnapshotResult(
  taskId: string,
  output: string,
): { next: string; previous: string | null } {
  const prefix = `haive-access-${taskId}-`;
  const marker = 'HAIVE_ACCESS_SNAPSHOT=';
  const line = output.split('\n').findLast((entry) => entry.startsWith(marker));
  const result = line ? (JSON.parse(line.slice(marker.length)) as Record<string, unknown>) : null;
  if (
    !result ||
    (result.next !== `${prefix}0` && result.next !== `${prefix}1`) ||
    (result.previous !== null &&
      (typeof result.previous !== 'string' ||
        !result.previous.startsWith(prefix) ||
        !/^\d+$/.test(result.previous.slice(prefix.length))))
  ) {
    throw new Error('DDEV access snapshot transaction returned invalid metadata');
  }
  return { next: result.next, previous: result.previous as string | null };
}
