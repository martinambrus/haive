import { fileURLToPath } from 'node:url';

/** The observation child entry beside this module: the .ts source under tsx (dev, vitest), else the built .js. */
export function resolveChildEntry(): { entry: string; loader?: 'tsx' } {
  const isSource = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(
    new URL(isSource ? './observation-child.ts' : './observation-child.js', import.meta.url),
  );
  return isSource ? { entry, loader: 'tsx' } : { entry };
}
