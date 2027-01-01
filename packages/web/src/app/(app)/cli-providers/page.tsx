'use client';
import { LinkButton } from '@/components/ui';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  CircleArrowUp,
  Copy,
  Gauge,
  LoaderCircle,
  LogIn,
  LogOut,
  Pencil,
  RefreshCw,
  Trash2,
  Unlink,
} from 'lucide-react';
import {
  api,
  type CliAuthMode,
  type CliAuthStatus,
  type CliProbePathResult,
  type CliProbeResult,
  type CliProvider,
  type CliProviderCatalogEntry,
  type CliProviderName,
} from '@/lib/api-client';
import {
  Badge,
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  FormError,
  Input,
} from '@/components/ui';
import { ActionMenu } from '@/components/action-menu';
import { LOGIN_SET_NOTE } from '@/components/claude-usage-auth';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';
import { CliUpgradeAll } from '@/components/cli-upgrade-all';
import { cliUpgradeLatest, groupUpgradable } from '@/components/cli-upgrade-selection';
import { IMAGE_BUILD_POLL_MS, anyImageBuilding, cliImageBuild } from '@/lib/cli-image-build';
import { runCliProbe, runCliSignOut, signOutSummary, type QueuedJobPhase } from '@/lib/cli-jobs';
import { useCliLogin } from '@/lib/use-cli-login';
import { usePageTitle } from '@/lib/use-page-title';
import {
  CLI_LOGIN_PROVIDERS,
  authStatusLabel,
  cliLoginOffered,
  sharesLoginSet,
  storedLoginStatus,
  usageReconnectFix,
  usageReconnectHint,
} from '@/lib/usage-reconnect';
import { UnknownProviderNotice } from './unknown-provider-notice';

const LOGIN_RECOVERABLE: CliAuthStatus[] = [
  'auth_expired',
  'auth_denied',
  'unknown_error',
  'timeout',
];

interface TestState {
  testing: boolean;
  // Only meaningful while `testing` — a queued probe waits on the shared CLI queue and
  // reports itself so the button can say so instead of looking stuck.
  phase?: QueuedJobPhase;
  result: CliProbeResult | null;
  error: string | null;
}

interface SignOutState {
  busy: boolean;
  // Only meaningful while `busy` — sign-out waits on the shared CLI queue like every other
  // cli-exec job, so the button says which of the two it is doing.
  phase?: QueuedJobPhase;
  message: string | null;
  error: string | null;
}

interface UsageConnectState {
  busy: boolean;
  /** Set once the authorize round-trip starts: reveals the code#state paste input. */
  authorizeUrl: string | null;
  message: string | null;
  error: string | null;
}

export default function CliProvidersPage() {
  usePageTitle('CLI Providers');
  const signOutControllers = useRef(new Set<AbortController>());
  useEffect(
    () => () => {
      for (const controller of signOutControllers.current) controller.abort();
      signOutControllers.current.clear();
    },
    [],
  );
  const [providers, setProviders] = useState<CliProvider[] | null>(null);
  const [catalog, setCatalog] = useState<CliProviderCatalogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testStates, setTestStates] = useState<Record<string, TestState>>({});
  const [signOutStates, setSignOutStates] = useState<Record<string, SignOutState>>({});
  const [usageStates, setUsageStates] = useState<Record<string, UsageConnectState>>({});
  const [usageCodes, setUsageCodes] = useState<Record<string, string>>({});
  /** Per-claude-provider usage-tracking connection status (drives Connect vs Disconnect). */
  const [usageConnected, setUsageConnected] = useState<Record<string, boolean>>({});
  /** Providers whose stored usage token the poller marked dead — a re-auth is needed. */
  const [needsReconnect, setNeedsReconnect] = useState<Record<string, boolean>>({});
  /** Providers already re-authed, waiting on the next poll. Mutually exclusive with the
   *  above (the API reports one status), so the row never asks for a fix that is in flight. */
  const [usagePending, setUsagePending] = useState<Record<string, boolean>>({});
  const [cloningIds, setCloningIds] = useState<Record<string, boolean>>({});
  const [rebuildingIds, setRebuildingIds] = useState<Record<string, boolean>>({});
  const [notice, setNotice] = useState<string | null>(null);
  /** Bumped by every load(): a poll read issued before it must not overwrite what it fetched. */
  const loadSeq = useRef(0);
  const [upgradingIds, setUpgradingIds] = useState<Record<string, boolean>>({});
  /** Bulk ("Upgrade All") run state — separate from upgradingIds, which drives
   *  the per-row buttons for both the single and the bulk path. */
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<string | null>(null);
  const { requireCliLogin, request: loginRequest } = useCliLogin();

  const upgradeGroups = useMemo(
    () => (providers && catalog ? groupUpgradable(providers, catalog) : []),
    [providers, catalog],
  );

  function handleLogin(p: CliProvider) {
    requireCliLogin({
      providerId: p.id,
      providerLabel: p.label,
      providerName: p.name,
      onComplete: (res) => {
        setTestStates((s) => ({
          ...s,
          [p.id]: { testing: false, result: res, error: null },
        }));
        // Server-side probe (run inside saveOauthTokenAndProbe / runProbeAndSave)
        // already wrote the new authStatus to the row. Refetch so the row's
        // authStatus updates and the Sign out button can re-appear when ok.
        void load();
      },
    });
  }

  async function load() {
    loadSeq.current += 1;
    try {
      const [providersData, catalogData] = await Promise.all([
        api.get<{ providers: CliProvider[] }>('/cli-providers'),
        api.get<{ providers: CliProviderCatalogEntry[] }>('/cli-providers/catalog'),
      ]);
      setProviders(providersData.providers);
      setCatalog(catalogData.providers);
      // Usage-tracking connection status for each claude provider (Connect vs Disconnect).
      const usageAuth = await api
        .get<{ providers: { providerId: string; connected: boolean }[] }>(
          '/cli-providers/usage-auth',
        )
        .catch(() => ({ providers: [] as { providerId: string; connected: boolean }[] }));
      setUsageConnected(
        Object.fromEntries(usageAuth.providers.map((p) => [p.providerId, p.connected])),
      );
      // Which providers the poller flagged as needing re-auth (a usage token it found
      // dead — invalid_grant on refresh, or 401/403 on the fetch).
      const usage = await api
        .get<{ snapshots: { providerId: string; status: string }[] }>('/usage-window')
        .catch(() => ({ snapshots: [] as { providerId: string; status: string }[] }));
      setNeedsReconnect(
        Object.fromEntries(
          usage.snapshots
            .filter((s) => s.status === 'needs_reconnect')
            .map((s) => [s.providerId, true]),
        ),
      );
      setUsagePending(
        Object.fromEntries(
          usage.snapshots.filter((s) => s.status === 'pending').map((s) => [s.providerId, true]),
        ),
      );
    } catch (err) {
      setError((err as Error).message ?? 'Failed to load CLI providers');
    }
  }

  useEffect(() => {
    void load();
  }, []);

  const anyBuilding = providers ? anyImageBuilding(providers) : false;
  // A login on a row whose image is missing builds it, after this list was read.
  const loginOpen = Boolean(loginRequest);
  const pollWanted = anyBuilding || loginOpen;
  // A rebuild notice describes a build the list still shows. A cached or quick build can finish
  // before the reload after an Upgrade, and then no poll starts that would clear it.
  useEffect(() => {
    if (notice && !anyBuilding) setNotice(null);
  }, [notice, anyBuilding]);
  useEffect(() => {
    if (!pollWanted) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let hidden = document.hidden;
    const read = async () => {
      if (controller.signal.aborted || document.hidden || inFlight) return;
      inFlight = true;
      clearTimeout(timer);
      const seq = loadSeq.current;
      try {
        const res = await api.get<{ providers: CliProvider[] }>(
          '/cli-providers',
          controller.signal,
        );
        if (!controller.signal.aborted && seq === loadSeq.current) {
          setProviders(res.providers);
          if (!anyImageBuilding(res.providers)) setNotice(null);
        }
      } catch {
        // Keep polling: one failed read must not leave a stale "rebuilding" badge.
      } finally {
        inFlight = false;
        if (!controller.signal.aborted && !document.hidden)
          timer = setTimeout(() => void read(), IMAGE_BUILD_POLL_MS);
      }
    };
    const onVisibility = () => {
      if (hidden === document.hidden) return;
      hidden = document.hidden;
      clearTimeout(timer);
      if (!hidden) void read();
    };
    document.addEventListener('visibilitychange', onVisibility);
    if (!hidden) timer = setTimeout(() => void read(), IMAGE_BUILD_POLL_MS);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [pollWanted]);
  // One read when the login closes: a build that began after the last poll still shows.
  const loginWasOpen = useRef(false);
  useEffect(() => {
    if (loginWasOpen.current && !loginOpen) void load();
    loginWasOpen.current = loginOpen;
  }, [loginOpen]);

  async function handleDelete(id: string) {
    if (!confirm('Delete this CLI provider configuration?')) return;
    try {
      await api.delete(`/cli-providers/${id}`);
      await load();
    } catch (err) {
      setError((err as Error).message ?? 'Failed to delete provider');
    }
  }

  async function handleClone(id: string) {
    setCloningIds((s) => ({ ...s, [id]: true }));
    setError(null);
    try {
      await api.post<{ provider: CliProvider }>(`/cli-providers/${id}/clone`);
      await load();
    } catch (err) {
      setError((err as Error).message ?? 'Failed to clone provider');
    } finally {
      setCloningIds((s) => {
        const next = { ...s };
        delete next[id];
        return next;
      });
    }
  }

  async function handleRebuild(id: string) {
    setRebuildingIds((s) => ({ ...s, [id]: true }));
    setError(null);
    try {
      await api.post(`/cli-providers/${id}/sandbox-image/build`);
      await load();
    } catch (err) {
      setError((err as Error).message ?? 'Failed to start the sandbox image build');
    } finally {
      setRebuildingIds((s) => {
        const next = { ...s };
        delete next[id];
        return next;
      });
    }
  }

  async function handleUpgrade(p: CliProvider, latest: string) {
    setUpgradingIds((s) => ({ ...s, [p.id]: true }));
    setError(null);
    setNotice(null);
    try {
      // PATCH cliVersion → the API flags imageInputsChanged and rebuilds the
      // provider's sandbox image automatically.
      const { provider: saved } = await api.patch<{ provider: CliProvider }>(
        `/cli-providers/${p.id}`,
        { cliVersion: latest },
      );
      await load();
      if (saved.sandboxImageBuildStatus === 'building')
        setNotice(`${p.label} is pinned to ${latest}; its sandbox image rebuild has started.`);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to upgrade CLI version');
    } finally {
      setUpgradingIds((s) => {
        const next = { ...s };
        delete next[p.id];
        return next;
      });
    }
  }

  /** Bulk path for the Upgrade All control. Sequential rather than Promise.all so
   *  the progress count is real; each provider is upgraded through the same PATCH
   *  the per-row button uses. One provider failing must not strand the rest, so
   *  every iteration catches on its own and failures are reported in aggregate. */
  async function handleUpgradeMany(ids: string[]) {
    if (ids.length === 0 || bulkBusy) return;
    const byId = new Map((providers ?? []).map((p) => [p.id, p]));
    const targets: { p: CliProvider; latest: string }[] = [];
    for (const id of ids) {
      const p = byId.get(id);
      if (!p) continue;
      const latest = cliUpgradeLatest(
        p,
        catalog?.find((m) => m.name === p.name),
      );
      if (latest) targets.push({ p, latest });
    }
    if (targets.length === 0) return;

    setBulkBusy(true);
    setError(null);
    setNotice(null);
    setUpgradingIds((s) => {
      const next = { ...s };
      for (const t of targets) next[t.p.id] = true;
      return next;
    });

    const failed: { label: string; message: string }[] = [];
    let upgraded = 0;
    let started = 0;
    for (const [i, { p, latest }] of targets.entries()) {
      setBulkProgress(`Upgrading ${i + 1} of ${targets.length}...`);
      try {
        const { provider: saved } = await api.patch<{ provider: CliProvider }>(
          `/cli-providers/${p.id}`,
          { cliVersion: latest },
        );
        upgraded++;
        if (saved.sandboxImageBuildStatus === 'building') started++;
      } catch (err) {
        failed.push({ label: p.label, message: (err as Error).message ?? 'Upgrade failed' });
      }
    }

    // Refetch before reporting: load() writes its own error on failure and would
    // otherwise clobber the summary below.
    await load();
    setUpgradingIds((s) => {
      const next = { ...s };
      for (const t of targets) delete next[t.p.id];
      return next;
    });
    setBulkProgress(null);
    setBulkBusy(false);
    if (started > 0)
      setNotice(
        `${started} sandbox image ${started === 1 ? 'rebuild has' : 'rebuilds have'} started.`,
      );
    if (failed.length > 0) {
      setError(
        `Upgraded ${upgraded} of ${targets.length}. Failed: ${failed
          .map((f) => `${f.label} (${f.message})`)
          .join('; ')}`,
      );
    }
  }

  async function handleSignOut(p: CliProvider) {
    if (
      !confirm(
        `Sign out of ${p.label}? Removes the auth volume(s) for ${p.name}. You'll need to log in again before next use.`,
      )
    ) {
      return;
    }
    const setPhase = (phase: QueuedJobPhase) =>
      setSignOutStates((s) => ({
        ...s,
        [p.id]: { busy: true, phase, message: null, error: null },
      }));
    setPhase('queued');
    setTestStates((s) => {
      const next = { ...s };
      delete next[p.id];
      return next;
    });
    const controller = new AbortController();
    signOutControllers.current.add(controller);
    try {
      const result = await runCliSignOut(p.id, setPhase, controller.signal);
      const informational = result.ok || result.outcomeUnknown === true;
      const summary = signOutSummary(result);
      setSignOutStates((s) => ({
        ...s,
        [p.id]: {
          busy: false,
          message: informational ? summary : null,
          error: informational ? null : summary,
        },
      }));
      if (informational) {
        // A cached successful Test would hide Log in after the shared login is gone.
        setTestStates((s) => {
          const next = { ...s };
          for (const row of providers ?? []) {
            if (sharesLoginSet(p, row) && !next[row.id]?.testing) delete next[row.id];
          }
          return next;
        });
        await load();
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setSignOutStates((s) => ({
        ...s,
        [p.id]: {
          busy: false,
          message: null,
          error: (err as Error).message ?? 'Sign-out failed',
        },
      }));
    } finally {
      signOutControllers.current.delete(controller);
    }
  }

  // Claude usage-tracking OAuth (PKCE), same flow as the provider edit page: open the
  // authorize URL in a new tab, then paste back the code#state to mint a user:profile token.
  async function handleStartUsage(p: CliProvider) {
    setUsageStates((s) => ({
      ...s,
      [p.id]: { busy: true, authorizeUrl: null, message: null, error: null },
    }));
    try {
      const { authorizeUrl } = await api.post<{ authorizeUrl: string }>(
        `/cli-providers/${p.id}/usage-auth/start`,
      );
      window.open(authorizeUrl, '_blank', 'noopener,noreferrer');
      setUsageStates((s) => ({
        ...s,
        [p.id]: { busy: false, authorizeUrl, message: null, error: null },
      }));
    } catch (err) {
      setUsageStates((s) => ({
        ...s,
        [p.id]: {
          busy: false,
          authorizeUrl: null,
          message: null,
          error: (err as Error).message ?? 'Failed to start authorization',
        },
      }));
    }
  }

  async function handleCompleteUsage(p: CliProvider) {
    const code = (usageCodes[p.id] ?? '').trim();
    if (!code) return;
    const authorizeUrl = usageStates[p.id]?.authorizeUrl ?? null;
    setUsageStates((s) => ({
      ...s,
      [p.id]: { busy: true, authorizeUrl, message: null, error: null },
    }));
    try {
      await api.post(`/cli-providers/${p.id}/usage-auth/complete`, { code });
      setUsageStates((s) => ({
        ...s,
        [p.id]: {
          busy: false,
          authorizeUrl: null,
          message: 'Usage tracking connected.',
          error: null,
        },
      }));
      setUsageConnected((s) => ({ ...s, [p.id]: true }));
      setUsageCodes((s) => ({ ...s, [p.id]: '' }));
      // Refetch rather than clearing the badge by hand: the api turns the dead-token row
      // into `pending` as soon as the new secret lands, so a reload swaps "⚠ usage token
      // rejected" for "⏳ waiting for usage data" — the honest state until the poller reads
      // the new token. Flipping it off locally instead just made the warning vanish, which
      // reads as "nothing is tracking this any more". Same call the login path already makes.
      void load();
    } catch (err) {
      setUsageStates((s) => ({
        ...s,
        [p.id]: {
          busy: false,
          authorizeUrl,
          message: null,
          error: (err as Error).message ?? 'Failed to complete authorization',
        },
      }));
    }
  }

  async function handleDisconnectUsage(p: CliProvider) {
    if (
      !confirm(
        `Disconnect usage tracking for ${p.label}${p.isolateAuth ? '' : ' and every row that shares its login'}? The task header will stop showing its usage windows until you reconnect.`,
      )
    ) {
      return;
    }
    setUsageStates((s) => ({
      ...s,
      [p.id]: { busy: true, authorizeUrl: null, message: null, error: null },
    }));
    try {
      await api.delete(`/cli-providers/${p.id}/usage-auth`);
      setUsageConnected((s) => ({ ...s, [p.id]: false }));
      setNeedsReconnect((s) => ({ ...s, [p.id]: false }));
      setUsageStates((s) => ({
        ...s,
        [p.id]: {
          busy: false,
          authorizeUrl: null,
          message: 'Usage tracking disconnected.',
          error: null,
        },
      }));
      void load();
    } catch (err) {
      setUsageStates((s) => ({
        ...s,
        [p.id]: {
          busy: false,
          authorizeUrl: null,
          message: null,
          error: (err as Error).message ?? 'Failed to disconnect',
        },
      }));
    }
  }

  async function handleTest(id: string) {
    const setPhase = (phase: QueuedJobPhase) =>
      setTestStates((s) => ({ ...s, [id]: { testing: true, phase, result: null, error: null } }));
    setPhase('queued');
    try {
      const result = await runCliProbe(id, setPhase);
      setTestStates((s) => ({
        ...s,
        [id]: { testing: false, result, error: null },
      }));
      // Probe wrote authStatus to the row — refetch so the Sign out button
      // appears/disappears in response to the new state.
      await load();
    } catch (err) {
      setTestStates((s) => ({
        ...s,
        [id]: {
          testing: false,
          result: null,
          error: (err as Error).message ?? 'Test failed',
        },
      }));
    }
  }

  const availableCatalog = (catalog ?? []).filter((entry) => entry.createAvailable);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold text-neutral-50">CLI Providers</h1>
        <p className="text-sm text-neutral-400">
          Register the CLI tools (Claude Code, Codex, Gemini, etc.) Haive can drive on your behalf.
        </p>
      </div>

      <FormError message={error} />
      {notice && anyBuilding && (
        <div
          role="status"
          className="rounded-md border border-neutral-800 px-3 py-2 text-sm text-neutral-300"
        >
          {notice}
        </div>
      )}

      {providers === null || catalog === null ? (
        <p className="text-sm text-neutral-500">Loading...</p>
      ) : (
        <>
          <section className="flex flex-col gap-4">
            <h2 className="text-lg font-semibold text-neutral-100">Configured</h2>
            {providers.some((p) => p.name === 'claude-code') && (
              <InlineMarkdown className="text-sm text-neutral-400" body={LOGIN_SET_NOTE} />
            )}
            <CliUpgradeAll
              groups={upgradeGroups}
              onUpgrade={(ids) => void handleUpgradeMany(ids)}
              busy={bulkBusy}
              progress={bulkProgress}
            />
            {providers.length === 0 ? (
              <p className="text-sm text-neutral-500">None yet. Pick a CLI below to get started.</p>
            ) : (
              <div className="grid gap-3">
                {providers.map((p) => {
                  const meta = catalog.find((m) => m.name === p.name);
                  const deleteAction = {
                    key: 'delete',
                    label: 'Delete',
                    icon: Trash2,
                    danger: true,
                    onClick: () => handleDelete(p.id),
                  };
                  if (!meta) {
                    return (
                      <Card key={p.id}>
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                          <div className="min-w-0">
                            <h3 className="text-lg font-semibold text-neutral-50">{p.label}</h3>
                            <UnknownProviderNotice name={p.name} />
                          </div>
                          <ActionMenu className="flex-shrink-0" items={[deleteAction]} />
                        </div>
                      </Card>
                    );
                  }
                  const upgradeLatest = cliUpgradeLatest(p, meta);
                  const upgrading = upgradingIds[p.id] === true;
                  const testState = testStates[p.id];
                  const cliAuthStatus = testState?.result?.cli?.authStatus;
                  // A usage token the poller found dead is itself proof the login needs
                  // redoing, so offer the button straight away instead of making the user run
                  // a Test first to discover that. Only for the CLIs a login actually repairs:
                  // claude-code's meters run on a separate usage-OAuth token and get their own
                  // Reconnect button below, so `claude login` would fix nothing there.
                  const loginRepairsUsage =
                    needsReconnect[p.id] === true && usageReconnectFix(p.name) === 'cli-login';
                  const loginStatus = storedLoginStatus(p, providers);
                  const showLogin = cliLoginOffered({
                    name: p.name,
                    authMode: p.authMode,
                    testStatus: cliAuthStatus,
                    rowStatus: loginStatus,
                    usageTokenDead: loginRepairsUsage,
                  });
                  const showSignOut = CLI_LOGIN_PROVIDERS.includes(p.name) && loginStatus === 'ok';
                  const signOutState = signOutStates[p.id];
                  const usageState = usageStates[p.id];
                  const image = cliImageBuild(p);
                  return (
                    <Card key={p.id}>
                      {/* Stacked below sm: a 360 px screen cannot fit the title column, the gap and
                          the Actions button side by side, so the button sat half off-screen. */}
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-lg font-semibold text-neutral-50">{p.label}</h3>
                            <Badge>{p.name}</Badge>
                            {p.enabled ? (
                              <Badge variant="success">enabled</Badge>
                            ) : (
                              <Badge variant="warning">disabled</Badge>
                            )}
                            <Badge>{p.authMode}</Badge>
                            {testState?.result && (
                              <Badge variant={testState.result.ok ? 'success' : 'error'}>
                                {testState.result.ok ? 'test ok' : 'test failed'}
                              </Badge>
                            )}
                            {upgradeLatest && (
                              <Badge variant="warning">
                                upgrade: {p.cliVersion} → {upgradeLatest}
                              </Badge>
                            )}
                            {image?.state === 'building' && (
                              <Badge
                                variant="warning"
                                title={image.reason}
                                className="max-w-full gap-1 whitespace-normal"
                              >
                                <LoaderCircle
                                  className="h-3 w-3 flex-shrink-0 animate-spin"
                                  aria-hidden="true"
                                />
                                <span className="min-w-0 break-words">
                                  {image.version
                                    ? `Rebuilding sandbox image · ${image.version}`
                                    : 'Rebuilding sandbox image'}
                                </span>
                              </Badge>
                            )}
                            {image?.state === 'failed' && (
                              <Badge
                                variant="error"
                                title={image.reason}
                                className="whitespace-normal"
                              >
                                Image build failed
                              </Badge>
                            )}
                            {needsReconnect[p.id] && (
                              <Badge variant="warning" title={usageReconnectHint(p.label, p.name)}>
                                ⚠ usage token rejected
                              </Badge>
                            )}
                            {usagePending[p.id] && (
                              <Badge title="Reconnected — waiting for the next usage reading (up to ~5 min). No action needed.">
                                ⏳ waiting for usage data
                              </Badge>
                            )}
                          </div>
                          <p className="mt-1 text-xs text-neutral-500">{meta.description}</p>
                        </div>
                        {/* One control, so a row's width no longer depends on how many of
                            the ten actions this provider happens to offer. */}
                        <ActionMenu
                          className="flex-shrink-0"
                          items={[
                            {
                              key: 'test',
                              label: testState?.testing
                                ? testState.phase === 'running'
                                  ? 'Testing...'
                                  : 'Queued...'
                                : 'Test',
                              icon: Activity,
                              spin: testState?.testing === true,
                              disabled: testState?.testing === true || image !== null,
                              title: image?.reason,
                              onClick: () => handleTest(p.id),
                            },
                            showLogin && {
                              key: 'login',
                              label: 'Log in',
                              icon: LogIn,
                              onClick: () => handleLogin(p),
                              disabled: image !== null,
                              // No separate Reconnect for these CLIs, and that is not an
                              // omission: their meter reads the very file the login writes, so
                              // logging in IS the reconnect. Only claude-code needs its own
                              // entry, because its meter runs on a different credential.
                              title: image
                                ? image.reason
                                : loginRepairsUsage
                                  ? 'Logging in rewrites the credential its usage meter reads — this is the reconnect for this CLI'
                                  : undefined,
                            },
                            showSignOut && {
                              key: 'sign-out',
                              label: signOutState?.busy
                                ? signOutState.phase === 'running'
                                  ? 'Signing out...'
                                  : 'Queued...'
                                : 'Sign out',
                              icon: LogOut,
                              spin: signOutState?.busy === true,
                              disabled: signOutState?.busy === true,
                              onClick: () => handleSignOut(p),
                            },
                            p.name === 'claude-code' &&
                              p.authMode === 'subscription' &&
                              needsReconnect[p.id] === true && {
                                key: 'usage-reconnect',
                                label: usageState?.busy ? 'Connecting...' : 'Reconnect',
                                icon: RefreshCw,
                                spin: usageState?.busy === true,
                                disabled: usageState?.busy === true,
                                onClick: () => handleStartUsage(p),
                                title:
                                  "Re-authorize the expired usage token to restore this provider's meters",
                              },
                            p.name === 'claude-code' &&
                              (needsReconnect[p.id] === true || usageConnected[p.id] === true) && {
                                key: 'usage-disconnect',
                                label: usageState?.busy ? 'Working...' : 'Disconnect usage',
                                icon: Unlink,
                                spin: usageState?.busy === true,
                                disabled: usageState?.busy === true,
                                onClick: () => handleDisconnectUsage(p),
                                title: p.isolateAuth
                                  ? 'Stop tracking usage and delete the stored usage token from this row'
                                  : needsReconnect[p.id] === true
                                    ? 'Stop tracking usage and delete the stored usage token from every row that shares this login'
                                    : "Stop tracking Claude's subscription usage and delete the stored usage token from every row that shares this login",
                              },
                            p.name === 'claude-code' &&
                              p.authMode === 'subscription' &&
                              needsReconnect[p.id] !== true &&
                              usageConnected[p.id] !== true && {
                                key: 'usage-connect',
                                label: usageState?.busy ? 'Connecting...' : 'Connect usage',
                                icon: Gauge,
                                spin: usageState?.busy === true,
                                disabled: usageState?.busy === true,
                                onClick: () => handleStartUsage(p),
                                title:
                                  "Authorize a usage token so the task header can show Claude's usage windows",
                              },
                            upgradeLatest
                              ? {
                                  key: 'upgrade',
                                  label: upgrading ? 'Upgrading...' : 'Upgrade',
                                  icon: CircleArrowUp,
                                  spin: upgrading,
                                  disabled: upgrading,
                                  onClick: () => handleUpgrade(p, upgradeLatest),
                                  title: `Pin ${upgradeLatest} and rebuild this provider's sandbox image`,
                                }
                              : null,
                            {
                              key: 'edit',
                              label: 'Edit',
                              icon: Pencil,
                              href: `/cli-providers/${p.id}`,
                            },
                            {
                              key: 'clone',
                              label: cloningIds[p.id] ? 'Cloning...' : 'Clone',
                              icon: Copy,
                              spin: cloningIds[p.id] === true,
                              disabled: cloningIds[p.id] === true,
                              onClick: () => handleClone(p.id),
                            },
                            deleteAction,
                          ]}
                        />
                      </div>
                      {image?.state === 'failed' && (
                        <div className="mt-3 flex flex-col items-start gap-2 border-t border-neutral-800 pt-3">
                          <pre className="max-h-40 w-full overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-red-300">
                            {image.error ?? 'The build failed without recording a reason.'}
                          </pre>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={rebuildingIds[p.id] === true}
                            onClick={() => void handleRebuild(p.id)}
                          >
                            {rebuildingIds[p.id] ? 'Starting...' : 'Rebuild image'}
                          </Button>
                        </div>
                      )}
                      {(testState?.error || testState?.result) && (
                        <div className="mt-3 border-t border-neutral-800 pt-3">
                          {testState.error && (
                            <p className="font-mono text-xs text-red-400">{testState.error}</p>
                          )}
                          {testState.result?.cli && (
                            <TestPathLine
                              label="CLI"
                              res={testState.result.cli}
                              providerName={p.name}
                              authMode={p.authMode}
                              onLogin={() => handleLogin(p)}
                              loginBlockMessage={image?.reason}
                            />
                          )}
                          {testState.result?.api && (
                            <TestPathLine
                              label="API"
                              res={testState.result.api}
                              providerName={p.name}
                              authMode={p.authMode}
                              onLogin={() => handleLogin(p)}
                              loginBlockMessage={image?.reason}
                            />
                          )}
                        </div>
                      )}
                      {(signOutState?.error || signOutState?.message) && (
                        <div className="mt-3 border-t border-neutral-800 pt-3 text-xs">
                          {signOutState.error ? (
                            <p className="font-mono text-red-400">{signOutState.error}</p>
                          ) : (
                            <p className="font-mono text-neutral-300">{signOutState.message}</p>
                          )}
                        </div>
                      )}
                      {usageState?.authorizeUrl && (
                        <div className="mt-3 flex flex-col gap-2 border-t border-neutral-800 pt-3">
                          <p className="text-xs text-neutral-400">
                            Approve access in the new tab (or{' '}
                            <a
                              href={usageState.authorizeUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-indigo-400 underline"
                            >
                              open it
                            </a>
                            ), then paste the code it shows (code#state):
                          </p>
                          <div className="flex gap-2">
                            <Input
                              value={usageCodes[p.id] ?? ''}
                              onChange={(e) =>
                                setUsageCodes((s) => ({ ...s, [p.id]: e.target.value }))
                              }
                              placeholder="code#state"
                              className="h-8 text-xs"
                            />
                            <Button
                              size="sm"
                              onClick={() => handleCompleteUsage(p)}
                              disabled={!usageCodes[p.id]?.trim() || usageState.busy}
                            >
                              Complete
                            </Button>
                          </div>
                        </div>
                      )}
                      {(usageState?.error || usageState?.message) && !usageState?.authorizeUrl && (
                        <div className="mt-3 border-t border-neutral-800 pt-3 text-xs">
                          {usageState.error ? (
                            <p className="font-mono text-red-400">{usageState.error}</p>
                          ) : (
                            <p className="font-mono text-emerald-400">{usageState.message}</p>
                          )}
                        </div>
                      )}
                    </Card>
                  );
                })}
              </div>
            )}
          </section>

          {availableCatalog.length > 0 && (
            <section className="flex flex-col gap-4">
              <h2 className="text-lg font-semibold text-neutral-100">Add another CLI</h2>
              <p className="text-xs text-neutral-500">
                You can register the same CLI multiple times with different labels, models, or
                permissions.
              </p>
              <div className="grid gap-3 md:grid-cols-2">
                {availableCatalog.map((m) => (
                  <Card key={m.name}>
                    <CardHeader>
                      <CardTitle>{m.displayName}</CardTitle>
                      <CardDescription>{m.description}</CardDescription>
                    </CardHeader>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500">
                      <Badge>{m.defaultAuthMode}</Badge>
                      {m.supportsSubagents && <Badge variant="success">subagents</Badge>}
                      {m.supportsCliAuth && <Badge>CLI</Badge>}
                    </div>
                    <div className="mt-4">
                      <LinkButton href={`/cli-providers/new?name=${m.name}`} size="sm">
                        Add
                      </LinkButton>
                    </div>
                  </Card>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

function authBadgeVariant(status: CliAuthStatus): 'success' | 'warning' | 'error' | 'default' {
  if (status === 'ok') return 'success';
  if (status === 'rate_limited' || status === 'network_error') return 'warning';
  if (status === 'unknown') return 'default';
  return 'error';
}

function TestPathLine({
  label,
  res,
  providerName,
  authMode,
  onLogin,
  loginBlockMessage,
}: {
  label: string;
  res: CliProbePathResult;
  providerName: CliProviderName;
  authMode: CliAuthMode;
  onLogin: () => void;
  loginBlockMessage?: string;
}) {
  const loginPrompt =
    !res.ok &&
    res.authStatus &&
    authMode !== 'api_key' &&
    CLI_LOGIN_PROVIDERS.includes(providerName) &&
    LOGIN_RECOVERABLE.includes(res.authStatus);
  return (
    <div className="mt-1 flex items-start gap-2 text-xs">
      <span className="font-semibold text-neutral-400">{label}</span>
      <Badge variant={res.ok ? 'success' : 'error'}>{res.ok ? 'OK' : 'FAIL'}</Badge>
      {res.authStatus && (
        <Badge variant={authBadgeVariant(res.authStatus)}>
          {authStatusLabel(res.authStatus, authMode)}
        </Badge>
      )}
      {typeof res.durationMs === 'number' && (
        <span className="text-neutral-500">{res.durationMs}ms</span>
      )}
      {loginPrompt ? (
        <span className="flex-1 text-amber-300">
          Not logged in. Click the{' '}
          <button
            type="button"
            onClick={onLogin}
            disabled={loginBlockMessage !== undefined}
            title={loginBlockMessage}
            className="font-semibold text-amber-200 underline underline-offset-2 hover:text-amber-100 disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline"
          >
            Log in
          </button>{' '}
          button to start an interactive login.
        </span>
      ) : (
        <div className="flex flex-1 flex-col gap-1">
          <pre className="whitespace-pre-wrap break-words font-mono text-neutral-400">
            {res.ok ? (res.detail ?? '') : (res.error ?? '')}
          </pre>
          {res.warning && (
            <p className="rounded-md border border-amber-500/40 bg-amber-950/30 p-2 text-amber-300">
              {res.warning}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
