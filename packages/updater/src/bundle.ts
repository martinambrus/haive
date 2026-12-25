import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  RELEASE_BUNDLE_FILES,
  RELEASE_SCRIPT_FILES,
  type ReleaseManifest,
} from '@haive/shared/release';
import { envValue } from './envkeys.js';
import { recogniseLegacyScript } from './legacy-scripts.js';
import type { ComposeContext } from './docker.js';
import { UpgradeRefusal } from './refusal.js';
import { inDirectories, inInstall, type InstallDirectory } from './install-files.js';

type Bundle = NonNullable<ReleaseManifest['bundle']>;
type Name = (typeof RELEASE_BUNDLE_FILES)[number];
export const bundleHash = (bytes: Buffer): string =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

export interface BundleClassification {
  kind: 'pristine' | 'modified' | 'legacy-known' | 'legacy-unknown';
  differingFile?: string;
}

type InstalledHashes = ReadonlyMap<string, string | undefined>;

/** Base/run and every installed overlay are swap candidates, including an inactive overlay.
 * A candidate omitted by the target is retained; an absent overlay is never enabled. */
export function bundleSwapFiles(installed: InstalledHashes): Name[] {
  return RELEASE_BUNDLE_FILES.filter(
    (name) =>
      name === 'docker-compose.yml' ||
      name === 'docker-compose.run.yml' ||
      installed.get(name) !== undefined,
  );
}

/** Check the whole swap set; Compose's selected overlay alone does not cover what we replace. */
export async function classifyBundle(
  compose: ComposeContext,
  bundle: Bundle,
): Promise<BundleClassification> {
  const installed = new Map<string, string | undefined>();
  for (const name of RELEASE_BUNDLE_FILES) {
    const bytes = await readFile(join(compose.dir, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    installed.set(name, bytes === undefined ? undefined : bundleHash(bytes));
  }
  const record = await readFile(join(compose.dir, '.haive-bundle.json'), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    },
  );
  return classifyBundleHashes(bundle, installed, record);
}

/** Also classify the copied backup snapshot, so retention follows the bytes actually saved. */
export function classifyBundleHashes(
  bundle: Bundle,
  installed: InstalledHashes,
  record: string | undefined,
): BundleClassification {
  const swapFiles = bundleSwapFiles(installed);
  const differingFiles = (files: Partial<Record<Name, string>>, names: readonly string[]) =>
    names.filter((name) => !files[name as Name] || files[name as Name] !== installed.get(name));
  if (record !== undefined) {
    let files: Bundle['files'];
    try {
      const parsed = JSON.parse(record);
      if (
        !parsed ||
        typeof parsed.version !== 'string' ||
        !parsed.files ||
        typeof parsed.files !== 'object' ||
        Array.isArray(parsed.files) ||
        Object.keys(parsed.files).some(
          (key) => !(RELEASE_BUNDLE_FILES as readonly string[]).includes(key),
        )
      )
        throw new Error('invalid record');
      files = parsed.files;
    } catch {
      return { kind: 'modified', differingFile: '.haive-bundle.json' };
    }
    const differingFile = differingFiles(
      files,
      RELEASE_BUNDLE_FILES.filter((name) => swapFiles.includes(name) || Object.hasOwn(files, name)),
    )[0];
    return differingFile ? { kind: 'modified', differingFile } : { kind: 'pristine' };
  }
  let closest: string[] | undefined;
  for (const files of bundle.known) {
    const differences = differingFiles(files, swapFiles);
    if (differences.length === 0) return { kind: 'legacy-known' };
    if (!closest || differences.length < closest.length) closest = differences;
  }
  return {
    kind: 'legacy-unknown',
    differingFile: (closest ?? differingFiles(bundle.files, swapFiles))[0] ?? swapFiles[0],
  };
}

export function requireUnmodifiedBundle(
  classification: BundleClassification,
  replace: boolean,
): void {
  if (!replace && (classification.kind === 'modified' || classification.kind === 'legacy-unknown'))
    throw new UpgradeRefusal(
      'bundle-modified',
      `installed bundle differs at ${classification.differingFile}; use --replace-modified-bundle to accept replacing local edits`,
    );
}

type Scripts = NonNullable<Bundle['scripts']>;
export type ScriptName = (typeof RELEASE_SCRIPT_FILES)[number];
export interface InstalledScript {
  name: ScriptName;
  verdict: 'pristine' | 'current' | 'recognised' | 'modified' | 'not-regular';
  file?: NonNullable<Awaited<ReturnType<InstallDirectory['read']>>>;
}

/** The helper scripts present in the install; a missing one is never listed, so never created. */
export async function inspectScripts(
  root: InstallDirectory,
  scripts: Scripts,
  record: string | undefined,
): Promise<InstalledScript[]> {
  let recorded: Partial<Record<ScriptName, unknown>> = {};
  try {
    recorded = JSON.parse(record ?? '').scripts ?? {};
  } catch {
    // No readable record: only the release and legacy lists can recognise a script.
  }
  const found: InstalledScript[] = [];
  for (const name of RELEASE_SCRIPT_FILES) {
    const info = await lstat(root.path(name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!info) continue;
    const file = info.isFile() ? await root.read(name) : undefined;
    if (!file) {
      found.push({ name, verdict: 'not-regular' });
      continue;
    }
    const hash = bundleHash(file.bytes);
    const verdict =
      recorded[name] === hash
        ? 'pristine'
        : scripts.files[name] === hash
          ? 'current'
          : scripts.known.some((known) => known[name] === hash) ||
              recogniseLegacyScript(name, file.bytes).recognised
            ? 'recognised'
            : 'modified';
    found.push({ name, verdict, file });
  }
  return found;
}

/** A fork's old `haive` carried its repository itself; the static one reads it from `.env`. */
export async function addForkRepo(dir: string, repo: string): Promise<boolean> {
  if (repo.split('/').some((segment) => segment === '.' || segment === '..')) return false;
  return inInstall(dir, async (root) => {
    const env = await root.read('.env');
    const text = env?.bytes.toString('utf8') ?? '';
    if (!env || envValue(text, 'HAIVE_REPO') !== null) return false;
    const line = `${text && !text.endsWith('\n') ? '\n' : ''}HAIVE_REPO=${repo}\n`;
    await root.atomic('.env', Buffer.concat([env.bytes, Buffer.from(line)]), env.owner);
    return true;
  });
}

/** Stage only the schema's fixed allowlist; neither image tar names nor journal values supply paths. */
export async function stageBundle(
  compose: ComposeContext,
  bundle: Bundle,
  payload: Map<string, Buffer>,
  scripts?: Map<string, Buffer>,
): Promise<ComposeContext> {
  const verified = (name: string, bytes: Buffer | undefined, expected: string): Buffer => {
    if (!bytes || bundleHash(bytes) !== expected)
      throw new UpgradeRefusal(
        'bundle-invalid',
        `release bundle hash mismatch or missing file: ${name}`,
      );
    return bytes;
  };
  // Validate the entire payload before creating even the staging directories.
  const accepted = new Map<string, Buffer>();
  for (const name of RELEASE_BUNDLE_FILES) {
    const expected = bundle.files[name];
    if (expected) accepted.set(name, verified(name, payload.get(name), expected));
  }
  if (bundle.scripts)
    for (const name of RELEASE_SCRIPT_FILES)
      accepted.set(name, verified(name, scripts?.get(name), bundle.scripts.files[name]));
  const installDir = resolve(compose.dir);
  const dir = join(installDir, '.haive-upgrade', 'pending', 'new');
  await inInstall(installDir, (root) =>
    inDirectories(root, ['.haive-upgrade', 'pending', 'new'], true, async (staged) => {
      for (const [name, bytes] of accepted)
        await staged.atomic(name, bytes, { ...root.owner, mode: 0o644 });
    }),
  );
  const files = compose.files.map((name) =>
    bundle.files[name as Name] ? join(dir, name) : join(installDir, name),
  );
  return { dir: installDir, files };
}
