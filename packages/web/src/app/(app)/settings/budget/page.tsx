'use client';

import { TaskBudgetSettings } from '@/components/task-budget';
import { usePageTitle } from '@/lib/use-page-title';

export default function BudgetSettingsPage() {
  usePageTitle('Task budget');
  return <TaskBudgetSettings />;
}
