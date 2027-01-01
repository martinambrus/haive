// The single worker can run CANCEL beside an advance. Wait for an in-flight add or
// adoption at this path before checking sharers, without holding database locks over Git.
const turns = new Map<string, Promise<void>>();

export async function withDagWorktree<T>(path: string, use: () => Promise<T>): Promise<T> {
  const prior = turns.get(path);
  const { promise, resolve } = Promise.withResolvers<void>();
  turns.set(path, promise);
  await prior;
  try {
    return await use();
  } finally {
    resolve();
    if (turns.get(path) === promise) turns.delete(path);
  }
}
