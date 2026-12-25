/** A `select` with no rows, for a mock db whose test records no events: the gate reads them with
 * it. createFakeDb would refuse the non-uuid task ids such mocks use. */
export const noEvents = () => () => {
  const rows: unknown[] = [];
  const query = Object.assign(Promise.resolve(rows), {
    where: () => query,
    orderBy: () => query,
    limit: () => query,
  });
  return { from: () => query };
};
