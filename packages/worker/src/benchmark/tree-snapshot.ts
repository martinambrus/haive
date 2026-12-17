import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { TreeSnapshot } from './manifest-inputs.js';

export function snapshotFromFiles(files: TreeSnapshot['files']): TreeSnapshot {
  const directories = new Set<string>();
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'));
  }
  // inspectTree walks each sorted directory before moving to its next sibling. A flat
  // lexical sort puts a.txt before a/child, reversing that descriptor traversal.
  const compare = (a: string, b: string) => {
    const left = a.split('/');
    const right = b.split('/');
    for (let i = 0; i < Math.min(left.length, right.length); i++)
      if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
    return left.length - right.length;
  };
  const body = {
    files: [...files].sort((a, b) => compare(a.path, b.path)),
    directories: [...directories].sort(compare),
  };
  return { ...body, hash: sha256(canonicalJson(body)) };
}
