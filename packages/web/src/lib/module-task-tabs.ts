import { moduleIdOfTaskTypeSlug } from '@haive/shared/modularity';
import type { ModuleWebExports } from '@haive/web-kit/host';
import type { ModuleSummary, ModuleTaskTab, Task } from './api-client';

export type ModuleTaskTabKey = `module:${string}:${string}`;
export type ModuleTaskTabLoader = () => Promise<ModuleWebExports>;
export type EligibleModuleTaskTab = ModuleTaskTab & {
  moduleId: string;
  key: ModuleTaskTabKey;
  load: ModuleTaskTabLoader;
};

/** Visibility is based on the exact stored type, never on a run-list member or a prefix. */
export function moduleTaskTabs(
  task: Pick<Task, 'id' | 'type'> | null,
  modules: readonly Pick<ModuleSummary, 'id' | 'compiledWeb' | 'taskTabs'>[] | null,
  routeId: string,
  loaders: Readonly<Record<string, ModuleTaskTabLoader>>,
): EligibleModuleTaskTab[] {
  if (!task || task.id !== routeId || !modules) return [];
  const owner = moduleIdOfTaskTypeSlug(task.type);
  return modules.flatMap((module) => {
    if (module.id !== owner || module.compiledWeb !== true || !Object.hasOwn(loaders, module.id))
      return [];
    return (module.taskTabs ?? [])
      .filter((tab) => tab.taskTypes.includes(task.type))
      .map((tab) => ({
        ...tab,
        moduleId: module.id,
        key: `module:${module.id}:${tab.id}` as ModuleTaskTabKey,
        load: loaders[module.id]!,
      }));
  });
}
