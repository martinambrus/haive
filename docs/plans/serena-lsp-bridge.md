# Serena LSP bridge for CLIs without LSP

> **Re-verified 2026-12-20: P0 and P1 shipped.** #1452 `d3c27c1e6`. P2 MCP wiring waits for the capacity and CLI acceptance gates.
>
> **P0 complete; P1 built, PR pending** 2026-12-15: round two passes check 1 with Serena
> v2.1.0's `typescript` adapter and baked typescript-language-server; the vtsls adapter fails.
> Codex navigation works; agy is undriven and Gemini needs login. See P0 results below.
> P1 installs assets only, with an untrusted managed TypeScript tree; P2 wiring remains deferred.
> The original source survey was read on
> `main` `4b814ff5f` on 2026-11-27; the spike baseline is `52405ba9a`.

## Context

The user asked whether an MCP-to-LSP bridge could give LSP tools to the CLIs that lack them, or
replace Haive's LSP setup entirely. The owner's rule: if the CLIs that support LSP share one
implementation and need nothing excessive to set up, keep it, and use a bridge only for the rest.

## Haive today

- Language-server binaries are installed once per sandbox image by `buildLspLayer`
  (`worker/src/sandbox/lsp-layer.ts`): intelephense, vtsls, pyright, gopls, rust-analyzer,
  solargraph, jdtls. The binaries are shared by every CLI.
- The model-facing bridge is a single function, `buildLspMarketplaceCommands`
  (`worker/src/cli-adapters/_lsp-marketplace.ts`). It installs Claude Code LSP plugins from
  `Piebald-AI/claude-code-lsps`, plus the local `drupal-php-lsp` plugin. All six claude-binary
  adapters call it: claude-code, zai, ollama, muse, grok, openrouter.
- `supportsLsp: false` in `shared/src/cli-providers/catalog.ts` for codex, gemini, antigravity
  and amp. All except amp have `supportsMcp: true`.
- Per-CLI MCP config already exists (`buildMcpConfigForCli`, `worker/src/sandbox/mcp-config.ts`):
  codex TOML at `~/.codex/config.toml`, gemini `~/.gemini/settings.json`, agy by bind mount.
  `buildDefaultMcpServers` is where a default server is declared.
- The pinned, prebuilt Python MCP server pattern already exists: `worker/src/sandbox/git-mcp-pin.ts`
  (`sandbox-image/git-mcp-requirements.txt` plus an install script, digest in the layer, image
  label `haive.git-mcp`, server declared only for an image that carries the label).

Conclusion: the Claude family meets the owner's rule, so keep the plugin path. A bridge is only
for codex, gemini and antigravity. Amp has no MCP support, so a bridge cannot help it.

Native support check (web, 2026-11-27): Codex CLI had no built-in LSP as of v0.125 (issue #8745
proposes it). The Gemini CLI changelog through v0.54 (2026-08-06) shows no LSP entry. Re-check both
before P1. If either ships native LSP, give that CLI the native path, not the bridge.

## Candidates

All numbers come from the GitHub API on 2026-11-27.

| Project | Last commit | Stars | License | Verdict |
|---|---|---|---|---|
| ktnyt/cclsp | 2026-02-22 | 675 | MIT | Fallback only. Active development stopped (issue #40, `wontfix`): the author points to Claude Code plugins, which do not help non-Claude CLIs |
| isaacphi/mcp-language-server | 2025-06-03 | 1.6k | BSD-3 | Rejected: dead, one release (v0.1.1, 2025-05) |
| YZTangent/lsmcp | 2025-12-31 | 0 | none | Rejected |
| oraios/serena | 2026-11-24, v2.1.0 (2026-10-19) | 31.7k | GPL-3.0 app, MIT `solidlsp` | Chosen |

cclsp details, kept in case of fallback:
- Node stdio server, configured by `cclsp.json` (`CCLSP_CONFIG_PATH`).
- Starts each server from a `command` array, so it can reuse the `buildLspLayer` binaries.
- Tools: `find_definition`, `find_references`, `rename_symbol`, `rename_symbol_strict`,
  `get_diagnostics`, `restart_server`.
- The rename tools write files and `.bak` copies.
- Starts every configured server at launch (issue #36).
- One `rootDir` per server.

## Decision

P0 round two passes check 1 through the `typescript` adapter. P1 can proceed only by baking
typescript-language-server and its pinned TypeScript alongside the existing servers, with the
other gates recorded below. This documents the spike verdict; it does not deliver or approve
Haive implementation. The fallback below was not tested.

Use Serena, in read-only mode, as the LSP bridge for codex, gemini and antigravity. The deciding
factor is maintenance: the bridge sits in every run of those CLIs, and Serena is the only candidate
under active development.

Facts behind the choice:
- Serena has a `read_only: true` project setting (its changelog records fix #1938, which applies it
  to the base tool set) and `excluded_tools`.
- It covers 40+ languages, with these capabilities: find symbol, symbol overview, references,
  declaration, implementations and diagnostics.
- Runtime is Python 3.13 via uv, the same shape as the baked git MCP server.

GPL-3.0: Haive runs Serena unmodified as a separate process and links nothing, but an image that
contains it redistributes it. Ship its license notice and a pointer to the source with the image.

Fallback, if P0 fails check 1 or 2: cclsp pinned to a commit, or forked (MIT, small), with
`rename_symbol` and `rename_symbol_strict` turned off.

## Phases

### P0 spike (no Haive code)

Run Serena by hand in a sandbox image that has the `buildLspLayer` binaries, against one
TypeScript repo and one PHP repo, driven by codex and gemini. Pass all of:

1. Binaries: Serena uses the preinstalled `/usr/local/bin` servers and downloads nothing at
   startup or first use with egress closed. If it downloads servers itself, find the setting that
   points it at given paths. If there is none, P0 fails.
2. Repo writes: nothing appears in `git status` of the repo after a session. Serena keeps
   `.serena/` (project.yml, memories) inside the project by default; it must be configurable to
   a path outside the repo, or under a path the sandbox already masks
   (`docs/architecture/sandbox-masking.md`). If neither works, P0 fails.
3. Read-only: with `read_only: true` plus `excluded_tools`, the tool list in the CLI's init or
   `tools/list` holds no edit, shell or memory-write tool. Record the exact tool names.
4. Side behaviour: the web dashboard, onboarding prompt, memories and injected system
   instructions can all be turned off. Record the flags or contexts used (check whether a
   `codex` context exists).
5. Cost: resident RAM of Serena plus its servers per sandbox, measured for TS alone and for
   TS + PHP. Compare with the budget in `docs/architecture/runtime-capacity.md`.
6. Latency: time to the first `find_symbol` answer on a cold start.

Record results in this file under P0 results.

### P1 pinned install layer — built, PR pending (2026-12-15)

Owner decision: bake the managed TypeScript tree and keep every task project untrusted.
Implementation and P2 state-directory handoff: [Sandbox](../architecture/sandbox.md#optional-serena-mcp-install-layer-p1).

- Bake `typescript-language-server@4.3.3` with `typescript@5.7.3` at a fixed readable path,
  selecting Serena's `typescript` adapter and setting `ls_path` to that executable. Today
  `packages/worker/src/sandbox/lsp-layer.ts:83` bakes vtsls, not typescript-language-server.
  P1 adds the latter for Serena; the Claude plugin path keeps vtsls. Resolve the adapter's
  trusted-project/managed-tsdk requirement before applying this to owner repositories.
- Add `serena-mcp-pin.ts` beside `git-mcp-pin.ts`, built the same way: a hashed requirements
  lock and install script under `sandbox-image/`, a venv at a versioned `/opt` path, an image
  label, and a test that the version constant equals the lock.
- Install only when the repo has LSP servers selected and a non-LSP, MCP-capable CLI is enabled,
  so Claude-only installs carry no extra weight. Check `docs/architecture/sandbox.md` for how
  layers join the composed image tag.
- Verify: image build test, label present, no network fetch on server start.

### P2 MCP wiring

- Acceptance gate: measure the agent plus Serena and selected servers on representative repos,
  then recalibrate the admission weight and cgroup limit before enabling the bridge. The current
  2048 MiB weight is below the additive estimates 1736 + 385.5 = 2121.5 MiB (TS) and
  1736 + 568.1 = 2304.1 MiB (TS+PHP). These use the measured agent peak and tiny-fixture server
  container medians; they are not a combined peak measurement. See
  [Runtime and agent capacity](../architecture/runtime-capacity.md) and P1's measurements in
  [Sandbox](../architecture/sandbox.md#optional-serena-mcp-install-layer-p1).

- Declare the server in `buildDefaultMcpServers` only when all of these hold: the image carries
  the recipe label, glibc compatibility and a matching versioned install stamp (Alpine skips
  installation), the CLI has `supportsMcp` and no Claude plugin bridge, and the task has configured
  LSP languages (`worker/src/lsp/configured-lsp.ts`).
- Render it through the existing codex TOML, gemini JSON and agy paths in `buildMcpConfigForCli`.
- Verify: per-CLI config snapshot tests. A live run on each of codex, gemini and agy lists the
  read-only tools.

### P3 capability flag split

- `supportsLsp` currently means two things. One is "the model has LSP tools". The other is
  Claude-plugin-specific behaviour: the dispatcher's agent-persona path gate
  (`orchestrator/dispatcher.ts`, the `!adapter.supportsLsp` check near the markdown
  `projectAgentsDir` test) and `buildPluginInstallCommands`.
- Do not flip the boolean for codex, gemini or agy. Replace it with a bridge kind, for example
  `lspBridge: 'claude-plugin' | 'serena-mcp' | null`. Then update every reader by its caller
  contract: the catalog, the adapters, the dispatcher, `configured-lsp.ts`, the web provider UI,
  and the catalog tests.
- Verify: grep finds no remaining `supportsLsp` reader. Existing LSP tests stay green.

### P4 prompts and verification

- The retrieval guidance names Claude's LSP operations generically
  (`step-engine/steps/_retrieval-guidance.ts`, `RETRIEVAL_GUIDANCE_WITH_LSP`). Add a Serena variant
  that names Serena's tool names as recorded in P0, so no prompt names a tool the CLI lacks
  (`docs/architecture/retrieval-protocol.md`).
- Extend the LSP readiness and verification path (`lspDispatchState`, `01b1-verify-composed-lsp`,
  `worker/src/lsp/final-verification.ts`) to probe the Serena bridge, not the plugin.
- Verify: unit tests for the prompt variant per bridge. One real codex task uses an LSP tool, as
  seen in its tool usage.

## Rollback

Each phase is additive and gated:
- P1 adds an image layer that no server spec uses until P2.
- P2's server spec is gated on the image label, so removing the spec (or the layer) brings back
  today's behaviour without a data change.
- P3 is a type-level rename and stays reversible while no persisted data holds the new field. Keep
  it in code only, not in a DB column.

No migration is planned. If one becomes necessary, write its rollback first.

## Not adopted

- Replacing the Claude plugin path with Serena. The plugin path is one function across six
  adapters and meets the owner's rule.
- Serena's JetBrains backend (paid) and its editing tools. Haive's CLIs edit through their own
  tools, and Haive's review and fix loop assume that.
- mcp-language-server and lsmcp. See Candidates.

## P0 results

Measured 2026-12-15 on `docs/serena-p0`, baseline `52405ba9a`. The owner approved this
spike only ("can codex and agy use Serena for code navigation"). **P1 is conditional go:**
check 1 passes with the `typescript` adapter plus baked typescript-language-server; the released
vtsls adapter still fails. No package, service, provider, database or credential
was changed; no image was built through Haive's build path. The Claude plugin path stays as is.

Evidence is `.claude/tmp/codex-run/SER-P0/`, repo-relative to the main checkout, **untracked,
measuring machine only** (outside this worktree). `E/` means its `evidence/` subdirectory;
`R/` means `E/round2/`. `mcp_client.py` is the direct JSON-RPC stdio client;
`container-commands.sh` records round one's Docker argv history, including failed probes.
`fix-1/setup.py`, `fix-1/probe.py`, `fix-1/telemetry_control.py`, `fix-1/summarize.py` and
`fix-1/container-commands.sh` record round two's commands and method. The local evidence git
repo now commits the raw traces, JSONL, source snapshots, clients, config, summaries and a
synthetic-fixture archive in `299d6245cf2ca7df8743ebf7a4c435b8e9e31fbd` (following round one's
`81247c09b43ed6b071d61b427d9902c9843f529f`). These are not in the Haive commit and are not
available on other machines. No push.

All six local `haive-cli-sandbox:*` tags were inspected, and each was run with
`ls /usr/local/bin` in a named `--rm --network none` container (`E/all-image-binaries.txt`). None
contained vtsls or intelephense. `buildLspLayer` emits a `# haive-lsp-selection:` Dockerfile
comment, not a dedicated LSP image label; the inspected core/provider identity and git-MCP
labels are not installation evidence. The closest base was `haive-cli-sandbox:latest`, ID
`sha256:3caac894d9acb7304312803afcf4b54ee8522287884f4c6edf87deccdbac18fc`.

A throwaway installer used the same two npm recipes as `lsp-layer.ts`:

```sh
uv venv --python 3.13 /opt/serena-2.1.0
uv pip install --python /opt/serena-2.1.0/bin/python 'git+https://github.com/oraios/serena.git@v2.1.0'
npm_config_engine_strict=true npm install -g --prefix /usr/local @vtsls/language-server typescript
npm_config_engine_strict=true npm install -g --prefix /usr/local intelephense
```

The exact released Serena pin is [v2.1.0](https://github.com/oraios/serena/releases/tag/v2.1.0),
commit `5e4f5cd173c7ff3eed37ee3f1de6c266b937c5dc`. Resolved: CPython **3.13.15**, Node
**24.19.0**, `@vtsls/language-server` **0.3.0**, global TypeScript **7.0.2**, intelephense
**1.18.5** (`E/install.log`, `E/versions.txt`, `E/versions-final.json`,
`E/dependency-lock.txt`). vtsls runs its own bundled TypeScript, whose paths appear in the
RSS evidence; the separately installed global TypeScript is not that process's source.
The private install snapshot was `serena-p0:2.1.0`, ID
`sha256:e4b2d7b4d1f0781a9f0ea99eb96f0c8334d7dfc35115113299ef92ef68a138f2`.
Configuration was then copied into its throwaway measurement container; the snapshot alone
is not the final configuration. The container used `--network none`, with only the synthetic
fixtures bind-mounted read-write. No named volume, socket or auth directory was mounted
(`E/container-inspect.json`). Both container and private snapshot have been removed.

Round two starts from the same `haive-cli-sandbox:latest` image ID, reinstalls Serena from
the complete round-one dependency pins (`fix-1/requirements.txt`), and installs these exact
server versions in the throwaway installer:

```sh
npm_config_engine_strict=true npm install -g --prefix /opt/serena-ts-ls typescript-language-server@4.3.3 typescript@5.7.3
npm_config_engine_strict=true npm install -g --prefix /usr/local intelephense@1.18.5
```

The TS executable is `/opt/serena-ts-ls/bin/typescript-language-server`; its TypeScript is
`/opt/serena-ts-ls/lib/node_modules/typescript/lib/tsserver.js`. No vtsls or managed-server
cache link is used in round two. Install-time npm and uv caches are removed before taking
the private `serena-p0:round2` snapshot (`R/image-id.txt`); measurements run in
`serena-p0-measure-r2` with `--network none`, and only the synthetic fixtures mounted.
`R/install.log`, `R/versions.txt` and `R/container-inspect.json` record the pins and isolation.
The container and private image were removed after measurement.

| Criterion | Verdict and measured evidence |
|---|---|
| 1. Preinstalled binaries, no first-use download | **PASS via `typescript`; FAIL via `typescript_vts`.** Round two uses `typescript.ls_path: /opt/serena-ts-ls/bin/typescript-language-server` (4.3.3, TypeScript 5.7.3) and PHP's `/usr/local/bin/intelephense` (1.18.5). With the synthetic projects listed in `trusted_project_path_patterns`, all 10 read-only tools answer on the combined `/fixtures` project (TS paths; `get_diagnostics_for_file` returned `{}` on a clean file); TS and PHP definitions and known cross-file references answer offline, with zero installer executions. `R/offline-typescript-trace.{jsonl,stderr,strace}`, `R/all-tool-answers.json`. Round one's vtsls adapter ignores `ls_path`, executes `npm install --prefix ./ @vtsls/language-server@0.2.9` and fails offline; passing vtsls to `typescript` instead fails its capability assertion. `E/vts-path-trace.{jsonl,stderr,strace}`, `E/paths-trace.{jsonl,stderr,strace}`. |
| 2. Repo writes | **PASS.** `git status --porcelain` is exactly `""` for both one-commit repos after all sessions; no `.serena` directory exists under either checkout. State is under `/tmp/serena-projects/`, home/logs under `/opt/serena-home/`. `R/fixture-status.json`, `R/state-locations.txt`; round-one equivalents under `E/`. |
| 3. Read-only tool surface | **PASS.** Exactly the same 10 read-only tools in round-two MCP `tools/list`, round-one MCP and Codex's reported inventory; no edit, shell, REPL or memory tool. `read_only: true` and the exclusion list below. `R/offline-typescript-trace-tools.json`, `E/codex.jsonl`. |
| 4. Side behaviour | **PASS.** Dashboard, GUI and browser disabled; onboarding and every memory tool excluded; memory names ignored; empty custom context/mode prompts and user prompt-template override produce initialize `instructions: ""`. Empty memory directories are still created outside the repos. `R/cold-ts-1.jsonl`, `R/state-locations.txt`, `config/`, `fix-1/config/`. |
| 5. RAM | **PASS (measurement only).** N=3 fresh-session snapshots per configuration, median: TS **397.8 MiB** container / **527.1 MiB** summed process RSS; TS+PHP **531.8 / 712.4 MiB**. This does not establish production capacity. `R/cold-{ts,mixed-ts}-{1,2,3}-ram.json`, `R/summary.json`. |
| 6. Cold first TS / PHP symbol | **PASS via `typescript`, no cache link.** N=3 per row: first TS symbol median **1.348 s** (TS alone), **1.531 s** (TS+PHP); first PHP symbol **1.443 s** (PHP alone), **1.182 s** (TS+PHP). Fresh processes, cleared project caches; successful symbols and first-query cross-file references in all runs. `R/measurements.json`, `R/cold-*.jsonl`. |

`git status --porcelain` evidence (empty strings, not omitted commands):

```json
{"ts": {"porcelain": "", "commit_count": "1"}, "php": {"porcelain": "", "commit_count": "1"}}
```

Round one's later vtsls measurements were **workaround evidence, not a pass of check 1**. The
vtsls adapter hardcodes a class/version-specific managed path and has no working path setting
in this release. A link at
`/opt/serena-home/language_servers/static/VtsLanguageServer/vts-lsp-0.3.0/node_modules/.bin/vtsls`
pointed to `/usr/local/bin/vtsls`, with `vtsls_version: '0.3.0'`. `E/corrected-server-path.txt`
proves both resolve to the same global executable. The install-time npm cache was moved
aside before the final measurements. Earlier results under `E/preliminary-managed-copy/`
and the Codex session used a second managed vtsls copy reconstructed from that npm cache;
those RAM/latency results are discarded. Offline success alone did not prove binary reuse.
Round two supersedes the final round-one RAM/latency values with direct-path adapter measurements.

`R/offline-typescript-trace.strace` records both preinstalled language servers and the baked
TypeScript tree, **zero installer executions**, and no successful network connection. The
initial session still makes **two failed Python DNS connects**. Round-two stderr identifies
the cause as Serena's startup usage reporting (`send_usage_info`); the saved
`E/serena-source/agent.py:751-770` shows its request and opt-out. A separate otherwise identical
offline control with `SERENA_USAGE_REPORTING=false` answers both languages' definitions and
references with **zero INET connect attempts** (`R/offline-no-telemetry-trace.{jsonl,stderr,strace}`,
`R/telemetry-control.json`). Pin that environment variable in P1. The RAM/latency runs below
keep the default reporting setting, as in round one; the telemetry control is not a timing run.
`/proc/net/tcp{,6}` has no listeners and sampled Docker NetIO is `0B / 0B`. Round one's failed
direct-path vtsls probe remains evidence of its attempted npm installation.

Exact exposed tool list (direct MCP names; Codex displayed the same set):

```text
read_file
list_dir
find_file
search_for_pattern
get_symbols_overview
find_symbol
find_referencing_symbols
find_implementations
find_declaration
get_diagnostics_for_file
```

Exact final adapter configuration (`fix-1/config/serena_config.yml`; unchanged exclusions
from `config/serena_config.yml`; JSON is accepted as YAML):

```yaml
# SERENA_HOME=/opt/serena-home
agent_interface: tools
language_backend: LSP
web_dashboard: false
web_dashboard_open_on_launch: false
gui_log_window: false
base_modes: []
default_modes: []
token_count_estimator: CHAR_COUNT
project_serena_folder_location: /tmp/serena-projects/$projectFolderName/.serena
trusted_project_path_patterns: [/fixtures/ts, /fixtures/php, /fixtures]
ignored_memory_patterns: ['.*']
projects: [] # Serena registers the explicit startup project in its private home
ls_specific_settings:
  typescript: {ls_path: /opt/serena-ts-ls/bin/typescript-language-server}
  php: {ls_path: /usr/local/bin/intelephense}
excluded_tools:
  - activate_project
  - create_text_file
  - delete_lines
  - delete_memory
  - edit_memory
  - execute_shell_command
  - get_current_config
  - get_diagnostics_for_symbol
  - initial_instructions
  - insert_after_symbol
  - insert_at_line
  - insert_before_symbol
  - jet_brains_debug
  - jet_brains_find_declaration
  - jet_brains_find_implementations
  - jet_brains_find_referencing_symbols
  - jet_brains_find_symbol
  - jet_brains_get_symbols_overview
  - jet_brains_inline_symbol
  - jet_brains_list_inspections
  - jet_brains_move
  - jet_brains_rename
  - jet_brains_run_inspections
  - jet_brains_safe_delete
  - jet_brains_type_hierarchy
  - list_memories
  - list_queryable_projects
  - onboarding
  - open_dashboard
  - query_project
  - read_memory
  - remove_project
  - rename_memory
  - rename_symbol
  - replace_content
  - replace_in_files
  - replace_lines
  - replace_symbol_body
  - restart_language_server
  - safe_delete_symbol
  - serena_info
  - serena_repl
  - write_memory
```

Every project config also has `read_only: true`, the same `excluded_tools`,
`initial_prompt: ''`, and explicit `language_servers: [typescript]` or `[php]`.
For the combined measurement a single Serena project at `/fixtures` spans the two synthetic
repos with `[typescript, php]` and `ignore_all_files_in_gitignore: false`; it adds no
third repository. Round two explicitly trusts that synthetic parent too. Unlike vtsls, the
`typescript` adapter refuses a custom launch path for an untrusted project unless it finds
its managed TypeScript tree (`E/solidlsp-source/language_servers/typescript_language_server.py`,
`_create_tsserver_initialization_options`). Trusted projects may load workspace TypeScript.
These fixtures have no dependencies or owner code, and the trace proves which baked tsserver
ran. This does not establish safe tsdk selection for arbitrary owner repositories: P1 must
resolve that requirement without blanket trust. Project files were precreated outside the repos.

The built-in `codex` context exists, but its prompt requests Serena-specific behaviour and
it does not remove all unwanted tools. The measured context is `/opt/p0-context.yml`:
`description: P0 read-only navigation`, `prompt: ''`, `single_project: false`,
`structured_tool_output: false`. Mode `/opt/p0-mode.yml` has an empty `prompt` too.
`$SERENA_HOME/prompt_templates/system_prompt.yml` contains
`prompts: {connection_prompt: '', system_prompt: ''}`. Excluding `initial_instructions`
alone would leave the default MCP instruction asking the model to call an excluded tool.

Round-two server command (round one and Codex used container `serena-p0-measure`):

```sh
docker exec -i serena-p0-measure-r2 /opt/serena-2.1.0/bin/serena start-mcp-server \
  --project /fixtures/ts --context /opt/p0-context.yml --mode /opt/p0-mode.yml \
  --agent-interface tools --transport stdio --enable-web-dashboard false \
  --open-web-dashboard false --enable-gui-log-window false --tool-timeout 45
```

Resident measurements after definition and cross-file reference queries, without strace:
**N=3 snapshots per configuration**, one in each fresh timing session (`cold-ts-*` and
`cold-mixed-ts-*`). The table shows medians; the summed-RSS median is computed from each
snapshot's sum, not by adding component medians.

| Component (MiB RSS, median) | TS alone | TS + PHP |
|---|---:|---:|
| Serena Python | 101.9 | 102.0 |
| typescript-language-server | 62.9 | 62.8 |
| TypeScript syntax server | 174.9 | 174.3 |
| TypeScript semantic server | 185.6 | 187.4 |
| intelephense | — | 186.6 |
| Sum of server process RSS per snapshot | 527.1 | 712.4 |
| Whole container, `docker stats --no-stream` | 397.8 | 531.8 |

RSS counts shared pages more than once; Docker's working-set accounting is a different
metric. The container also includes its idle shell/sleep. These are tiny synthetic-project
snapshots, not peaks or whole-agent measurements. Relative to the **2048 MiB agent planning
weight** in [Runtime and agent capacity](../architecture/runtime-capacity.md) (`:11`), the container
cost alone is **19.4% / 26.0%**. The documented CLI peak is already 1736 MiB: simply adding
these measurements would exceed that weight by roughly **86 / 220 MiB**. That is a sizing
inference, not a measured integrated peak. Do not silently enable this under the old weight;
measure representative repos and concurrent CLI work, then recalibrate admission and reserve.
Round one's final vtsls snapshots were **N=1** per configuration: TS **434.1 / 571.1 MiB**
(container / summed RSS), TS+PHP **570.2 / 755.0 MiB** (`E/summary.json`); they are historical
cache-link measurements, not measurements of the new adapter.

Cold start: host monotonic clock immediately before `docker exec` through the first
successful `find_symbol` response, including MCP initialize and tools/list. Each run starts
new Python/Node processes and clears project symbol caches; OS page cache is not flushed.
**N=3 per language/configuration row**; mixed PHP-first runs request PHP before any TS symbol,
and mixed TS-first runs request TS first. All runs then assert the expected cross-file
references on the first query (both languages in each mixed run).

| First symbol / active servers | Run 1 (s) | Run 2 (s) | Run 3 (s) | Median (s) |
|---|---:|---:|---:|---:|
| First TS symbol / TS alone | 1.348 | 1.363 | 1.340 | **1.348** |
| First TS symbol / TS + PHP | 1.467 | 1.531 | 1.538 | **1.531** |
| First PHP symbol / PHP alone | 1.499 | 1.443 | 1.234 | **1.443** |
| First PHP symbol / TS + PHP | 1.142 | 1.182 | 1.349 | **1.182** |

Round one's vtsls **first TS symbol** medians were 2.414 s (TS) and 2.151 s (TS+PHP),
N=3 (`E/measurements.json`). Its faster mixed ordering is noise/page-cache sensitivity,
not evidence that adding PHP improves startup. Round two's TS-first ordering does not
repeat it; the PHP-first mixed median is also lower than PHP alone, which should likewise
be treated as noise. No statistical speedup or real-repository latency claim follows.

CLI observations:

- **Codex 0.167.2: navigation works.** One host `codex exec`, existing authentication,
  `--ignore-user-config --ignore-rules --ephemeral`, read-only sandbox, and
  `-c mcp_servers.serena.command='"docker"'` plus `mcp_servers.serena.args` from the command
  above, using round one's container name. It listed the 10 tools and called `find_symbol`
  and `find_referencing_symbols`:
  definition `src/greeter.ts:2–4`, import `src/main.ts:1`, constructor use `src/main.ts:3`.
  It also attempted `read_file` for the inherited chat-checklist skill outside the fixture;
  Serena refused that path. No shell/edit call. This run predates correction of the managed
  vtsls copy, so it proves MCP/CLI navigation, not shared-binary reuse. `drive_codex.py`,
  `E/codex.jsonl`, `E/codex-exit.txt` (0).
- **agy: not driven.** No host binary; no install or container credentials attempted.
  `buildMcpConfigForCli('antigravity', ...)` can express the measured stdio transport as
  `{mcpServers:{serena:{command,args,env}}}` at `~/.gemini/config/mcp_config.json` (bind
  delivery). The server advertises ordinary object `inputSchema` tools over MCP JSON-RPC;
  their schemas are discovered, not embedded in that config. Representable configuration
  is established; actual agy schema acceptance/tool use remains unverified.
- **Gemini 0.29.5: not driven through a model.** The one headless attempt requested an OAuth
  authorization code; stdin was closed, browser launch disabled, and no input/login was
  supplied. It exited without a model response or MCP calls, even though its exit code was
  0. `drive_gemini.py`, `E/gemini.stderr` (1 byte), `E/gemini.jsonl` (stdout originally
  713 bytes, only the login prompt and URL). Round two replaces that URL with
  `<login URL removed>` (stdout now 166 bytes); original byte counts and exit code 0 are
  preserved in `R/gemini-scrub.json` and `E/gemini-exit.txt`.
  Exactly two small CLI prompts were attempted in round one (one per installed CLI).
  **No CLI prompt or paid call was made in round two.**

Found-not-fixed:

- **Connected:** agy and Gemini live acceptance remains open; no real repository or
  unprivileged sandbox-user startup was exercised. The spike's uv-managed Python lives
  under root's home; any eventual layer must use the existing git-MCP pattern's independent,
  readable `/opt` Python/runtime layout rather than copy this exploratory venv. The custom-path
  TypeScript adapter's managed-tsdk/trust contract is unresolved for owner repositories.
- **Related first-party:** existing 2048 MiB admission weight is not validated for this
  addition. No first-party code defect or package change was established in this spike.
- **Third-party:** Serena v2.1.0's vtsls adapter ignores `ls_path` and installs its own copy;
  passing vtsls to the alternate TypeScript adapter rejects its capabilities (not a failure
  with the correct typescript-language-server). A round-one straced run returned
  `{}` for a known TS cross-file reference: a fresh repeated probe returned `{}`, `{}`, then
  the expected references on its third attempt (2 s pauses). PHP returned its known reference
  on the first attempt. All six untraced timing runs and the Codex query found the expected
  references. This is a startup/indexing completeness limitation, not proof of no reference
  (`E/offline-final-trace.jsonl`, `E/offline-retry-trace.jsonl`, `E/trace-both.log`). Two failed
  Python DNS attempts are now attributed to startup usage reporting, with the offline
  opt-out verified above. Serena's fallback to a repo `.serena` when the external directory
  is absent remains unchanged. Round two's `typescript` reference queries all returned the expected
  hits on the first query; real-repository indexing completeness remains a P1 gate.

**Verdict: P1 can proceed only by baking typescript-language-server and its TypeScript.**
Serena v2.1.0's `typescript` adapter passes check 1 with the correct server and supported
`ls_path`; the vtsls adapter still fails. `packages/worker/src/sandbox/lsp-layer.ts:83`
currently bakes `@vtsls/language-server` plus `typescript`, not typescript-language-server.
P1 would add the measured pinned server/TypeScript tree at a readable fixed image path and
select `typescript` for Serena, preserving the existing Claude plugin installation. The
measured path needs no cache-layout link or upstream vtsls fix, but it ran with the synthetic
projects trusted: the adapter accepts a user `ls_path` for an untrusted project only when a
managed TypeScript tree exists, so P1 must either trust the task's project or bake a managed
tsdk tree; that choice is unresolved. The cclsp fallback
was not installed or tested here. This clears the spike gate only; no Haive implementation
is approved or delivered.

P1 must pin Serena and the complete hashed Python dependency/toolchain lock,
`typescript-language-server@4.3.3`, its `typescript@5.7.3`, `intelephense@1.18.5`, executable
paths, tool schemas/allowlist, context/mode and empty instruction-template overrides, plus
`SERENA_USAGE_REPORTING=false` and private per-invocation state/config outside the repo.
Precreate that config: Serena falls back to an existing repo `.serena` directory when
the configured external directory is absent. Resolve the custom-path adapter's trusted-project/
managed-tsdk contract without allowing arbitrary workspace TypeScript by blanket trust.
Verify startup as the actual sandbox user with an empty npm cache and no egress, and require
indexing-complete reference evidence on representative repos. Recheck native CLI LSP support
and obtain real agy/Gemini acceptance before wiring them. The RAM budget and GPL notice/source
distribution work remain gates. Round one's criteria 2-4 and CLI limitations still apply;
the new tiny-fixture measurements do not establish production capacity or full CLI acceptance.

Cleanup evidence, `R/containers-removed.txt` (round one: `E/containers-removed.txt`):

```text
$ docker ps -a --filter name=serena-p0-
CONTAINER ID   IMAGE     COMMAND   CREATED   STATUS    PORTS     NAMES
```
