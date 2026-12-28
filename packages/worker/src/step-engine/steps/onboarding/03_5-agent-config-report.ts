import { and, eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { StepDefinition } from '../../step-definition.js';
import {
  agentConfigReportForm,
  MCP_HOLD_UNAVAILABLE,
  sanitizeAgentConfigReport,
  scanAgentConfigReport,
  type AgentConfigReport,
} from './_agent-config-report.js';

interface AgentConfigReportOutput {
  summary: string;
  counts: {
    entries: number;
    files: number;
    held: number;
    omittedFiles: number;
    omittedDirectories?: number;
    omittedEntries: number;
  };
  report: AgentConfigReport;
}

/** An informational pass on every onboarding run. Never grants execution consent. */
export const agentConfigReportStep: StepDefinition<AgentConfigReport, AgentConfigReportOutput> = {
  metadata: {
    id: '03_5-agent-config-report',
    workflowType: 'onboarding',
    index: 3.5,
    title: 'Agent configuration report',
    description:
      'Read-only inventory of tracked agent configuration and rules files. Authorises nothing.',
    requiresCli: false,
  },
  async detect(ctx) {
    let mirror: unknown = MCP_HOLD_UNAVAILABLE;
    try {
      const rows = await ctx.db
        .select({ onboardingTooling: schema.repositories.onboardingTooling })
        .from(schema.tasks)
        .innerJoin(schema.repositories, eq(schema.repositories.id, schema.tasks.repositoryId))
        .where(and(eq(schema.tasks.id, ctx.taskId), eq(schema.repositories.userId, ctx.userId)))
        .limit(1);
      if (rows.length) mirror = rows[0]!.onboardingTooling;
    } catch {
      /* Comparison unavailable: suppress nothing, never log exception text. */
    }
    const report = await scanAgentConfigReport(ctx.repoPath, mirror, {
      checkCancelled: () => ctx.throwIfCancelled(),
    });
    ctx.logger.info(
      { entries: report.entries.length, files: report.files, partial: report.partial },
      'agent-config report inventory',
    );
    return report;
  },
  form(_ctx, detected) {
    return agentConfigReportForm(detected);
  },
  async apply(_ctx, { detected }) {
    const report = sanitizeAgentConfigReport(detected);
    const counts = {
      entries: report.entries.length,
      files: report.files,
      held: report.held,
      omittedFiles: report.omittedFiles,
      omittedDirectories: report.omittedDirectories,
      omittedEntries: report.omittedEntries,
    };
    return {
      summary:
        report.state === 'not-a-repository'
          ? 'Agent configuration report: not-a-repository; no committed configuration to inventory.'
          : `Agent configuration report: ${counts.entries} entries in ${counts.files} tracked paths; ${counts.held} MCP declarations already held; ${report.partial ? 'partial coverage' : 'complete inventory'}.`,
      counts,
      report,
    };
  },
};
