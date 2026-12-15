import { describe, expect, it, vi } from 'vitest';
import { moduleTaskTabs } from './module-task-tabs';

const tab = { id: 'results', label: 'Results', component: 'results', taskTypes: ['acme__sync'] };
const module = { id: 'acme', compiledWeb: true, taskTabs: [tab] };
const task = { id: 'a', type: 'acme__sync' };
const loaders = { acme: vi.fn(async () => ({ default: {} })) };

describe('moduleTaskTabs', () => {
  it('returns exact own types with a collision-free selection key, without loading code', () => {
    expect(moduleTaskTabs(task, [module], 'a', loaders)).toEqual([
      { ...tab, moduleId: 'acme', key: 'module:acme:results', load: loaders.acme },
    ]);
    expect(loaders.acme).not.toHaveBeenCalled();
  });
  it.each(['workflow', 'acme__sync-extra', 'other__sync'])('refuses unrelated type %s', (type) => {
    expect(moduleTaskTabs({ ...task, type }, [module], 'a', loaders)).toEqual([]);
  });
  it('refuses a foreign selector even if metadata lists the exact type', () => {
    expect(
      moduleTaskTabs(
        { ...task, type: 'other__sync' },
        [{ ...module, taskTabs: [{ ...tab, taskTypes: ['other__sync'] }] }],
        'a',
        loaders,
      ),
    ).toEqual([]);
  });
  it('requires the current route task, listed permitted module, metadata and loader', () => {
    for (const result of [
      moduleTaskTabs(null, [module], 'a', loaders),
      moduleTaskTabs(task, [module], 'b', loaders),
      moduleTaskTabs(task, null, 'a', loaders),
      moduleTaskTabs(task, [], 'a', loaders),
      moduleTaskTabs(task, [{ ...module, compiledWeb: false }], 'a', loaders),
      moduleTaskTabs(task, [{ id: 'acme', compiledWeb: true }], 'a', loaders),
      moduleTaskTabs(task, [module], 'a', {}),
      moduleTaskTabs(
        { id: 'a', type: 'constructor__sync' },
        [
          {
            id: 'constructor',
            compiledWeb: true,
            taskTabs: [{ ...tab, taskTypes: ['constructor__sync'] }],
          },
        ],
        'a',
        {},
      ),
    ])
      expect(result).toEqual([]);
  });
  it('keeps the same local tab id independent across modules', () => {
    const other = { ...module, id: 'other', taskTabs: [{ ...tab, taskTypes: ['other__sync'] }] };
    expect(
      moduleTaskTabs({ ...task, type: 'other__sync' }, [module, other], 'a', {
        ...loaders,
        other: loaders.acme,
      }).map((t) => t.key),
    ).toEqual(['module:other:results']);
  });
});
