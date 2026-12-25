import type { Database } from '@haive/database';

type FindFirst = Database['query']['systemSecrets']['findFirst'];

/** Two views of `system_secrets`, as api and worker each hold one. Neither finishes its first read
 * until both have read, so both see the table as the other found it. */
export function racingFirstRead(first: Database, second: Database): [Database, Database] {
  let waiting = 2;
  let open!: () => void;
  const both = new Promise<void>((resolve) => {
    open = resolve;
  });
  const view = (db: Database): Database => {
    let unread = true;
    const findFirst = async (args: Parameters<FindFirst>[0]) => {
      const row = await db.query.systemSecrets.findFirst(args);
      if (unread) {
        unread = false;
        if (--waiting === 0) open();
        await both;
      }
      return row;
    };
    return new Proxy(db, {
      get(target, property) {
        if (property === 'query') return { systemSecrets: { findFirst } };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  return [view(first), view(second)];
}
