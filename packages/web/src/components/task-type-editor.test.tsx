import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { TEST_CATALOG } from '@/lib/composition-test-catalog';
import type { AdminTaskType } from '@/lib/api-client';
import { FormRenderer } from '@/components/form-renderer';
import { TaskTypeComposer } from '@/components/task-type-composer';
import { Button, FormError } from '@/components/ui';
import { InlineMarkdown } from './markdown/inline-markdown';
import { draftStorageKey, TaskTypeCreatorPanel } from './task-type-creator-panel';
import { TaskTypeDeleteDialog } from './task-type-delete-dialog';
import { TaskTypeEditor } from './task-type-editor';

// No DOM environment in this package, and the editor's save path has to change state: its hooks
// run on a plain slot list, as in notifications/toast-stack.test.tsx. The form and the composer are
// never rendered; their props are read off the element tree and called the way they would call.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], next: 0, dirty: false, mounting: true }));
const api = vi.hoisted(() => ({
  getTaskTypeCatalog: vi.fn(),
  getAdminTaskType: vi.fn(),
  updateTaskType: vi.fn(),
  createTaskType: vi.fn(),
}));
const guard = vi.hoisted(() => ({ dirty: [] as boolean[] }));
const router = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: (initial: unknown) => {
    const at = hooks.next++;
    if (!(at in hooks.slots)) hooks.slots[at] = initial;
    const set = (update: unknown) => {
      const value = typeof update === 'function' ? update(hooks.slots[at]) : update;
      if (!Object.is(value, hooks.slots[at])) {
        hooks.slots[at] = value;
        hooks.dirty = true;
      }
    };
    return [hooks.slots[at], set];
  },
  useEffect: (effect: () => void) => {
    if (hooks.mounting) effect();
  },
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useRef: (initial: unknown) => {
    const at = hooks.next++;
    if (!(at in hooks.slots)) hooks.slots[at] = { current: initial };
    return hooks.slots[at];
  },
}));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => {} }));
vi.mock('@/lib/use-unsaved-changes-guard', () => ({
  useUnsavedChangesGuard: (dirty: boolean) => {
    guard.dirty.push(dirty);
    return null;
  },
}));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  ...api,
}));

type El = ReactElement<{
  children?: ReactNode;
  role?: string;
  onClick?: () => void;
  tabIndex?: number;
  ref?: { current: unknown };
}>;

const flatten = (node: ReactNode): El[] =>
  Array.isArray(node)
    ? node.flatMap(flatten)
    : isValidElement<El['props']>(node)
      ? [node, ...flatten(node.props.children)]
      : [];

const textOf = (node: ReactNode): string =>
  Array.isArray(node)
    ? node.map(textOf).join('')
    : isValidElement<El['props']>(node)
      ? textOf(node.props.children)
      : typeof node === 'string' || typeof node === 'number'
        ? String(node)
        : '';

const IMPLEMENT = '07-phase-2-implement';
const VALIDATE = '07b-phase-4-validate';
const WORKTREE = '01-worktree-setup';
const FIELDS = [
  'displayName',
  'description',
  'stepIds',
  'preAnswerDefaults',
  'stepLoopLimitDefaults',
  'promptSteps',
  'requiresRepository',
  'selectable',
  'enabled',
  'sortOrder',
];
const ROW: AdminTaskType = {
  executionContract: null,
  selectsOwnProviders: false,
  slug: 'tt-x',
  displayName: 'Type X',
  description: null,
  runListStrategy: 'static',
  stepIds: [WORKTREE, IMPLEMENT, VALIDATE],
  preAnswerDefaults: { [IMPLEMENT]: { depth: 1 }, [VALIDATE]: { depth: 2 } },
  stepLoopLimitDefaults: { [VALIDATE]: 3 },
  promptSteps: {},
  fixLoop: null,
  enabled: true,
  selectable: true,
  source: 'admin',
  requiresRepository: true,
  sortOrder: 0,
  contentHash: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-14T12:00:00.123Z',
  editableFields: FIELDS,
};
const THEIRS: AdminTaskType = {
  ...ROW,
  displayName: 'Theirs',
  stepIds: [WORKTREE, IMPLEMENT],
  preAnswerDefaults: { [IMPLEMENT]: { depth: 9 } },
  stepLoopLimitDefaults: {},
  updatedAt: '2026-10-14T12:30:00.456Z',
};
const FLAT = {
  displayName: 'Mine',
  description: '',
  requiresRepository: true,
  enabled: true,
  selectable: true,
  sortOrder: 0,
};
const AVAILABLE = { available: true } as const;

const refusal = (taskType: AdminTaskType) =>
  Object.assign(new Error('The task type was changed since it was loaded'), {
    status: 409,
    code: 'task_type_changed',
    body: {
      error: 'The task type was changed since it was loaded',
      code: 'task_type_changed',
      taskType,
    },
  });

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function mount(slug: string | null = 'tt-x') {
  hooks.slots = [];
  hooks.mounting = true;
  guard.dirty = [];
  let tree: ReactNode = null;
  const draw = () => {
    for (let pass = 0; pass < 10; pass++) {
      hooks.next = 0;
      hooks.dirty = false;
      tree = TaskTypeEditor({ slug });
      hooks.mounting = false;
      if (!hooks.dirty) return;
    }
    throw new Error('the editor kept updating its own state');
  };
  draw();
  await flush();
  draw();

  const form = () => {
    const el = flatten(tree).find((e) => e.type === FormRenderer);
    if (!el) throw new Error('no form rendered');
    return el as unknown as ReactElement<{
      initialValues: Record<string, unknown>;
      errorMessage: string | null;
      submitDisabled: boolean;
      onSubmit: (values: Record<string, unknown>) => Promise<void>;
      onValuesChange: (values: Record<string, unknown>) => void;
      renderAfterField: (id: string) => ReactNode;
    }>;
  };
  const composer = () => {
    const el = flatten(form().props.renderAfterField('sortOrder')).find(
      (e) => e.type === TaskTypeComposer,
    );
    if (!el) throw new Error('no composer rendered');
    return el as unknown as ReactElement<{
      stepIds: string[];
      promptSteps: Record<string, { judgesChange?: true }>;
      onPromptStepsChange: (steps: Record<string, unknown>) => void;
      onStepIdsChange: (ids: string[]) => void;
      onLoopLimitsChange: (limits: Record<string, number>) => void;
    }>;
  };
  const notice = () => flatten(tree).find((e) => e.props.role === 'alert');
  const panel = () =>
    flatten(tree).find((e) => e.type === TaskTypeCreatorPanel) as unknown as
      | ReactElement<{
          slug: string | null;
          editorState: Record<string, unknown>;
          onLoad: (draft: Record<string, unknown>) => void;
        }>
      | undefined;
  const failure = () =>
    flatten(tree).find((e) => e.type === FormError)?.props as unknown as
      { message: string } | undefined;
  const reload = () => flatten(tree).find((e) => e.type === Button && textOf(e) === 'Reload');
  const heading = () => flatten(tree).find((e) => e.type === 'h2');
  const deleteDialog = () =>
    flatten(tree).find((e) => e.type === TaskTypeDeleteDialog) as unknown as ReactElement<{
      onDeleted: (slug: string) => void;
    }>;
  return {
    form,
    composer,
    notice,
    reload,
    heading,
    deleteDialog,
    panel,
    failure,
    text: () => textOf(tree),
    notes: () =>
      flatten(tree).flatMap((e) =>
        e.type === InlineMarkdown ? [(e.props as unknown as { body: string }).body] : [],
      ),
    draw,
    load: (draft: Record<string, unknown>) => {
      const el = panel();
      if (!el) throw new Error('no creator panel rendered');
      el.props.onLoad(draft);
      draw();
    },
    save: async (values: Record<string, unknown> = FLAT) => {
      await form().props.onSubmit(values);
      draw();
    },
    edit: (values: Record<string, unknown>) => {
      form().props.onValuesChange(values);
      draw();
    },
    clickReload: async () => {
      const button = reload();
      if (!button?.props.onClick) throw new Error('no Reload button to click');
      button.props.onClick();
      await flush();
      draw();
    },
  };
}

beforeEach(() => {
  router.push.mockReset();
  for (const fn of Object.values(api)) fn.mockReset();
  api.getTaskTypeCatalog.mockResolvedValue(TEST_CATALOG);
  api.getAdminTaskType.mockResolvedValue({
    taskType: ROW,
    availability: AVAILABLE,
    compositionIssues: [],
  });
});

describe('TaskTypeEditor save', () => {
  it('marks a cleared Sort order dirty, resets Saved, and keeps it empty on draft load', async () => {
    const row = { ...ROW, sortOrder: 7 };
    api.getAdminTaskType.mockResolvedValue({
      taskType: row,
      availability: AVAILABLE,
      compositionIssues: [],
    });
    api.updateTaskType.mockResolvedValue({ taskType: row });
    const view = await mount();
    const values = { ...FLAT, displayName: row.displayName, sortOrder: 7 };
    view.edit(values);
    await view.save(values);
    expect(view.text()).toContain('Saved.');
    expect(guard.dirty.at(-1)).toBe(false);

    const { sortOrder: _cleared, ...cleared } = values;
    view.edit(cleared);
    expect(guard.dirty.at(-1)).toBe(true);
    expect(view.text()).not.toContain('Saved.');

    view.load(promptDraft('tt-x'));
    expect(view.form().props.initialValues.sortOrder).toBe('');
  });

  it('sends the updatedAt of the row it loaded as the precondition', async () => {
    api.updateTaskType.mockResolvedValue({ taskType: { ...ROW, displayName: 'Mine' } });
    const view = await mount();
    expect(view.form().props.submitDisabled).toBe(false);
    await view.save();
    expect(api.updateTaskType).toHaveBeenCalledTimes(1);
    expect(api.updateTaskType).toHaveBeenCalledWith('tt-x', {
      displayName: 'Mine',
      expectedUpdatedAt: ROW.updatedAt,
    });
  });

  it('sends the updatedAt of the row the last save returned on the next save', async () => {
    const saved = { ...ROW, displayName: 'Mine', updatedAt: '2026-10-14T12:10:00.000Z' };
    api.updateTaskType.mockResolvedValue({ taskType: saved });
    const view = await mount();
    await view.save();
    await view.save({ ...FLAT, displayName: 'Mine again' });
    expect(api.updateTaskType.mock.calls.map(([, body]) => body.expectedUpdatedAt)).toEqual([
      ROW.updatedAt,
      saved.updatedAt,
    ]);
  });

  it('sends the step list alone for a removal, leaving the preset and loop-limit prune to the api', async () => {
    api.updateTaskType.mockResolvedValue({ taskType: ROW });
    const view = await mount();
    const kept = [WORKTREE, IMPLEMENT];
    view.composer().props.onStepIdsChange(kept);
    view.composer().props.onLoopLimitsChange({});
    view.draw();
    await view.save({ ...FLAT, displayName: 'Type X' });
    expect(api.updateTaskType).toHaveBeenCalledWith('tt-x', {
      stepIds: kept,
      expectedUpdatedAt: ROW.updatedAt,
    });
  });
});

describe('TaskTypeEditor when the type was changed elsewhere', () => {
  it('shows the notice with Reload instead of an error, disables Save, and does not retry', async () => {
    api.updateTaskType.mockRejectedValue(refusal(THEIRS));
    const view = await mount();
    view.edit(FLAT);
    await view.save();
    expect(api.updateTaskType).toHaveBeenCalledTimes(1);
    expect(view.notice()).toBeDefined();
    expect(textOf(view.notice())).toContain('This task type was changed elsewhere');
    expect(view.reload()).toBeDefined();
    expect(view.form().props.errorMessage).toBeNull();
    expect(view.form().props.submitDisabled).toBe(true);
    expect(view.text()).not.toContain('Saved.');
    expect(guard.dirty.at(-1)).toBe(true);
  });

  it('replaces the editor with the returned row on Reload, dropping the unsaved edits', async () => {
    api.updateTaskType.mockRejectedValue(refusal(THEIRS));
    const view = await mount();
    const before = view.form().key;
    view.edit(FLAT);
    await view.save();
    await view.clickReload();
    expect(view.notice()).toBeUndefined();
    expect(view.form().props.initialValues).toMatchObject({ displayName: 'Theirs' });
    expect(view.form().key).not.toBe(before);
    expect(view.composer().props.stepIds).toEqual(THEIRS.stepIds);
    expect(view.form().props.submitDisabled).toBe(false);
    expect(guard.dirty.at(-1)).toBe(false);
    expect(api.updateTaskType).toHaveBeenCalledTimes(1);
  });

  it('moves the focus to the heading on Reload, since the button that held it is gone', async () => {
    api.updateTaskType.mockRejectedValue(refusal(THEIRS));
    const view = await mount();
    view.edit(FLAT);
    await view.save();
    const focus = vi.fn();
    const heading = view.heading();
    expect(heading?.props.tabIndex).toBe(-1);
    heading!.props.ref!.current = { focus };
    await view.clickReload();
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('refreshes the availability on Reload and saves from the returned row afterwards', async () => {
    api.updateTaskType.mockRejectedValueOnce(refusal(THEIRS));
    api.updateTaskType.mockResolvedValueOnce({ taskType: { ...THEIRS, displayName: 'Mine' } });
    const view = await mount();
    view.edit(FLAT);
    await view.save();
    expect(api.getAdminTaskType).toHaveBeenCalledTimes(1);
    api.getAdminTaskType.mockResolvedValue({
      taskType: THEIRS,
      availability: { available: false, reason: 'disabled' },
      compositionIssues: [],
    });
    await view.clickReload();
    expect(api.getAdminTaskType).toHaveBeenCalledTimes(2);
    expect(view.text()).toContain('Unavailable: disabled');
    await view.save();
    expect(api.updateTaskType.mock.calls.at(-1)).toEqual([
      'tt-x',
      { displayName: 'Mine', expectedUpdatedAt: THEIRS.updatedAt },
    ]);
  });

  it('keeps showing an ordinary failure as an error, with no notice', async () => {
    api.updateTaskType.mockRejectedValue(
      Object.assign(new Error('Cannot change slug on this task type'), { status: 400, body: {} }),
    );
    const view = await mount();
    await view.save();
    expect(view.notice()).toBeUndefined();
    expect(view.form().props.errorMessage).toBe('Cannot change slug on this task type');
  });
});

const tool = {
  name: 'repo_status',
  description: 'Fetches the status.',
  action: 'http-get' as const,
  url: 'https://example.com/status',
  query: [],
  params: [],
  timeoutMs: 10_000,
  maxResponseBytes: 20_000,
};
const LISTED = 'custom.tt-x.list';
const WITH_TOOLS: AdminTaskType = {
  ...ROW,
  stepIds: [LISTED],
  preAnswerDefaults: {},
  stepLoopLimitDefaults: {},
  promptSteps: {
    list: {
      slug: 'list',
      title: 'List',
      template: 'List TODOs.',
      capabilities: [],
      tools: [tool],
      timeoutMs: 600_000,
      description: 'Kept note',
    },
  },
};
const promptDraft = (slug: string, over: Record<string, unknown> = {}) => ({
  slug,
  displayName: 'Drafted name',
  description: 'Drafted description',
  requiresRepository: true,
  stepIds: [`custom.${slug}.list`],
  promptSteps: {
    list: {
      slug: 'list',
      title: 'Drafted step',
      template: 'List every TODO for {{task.title}}.',
      capabilities: ['tool_use'],
      timeoutMs: 300_000,
    },
  },
  ...over,
});

describe('TaskTypeEditor creator panel', () => {
  it('is offered on the create page, with the editor as the agent should read it', async () => {
    const view = await mount(null);
    const panel = view.panel();
    expect(panel?.props.slug).toBeNull();
    expect(panel?.props.editorState).toEqual({
      slug: '',
      displayName: '',
      description: '',
      requiresRepository: true,
      stepIds: [],
      stepLoopLimitDefaults: {},
      promptSteps: {},
    });
  });

  it('is offered on a custom type, which sends the slug of the type although the form holds none', async () => {
    const view = await mount();
    const panel = view.panel();
    expect(panel?.props.slug).toBe('tt-x');
    expect(panel?.props.editorState).toMatchObject({
      slug: 'tt-x',
      displayName: 'Type X',
      stepIds: ROW.stepIds,
      stepLoopLimitDefaults: { [VALIDATE]: 3 },
    });
  });

  it('keeps all but the draftable parts of a prompt step out of what the agent reads', async () => {
    api.getAdminTaskType.mockResolvedValue({
      taskType: WITH_TOOLS,
      availability: AVAILABLE,
      compositionIssues: [],
    });
    const view = await mount();
    const state = JSON.stringify(view.panel()?.props.editorState);
    expect(state).toContain('List TODOs.');
    expect(state).not.toContain('Kept note');
    expect(state).not.toContain('repo_status');
  });

  it('is not offered on a built-in type, a module type, or to someone the api refuses', async () => {
    for (const source of ['builtin', 'module:statistics']) {
      api.getAdminTaskType.mockResolvedValue({
        taskType: { ...ROW, source, editableFields: ['displayName', 'sortOrder'] },
        availability: AVAILABLE,
        compositionIssues: [],
      });
      expect((await mount()).panel()).toBeUndefined();
    }
    api.getTaskTypeCatalog.mockRejectedValue(
      Object.assign(new Error('Admin access required'), { status: 403 }),
    );
    const refused = await mount(null);
    expect(refused.panel()).toBeUndefined();
    expect(refused.failure()?.message).toBe('Admin access required');
  });
});

describe('TaskTypeEditor loading a draft', () => {
  it('shows it on the create page as unsaved changes, and writes nothing', async () => {
    const view = await mount(null);
    const before = view.form().key;
    view.load(promptDraft('todo-audit'));
    expect(view.form().key).not.toBe(before);
    expect(view.form().props.initialValues).toMatchObject({
      slug: 'todo-audit',
      displayName: 'Drafted name',
      description: 'Drafted description',
      requiresRepository: true,
    });
    expect(view.composer().props.stepIds).toEqual(['custom.todo-audit.list']);
    expect(view.form().props.submitDisabled).toBe(false);
    expect(guard.dirty.at(-1)).toBe(true);
    expect(api.createTaskType).not.toHaveBeenCalled();
    expect(api.updateTaskType).not.toHaveBeenCalled();
    expect(api.getAdminTaskType).not.toHaveBeenCalled();
  });

  it('hands the agent what is loaded on its next message', async () => {
    const view = await mount(null);
    view.load(promptDraft('todo-audit'));
    expect(view.panel()?.props.editorState).toMatchObject({
      slug: 'todo-audit',
      displayName: 'Drafted name',
      stepIds: ['custom.todo-audit.list'],
    });
  });

  it('saves a loaded draft, after an edit by hand, with the Save of the create page', async () => {
    api.createTaskType.mockResolvedValue({ taskType: ROW });
    const view = await mount(null);
    view.load(promptDraft('todo-audit'));
    view.edit({ displayName: 'Edited by hand' });
    await view.save({
      slug: 'todo-audit',
      displayName: 'Edited by hand',
      description: 'Drafted description',
      requiresRepository: true,
      enabled: true,
      selectable: true,
      sortOrder: 0,
    });
    expect(api.createTaskType).toHaveBeenCalledTimes(1);
    expect(api.createTaskType).toHaveBeenCalledWith({
      slug: 'todo-audit',
      displayName: 'Edited by hand',
      description: 'Drafted description',
      stepIds: ['custom.todo-audit.list'],
      promptSteps: {
        list: {
          slug: 'list',
          title: 'Drafted step',
          template: 'List every TODO for {{task.title}}.',
          capabilities: ['tool_use'],
          tools: [],
          timeoutMs: 300_000,
        },
      },
      requiresRepository: true,
      selectable: true,
      enabled: true,
      sortOrder: 0,
    });
  });

  it('stops the create page resuming its conversation once the type is created, and only then', async () => {
    const store = new Map([
      [draftStorageKey(null), 'task-new'],
      [draftStorageKey('other'), 'task-other'],
    ]);
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key),
      },
    });
    const values = {
      slug: 'todo-audit',
      displayName: 'Drafted name',
      description: 'Drafted description',
      requiresRepository: true,
      enabled: true,
      selectable: true,
      sortOrder: 0,
    };
    try {
      api.createTaskType.mockRejectedValueOnce(new Error('Slug taken'));
      const failed = await mount(null);
      failed.load(promptDraft('todo-audit'));
      await failed.save(values);
      expect(store.get(draftStorageKey(null))).toBe('task-new');

      api.createTaskType.mockResolvedValueOnce({ taskType: ROW });
      const view = await mount(null);
      view.load(promptDraft('todo-audit'));
      await view.save(values);
      expect(api.createTaskType).toHaveBeenCalledTimes(2);
      expect(store.has(draftStorageKey(null))).toBe(false);
      expect(store.get(draftStorageKey('other'))).toBe('task-other');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows it on a saved type as unsaved changes against the saved row, under the saved slug', async () => {
    const view = await mount();
    const before = view.form().key;
    view.load(promptDraft('somebody-else'));
    expect(view.form().key).not.toBe(before);
    expect(view.form().props.initialValues).toMatchObject({ displayName: 'Drafted name' });
    expect(view.form().props.initialValues).not.toHaveProperty('slug');
    expect(view.panel()?.props.editorState).toMatchObject({ slug: 'tt-x' });
    expect(view.composer().props.stepIds).toEqual(['custom.tt-x.list']);
    expect(guard.dirty.at(-1)).toBe(true);
    expect(api.updateTaskType).not.toHaveBeenCalled();
  });

  it('saves a loaded draft to a saved type as the difference from the row, keeping the tools it had', async () => {
    api.getAdminTaskType.mockResolvedValue({
      taskType: WITH_TOOLS,
      availability: AVAILABLE,
      compositionIssues: [],
    });
    api.updateTaskType.mockResolvedValue({ taskType: WITH_TOOLS });
    const view = await mount();
    view.load(promptDraft('tt-x', { description: '' }));
    await view.save({ ...FLAT, displayName: 'Drafted name' });
    expect(api.updateTaskType).toHaveBeenCalledTimes(1);
    const [slug, body] = api.updateTaskType.mock.calls[0]!;
    expect(slug).toBe('tt-x');
    expect(body).toMatchObject({ displayName: 'Drafted name', expectedUpdatedAt: ROW.updatedAt });
    expect(body.stepIds).toBeUndefined();
    expect(body.promptSteps.list).toMatchObject({
      title: 'Drafted step',
      template: 'List every TODO for {{task.title}}.',
      tools: [tool],
      description: 'Kept note',
      timeoutMs: 300_000,
    });
  });

  it('is replaced by the row a Reload brings in', async () => {
    api.updateTaskType.mockRejectedValue(refusal(THEIRS));
    const view = await mount();
    view.load(promptDraft('tt-x'));
    await view.save({ ...FLAT, displayName: 'Drafted name' });
    await view.clickReload();
    expect(view.form().props.initialValues).toMatchObject({ displayName: 'Theirs' });
    expect(view.composer().props.stepIds).toEqual(THEIRS.stepIds);
    expect(guard.dirty.at(-1)).toBe(false);
  });

  it('is replaced by what the next load brings', async () => {
    const view = await mount(null);
    view.load(promptDraft('first-draft'));
    const key = view.form().key;
    view.load(promptDraft('second-draft', { displayName: 'Second' }));
    expect(view.form().key).not.toBe(key);
    expect(view.form().props.initialValues).toMatchObject({
      slug: 'second-draft',
      displayName: 'Second',
    });
    expect(view.composer().props.stepIds).toEqual(['custom.second-draft.list']);
  });
});

describe('TaskTypeEditor loading a draft over a step marked as judging the change', () => {
  const JUDGING: AdminTaskType = {
    ...WITH_TOOLS,
    promptSteps: {
      list: { ...WITH_TOOLS.promptSteps!.list!, tools: [], judgesChange: true },
    },
  };
  const drafted = (slug: string) => ({
    slug,
    title: 'Drafted step',
    template: 'List every TODO for {{task.title}}.',
    capabilities: ['tool_use'],
    timeoutMs: 300_000,
  });
  const renamed = () =>
    promptDraft('tt-x', {
      stepIds: ['custom.tt-x.scan'],
      promptSteps: { scan: drafted('scan') },
    });
  const about = (notes: string[]) => notes.filter((n) => n.includes('Judges the change'));
  const open = async () => {
    api.getAdminTaskType.mockResolvedValue({
      taskType: JUDGING,
      availability: AVAILABLE,
      compositionIssues: [],
    });
    return mount();
  };

  it('says the box was not carried to a renamed step, naming the old and the new one', async () => {
    const view = await open();
    expect(about(view.notes())).toEqual([]);
    view.load(renamed());
    expect(view.composer().props.promptSteps.scan?.judgesChange).toBeUndefined();
    const notes = about(view.notes());
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('`list`');
    expect(notes[0]).toContain('`scan`');
  });

  it('drops the note once the box is ticked on the new step', async () => {
    const view = await open();
    view.load(renamed());
    const steps = view.composer().props.promptSteps;
    view.composer().props.onPromptStepsChange({ scan: { ...steps.scan, judgesChange: true } });
    view.draw();
    expect(about(view.notes())).toEqual([]);
  });

  it('keeps the box, and says nothing, on a step the draft did not rename', async () => {
    const view = await open();
    view.load(promptDraft('tt-x'));
    expect(view.composer().props.promptSteps.list?.judgesChange).toBe(true);
    expect(about(view.notes())).toEqual([]);
  });

  it('says nothing when the draft removes the step and adds none', async () => {
    const view = await open();
    view.load(promptDraft('tt-x', { stepIds: [IMPLEMENT], promptSteps: {} }));
    expect(about(view.notes())).toEqual([]);
  });

  it('says it when the step comes back a load after the one that dropped it', async () => {
    const view = await open();
    view.load(promptDraft('tt-x', { stepIds: [IMPLEMENT], promptSteps: {} }));
    view.load(renamed());
    const notes = about(view.notes());
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('`list`');
    expect(notes[0]).toContain('`scan`');
  });

  it('keeps the note through a further load while the renamed step still lacks the box', async () => {
    const view = await open();
    view.load(renamed());
    view.load(renamed());
    const notes = about(view.notes());
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('`scan`');
  });

  it('forgets the note when the stored type is loaded again', async () => {
    api.updateTaskType.mockRejectedValue(refusal(THEIRS));
    const view = await open();
    view.load(renamed());
    await view.save({ ...FLAT, displayName: 'Drafted name' });
    await view.clickReload();
    expect(about(view.notes())).toEqual([]);
  });
});

describe('TaskTypeEditor leaving the page it saved or deleted from', () => {
  const NEW_VALUES = {
    slug: 'todo-audit',
    displayName: 'Drafted name',
    description: 'Drafted description',
    requiresRepository: true,
    enabled: true,
    selectable: true,
    sortOrder: 0,
  };
  // What the editor last asked of the guard when the router was told to go, once the page had drawn.
  function guardWhenSent(view: Awaited<ReturnType<typeof mount>>) {
    const seen: Array<boolean | undefined> = [];
    router.push.mockImplementation(() => {
      view.draw();
      seen.push(guard.dirty.at(-1));
    });
    return seen;
  }

  it('lets go of the unsaved-changes guard before it goes to the type it created', async () => {
    api.createTaskType.mockResolvedValue({ taskType: ROW });
    const view = await mount(null);
    view.load(promptDraft('todo-audit'));
    expect(guard.dirty.at(-1)).toBe(true);
    const seen = guardWhenSent(view);
    await view.save(NEW_VALUES);
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith('/admin/task-types/todo-audit');
    expect(seen).toEqual([false]);
  });

  it('lets go of the guard before it goes back to the list after a delete', async () => {
    const view = await mount();
    view.edit(FLAT);
    expect(guard.dirty.at(-1)).toBe(true);
    const seen = guardWhenSent(view);
    view.deleteDialog().props.onDeleted('tt-x');
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith('/admin/task-types');
    expect(seen).toEqual([false]);
  });

  it('keeps the guard when the create fails, and goes nowhere', async () => {
    api.createTaskType.mockRejectedValue(new Error('Slug taken'));
    const view = await mount(null);
    view.load(promptDraft('todo-audit'));
    await view.save(NEW_VALUES);
    expect(router.push).not.toHaveBeenCalled();
    expect(guard.dirty.at(-1)).toBe(true);
  });
});

describe('TaskTypeEditor stored tool problems', () => {
  const stale = {
    kind: 'tool-no-longer-valid',
    stepId: LISTED,
    index: 0,
    raw: 'stale_tool',
    start: 0,
    message: 'The tool `stale_tool` no longer passes its checks; fix it or remove it.',
  };
  const shown = (view: Awaited<ReturnType<typeof mount>>) =>
    (view.composer().props as { serverPromptIssues?: unknown }).serverPromptIssues;

  it('W8 hands the composer the problems GET names on a stored tool, before any edit', async () => {
    api.getAdminTaskType.mockResolvedValue({
      taskType: WITH_TOOLS,
      availability: AVAILABLE,
      compositionIssues: [],
      promptStepIssues: [stale],
    });
    const view = await mount();
    expect(shown(view)).toEqual([
      expect.objectContaining({ kind: stale.kind, stepId: LISTED, raw: stale.raw }),
    ]);
    expect(guard.dirty.at(-1)).toBe(false);

    api.getAdminTaskType.mockResolvedValue({
      taskType: WITH_TOOLS,
      availability: AVAILABLE,
      compositionIssues: [],
    });
    expect(shown(await mount())).toEqual([]);
  });
});

describe('TaskTypeEditor required data inputs', () => {
  it('disables save and refuses submission until a dangling required input has a producer', async () => {
    const { SPEC_ROLES, STEP_ROLE_REGISTRY } = await import('@haive/shared/step-outputs');
    const role = SPEC_ROLES.checked,
      contract = STEP_ROLE_REGISTRY[role].contract;
    const producer = 'module.ports.check',
      consumer = 'module.ports.use';
    const steps = [producer, consumer].map((stepId) => ({
      stepId,
      source: 'module:ports',
      title: stepId,
      entry: {
        stepId,
        label: stepId,
        group: 'build',
        dispatchesCli: false,
        requires: [],
        provides: [],
        ...(stepId === producer
          ? { providesRoles: [{ role, contract }] }
          : { consumesRoles: [{ input: 'spec', role, contract, optional: false }] }),
      },
    }));
    api.getTaskTypeCatalog.mockResolvedValue({
      ...TEST_CATALOG,
      steps: [...TEST_CATALOG.steps, ...steps],
      registeredStepIds: [...TEST_CATALOG.registeredStepIds, producer, consumer],
      modules: [{ id: 'ports', name: 'Ports', state: 'loaded' }],
    });
    const view = await mount(null);
    const values = { ...FLAT, slug: 'tt-ports', requiresRepository: false };
    view.edit(values);
    view.composer().props.onStepIdsChange([consumer]);
    view.draw();
    expect(view.form().props.submitDisabled).toBe(true);
    await view.save(values);
    expect(api.createTaskType).not.toHaveBeenCalled();
    view.composer().props.onStepIdsChange([producer, consumer]);
    view.draw();
    expect(view.form().props.submitDisabled).toBe(false);
  });
});

describe('TaskTypeEditor loading a draft that renames a prompt step', () => {
  const KEPT = 'custom.tt-x.kept';
  const SETTINGS = {
    tools: [tool],
    integrations: [{ id: 'tickets', category: 'issue-tracker', access: 'read' as const }],
    description: 'Kept note',
    paramFormSchema: { title: 'Params', fields: [] },
    agentPool: '*' as const,
    judgesChange: true,
  };
  const FULL: AdminTaskType = {
    ...WITH_TOOLS,
    stepIds: [LISTED, KEPT],
    preAnswerDefaults: { [LISTED]: { depth: 1 }, [KEPT]: { depth: 2 } },
    promptSteps: {
      list: { ...WITH_TOOLS.promptSteps!.list!, ...SETTINGS },
      kept: { ...WITH_TOOLS.promptSteps!.list!, slug: 'kept', tools: [], description: undefined },
    },
  };
  const BARE: AdminTaskType = {
    ...WITH_TOOLS,
    promptSteps: {
      list: { ...WITH_TOOLS.promptSteps!.list!, tools: [], description: undefined },
    },
  };
  const drafted = (slug: string) => ({
    slug,
    title: 'Drafted step',
    template: 'List every TODO for {{task.title}}.',
    capabilities: ['tool_use'],
    timeoutMs: 300_000,
  });
  const draftOf = (...slugs: string[]) =>
    promptDraft('tt-x', {
      stepIds: slugs.map((s) => `custom.tt-x.${s}`),
      promptSteps: Object.fromEntries(slugs.map((s) => [s, drafted(s)])),
    });

  type Asked = ReactElement<{
    question: { added: string[]; candidates: { slug: string; settings: string[] }[] };
    onConfirm: (replacements: Map<string, string>) => void;
  }>;

  const open = async (taskType: AdminTaskType = FULL) => {
    api.getAdminTaskType.mockResolvedValue({
      taskType,
      availability: AVAILABLE,
      compositionIssues: [],
    });
    const view = await mount();
    let tree: ReactNode = null;
    const asked = (): Asked | undefined => {
      view.draw();
      hooks.next = 0;
      tree = TaskTypeEditor({ slug: 'tt-x' });
      return flatten(tree).find((e) => 'onConfirm' in e.props) as unknown as Asked | undefined;
    };
    const confirm = (pairs: [string, string][]) => {
      const el = asked();
      expect(el, 'no question to answer').toBeDefined();
      el!.props.onConfirm(new Map(pairs));
      view.draw();
    };
    const step = (slug: string) =>
      view.composer().props.promptSteps[slug] as unknown as Record<string, unknown>;
    const judging = () => view.notes().filter((n) => n.includes('Judges the change'));
    return { view, asked, confirm, step, judging };
  };

  it('asks what the new step replaces, carrying nothing until answered', async () => {
    const { view, asked, step } = await open();
    view.load(draftOf('scan', 'kept'));
    const question = asked()?.props.question;
    expect(question?.added).toEqual(['scan']);
    expect(question?.candidates.map((c) => c.slug)).toEqual(['list']);
    expect([...question!.candidates[0]!.settings].sort()).toEqual(
      [
        'custom tools',
        'integrations',
        'description',
        'parameter form',
        'agent pool',
        'Judges the change',
        'preset answers',
      ].sort(),
    );
    expect(step('scan').tools).toEqual([]);
    for (const key of Object.keys(SETTINGS).filter((k) => k !== 'tools')) {
      expect(step('scan')[key]).toBeUndefined();
    }
  });

  it('carries all the settings on confirm, and drops the question and the judging note', async () => {
    const { view, asked, confirm, step, judging } = await open();
    view.load(draftOf('scan', 'kept'));
    expect(judging()).toHaveLength(1);
    confirm([['scan', 'list']]);
    expect(step('scan')).toMatchObject({ ...SETTINGS, slug: 'scan', title: 'Drafted step' });
    expect(asked()).toBeUndefined();
    expect(judging()).toEqual([]);
  });

  it('carries nothing on "none", and keeps the judging note', async () => {
    const { view, asked, confirm, step, judging } = await open();
    view.load(draftOf('scan', 'kept'));
    confirm([]);
    expect(step('scan').tools).toEqual([]);
    expect(step('scan').description).toBeUndefined();
    expect(asked()).toBeUndefined();
    expect(judging()).toHaveLength(1);
  });

  it('saves the carried settings, with the preset answers under the new id', async () => {
    api.updateTaskType.mockResolvedValue({ taskType: FULL });
    const { view, confirm } = await open();
    view.load(draftOf('scan', 'kept'));
    confirm([['scan', 'list']]);
    await view.save({ ...FLAT, displayName: 'Drafted name' });
    const [, body] = api.updateTaskType.mock.calls[0]!;
    expect(body.promptSteps.scan).toMatchObject({ tools: [tool] });
    expect(body.preAnswerDefaults).toEqual({
      'custom.tt-x.scan': { depth: 1 },
      [KEPT]: { depth: 2 },
    });
  });

  const savedAfter = async (view: Awaited<ReturnType<typeof mount>>) => {
    api.updateTaskType.mockResolvedValue({ taskType: FULL });
    await view.save({ ...FLAT, displayName: 'Drafted name' });
    const [, body] = api.updateTaskType.mock.calls[0]!;
    // Absent from the body means the row keeps what it has.
    return (body.preAnswerDefaults ?? FULL.preAnswerDefaults) as Record<string, unknown>;
  };

  it('keeps the saved preset of a replaced step that comes back beside its replacement', async () => {
    const { view, confirm } = await open();
    view.load(draftOf('scan', 'kept'));
    confirm([['scan', 'list']]);
    view.load(draftOf('list', 'scan', 'kept'));
    expect((await savedAfter(view))[LISTED]).toEqual({ depth: 1 });
  });

  it('keeps the saved preset of a replaced step that comes back without its replacement', async () => {
    const { view, confirm } = await open();
    view.load(draftOf('scan', 'kept'));
    confirm([['scan', 'list']]);
    view.load(draftOf('list', 'kept'));
    expect((await savedAfter(view))[LISTED]).toEqual({ depth: 1 });
  });

  it('carries the preset answers along a chain of renames', async () => {
    const { view, confirm } = await open();
    view.load(draftOf('scan', 'kept'));
    confirm([['scan', 'list']]);
    view.load(draftOf('find', 'kept'));
    confirm([['find', 'scan']]);
    expect((await savedAfter(view))['custom.tt-x.find']).toEqual({ depth: 1 });
  });

  it('gives a slug that comes back later no preset another step took over under it', async () => {
    const { view, confirm } = await open();
    view.load(draftOf('scan', 'kept'));
    confirm([['scan', 'list']]);
    view.load(draftOf('kept'));
    view.load(draftOf('scan', 'kept'));
    expect(Object.keys(await savedAfter(view))).not.toContain('custom.tt-x.scan');
  });

  it('asks when the new step arrives a load after the one that dropped the old', async () => {
    const { view, asked, confirm, step } = await open();
    view.load(draftOf('kept'));
    expect(asked()).toBeUndefined();
    view.load(draftOf('scan', 'kept'));
    confirm([['scan', 'list']]);
    expect(step('scan')).toMatchObject(SETTINGS);
  });

  it('remembers the settings through a step that came back without them', async () => {
    const { view, asked, confirm, step } = await open();
    view.load(draftOf('kept'));
    view.load(draftOf('list', 'kept'));
    view.load(draftOf('scan', 'kept'));
    const candidate = asked()?.props.question.candidates.find((c) => c.slug === 'list');
    expect(candidate).toBeDefined();
    expect(candidate!.settings).toContain('custom tools');
    confirm([['scan', 'list']]);
    expect(step('scan')).toMatchObject(SETTINGS);
  });

  it('asks nothing when the slug is kept', async () => {
    const { view, asked } = await open();
    view.load(draftOf('list', 'kept'));
    expect(asked()).toBeUndefined();
    view.load(draftOf('scan', 'kept'));
    expect(asked()).toBeDefined();
  });

  it('asks nothing when the removed step had no settings', async () => {
    const { view, asked } = await open(BARE);
    view.load(draftOf('scan'));
    expect(view.composer().props.stepIds).toEqual(['custom.tt-x.scan']);
    expect(asked()).toBeUndefined();
  });

  it('forgets it when the stored type is loaded again', async () => {
    api.updateTaskType.mockRejectedValue(refusal(THEIRS));
    const { view, asked } = await open();
    view.load(draftOf('scan', 'kept'));
    expect(asked()).toBeDefined();
    await view.save({ ...FLAT, displayName: 'Drafted name' });
    await view.clickReload();
    expect(asked()).toBeUndefined();
    view.load(draftOf('other'));
    expect(asked()).toBeUndefined();
  });
});

describe('TaskTypeEditor renaming the slug of a new type with a bound prompt input', () => {
  const REVIEW = '08c-code-review';

  const open = async () => {
    const { STEP_ROLES, STEP_ROLE_REGISTRY } = await import('@haive/shared/step-outputs');
    const role = STEP_ROLES.codeReview;
    const contract = STEP_ROLE_REGISTRY[role].contract;
    api.getTaskTypeCatalog.mockResolvedValue({
      ...TEST_CATALOG,
      steps: [
        ...TEST_CATALOG.steps,
        {
          stepId: REVIEW,
          source: 'core',
          title: 'Code review',
          entry: {
            stepId: REVIEW,
            label: 'Code review',
            group: 'check',
            dispatchesCli: true,
            requires: [],
            provides: [],
          },
        },
      ],
      registeredStepIds: [...TEST_CATALOG.registeredStepIds, REVIEW],
    });
    const view = await mount(null);
    const check = {
      slug: 'check',
      title: 'Check',
      template: 'Check this:\n{{role:review}}\n',
      capabilities: [],
      tools: [],
      timeoutMs: 300_000,
      consumesRoles: [{ input: 'review', role, contract, optional: false }],
    };
    const bound = () =>
      (view.composer().props as unknown as { dataRoleBindings: unknown[] }).dataRoleBindings;
    const bind = () => {
      (
        view.composer().props as unknown as {
          onBind: (consumer: string, input: string, producer: string) => void;
        }
      ).onBind('custom.tt-x.check', 'review', REVIEW);
      view.draw();
    };
    const start = () => {
      view.edit({ ...FLAT, slug: 'tt-x' });
      view.composer().props.onPromptStepsChange({ check });
      view.composer().props.onStepIdsChange([WORKTREE, REVIEW, 'custom.tt-x.check']);
      view.draw();
      bind();
    };
    const renamed = {
      executionPath: null,
      consumerStepId: 'custom.tt-y.check',
      input: 'review',
      producerStepId: REVIEW,
    };
    start();
    expect(bound()).toEqual([{ ...renamed, consumerStepId: 'custom.tt-x.check' }]);
    expect(view.form().props.submitDisabled).toBe(false);
    const saves = async () => {
      api.createTaskType.mockResolvedValue({ taskType: ROW });
      expect(bound()).toEqual([renamed]);
      expect(view.form().props.submitDisabled).toBe(false);
      await view.save({ ...FLAT, slug: 'tt-y' });
      expect(api.createTaskType).toHaveBeenCalledTimes(1);
      expect(api.createTaskType.mock.calls[0]![0].dataRoleBindings).toEqual([renamed]);
    };
    const asked = () => {
      view.draw();
      hooks.next = 0;
      const tree = TaskTypeEditor({ slug: null });
      return flatten(tree).find((e) => 'onConfirm' in e.props) as unknown as
        | ReactElement<{
            question: { candidates: { slug: string; settings: string[] }[] };
            onConfirm: (replacements: Map<string, string>) => void;
          }>
        | undefined;
    };
    const { tools: _tools, ...fields } = check;
    // The draft renames the bound step and names nothing of its binding.
    const renamedStep = {
      slug: 'tt-x',
      displayName: 'Mine',
      description: '',
      requiresRepository: true,
      stepIds: [WORKTREE, REVIEW, 'custom.tt-x.verify'],
      promptSteps: { verify: { ...fields, slug: 'verify' } },
    };
    const underVerify = { ...renamed, consumerStepId: 'custom.tt-x.verify' };
    return { view, check, saves, bound, asked, renamedStep, underVerify };
  };

  it('moves the binding to the step confirmed to replace the bound one', async () => {
    const { view, bound, asked, renamedStep, underVerify } = await open();
    view.load(renamedStep);
    expect(view.form().props.submitDisabled).toBe(true);
    const card = asked();
    expect(card?.props.question.candidates).toEqual([
      { slug: 'check', settings: ['input bindings'] },
    ]);
    card!.props.onConfirm(new Map([['verify', 'check']]));
    view.draw();
    expect(bound()).toEqual([underVerify]);
    expect(view.form().props.submitDisabled).toBe(false);
    api.createTaskType.mockResolvedValue({ taskType: ROW });
    await view.save({ ...FLAT, slug: 'tt-x' });
    expect(api.createTaskType.mock.calls[0]![0].dataRoleBindings).toEqual([underVerify]);
  });

  it('keeps the binding through an edit made before the replacement arrives', async () => {
    const { view, bound, asked, renamedStep, underVerify } = await open();
    view.load({ ...renamedStep, stepIds: [WORKTREE, REVIEW], promptSteps: {} });
    view.composer().props.onStepIdsChange([WORKTREE, REVIEW, VALIDATE]);
    view.draw();
    view.load({ ...renamedStep, stepIds: [WORKTREE, REVIEW, VALIDATE, 'custom.tt-x.verify'] });
    asked()!.props.onConfirm(new Map([['verify', 'check']]));
    view.draw();
    expect(bound()).toEqual([underVerify]);
  });

  it('keeps the binding through a step edit made before the question is answered', async () => {
    const { view, bound, asked, renamedStep, underVerify } = await open();
    view.load(renamedStep);
    view.composer().props.onStepIdsChange([WORKTREE, REVIEW, VALIDATE, 'custom.tt-x.verify']);
    view.draw();
    asked()!.props.onConfirm(new Map([['verify', 'check']]));
    view.draw();
    expect(bound()).toEqual([underVerify]);
  });

  it('moves the binding when the slug is edited', async () => {
    const { view, saves } = await open();
    view.edit({ slug: 'tt-y' });
    await saves();
  });

  it('moves the binding when a loaded draft brings the new slug', async () => {
    const { view, check, saves } = await open();
    const { tools: _tools, ...drafted } = check;
    view.load({
      slug: 'tt-y',
      displayName: 'Mine',
      description: '',
      requiresRepository: true,
      stepIds: [WORKTREE, REVIEW, 'custom.tt-y.check'],
      promptSteps: { check: drafted },
    });
    await saves();
  });
});

describe('TaskTypeEditor loading a draft that moves a step onto another slug', () => {
  const KEPT = 'custom.tt-x.kept';
  const A = 'List TODOs.';
  const B = 'Summarise the repository.';
  const SETTINGS = {
    tools: [tool],
    integrations: [{ id: 'tickets', category: 'issue-tracker', access: 'read' as const }],
    description: 'Kept note',
    paramFormSchema: { title: 'Params', fields: [] },
    agentPool: '*' as const,
    judgesChange: true,
  };
  const bare = { ...WITH_TOOLS.promptSteps!.list!, tools: [], description: undefined };
  const TWO: AdminTaskType = {
    ...WITH_TOOLS,
    stepIds: [LISTED, KEPT],
    preAnswerDefaults: { [LISTED]: { depth: 1 }, [KEPT]: { depth: 2 } },
    promptSteps: {
      list: { ...bare, ...SETTINGS, template: A },
      kept: { ...bare, slug: 'kept', template: B },
    },
  };
  const draftOf = (templates: Record<string, string>) =>
    promptDraft('tt-x', {
      stepIds: Object.keys(templates).map((s) => `custom.tt-x.${s}`),
      promptSteps: Object.fromEntries(
        Object.entries(templates).map(([slug, template]) => [
          slug,
          { slug, title: slug, template, capabilities: [], timeoutMs: 300_000 },
        ]),
      ),
    });

  type Question = {
    added: string[];
    moved?: { slug: string; own: string[]; sources: { slug: string; settings: string[] }[] }[];
  };
  type Asked = ReactElement<{
    question: Question;
    onConfirm: (replacements: Map<string, string>) => void;
  }>;

  const open = async (taskType: AdminTaskType = TWO) => {
    api.getAdminTaskType.mockResolvedValue({
      taskType,
      availability: AVAILABLE,
      compositionIssues: [],
    });
    api.updateTaskType.mockResolvedValue({ taskType });
    const view = await mount();
    const asked = (): Asked | undefined => {
      view.draw();
      hooks.next = 0;
      const tree = TaskTypeEditor({ slug: 'tt-x' });
      return flatten(tree).find((e) => 'onConfirm' in e.props) as unknown as Asked | undefined;
    };
    const confirm = (pairs: [string, string][]) => {
      const el = asked();
      expect(el, 'no question to answer').toBeDefined();
      el!.props.onConfirm(new Map(pairs));
      view.draw();
    };
    const step = (slug: string) =>
      view.composer().props.promptSteps[slug] as unknown as Record<string, unknown>;
    const savedBody = async () => {
      await view.save({ ...FLAT, displayName: 'Drafted name' });
      return api.updateTaskType.mock.calls[0]![1];
    };
    return { view, asked, confirm, step, savedBody };
  };

  it('asks which settings the kept slug keeps, carrying nothing until answered', async () => {
    const { view, asked, step } = await open();
    view.load(draftOf({ kept: A }));
    const question = asked()?.props.question;
    expect(question?.added).toEqual([]);
    expect(question?.moved?.map((m) => [m.slug, m.own, m.sources.map((s) => s.slug)])).toEqual([
      ['kept', ['preset answers'], ['list']],
    ]);
    expect(step('kept').description).toBeUndefined();
  });

  it('gives the kept slug the settings and presets of the step that moved onto it', async () => {
    const { view, asked, confirm, step, savedBody } = await open();
    view.load(draftOf({ kept: A }));
    confirm([['kept', 'list']]);
    expect(step('kept')).toMatchObject({ ...SETTINGS, slug: 'kept', template: A });
    expect(asked()).toBeUndefined();
    expect((await savedBody()).preAnswerDefaults).toEqual({ [KEPT]: { depth: 1 } });
  });

  it('leaves the kept slug as it is on "keep its own"', async () => {
    const { view, asked, confirm, step, savedBody } = await open();
    view.load(draftOf({ kept: A }));
    confirm([]);
    expect(step('kept').tools).toEqual([]);
    expect(step('kept').description).toBeUndefined();
    expect(asked()).toBeUndefined();
    expect((await savedBody()).preAnswerDefaults).toBeUndefined();
  });

  it('swaps settings and presets when two templates swap slugs', async () => {
    const { view, asked, confirm, step, savedBody } = await open();
    view.load(draftOf({ list: B, kept: A }));
    expect(asked()?.props.question.moved?.map((m) => m.slug)).toEqual(['list', 'kept']);
    confirm([
      ['kept', 'list'],
      ['list', 'kept'],
    ]);
    expect(step('kept')).toMatchObject(SETTINGS);
    expect(step('list').tools).toEqual([]);
    for (const key of Object.keys(SETTINGS).filter((k) => k !== 'tools')) {
      expect(step('list')[key]).toBeUndefined();
    }
    expect(asked()).toBeUndefined();
    expect((await savedBody()).preAnswerDefaults).toEqual({
      [LISTED]: { depth: 2 },
      [KEPT]: { depth: 1 },
    });
  });

  it('drops the bindings of a step removed by hand while the question offers it', async () => {
    const binding = {
      executionPath: null,
      consumerStepId: LISTED,
      input: 'review',
      // A producer that stays listed, so that only the consumer's removal decides.
      producerStepId: KEPT,
    };
    const { view, asked } = await open({ ...TWO, dataRoleBindings: [binding] });
    view.load(draftOf({ list: B, kept: A }));
    expect(asked()?.props.question.moved).toBeDefined();
    const bindings = () =>
      (view.composer().props as unknown as { dataRoleBindings: unknown[] }).dataRoleBindings;
    expect(bindings()).toEqual([binding]);
    view.composer().props.onStepIdsChange([KEPT]);
    view.draw();
    expect(bindings()).toEqual([]);
  });

  it('drops the judging note once the box has moved onto the kept slug', async () => {
    const { view, confirm } = await open();
    // The ticked step is gone, its text is on the kept slug, and another step is new.
    view.load(draftOf({ kept: A, extra: 'Something new.' }));
    const judging = () => view.notes().filter((n) => n.includes('Judges the change'));
    expect(judging()).toHaveLength(1);
    confirm([['kept', 'list']]);
    expect(judging()).toEqual([]);
  });

  it('copies the preset answers a source holds after an earlier confirmation', async () => {
    const noted = (slug: string, template: string, description: string) => ({
      ...bare,
      slug,
      template,
      description,
    });
    const THIRD = 'custom.tt-x.third';
    const THREE: AdminTaskType = {
      ...TWO,
      stepIds: [LISTED, KEPT, THIRD],
      preAnswerDefaults: { [LISTED]: { depth: 1 }, [KEPT]: { depth: 2 }, [THIRD]: { depth: 1 } },
      promptSteps: {
        list: noted('list', A, 'shared'),
        kept: noted('kept', B, 'other'),
        third: noted('third', 'Count the files.', 'shared'),
      },
    };
    const { view, confirm, savedBody } = await open(THREE);
    // third holds what list holds, so it is asked only once the swap has changed list.
    view.load(draftOf({ list: B, kept: A, third: A }));
    confirm([
      ['kept', 'list'],
      ['list', 'kept'],
    ]);
    confirm([['third', 'list']]);
    expect((await savedBody()).preAnswerDefaults).toEqual({
      [LISTED]: { depth: 2 },
      [KEPT]: { depth: 1 },
      [THIRD]: { depth: 2 },
    });
  });

  it('warns before leaving while only the preset answers taken over are unsaved', async () => {
    const plain = (slug: string, template: string) => ({
      slug,
      title: slug,
      template,
      capabilities: [],
      tools: [],
      timeoutMs: 300_000,
    });
    const alike = { ...TWO, promptSteps: { list: plain('list', A), kept: plain('kept', B) } };
    const { view, confirm } = await open(alike);
    const backAsSaved = () => {
      view.load(draftOf({ list: A, kept: B }));
      view.edit({ ...FLAT, displayName: 'Type X' });
    };
    backAsSaved();
    expect(guard.dirty.at(-1)).toBe(false);
    view.load(draftOf({ list: B, kept: A }));
    confirm([
      ['kept', 'list'],
      ['list', 'kept'],
    ]);
    backAsSaved();
    // The templates are back and each slug keeps its own, so the swapped answers are what differs.
    confirm([]);
    expect(guard.dirty.at(-1)).toBe(true);
  });

  it('asks nothing when a kept step is rewritten with text no step had', async () => {
    const { view, asked } = await open();
    view.load(draftOf({ list: A, kept: 'Something new.' }));
    expect(view.composer().props.stepIds).toEqual([LISTED, KEPT]);
    expect(asked()).toBeUndefined();
  });

  it('asks nothing when both steps hold the same settings', async () => {
    const { view, asked } = await open({
      ...TWO,
      preAnswerDefaults: { [LISTED]: { depth: 1 }, [KEPT]: { depth: 1 } },
      promptSteps: {
        list: { ...bare, ...SETTINGS, template: A },
        kept: { ...bare, ...SETTINGS, slug: 'kept', template: B },
      },
    });
    view.load(draftOf({ list: B, kept: A }));
    expect(view.composer().props.stepIds).toEqual([LISTED, KEPT]);
    expect(asked()).toBeUndefined();
  });

  it('asks when the text lands a load after the drop, and keeps asking through a later edit', async () => {
    const { view, asked, confirm, step } = await open();
    view.load(draftOf({ kept: B }));
    expect(asked()).toBeUndefined();
    view.load(draftOf({ kept: A }));
    expect(asked()?.props.question.moved?.map((m) => m.slug)).toEqual(['kept']);
    view.load(draftOf({ kept: `${A} Count them.` }));
    expect(asked()?.props.question.moved?.map((m) => m.slug)).toEqual(['kept']);
    confirm([['kept', 'list']]);
    expect(step('kept')).toMatchObject({ ...SETTINGS, template: `${A} Count them.` });
  });

  it('asks nothing once a later load puts both texts back', async () => {
    const { view, asked } = await open();
    view.load(draftOf({ list: B, kept: A }));
    expect(asked()).toBeDefined();
    view.load(draftOf({ list: A, kept: B }));
    expect(asked()).toBeUndefined();
  });
});
