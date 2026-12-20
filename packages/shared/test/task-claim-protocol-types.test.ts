import { expectTypeOf, it } from 'vitest';
import { schema } from '@haive/database';
import type {
  TaskClaimDependencyState,
  TaskClaimUnitKind,
  TaskClaimReleaseOutcome,
  TaskClaimParkState,
} from '../src/task-claim-paths.js';

it('exports closed protocol states matching the persisted rows', () => {
  expectTypeOf<TaskClaimDependencyState>().toEqualTypeOf<
    'unresolved' | 'released' | 'proceeded' | 'superseded' | 'bypassed'
  >();
  expectTypeOf<TaskClaimUnitKind>().toEqualTypeOf<'dag_issue' | 'single'>();
  expectTypeOf<TaskClaimReleaseOutcome>().toEqualTypeOf<'landed' | 'ended_without_landing'>();
  expectTypeOf<TaskClaimParkState>().toEqualTypeOf<
    'waiting' | 'resuming' | 'released' | 'proceeded' | 'superseded' | 'bypassed'
  >();
  expectTypeOf<
    typeof schema.taskClaimDependencies.$inferSelect.state
  >().toEqualTypeOf<TaskClaimDependencyState>();
  expectTypeOf<
    typeof schema.taskClaimDependencies.$inferInsert.unitKind
  >().toEqualTypeOf<TaskClaimUnitKind>();
  expectTypeOf<
    typeof schema.taskClaimReleases.$inferSelect.outcome
  >().toEqualTypeOf<TaskClaimReleaseOutcome>();
  expectTypeOf<
    typeof schema.taskClaimParks.$inferSelect.state
  >().toEqualTypeOf<TaskClaimParkState>();
});
