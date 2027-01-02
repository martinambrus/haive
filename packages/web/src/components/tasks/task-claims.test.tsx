import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClaimNewOverlapNote, TaskClaims } from './task-claims';
import { createRenderer, findAll, textOf } from '../../../test/render-tree';
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  ...(await import('../../../test/render-tree')).reactHooks,
}));
vi.mock('next/link', () => ({
  default: ({ children, ...props }: { children: unknown }) => <a {...props}>{children as never}</a>,
}));
vi.mock('@/components/markdown/markdown-view', () => ({
  MarkdownView: ({ body }: { body: string }) => <p>{body}</p>,
}));
const taskId = randomUUID(),
  nextTaskId = randomUUID(),
  otherTaskId = randomUUID();
const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api }));
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});
it('renders nothing for a disabled/empty panel or failed read', async () => {
  api.get.mockResolvedValue({ claims: [] });
  const view = createRenderer(() => <TaskClaims taskId={taskId} />);
  await view.flush();
  expect(textOf(view.tree())).toBe('');
  api.get.mockRejectedValue(new Error('unavailable'));
  const failed = createRenderer(() => <TaskClaims taskId={nextTaskId} />);
  await failed.flush();
  expect(textOf(failed.tree())).toBe('');
});
it('shows file overlaps, shared components and priority without inventing a foreign identity', async () => {
  api.get.mockResolvedValue({
    claims: [
      {
        expectedFiles: ['a.ts'],
        actualFiles: [],
        components: ['Parser'],
        overlappingFiles: ['a.ts'],
        sharedComponents: ['Parser'],
        priority: 'earlier',
      },
    ],
  });
  const view = createRenderer(() => <TaskClaims taskId={taskId} />);
  await view.flush();
  const text = textOf(view.tree());
  expect(text).toContain('a.ts');
  expect(text).toContain('Parser');
  expect(text).toContain('Claimed earlier');
  expect(text).not.toContain('undefined');
});

it('marks retained claims with the last successful read time until a refresh succeeds', async () => {
  const firstRead = new Date('2026-12-20T11:00:00Z');
  vi.setSystemTime(firstRead);
  const claim = {
    expectedFiles: ['old.ts'],
    actualFiles: [],
    components: [],
    overlappingFiles: [],
    sharedComponents: [],
    priority: 'earlier',
  };
  api.get.mockResolvedValueOnce({ claims: [claim] }).mockRejectedValue(new Error('offline'));
  const view = createRenderer(() => <TaskClaims taskId={taskId} />);
  await view.flush();
  expect(textOf(view.tree())).not.toContain('Could not refresh');
  for (let poll = 0; poll < 2; poll++) {
    await vi.advanceTimersByTimeAsync(30_000);
    await view.flush();
    const [panel] = findAll(
      view.tree(),
      (host) => host.props['aria-label'] === 'Other in-flight work',
    );
    expect(textOf(panel!)).toContain('old.ts');
    expect(textOf(panel!)).toContain('Could not refresh');
    expect(textOf(panel!)).toContain(firstRead.toLocaleString());
  }
  api.get.mockResolvedValue({ claims: [{ ...claim, expectedFiles: ['new.ts'] }] });
  await vi.advanceTimersByTimeAsync(30_000);
  await view.flush();
  expect(textOf(view.tree())).toContain('new.ts');
  expect(textOf(view.tree())).not.toContain('old.ts');
  expect(textOf(view.tree())).not.toContain('Could not refresh');
});

it('discloses omitted paths beside each truncated file list', async () => {
  api.get.mockResolvedValue({
    claims: [
      {
        expectedFiles: ['a.ts'],
        actualFiles: ['b.ts'],
        expectedFilesTruncated: true,
        actualFilesTruncated: true,
        components: [],
        overlappingFiles: [],
        sharedComponents: [],
        priority: 'earlier',
      },
    ],
  });
  const view = createRenderer(() => <TaskClaims taskId={taskId} />);
  await view.flush();
  const lists = findAll(view.tree(), (host) => host.props.className === 'mt-2 text-sm');
  expect(lists).toHaveLength(2);
  for (const [index, label] of ['Expected files', 'Actual files (cached)'].entries()) {
    expect(textOf(lists[index]!)).toContain(label);
    expect(textOf(lists[index]!)).toContain(
      'Additional paths omitted; this list includes these paths and more.',
    );
    expect(textOf(lists[index]!)).not.toContain('may overlap');
  }
});

it.each([true, false])(
  'discloses incomplete overlaps when the peer lists are complete: %s',
  async (overlapIncomplete) => {
    api.get.mockResolvedValue({
      claims: [
        {
          expectedFiles: ['z.ts'],
          actualFiles: [],
          expectedFilesTruncated: false,
          actualFilesTruncated: false,
          overlapIncomplete,
          components: [],
          overlappingFiles: [],
          sharedComponents: [],
          priority: 'later',
        },
      ],
    });
    const view = createRenderer(() => <TaskClaims taskId={taskId} />);
    await view.flush();
    expect(textOf(view.tree()).includes('Additional paths omitted')).toBe(overlapIncomplete);
    expect(textOf(view.tree()).includes('Overlapping files')).toBe(overlapIncomplete);
    if (overlapIncomplete)
      expect(textOf(view.tree())).toContain(
        'Additional paths omitted; these paths and more may overlap. This list and its overlap check are incomplete.',
      );
  },
);

it('links same-user work and removes the panel on the next disabled poll', async () => {
  api.get.mockResolvedValueOnce({
    claims: [
      {
        task: { id: otherTaskId, title: 'Update parser' },
        expectedFiles: [],
        actualFiles: [],
        components: [],
        overlappingFiles: [],
        sharedComponents: [],
        priority: 'later',
      },
    ],
  });
  const view = createRenderer(() => <TaskClaims taskId={taskId} />);
  await view.flush();
  const links = findAll(view.tree(), (host) => host.tag === 'a');
  expect(links[0]!.props.href).toBe(`/tasks/${otherTaskId}`);
  expect(textOf(links[0]!)).toBe('Update parser');
  api.get.mockResolvedValue({ claims: [] });
  await vi.advanceTimersByTimeAsync(30_000);
  await view.flush();
  expect(textOf(view.tree())).toBe('');
});

it('links the same-user task a new overlap names', async () => {
  const view = createRenderer(() => (
    <ClaimNewOverlapNote
      payload={{ version: 1, files: ['a.ts'], otherTask: { id: otherTaskId, title: 'Parser' } }}
    />
  ));
  await view.flush();
  const links = findAll(view.tree(), (host) => host.tag === 'a');
  expect(links).toHaveLength(1);
  expect(links[0]!.props.href).toBe(`/tasks/${otherTaskId}`);
  expect(textOf(links[0]!)).toBe('Parser');
  expect(textOf(view.tree())).toContain('Both this task and the other task changed these files.');
  expect(textOf(view.tree())).toContain('may have to resolve a conflict.');
  // The prose goes through the markdown renderer; the title stays out of it.
  const prose = findAll(view.tree(), (host) => host.tag === 'p').map((p) => textOf(p));
  expect(prose.some((t) => t.startsWith('Both this task') && !t.includes('Parser'))).toBe(true);
});

it.each([
  { version: 1, files: ['a.ts'] },
  { otherTask: { id: 7, title: 'Parser' } },
  { otherTask: null },
  null,
])('names no task for a foreign or malformed new-overlap payload: %j', async (payload) => {
  const view = createRenderer(() => <ClaimNewOverlapNote payload={payload} />);
  await view.flush();
  expect(findAll(view.tree(), (host) => host.tag === 'a')).toEqual([]);
  expect(textOf(view.tree())).toContain('another task');
  expect(textOf(view.tree())).not.toContain('Parser');
});
