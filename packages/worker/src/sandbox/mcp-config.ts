import { CLAIMS_MCP_SERVER_PATH } from './claims-mcp-server.js';
import { acceptsGeminiMcpName } from './gemini-mcp.js';
import { tomlBasicString, tomlKey } from '../toml-strings.js';
import { isDeepStrictEqual } from 'node:util';
import {
  assertVersionToken,
  DEFAULT_CHROME_MCP_TOOL_TIMEOUT_MS,
  mcpAcceptanceMark,
  type CliProviderName,
} from '@haive/shared';
import { GIT_MCP_PYTHON } from './git-mcp-pin.js';
import { SERENA_MCP_LAUNCHER } from './serena-mcp-pin.js';

const EMPTY_MCP_SETTINGS = '{\n  "mcpServers": {}\n}\n';

/** Resolve `.claude/mcp_settings.json` body for a given user-supplied
 *  textarea value. Empty/whitespace input is rewritten to an empty-but-valid
 *  `{"mcpServers": {}}` stub so CLI providers that pass `--mcp-config` don't
 *  fail with "Invalid MCP configuration: Does not adhere to MCP server
 *  configuration schema" on a missing or empty file. Non-empty input is
 *  preserved verbatim with a trailing newline. */
export function mcpSettingsFileContent(input: string): string {
  if (input.trim().length === 0) return EMPTY_MCP_SETTINGS;
  return input.endsWith('\n') ? input : input + '\n';
}

export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Hard per-tool-call wall clock in ms, emitted as the server's `timeout` field. Only
   *  the JSON formats carry it (claude-family + gemini both read `timeout` in ms); the
   *  codex/grok TOML serializer deliberately ignores it. */
  timeout?: number;
}

/**
 * How a CLI's MCP configuration is allowed to reach the sandbox.
 *
 * - `bind`: the file is Haive-owned and lives OUTSIDE any auth-volume mount, so it can be
 *   bind-mounted (cli-exec) or written wholesale (terminal). The claude family's terminals merge the
 *   servers into its user config instead: nothing passes `--mcp-config` there.
 * - `cli-merge`: the file is the CLI's OWN config, it sits INSIDE the auth-volume mount, and it
 *   holds state Haive does not own — grok keeps `[[marketplace.sources]]` and `[plugins]` there,
 *   Codex keeps user settings. Grok uses native MCP commands. Codex prepares each agent's
 *   private home separately and merges terminal TOML without launching the CLI.
 * - `volume-merge`: Gemini terminals merge into their own user settings. Agent runs
 *   only clear legacy entries there and deliver the inventory in their system settings.
 * - `volume-write`: nested too, but the file holds NOTHING except MCP servers, so Haive owns it
 *   outright and writes it whole — into the volume, still never over it. NO PROVIDER USES THIS
 *   TODAY: antigravity was its only one and moved to `bind` when agy's real read path was measured
 *   to sit outside its auth mount. The mode and `writeMcpFileIntoTaskVolume` are kept because both
 *   are correct and tested, and a CLI whose MCP file genuinely nests inside its auth mount would
 *   need them again; retiring them is a separate change, not a rider on a defect fix.
 *
 * Bind-mounting a path nested inside a named-volume mount is what this field exists to prevent.
 * Docker materialises the missing mount target INSIDE the volume as a root-owned stub that
 * outlives the container, so the CLI (uid 1000) can no longer write its own config — and the
 * mount hides whatever else the file held for as long as it is in place.
 */
export type McpDelivery = 'bind' | 'cli-merge' | 'volume-merge' | 'volume-write';

export interface McpConfigFile {
  path: string;
  content: string;
  format: 'json' | 'toml';
  delivery: McpDelivery;
  /** Extra CLI args the caller must append so the binary actually picks up
   *  the bind-mounted file (e.g. claude-code's `--mcp-config <path>`). */
  cliArgs?: string[];
}

export interface BuildDefaultMcpServersOptions {
  repoPath: string;
  databaseUrl?: string;
  includeFilesystem?: boolean;
  includeGit?: boolean;
  includeSerena?: boolean;
  includeChromeDevtools?: boolean;
  /** When set, chrome-devtools connects to this already-running browser's CDP
   *  endpoint (the headed Chrome on the task's DDEV runner desktop) instead of
   *  launching its own isolated headless instance — so the agent drives the
   *  SAME browser the user watches/assists via the VNC panel. */
  chromeDevtoolsBrowserUrl?: string;
  /** Pin the chrome-devtools-mcp npm version the agent launches via `npx`. This
   *  is the OPERATIVE pin (Haive's injected server overrides the user's on name
   *  collision). Empty/absent = `@latest`. */
  chromeDevtoolsMcpVersion?: string | null;
  /** Enable the haive-rag MCP server (project RAG retrieval). Requires
   *  ragServerPath, ragApiUrl, and ragToken to also be set. */
  includeRagSearch?: boolean;
  /** Container path of the bind-mounted haive-rag MCP server script. */
  ragServerPath?: string;
  /** Base URL of the Haive API the rag proxy calls (e.g. http://api:3001). */
  ragApiUrl?: string;
  /** Task-scoped bearer token the rag proxy presents to the API. */
  ragToken?: string;
  /** Whether the resolved CLI can use Haive's LSP integration. Passed to the
   *  RAG tool so its model-visible grounding guidance never advertises an
   *  unavailable navigation surface. */
  ragLspAvailable?: boolean;
  /** Enable the ddev-control MCP server (ddev_status/ddev_logs/ddev_restart via the
   *  API). Requires ddevControlServerPath, ddevApiUrl, and ddevToken to also be set. */
  includeDdevControl?: boolean;
  /** Container path of the bind-mounted ddev-control MCP server script. */
  ddevControlServerPath?: string;
  /** Base URL of the Haive API the ddev proxy calls (e.g. http://api:3001). */
  ddevApiUrl?: string;
  /** Task-scoped bearer token the ddev proxy presents to the API. */
  ddevToken?: string;
  /** Enable haive-custom (needs the path and url below); its entry holds no token, so it never varies. */
  includeCustomTools?: boolean;
  /** Container path of the bind-mounted haive-custom MCP server script. */
  customServerPath?: string;
  /** Base URL of the Haive API the custom-tools proxy calls (e.g. http://api:3001). */
  customApiUrl?: string;
  /** Only the invocation's private files can authorize an announcement. */
  claimsApiUrl?: string;
  /** Enable haive-integrations (needs the path and url below); its entry holds no token, so it never varies. */
  includeIntegrations?: boolean;
  /** Container path of the bind-mounted haive-integrations MCP server script. */
  integrationsServerPath?: string;
  /** Base URL of the Haive API the integrations proxy calls (e.g. http://api:3001). */
  integrationsApiUrl?: string;
  /** Container path of the bind-mounted chrome-devtools body-diversion proxy. When set,
   *  the server is launched THROUGH it (`node <proxy> npx <cdm args>`) so network bodies
   *  are written to disk instead of into the model's context; see chrome-mcp-proxy.ts.
   *  Absent = launch `npx` directly, which is what the onboarding template must do: that
   *  template becomes the user's own `.claude/mcp_settings.json` and would otherwise name
   *  a path that exists only inside a Haive sandbox. */
  chromeDevtoolsBodyProxyPath?: string;
  /** Hard wall-clock cap in ms on a single chrome-devtools tool call. Defaults to
   *  DEFAULT_CHROME_MCP_TOOL_TIMEOUT_MS; 0 emits no cap at all (the CLI's own ~28h
   *  default returns). Only chrome-devtools gets one — filesystem/git/rag/ddev-control
   *  are local and fast, so a cap there would only add a way to fail. */
  chromeDevtoolsToolTimeoutMs?: number;
}

/** Chromium binary path inside browserTesting sandboxes. The env-template
 *  Dockerfile (02-generate-dockerfile.ts) installs it here and exports it as
 *  CHROME_PATH. chrome-devtools-mcp honors no env var for the binary, so the
 *  headless self-launch must pass it explicitly via --executable-path
 *  (--channel=stable looks for Google Chrome, absent on Debian). Keep in sync
 *  with the Dockerfile install path. */
const SANDBOX_CHROME_PATH = '/usr/bin/chromium';

/** Both of chrome-devtools-mcp's own calls home to Google, switched off.
 *
 *  MEASURED against the shipped 1.7.0 bundle, not taken from the startup banners:
 *  - `--no-performance-crux` gates `populateCruxData` (tools/performance.js), which POSTs
 *    every URL in a performance trace to `chromeuxreport.googleapis.com`. Under Haive those
 *    URLs are the task's own `<project>.ddev.site` hostnames and app routes.
 *  - `--no-usage-statistics` gates the Clearcut logger AND the detached telemetry watchdog
 *    (telemetry/watchdog/) that POSTs to `play.googleapis.com/log`.
 *
 *  Applied to BOTH branches: the CrUX call needs a trace, not a launched browser, so
 *  co-driving the runner's Chrome over `--browser-url` leaks exactly the same URLs, and the
 *  telemetry logger is per-MCP-process either way.
 *
 *  The third Google host in the bundle (`storage.googleapis.com/chrome-for-testing-public`)
 *  is puppeteer's browser DOWNLOAD and is already unreachable here: the headless branch
 *  passes `--executable-path`, and the `--browser-url` branch launches no browser at all.
 *
 *  Consistent with the existing posture — `play.googleapis.com` is likewise deliberately
 *  absent from antigravity's egress allow-set (cli-adapters/antigravity.ts). The allow-set
 *  only covers `none`/`allowlist` network modes though; these flags also hold under `full`. */
const CHROME_MCP_NO_GOOGLE_EGRESS_ARGS = ['--no-performance-crux', '--no-usage-statistics'];

/** Second, independent lever for the telemetry half. The CLI is NOT yargs-strict — MEASURED:
 *  an unknown flag is ignored silently and the process still exits 0 — so if upstream ever
 *  renames `--no-usage-statistics`, the flag above degrades to a no-op with no signal and
 *  telemetry silently resumes. This env var is read separately (bin/chrome-devtools-mcp-cli-
 *  options.js) and both names would have to change at once to re-open the channel.
 *
 *  Deliberately NOT `CI=1`, which the same check also honors: that name is read by npm, test
 *  runners and build tools throughout the sandbox and would change far more than telemetry.
 *
 *  No equivalent exists for CrUX — there the flag is the only lever. */
const CHROME_MCP_NO_GOOGLE_EGRESS_ENV = { CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1' } as const;

/** Keep credentials out of the MODEL's context. A different leak from the two above:
 *  those go to Google, this one goes to whichever provider serves the step -- and for
 *  zai / muse / openrouter / ollama-cloud that is a third party, with the transcript
 *  also persisted to `cli_invocations`.
 *
 *  Live path, not theoretical: `_app-auth.ts` has agents log into the real app, so a
 *  session cookie exists by the time a browser-verify step calls `get_network_request`,
 *  which returns raw `requestHeaders`/`responseHeaders` by default.
 *
 *  Upstream is an ALLOW-list, not a deny-list (`sanitizeHeaders` -> `allowedHeaders`),
 *  so it fails closed on header names nobody enumerated here. VERIFIED against the
 *  1.7.0 set: cookie, set-cookie, authorization, proxy-authorization, x-api-key and
 *  x-csrf-token all redact to `<redacted>`; www-authenticate stays (a challenge, no
 *  secret). The header NAME survives, so an agent debugging a login can still see that
 *  a Set-Cookie came back, just not its value.
 *
 *  Deliberately narrow, and NOT a complete credential control: upstream redacts headers
 *  only. `requestBody` and `responseBody` are returned verbatim (McpResponse ->
 *  NetworkFormatter.toJSONDetailed), so a login POST body or a token in a JSON response
 *  still reaches the model. Closing that needs a change upstream, not a flag here. */
const CHROME_MCP_REDACT_HEADERS_ARGS = ['--redact-network-headers'];

/** Chrome's own sandbox cannot nest inside the cli-exec container, so the HEADLESS
 *  self-launch has to opt out of it. MEASURED: with a real Chromium present and these
 *  absent, the launch dies with `Protocol error (Target.setDiscoverTargets): Target
 *  closed` before any tool runs — not cargo cult, do not drop them.
 *
 *  Puppeteer's defaults do NOT include either flag, and chrome-devtools-mcp forwards
 *  `--chrome-arg` through untouched, which is the only way to reach the browser argv.
 *
 *  Grants nothing new: `browser-check.js` and `start-browser-desktop.sh` already launch
 *  with both, so the container has always been the boundary here rather than Chrome's
 *  sandbox. Headless branch ONLY — the `--browser-url` branch launches no browser, so
 *  these would be inert there and merely imply a launch that never happens. */
const CHROME_MCP_HEADLESS_LAUNCH_ARGS = [
  '--chrome-arg=--no-sandbox',
  '--chrome-arg=--disable-dev-shm-usage',
];

/** Which of the default servers an invocation actually gets.
 *
 *  ONE rule, read twice. `resolveMcpExtraFiles` turns it into `includeFilesystem` /
 *  `includeGit` — the measured reasoning for each gate is documented at that call site, not
 *  here — and `mcpSurfacePrompt` reads it to say which of the user's OWN servers survive the
 *  name collision, since `serversToJsonObject` lets a Haive server overwrite a user entry of
 *  the same name.
 *
 *  The two used to decide separately, and the prompt's half was a fixed `['filesystem','git']`
 *  that had not been true since `git` became conditional on the worktree and rag-only gates. A
 *  repo defining its own `git` in mcp_settings.json was told it was unreachable while nothing
 *  was shadowing it. */
export function emittedDefaultServerNames(gates: {
  hasRepo: boolean;
  hasWorktree: boolean;
  ragOnly: boolean;
  hasGitDirectory: boolean;
}): Set<string> {
  const names = new Set<string>();
  if (gates.hasRepo) names.add('filesystem');
  if (gates.hasRepo && gates.hasGitDirectory && !gates.hasWorktree && !gates.ragOnly) {
    names.add('git');
  }
  return names;
}

/** Leading `npx` flags for every server we launch from npm.
 *
 *  `--prefer-offline` is what makes `warmNpmPackage` actually count: the warm container runs on
 *  the default bridge and fills the shared cache, but plain `npx -y` still reaches for the
 *  registry, so an invocation under a restricted per-task egress could not start the server at
 *  all — and a declared server that fails to start makes exec-core discard the whole run.
 *  MEASURED in the sandbox image on `--network none`: `npx -y` never prints a banner, while
 *  `npx --prefer-offline -y` starts the filesystem server from the warm cache. Preferred rather
 *  than `--offline` so a cold cache still falls back to the registry instead of hard-failing. */
const NPX_CACHE_FIRST = ['--prefer-offline', '-y'] as const;

export function buildDefaultMcpServers(opts: BuildDefaultMcpServersOptions): McpServerSpec[] {
  const servers: McpServerSpec[] = [];
  const includeFs = opts.includeFilesystem !== false;
  const includeGit = opts.includeGit !== false;

  if (includeFs) {
    servers.push({
      name: 'filesystem',
      command: 'npx',
      args: [...NPX_CACHE_FIRST, '@modelcontextprotocol/server-filesystem', opts.repoPath],
    });
  }

  if (includeGit) {
    servers.push({
      name: 'git',
      // Baked into the image, so it starts under any egress. `-I` ignores PYTHON* variables, the
      // user site and the working directory: a repository's own `click.py` or `mcp/` at its
      // root would otherwise shadow the server's imports (MEASURED: it breaks both the console
      // script and plain `-m`).
      command: GIT_MCP_PYTHON,
      args: ['-I', '-m', 'mcp_server_git', '--repository', opts.repoPath],
    });
  }

  if (opts.databaseUrl) {
    servers.push({
      name: 'postgres',
      command: 'npx',
      args: [...NPX_CACHE_FIRST, '@modelcontextprotocol/server-postgres', opts.databaseUrl],
    });
  }

  if (opts.includeChromeDevtools) {
    // Connect to the runner's visible browser when its CDP URL is provided
    // (interactive/co-driven testing); otherwise self-launch a headless Chromium
    // in the sandbox. The sandbox has no X display, so --headless is required;
    // and chrome-devtools-mcp must be pointed at the installed binary via
    // --executable-path — --channel=stable looks for Google Chrome, which the
    // Debian sandbox lacks (the cause of past "Could not connect to Chrome").
    const version = opts.chromeDevtoolsMcpVersion || 'latest';
    assertVersionToken(
      version,
      'chrome-devtools-mcp version (edit the repository Tooling settings)',
    );
    const cdmSpec = `chrome-devtools-mcp@${version}`;
    // The browser-verification gallery has the tester save screenshots into the worktree
    // via take_screenshot's `filePath`. Since 1.7 that path is validated against the MCP
    // `roots` the CLIENT negotiated, and a client that negotiates NONE leaves os.tmpdir()
    // as the only writable root — every capture then fails with "Access denied". This flag
    // restores the permissive behavior in exactly that no-roots case (it is ignored once a
    // client does negotiate roots), and grants nothing new: the agent already has
    // unrestricted write access inside the sandbox via its shell, and the sandbox boundary
    // is what actually contains it.
    const chromeArgs = opts.chromeDevtoolsBrowserUrl
      ? [
          ...NPX_CACHE_FIRST,
          cdmSpec,
          `--browser-url=${opts.chromeDevtoolsBrowserUrl}`,
          '--allow-unrestricted-paths',
          ...CHROME_MCP_NO_GOOGLE_EGRESS_ARGS,
          ...CHROME_MCP_REDACT_HEADERS_ARGS,
        ]
      : [
          ...NPX_CACHE_FIRST,
          cdmSpec,
          `--executable-path=${SANDBOX_CHROME_PATH}`,
          '--headless=true',
          '--isolated=true',
          '--viewport=1920x1080',
          '--allow-unrestricted-paths',
          ...CHROME_MCP_NO_GOOGLE_EGRESS_ARGS,
          ...CHROME_MCP_REDACT_HEADERS_ARGS,
          ...CHROME_MCP_HEADLESS_LAUNCH_ARGS,
        ];
    // Cap a single browser tool call. Nothing else bounds one: MCP_TOOL_TIMEOUT is unset
    // (~28h default), and the stdio idle timeout only fires on a fully silent server —
    // chrome-devtools-mcp emits progress, so a hung call (observed: close_page, 26 minutes)
    // ran until the step budget killed it. The per-server `timeout` is explicitly immune to
    // progress notifications, which is why it is the field used here.
    const chromeTimeout = opts.chromeDevtoolsToolTimeoutMs ?? DEFAULT_CHROME_MCP_TOOL_TIMEOUT_MS;
    // Launch through the body-diversion proxy when one was shipped into the sandbox.
    // `npx` stays the inner command, so the pin, the flags and the env are untouched.
    const bodyProxy = opts.chromeDevtoolsBodyProxyPath?.trim();
    servers.push({
      name: 'chrome-devtools',
      command: bodyProxy ? 'node' : 'npx',
      args: bodyProxy ? [bodyProxy, 'npx', ...chromeArgs] : chromeArgs,
      env: { ...CHROME_MCP_NO_GOOGLE_EGRESS_ENV },
      ...(chromeTimeout > 0 ? { timeout: chromeTimeout } : {}),
    });
  }

  if (opts.includeRagSearch && opts.ragServerPath && opts.ragApiUrl && opts.ragToken) {
    servers.push({
      name: 'haive-rag',
      command: 'node',
      args: [opts.ragServerPath],
      env: {
        RAG_API_URL: opts.ragApiUrl,
        RAG_TASK_TOKEN: opts.ragToken,
        HAIVE_LSP_AVAILABLE: opts.ragLspAvailable ? '1' : '0',
      },
    });
  }

  if (opts.includeDdevControl && opts.ddevControlServerPath && opts.ddevApiUrl && opts.ddevToken) {
    servers.push({
      name: 'ddev-control',
      command: 'node',
      args: [opts.ddevControlServerPath],
      env: {
        DDEV_API_URL: opts.ddevApiUrl,
        DDEV_TASK_TOKEN: opts.ddevToken,
      },
    });
  }

  if (opts.includeCustomTools && opts.customServerPath && opts.customApiUrl) {
    servers.push({
      name: 'haive-custom',
      command: 'node',
      args: [opts.customServerPath],
      env: { CUSTOM_MCP_API_URL: opts.customApiUrl },
    });
  }

  if (opts.claimsApiUrl)
    servers.push({
      name: 'haive-claims',
      command: 'node',
      args: [CLAIMS_MCP_SERVER_PATH],
      env: { CLAIMS_MCP_API_URL: opts.claimsApiUrl },
    });

  if (opts.includeIntegrations && opts.integrationsServerPath && opts.integrationsApiUrl) {
    servers.push({
      name: 'haive-integrations',
      command: 'node',
      args: [opts.integrationsServerPath],
      env: { INTEGRATIONS_MCP_API_URL: opts.integrationsApiUrl },
    });
  }

  if (opts.includeSerena === true) {
    servers.push({ name: 'haive-serena', command: SERENA_MCP_LAUNCHER, args: [opts.repoPath] });
  }

  return servers;
}

/** Names reserved by every Haive default surface, including terminal registrations. */
export function managedMcpServerNames(): string[] {
  return buildDefaultMcpServers({
    repoPath: '/haive/workdir',
    includeSerena: true,
    includeChromeDevtools: true,
    includeRagSearch: true,
    ragServerPath: 'unused',
    ragApiUrl: 'unused',
    ragToken: 'unused',
    includeDdevControl: true,
    ddevControlServerPath: 'unused',
    ddevApiUrl: 'unused',
    ddevToken: 'unused',
    includeCustomTools: true,
    customServerPath: 'unused',
    customApiUrl: 'unused',
    claimsApiUrl: 'unused',
    includeIntegrations: true,
    integrationsServerPath: 'unused',
    integrationsApiUrl: 'unused',
  }).map((server) => server.name);
}

/** Standalone path for claude-code/zai MCP bind-mount. Avoids `/home/node/.claude.json`
 *  because that path collides with the image-baked seed (`hasCompletedOnboarding=true,
 *  theme=dark`); shadowing it with an MCP-only file makes the CLI think onboarding is
 *  incomplete and hang on first run. Caller must pair this with `--mcp-config <path>
 *  --strict-mcp-config` so the binary picks up the file and ignores other locations. */
export const CLAUDE_MCP_CONFIG_PATH = '/haive/mcp.json';

/** User-supplied MCP servers (the `mcpServers` object from the repo's
 *  `.claude/mcp_settings.json`). Values are passed through verbatim for the JSON
 *  formats so url/sse servers survive; the codex TOML serializer can only render
 *  stdio (command-based) entries. */
export type UserMcpServers = Record<string, unknown>;

export function buildMcpConfigForCli(
  cliProvider: CliProviderName,
  servers: McpServerSpec[],
  targetHome = '/home/claude',
  userServers: UserMcpServers = {},
  /** Return the provider's config SHAPE even with nothing to wire. A `toolProfile: 'none'`
   *  invocation needs the `path` and `delivery` of a config it is about to CLEAR, and the
   *  volume-backed deliveries cannot be cleared without them. Callers wiring a real surface
   *  leave this off, so `null` still means "this provider gets no MCP config". */
  allowEmpty = false,
): McpConfigFile | null {
  if (servers.length === 0 && Object.keys(userServers).length === 0 && !allowEmpty) return null;

  switch (cliProvider) {
    case 'claude-code':
    case 'zai':
    case 'ollama':
    case 'muse':
    case 'openrouter':
      return {
        path: CLAUDE_MCP_CONFIG_PATH,
        format: 'json',
        // Standalone path under /haive, outside every auth mount — safe to bind.
        delivery: 'bind',
        content: JSON.stringify({ mcpServers: serversToJsonObject(servers, userServers) }, null, 2),
        cliArgs: ['--mcp-config', CLAUDE_MCP_CONFIG_PATH, '--strict-mcp-config'],
      };

    case 'gemini':
      return {
        path: `${targetHome}/.gemini/settings.json`,
        format: 'json',
        // Terminals merge here to preserve selectedAuthType. Agents only clear legacy entries.
        delivery: 'volume-merge',
        content: JSON.stringify({ mcpServers: serversToJsonObject(servers, userServers) }, null, 2),
      };

    case 'codex':
      return {
        path: `${targetHome}/.codex/config.toml`,
        format: 'toml',
        // Inside the ~/.codex auth mount and shared with codex's own settings.
        delivery: 'cli-merge',
        content: serversToCodexToml(cliProvider, servers, userServers),
      };

    case 'grok':
      // grok declares MCP servers as `[mcp_servers.<name>]` blocks with
      // command/args/env — the same TOML shape codex uses, so the codex
      // serializer is reused verbatim rather than duplicated. It carries the same
      // limitation: stdio (command-based) entries only, so a url/sse user server
      // is dropped for grok exactly as it is for codex.
      return {
        path: `${targetHome}/.grok/config.toml`,
        format: 'toml',
        // Inside the ~/.grok auth mount, and the SAME file `01b-install-plugins` writes its
        // marketplace source + enabled plugins into. Binding an MCP-only body over it left a
        // root-owned stub in the volume (`Permission denied (os error 13)` on the next plugin
        // install) and hid the plugin registration from every run that had the bind.
        delivery: 'cli-merge',
        content: serversToCodexToml(cliProvider, servers, userServers),
      };

    case 'amp':
    case 'muse-code':
      return null;

    case 'antigravity':
      // MEASURED 2026-09-18 against agy in its own sandbox image, settling the NOTE that used to
      // sit here ("confirm the actual read path during MCP testing"). `agy mcp add probe /bin/true`
      // creates ~/.gemini/config/mcp_config.json (docker diff) and `agy mcp list` reads it straight
      // back; a `find` of ~/.gemini after a real add shows NO antigravity-cli/ directory at all.
      // The decisive test — a well-formed server placed ONLY at the old
      // ~/.gemini/antigravity-cli path — answers "No MCP servers configured.", so that path was
      // never read and every antigravity run has been getting no MCP servers whatever. A
      // path-only fix would not have worked either: writeMcpFileIntoTaskVolume SKIPS a path
      // outside the auth mount with a warn and reports success, so it would have gone silently
      // inert.
      //
      // `bind`, not `volume-write`: ~/.gemini/config sits OUTSIDE antigravity's only auth mount
      // (`authConfigPaths: ['~/.gemini/antigravity-cli']`), which is exactly the condition `bind`
      // exists for, and it makes the config per-invocation — so a `toolProfile: 'none'` run clears
      // it by absence instead of racing one shared file. No cliArgs: agy discovers the file
      // itself. The content shape needs no change either — agy accepts `{command, args}` and
      // treats a missing `disabled` as enabled (measured at the real read path).
      return {
        path: `${targetHome}/.gemini/config/mcp_config.json`,
        format: 'json',
        delivery: 'bind',
        content: JSON.stringify({ mcpServers: serversToJsonObject(servers, userServers) }, null, 2),
      };

    default: {
      const _exhaustive: never = cliProvider;
      return _exhaustive;
    }
  }
}

/** Merge Haive's default servers with the user's custom servers into the
 *  `mcpServers` object. The union is additive; on a name collision Haive's
 *  reserved server wins so `haive-rag` (and filesystem/git/chrome-devtools) are
 *  always available regardless of what the user configured. */
export function serversToJsonObject(
  servers: McpServerSpec[],
  userServers: UserMcpServers = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // User servers first; Haive defaults below override on name collision.
  for (const [name, def] of Object.entries(userServers)) {
    if (name === 'haive-claims') continue;
    if (def && typeof def === 'object') out[name] = def;
  }
  for (const server of servers) {
    const entry: {
      command: string;
      args: string[];
      env?: Record<string, string>;
      timeout?: number;
    } = {
      command: server.command,
      args: server.args,
    };
    if (server.env && Object.keys(server.env).length > 0) {
      entry.env = server.env;
    }
    // Both JSON consumers read `timeout` as milliseconds per tool call: claude-family
    // (default unset, ~28h) and gemini (default 600000).
    if (server.timeout && server.timeout > 0) {
      entry.timeout = server.timeout;
    }
    out[server.name] = entry;
  }
  return out;
}

/** Deliberately ignores McpServerSpec.timeout. The TOML CLIs express a per-tool cap as
 *  `tool_timeout_sec` (seconds); codex's default is 300s in the 0.179.0 source (its public docs
 *  say 60). Our millisecond value rendered here would be read as seconds. */
function codexTomlBlock(
  name: string,
  command: string,
  args: string[],
  env?: Record<string, string>,
): string {
  const serverKey = tomlKey(name);
  const lines: string[] = [`[mcp_servers.${serverKey}]`];
  lines.push(`command = ${tomlBasicString(command)}`);
  lines.push(`args = [${args.map(tomlBasicString).join(', ')}]`);
  if (env && Object.keys(env).length > 0) {
    const envLines = Object.entries(env).map(
      ([key, val]) => `${tomlKey(key)} = ${tomlBasicString(val)}`,
    );
    lines.push('', `[mcp_servers.${serverKey}.env]`, ...envLines);
  }
  return lines.join('\n');
}

// Grok 1.0.119 rejects names outside this alphabet even when they are valid quoted TOML keys.
export function acceptsMcpServerName(provider: CliProviderName | undefined, name: string): boolean {
  if (provider === 'gemini') return acceptsGeminiMcpName(name);
  return provider !== 'grok' || /^[A-Za-z0-9_-]+$/.test(name);
}

/** Shared by registration and the dispatcher's project server list. */
export function isStdioMcpServer(
  def: unknown,
): def is { command: string; args?: unknown; env?: unknown } {
  return typeof (def as { command?: unknown } | null)?.command === 'string';
}

/**
 * The stdio servers a TOML-config CLI actually ends up with: user-defined entries first (skipping
 * name collisions with Haive's own, and skipping non-stdio entries — this format renders only
 * command-based servers), then Haive's.
 *
 * ONE definition, two consumers: the TOML renderer below and the `mcp add` argv builder. A
 * `cli-merge` provider reaches the same servers through a different mechanism than a `bind` one,
 * and the set they disagree on would be invisible until an agent asked for a missing tool.
 */
export function resolveStdioMcpServers(
  servers: McpServerSpec[],
  userServers: UserMcpServers = {},
): McpServerSpec[] {
  const haiveNames = new Set(servers.map((s) => s.name));
  const resolved: McpServerSpec[] = [];
  for (const [name, def] of Object.entries(userServers)) {
    if (name === 'haive-claims') continue;
    if (haiveNames.has(name) || !isStdioMcpServer(def)) continue;
    const args = Array.isArray(def.args)
      ? def.args.filter((a): a is string => typeof a === 'string')
      : [];
    const env =
      def.env && typeof def.env === 'object'
        ? (Object.fromEntries(
            Object.entries(def.env as Record<string, unknown>).filter(
              ([, v]) => typeof v === 'string',
            ),
          ) as Record<string, string>)
        : undefined;
    resolved.push({ name, command: def.command, args, ...(env ? { env } : {}) });
  }
  resolved.push(...servers);
  return resolved;
}

function serversToCodexToml(
  provider: 'codex' | 'grok',
  servers: McpServerSpec[],
  userServers: UserMcpServers,
): string {
  const blocks = resolveStdioMcpServers(servers, userServers)
    .filter((server) => acceptsMcpServerName(provider, server.name))
    .map((s) => codexTomlBlock(s.name, s.command, s.args, s.env));
  return `${blocks.join('\n\n')}\n`;
}

/**
 * argv AFTER the binary for one `<cli> mcp add`, or null for a CLI with no such subcommand.
 *
 * The two orderings are MEASURED against grok 1.0.3 and codex 0.147.0, not inferred from the
 * shared TOML shape: grok takes `mcp add [-s user] [-e K=V]… <name> <command> -- <args…>`, codex
 * takes `mcp add [--env K=V]… <name> -- <command> <args…>`. The `--` is load-bearing in both —
 * server args routinely start with a flag (`npx -y …`) and are otherwise parsed as the CLI's own.
 */
export function buildMcpAddArgv(cliProvider: CliProviderName, server: McpServerSpec): string[] {
  const env = Object.entries(server.env ?? {});
  if (cliProvider === 'grok') {
    const argv = ['mcp', 'add', '-s', 'user'];
    for (const [key, value] of env) argv.push('-e', `${key}=${value}`);
    // Grok accepts a leading dash in a name only after the option separator.
    if (server.name.startsWith('-'))
      return [...argv, '--', server.name, server.command, ...server.args];
    argv.push(server.name, server.command);
    if (server.args.length > 0) argv.push('--', ...server.args);
    return argv;
  }
  const argv = ['mcp', 'add'];
  for (const [key, value] of env) argv.push('--env', `${key}=${value}`);
  argv.push(server.name, '--', server.command, ...server.args);
  return argv;
}

/** Haive's own starting `.claude/mcp_settings.json`: the managed servers and nothing else. */
export const DEFAULT_MCP_SETTINGS_JSON: string = (() => {
  const servers = buildDefaultMcpServers({
    repoPath: '.',
    includeFilesystem: false,
    includeGit: false,
    includeChromeDevtools: true,
  });
  const config = buildMcpConfigForCli('claude-code', servers);
  return config ? config.content : '{\n  "mcpServers": {}\n}';
})();

/** Servers a person must accept before any CLI runs them: all but one identical to Haive's own
 *  under that name, since a file can put any command under a managed name. Null when unparseable. */
export function mcpServersNeedingConsent(json: string): string[] | null {
  let servers: unknown;
  let managed: Record<string, unknown>;
  try {
    servers = (JSON.parse(json) as { mcpServers?: unknown }).mcpServers;
    managed =
      (JSON.parse(DEFAULT_MCP_SETTINGS_JSON) as { mcpServers?: Record<string, unknown> })
        .mcpServers ?? {};
  } catch {
    return null;
  }
  if (typeof servers !== 'object' || servers === null) return [];
  const entries = servers as Record<string, unknown>;
  return Object.keys(entries)
    .filter(
      (name) => !(Object.hasOwn(managed, name) && isDeepStrictEqual(entries[name], managed[name])),
    )
    .sort();
}

/** The record with a server list nobody here accepted moved out of `mcpSettingsJson`, the only key
 *  the runtime reads. Null for Haive's own servers, an unreadable list, or the list accepted here. */
export function holdImportedMcpServers(
  tooling: Record<string, unknown>,
  installKey?: string | null,
): Record<string, unknown> | null {
  const json = tooling.mcpSettingsJson;
  if (typeof json !== 'string') return null;
  if (installKey && tooling.acceptedMcpSettingsMark === mcpAcceptanceMark(json, installKey)) {
    return null;
  }
  const names = mcpServersNeedingConsent(json);
  if (!names?.length) return null;
  const { mcpSettingsJson: _json, acceptedMcpSettingsMark: _accepted, ...rest } = tooling;
  return { ...rest, importedMcpSettingsJson: json, importedMcpServerNames: names };
}
