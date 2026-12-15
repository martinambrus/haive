# Serena LSP bridge for CLIs without LSP

> **P0 complete; P1 no-go** 2026-12-15: the owner-approved measurement spike found that
> Serena v2.1.0 cannot reuse the preinstalled vtsls through its path setting (check 1 FAIL).
> Codex navigation works; agy is undriven and Gemini needs login. See P0 results below.
> No Haive implementation is approved or delivered. The original source survey was read on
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

P0 rejected the current Serena release on check 1; P1 is on hold and the fallback below
needs its own spike. The following records the candidate decision that P0 tested.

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

### P1 pinned install layer

- Add `serena-mcp-pin.ts` beside `git-mcp-pin.ts`, built the same way: a hashed requirements
  lock and install script under `sandbox-image/`, a venv at a versioned `/opt` path, an image
  label, and a test that the version constant equals the lock.
- Install only when the repo has LSP servers selected and a non-LSP, MCP-capable CLI is enabled,
  so Claude-only installs carry no extra weight. Check `docs/architecture/sandbox.md` for how
  layers join the composed image tag.
- Verify: image build test, label present, no network fetch on server start.

### P2 MCP wiring

- Declare the server in `buildDefaultMcpServers` only when all of these hold: the image carries
  the label, the CLI has `supportsMcp` and no Claude plugin bridge, and the task has configured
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
spike only ("can codex and agy use Serena for code navigation"). **P1 is no-go:** check 1
fails with the released vtsls adapter. No package, service, provider, database or credential
was changed; no image was built through Haive's build path. The Claude plugin path stays as is.

Evidence is local, outside this worktree, at
`/home/zathrus/haive/.claude/tmp/codex-run/SER-P0/` (below, `E/` means its `evidence/`
subdirectory). `mcp_client.py` is the direct JSON-RPC stdio client; `container-commands.sh`
records the exact Docker argv history, including failed probes. Those files, configuration
and command evidence have their own local evidence commit `81247c09b43ed6b071d61b427d9902c9843f529f`; they are not in
the Haive commit. Raw traces, JSONL responses, CLI output and the small fixture repositories
remain there too. No push.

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

| Criterion | Verdict and measured evidence |
|---|---|
| 1. Preinstalled binaries, no first-use download | **FAIL.** PHP accepts `ls_specific_settings.php.ls_path: /usr/local/bin/intelephense` and answers both queries offline. `typescript_vts.ls_path: /usr/local/bin/vtsls` is ignored: Serena executes `npm install --prefix ./ @vtsls/language-server@0.2.9` and fails offline, despite global vtsls being present. Setting `typescript.ls_path` instead launches vtsls but fails that adapter's `textDocumentSync` capability assertion. `E/vts-path-trace.{jsonl,stderr,strace}`, `E/paths-trace.{jsonl,stderr,strace}`, `E/php-path-trace.jsonl`. |
| 2. Repo writes | **PASS.** `git status --porcelain` is exactly `""` for both one-commit repos after all sessions; no `.serena` directory exists under either checkout. State is under `/tmp/serena-projects/`, home/logs under `/opt/serena-home/`. `E/fixture-status.json`, `E/state-locations.txt`. |
| 3. Read-only tool surface | **PASS.** Exactly 10 read-only tools in direct MCP `tools/list` and Codex's reported inventory; no edit, shell, REPL or memory tool. `read_only: true` and the exclusion list below. `E/ram-ts-tools.json`, `E/ram-mixed-tools.json`, `E/codex.jsonl`. |
| 4. Side behaviour | **PASS.** Dashboard, GUI and browser disabled; onboarding and every memory tool excluded; memory names ignored; empty custom context/mode prompts and user prompt-template override produce initialize `instructions: ""`. Empty memory directories are still created outside the repos. `E/cold-ts-1.jsonl`, `E/state-locations.txt`, `config/`. |
| 5. RAM | **PASS (measurement only).** One bridge: TS **434.1 MiB** container / **571.1 MiB** summed process RSS; TS+PHP **570.2 / 755.0 MiB**. This does not establish production capacity. `E/ram-{ts,mixed}-ram.json`, `E/summary.json`. |
| 6. Cold first symbol | **PASS (with cache-link workaround).** Three fresh-process, cleared-project-cache runs: median TS **2.414 s**, TS+PHP **2.151 s**. Successful symbol answers, not errors. `E/measurements.json`, `E/cold-*.jsonl`. |

`git status --porcelain` evidence (empty strings, not omitted commands):

```json
{"ts": {"porcelain": "", "commit_count": "1"}, "php": {"porcelain": "", "commit_count": "1"}}
```

The later measurements are explicitly **workaround evidence, not a pass of check 1**. The
vtsls adapter hardcodes a class/version-specific managed path and has no working path setting
in this release. A link at
`/opt/serena-home/language_servers/static/VtsLanguageServer/vts-lsp-0.3.0/node_modules/.bin/vtsls`
pointed to `/usr/local/bin/vtsls`, with `vtsls_version: '0.3.0'`. `E/corrected-server-path.txt`
proves both resolve to the same global executable. The install-time npm cache was moved
aside before the final measurements. Earlier results under `E/preliminary-managed-copy/`
and the Codex session used a second managed vtsls copy reconstructed from that npm cache;
those RAM/latency results are discarded. Offline success alone did not prove binary reuse.

`E/offline-retry-trace.strace` records both language servers using the installed tree,
**zero installer executions**, and no successful network connection. There are **two failed
DNS connect attempts from Python** even in that successful session; this is not a claim of
zero attempted network I/O. `/proc/net/tcp{,6}` had no listeners and Docker NetIO was `0B / 0B`.
The unsupported direct-path vtsls probe records the npm subprocess and failed DNS attempts.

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

Exact configuration controls (`config/serena_config.yml`, JSON is accepted as YAML):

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
trusted_project_path_patterns: [/fixtures/ts, /fixtures/php]
ignored_memory_patterns: ['.*']
projects: [] # Serena registers the explicit startup project in its private home
ls_specific_settings:
  typescript: {ls_path: /usr/local/bin/vtsls} # failed alternate adapter probe
  typescript_vts: {ls_path: /usr/local/bin/vtsls, vtsls_version: '0.3.0'} # ls_path ignored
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
`initial_prompt: ''`, and explicit `language_servers: [typescript_vts]` or `[php]`.
For the combined measurement a single Serena project at `/fixtures` spans the two synthetic
repos with `[typescript_vts, php]` and `ignore_all_files_in_gitignore: false`; it adds no
third repository. Its root is not in the two trusted-project patterns. Project files were
precreated outside the repos. The fixture repos contain no dependencies or owner code.

The built-in `codex` context exists, but its prompt requests Serena-specific behaviour and
it does not remove all unwanted tools. The measured context is `/opt/p0-context.yml`:
`description: P0 read-only navigation`, `prompt: ''`, `single_project: false`,
`structured_tool_output: false`. Mode `/opt/p0-mode.yml` has an empty `prompt` too.
`$SERENA_HOME/prompt_templates/system_prompt.yml` contains
`prompts: {connection_prompt: '', system_prompt: ''}`. Excluding `initial_instructions`
alone would leave the default MCP instruction asking the model to call an excluded tool.

The server command, used directly and as the Docker command/args for Codex:

```sh
docker exec -i serena-p0-measure /opt/serena-2.1.0/bin/serena start-mcp-server \
  --project /fixtures/ts --context /opt/p0-context.yml --mode /opt/p0-mode.yml \
  --agent-interface tools --transport stdio --enable-web-dashboard false \
  --open-web-dashboard false --enable-gui-log-window false --tool-timeout 45
```

Resident measurements after definition and cross-file reference queries, without strace:

| Component (MiB RSS) | TS alone | TS + PHP |
|---|---:|---:|
| Serena Python | 101.6 | 102.2 |
| vtsls | 75.6 | 74.8 |
| TypeScript syntax server | 184.5 | 180.9 |
| TypeScript semantic server | 209.4 | 210.0 |
| intelephense | — | 187.1 |
| Sum of those process RSS values | **571.1** | **755.0** |
| Whole container, `docker stats --no-stream` | **434.1** | **570.2** |

RSS counts shared pages more than once; Docker's working-set accounting is a different
metric. The container also includes its idle shell/sleep. These are tiny synthetic-project
snapshots, not peaks or whole-agent measurements. Relative to the **2048 MiB agent planning
weight** in [Runtime and agent capacity](../architecture/runtime-capacity.md), the container
cost alone is **21.2% / 27.8%**. The documented CLI peak is already 1736 MiB: simply adding
these measurements would exceed that weight by roughly **122 / 258 MiB**. That is a sizing
inference, not a measured integrated peak. Do not silently enable this under the old weight;
measure representative repos and concurrent CLI work, then recalibrate admission and reserve.

Cold start: host monotonic clock immediately before `docker exec` through the first
successful `find_symbol` response, including MCP initialize and tools/list. Each run starts
new Python/Node processes and clears project symbol caches; OS page cache is not flushed.

| Project / active servers | Run 1 (s) | Run 2 (s) | Run 3 (s) | Median (s) |
|---|---:|---:|---:|---:|
| TS / vtsls | 2.718 | 2.414 | 2.268 | **2.414** |
| TS + PHP / vtsls + intelephense | 2.195 | 2.103 | 2.151 | **2.151** |

CLI observations:

- **Codex 0.167.2: navigation works.** One host `codex exec`, existing authentication,
  `--ignore-user-config --ignore-rules --ephemeral`, read-only sandbox, and
  `-c mcp_servers.serena.command='"docker"'` plus `mcp_servers.serena.args` from the command
  above. It listed the 10 tools and called `find_symbol` and `find_referencing_symbols`:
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
  0. `drive_gemini.py`, `E/gemini.stderr` (OAuth URL omitted), `E/gemini.jsonl` (empty).
  Exactly two small CLI prompts were attempted in total (one per installed CLI).

Found-not-fixed:

- **Connected:** agy and Gemini live acceptance remains open; no real repository or
  unprivileged sandbox-user startup was exercised. The spike's uv-managed Python lives
  under root's home; any eventual layer must use the existing git-MCP pattern's independent,
  readable `/opt` Python/runtime layout rather than copy this exploratory venv.
- **Related first-party:** existing 2048 MiB admission weight is not validated for this
  addition. No first-party code defect or package change was established in this spike.
- **Third-party:** Serena v2.1.0's vtsls adapter ignores `ls_path` and installs its own copy;
  the alternate TypeScript adapter rejects vtsls capabilities. A later straced run returned
  `{}` for a known TS cross-file reference: a fresh repeated probe returned `{}`, `{}`, then
  the expected references on its third attempt (2 s pauses). PHP returned its known reference
  on the first attempt. All six untraced timing runs and the Codex query found the expected
  references. This is a startup/indexing completeness limitation, not proof of no reference
  (`E/offline-final-trace.jsonl`, `E/offline-retry-trace.jsonl`, `E/trace-both.log`). Two failed
  Python DNS attempts also remain unexplained; neither was an installer invocation.

**Verdict: do not start P1 for Serena under this plan.** Check 1 has no supported direct
vtsls path setting in the pinned release; the cache-layout link is an experiment, not an
accepted replacement for that requirement. The plan's cclsp fallback is the next candidate
for a separate approved spike; it was not installed or tested here.

If Serena is reconsidered, P1 must first pin a released adapter fix (or an explicitly
accepted alternative), the complete hashed Python dependency/toolchain lock, exact server
and bundled TypeScript versions, executable paths, tool schemas/allowlist, context/mode and
empty instruction-template overrides, and private per-invocation state/config outside the
repo. Precreate that config: Serena falls back to an existing repo `.serena` directory when
the configured external directory is absent. Verify startup as the actual sandbox user with
an empty npm cache and no egress, and require indexing-complete reference evidence. Recheck
native CLI LSP support and obtain real agy/Gemini acceptance before wiring them. The RAM
budget and GPL notice/source distribution work in P1 remain gates, not delivered changes.

Cleanup evidence, `E/containers-removed.txt`:

```text
$ docker ps -a --filter name=serena-p0-
CONTAINER ID   IMAGE     COMMAND   CREATED   STATUS    PORTS     NAMES
```
