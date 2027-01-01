# Secret and git-data masking

Secret-file masking (default on, Tier 1): before each cli-exec invocation the worker hides files matching a secret deny-list from the AI CLI agent by bind-mounting empty read-only files over them inside the cli-exec sandbox (`packages/worker/src/queues/cli-exec/secret-mask.ts`, threaded via `resolveSecretMasks` in `exec-core.ts` for the `cli`/`agent_mining`/sub-agent kinds). The effective set is `DEFAULT_SECRET_DENY_GLOBS` (in `@haive/shared`) plus per-repo `secret_mask_deny_extend`, minus `DEFAULT_SECRET_CARVEOUTS` and per-repo `secret_mask_allow`. Untracked files only (`git ls-files` filter) — committed secrets are out of scope FOR MASKING, and are instead REPORTED once per repo by the `07_7-secret-sweep` onboarding step (which is why they are two features and not one: masking stops an agent reading a secret, the sweep tells the human one is already in their history). The tracked filter asks each linked worktree about its own paths, because `git ls-files` reports paths relative to the tree it runs in, so the repo root never lists `.haive/worktrees/<name>/x`. The app runtime (app-runner and DDEV mount the same `haive_repos` subpath with no secret masks, only the git-data mounts below) still sees the real files. Per-repo controls live on the tooling settings page (`secret_mask_enabled`/`secret_mask_allow`/`secret_mask_deny_extend`); `CONFIG_KEYS.SECRET_MASK_ENABLED` is the global kill-switch.

Committed snapshots have no live Git index. Their host-verified tracked inventory is threaded into
both target and base secret masking, and into dispatch-time persona reads and exec-time pasted-persona
rechecks. Inventory membership grants exactly the ordinary tracked exemption: a committed `.env`
stays visible. Files absent from the inventory are refused before mounting; the masking helper
retains its ordinary deny/carveout, repository allow/extend and global/per-repository toggle
behavior for non-snapshot callers. Inventory validation happens
before those toggles and an invalid, foreign or missing inventory refuses dispatch even when
masking is off. Snapshot mounts remain read-only with no writable metadata overlay.

Masking fails closed. A scan that throws, a scan root that is not a readable directory, a match count over `SECRET_MASK_LIMIT`, or a task/repository row that cannot be resolved raises `SecretMaskError` instead of masking a partial set — a subset leaves the remainder readable, which is the one outcome the deny-list exists to prevent. "Masking is off" and "no secrets found" are only ever concluded from evidence that says so: the kill-switch or `secret_mask_enabled`. A task with no repository has no repository policy, but its scratch workspace (`_scratch/<taskId>`, which `kb_author` and repo-less custom types run in) is still mounted, so it is scanned with the default deny-list; only an invocation with no mount at all returns no masks. The repo root mirrors `resolveTaskRepoMount` exactly, so a repo with no `storage_path` is scanned at its named-volume subpath rather than skipped, and the root is `stat`ed before the scan — glob answers `[]` for a root that does not exist, which is byte-identical to a clean repo, while the sandbox mount binds the real tree regardless of what the worker can see. `handleCliExecJob` records it on the invocation (exit -1) and fails the step. The escape hatches are the repo's `secret_mask_allow` globs and the masking toggles; disabling masking skips the scan and never raises.

**DDEV-generated configuration masking.** Before dispatch, the `#ddev-generated` config
mask protects marked DDEV files from agent edits. Repository lookup, directory listing or
file-read failures refuse the invocation. Strict fs-safe reads keep confirmed ENOENT/ENOTDIR
absence as no mask. The outer resolver reports `DDEV_GENERATED_MASK_FAILED` with stable,
path-free retry guidance instead of continuing with a partial scan.

## Claude-family project settings (ECC P0b PR1)

Every managed repository-reading Claude-binary dispatch (`claude-code`, `zai`, `ollama`,
`muse`, `openrouter`) uses `--setting-sources user,project --settings
/haive/claude-policy/settings.json`. This includes one-shot and streaming input, ordinary
steps, mining, reviewers/refuters, tool-disabled summaries, native sub-agent calls, each
sequential sub-agent process, and the direct plugin marketplace/install commands in 01b.
The last spawn seam appends it after provider/MCP args for `-p` calls; 01b prefixes
these root options before its `plugin` subcommand. The stream header and stored `stream_log`
show the final flags and owned sandbox path, never the settings file content. The five
adapters declare their binary family even when the executable has a custom name. Older queued specs are recognized
by their Claude executable or existing Claude flags/environment. Auth, version and login
probes mount no repository and stay outside this policy.

Measured on Claude Code 2.1.332: `user` alone also removes repository skills, agents,
CLAUDE.md/imported AGENTS.md, commands and project MCP. `user,project` preserves all of
these while excluding `.claude/settings.local.json`. Only the cwd's project settings load;
repository-root and intermediate settings do not load for a nested cwd. The CLI re-reads
settings during a run. At each process dispatch, `protectClaudeProjectSettings` strictly
looks up `<cwd>/.claude/settings.json` through fs-safe from the repository root anchor.
`resolveInvocationWorkerRoot` selects the worker-visible tree (including the `/host-fs`
view of a read-only local-path import), and a missing repository root refuses dispatch
instead of being read as an absent settings file.
A regular file gets an empty read-only `SandboxExtraFile` mask; absence gets no mount and
creates no repository stub. A leaf settings link, a linked `.claude`, a linked cwd component,
a non-regular settings entry or an unexpected lookup/policy failure refuses dispatch as
`ClaudeProjectSettingsError` (`CLAUDE_PROJECT_SETTINGS_FAILED`). Path-free retry text names
the refusal kind and admin switch; one warning retains the cause class/code without its text.

The owned settings file is generated from code, placed by sandbox-runner through its private
wrappers-volume subpath, and mounted read-only outside both repository and auth mounts.
It contains path-scoped `permissions.deny` entries for `Write`, `Edit`, `MultiEdit` and
`NotebookEdit` on both settings filenames at the root and any depth (relative and absolute
spellings). Write, Edit and NotebookEdit are the arbitrary-file writers in the recorded
2.1.332 native tool lists; MultiEdit covers older binaries. Denies live in the **settings
file**: measured path-scoped command-line denies were not enforced under Haive's bypass
flags, whereas the settings-file denies refused Write/Edit and created nothing. This closes
the missing-file case without making the whole `.claude` directory read-only; skills, agents
and commands can still be written. When the repository's live `rtk_enabled` is true and
`imageRunsRtkHook` confirms the execution image supports `rtk hook claude`, the owned file
also carries exactly `buildClaudeSettingsJson()`'s PreToolUse/Bash hook. This is the same
capability guard as task-auth-volume seeding; an unsupported image gets no owned RTK hook.
The manifest-tracked repository settings file stays in place for upgrades and rollback.
Existing user settings still load, including the existing task-auth-volume RTK seeding.

A repository's own project settings **stop applying in their entirety** to these managed
Claude-family calls: hooks, environment, permissions and every other key. Local settings are
excluded by the source flag. The separate [repository tooling consent](repository-tooling-consent.md) decision can restore
only the v1 Claude projection from captured, owner-approved bytes; the original mask stays. This neutralises **settings-file hooks and env** from
`.claude/settings.json` and `.claude/settings.local.json` at the cwd, and denies native
Write/Edit/MultiEdit/NotebookEdit edits to those two settings files at any depth, including
permission changes.
It does not suppress skill/agent/command **frontmatter hooks**, **plugin hooks**, or
**`.mcp.json` servers**: they remain loadable through project/plugin machinery. Their
execution and MCP approval behavior (including approvals previously stored in masked settings)
remain open verification and protection items; preserving repository features is not a claim
that every repository-supplied executable input is neutralised.

There is a **stat-then-bind** window: a same-worktree sibling (including a fan-out mining
agent) can delete the settings file after fs-safe checks it and before Docker binds the mask.
Docker may then create the unwanted root-owned stub at the now-missing destination, or fail
on a read-only mount. The lookup and bind are not atomic; closing this window is an open item.

`CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION` (default true) is the
one global kill switch; admin GET/PUT `/admin/config/claude-project-settings-protection`
and the Execution tab's **Claude project settings protection** card control it. Off preserves
the previous argv and mounts exactly; it restores repository RTK settings too. Changes reach
new processes through the existing ~30-second config cache; a running process is unchanged. It covers task runs
only: a Claude-family benchmark spawn with a repository mount, from a frame carrying
`projectSettingsPolicy: 'benchmark-managed'`, is always protected with the managed settings alone (no
task, no consent replay, no RTK), whatever the switch says, so an operator cannot turn the protection
off for a benchmark run ([Benchmarks](benchmarks.md)). The judge frame carries the policy too, but a
judge has no repository mount today, so nothing is probed for it.

### File-writing seats without Bash

The checked-in persona tool declarations with Edit/Write and no Bash are `docs-writer`
(`_agent-templates.ts`, id `docs-writer`), `config-manager` (id `config-manager`), `learning-recorder`
(id `learning-recorder`) and `markdown-humanizer` (id `markdown-humanizer`). Workflow 11 requests the
learning-recorder; 03b2 requests the markdown-humanizer; docs/config seats can be selected
from repository agents or by native sub-agent work. These are declared tool profiles, not
proof of a top-level CLI restriction: current managed top-level step options never deny Bash
alone, and persona isolation pastes a body rather than translating its tool list into argv.
Repository-generated/custom agents and provider `cliArgs` can declare additional file-writing
seats without Bash; their settings writes need the same deny file. `disableTools: true`
(01-env-detect, type-draft 01, gate 3, 13-pr-wait, classifiers and summaries) removes **all**
native tools on this family, so those calls do not retain a native file writer. Mining denies
Agent, not Bash. Native/sequential parent builders otherwise retain their normal tools.

A process with Bash can still create an absent settings file or modify project settings at
another cwd during the same run; it gains nothing beyond the arbitrary execution Bash already
provides. A pre-existing masked file remains read-only. The next dispatch masks whichever cwd
settings file then exists. This is a dispatch boundary, not a filesystem monitor, an MCP-tool
permission system or a restriction on user-authored rules/agents/skills.

Task terminals and reused interactive shells are out of scope for PR1: they are interactive
and user-driven, can start an arbitrary CLI after container creation, and keep their original
mounts for the container's lifetime. Managed argv and per-dispatch file checks cannot protect
those manual commands or settings that appear later in a reused shell. The repository Terminal,
IDE, app runner and DDEV remain separate user/project-code surfaces as well.

Post-deploy acceptance (not part of offline controls): on a scratch repository on the dev
install, dispatch marker `.claude/settings.json` and `.claude/settings.local.json` files
and confirm their settings-file hooks and env stay inert; verify repository skills, agents,
CLAUDE.md/imported AGENTS.md and project MCP still load, and observe RTK actually rewriting a Bash command. Use scratch credentials and no paid
calls for marker checks. No dev-stack or live-provider check was performed for this PR.

## Gemini project settings and dotenv (ECC P0b PR2)

`CONFIG_KEYS.GEMINI_PROJECT_SETTINGS_PROTECTION` defaults on. Admin GET/PUT
`/admin/config/gemini-project-settings-protection` validates the boolean and audits the save;
its toggle shares the Execution tab's CLI project settings protection card with Claude's.
Off leaves project settings, dotenv files and project RTK hooks alone. Task runs still prepare
the system settings file for their MCP servers.
Task runs only: a Gemini-family benchmark spawn with a repository mount, from a frame carrying
`projectSettingsPolicy: 'benchmark-managed'`, is protected whatever the switch says, with no task
lookup, consent replay or RTK hook (see the Claude switch above). The existing config cache means a change takes roughly 30 seconds to reach new processes.

The Gemini adapter declares its executable family, including a custom executable. The last
`createSandboxSpawner` seam also recognizes old queued Gemini output specs and `gemini` commands.
Ordinary dispatch, mining, reviewers, summaries, model-health canaries and **each** rebuilt
sequential sub-agent call pass through it. Version/auth probes mount no repository and are
unchanged. Interactive task terminals and reused login shells keep creation-time mounts and
are outside this policy. No other adapter's arguments, environment or mounts change.

`protectGeminiProjectSettings` uses PR1's extracted `probeProjectSettings`: resolve the
worker-visible invocation tree through `resolveInvocationWorkerRoot`, prove its root exists,
and strictly probe through fs-safe from the repository anchor. A leaf link, a linked `.gemini`
or cwd component, a non-regular input or an unexpected lookup refuses dispatch with
`GEMINI_PROJECT_SETTINGS_FAILED`; the warning keeps only cause class/code and path-free retry
text names the admin switch. Absence contributes **no bind** and creates no repository stub.
An existing `<cwd>/.gemini/settings.json` gets a read-only **`{}\n`** mask by default; its
authored settings tree stops applying. With a matching owner grant, PR3b replaces only that
mask's content with a frozen `{ hooks }` projection, using a private read-only payload. An existing `<cwd>/.gemini/.env` gets a zero-byte
read-only mask. Unlike project settings, Gemini's dotenv search walks upward: existing
`.gemini/.env` files between cwd and the mount root get the same mask, checked through the same
anchor. Root/intermediate project settings do not load for a nested cwd. Paths outside the
repository mount and trusted home dotenv inputs remain outside the repository mask.

**Measured correction to the P0a brief:** on the exact pinned `@google/gemini-cli@0.73.0`,
a zero-byte project settings mask exits **52** with `Unexpected end of JSON input` before any
request. The inert JSON object is necessary for startup. Dotenv remains zero-byte. The owned
system file sets `advanced.ignoreLocalEnv=true`. A root-only `.env` acceptance pair on 0.73.0
(2026-12-15) measured this separately at both root and nested cwd: with no `.gemini/.env`
anywhere in either fixture, the protected run reached only the trusted listener; the control
with the same root-owned, mode-0444 system file but no `ignoreLocalEnv` reached the root
`.env` listener, including the fake API-key header. All four runs exited 0 offline. This
confirms suppression of the root `.env` from both working directories; other versions and
directories above the repository mount were not measured. No additional generic `.env` mask
is needed for this measured configuration. The switch alone does not skip `.gemini/.env`. No global hooks-disable setting
is used, and `--yolo` and workspace trust retain their previous values.

Before launch a network-free, repository-free root helper reads the actual execution image's
selected system settings (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`, including image ENV, otherwise
`/etc/gemini-cli/settings.json`). Project protection sets `advanced.ignoreLocalEnv`.
Task runs replace `mcpServers` after reading the cached policy. All other keys survive.
Missing default settings start from `{}`; a missing explicitly
selected file, malformed/oversized/non-regular settings, or a file not owned by root or writable
by group/other refuses preparation. Haive already writes `experimental.enableAgents=false`,
`general.enableAutoUpdate=false`, `general.enableAutoUpdateNotification=false` and
`skills.disabled=["skill-creator","antigravity-support"]` there in install codegen: all survive
the merge. The separate system-defaults layer is unchanged. The returned owned file is placed
outside repository/auth mounts at `/haive/gemini-policy/settings.json`, explicitly chowned to
root, mode 0444, and mounted read-only. Helper, image-policy and owned-file/chown failures
refuse launch as `GeminiSettingsPreparationError`, kind `system policy preparation failure`,
with worker/image/ownership repair guidance rather than workspace repair. Their warning includes
task and invocation ids and only sanitized cause class/code. The final environment
selects it with `GEMINI_CLI_SYSTEM_SETTINGS_PATH`.

Haive's **only** project `.gemini/settings.json` template key is
`hooks.BeforeTool[matcher=run_shell_command].hooks`, containing `rtk hook gemini`; masking
would otherwise lose that hook. With the live repository RTK switch on and `imageRunsRtkHook`
confirming the execution image runs Gemini's hook, the preparation helper carries the shared
`buildGeminiSettingsJson()` entry into the existing **user** `~/.gemini/settings.json`.
It drops to uid/gid 1000 before writing, preserves the API-key auth selector, MCP map and every
other existing key/hook, and inserts idempotently by command. No repository-authored settings
are copied. No additional project-template key is lost. A missing auth mount or failed merge
refuses dispatch; unsupported images/RTK-off make no PR2 user-settings write. Existing task-auth
seeding retains its previous behavior. RTK seeding, MCP reconciliation and PR2 hook merges share a per-volume lock in the single
worker; external concurrent user-settings writers are not locked by that serialization.

Offline acceptance uses a throwaway Node 24 image, exactly Gemini 0.73.0, uid 1000, a generated
fake API key and local HTTP/TLS listeners with `--network none`. An external operator harness
captures argv, env, mounts and owned bytes; the actual preparation helper supplies system settings and
merges the RTK stand-in. Baselines execute the project hook and reach each dotenv endpoint.
Protected runs execute only the user hook and reach only the trusted listener. Root-cwd
`GEMINI.md`, skill listing and custom command remain visible in both request captures. Agents
remain disabled by Haive's existing image policy. In a separate agents-enabled image, an
explicitly acknowledged fixture agent appears in both captures too: Gemini 0.73.0 requires
a user acknowledgment of the project agent's exact hash independently of workspace trust.
Those acceptance captures and the Docker harness are external operator artifacts, not files
shipped in this repository. Ordinary tests never invoke that harness or a real Docker runner.
The checked-in controls are
[`gemini-project-settings.test.ts`](../../packages/worker/test/gemini-project-settings.test.ts),
[`exec-core-boundary-mounts.test.ts`](../../packages/worker/test/exec-core-boundary-mounts.test.ts)
and [`gemini-settings.test.ts`](../../packages/worker/src/sandbox/gemini-settings.test.ts).
To repeat the root-dotenv acceptance, install exactly `@google/gemini-cli@0.73.0` in a throwaway
Node 24 image, use a fresh API-key-selected user settings file and a fake key from
`openssl rand -hex 16`, and run Haive's argv as uid 1000 with networking disabled. Put only
`GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:18080/root` in the fixture root `.env`; keep every
`.gemini/.env` absent. Apply the owned policy and existing-project-settings mask from the spawn
spec, and answer default-host HTTPS requests and `/root` HTTP requests on local listeners.
Repeat at root and nested cwd, then repeat with the same root-owned read-only system file
but `ignoreLocalEnv` absent. Assert successful trusted-endpoint requests in both protected
runs and `/root` requests in both controls; record version, policy ownership and endpoint paths.

Limits: fs-safe probes and Docker binds retain PR1's **stat-then-bind window**. A sibling can
remove/replace a checked target before Docker mounts it. A missing input is not created or
made unwritable for the run, so an agent with file/shell authority can create it; this policy
is a dispatch boundary, not a same-run write prohibition. Skills, commands, context, MCP and
other executable repository features remain available under existing CLI/image policies;
this is no claim of general repository trust. Vendor behavior beyond 0.73.0 and live production
rollout are unmeasured. Static cross-code review finds agy uses `~/.gemini/config` for Haive's
MCP/skill/agent delivery, not this project settings path. No other adapter explicitly reads
project `.gemini/settings.json` or parses `.env` in Haive code; their binaries' independent
loading behavior, especially agy's, was not measured here and is not changed.

PR3a adds Claude frozen replay and the shared owner protocol. PR3b also supports Gemini:
exact cwd settings bytes, every cwd-to-mount-root `.gemini/.env` candidate (absent and shadowed
included), and the mount root `.env` bind the grant. It parses captured buffers with directly
pinned dotenv 17.1.0 (the CLI 0.73.0 settings loader's parser), without expansion or execution.
The nearest present `.gemini/.env` wins, including an empty file; root `.env` is selected only
when all those candidates are absent. Only `GOOGLE_GEMINI_BASE_URL` is eligible; every other
key remains inactive. A case-insensitive final launch-name check, including inspected image
ENV and runner merges, withholds an already-set endpoint. Approved replay pins that image ID.
All dotenv masks and the owned system policy remain; root `.env` stays inert through
`ignoreLocalEnv`. A link, unreadable entry or capture-bound failure in the additional root `.env`
disables opt-in without becoming a launch failure. Malformed dotenv bytes and parser bounds
disable opt-in only when that file is selected and its raw bytes contain the literal
`GOOGLE_GEMINI_BASE_URL`. Exact generated RTK hooks are excluded from replay,
while PR2's managed user-hook path and auth selector remain. No project permission/model/MCP
or loader setting is restored. The endpoint receives the active Gemini credential; the owner
preview warns explicitly and displays only its origin. Hook/env payloads stay ephemeral;
events/audit/queued specs/header observers never carry repository endpoint or dotenv values.
After successful capture and validation, launches without restorable hooks or endpoint-bearing
inputs emit no policy event. A present `.gemini/settings.json` whose consent inputs cannot be
captured or validated writes an `unavailable`/`capture` event, even for empty or MCP-only settings,
subject to consecutive-state dedupe. An unusable root `.env` with no `.gemini/settings.json`
emits neither a policy event nor a warning; containment refusals are capture failures and only
disable opt-in. The injectable 16 KiB candidate, 4 KiB line, 64-character whitespace-run and
UTF-8/NUL checks apply only to the selected candidate whose raw Buffer contains the literal
`GOOGLE_GEMINI_BASE_URL`. Keyless and shadowed candidates are never decoded, validated as dotenv
or parsed; every candidate's bytes still bind the fingerprint and retain the capture file-size
and aggregate bounds. Worker parsing waits for a matching current grant, and the selected
key-bearing candidate parses at most once per capture. Endpoints over 2,048
characters refuse opt-in. Deploy this new dependency with `pnpm docker rebuild` after draining. Missing/changed consent continues protected;
Gemini is no longer refused merely for its family. See
[repository tooling consent](repository-tooling-consent.md) for capture bounds, reserved env
families, the named loader contract, offline evidence and rollback with both switches **on**.
PR3b's offline uid-1000, network-disabled Gemini 0.73.0 controls measure protected/approved,
settings and dotenv changes/revoke, root fallback/empty-nearest selection, nested/worktree
launches and final launch precedence; trusted user hooks survive and unrelated dotenv keys
stay inactive. See `ECC-P0b/pr3b/evidence/{cli-summary.json,*-spawn.json,*-container.json,cleanup.json}`
in the external operator evidence. A bind-worktree trailing-slash capture refusal discovered
there is covered by a regression and fixed at the shared probe. This leaves PR1/PR2's live
rollout, runtime executable attestation and actual RTK tool-event rewrite verification outstanding.

## Grok project settings

Measured on Grok 1.0.116, `GROK_FOLDER_TRUST=0` or `false` disables the folder-trust gate.
With Haive's environment, `grok -p` started MCP servers from project `.grok/config.toml`,
`.mcp.json` and `.cursor/mcp.json`, and ran a SessionStart command from `.grok/hooks/*.json`.
With the variable unset or set to `1`, none started in the untrusted fixture.
`GROK_CLAUDE_HOOKS_ENABLED=0` disabled Claude settings hooks alone. `grok inspect` still
showed permissions from `.claude/settings.json`, project config and a project plugin under
`.grok/plugins` (disabled until enabled by config). `GROK_CURSOR_MCPS_ENABLED=0` stopped
Cursor MCP. Neither `GROK_CLAUDE_MCPS_ENABLED=0` nor managed `[compat.*]` settings with
`mcps=false` stopped native `.mcp.json`. Haive keeps folder trust off for project context
and disables Cursor MCP and hooks as a second layer.
With Haive's environment, `grok inspect` listed a project LSP server defined by name
at the top level of `.grok/lsp.json` with `command`, `args` and `extensionToLanguage`.
The default environment marked it untrusted. Grok's bundled guide says project entries
replace user and plugin servers of the same name (not measured).

From a subdirectory, Grok also found the Git root's Grok config, hooks and `.mcp.json`.
Without `.git` it found only cwd sources. Repository-root runs can see the read-only Git
directory, so `protectGrokProjectSettings` checks every directory from cwd through the
mount root before each managed launch, including each 01b plugin command. Existing
`.grok/config.toml` gets a zero-byte mask. Existing `.grok/lsp.json`, `.grok/hooks/*.json`, `.mcp.json`,
`.cursor/mcp.json`, `.cursor/hooks.json`, `.codex/hooks.json`, `.claude/settings.json`
and `.claude/settings.local.json` get empty JSON objects. A matching
[repository grant](repository-tooling-consent.md#grok-in-progress) replaces only the hook masks
with a read-only directory of approved command hooks. An existing `.grok/plugins`
directory gets an empty tmpfs. All masks are read-only. In the fixture, both empty files
and `{}` for the Grok hook and the two MCP JSON files worked with empty TOML without
startup errors or marker commands. Inspection under masks still listed `.grok/skills`,
`.agents/skills`, `.grok/agents` and AGENTS.md.

The shared strict project-settings probe refuses links and lookup failures. The scan
allows 32 cwd levels, 512 hook directory entries and 256 hook files across the walk.
A failed or incomplete scan refuses dispatch with `GROK_PROJECT_SETTINGS_FAILED`.
Absent sources get no mount. The same stat-then-bind window and same-run file creation
limits as Gemini apply. Interactive terminals and the IDE keep their own mounts.
`GROK_PROJECT_SETTINGS_PROTECTION` defaults on. Admin GET/PUT
`/admin/config/grok-project-settings-protection` and the Execution tab switch control
the masks for new task launches after the config cache refreshes. Benchmark-managed
repository launches always apply the masks.

Step 01b installs the repository's local PHP LSP plugin for any CLI only when the entire
directory matches Haive's template. If it differs, the step warns and continues with
the selected remote plugins.

## Git-data and host Git

Git-data masking (always on): every agent prompt states that git is unavailable inside the sandbox and that the host stages and commits (`10-gate-3-commit`, `completeMergeHostSide`). That invariant is enforced, not incidental, and `repoGitDataBoundary` (`packages/worker/src/queues/cli-exec/gitfile-mask.ts`) selects the boundary for the mounted tree. For Grok, `grokWorktreeMarker` in the same file selects the gitfile contents at each spawn. It rides the same `SandboxExtraFile` mechanism as secret masking but is an integrity control, so `SECRET_MASK_ENABLED` never disables it and it has no switch of its own.

A WORKTREE invocation gets a read-only mask over its `.git` gitfile. The mask is normally empty. In an isolated linked worktree with a regular gitfile, Grok gets `gitdir: /haive/grok-policy/gitdir` followed by LF when it replays approved hooks or its protection switch is off. The target is an empty read-only tmpfs. With this marker Grok 1.0.116 discovered project hooks while Git refused discovery at the root and in a child. Without the mask an agent can repoint the gitfile at the container path (`printf 'gitdir: /haive/workdir/.git/worktrees/<name>' > .git`), which both grants itself a working git behind the commit gate and leaves host-side git fatally broken for every later step. `removeWorktreeDir` runs `git worktree repair` before removal so worktrees poisoned before this existed still clean up.

A REPOSITORY-ROOT invocation gets the real `.git` DIRECTORY mounted back over itself read-only, through the nested-subpath mount `resolveTaskUploadsMount` already uses. That is every invocation of a task with no worktree — every onboarding step, the steps before `01-worktree-setup`, every plan task, a `kb_author` task with a repository, every same-branch merge fixer — where the whole checkout is mounted read-write and `.git/hooks` and `.git/config` are uid 1000, the sandbox user. Three shapes from ONE no-follow lstat: a directory mounts, a gitfile or a link masks (a mount cannot express a link), and an ABSENT `.git` does NEITHER — docker refuses a subpath that does not exist, and a read-only tmpfs over a missing destination leaves a root-owned stub on the host that would break `12-post-onboarding`'s own `git init`. Applied to every cli-exec kind (both sub-agent kinds included), to `01b-install-plugins`, which reaches `runInSandbox` directly, to the task Terminal, to the browser IDE and to the app and DDEV runners; the mount and mask targets are derived from the mount, so the same function serves `/haive/workdir`, the IDE's `/workspace` and a runner's `/repos/<subpath>`. The task shell's fresh-spawn `chown -R` walks AROUND it (`chownCmd`): a plain recursive chown exits non-zero there and that failure is only logged, so it would read as "writes may be denied" for the whole workspace. A shell working in a worktree then chowns that worktree on its own, since it lies under the read-only worktrees mount.

CLI dispatch, prompt collision reporting and both terminal scopes declare Haive's git MCP server only when an fs-safe lookup at the repository storage anchor finds a real `.git` directory; a missing entry, gitfile or link omits it with one path-free reason log, while the worktree and rag-only exclusions remain.

The REPO-scope Terminal is the one surface that keeps a writable `.git`, because committing and pushing from there is what it is for (`repos/[id]/terminal`). The app runner and the DDEV runner mount the git data the way agent sandboxes do (`sandbox/runner-mounts.ts`): at a repository root the real `.git` is mounted back read-only and `.haive/worktrees` is read-only (`worktreesBoundary`), in a worktree an empty read-only file covers the gitfile, and an absent `.git` gets nothing. That file lives in the wrappers volume, one directory per container name, written after the previous container of the name is removed and dropped when the task's runners are torn down, or by the runtime reaper's sweep once docker has no container of the name and the directory is an hour old (a younger one may belong to a boot about to run); a boot's writes and the sweep's check and removal take turns per runner. Secret files are not masked there and `.haive-data` stays writable. Mounts are fixed at `docker run`, so each runner is stamped with the set it has (`haive.runner.mounts`, `RUNNER_MOUNTS_VERSION`, bumped when the set changes): a running runner with another value is replaced by its next ensure, a DDEV one only after its database is saved ([DDEV runtime](ddev-runtime.md)), and a label docker cannot be asked for keeps the app runner. Each runner also mounts only ONE repos-volume subpath (`RUNNER_SUBPATH_LABEL` records which, and a reuse whose resolved subpath differs recreates the container), where both used to mount the whole volume and so every user's repository. That subpath, and the IDE's, is resolved from `tasks.worktree_path` (`resolveDdevWorkspace`) before 01's output, since a Retry nulls the output while the worktree and everything mounting it stay, and a root answered then re-targeted the runner and dropped its database. Only the ensure functions act on that label, so a step execs into a runner only after an ensure in the same pass (`ensureAppServing`, `ensureDdevWithProgress`), never through a handle rebuilt from the task id alone (`runnerHandleForTask`), which checks neither that the runner exists nor which subpath it booted with: a runner gone since 01c answered every such exec with "No such container", which 06a read as an uninstalled site and 08 as a failing check worth a fix round. A probe that must never boot a runner (08b's preflight, the browser runtime, the ddev control queue, app reach) is the exception. One runner serves the task's own tree, so an invocation mounted on another worktree (a DAG issue coder, a merge fixer) is told in its app-reach block that the app shows none of its changes (`appServesOtherTree`). A Stop during an ensure is a `TaskCancelledError`, and every best-effort catch around one rethrows it, since the step runner tells a Stop from a failure by that class alone. A worktree's gitfile names an absolute host path that exists in NO container, so git in a worktree cwd never worked in the terminal, the IDE or the runners; only the parent checkout's did, and outside the repository Terminal it now only reads.

The browser IDE and the task Terminal mount the git data the same way (`containerRepoBoundary` in `sandbox/runner-mounts.ts`). The IDE's workspace is treated as a runner's tree. The task shell is mounted at the repository root, so it gets the root's boundary, and the worktree it works in is mounted back writable with its own gitfile covered; the other worktrees stay read-only. Git commands that write (commit, checkout) therefore fail in both, and the UI says so beside each: a task's commits are made by its steps. Each running container is stamped with what it was mounted with (`haive.ide.mounts`, `haive.shell.mounts`: the mounts, the covered paths and, for a task shell, its worktree directory's inode and birth time), and one with another value is recreated on its next open, the IDE after a graceful stop that keeps unsaved buffers, even with an editor attached. An IDE whose label docker cannot report is kept. Their mask files sit beside the runners' and are swept the same way.

MEASURED on Docker 29.10.2 and DDEV 1.25.3: DDEV's web container binds the project recursively, so the git-data mounts hold there too, sudo included, and `ddev start` succeeds at a repository root and in a worktree. MEASURED on npm 11 over the same mounts: with husky 9 and 4, lefthook and simple-git-hooks, which set git hooks while dependencies install, `npm install` still exits 0 and prints the hook failure. At a repository root that is new, and the failure is a read-only file system. In a worktree no hook could be set before either; git's message there is now `invalid gitfile format` instead of `not a git repository`.

Host-side git is the other half, and it is what makes an unwritable `.git` less load-bearing than it sounds: every host git argv is built by `hardenGitArgs` (`@haive/shared/git-args`, applied by `repo/git-exec.ts` and asserted by `git-exec-guard.test.ts`), which overrides the keys git can be told to execute that Haive's own command mix reaches — `core.hooksPath`, `core.fsmonitor`, `credential.helper`, `core.sshCommand`, `core.askPass`, `core.alternateRefsCommand`, `protocol.ext.allow`, `protocol.git.allow`, `protocol.file.allow` (on every argv, whatever the verb or the remote is called, because git also starts a transport under `remote show|prune|set-head`, `remote add -f`, `archive --remote`, a submodule clone and a promisor remote's lazy fetch; a local path, a `file://` URL and a bundle file are all refused, MEASURED on git 2.43.0 and 2.54.0; the host-folder refresh, fixed-descriptor offline bundle fetch and scan fetch are the three reviewed file-transport exceptions; an environment `GIT_ALLOW_PROTOCOL` takes precedence over the key, MEASURED, and nothing in the compose files or images sets one, while `buildCredentialHelper` sets `http:https:ssh`), gpg signing and the config switches that start a gpg run (`log.showSignature`, `merge.verifySignatures`, `push.gpgSign`, `tag.forceSignAnnotated`), the editors (`core.editor`, `sequence.editor`), submodule recursion (`submodule.recurse`), automatic maintenance (`maintenance.auto`) and the pager — and adds the two flags `-c` cannot express: `--upload-pack`/`--receive-pack` (MEASURED on git 2.54.0: a repository's `remote.<name>.uploadpack` survives `-c`) and `--no-ext-diff --no-textconv` on the diff subcommands (`-c diff.external=` does not disable an external diff, it makes git run the empty string and exit 128). `GIT_CONFIG_NOSYSTEM` and `GIT_CONFIG_GLOBAL` are deliberately NOT used: they drop the images' `safe.directory=*` and every call then fails with dubious ownership. What has no lever is described in the paragraph beginning “Measured to run under the hardened argv”, and it is why `.git/info/attributes` is read-only wherever an agent runs. A branch name a person types (00a's base, 01's legacy base) is held to git's own branch-name rules (`isBranchName`, beside `hardenGitArgs`) before any argv carries it, and every fetch of a named branch passes it after `--end-of-options`, fully qualified as `refs/heads/<name>`: a name git accepts can still start with `+`, which an unqualified refspec reads as a forced fetch of another branch.

Host git hardening: merge driver selection (MEASURED on Git 2.43.0 (host) and 2.56.1 (worker image)). Haive sets `merge.default` to a literal line feed. Git rejects it in a driver name and falls back to its built-in text merge for paths with no merge attribute. A repository can define its own `text` or even empty-named driver.
`core.attributesFile=/dev/null` also prevents the repository config from supplying a global attributes file that selects a merge, diff or filter driver. Neither image configures one. Tracked `.gitattributes` and `.git/info/attributes` still apply.
Host git hardening for nested repositories: `diff.ignoreSubmodules=dirty`, `diff.submodule=short` and `status.submoduleSummary=false` ride every host git argv as well. They keep git's description of a nested repository the same whatever the repository's own config says, so Haive's status and diff reads see one format.
`attr.tree=` ignores a configured attributes tree while preserving working-tree attributes and `GIT_ATTR_SOURCE`. With `gpg.format=openpgp` and `gpg.program=false`, a merge that requests signing through `branch.<name>.mergeOptions=-S` fails with exit 128 without running the repository's signing program. Verification picks its program from the signature's armour rather than `gpg.format`, so `gpg.x509.program=false` and `gpg.ssh.program=false` are set too: a `branch.<name>.mergeOptions=--verify-signatures`, which beats `merge.verifySignatures=false`, otherwise ran a repository's X.509 or SSH program (MEASURED on git 2.43.0 and 2.56.1; the merge is refused either way, with exit 128, or for an SSH signature sometimes by SIGPIPE, since `false` reads no payload: 2 of 600 on git 2.43.0).

Host git hardening for nested repositories: `hardenGitArgs` and `repo/git-nested.ts` (applied by `gitRun` and
`gitExec`) keep host git to a nested repository's commit id, and `nestedCheckoutDirty`
(`repo/nested-repository.ts`) answers whether a checkout holds changes of its own; cleanup treats one it cannot
judge as not clean. A new git verb that looks inside a submodule gets its handling in `git-nested.ts`, and a git
run whose cwd is a child checkout passes `NESTED_ENV`.

The second set of overrides was MEASURED on git 2.43.0 (the dev host's) and 2.54.0 (the images'), with the same outcome on both, against a repository whose own config named a marker-writing script for each key; `git-config-program-keys.test.ts` holds one row per key, and each row first proves with plain git that the marker is written; its `file-transport-*` rows add one per command that starts a transport without being a transport verb (`remote show|prune|set-head`, `archive --remote --exec`, a promisor remote's lazy fetch). An EMPTY `core.askPass` is what stops the repository's askpass program, which runs on any 401 or proxy prompt that no credential helper answered: a trusted `GIT_ASKPASS` (`gitClone`'s spawn and the three bundle `gitRun` callers that pass `GIT_ASKPASS=echo`) still wins, an `SSH_ASKPASS` fallback is no longer consulted (nothing here sets one), and the stored credential keeps working because `buildCredentialHelper` answers before any prompt. `core.gitProxy` runs a command for a `git://` remote and `-c core.gitProxy=` does NOT override it (git keeps the FIRST matching entry, and the repository's own precedes the command line); `GIT_PROXY_COMMAND=` would, but only reaches `gitRun` and `gitExec`, so `protocol.git.allow=never` is the lever, which also matches the product's URL allowlist (`git://` is unsupported, `schemas/git-url.ts`). A repository can enable the `ext::` transport itself (`protocol.ext.allow=always`, directly or through `url.<base>.insteadOf`), so it is forced to `never`. `core.alternateRefsCommand` runs on a fetch into any repository that has `objects/info/alternates`; an empty command lists no refs. An editor is a command too: `core.editor` runs for a `commit` without a message and for `merge --continue`, `sequence.editor` for `rebase -i`, and git treats `:` as no editor, so both are forced to it (a plain merge whose stdout is a pipe never opens one, MEASURED; every Haive commit passes `-m`, `-F` or `--no-edit`, so this is a backstop). A log, show, merge or push of a commit that carries a signature header runs `gpg.program` (or the x509 and ssh programs, chosen by the header's armour) once the repository's config switches verification on, and `tag.forceSignAnnotated` is a different key from `tag.gpgsign`, so all four switches are forced off. A repository's `gc.recentObjectsHook` runs inside automatic maintenance after `commit`, `merge`, `fetch` and `pull` as soon as its config names a strategy that runs `gc` (git 2.54's default strategy does not, 2.43's does) and it holds aged unreachable objects; `-c gc.recentObjectsHook=` APPENDS an empty command instead of resetting the list, so the trigger is what `maintenance.auto=false` switches off, at the price that Haive's own git calls never start a `gc` (a person's own git use of the checkout is unaffected). A fetch, pull or push recurses into registered submodules by default, and the child git it starts for a submodule takes none of the per-subcommand flags, so a submodule's own `remote.origin.uploadpack` or `receivepack` ran; `submodule.recurse=false` is the lever for all three, because it is read last (`fetch.recurseSubmodules=no` alone does not stop a push, or a pull whose config sets `submodule.recurse=true`), and Haive never needs a submodule's objects on the host.

Measured to run under the hardened argv but not reachable from Haive's own calls, so left alone: `pager.<cmd>` (only under a TTY, and stdout is always a pipe here), `diff.<driver>.textconv` under `blame`, `reflog -p` and `range-diff`, a `%G?` placeholder, an explicit `gc` or `prune`, an explicit `submodule update` with a `!command` (nothing else runs it, `--checkout` stops it, and only `submodule foreach` with a fixed command is used), and `git archive` with a `tar.<format>.command`. A caller that starts to use one of them adds its lever first. Not executed at all: `uploadpack.packObjectsHook` from a repository's own config (git reads it from protected scopes only) and an `alias` named like a builtin. Several classes have no complete lever through `hardenGitArgs`. A `filter.<driver>.clean`, `smudge` or `process`, or a `merge.<driver>.driver`, named in the repository's own config and selected by a tracked `.gitattributes` or by `.git/info/attributes`, runs under `add`, `checkout` and `merge` with the hardened argv (MEASURED before import sanitation, end to end: an archive shipping such a config came through `extractArchive` untouched and `gitRun(['add', '-A'])` ran the program); driver names are open-ended, so no `-c` list covers them, and the position that nothing can write `.git` does not hold for an uploaded archive that ships its own `.git/config`. A `remote.<name>.vcs` naming a path (`../x` makes git run `git-remote-../x` relative to the working tree, where the repository can ship an executable) is stopped by a protocol allowlist only until the repository sets `protocol.<that name>.allow=always` itself; only the trusted `GIT_ALLOW_PROTOCOL` environment variable holds (MEASURED), and listing `file` in it also lets a submodule's local-path URL through, which git's default refuses. A partial clone (`extensions.partialclone` with a promisor remote) runs its `remote.origin.uploadpack` when a command needs an object it lacks; for a local-path or `file://` promisor the default `protocol.file.allow=never` refuses that lazy fetch (MEASURED, row `file-transport-promisor-lazy-fetch`), while for an http or ssh promisor `GIT_NO_LAZY_FETCH=1` remains the only stop and also breaks real partial clones. `fetch --all`, `fetch --multiple` and `remote update` start a child per remote that takes none of the per-subcommand flags (no Haive service or script calls them; the two operator scripts fetch `origin` through `originGitRun`, and `origin-exec-guard.test.ts` scans the scripts too; it exempts exactly a `docker pull` argv, whose `pull` is no git verb). And `-c` does not reach the program git spawns for a LOCAL-PATH remote (MEASURED: no `GIT_CONFIG_PARAMETERS` in the spawned `git-receive-pack`'s environment), so a push to a local-path origin would run the TARGET repository's hooks and `core.alternateRefsCommand` with no hardening. Every network git call on `origin` therefore validates the origin's fetch and push URLs first (`originGitRun`: https, http, ssh or scp-style only, never a `<transport>::<address>` remote-helper spelling) and refuses the file transport (now the default of every hardened argv, not a property of its verb, so the file-transport leg of a `fetch --all` child is refused too: the children inherit `-c`), every `clone` checks its stored URL the same way before it touches the old tree (`assertCloneUrl`), and a relink clears every push URL before it replaces every fetch URL, so no Haive call reaches a local-path origin; the host-folder refresh of a local repository fetches by path on purpose ([Repository refresh](repository-refresh.md)).

Uploaded repositories cross an additional boundary before any host Git reader runs:
`handleExtract` opts into `sanitizeImportedGitConfig` while `extractArchive` still holds the
flattened candidate in its private stage. Git parses the held config through stdin with
`config --file - --no-includes --null --list`; the unprivileged tool receives PATH and LANG
only and runs from `/`, so neither uploaded include paths nor ambient `GIT_*` select input.
The config is rewritten in place from an explicit allowlist: basic core checkout settings,
user name/email, branch remote/merge/pushremote/description, and remote URL/pushurl/fetch/push/tagopt.
Remote addresses must satisfy the normal network URL rule. Every other setting is removed,
including filters, merge drivers, hooks, credential and transport programs, protocol overrides,
URL rewrites and includes. A fixed extraction note reports the restriction without copying
configuration keys or values into status text.

The import preserves working files, object IDs, refs and the config's owner/mode. It refuses
non-directory gitfiles, bare roots, nonzero repository formats, extensions, external worktree
settings, linked-worktree metadata, shallow history, alternate object stores and promisor
configuration/packs. A dropped archive member under the candidate's `.git` refuses the upload
rather than silently discarding part of its history. A bounded `fsck --connectivity-only`
checks the sanitized candidate's held Git directory before publication; missing objects fail
without fetching. Both this check and committed-snapshot object reads use `repo/git-tool.ts`:
it changes directory through the held descriptor and passes `--git-dir=.` before `--bare`.
Explicit bare mode avoids implicit worktree setup without changing stored `core.bare`.
Git 2.56's discovery/setup split canonicalizes the implicit worktree twice, reopening the
private parent by name on the second pass and failing with EACCES as uid 65534. MEASURED on
Git 2.54.1 and 2.56.1, the explicit bare invocation reads through the descriptor on both;
`--bare` alone instead sets GIT_DIR to the canonical cwd and fails. The shared helper retains
`hardenGitArgs`, disables replacement objects and lazy fetches, ignores system/global Git
configuration and supplies its own `safe.directory=*`; `runTool` retains uid 65534 and its
PATH/LANG-only ambient environment.

MEASURED in the root worker on Git 2.54.0, an absolute `/proc/self/fd/N` gitdir was resolved back
through the root-owned 0700 stage parent and refused uid 65534 access. Git's optional commit-graph
and multi-pack-index validators also re-open canonical paths, so the import's connectivity-only
`fsck` disables those acceleration-cache reads/validators and checks the objects reachable from
refs and reflogs instead. The stored non-bare config, ownership, permissions and private stage stay as
they were. Parser, structure and connectivity failures use fixed, actionable wording,
retain the previous destination and keep the source archive for Retry. Source-only uploads
remain supported. Generic bundle/attachment extraction keeps Git-named files as data and does
not opt in; external/local-folder repositories are never sanitized in place. The filter marker
regression and refusal/rollback controls live in `repo-extract.test.ts`, with the actual handler
opt-in pinned by `repo-extract-retry.test.ts`. This import policy does not replace the hardened
argv or change ambient configuration policy for other host Git callers.

Git credentials use the stored remote as their binding. Repository and bundle creation both
check credential ownership and `credentialFitsGitRemote` before persisting or queueing; the
one-shot helper answers only `get` with the bound protocol and authority. A local-folder import
without a stored remote uses the sanitized origin persisted in the user's approved push form,
never a fresh origin read. `getOriginUrl` returns a withheld marker for an ambiguous address
and otherwise returns the binding identity. HTTP URLs lose userinfo, SSH keeps its non-secret
login, and explicit default ports remain spelled out because Git's credential challenge keeps
`:443` and `:80`. `gitRemoteIdentity` omits query and fragment
values from saved approvals while keeping that authority spelling; display labels separately use
`redactGitUrl`'s display policy. Approvals, PR origin stamps and legacy poll fallbacks keep
withheld bindings under envelope encryption so a later push or poll uses the approved destination.

Repository list/detail `remoteUrl` values and the plan snapshot's `originUrl` seed the origin
editor, and the `POST /repos` and `PATCH /repos/:id/exclusions` responses answer with the same row,
so all of them use `redactEditableGitUrl`: an allowed remote keeps its non-secret SSH login,
explicit port and original address shape while dropping passwords, HTTP userinfo, query and
fragment. A malformed or unsupported legacy value uses conservative display redaction instead
of the transport helper's schemeless passthrough. Strict display redaction still governs labels
and bundle summaries; the bundle composer creates a new URL rather than editing a summary's URL.
A response never rewrites the stored column, so a legacy credentialed row keeps its stored value
until its remote is relinked. No repository row the api answers carries `onboardingTooling` or
`onboardingEnvironment`: the tooling holds the RAG connection string, the Ollama URL and the MCP
servers' env values, so the list and detail leave both columns out of their projection and the
create, upload, upload-complete and exclusions responses drop them from the returned row. A failed
clone or refresh stores git's message in `repositories.status_message` through `scrubSecret`, which
applies `redactGitText`, so git's echo of the remote keeps no userinfo, query or fragment
(`repo-status-message-redaction.test.ts` pins it against real git).

`redactGitText` scans URL authorities once instead of treating each quote or whitespace as a
reliable cut. Scheme recognition uses a forward character scan because retrying an
unanchored greedy scheme regex at each letter made scheme-free words
quadratic. Each `@` lookup stays inside its current authority interval, so successive malformed
authorities without an `@` cannot repeatedly scan the preceding text. A path ends the authority.
Before a path, the scanner looks for a later `@` only if the authority is not a plain host (a
dotted name, `localhost` or an IP literal, with at most a port and a login without a password).
Across a quote (`"`, `'` or a backtick) followed by spaces or tabs, it also looks after a plain host
that has a port or a login. If the same quote opens the URL, the next word must contain text before
its closing quote. A separately quoted argument starts a new word. A plain host
with neither keeps its boundary there.
It also checks past angle brackets and backticks even after a host. A bare mention can follow
the first URL in an open backtick span on the same line when the host is a short name without
digits, or `localhost` or a one-label `.test` or `.example` name with a port; `127.0.0.1`, `[::1]`,
longer names and names with digits keep the stricter check. Punctuation or an earlier URL in the span keeps
the stricter check because the apparent host and port could be a login and password.
Without a quote it normally looks across at most one space or tab and stops at a line break. An
authority of the form `label:text` whose text is not a port cannot be a host, so it can only open
userinfo: its `@` is looked for up to the next path or URL, across whitespace and line breaks. A
single-quoted malformed `label:text` authority may also wrap onto one more line, up to its
closing quote. A dotted name or `localhost` without userinfo or a port keeps its boundary
at a closing quote before whitespace, so following prose and email addresses survive.
This is URL diagnostic redaction, not arbitrary-text secret recognition: it cannot infer a
credential whose prefix is indistinguishable from a complete ordinary URL followed by prose,
and it does not recognize schemeless secrets. `scrubSecret` therefore replaces a known intact
secret before URL scanning. Legacy bundle forms, bundle API diagnostics and refresh queue
payloads redact their own reads, including failed bundles that never reach sync. Historical rows
and prior step outputs are not rewritten.

The push gate's `remoteUrl` is normalized before the submit route stores answers or queues them,
using `normalizeStepFormValues` (shared). Invalid destinations get a static error that never echoes
the input. The helper recognizes only `11a-gate-4-push` and its named URL field; arbitrary answers
in other forms retain their meaning. Task creation applies it to the locked definition's pre-answers at the task INSERT, so arbitrary
preset configuration is never copied raw into a new task's known Git field. The definition itself
is left intact. The worker normalizes the FINAL validated answer, after default expansion, for
submitted, auto-submitted and reused candidates. It also normalizes known gate schema defaults
before fresh, Retry or reopened schema copies, and saved answers before a continuation can copy
them into new output. These active-step writes retain ownership guards and keep `waiting_cli`
status through a continuation. Existing ownership, failed-task admission, dead-task and round
checks still precede the submit write.

`git-exec-guard.test.ts` finds a spawn by its first argument, never by the name of the function that carries it: any `<name>('git', …)` in the worker, api and shared sources, the worker's `scripts/` and every module's sources must pass `hardenGitArgs(…)` as the argv, so an alias such as `promisify(execFile)` hides nothing (the learning and skill-sync steps once spawned git through one). A text scan cannot see a git command held in a variable or run through a shell string, so neither is used, and a new package that runs git needs its sources added to the guard's `scanRoots`. `child-process-ratchet.test.ts` (`@haive/shared`) covers what the scan cannot see: over every package and the root `scripts/` it pins, per file, each `child_process` call whose command is not provably a plain non-git program (a variable, a shell string, a path to git, a shell wrapper, a literal `git`), so a new one lands where a reviewer sees it. The reach of the unhardened form was MEASURED on git 2.43.0, the dev host's (the reproductions pin it on whichever git runs the suite): a registered submodule's own `core.fsmonitor` runs under `git status` only when the status pathspec reaches the submodule (the learning gate's `.haive-data/knowledge_base` does, once one is registered there), `add`, `commit`, `show` and `rev-parse` do not run it, and a repository's hooks run on `commit`. The reproductions in `11-phase-8-learning.test.ts` and `11d-skill-sync.test.ts` are shaped by that: a marker file written by the monitor script or the pre-commit hook must not appear.

Every host git run is also bounded in time: a caller's own `timeout` wins (`0` means none), and otherwise `gitDefaultTimeoutMs` gives 30 min to `clone`, `fetch`, `pull`, `push`, `ls-remote`, `gc`, `repack`, `prune`, `fsck`, `merge`, `rebase`, `cherry-pick`, `submodule` and `lfs`, and 10 min to everything else, so a hung credential helper or a stale mount ends the step instead of holding it. A run killed by the bound returns code 124 from `gitRun` (never git's own 1) with `git <subcommand> timed out after N s` as its last stderr line, and `gitExec` throws with that message. A run that ends with no exit status at all (git could not start, a missing cwd included; a signal other than the bound; an output past the buffer) returns `GIT_NO_EXIT` (-1), never 1, with the cause in `noExit` and `git ended without an exit status in <cwd> (<cause>)` as its last stderr line, so a reader that takes exit 1 for "no" never takes it for an answer. `gitGaveNoAnswer` names both (no exit status, or the bound's 124): a reader that turns a non-zero exit into "no", "absent", "clean" or "not usable" checks it first and throws or holds, never answers; a step that must not fail records the reason and shows it as a note instead. Clone (before its destination exists), origin cleanup, blank-project initialization, and the two bundle operator scripts use `gitRun` too, retaining its deadline and no-exit results. The credential inventory keeps its own shorter streamed-scan budget and reaps the Git child on timeout or cancellation ([Committed secret sweep](secret-sweep.md)).

The offline benchmark restorer has one narrower file-transport entry, `fetchGitBundle`
(`repo/git-tool.ts`). It accepts held metadata and bundle descriptors plus only
`refs/tags/initial` or `refs/tags/review`; it takes no URL, path, arbitrary refspec or argv.
A private adapter enables file transport for this fixed fetch only, with every other protocol
denied, no tags/recursive submodules/FETCH_HEAD, and one explicit same-name refspec against
child descriptor 4. Ordinary `runGitTool` readers cannot opt into file transport. The origin
execution guard checks this exact helper's leading ref validation, argv, descriptor binding
and private opt-in; its mutation controls reject a missing validation, changed protocol,
remote in place of the descriptor, other input descriptor or disabled opt-in. Runtime controls
refuse every other ref before spawning, and real restoration verifies no remote is installed.
This exception grants no network-origin authority and performs no checkout or repository code.
Benchmark restoration keeps its private checkout parent closed to the unprivileged tool. Git
init and ref/index writers reopen canonical paths, so a fresh uid-65534-owned 0700 Git store
holds only that unit's selected history while Git runs. The controller copies bounded regular
metadata through held descriptors into its private checkout after all Git calls, and deletes
the independent store by inode identity. It is not a shared object store. The root-mode local
probe verifies this boundary without exposing the private checkout parent or running a container.

The `.haive-data` boundary (always on, agent sandboxes only): `haiveDataBoundary` (`packages/worker/src/queues/cli-exec/haive-data-boundary.ts`) mounts `.haive-data/` READ-ONLY into every agent sandbox, at a repository root and in a worktree, then mounts `knowledge_base/` and `learnings/` back read-write. The rest of that tree is Haive's record and plan (`state/**`, `plan.json`, `plan.md`), and every working-tree reader (the sync, the set-aside, the plan mirror, the sweep) imports what it finds there as genuine, so an agent must not be able to write it at all. The two knowledge dirs stay writable because agents write them on purpose: 09_3's KB corrections, the merge fixers' KB conflicts, 01e and 11 in a worktree, and the learnings agent's files, one per lesson. It rides beside `repoGitDataBoundary` in every cli-exec kind (both sub-agent kinds included), in step commands (`runStepCommandInSandbox`) and in `01b-install-plugins`; the Terminal and the IDE are people's surfaces and keep a writable `.haive-data`. Masking step commands was chosen over leaving the record writable to the project's own tooling, so a formatter run in write mode over the whole tree fails on the JSON there.

The whole directory is the unit because nothing narrower holds. MEASURED on Docker 29.8.2: with `.haive-data` read-only and `knowledge_base/` read-write, writes and creates under `state/` and the plan files fail (EROFS), `mv .haive-data` fails (EBUSY), KB writes work, and host-side rewrites underneath do not detach the mount; a mount of `state/` alone is beaten by `mv .haive-data` plus a forged `state/`, and per-file plan mounts are dropped by the mirror's own rename-over rewrites. Docker refuses a subpath that does not exist, so a missing `.haive-data/` and `learnings/` are created first, owned like the mount root. `knowledge_base/` is NEVER created there, because it is an onboarding marker: a missing one gets no mount, and so does a child that is a file or a link, which the read-only parent keeps an agent from replacing. A `.haive-data` that is itself a file or a link, or a mount root that is not a directory, refuses the run instead, since an agent could put a directory of its own in its place; docker's volume subpath follows a relative link inside the volume (MEASURED), so a worktree path turned into a link would otherwise mount the tree it points to with no boundary at all. A protected file with more hard links than names in the read-only part refuses the run too: an agent cannot make a new link across the mounts (`Cross-device link`, MEASURED), but one made before the boundary existed, from the checkout or a knowledge dir, lets it rewrite the record through that other name. Nothing created is ever removed: removing a stub after one run detached the mounts of sibling runs. Every lookup is a no-follow lstat walked from the repository-root anchor (`lookupInRepoMount`, which `repoGitDataBoundary` shares), so a worktree subpath is split into `<userId>/<repoId>` plus a relative prefix, and a malformed subpath throws instead of being looked up. Only ENOENT and ENOTDIR read as absent, so an absent path still means no mask. Every other failure of that lookup (running out of descriptors, EACCES, EIO, a link in any component of the path) refuses the run in every caller (all cli-exec kinds, step commands, `01b-install-plugins`, the IDE and the Terminal) before any container starts, instead of leaving `.git` or `.haive-data` unmasked.

Plan-chat dispatch snapshots are separate from the repository and its `.haive-data` record.
The owned dispatch carries its single immutable plan read in the CLI spec. Before any mount,
`createSandboxSpawner` re-reads the invocation's actual task, user and repository and refuses a
scope mismatch. `runInSandbox` creates `plan-chat-snapshots/<random UUID>/plan.json` through
`@haive/shared/fs-safe` in the wrappers volume and mounts only that file read-only at
`/haive/plan-chat-snapshot.json`. No caller-supplied path is opened and no parent containing
another dispatch is mounted. The pretty-printed JSON records schema version, owner/repository/task/invocation
scope and all nodes with their read versions and bodies, plus edges. Node fields occupy
separate lines, so the prompt tells the agent to search by node id and read adjacent fields. It is never tracked or
written under `.haive-data`.

The runner attempts and awaits fs-safe removal last in `finally`, including spawn failure
and a cancelled create. A removal failure logs at error, preserves the run's result and cannot
skip wrapper, extra-file, capture-dir or gateway cleanup. The boot reaper is the backstop.
After attempting to reap old CLI containers on worker boot, `reapPlanChatSnapshots` removes the
previous worker's snapshot entries before job recovery. Each failed entry logs at error and
reaping continues; a missing snapshot directory is a no-op. A listing failure is also logged
at error by the boot caller and never prevents worker boot. Runner and reaper share one
wrapper-root resolver. A retry or app-server fallback materializes its own fresh file from
the same dispatch read and removes it at the end of that sandbox run. Snapshot-bearing Redis
jobs remove themselves on completion and final failure; Postgres retains the prompt rebuild
checkpoint and invocation result.

The worktrees boundary (always on, agent sandboxes, runtime runners, the IDE and task shells mounted at the repository root):
`worktreesBoundary` (`packages/worker/src/queues/cli-exec/worktrees-boundary.ts`) mounts
`.haive/worktrees` READ-ONLY. A sandbox at the root (onboarding, steps before `01-worktree-setup`,
plan tasks, `kb_author`, same-branch merge fixers) otherwise holds every other task's writable
worktree. It also mounts `.haive` onto itself read-write. A mount point cannot be renamed, so
`mv .haive` cannot move the real worktrees aside and plant new ones, and `.haive/kb-draft/` stays
writable. A worktree invocation mounts the worktree itself, so it needs neither; a task shell working in a
worktree mounts that one back writable.

MEASURED on a throwaway volume:

- Writes, creates, links, `rm -rf` and `mv` of `.haive/worktrees` fail.
- `mv .haive` fails with EBUSY.
- `kb-draft` and repository-root writes work.
- A `mv` of the worktrees to a sibling only copies them, which reading allows anyway. `.haive` is a
  mount of its own, so a rename between it and the rest of the tree is cross-device: `mv` copies,
  and a bare `rename(2)` gets EXDEV.

A missing `.haive/worktrees` is created first, owned like the root, so a worktree added later
appears inside the read-only mount. A `.haive` or `.haive/worktrees` that is a file or a link
refuses the run. The check and the mount are separate steps, the same window the `.haive-data`
boundary has.

The boundary does not count hard links on each invocation. A worktree is a full checkout, often
with `node_modules`. No new link can be made across the mounts (`Cross-device link`, as measured
for `.haive-data`), but a link planted before #800 survives. T308 reproduced the current consequence
in an owned fixture: after `worktreesBoundary` prepares its mounts, an fs-safe host in-place write
to a checkout alias changes the task's source file too.

`WorktreeAliasSweeper` repairs managed writable repositories once in the background, starting
with the worker and stopping with it. Read-only local-folder imports are excluded. Migration 0251
adds the trusted `repositories.worktree_aliases_swept_at` completion stamp, the discovery cursor
`worktree_alias_scan`, and `worktree_alias_names` (multiply-linked names, bigint identities encoded
as decimal text). Cursor and newly discovered names commit together. Discovery resumes after its
committed DFS cursor; interruption during copying re-lists that pass for artifact recovery. This
follows the install's existing single-worker assumption.

Repository/root failures retain the cursor and journal and persist an exponential retry deadline
in the checkpoint: 60 seconds doubling to six hours, with one warning per failure streak, including
across a worker restart. Only repository completion clears the in-memory and persisted streak:
checkpoint batches, rediscovery and earlier successful operations can replay before the same failed
operation, so they cannot prove recovery. Empty installs are queried once
per minute. Missing repository anchors refuse completion; selection and completion normalize stored
storage paths consistently. A checkpoint failure cannot erase already committed progress.

The walker uses fs-safe lookups and bounded listings under the repository-root anchor. It never
follows a link or changes a name outside `.haive/worktrees`. Alias counts are per task worktree
(the first directory below that tree), so aliases between tasks are external. Same-task internal-only
aliases retain their inode. Each externally shared name becomes an independent copy; an internal
pair with an outside alias may therefore become two independent copies too.

Each replacement opens and verifies the original by bigint identity, streams a full copy into a
private temp in the same held directory, preserves owner, ordinary permissions and mtime
(microsecond precision), verifies source identity/size/timestamps, fsyncs the copy, then atomically
renames it over the public name and fsyncs the containing directory. Every visited directory is
flushed before discovery finishes too, so a retry of a rename whose directory fsync failed cannot
stamp completion without flushing that earlier rename. Directory fsync reopens the held O_PATH
inode with a readable directory descriptor; it never reopens the repository pathname. The public name stays present throughout. Setuid, setgid and sticky
bits are stripped like `copyFileNoFollow`; xattrs, ACLs and capabilities are not copied, and sparse
files become dense. A save observed before the final verification is preserved/refused. Node has no
identity-bound rename: a save between the final name check and rename can still be replaced. An
already-open descriptor continues to access the old inode; the sweep does not revoke it.

`readdirNoFollow` remains read-only. A separate explicit recovery call considers one artifact per
call (an injectable operation budget), returns a listing index to resume, and closes its held
descriptors before the walker yields to the tick budget and shutdown. It removes abandoned sweep
`.haive-alias-tmp` copies immediately, and generic `.haive-tmp` files only after 24 hours by mtime
(they may belong to another live writer). Old alias parks restore a missing public name immediately
when visited. If that name exists, or a legacy `.haive-alias-kept` version remains, recovery moves
the old version into that directory's `.haive/alias-recovery/<uuid>`; the sweep detaches any outside
alias there too. Neither byte version is discarded. Generic parks keep their existing age policy;
fresh/foreign parks are counted and skipped. Gate 3, DAG issue commits and Run app's preview exclude
all temp/park/kept names through shared Git pathspecs, even before recovery. Scoped KB/skill
directory adds use the same exclusions. Recovered versions stay
under the existing ignored `.haive/` directory for operator inspection. Newly created recovery
parents keep the held directory's owner and use 0755, so a root worker does not create an
inaccessible 0700 `.haive` parent in a task's workspace.

Bounds are injectable: 256 generator steps or 100 ms between operations per one-second tick, as
many replacements as fit in that budget, 10,000 raw entries per directory, 128 directory levels, 2,000,000
entries per pass, 200,000 multiply-linked names, 256 MiB per copy with a 64 KiB buffer, and at most
four passes (`WORKTREE_ALIAS_LIMITS.maxPasses`). The time budget cannot interrupt a syscall or copy.
Only allowlisted entry-local failures are skipped: vanished names (ENOENT/ENOTDIR), links
(ELOOP or a containment refusal), undecodable names, oversized directories/files, source changes,
foreign recovery names and reached bounds. Size/source-change/recovery-name refusals carry explicit
codes; an unrelated RangeError or programming exception is never a skip. Every other error,
including ENOSPC, EROFS, EIO, EACCES, EDQUOT and descriptor exhaustion, escapes to repository backoff
with the cursor/name journal retained and no completion stamp. A failure listing the worktrees root,
even a vanished or oversized root, always refuses completion. Expected child-entry skips let healthy
siblings continue; recursive repository failures are never reclassified by the parent's entry catch. A directory
over its listing bound is skipped as a whole. A pass that detached anything owes a fresh full pass,
until a full pass detaches nothing or the named pass cap is reached. This catches a file moved behind
the earlier cursor when the pass did useful detachment, without promising an atomic snapshot.
Skip counts are occurrences across passes, not unique-path counts. Completion with skips retains
`outcome: done-with-skips` and class counts in the checkpoint JSON and writes one aggregate log line;
clean completion clears it. Any exposure class (including a source changed during copying) logs at
warn; benign-only vanished/changed-identity counts log at info. Counts remain per class. Both clear
the name journal and stamp completion transactionally.

There is no synchronous invocation gate: existing aliases remain reachable until the sweep reaches
them, and skipped entries can remain aliased after done-with-skips. Arbitrary concurrent writers
and already-open descriptors are residuals; run a legacy checkout quietly. A moving writer can
still evade a zero-detachment pass, or exhaust the pass cap. New cross-mount aliases remain
prevented by #800. At the hostile depth/listing bounds the retained directory arrays can reach
1.28 million entries; the ordinary-tree measurements below do not establish that worst-case RSS.

MEASURED before implementation, on an owned 50,000-file/200-package synthetic dependency tree:
the existing held walk plus bigint lookup took 39.33 s and 39.14 s, process RSS 122 MiB. The new
unthrottled discovery measured 35.98 s and 52.34 s (RSS 205–209 MiB, alongside unit suites); the 256-step cap alone requires at least 197 batches,
with the 100 ms budget potentially adding batches. This is why it runs once in the background.
A final run using the 100 ms budget took 35.33 s of processing across 352 windows (longest 106 ms,
RSS 204 MiB), projecting about 351 s at the production tick before database overhead. These
figures include the benchmark process, not incremental worker heap.

MEASURED after the review fixes on a fresh 50,000-file/200-directory fixture plus 128 legacy aliases
of a 64 KiB source: two full passes, 128 replacements (8 MiB copied), zero skips, 117.415 s of
processing, 1,284 capped windows (longest 111 ms), peak RSS 218.67 MiB and end RSS 201.96 MiB.
Both passes peaked at the same RSS; the outside inode ended at nlink 1. Unit suites/typechecks were
running concurrently. This is an unthrottled processing measurement; the production one-second
cadence and database checkpoints add elapsed time. The detailed benchmark
and test reports are in the T308 execution evidence.

MEASURED after batching and durability fixes, using the actual `WorktreeAliasSweeper.tick` with
its production 100 ms / 256-step limits, a no-op store and no interval sleeps (other unit suites
and typechecks ran concurrently). All copies were 64 KiB, both fixtures took two passes, every
sampled outside inode ended at nlink 1 and every skip count was zero:

- 50,000 ordinary files / 200 directories plus 128 aliases: 105.061 s processing, 1,042 ticks,
  longest tick 119 ms, up to 11 copies per tick, 15 copy-bearing ticks, peak RSS 208.97 MiB.
- 50,000 externally aliased files / 200 directories: 50,000 replacements / 3.052 GiB copied,
  504.872 s processing, 4,903 ticks, longest tick 403 ms, up to 28 copies per tick,
  3,625 copy-bearing ticks, peak RSS 268.46 MiB.
- One maximum-sized 256 MiB alias: 776 ms processing across two ticks, longest tick 766 ms.
  The time budget is checked between operations; it cannot interrupt a copy or a slow fsync.

At the one-second production cadence these fixtures project to about 17.4 and 81.7 minutes,
before database overhead. Linear scaling of the dense fixture to the 200,000-name cap projects
33.7 minutes processing / 19,612 ticks, about 5 h 27 min at that cadence, before database overhead.
That is an extrapolation for the same static tree shape and 64 KiB copies, not a measured
200,000-name run or a worst-case completion bound. Larger files, more passes, storage latency,
concurrent writers and retained directory arrays can change it. Raw runs and scripts are in
T308's fix-2 execution evidence; RSS includes the benchmark process.

Rollback: let the current batch finish and recover any pending alias parks with a compatible
worker before removing the sweeper or its fs-safe helpers. Keep migration 0251 and its additive
columns/table; schema rollback is roll-forward only. Detached files stay independent and need no
undo. To request a fresh pass, stop this worker, clear this repository's stamp and cursor and delete
its `worktree_alias_names` rows in one transaction, then start a compatible worker. Do not recreate
the old inode aliases.

Step 11 asks its agent to edit the knowledge base on every task, and a blank repository has no `knowledge_base/` by design. So in a task worktree its `prepare` creates the directory, owned like the worktree root, before the agent runs; an empty directory is never committed, so it cannot fake the marker. At the repository root (01 skipped) it creates nothing: it skips the KB-sync half and offers no local investigation (a global promotion still works), and records why in `kbSyncSkipped`.

Browser authentication snapshots are secret-file defaults too: `**/.auth/**` and
`storage-state*.json`, `storageState*.json`, `storage_state*.json` at any depth hold
reusable browser sessions. The usual example/sample carve-outs and repository allow/extend
settings still apply. In every existing repository this expands untracked sandbox masking:
an untracked `playwright/.auth/user.json` is mounted empty and read-only, so a CLI agent cannot
read or rewrite it. Tracked paths remain unaffected by sandbox masking. The worktree carry
set, defined as exactly what masking hides, also grows to include these untracked files.
Use the repository escape hatch
`secret_mask_allow: ['**/.auth/**', '**/storage-state*.json']` when those files must be available
to the agent.

Repair-test evidence uses this same effective policy even when masking is disabled, and
withholds content for tracked as well as untracked matches because copying either into
evidence would create a new at-rest secret store. Manifests retain path/size/mode and a
presence marker for withheld files; their bytes are neither read nor hashed. See
[Fix loop](fix-loop.md#test-edits-during-a-repair).
