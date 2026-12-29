# Repository tooling consent

While a family's protection is on, a managed process can replay only the supported projection of
exactly the captured bytes named by a current installation-local grant. Everything else runs
protected without a consent park, failure, form or retry. MCP acceptance is a
[separate decision](mcp-consent.md). Claude, Gemini and Grok support owner review, approval and
revocation for their narrow projections; absent or stale consent leaves protection active.
Managed Grok runs apply [project protection](sandbox-masking.md#grok-project-settings) by default and can replay approved repository command hooks.

## Grok command hooks

Version-1 readers preserve Grok grants alongside Claude and Gemini grants. The `grok-hooks-v1`
contract binds the exact bytes and names of `.grok/hooks/*.json` at the logical working directory
and distinguishes a missing directory from an empty one. Onboarding inventories tracked Grok
command hooks at the root and in nested directories. The report grants no consent. The owner can
review, approve or revoke Grok command hooks only. Review lists source paths, events, matchers
and ordered commands with lengths and redacted literals. Reveal shows only hook declarations.
Empty or unsupported sets offer no approval. Approval covers only the declarations. Scripts
can change independently, and approval does not prove a command ran. Root and worktree
approvals replace each other for the same logical directory. Root review also offers revocation
for nested grants after a task or checkout disappears. Disabling protection suspends approvals
and allows native loading. Matching grants can take effect again when protection returns. With protection on, each standard, unwrapped Grok task process
at a checkout or isolated worktree root captures the hooks again and reads the current grant.
A match replaces only `.grok/hooks` with a private read-only directory of projected JSON files
in filename byte order, preserving group and command order and hiding all other entries.
The worker awaits removal after the run. Plugin installation and benchmarks never replay grants.
The same `repository.tooling_policy` event records admission, which does not prove a hook ran.

## Authority and capture

Migration 0260 appends nullable `repositories.project_tooling_consent`, with no default/backfill.
The strict version-1 object has a UUID `generation` and at most 32 grants, unique by
`(family, cwdRel, loaderContract)`. Each grant holds an opaque fingerprint, accepting owner and
ISO acceptance time. Claude, Gemini and Grok grant shapes are understood; unknown versions,
extra fields, malformed records and former owners confer nothing. Every approve **and** revoke
replaces the repository generation, even when revoking an empty list. Runtime requires accepting
owner = current repository owner = task owner. Generic repository responses omit the column.
Neither legacy mirrors nor project-state settings map, export or import this authority.

`@haive/shared/project-tooling` is Node-only, absent from the root barrel and browser exports.
Capture walks fs-safe from the repository root anchor, with the actual invocation tree prefix
and logical cwd. It never substitutes root when a worktree disappears. Claude captures only the
cwd's `.claude/settings.json`, including absence and every unsupported/unknown byte. Gemini captures the cwd's `.gemini/settings.json`, every cwd-to-mount-root `.gemini/.env`
candidate (including absent/shadowed candidates), and the mount root `.env`. Links, unreadable
entries and capture bounds disable opt-in for every candidate. Invalid UTF-8/NUL dotenv bytes
disable opt-in only in the selected candidate when its raw bytes contain the literal
`GOOGLE_GEMINI_BASE_URL`. The additional root `.env`
candidate never creates a new launch refusal; PR2's masks and `ignoreLocalEnv` remain active.
Bind-worktree source prefixes are canonicalized without trailing slashes before capture/events.

Held readable descriptors are checked by bigint fstat before/after, including device, inode,
size, mtime and ctime, followed by a strict no-follow name check. Bounds are injectable: 256 KiB
per file, 1 MiB aggregate, cwd depth 32, JSON depth 64, 256 hook groups/items and 512 env/permission
entries. No partial/truncated projection can be approved. A changing, unreadable, malformed or
oversized capture disables replay. PR1/PR2 integrity refusals for their existing mask targets
remain refusals; failures reading additional consent-only inputs never remove protection.

HMAC-SHA256 uses the existing installation encryption key and separate
`repo-tooling-fingerprint:v1` / `repo-tooling-preview:v1` domains. The fixed envelope binds owner,
repository, family, logical cwd, loader contract and ordered base64 bytes or explicit absence.
There is no normalization, raw digest, host path, worktree/task identity or plaintext in a grant.
Identical worktree bytes can match a root grant; whitespace, hidden env-value edits, a different
owner/repository/install/key/cwd/contract cannot. Comparisons are timing-safe. Key failure protects.

## Projection and spawn map

The Claude and Gemini contracts are `claude-2.1.332-projection-v1` and
`gemini-0.73.0-projection-v1`. No existing image label, worker build
stamp or provider/model identity attests the actual executable selected by arbitrary wrappers
and custom executable paths. This explicit constant records the measured loader behavior;
**a binary upgrade alone does not re-ask**. Revalidate the relevant contract when upgrading either CLI and
change its identifier when replay semantics change. This is not runtime version attestation.

`protectClaudeProjectSettings` and `protectGeminiProjectSettings` run at `createSandboxSpawner` for ordinary, mining, reviewer,
summary, native-parent, rebuilt sequential-child and fallback processes, and Claude protection also runs directly for each
`01b-install-plugins` command. Repo-free probes/scratch and committed/plan snapshots borrow no
grant. Native children inherit their parent's frozen policy; independently managed children
re-capture and read current Postgres consent without a cache or lock across Docker/CLI lifetime.
The final grant read admits that process; later revoke affects the next admission.

Claude restores only `hooks`, `permissions.allow|ask|deny` and eligible string `env`. Supported hook
items are command/prompt/agent shapes, preserving event, matcher, ordering and supported
timeout/async/model/statusMessage/once fields. Unsupported shapes refuse the whole projection.
Haive's exact generated RTK item is removed, preserving mixed neighbors and augmented custom
items; the existing live RTK switch/image capability guard still supplies the managed hook.
Permission lists merge field by field and retain every PR1 settings-write deny.

Gemini restores `hooks` only at the existing cwd project-settings path: a private read-only
`{ hooks }` replacement, never the original bytes or other project settings. Its command hooks
preserve event, matcher, group ordering/sequential, command, name, description, timeout and
hook-local env. Unknown hook events/shapes refuse the entire projection. The exact generated
RTK `BeforeTool` / `run_shell_command` command item is removed, retaining augmented/custom
neighbors; PR2's live user-hook path remains responsible for managed RTK.

Shared directly pins **dotenv 17.1.0**, the parser declared by Gemini CLI 0.73.0's CLI package,
resolved by its release lockfile and embedded in its published bundle. It calls `parse`, with
no expansion, execution or process-env mutation. Quotes, multiline values and duplicate keys
(last wins) follow that parser; syntactically ignored lines remain ignored, not a new strict
shell grammar. The nearest present candidate is selected first, including an empty file. Only
when its raw Buffer contains the literal `GOOGLE_GEMINI_BASE_URL` is it validated and parsed:
it is limited to 16 KiB, 4 KiB per UTF-8 line and 64 consecutive whitespace characters;
exceeding any limit refuses the whole opt-in with `bounds`.
These limits are injectable. Seven adversarial shapes at these limits measured below 20 ms
per parse on Node 26.5.0 (100 samples each; see `ECC-P0b/pr3b-fix1/dotenv-measurements.json`).
The parser's literal key capture (`[\w.-]+` in dotenv 17.1.0's `LINE`) cannot escape or expand
a key: keyless and shadowed candidates skip decoding, dotenv validation and parsing entirely.
Whether a candidate is present at all (so the review offers an approval and the worker records an
event) is decided by a name-only copy of that `LINE` pattern (`hasRestorableGeminiTooling`), run
after the byte, line and whitespace bounds and before any grant: it keeps key names and drops
values, so a key that appears only in a comment counts as absent. Re-check that copy on a dotenv
bump.
Every candidate's bytes still bind the fingerprint and remain subject to capture file-size and
aggregate bounds. The selected key-bearing candidate is parsed at most once per capture, reused
by form, hook preview, reveal and replay, with a combined 512-entry bound. Worker launches
validate selected key-bearing bytes and compare the current grant fingerprint before parsing
any dotenv values. Endpoint values over 2,048 characters
refuse opt-in with `bounds`. The nearest
present `.gemini/.env` wins even when empty; no farther file is merged. Only if every candidate
is absent is the mount root `.env` selected. **Only `GOOGLE_GEMINI_BASE_URL` is eligible**;
every other dotenv key stays inactive. The final launch-name check below applies to this
endpoint too, including image ENV, and approved replay pins the inspected image ID before
system preparation. The environment value is added only at the final in-memory spawn;
header observers receive the original queued environment. The Docker runner receives the
restored endpoint as a private environment name: `-e GOOGLE_GEMINI_BASE_URL` inherits its
value from the Docker client's environment for both run and create, without copying it into
Docker argv. This does not hide it from the host/Docker administrator. PR2's zero-byte `.gemini/.env`
masks, root-owned system policy with `advanced.ignoreLocalEnv=true`, trusted user settings
and auth selector all remain. Other project settings, including permissions, remain inactive.
The restored endpoint receives the active Gemini credential.

An env name is withheld case-insensitively if the final launch already sets it. This includes
image ENV (names only from inspection, pinning that immutable image ID for approved replay),
npm-cache, app-reach, provider and runner proxy additions. If image env cannot be verified,
replay stays protected. Names are compared in uppercase. Inactive exact names are `__PROTO__`,
`CONSTRUCTOR`, `PROTOTYPE`, `HOME`, `PATH`, `TMPDIR`, `BASH_ENV`, `ENV`, `HTTP_PROXY`,
`HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, `CURL_CA_BUNDLE` and `REQUESTS_CA_BUNDLE`.
Reserved prefixes are `XDG_`, `NODE_`, `LD_`, `ANTHROPIC_`, `GEMINI_`, `GOOGLE_`, `OPENAI_`,
`NPM_CONFIG_`, `PIP_`, `GIT_`, `SSL_CERT_`, `OTEL_`, `HAIVE_`, `CLAUDE_` and `CODEX_`;
reserved suffixes are `_API_KEY`, `_TOKEN` and `_SECRET`, and the reserved substring is
`_TELEMETRY_`. Names outside `[A-Z_][A-Z0-9_]*` are also inactive. No Claude endpoint is
restored. Local/parent settings, dotenv, loader/model/plugin controls and MCP approvals stay inert.

The final-env name set does not include exports inside an administrator-defined provider
`wrapperContent`, user-level settings in the auth volume, or Docker-added names such as
`HOSTNAME` and `TERM`. Those sources remain outside this composition check; the check does
not establish precedence against values they add.

Claude replay is built exclusively from the captured buffers into the owned `--settings` file.
Gemini's hooks replacement uses the same private-payload materialization and cleanup. The
original project file stays masked, `user,project` stays selected and local settings stay
excluded. Repository values never enter queued specs, invocation env rows, stream headers,
events or audit. Secret-bearing owned files have private mode-0700 parents and sandbox-owned
mode-0400 files, mounted read-only. Only private-file removal is awaited in `finally`: the
run must attempt to remove secret-bearing payloads before returning. Ordinary extra files retain
their caller-umask creation modes and asynchronous cleanup.
A killed worker can leave private scratch files: after its containers drain, an operator can
remove their generated wrapper directories. There is no new boot reaper, secure deletion claim
or protection against the host/Docker administrator.

With the admin switch off, PR1's args/env/mount bypass is unchanged byte for byte; the page says
unprotected, never approved. The switch retains its existing configuration-cache delay.
`repository.tooling_policy` events are observational. Both families skip an empty restorable projection,
including RTK-only settings. Dedupe compares only the latest event for the same task, family and cwd, skipping an
identical consecutive `(state, reason, fingerprint)`. It takes no task-row lock or transaction;
concurrent duplicates are acceptable.
Events are only for present inputs, containing typed
state/reason, family, cwd, contract, opaque fingerprint (null when unavailable), invocation and
validated source locator. Failure to record one never grants authority or fails a protected run.
The timeline links eligible Claude, Gemini and Grok events to the corresponding owner-only review context.

## Gemini system policy helper

The system policy was measured on gemini-cli 0.73.0 (`MEASURED_GEMINI_CLI_VERSION`). When the
execution image's major or minor version differs, or cannot be read, the worker warns once per image
id and dispatches anyway. A successful helper result is cached in process per image id and selected
policy path, plus the task volume for the RTK merge; recreating or dropping that volume forgets it.

## Owner protocol and privacy

The authenticated repository tooling router exposes:

- Passive, no-store `GET /repositories/:id/tooling-consent?family=claude|gemini|grok&context=root|<eventId>`.
- Owner-only, no-store `GET /repositories/:id/tooling-consent/hooks?previewToken=…` for explicit
  hooks and permission-entry reveal. Environment values are never revealed.
- Strict `POST /repositories/:id/tooling-consent`: approve takes `action`, signed `previewToken`
  and `acknowledge: true`, plus `revealToken` when preview text was withheld; revoke takes `action`, `family`, `cwdRel`, `loaderContract` and
  `expectedGeneration`. Mixed/unknown fields fail. The family binds both event contexts and preview tokens.

There is no admin ownership bypass. Event context must belong to this repository/owner/task and
name a validated ordinary root/worktree, never an arbitrary host path. Preview and approve use
checkout **read** admission, with status/reset/replacement facts checked around acquisition.
No mutation lease blocks task execution for a review. Revoke needs no checkout read.

The signed ten-minute token binds context, fingerprint, owner/repository, contract, generation
and observed checkout facts. Approve re-captures and requires exact equality. One short
transaction takes a bounded row lock, checks owner/generation/checkout facts, changes only the
consent column and inserts the required `repository.tooling.approve|revoke` audit. Audit failure
rolls back the decision; logging happens after commit. Stale/racing decisions return 409 and
cannot overwrite newer choices or unrelated repository settings.

The tooling page uses a fresh root GET for its notice, a separate task-context review, existing
Dialog and FormRenderer, with unchecked acknowledgement and MarkdownView throughout. Grok lists
only present hook files and their hooks, with no env names. The Claude and Gemini forms list
every source candidate (present/absent/selected/shadowed), hooks, env **names only**,
Claude permission lists/managed denies and inactive scope. Gemini shows the endpoint’s parsed
HTTP(S) origin only (scheme, host, port), never credentials, path, query or fragment; unsafe
values say “value hidden.” It explicitly warns that this endpoint receives the active Gemini
credential. Hook-local env values are hidden even on reveal. A family selector loads a fresh
root status and clears stale requests/reveals when changed.
Commands are fenced with content-sized CommonMark fences. Each hook string and permission entry is redacted
independently, with a structural record per hook showing event, matcher, type, command length
and a short hash, and per permission recording list, index, length and a short hash. Reveal
returns both hooks and permission entries, never environment values. Withheld preview text disables Approve until the owner opens reveal for that
preview; the route also requires its signed, preview-bound reveal receipt. Redaction is not
exhaustive; explicit reveal is ephemeral and cleared on close/context
change. Request identities discard late responses after close/reopen. The request logger records
paths only, never query tokens or request/response bodies. Generic tooling Save grants nothing.

## Lifecycle, evidence and rollback

Refresh and onboarding reset preserve the preference; every execution still rechecks bytes.
Deletion/re-import/fork or owner/key changes cannot reuse it. Reset is not revocation.
Deploying the pinned dotenv dependency requires `pnpm docker rebuild` after the normal drain.
Apply migration 0260 before loading the new database barrel and deploy shared/database,
API/worker/web together through the supported scripts after the normal drain.
Drain older writers before enabling Grok decisions. Revoke Grok grants before rolling back
to a build that can only read them, since such a build refuses to revoke them. Roll back only to readers
that preserve all three families, with protection on and replay and new approvals disabled.
Keep migration 0260 and its
column. Revoke first if grants must not resume on later redeploy; never delete an applied
migration or turn protection off as this feature's rollback.

Controls include isolated PostgreSQL generation races and mandatory-audit rollback in CI GATED,
shared capture/crypto/projection/privacy tests, actual spawn/child/01b controls, owner-route tests
and dialog late-response controls. Ordinary unit tests never start Docker or call providers.
Offline acceptance used a throwaway Node 24 image with exactly Claude 2.1.332, uid 1000,
network disabled, generated fake credentials and a local synthetic recorder. Protected, approved,
one-byte-change and revoked cases passed; approved env restored, launch env won, user hooks
survived, local hooks stayed inactive and settings-file write denies held. Evidence is external
under `ECC-P0b/pr3a/evidence/` (`cli-summary.json`, `*-spawn.json`, `*-container.json`,
`postgres-summary.json`, `schema-parity.txt`). This does not claim live rollout, other binaries,
actual RTK rewriting or transitive hook-script integrity. Existing stat-then-bind destinations,
missing-file same-run writes, terminals and other executable repository inputs remain as
[sandbox masking](sandbox-masking.md) documents.

PR3b Gemini offline acceptance uses the real adapter and protection/preparation helpers with
fake repository/grant rows, a throwaway `node:24-bookworm-slim` image with exactly
`@google/gemini-cli@0.73.0`, uid 1000, networking disabled and generated fake credentials.
Local HTTPS and HTTP listeners answer synthetic responses. Protected, approved, changed
settings, changed dotenv, revoked, root fallback, empty nearest, nested cwd, bind worktree and
launch-env precedence cases exercise the generated argv/env/read-only policy mounts. The
trusted user startup hook survives; an unrelated dotenv key stays absent from the approved
hook's environment. Evidence is external under `ECC-P0b/pr3b/evidence/` (`cli-summary.json`,
`*-spawn.json`, `*-container.json`, `cleanup.json`, parser manifests/lockfile and red/green
controls). Containers, custom images and generated credential fixtures are removed. This is
not a live rollout, runtime binary attestation, a real RTK tool-event rewrite, or transitive
hook-script verification. The existing generation/audit race suite also passed for both families on disposable
PostgreSQL: eight controls for generation races, revoke fencing, mandatory-audit rollback
and concurrent unrelated settings. No live database participated.

Fix-round offline tool-event acceptance (`ECC-P0b/pr3b-fix1/beforetool-summary.json`) uses
Gemini 0.73.0 and RTK 1.0.1 with the production preparation helper and approved projection.
Both the repository `BeforeTool` and the managed user `rtk hook gemini` run on the same
`run_shell_command` event. A repository hook returning `decision: deny` blocks the tool but
does not suppress the managed hook. An instrumented wrapper records invocation and delegates
to the real RTK binary; the deny case records RTK's emitted `rtk git status` rewrite. Both runs
use uid 1000, networking disabled and a generated fake key; scratch containers/images are removed.

## Agent-config report (P0c)

`03_5-agent-config-report` is a deterministic, read-only onboarding step at index 3.5,
registered between detection confirmation and tooling infrastructure. It runs before 04 writes
`.claude/mcp_settings.json` and 07 generates rules, so a first onboarding sees the configuration
the repository brought. Every onboarding run scans again: re-onboarding also shows Haive's
previously generated tracked files. There is no lifetime marker or special treatment of those
files. The report authorises nothing, has no CLI/LLM phase, and never edits source, changes
consent, or launches hooks or MCP servers. The initially unchecked acknowledgment checkbox is
optional. A non-empty inventory or partial coverage still waits for Continue, as steps 02, 04
and 04_5 do; leaving the checkbox unchecked does not prevent submission.

| Source (tracked paths only)                                                                                   | Report coverage                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Root or nested `.claude/settings.json`, `.claude/settings.local.json`                                         | Hook commands and HTTP URLs (without userinfo, query or fragment) with event, matcher and original order; prompt/agent hook type only (no prompt text); top-level and hook-local env key names; `permissions.allow`; `mcpServers`                                                 |
| Root or nested `.gemini/settings.json`, `.gemini/settings.local.json`                                         | Command hooks and env key names; `permissions.allow` and `tools.allowed`; `mcpServers`                                                                                                                                                                                            |
| Root or nested `.grok/hooks/*.json`                                                                           | Command hooks with event, matcher, group and entry order, and optional timeout                                                                                                                                                                                                    |
| Root `.mcp.json`, `.claude/mcp_settings.json`, `.cursor/mcp.json`                                             | MCP command/args, HTTP(S) URL origin only (no userinfo/path/query/fragment; a URL written inside command/args/cwd/type/transport is cut to its scheme and host, other schemes withheld; hook commands and permission entries are not cut), transport/cwd, with env key names only |
| Root or nested `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, `.cursorrules` | Rules files present, by path only; no prose interpretation or verdict                                                                                                                                                                                                             |
| Root or nested `.codex/config.toml`, `.cursor/rules/*`                                                        | Present, not parsed; paths only                                                                                                                                                                                                                                                   |
| Root or nested `.grok/config.toml`, `.grok/lsp.json`, `.grok/plugins/<name>`                                  | Present, not parsed; one path per plugin directory after all other path-only entries                                                                                                                                                                                              |
| Root or nested `.cursor/hooks.json`, `.codex/hooks.json` and nested `.mcp.json`, `.cursor/mcp.json`           | Present, not parsed; paths only                                                                                                                                                                                                                                                   |
| Untracked files, ordinary source, dotenv, arbitrary imports, other config formats, scripts invoked by hooks   | Outside this inventory; no TOML or JSONC parser                                                                                                                                                                                                                                   |

Scope matches the credential aid's `git ls-files` inventory, reused through `trackedPaths`:
tracked **working-tree bytes**, including staged additions and local edits, rather than a
pinned commit or history scan. Files are read with bounded fs-safe operations anchored at the
repository root; settings links are refused. A `.git` that is not a directory is still followed, because Haive imports
submodule and linked-worktree folders; its index lives outside the root, so only paths that exist
under the root are listed (path-only entries are never read, and would otherwise name them). A path the root
refuses, such as one behind a symlinked directory, is not listed either; the report records one unnamed
`unreadable` note and stays partial. Rules and unsupported files are inventoried without
reading their bodies. A missing root `.git` entry, checked structurally through fs-safe after
confirming the root itself exists, yields
state `not-a-repository`: nothing is committed, so the report is empty and returns no form.
Repository inventories have state `repository`, with complete or partial coverage. A failed
structural check, missing repository root or any other Git failure remains partial and waits for Continue; Git error
text never decides the state. Canonical Claude settings reuse PR3's `captureProjectTooling`. Other JSON
sources use fs-safe. Claude uses the shared parser with report-only validation for HTTP hooks and hook-local env names. Gemini and Grok reuse their exported pure parsers, with only the
settings buffer passed to Gemini so no dotenv is read. Additive report extraction preserves exact
RTK hooks and recognizable commands that launch projection omits. Unsupported shapes are explicit
partial coverage while healthy siblings remain visible. This report does not broaden replay.

MCP suppression compares the same name and **complete definition** against the current
installation-local pending `importedMcpSettingsJson`, restricted to its pending names. Object key
order is irrelevant; argument order, env values, transport and extension fields matter. An
accepted active list, a familiar managed name or a project-tooling grant suppresses nothing.
The report reads the hold directly from the repository's tooling column; it never invokes
hold/accept/discard/revoke or runtime loading. An unreadable, malformed or oversized hold
suppresses nothing and explicitly says comparison was unavailable. Native `.mcp.json` is a
separate declaration surface; this difference is a report-time snapshot, not an execution control.

`AGENT_CONFIG_REPORT_LIMITS` supplies injectable limits: PR3's 256 KiB/file, 1 MiB total JSON
bytes, depth 64 and 512 retained entries, plus 256 source files, 2,048 characters per preview,
32 MiB of tracked path bytes, a 120-second inventory deadline and 20,000,000 env-replacement
character operations per report (`maxEnvReplacementWork`). Individual previews are
redacted before truncation and get a trusted truncation marker. File/entry omissions and preview
truncations have counts; interrupted or bounded path inventories state that further omitted
counts are unknown. An entry past the entry cap is counted and never previewed, so it spends no
replacement work and counts no truncation. Root rules files reserve space under both caps first. Settings and MCP files
take priority over nested rules and unsupported files. Malformed, unreadable and oversized sources are partial, never clean.

| Partial reason           | Meaning                                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `malformed`              | Invalid JSON or UTF-8; source not parsed.                                                                                                                                      |
| `oversized`              | File or aggregate byte limit exceeded; source not parsed.                                                                                                                      |
| `unreadable`             | Source could not be read safely.                                                                                                                                               |
| `unsupported-shape`      | Unsupported settings shapes; recognizable siblings retained.                                                                                                                   |
| `depth`                  | JSON depth limit exceeded; source not parsed.                                                                                                                                  |
| `hold-unavailable`       | Imported-MCP comparison unavailable; all declarations shown.                                                                                                                   |
| `inventory-unavailable`  | Tracked-file inventory unavailable.                                                                                                                                            |
| `inventory-limited`      | Inventory interrupted or bounded; further omissions unknown.                                                                                                                   |
| `env-replacement-budget` | Shared env-replacement work budget exhausted; unfinished previews from sources of a CLI with captured env values of at least eight characters, and unfinished paths, withheld. |

Env values stay transient and are never inventoried as values. Previews hide values from every
parsed source of the same CLI, except that an env match in an HTTP hook URL leaves the destination
origin visible and hides the matching path text or the whole path when the match is ambiguous. Grok hook files contribute to Grok, `.cursor/mcp.json` to Cursor,
settings under `.gemini/` to Gemini and the remaining sources to Claude. Grok previews also hide
Claude and Cursor values from compatibility sources. A path belongs to no CLI:
rules, note and source paths are replaced with every CLI's values. Before env replacement and
truncation, both env matching and credential scanning read the text as written and with backslashes
read as slashes. Overlapping or adjacent copies of env values
of at least eight characters merge into one interval. A credential wholly covered by that interval
shows as `[env value]`. For a plain or singly enclosed Composer `custom-headers` word, coverage
is checked separately on a credential-like header name and on the value after any recognized authorization scheme. A visible credential prefix or tail
withholds its line, or just the path of an HTTP hook URL. Extraction and replay also scan each run
of continued lines with backslash-newline pairs removed and each multiline quoted string with
newlines removed. Quotes are paired once across all kinds and once per kind with `#` comments
skipped, so an apostrophe in a comment or a lone `"` cannot keep a later quoted value from being
joined. A hit in any joined reading withholds every physical line of that run. A pretty-printed
`COMPOSER_AUTH` map with escaped quotes can show markers when every value and credential-like key is covered and only the quotes are escaped.
Stored previews recheck both sides of each marker in credential contexts.
Each `indexOf` hit charges `found - from + value.length`; each final miss charges
`text.length - from`. Checks around every search bound work to the report budget plus one
value's scan. The position array and merge loop are outside the budget: linear in the previewed text
and run a few times per preview, so the source-byte caps bound them. Exhaustion discards unfinished replacement results and uses `[withheld]`,
including for later previews from other sources with eligible env values, and for later paths.
Finished previews and previews of CLIs without eligible values are unaffected. The partial reason
survives stored-report replay and appears in the form's partial notes.
Shorter env values are not treated as secrets; entries stay visible around replacements.
MCP command, args, cwd, type and transport cut each URL to its scheme and host: `scheme://…` (also
JSON-escaped `https:\/\/…`), protocol-relative `//host/…`, and without a scheme
`user:password@host`, `user@host/…` and `host/path?name=value`. A `mailto:` or other non-HTTP URL,
and an HTTP URL that does not parse, is withheld; after a `mailto:` address, shell syntax stays
shown. The other withheld URLs swallow shell syntax glued to them, and nothing tells a command there
from the tail of a password. So only a trailing chain into a known command stays shown
(`[withheld]|sh`, `[withheld]$(id)`), and other shell syntax is marked by a second `[withheld]`. A
scheme-less `host/path` with neither userinfo nor query stays shown, because Go modules and
container images are named that way, so a token in such a path shows. When the cut removes shell
syntax (`| ; < > &&`, a backtick or `$(`) with a URL, the host is followed by `[withheld]` and the
same trailing chain (`https://host [withheld]|sh`), in which what belongs to an env value is
replaced. A withheld URL's chain still shows a command an env value holds, because the repository
writes that block and a value must not take a command off the preview. A single `&` that no `name=`
follows also gets a `[withheld]`, after a `mailto:` or any other cut URL, since it sends a command
to the background. These fields also match each env value in its URL-cut form (at least eight
characters), so an env URL repeated there does not show its host. A cut can run through an env value
(`https://host/<a> <b>`, `mailto:<a>;<b>`): what it leaves of a value found in the field as written
is replaced too. That reading looks only near the cut, has its own work budget, and withholds the
preview when it runs out. Env values are replaced before markers and command names are added, one
added inside a replaced value goes with it, and a marker at the end of one stays. The `url` field
matches env values lowercased and as an origin, the form it is shown in. The origin drops a default
port and userinfo and IDNA-encodes the host, so the field also matches its host and port as written:
a value found only there is marked in the written text. A value written with a default port or a
non-ASCII host also matches the origin that omits or encodes it. Where origin and written text would
mark different parts, or a report replay would not read the result, the whole URL is
`scheme://[env value]`.
Hook commands and permission entries are not cut: the reviewer must read what a hook sends and
where, and cutting query values would hide an exfiltration such as `?d=$(cat …)` or a payload URL
while leaving a webhook's path token. The same coverage rule applies to userinfo passwords,
token-like userinfo and credential-named query parameters.
MCP command and args are checked together for split credentials. A hit in args withholds args
and leaves a clean command visible. Each neighboring command is independent. Paths,
matchers, names and env keys receive the same sanitizer. **Redaction is not a guarantee:** an
unknown opaque or encoded credential can evade recognition. There is no reveal or secret hash.
Repository strings are control/bidi-escaped and rendered only as literal, content-sized fences
using `toolingCode` through the standard FormSchema/MarkdownView path. Fixed titles and field ids
contain no repository strings. Persisted report entries are sanitized again in form/apply;
logs and the summary carry counts only. The existing
[prompt containment](prompt-containment.md) rules still apply if a future prompt quotes this data.

The report persists only in the step's normal detect/form/output records, with a count summary
and sanitized report in apply output. There is no report table, API, separate UI, repository
artifact, template-manifest change, upgrade integration or once-per-repository state. A complete,
empty report returns no form; findings or partial coverage produce ordinary info sections.
