export const CHANGE_SIZE_VERSION = 1;
/** Exact dependency pins; the manifest parity control guards upgrades. */
export const CHANGE_SIZE_DEPENDENCIES = {
  runtimeVersion: '0.27.3',
  grammarPackageVersion: '0.3.1',
} as const;
export type LanguageName = 'python' | 'php' | 'typescript' | 'tsx' | 'javascript';
const EXTENSIONS: Record<string, LanguageName> = {
  py: 'python',
  php: 'php',
  module: 'php',
  inc: 'php',
  install: 'php',
  theme: 'php',
  profile: 'php',
  engine: 'php',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
};
export const changeSizeLanguage = (path: string): LanguageName | undefined =>
  EXTENSIONS[path.split('.').pop()?.toLowerCase() ?? ''];
