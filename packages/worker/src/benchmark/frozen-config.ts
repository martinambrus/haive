import { configService } from '@haive/shared';

type ConfigRead = (key: string) => Promise<string | null>;
let active = false;

/** Answers every config read from the frozen values for the duration of `fn`, never touching
 * Redis. Production readers swallow config errors, so an unfrozen key is recorded and
 * reported after `fn` settles whether or not the thrown error was caught. */
export async function withFrozenConfig<T>(
  values: Readonly<Record<string, string>>,
  fn: () => Promise<T>,
): Promise<T> {
  if (active) throw new Error('Frozen capture config is not re-entrant');
  active = true;
  const target = configService as unknown as Record<'get' | 'getFresh', ConfigRead>;
  const originals = (['get', 'getFresh'] as const).map(
    (name) => [name, Object.hasOwn(target, name), target[name]] as const,
  );
  const unexpected = new Set<string>();
  const frozen: ConfigRead = async (key) => {
    if (Object.hasOwn(values, key)) return values[key]!;
    unexpected.add(key);
    throw new Error(`Capture config requested unexpected key ${key}`);
  };
  target.get = frozen;
  target.getFresh = frozen;
  let result: T | undefined;
  let failure: { error: unknown } | undefined;
  try {
    result = await fn();
  } catch (error) {
    failure = { error };
  } finally {
    for (const [name, own, original] of originals) {
      if (own) target[name] = original;
      else delete (target as Partial<typeof target>)[name];
    }
    active = false;
  }
  if (unexpected.size)
    throw new Error(`Capture config requested unexpected key ${[...unexpected][0]}`);
  if (failure) throw failure.error;
  return result as T;
}
