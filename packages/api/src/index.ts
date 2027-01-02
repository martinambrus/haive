import { boundedAdd } from './lib/queue-bounded.js';
import { enqueueClaimParkPoll, setTaskClaimReleaseWake } from '@haive/shared/task-claims';
import { getTaskQueue } from './queues.js';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger, retryWhileConfigUnavailable } from '@haive/shared';
import { bootstrap } from './bootstrap.js';
import { HttpError, type AppEnv } from './context.js';
import { isForeignOrigin, trustedOrigins } from './lib/request-origin.js';
import { installUnhandledRejectionLogger } from './lib/unhandled-rejection.js';
import { editorIsolation } from './middleware/editor-isolation.js';
import { errorHandler } from './middleware/error-handler.js';
import { formBodyErrors } from './middleware/form-body.js';
import { jsonBodyErrors } from './middleware/json-body.js';
import { requestLogger } from './middleware/request-logger.js';
import { adminRoutes } from './routes/admin.js';
import { cliPricingRoutes } from './routes/cli-pricing.js';
import { authRoutes } from './routes/auth.js';
import { bundleRoutes } from './routes/bundles.js';
import { cliProviderRoutes } from './routes/cli-providers.js';
import { envDepPresetRoutes } from './routes/env-dep-presets.js';
import { repoRoutes } from './routes/repos.js';
import { projectStateConflictRoutes } from './routes/project-state-conflicts.js';
import { dbDumpRoutes } from './routes/db-dumps.js';
import { repoCredentialsRoutes } from './routes/repo-credentials.js';
import { githubOauthRoutes } from './routes/github-oauth.js';
import { filesystemRoutes } from './routes/filesystem.js';
import { integrationsRoutes } from './routes/integrations.js';
import { globalKbRoutes } from './routes/global-kb.js';
import { internalRoutes } from './routes/internal.js';
import { ragRoutes } from './routes/rag.js';
import { ragPlaygroundRoutes } from './routes/rag-playground.js';
import { ddevControlRoutes } from './routes/ddev-control.js';
import { claimsMcpRoutes } from './routes/claims-mcp.js';
import { customMcpRoutes } from './routes/custom-mcp.js';
import { integrationMcpRoutes } from './routes/integration-mcp.js';
import { systemRoutes } from './routes/system.js';
import { taskRoutes } from './routes/tasks.js';
import { usageWindowRoutes } from './routes/usage-window.js';
import { upgradeRoutes } from './routes/upgrades.js';
import { toolingUpgradeRoutes } from './routes/tooling-upgrades.js';
import { planRoutes } from './routes/plan.js';
import { haiveDataRoutes } from './routes/haive-data.js';
import { repositoryIntegrationRoutes } from './routes/repository-integrations.js';
import { userSettingsRoutes } from './routes/user-settings.js';
import { installBrowserVncWebSocket } from './routes/browser-vnc.js';
import {
  ideRoutes,
  taskIdeAccessRoutes,
  repoIdeAccessRoutes,
  installIdeWebSocket,
} from './routes/ide.js';
import { installCliLoginBannerWebSocket } from './routes/cli-login-banner.js';
import { installCliStreamWebSocket } from './routes/cli-stream.js';
import { installTerminalWebSocket } from './routes/terminal.js';
import { installTerminalShellWebSocket } from './routes/terminal-shell.js';
import { terminalSessionRoutes } from './routes/terminal-sessions.js';
import { toolingRoutes } from './routes/tooling.js';
import { versionRoutes } from './routes/version.js';
import { maintenanceGate } from './middleware/maintenance.js';
import { maintenanceRoutes } from './routes/maintenance.js';
import { adminTaskTypeRoutes, taskTypeRoutes } from './routes/task-types.js';
import { taskTypeDraftRoutes } from './routes/task-type-drafts.js';
import { adminIntegrationRoutes } from './routes/admin-integrations.js';
import { installModules } from './modules/loader.js';
import { startRemoteReconcileSweep } from './lib/remote-reconcile.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function createApiApp(webOrigin: string): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', requestLogger);
  app.use('*', editorIsolation(webOrigin));
  app.use(
    '*',
    cors({
      origin: webOrigin,
      credentials: true,
      allowHeaders: ['Content-Type', 'Authorization', 'Content-Range'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    }),
  );

  app.use('*', async (c, next) => {
    if (
      !SAFE_METHODS.has(c.req.method) &&
      isForeignOrigin(
        c.req.header('origin'),
        c.req.header('host'),
        trustedOrigins(webOrigin, c.req.path),
        c.req.path,
      )
    ) {
      throw new HttpError(403, 'Refused a request from another page');
    }
    await next();
  });

  // Before every route, and mounted ONCE rather than composed into each of the ~25 routers — a
  // gate that must be remembered at every mount point is one that will be missed at one. In the
  // normal state it costs a single cached config read and no database work.
  app.use('*', maintenanceGate);
  app.use('*', jsonBodyErrors);
  app.use('*', formBodyErrors);

  app.onError(errorHandler);

  app.get('/health', (c) => c.json({ status: 'ok', service: 'haive-api' }));
  // Unauthenticated, like /health, because an upgrade must verify what came up before any
  // credential exists. See routes/version.ts.
  app.route('/version', versionRoutes);

  app.route('/auth', authRoutes);
  app.route('/bundles', bundleRoutes);
  app.route('/cli-providers', cliProviderRoutes);
  app.route('/cli-pricing', cliPricingRoutes);
  app.route('/env-dep-presets', envDepPresetRoutes);
  app.route('/repos', repoIdeAccessRoutes);
  app.route('/repos', projectStateConflictRoutes);
  app.route('/repos', repoRoutes);
  app.route('/db-dumps', dbDumpRoutes);
  app.route('/repo-credentials', repoCredentialsRoutes);
  app.route('/github-oauth', githubOauthRoutes);
  app.route('/integrations', integrationsRoutes);
  app.route('/user-settings', userSettingsRoutes);
  app.route('/filesystem', filesystemRoutes);
  app.route('/tasks', taskIdeAccessRoutes);
  app.route('/tasks', taskRoutes);
  app.route('/system', systemRoutes);
  app.route('/usage-window', usageWindowRoutes);
  app.route('/rag', ragRoutes);
  app.route('/rag/playground', ragPlaygroundRoutes);
  app.route('/ddev', ddevControlRoutes);
  app.route('/custom-mcp', customMcpRoutes);
  app.route('/claims-mcp', claimsMcpRoutes);
  app.route('/integration-mcp', integrationMcpRoutes);
  app.route('/internal', internalRoutes);
  app.route('/global-kb', globalKbRoutes);
  app.route('/terminal-sessions', terminalSessionRoutes);
  app.route('/admin', adminRoutes);
  app.route('/admin/maintenance', maintenanceRoutes);
  app.route('/admin/task-types', adminTaskTypeRoutes);
  app.route('/admin/task-type-drafts', taskTypeDraftRoutes);
  app.route('/admin/integrations', adminIntegrationRoutes);
  app.route('/task-types', taskTypeRoutes);
  app.route('/tooling', toolingRoutes);
  app.route('/repositories', upgradeRoutes);
  app.route('/repositories', toolingUpgradeRoutes);
  app.route('/repositories', planRoutes);
  app.route('/repositories', haiveDataRoutes);
  app.route('/repositories', repositoryIntegrationRoutes);
  app.route('/ide', ideRoutes);

  return app;
}

export async function main(): Promise<void> {
  setTaskClaimReleaseWake(async (w) => {
    await boundedAdd(() =>
      enqueueClaimParkPoll(getTaskQueue(), w.parkId, {
        taskId: w.taskId,
        userId: w.userId,
        stepId: w.stepId,
        round: w.round,
        epoch: w.epoch,
      }),
    );
  });
  const { apiPort, webOrigin } = await retryWhileConfigUnavailable('api bootstrap', bootstrap);

  const app = createApiApp(webOrigin);
  await installModules(app);
  const server = serve({ fetch: app.fetch, port: apiPort }, (info) => {
    logger.info({ port: info.port }, 'haive-api listening');
  }) as unknown as Server;
  const stopRemoteReconcileSweep = startRemoteReconcileSweep();
  server.once('close', stopRemoteReconcileSweep);

  installTerminalWebSocket(server);
  installTerminalShellWebSocket(server);
  installCliStreamWebSocket(server);
  installCliLoginBannerWebSocket(server);
  installBrowserVncWebSocket(server);
  installIdeWebSocket(server);
}

const invokedAsScript =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith('/packages/api/src/index.ts') ||
  process.argv[1]?.endsWith('/packages/api/dist/index.js');

if (invokedAsScript) {
  installUnhandledRejectionLogger();
  main().catch((err) => {
    logger.error({ err }, 'API bootstrap failed');
    process.exit(1);
  });
}
