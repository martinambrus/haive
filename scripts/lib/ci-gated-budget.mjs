import { readFileSync } from 'node:fs';

// Historical slow-runner model: 1423 seconds for 143 rows on 2026-11-12.
export const GATED_BUDGET = {
  outsideGatedSeconds: 120,
  secondsPerRow: 10,
  slowRunnerFactor: 1.5,
  marginSeconds: 600,
  rowHeadroom: 13, // ceil(the former list-wide 25 rows / 2 shards)
  shards: 4, // Three legs cannot hold 2566 s at 1.5x within the 21-minute step.
  targetShardSeconds: 900,
};

// MEASURED in the green PR #1760 job logs on 2026-12-26. These replace the default row cost.
export const HEAVY_ROW_SECONDS = new Map([
  ['worker/test/benchmark-runtime-db.test.ts', 300],
  ['worker/test/project-state-writer-postgres.test.ts', 116],
]);

// The first two columns identify a file even if two packages share the same test path.
export const gatedFile = (row) => row.split(' ', 2).join('/');

// Deal longest first, breaking ties by list order then lowest shard number. Appending an
// ordinary row leaves all previous assignments alone. Execute in the original list order.
export function planShards(files, { shards, secondsPerRow } = GATED_BUDGET) {
  const seconds = Array(shards).fill(0);
  const assignment = [];
  const costs = files.map((file, index) => ({
    index,
    cost: HEAVY_ROW_SECONDS.get(file) ?? secondsPerRow,
  }));
  for (const { index, cost } of costs.sort((a, b) => b.cost - a.cost)) {
    const shard = seconds.indexOf(Math.min(...seconds));
    seconds[shard] += cost;
    assignment[index] = shard + 1;
  }
  return { seconds, assignment };
}

export function suggestedShards(totalSeconds, stepMinutes, budget = GATED_BUDGET) {
  // Allow the last raise's headroom against the target, but always fit the actual step limit.
  const headroom = budget.rowHeadroom * budget.shards * budget.secondsPerRow;
  return Math.max(
    1,
    Math.ceil((totalSeconds - headroom) / budget.targetShardSeconds),
    Math.ceil((totalSeconds * budget.slowRunnerFactor) / (stepMinutes * 60)),
  );
}

// The least whole-minute limits that hold the heaviest leg. The gated step holds
// slowRunnerFactor times the time its rows are modelled to take. The job holds a green run plus
// marginSeconds, and the setup plus the whole gated step limit. A list so short that the margin
// alone is over twice a green run has no limits that fit.
export function minimumLimits(
  gatedSeconds,
  { outsideGatedSeconds, slowRunnerFactor, marginSeconds },
) {
  const stepMinutes = Math.ceil((slowRunnerFactor * gatedSeconds) / 60);
  const jobSeconds = Math.max(
    outsideGatedSeconds + gatedSeconds + marginSeconds,
    outsideGatedSeconds + stepMinutes * 60,
  );
  return { stepMinutes, jobMinutes: Math.ceil(jobSeconds / 60) };
}

if (import.meta.main) {
  const [shard, shards] = process.argv.slice(2).map(Number);
  const rows = readFileSync(0, 'utf8').split('\n').filter(Boolean);
  const { assignment } = planShards(rows.map(gatedFile), { ...GATED_BUDGET, shards });
  process.stdout.write(rows.filter((_, index) => assignment[index] === shard).join('\n'));
}
