import { canonicalUuid } from '@haive/database';

// One worker per install, like projection-move.ts, so a turn held in memory is enough and holds no
// database connection while it waits. A dead worker holds none.
const tails = new Map<string, Promise<unknown>>();

/** Runs `run` after every earlier turn of this repository has settled. A record write commits its
 *  journal before it writes the files, so a second writer between the two recovers that journal as
 *  abandoned and fails the first. Never ask for a turn inside a transaction (the wait would hold its
 *  locks and its connection), or from inside a turn of the same repository (it would wait on
 *  itself). */
export function withProjectStateTurn<T>(repositoryId: string, run: () => Promise<T>): Promise<T> {
  const key = canonicalUuid(repositoryId);
  const turn = (tails.get(key) ?? Promise.resolve()).then(run);
  const tail: Promise<void> = turn
    .catch(() => undefined)
    .then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
  tails.set(key, tail);
  return turn;
}
