import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useRuntimeProgress } from './use-runtime-progress';

const h = vi.hoisted(() => ({
  value: null as unknown,
  effect: (() => undefined) as () => unknown,
  get: vi.fn(),
}));
vi.mock('react', () => ({
  useState: (initial: unknown) => [
    h.value ?? initial,
    (v: unknown) => {
      h.value = v;
    },
  ],
  useEffect: (fn: () => unknown) => {
    h.effect = fn;
  },
}));
vi.mock('./api-client', () => ({ api: { get: h.get } }));
vi.mock('@/lib/api-client', () => ({ api: { get: h.get } }));

beforeEach(() => {
  vi.useFakeTimers();
  h.value = null;
  h.get.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

const start = (active: boolean) => {
  useRuntimeProgress('task', active);
  return h.effect() as (() => void) | undefined;
};

it('polls every 2 s while active and stops on cleanup, ignoring late answers', async () => {
  h.get.mockResolvedValue({ message: 'one' });
  const stop = start(true)!;
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.get).toHaveBeenCalledWith('/tasks/task/runtime-progress');
  expect(h.value).toBe('one');

  let late!: (v: unknown) => void;
  h.get.mockImplementation(
    () =>
      new Promise((resolve) => {
        late = resolve;
      }),
  );
  await vi.advanceTimersByTimeAsync(2000);
  stop();
  const calls = h.get.mock.calls.length;
  late({ message: 'late' });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.value).toBeNull();
  expect(h.get).toHaveBeenCalledTimes(calls);
});

it('does not start a read while the previous one is pending', async () => {
  h.get.mockImplementation(() => new Promise(() => {}));
  const stop = start(true)!;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.get).toHaveBeenCalledTimes(1);
  stop();
});

it('does not poll while inactive', async () => {
  start(false);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.get).not.toHaveBeenCalled();
});

it('ignores a failed read', async () => {
  h.get.mockRejectedValue(new Error('offline'));
  const stop = start(true)!;
  await vi.advanceTimersByTimeAsync(4000);
  expect(h.value).toBeNull();
  stop();
});
