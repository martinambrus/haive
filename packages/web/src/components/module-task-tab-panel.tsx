'use client';

import { Component, lazy, Suspense, useMemo, useState, type ReactNode } from 'react';
import { api } from '@/lib/api-client';
import type { EligibleModuleTaskTab } from '@/lib/module-task-tabs';
import { MarkdownView } from '@/components/markdown/markdown-view';
import { Button } from '@/components/ui';

class TaskTabBoundary extends Component<
  { children: ReactNode; onRetry: () => void },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (this.state.failed)
      return (
        <div role="alert" className="space-y-2">
          <MarkdownView body="Unable to load this tab." />
          <Button onClick={this.props.onRetry}>Retry</Button>
        </div>
      );
    return this.props.children;
  }
}

/** Mount only when selected, keyed by task/module/tab at the task page. */
export function ModuleTaskTabPanel({
  tab,
  taskId,
}: {
  tab: EligibleModuleTaskTab;
  taskId: string;
}) {
  const [attempt, setAttempt] = useState(0);
  // Outside Suspense so the lazy identity survives its first suspended render. A retry discards
  // React.lazy's cached rejection as well as the boundary's failure state.
  const Panel = useMemo(
    () =>
      lazy(async () => {
        const web = await tab.load();
        if (!web.taskTabs || !Object.hasOwn(web.taskTabs, tab.component))
          throw new Error('Missing task tab export');
        const component = web.taskTabs[tab.component];
        if (component === undefined || component === null)
          throw new Error('Missing task tab component');
        return { default: component };
      }),
    [tab.load, tab.component, attempt],
  );

  return (
    <TaskTabBoundary key={attempt} onRetry={() => setAttempt((value) => value + 1)}>
      <Suspense fallback={<MarkdownView body="Loading tab…" />}>
        <Panel moduleId={tab.moduleId} taskId={taskId} api={api} MarkdownView={MarkdownView} />
      </Suspense>
    </TaskTabBoundary>
  );
}
