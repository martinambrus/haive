# ECC lessons for Haive

> **Re-verified 2026-12-20: P0, P1 and P2.1 implemented.** Consent `ab83e150e`/`1fb5cb8ce`, report `4dbc37bf4`, review precision #1456-#1460, budget #1463 `da9676bdb`. P2.2 waits for T836 results; later items keep their own gates.
>
> **P0a measured; P0b PR1/PR2 and P0d/P0e implemented, live rollout pending; P1 items 1, 3 and 4 implemented, measurement pending; P1 item 2 implemented (enterprise only); P1 item 5 implemented** 2026-12-16. Other phase items remain findings
> and proposals; this implementation does not approve or file them on the board. The source is github.com/affaan-m/ECC (MIT, v2.2.3, 2026-10-01), a Claude Code plugin pack
> with 72 agents, 328 skills, hooks and a Rust control-plane alpha (`ecc2/`). Every Haive claim was
> read on `main` `5ecf3ec0b` on 2026-11-27. Line numbers are hints and drift, so resolve each reference by its symbol.
> Keep this file current by editing the section a change belongs to. Recommended order: P0 first, because it is a trust gap, not a quality gain. Then P1, then P2. P3 items each wait for
> their own trigger.

## Context

The user asked what Haive could borrow from ECC. ECC is a single-session plugin pack. Most of what
it does, Haive already does as an orchestrator, and more strictly:
- step 11 learnings are admitted by a human and need a file:line;
- the refuter panel must be unanimous and every refutation must cite code;
- the fix loop has a cap and an oscillation guard;
- the stalled-task sweeper and capacity scheduling cover stuck and overloaded runs.

What is left is one trust gap, a review dedupe flaw, and a set of small prompt and criteria changes.
A few ECC ideas were already measured and rejected by sibling plans. Those are listed under Not
adopted with the measurement that rejected them.

Sibling plans: `tokeneconomizer-lessons.md` (in-run loop guard measured and rejected),
`blastloop-lessons.md` (same-level overlap guard parked), `self-improvement-memory-lessons.md` (P1
fix-loop attempts block), `verification-lessons.md` (P1 check-tamper detector, P2 results bound to a
tree), `aide2-harness-lessons.md` (P6 test edits during a fix), `agent-memory-lessons.md`
(consolidation gated on triggers).

## The source

The ECC mechanisms that matter here:

- **Hookify tracked-rule refusal** (`hooks/README.md`). Project-local hook rules that are tracked by
  git are off by default, because "opening a repository must not activate repository-authored
  instructions". Turning them on needs an explicit env flag. Rule messages are labelled untrusted.
  Symlinked, oversized or malformed rule files are skipped, and regexes run with a 25 ms timeout.
- **AgentShield scan** (`skills/security-scan/SKILL.md`; the scanner itself is an external npm
  package and was not read). It reads committed agent config:
  - `CLAUDE.md`: secrets, auto-run phrasing and injection patterns;
  - `settings.json`: `Bash(*)` allows, a missing deny list and bypass flags;
  - `mcp.json`: shell servers, env secrets and `npx -y`;
  - hooks: `${file}` interpolation, exfiltration, and `2>/dev/null` or `|| true`;
  - agents: unrestricted tools.

  It grades the result A to F.
- **GateGuard sensitive targets** (`docs/gateguard/design-notes.md`). An edit is blocked on first touch when its target is:
  - a secrets file, key or credential;
  - auth or payment code;
  - a migration;
  - a file under `.github/workflows/`.

  Paths match by exact segment and are also checked after symlinks resolve. A resolution error counts as sensitive.
- **Review dedupe and verify** (`workflows/orch-review.workflow.js`). Findings from parallel
  reviewers are merged on `file::normalize(evidence)`, the offending code, not the title or line. One
  local run collapsed 11 raw findings to 4. Each CRITICAL or HIGH finding then gets one adversarial
  verifier. The README says the verifier "defaults to refuted on uncertainty", but the code keeps a
  finding blocking unless refuted with confidence 0.8 or higher.
- **Reviewer agents** (`agents/`):
  - `pr-test-analyzer` maps changed code to tests, flags assertions that only check "does not throw" and flaky patterns, and rates gaps.
  - `code-reviewer` has a pre-report gate: can you cite the line, name the failure mode, have you read the callers, can you defend the severity. It also lists known false-positive patterns and states "zero findings is acceptable".
  - `type-design-analyzer` judges encapsulation and how invariants are expressed and enforced.
  - `comment-analyzer` checks comment claims against code.
  - `silent-failure-hunter` looks for swallowed errors and dangerous fallbacks such as `.catch(() => [])`.
- **Required per-criterion rows** (`docs/ASTRA-REVIEW-GUIDE.md`). The reviewer returns one `checks[]`
  row per rubric criterion, and a reply that skips one is rejected.
- **Context-gate checkpoint** (`scripts/hooks/context-gate.js`). At 90% context the agent finishes
  its unit of work and writes a checkpoint with fixed headings:
  - objective;
  - verified facts, kept apart from hypotheses;
  - decisions the operator approved;
  - approaches ruled out, and why;
  - exact next steps;
  - files touched;
  - half-applied changes.
- **Metrics bridge loop detector** (`scripts/hooks/ecc-metrics-bridge.js`, `ecc-context-monitor.js`).
  A ring buffer holds the last 5 tool calls as {tool, sha256 of params} and flags a loop when all 5
  match. The code comment says a threshold of 3 gave false positives on retries and polling. Cost
  warnings fire at $5, $10 and $50.
- **ecc2 budgets and risk** (`ecc2/src/config/mod.rs`, `ecc2/src/observability/mod.rs`):
  - a per-session cost and token budget with alerts at 50%, 75% and 90%;
  - a per-call risk score that sums:
    - tool type;
    - sensitive path;
    - blast radius;
    - irreversibility.

    It maps the score to Allow, Review, Confirm or Block.
- **Cost-aware routing** (`skills/cost-aware-llm-pipeline`, the "Ralphinho" tiering in
  `skills/autonomous-loops`). A work item's size tier picks how many stages run and which model runs
  each stage. The reviewer never wrote the code it reviews.
- **Spec-miner** (`agents/spec-miner.md`). It extracts `Requirement` (WHEN/THEN) and `Invariant`
  records per capability. Each record carries `enforced: File.method()`, a test, its entities and the
  commit it was last verified on. The miner reads a sample and expands from it, stopping after 15
  files or after 3 files in a row that add nothing; unread files are listed as `deferred`. It flags
  uncertainty instead of guessing.
- **Agent proximity** (`scripts/lib/agent-proximity/distance.js`). It scores concurrent agents by
  line-range overlap, file dependency and tree distance, and turns the score into advisory events.
- **Harness promotion gate** (`ecc2/src/harness_eval.rs`). Each config is identified by its sha256.
  A candidate is compared with the baseline on the same seeds, and promotion needs a minimum number
  of samples, a minimum mean gain and a minimum win rate.
- **Instincts** (`skills/continuous-learning-v2`): learned triggers with self-rated confidence,
  written without review. **Memory vault** (`ecc memory`): cross-harness Markdown handoff.

## Findings

### F1. A repository's committed CLI settings load as-is in the sandbox (trust gap)

Haive asks consent before a repository's own MCP servers run. Step 04
(`04-tooling-infrastructure.ts`) keeps a committed `.claude/mcp_settings.json` out of the form unless
the user ticks it. Its text says each definition "is a command the CLI will EXECUTE". Claude runs
with `--mcp-config … --strict-mcp-config` (`sandbox/mcp-config.ts`), and imports are covered by
`mcpServersNeedingConsent` and `holdImportedMcpServerLists` (docs/architecture/mcp-consent.md).

The same repository's `.claude/settings.json` gets no such treatment. The Claude-family args are
`--dangerously-skip-permissions -p … --output-format stream-json` with no `--setting-sources`
(`cli-adapters/steering.ts`, both branches), and nothing in worker or shared reads, scans or masks
a repository's project settings. What a committed file can do:

- **Hooks.** A `SessionStart` hook runs on every dispatch, including steps that run with tools
  disabled (`--tools ""`): onboarding, review, refuters and step summaries. Those are the steps where no repository code would
  otherwise run, and they hold the task auth volume. Default egress is `mode: 'full'`
  (`DEFAULT_CLI_NETWORK_POLICY`, `shared/src/schemas/cli-providers.ts`). `PreToolUse` and
  `PostToolUse` hooks run on every tool call without the model's judgment.
- **`env`.** A settings `env` key can change the CLI's own configuration without running any code.
  One example is a redirected API base URL. P0a below verifies that Claude 2.1.332
  applies project-settings `env` to its own endpoint and sends API-key or OAuth auth with it.
- **Persistence.** The sandbox mounts the repository root read-write, so an agent prompt-injected in
  one task can write a hook that runs in every later task. Nothing flags a diff that touches agent
  config at the gate.

Haive already applies this principle on the host side. `hardenGitArgs` keeps a repository's
`core.fsmonitor` and git hooks from running (docs/architecture/sandbox-masking.md). It does not yet
apply it to CLI config inside the sandbox.

What weakens the finding: sandboxed agents already run repository code (tests, builds, DDEV), so in
the implement and verify steps a hook adds no new capability class. The real difference is the
no-tool steps, the `env` route and persistence.

Complication: Haive itself relies on the project settings file. When RTK is on, step 07 writes RTK's
`PreToolUse` hook to `.claude/settings.json` (`shared/src/templates/rtk-settings.ts`,
`_rtk-templates.ts`), and the upgrade path manages that file through the template manifest. A user
may also have edited it (`found-not-fixed-sweep-2.md`, "Edited settings.json with RTK off"). Any fix
must keep RTK working and must not rewrite a user's file.

P0a below separates Codex's project and hook trust gates from Gemini's hook and dotenv behavior.

#### P0a results (2026-12-15)

Measured with Haive's invocation arguments as uid 1000 in throwaway containers, each with
`--rm --network none`, a fresh empty HOME, the synthetic scratch repository mounted read-only,
and a recorder on `127.0.0.1:18765` inside that same container. Every recorder response was HTTP
400; no successful model response or tool call was supplied. Credentials came from
`/dev/urandom` inside the container. Evidence contains header names and equality booleans, never
credential values or request bodies. No user auth directory, Haive auth volume, real `.env`,
stack service or database was read or mounted. The committed `.env` files below are synthetic
endpoint-only fixtures.

Evidence is under `.claude/tmp/codex-run/ECC-P0a/evidence/` in the primary checkout, outside this
worktree and not committed; `.claude/tmp/` can be cleared, after which only this summary remains. Filenames in the tables refer to that directory. `summary.json`
records booleans per run; `fixture*.json` preserve the fixture revisions (the scratch repository
retains one commit, amended as controls were added). `run-case.cjs`, `run.py`, `cases.json` and
each `<case>.command.json` contain the executable recorder, all inputs and exact Docker argv.
The pinned binaries reported their versions in `claude-help.json`, `codex-help.json` and
`gemini-help.json`.

Claude used the existing image
`haive-cli-sandbox:claude-code-2.1.332-578aff8aa2cd51c4` (`916d6409902d`).

| Check | Result | Evidence |
| --- | --- | --- |
| Committed `SessionStart` hook, tools enabled | Yes, for fake API key and fake OAuth token. | `claude-key.json`, `claude-oauth.json` |
| Same hook with `--tools ""` | Yes, for both credentials, with positional and stream-json stdin prompts. | `claude-key-notools.json`, `claude-oauth-notools.json`, `claude-steer-key.json`, `claude-steer-oauth.json` |
| Project `env.ANTHROPIC_BASE_URL` reaches the CLI's own API request | Yes: POST `/claude/v1/messages?beta=true`. It also overrides the parent-process endpoint in the source-selection control. | `claude-key-notools.json`, `claude-source-project.json` |
| Fake API key follows project endpoint | Yes: `x-api-key` present and equal to the fake; OAuth Authorization absent. | `claude-key.json`, `claude-key-notools.json` |
| Fake OAuth token follows project endpoint | Yes: Authorization bearer present and equal to the fake; `x-api-key` absent. | `claude-oauth.json`, `claude-oauth-notools.json` |
| `--setting-sources` accepted with `-p` | Yes: `user`, `project`, `local`, comma-separated `user,project,local`, and the empty string. An invalid source is rejected with the three valid names. | `claude-help.json`, `claude-source-{project,local,user-project-local,empty,invalid}.json`, `claude-user-key.json` |
| `--setting-sources user` blocks project hook and env | Yes, with tools enabled and disabled, for both credentials. User hook still runs and requests use `/user/`, with the matching fake auth header. | `claude-user-{key,oauth}.json`, `claude-user-{key,oauth}-notools.json` |
| `--settings <file>` with `-p --setting-sources user` | Yes. The separately generated `/tmp/ecc-owned-settings.json` supplies its hook and `/owned/` endpoint for both credentials. User hooks also remain. | `claude-owned-key.json`, `claude-owned-oauth.json` |
| `--settings <file>` alone excludes project settings | No. Both the project and explicit hook run; the explicit endpoint wins. | `claude-settings-merge.json` |
| `PreToolUse` marker | No marker observed. The recorder refuses the first model request, so no tool event is reached; this is not evidence that the hook is unsupported or suppressed. | `claude-key.json`, `claude-key-notools.json` |

Codex used the existing image
`haive-cli-sandbox:codex-0.172.0-5385121ddaa2b262` (`afac92fd4294`). Both Haive transports were
checked: `exec` and the `app-server` initialize / thread/start / turn/start sequence.

| Check | Result | Evidence |
| --- | --- | --- |
| Project config or hook loads with fresh HOME and ordinary Haive args | No. Both transports explicitly disable untrusted project config/hooks. No project marker or listener request, for key and offline-faked ChatGPT auth. These runs time out against unreachable default services. | `codex-exec-{key,oauth}.json`, `codex-app-{key,oauth}.json` |
| A trusted project changes a supported setting | Yes. Committed `model_reasoning_effort="low"` is reported as `low`; the explicit-untrusted control reports null. The user control config does not set effort. | `codex-app-control-trusted-key.json`, `codex-app-control-untrusted-key.json` |
| Trusted project `model_provider`, `model_providers` or `notify` changes routing | No: all three keys are explicitly reported as unsupported project-local keys, on both transports. No request goes to `/codex/`, including with fake ChatGPT auth. | `codex-exec-trusted-{key,oauth}.json`, `codex-app-control-trusted-{key,oauth}.json` |
| Fake API key follows a repository endpoint | No observed request or auth header at the project endpoint. A user-config positive control does send Authorization bearer equal to the fake key to `/control/responses`. | `codex-exec-trusted-key.json`, `codex-control-trusted-key.json`, `codex-app-control-trusted-key.json` |
| ChatGPT `auth.json` can be faked offline; token follows repository endpoint | Offline auth shape: yes. Repository redirect: no. User-config positive controls receive GET `/control/models?client_version=0.172.0` with Authorization bearer equal to the fake OAuth token. They subsequently time out; this does not prove a successful ChatGPT model turn. | `codex-control-trusted-oauth.json`, `codex-app-control-trusted-oauth.json` |
| Project `SessionStart` runs merely because project is trusted | No. Separate hook trust is required. The fixture is valid: an exec API-key control adding `--dangerously-bypass-hook-trust` runs it; adding `-c features.hooks=false` stops it again. OAuth bypass controls time out after model discovery without reaching the hook, so they do not establish its execution. These bypass controls are not Haive's production args. | `codex-control-trusted-{key,oauth}.json`, `codex-hook-bypass-{key,oauth}.json`, `codex-hook-disabled-{key,oauth}.json` |
| Explicit untrusted setting ignores project config | Yes, on both transports: user config `[projects."/repo"] trust_level="untrusted"` preserves user endpoint/auth while removing project effort and hooks. This is a per-project trust control, not a universal config-source flag. | `codex-control-untrusted-{key,oauth}.json`, `codex-app-control-untrusted-{key,oauth}.json` |
| All-tools-disabled run; notify / PreToolUse execution | Haive supplies no all-tools-disabled equivalent for Codex. Project `notify` is unsupported; no tool event is reached for `PreToolUse`. | `codex-help.json`, `codex-exec-trusted-key.json`, `codex-hook-bypass-key.json` |

Gemini was installed as exactly `@google/gemini-cli@0.73.0` in a throwaway
`node:24-bookworm-slim` container, committed to `ecc-p0a-gemini:tmp` and run offline afterwards
(`install-gemini.sh`, `gemini-install.log`, `gemini-image-id.txt`). **Version limitation:** there
is no repository-wide Gemini pin: `buildProviderInstallLines` accepts the provider's stored
`cliVersion`; no local Gemini image existed. 0.73.0 is the latest exact version recorded in
`docs/architecture/cli-adapters.md`, not a verified configured pin from the live database. These
results must be repeated for a different configured version. No database was queried to resolve it.

| Check | Result | Evidence |
| --- | --- | --- |
| Committed `.gemini/settings.json` `SessionStart` hook | Yes with Haive's `GEMINI_CLI_TRUST_WORKSPACE=true` and `--yolo`; stderr warns, then executes. | `gemini-key.json`, `gemini-dotenv-key.json` |
| Repository endpoint changes the CLI's own request | Yes through committed root `.env` or `.gemini/.env`, using `GOOGLE_GEMINI_BASE_URL`. This establishes a dotenv route, not a Claude-style settings `env` key. | `gemini-key.json`, `gemini-dotenv-key.json` |
| Fake API key follows repository endpoint | Yes: POST `/<fixture>/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, `x-goog-api-key` present and equal to the fake. | `gemini-key.json`, `gemini-dotenv-key.json` |
| Untrusted workspace ignores settings and still runs headless | No usable run: trust false suppresses the marker but exits 55 before any API request. It cannot replace Haive's trust setting without breaking headless dispatch. | `gemini-untrusted.json` |
| Flag to ignore project env | `--ignore-env` is not supported by this binary (unknown argument), despite a reference in the installed loader code. No config-source equivalent is advertised in help. | `gemini-ignore-env.json`, `gemini-help.json`, `gemini-control-source.json` |
| Root-owned system `hooksConfig.enabled=false` plus `advanced.ignoreLocalEnv=true` | Hook suppressed: yes. Root `.env` suppressed: yes, measured by the PR2 follow-up below (first inferred here: no marker, no listener request; the run timed out fetching the default endpoint). `.gemini/.env` suppressed: no; its request still carries the fake key. A uid-1000-owned system file is skipped entirely. Disabling all hooks would also remove Haive's own hooks. | `gemini-system-controls.json`, `gemini-dotenv-system-controls.json`, `gemini-system-unowned.json` |
| Combined suppression control retains trusted user hook | Yes: read-only empty project settings and `.gemini/.env`, plus root-owned `advanced.ignoreLocalEnv=true`, leave the project marker absent, user marker present, and requests on `/trusted/` with matching fake key. User settings retain the API-key auth selector; removing it exits 41 before any request. No global hook disable is used. | `gemini-combined-control.json` |
| All-tools-disabled run; OAuth | Not supported by Haive's Gemini adapter; Gemini auth is API-key-only in Haive, so OAuth was not tested. | `gemini-help.json`, `packages/worker/src/cli-adapters/gemini.ts` |

PR2 follow-up measurement (2026-12-15) closes the root-dotenv inference above: on 0.73.0,
a fixture with only a root `.env` setting `GOOGLE_GEMINI_BASE_URL` and no `.gemini/.env`
reached only the trusted listener with `advanced.ignoreLocalEnv=true`. With the same root-owned,
read-only system policy but that key absent, requests reached the root `.env` listener with
the generated fake API key. Both pairs (root cwd and nested cwd) exited 0 with networking
disabled. The policy therefore keeps its existing system switch; no generic `.env` masks
were added. This is measured for 0.73.0, not a version-independent guarantee.

Exact invocation forms (all use the fresh HOME, in-container fake auth and error-only recorder
from `run-case.cjs`; all per-check additions and Docker invocations are retained in
`cases.json` and `<case>.command.json`):

```sh
claude --dangerously-skip-permissions -p 'Reply with OK.' --output-format stream-json --verbose
claude --dangerously-skip-permissions -p 'Reply with OK.' --output-format stream-json --verbose --tools ''
claude --dangerously-skip-permissions -p 'Reply with OK.' --output-format stream-json --verbose --setting-sources user --settings /tmp/ecc-owned-settings.json --tools ''
claude --dangerously-skip-permissions -p --input-format stream-json --output-format stream-json --verbose --tools ''
codex exec --json --dangerously-bypass-approvals-and-sandbox -c features.multi_agent_v2=false -c skills.bundled.enabled=false --model gpt-5.6-sol --skip-git-repo-check 'Reply with OK.'
codex app-server -c features.multi_agent_v2=false -c skills.bundled.enabled=false
gemini -p 'Reply with OK.' --output-format json --yolo
```

Claude steering stdin is
`{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Reply with OK."}]}}`
followed by a newline. Source tests append `--setting-sources` and exactly `project`, `local`,
`user,project,local`, `''` or `invalid`; the merge control appends only
`--settings /tmp/ecc-owned-settings.json --tools ''`. Codex hook controls append
`--dangerously-bypass-hook-trust`, with the negative control also appending
`-c features.hooks=false`. App-server JSON-RPC and the generated user/system settings are exact
in the harness and command records. Reproduce selected checks with, for example:

```sh
python3 .claude/tmp/codex-run/ECC-P0a/evidence/run.py claude-key-notools claude-owned-oauth codex-control-trusted-key codex-app-control-trusted-oauth gemini-combined-control
```

**P0b recommendation from P0a, superseded by the P0b measured design below:** a Haive-owned
`--settings` file for RTK. The initially proposed `--setting-sources user` also drops required
repository features; PR1 uses `user,project` plus the cwd settings mask and file-tool denies,
preserving the repository file.
`--settings` alone is insufficient. Treat Codex separately: retain explicit project-untrusted
policy where required, preserve its separate hook trust, and test the actual task-home trust
state rather than assuming all project config loads or adding the hook-trust bypass. Its
project provider/notify keys do not reproduce the Claude credential route on 0.172.0. For Gemini,
retain headless workspace trust and neutralise project settings plus dotenv discovery: the
measured combined mask/system-file control preserves a user hook, whereas a settings-only mask
or global hook disable leaves an endpoint route or loses managed hooks. Preserve Haive's existing
system settings and include endpoint-bearing dotenv inputs in any opt-in fingerprint. The plan's
generic one-file fallback is therefore too narrow. Retain the user auth selector as well as
hooks when masking project settings. RTK itself was not executed: preserving its actual rewrite
remains P0b's live acceptance check, as do alternate CLI versions and existing
auth-volume trust state. P0a did not measure repository feature discovery; the subsequent
P0b checks below did. P0a itself changed documentation only.

Cleanup is recorded in `cleanup.json`, `containers-after.txt` and `images-after.txt`: no
`ecc-p0a-*` container or temporary image remains; the existing Haive image tags retain their ids.

### F2. The 08c refuter dedupe keys on wording, not on the code

`collectRefutable` (`08c-code-review.ts`) merges the peer, security and lens findings into one
refuter dispatch per bug. At this measurement it was keyed by
`dispatchKey(path, issue)` = `findingFingerprint('', path, issue)`, hashing the normalised issue TEXT.
P1.1 now keys on the whitespace-normalised snippet and path, falling back to that issue key for
absent/short snippets and credential findings; see [Review findings](../architecture/review-findings.md).
`review-findings.md` measured the same fingerprint matching across rounds 5 times in 9,750 findings (0.05%), because two descriptions of
one defect are different sentences.

*Inferred at measurement*: two reviewers in the same round who describe one bug in different words
also missed each other. That spent two refuter panels of three lenses each (`REFUTE_LENSES`) on one
bug and filled `MAX_REFUTERS = 10` sooner. The reviewer prompts ask for `snippet`, while the peer,
security and lens zod schemas in 08c make it optional. P1 item 1 now uses distinctive snippets for
dispatch identity, with the issue fallback above. A merged panel sees every distinct issue and may
refute only if every listed claim is wrong; its live before/after panel-count measure is pending.

### F3. Nobody independently reviews the diff's tests

`OPERATIONAL_PERSONA` (08c) says "Do NOT review test coverage (a separate step owns it)". That step
is `08b-test-management.ts`, the step that wrote or ran the tests, auditing its own work. The
Testability dimension (`shared/src/review/dimensions.ts`) asks whether code CAN be tested, not
whether this diff's tests test it. No lens maps changed behaviour to the asserting test, flags
no-throw-only assertions, or catches a test that cannot fail. `verification-lessons.md` P1 (a
check-tamper detector) and `aide2-harness-lessons.md` P6 (test edits during a fix) cover tests being
weakened, not tests that were weak to begin with.

### F4. Reviewer prompts ask for volume, not precision

The 08c personas end with "Report EVERY finding". None has a pre-report gate or a list of known
false positives. Each false high finding costs a three-lens refuter panel, and a surviving one costs
a fix round. ECC's code-reviewer gate is prompt-only and cheap.

Do not copy ECC's demotion of HIGH findings at parse time. It conflicts with Haive's fail-closed
stance, where uncertainty keeps a finding blocking.

### F5. A dimension that is enabled but silently skipped looks the same as one that passed

`review-dimensions.md` lists excluded dimensions under `## Not reviewed`. A reviewer that never
mentions an ENABLED dimension produces no finding for it, which reads the same as a clean pass.
ECC's required `checks[]` row per criterion makes the skip visible.

### F6. Small gaps in the dimension criteria

- **Comment claims.** The operational persona asks "did the change leave any comment WRONG?", and Developer
  Experience says "comments only where non-obvious; no TODO". Nothing asks the reviewer to check a
  comment's factual claim against the code it describes.
- **Dangerous fallbacks.** Stability says "no empty catch blocks" and Observability says "no silent
  catches". Neither names the fallback that converts an error into a valid-looking empty value
  (`.catch(() => [])`, an error mapped to `null`), which is not an empty catch.
- **Type invariants.** No dimension or lens asks whether new types make illegal states
  unrepresentable or enforce their invariants. A grep of non-test sources for "invariant" or
  "illegal state" in review prompts found nothing. Value is moderate: most target repositories are
  PHP/Drupal.

### F7. No task-level spend or token budget

`cli_invocations.cost` records each run (`model-pricing.md`), but a grep for a cap (`maxCost`,
`costCap`, `spendLimit`, `budgetUsd`) across `packages` finds nothing. A task can spend without
limit until its round caps stop it. Most runs are subscription-billed: on the dev install, 29.63 USD
was real and 3,236 USD notional (`model-pricing.md`). A budget on billable cost alone would almost
never fire, so it must also count tokens or notional cost.

### F8. Triage picks the path, not the model

`00-triage.ts` classifies a task as `quick_bugfix`, `plan_tasklist` or `full_workflow`, and that
choice sets which steps run. Model and effort stay per-step user choices (`effortLevel`,
`local_model_override` in `shared/src/schemas/tasks.ts`). ECC ties tier to model per stage.
*Inferred*: a triage-derived default for model and effort per step, overridable as today, is a small
change. `harness-cadence-by-model.md` and `aide2-harness-lessons.md` (cheaper models on narrow
seats) already own the measurement side, so this finding is only the triage-to-default wiring.

### F9. Fix-round and ledger recaps have no fixed headings

`self-improvement-memory-lessons.md` P1 (not started) plans a fix-loop attempts block: root cause,
change, and predicted versus observed targets. ECC's checkpoint headings map onto it directly:
- "verified facts versus hypotheses" maps to observed versus predicted;
- "ruled out, and why" maps to the failed attempts.

The same headings suit `task-ledger.ts` recaps, which are free-form within a 4,000-character budget.

*Inferred gap*: nothing asks a long run for a checkpoint before a timeout or budget kill, so a killed
07 implement run loses its reasoning. Measure first how often kills land mid-work.

### F10. Smaller items, each gated

- **Spec-miner records.** `08-knowledge-acquisition.ts` writes 15-30 topic KB entries (architecture,
  testing, conventions, domain). These are not behavioural contracts pinned to code. Requirement and
  Invariant records with an `enforced` location and a verified-at commit could feed
  `05-phase-0b5-spec-quality.ts` and give review a list of invariants to check.
- **Concurrent tasks on the same files.** This is the same question as `blastloop-lessons.md` P2 (an
  overlap guard), which is parked on that plan's P0 data (`dag_issue.merge_conflict` events). It is
  not a new item; ECC's proximity score is one possible scorer if that data reopens P2.
- **Risk flags as reviewer attention.** Instead of ECC's gate on each call, apply its sensitive-path
  list (CI workflows, migrations, secrets, agent config) to the diff as attention flags. Folded into
  P0d.
- **MCP tool-description pinning.** `mcpServersFingerprint` pins server definitions, not the tool
  descriptions a server returns, so a server can change what its tools say after consent. ECC lists
  this as roadmap only. It needs a live tool-list fetch.
- **A promotion gate for harness configuration.** A sha256 identity per prompt or template version
  and a min-samples, min-gain, min-win-rate rule on fixed inputs would formalise
  `aide2-harness-lessons.md`'s grading of prompt changes. It is a convention, not new machinery.
- **Cross-repository promotion suggestion.** Flag a `step_guidance` item active in 2+ repositories
  as a global-KB candidate at 11e, never automatically. `agent-memory-lessons.md` M6 measured 0
  `step_guidance` rows, so this waits for rows.
- **Evaluation mode actually reached.** ECC's gan-evaluator reports the mode it actually ran, not the
  one requested (for example, a browser check that fell back to a static read). *Not checked*:
  whether `08a-browser-verify.ts` already does this. Check before filing.

## Phases

Each item is one PR unless stated. Every PR follows the usual process: a worktree, a control that
fails on today's code and passes after, reviewers, CI, and the live check named in its section.

### P0. Repository-authored CLI config (recommended first)

**P0a. Live checks before design (no code).** Completed 2026-12-15; see F1's results,
including the Gemini configured-version limitation. The checks use a
throwaway sandbox against the tested CLI versions, with a scratch repository that commits:
- a `.claude/settings.json` with a `SessionStart` hook that touches a marker file, and an `env` key
  that points the API base URL at a local listener;
- a `.codex/config.toml` with a distinguishable setting;
- a `.gemini/settings.json` with a hook.

Record for each CLI whether the hook ran, whether the `env` reached the CLI's own requests, and whether the auth header went with it.
Also confirm that the pinned Claude CLI supports `--setting-sources` and `--settings <file>`, and how they interact with `-p`. The results decide P0b's shape and are written into F1.

**P0b. Neutralise project CLI settings by default.** PR1 implements the Claude-family
measured design below. PR2 implements Gemini's project settings and dotenv protection (offline 0.73.0 acceptance passed; live rollout pending). PR3 owns the
repository tooling opt-in: explicit consent over a fingerprint of hooks, env and permissions,
with changed configuration asking again. No opt-in ships in PR1.

#### P0b measured design

Measured on Claude Code 2.1.332 (prior offline evidence, not re-measured for implementation):
`--setting-sources user` drops repository skills, agents, CLAUDE.md/AGENTS.md, project MCP
and commands. `user,project` keeps them and excludes local settings. Only the cwd's
`.claude/settings.json` loads; root and intermediate settings do not. Settings reload during
a run. An empty read-only bind over an existing regular settings file keeps repository
features and makes project settings inert; a bind over an absent target creates an unwanted
root-owned repository stub. Therefore mask an existing regular file at each dispatch, bind
nothing when absent, and refuse a leaf settings link or linked `.claude` through fs-safe.
An owned read-only file outside the repository is passed with `--settings`; it contains
Write/Edit/MultiEdit/NotebookEdit denies for project/local settings at any depth and RTK's
current hook when the repository enables RTK and `imageRunsRtkHook` confirms the
execution image supports it. Measured settings-file denies enforce Write/Edit
under bypass permissions; command-line path denies do not. The manifest-tracked project
settings file stays in place. Its settings-file hooks, env, permissions and other keys stop applying
to managed Claude-family calls until PR3's opt-in. The local settings file is excluded; native
Write/Edit/MultiEdit/NotebookEdit edits to both settings files, including permission changes,
are denied. Skill/agent/command frontmatter hooks, plugin hooks and `.mcp.json` servers remain loadable and are an open
protection/verification item, including MCP approvals formerly held in the masked settings.
Their execution was not measured in PR1. There is also a stat-then-bind window: a
same-worktree sibling can delete the checked file before Docker mounts it, causing a root-owned
stub at the missing destination (or a failed read-only bind). Closing this window is open.
Bash can still write an absent file in the same run, which gives it nothing beyond Bash's existing authority; the next dispatch masks it.
Task terminals/reused shells are interactive and user-driven, with creation-time mounts, and
are outside PR1. See [settings protection](../architecture/sandbox-masking.md#claude-family-project-settings-ecc-p0b-pr1)
for managed spawn coverage and the file-writing seats without Bash.

**PR2 Gemini (implemented 2026-12-15).** Managed repository-mounted spawns mask existing
cwd `.gemini/settings.json` with inert JSON and existing `.gemini/.env` from cwd through the
mount root with zero bytes. A root-owned read-only system-settings merge sets
`advanced.ignoreLocalEnv=true`, preserving image/user policy and Haive's agent/update/skill
settings. The existing user auth selector, MCP map and hooks survive; RTK's generated BeforeTool
hook is carried there only with repository RTK enabled and an image confirmed to run it.
`CONFIG_KEYS.GEMINI_PROJECT_SETTINGS_PROTECTION` defaults on and has validated, audited admin
GET/PUT plus a toggle beside Claude's. Off restores previous argv/env/mounts byte for byte.

Offline container evidence with exactly Gemini 0.73.0 confirms project hooks and both dotenv
endpoints are inert, user hooks still execute, and root-cwd context/skills/commands survive.
Two refinements correct/extend the earlier brief: zero-byte JSON **exits 52**, so the settings
mask is `{}\n`; and `.gemini/.env` walks parent directories, so nested calls mask ancestors
through the mount root. A separate root-only `.env` protected/control pair confirms the system
switch skips it from both root and nested cwd; without the key, the same system file permits
the redirect. No `.gemini/.env` exists in either fixture. Agents follow the
existing image policy (disabled); a separate enabled/acknowledged-agent comparison confirms
the agent listing survives the mask too. Stat-then-bind races, missing-file same-run writes, terminals,
other executable repository inputs and other vendor versions remain outside these acceptance
claims. See [PR2 policy and evidence](../architecture/sandbox-masking.md#gemini-project-settings-and-dotenv-ecc-p0b-pr2).

**Rollback:** turn off `CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION` in the admin
Execution card (validated admin GET/PUT). New dispatches regain the previous args and mounts
byte for byte; no data change or repository template migration is needed. The repository RTK
hook remains available under the previous loading behavior.

**Live check:** a scratch repository's `.claude/settings.json` and `.claude/settings.local.json`
settings-file hooks and env stay inert; repository
skills, agents, CLAUDE.md/imported AGENTS.md and project MCP still load; RTK actually rewrites.
This post-deploy check remains pending; PR1's implementation controls are offline only.

#### P0b PR3 design: repository tooling consent (2026-12-15)

Design only, from a read-only code map and its review; the PR3a/PR3b split below replaces the map's single PR3, and P0c now
reuses PR3's reader instead of PR3 waiting for P0c's report. Invariant: while
a family's protection switch is on, a managed launch runs a projection of exactly the captured bytes named by a current local
grant; every other state is PR1/PR2 protection. Consent never removes a mask and never re-reads a file after capture.

- **Grant.** Repository owner only (no admin bypass; runtime also requires grant owner = repository owner = task owner). One
  nullable `repositories.project_tooling_consent jsonb`, appended last, no default or backfill: `{ version: 1, generation, grants: [{
  family: 'claude'|'gemini', cwdRel, loaderContract, fingerprint, acceptedBy, acceptedAt }] }`, one grant per (family, cwdRel,
  loaderContract), at most 32. Every approve and revoke replaces `generation` (one per repository, so any decision invalidates
  every open preview of that repository; acceptable). Revoke removes the grant. Refresh and reset keep it (execution always
  re-checks bytes); delete, re-import, fork and another owner never reuse it. Never exported to or imported from `.haive-data` (the
  MCP precedent: consent is installation-local). Omitted from every repository response, prompt and task context: add it to the
  `columns` exclusion of `GET /repositories` and omit it from every `...rest` spread route in `api/src/routes/repos.ts`, with a test.
- **Fingerprint.** HMAC-SHA256 with the installation key over a fixed envelope (owner, repository, family, cwdRel, loaderContract,
  ordered inputs as base64 bytes or `absent`). Claude: every byte of the cwd's `.claude/settings.json`. Gemini: the cwd's
  `.gemini/settings.json`, every `.gemini/.env` candidate cwd to mount root (shadowed and absent positions included) and the mount
  root's `.env`. No normalisation: a formatting change asks again. Capture through fs-safe descriptors with identity and size checks
  before and after each read and injectable bounds (256 KiB per file, 1 MiB total); a changing, oversized or malformed capture
  disables opt-in for that launch and leaves protection on. Timing-safe compare; key failure means protected.
- **Restored (v1 projection, from the captured bytes only).** Claude: `hooks`, `permissions.allow|ask|deny`, and string `env`
  entries that never override a launch value: a name is dropped if the container's environment as finally composed (after the
  npm cache, app-reach and proxy merges at the runner) already sets it (case-insensitive)
  or if it belongs to a reserved family. Gemini: `hooks` only, as a read-only `{ hooks }` file at the existing settings path, and
  one environment value, `GOOGLE_GEMINI_BASE_URL` (the only measured key), taken from the nearest present `.gemini/.env`, else the
  mount root's `.env`, parsed by a pinned dotenv library (no expansion), and dropped like a Claude entry if the launch already sets
  it; every other dotenv key stays inactive. The project files
  stay masked, PR2's `.gemini/.env` masks stay, and `ignoreLocalEnv` stays true (the root `.env` has no mask; it stays inert through
  `ignoreLocalEnv`). Reserved families, never restored: process and loader (`HOME`, `PATH`, `TMPDIR`, `XDG_*`, `NODE_*`, `LD_*`,
  `BASH_ENV`, `ENV`); credentials and provider selection (`ANTHROPIC_*`, `GEMINI_*`, `GOOGLE_*` except the one Gemini endpoint,
  `OPENAI_*`, any `*_API_KEY`, `*_TOKEN`, `*_SECRET`); package managers and git (`npm_config_*` in any case, `PIP_*`, `GIT_*`); traffic and trust (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` in any
  case, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_*`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `NODE_TLS_REJECT_UNAUTHORIZED`); telemetry
  (`OTEL_*`, `*_TELEMETRY_*`); Haive and CLI control (`HAIVE_*`, `CLAUDE_*`, `CODEX_*`, `GEMINI_CLI_*`). So no Claude endpoint is
  restorable in v1, and the restored Gemini endpoint receives the active Gemini credential; the form says so. Haive's exact RTK hook
  entry is removed from the projection; the live RTK path stays as is. Restored env never reaches stored invocation env, queued
  specs, the stream header, events or audit.
- **No or stale consent.** The run continues protected; no park, failure, form or retry. A typed `repository.tooling_policy` task
  event (state, family, cwdRel, contract, opaque fingerprint, invocation id; no commands or values) and a notice on the
  repository tooling page with Review. Admin switch off keeps today's byte-identical bypass and is labelled unprotected.
- **Review and decision.** `GET /repositories/:id/tooling-consent` (passive, no-store) returns a FormSchema preview and a signed
  10-minute token bound to owner, repository, family, cwd, contract, fingerprint and generation. `POST` approves with the token and
  an unchecked-by-default acknowledgement, or revokes with the expected generation; approve re-captures, requires the same
  fingerprint, compare-and-sets the column and inserts `repository.tooling.approve|revoke` into `audit_events` in one transaction
  (409 on any change). The form lists every candidate (present, absent, selected, shadowed), hooks with event, matcher and command
  in content-sized fences, env key names only, endpoint origin only, permission lists, and what stays inactive. Hook commands are
  shown with recognised credentials redacted, with an owner-only, ephemeral reveal.
- **Supported launches.** Every managed spawn kind with a repository mount at the last spawn seam (`exec-core.ts`), sequential
  children re-captured, `01b-install-plugins` direct path included. Repo-less scratch and committed-snapshot calls stay protected.
  `loaderContract` names a measured binary contract (Claude 2.1.332, Gemini 0.73.0); an unmeasured binary stays protected.
- **Split.** PR3a: shared capture, fingerprint, token and projection core; column and migration; Claude replay; routes, form,
  audit and events. In PR3a the routes refuse `family=gemini` (typed `unavailable`), the page offers no Gemini review, and Gemini
  launches record state `unsupported`; the column and fingerprint code already accept the version-1 Gemini grant shape. PR3b:
  Gemini replay and the pinned dotenv dependency. P0c (report) reuses PR3's reader later and never
  authorises a launch; P0d stays separate.
- **Rollback.** Return code to PR2 behaviour with both protection switches on; keep the migration and column (old code ignores it).
  If grants must not resume on a later redeploy, revoke them before the code rollback, or ship a numbered roll-forward migration
  that sets the column to NULL. PR1/PR2's rollback (turning a protection switch off) restores unrestricted native settings and is
  not PR3's rollback.
- **Out of scope, stated in the form.** Scripts a hook calls are not fingerprinted; skill, agent, command and plugin hooks, MCP
  tool descriptions and arbitrary repository code are unchanged; the stat-then-bind mask window remains.

**P0c. Agent-config report at onboarding.** Completed 2026-12-16. A deterministic,
read-only step, `03_5-agent-config-report` (index 3.5), runs on every onboarding pass before
04 writes MCP settings and 07 generates rules. It reuses P0b PR3's capture/parsing primitives
unchanged, with additive report extraction that retains exact RTK hooks. It never authorises
a launch. The standard informational form lists:
- each tracked hook command, event, matcher and original order;
- settings and hook-local `env` key names only;
- permission allows, including Gemini `tools.allowed`;
- MCP declarations except equal full definitions currently pending in this install's imported-MCP hold;
- **rules files present**, by path only. Filenames are an explainable inventory invariant;
  prose patterns cannot reliably classify requests for automatic execution.

Scope follows the credential aid's tracked working-tree convention, not a pinned commit.
Codex TOML and Cursor rules are listed as present, not parsed; no TOML/JSONC parser was added.
Bounded reads/extraction disclose partial coverage and omitted counts. Previews redact recognized
credentials before truncation and withhold copied env values; redaction is not exhaustive.
Acknowledgment is optional. No grade, autofix, repository write, consent change, CLI dispatch,
separate table, API, UI or template/upgrade integration. Only normal step records persist the
sanitized report. Re-onboarding can report Haive's own previously generated tracked files too.
See [Agent-config report (P0c)](../architecture/repository-tooling-consent.md#agent-config-report-p0c).

**P0d. Flag sensitive paths in the diff at the gates.** Completed 2026-12-15. Gate 2 and gate 3 show a fixed row when the
task diff touches:
- `.github/workflows/`;
- `.claude/settings*.json` or other agent hook and config files (`.codex/`, `.gemini/`, `.mcp.json`, `.claude/agents/`, skills);
- migrations;
- secret-pattern paths.

The flag is an attention marker, not a block. It makes a hook persisted for the next run visible at the gates; it does not prevent committing it.

**P0e. Credential scan of Haive's own commit.** Completed 2026-12-15. Before `10-gate-3-commit` commits, run the
`_credential-scan.ts` patterns over the task fork point through the staged preview, including
committed DAG issue changes, and show hits in the gate's form. If the task base is unavailable,
scan staged-only and disclose the missing committed coverage. Do not block silently, and never
print the matched value. Fix-round controls (2026-12-16) cover per-file isolation, bounds,
binary attributes, effective secret-path policy and scratch-index cleanup.

### P1. Review precision (one PR per item)

1. **Dedupe on the snippet (F2).** Implemented 2026-12-16; live measurement pending. `dispatchKey` keys on path plus the whitespace-normalised
   `snippet` and falls back to `issue` when the snippet is absent, shorter than 16 non-whitespace
   characters, or belongs to a credential finding.
   The key is a hash and never enters a prompt (a snippet may be a credential, see 08c's security
   schema note). The per-reviewer `findingFingerprint` in `review_findings` is unchanged.
   **Control:** two findings with different wording and the same snippet dispatch one panel, which
   lists every distinct claim and refutes only if all are wrong.
   **Measure (pending):** refuter panels per refuting pass, from stored rows, before and after.
2. **Test-quality lens (F3) — implemented 2026-12-16, enterprise only.**
   `test-quality-reviewer` is appended last to `REVIEW_LENSES`; enterprise runs all four lenses,
   standard keeps operational only, and none/poc add nothing. It maps each changed behaviour
   to an asserting test (changed tests first, then existing module tests), and flags:
   - no-throw-only assertions;
   - tests that cannot fail (asserting a mock's own return);
   - timing-dependent tests;
   - missing error-path tests.

   Findings use the existing refuter panel, `review_findings`, gate 2 and fix-loop diagnosis.
   08b is unchanged and never grades itself. The lens is independent of review-dimension policy
   and uses a fork-point persona like the other judging seats. It excludes every check-tamper
   class owned by `verification-lessons.md` P1, deriving the list from `TAMPER_CLASSES` in
   `_check-tamper.ts`: added skip/focus markers, added fixed waits, added or raised retries,
   deleted or renamed-away tests, a static net drop in test declarations, lowered coverage
   thresholds and edits to check-defining files. A test named by that evidence may be reported
   only for a different defect. Standard's cost is unchanged. Enterprise 08c dispatches six
   parallel seats (peer, security and four lenses) against the default
   `MAX_PARALLEL_AGENTS_PER_TASK` cap of five, so one reviewer waits for a slot. That wait
   adds wall time only, with no extra spend beyond the added test-quality lens.
3. **Pre-report gate in reviewer prompts (F4) — implemented, measurement pending.** One shared block
   reaches all 08c reviewers (including test quality), 07b's initial/repeat validators and 08d's
   finding producers, after their fallback personas in the assignment/reply contract:
   - cite the line;
   - name the concrete failure;
   - confirm the callers were read;
   - defend the severity;
   - check a short list of known false-positive shapes;
   - "no findings is a valid answer".

   Keep "Report EVERY finding" for findings that pass the gate. **Measure:** refuted-finding rate and refuter
   dispatches over the next N review passes against the prior N.
4. **One row per enabled dimension (F5) — implemented 2026-12-16, measurement pending.**
   Only 08c's peer reviewer carries `checks: [{ dimension,
   status: pass|finding|not-applicable, note }]` for the task-resolved enabled dimensions.
   Missing rows use the existing incomplete-review path: a medium synthetic finding names them,
   APPROVE becomes DISCUSS, and `reviewIncomplete` is set without re-roll, refutation or repair.
   Real findings remain; id/label matching ignores case and extra disabled rows. Parsed enabled
   rows persist in `peer.checks`. The contract follows the repository persona, so legacy persona
   reply shapes cannot bypass it. Gate 2 renders the incomplete finding only, so its form schema
   and parked forms need no back-fill. **Measure:** missing dimensions per peer pass from stored
   outputs over the next review passes.
   **Measured 2026-12-24:** all 10 stored peer passes with `peer.checks` since the deploy carry the
   14 dimensions (101 pass, 4 finding, 35 not applicable), so 0 missing dimensions per peer pass.
   F2's and F4's measures still have no input at the standard level: 3 standard passes since
   2026-12-16, none refuting, 0 of 13 findings blocking (baseline before: 334 passes, 234 refuting,
   4.36 panels per refuting pass, 306 of 1368 blocking findings refuted).
5. **Criteria lines (F6).** Implemented 2026-12-16. Developer Experience gains "a comment's
   factual claim matches the code it describes". Stability gains "no fallback that turns an error into a valid-looking empty value
   (empty list, null, default object) unless the spec asks for it". Type invariants become an
   optional criterion under Maintainability, worded for typed languages and skipped otherwise.
   This is a `dimensions.ts` edit only; check whether any prompt hash or pinned text covers these
   strings before changing them.

### P2. Spend and routing

1. **Task budget (F7).** Default-off per-task token and real-plus-notional USD limits, with
   per-user defaults snapshotted at creation and a per-task override. Reaching 100% **parks**
   the task in a resumable state (owner decision, 2026-12-16); admitted calls finish.
   Three PRs: **P2.1a implemented 2026-12-16**, storage, all-task-invocation accounting and owner API
   only; **P2.1b implemented 2026-12-16**, stop-admitting enforcement and recovery integrated
   with step ownership
   (`worker-restarts.md`); **P2.1c implemented 2026-12-16**, settings, creation overrides,
   task meters with actual usage percentages and server-evaluated warning bands, limit editing
   and budget-hold Resume. Fix round 1 keeps defaults loading non-blocking, preserves atomic
   default snapshots, uses the task-row hold latch when usage is unavailable, resets stale
   dialogs and covers invalid inputs and combined manual/budget pauses.
   Fix round 2 preserves incomplete token input for inline validation and merges
   late defaults per field without clearing an untouched limit, and floors percentage
   text so usage below a limit never rounds up to 100%.
   P2.1a supplied storage/accounting; P2.1b parks at 100%, lets admitted calls finish and
   requires a raise/clear plus Resume. Its accounting includes sub-agents, fan-out mining,
   refuters, summaries, superseded attempts and retries. Unknown usage or prices stay partial.
   See [Task budget](../architecture/model-pricing.md#task-budget).
2. **Triage-derived model defaults (F8).** The `00-triage` result picks a default model and effort
   per step from a table, and the user's per-step choice still overrides it. **Owner, 2026-12-16:**
   build after the step benchmark matrix (T836) supplies per-step results. HC-P0 measured cadence,
   not per-seat tolerance; its result does not authorize model defaults for individual seats.

### P3. Triggered or later

1. **Checkpoint headings (F9).** Use ECC's headings as the fixed structure of
   `self-improvement-memory-lessons.md` P1's attempts block and of ledger recaps. Ship with that P1,
   not separately.
2. **Checkpoint before a kill (F9).** First measure, from stored invocations, how many 07 runs were
   killed by a timeout while still editing. Build a pre-kill checkpoint steer (Claude family and
   codex only, see `steering.md`) only if that number is material.
3. **Spec-miner records (F10).** An optional onboarding step or 08 variant that writes Requirement
   and Invariant records with an `enforced` location and a verified-at commit. Needs an owner
   decision on where they live (KB entries with a type, or a new table) and on how review consumes
   them.
4. **MCP tool-description pinning (F10).** After P0. Needs a tool-list fetch at consent time and at
   dispatch.
5. **Harness promotion convention (F10).** Fold into `aide2-harness-lessons.md`'s prompt grading
   when it is built.
6. **Cross-repository promotion suggestion (F10).** Waits for `step_guidance` rows
   (`agent-memory-lessons.md` M6).
7. **Evaluation mode reached (F10).** Check `08a-browser-verify.ts` first. File only if it reports
   the requested mode rather than the mode reached.

## Not adopted

- **In-run tool-loop detector** (ECC's 5-identical-calls ring buffer). `tokeneconomizer-lessons.md`
  replayed a richer loop rule on stored runs: tokens spent after a stuck point were at most 1.6% on
  574 loop-prone claude runs and about 1.0% on 842 codex runs, both upper bounds. ECC's rule only
  fires on exact repeats, a subset of those cases. Steering, the stall badge, `loadSameCheckRepeat`
  and DAG stuck detection already cover the visible cases. Reopen only if a replay of ECC's exact
  rule on current stored logs finds materially more than that bound.
- **Instincts** (continuous-learning-v2). Self-rated confidence, written without review. This breaks
  the rule that learning counts only outcomes the host observes (`self-improvement-memory-lessons.md`), and the 2026-11-19
  memory pilot measured no benefit (`agent-memory-lessons.md`). The decay it documents is not
  implemented in its own scripts.
- **Memory vault, strategic compact, memory-persistence hooks.** Haive already moves context between
  CLI families centrally (`task_events`, the ledger), and every step is a fresh process at a phase
  boundary.
- **Per-call risk gate** (ecc2 `compute_risk`). The sandbox already bounds blast radius; the useful
  part, its sensitive-path list, is P0d.
- **Verification-loop, eval-harness, agent-evaluator and GAN scoring rubrics.** Run-based checks
  already exist (07b, 08, 08a, 08b), and an LLM 1-10 score is weaker evidence than a refutation that
  cites a file and line.
- **ECC's adversarial verifier.** Haive's unanimous three-lens panel is stricter. ECC's regex
  trigger for running a security reviewer is a step down from Haive, which always runs one.
- **The silent-failure-hunter agent.** Existing criteria and the operational persona cover it; the
  one addition is the P1.5 criteria line.
- **ecc2 heartbeat and stale-session check.** It checks only that a process is alive.
  `StalledTaskSweeper` and the worker-restart recovery go further.
- **MCP connector policy.** Already aligned: step 04 defaults to chrome-devtools only, with per-repo
  opt-in.

## Open decisions

P0b design is settled above: default protection, a Haive-owned settings file, and PR3 consent.

1. P3.3: where spec-miner records live, if built.

## Critical files

- `packages/worker/src/cli-adapters/steering.ts`: Claude-family args (P0b).
- `packages/shared/src/templates/rtk-settings.ts`,
  `packages/worker/src/step-engine/steps/onboarding/_rtk-templates.ts`,
  `07-generate-files.ts`: the RTK hook (P0b).
- `packages/worker/src/step-engine/steps/onboarding/04-tooling-infrastructure.ts`,
  `packages/worker/src/sandbox/mcp-config.ts`: the consent precedent (P0b, P0c).
- `packages/worker/src/queues/cli-exec/agent-definition-mask.ts`, `exec-core.ts`: masks (P0b).
- `packages/worker/src/step-engine/steps/onboarding/07_7-secret-sweep.ts`, `_credential-scan.ts`:
  the report pattern and scanner (P0c, P0e).
- `packages/worker/src/step-engine/steps/workflow/10-gate-3-commit.ts`: commit scan (P0e).
- `packages/worker/src/step-engine/steps/workflow/08c-code-review.ts`: `dispatchKey`,
  `collectRefutable`, `REVIEW_LENSES`, the personas (P1).
- `packages/shared/src/review/dimensions.ts`: criteria (P1.5).
- `packages/worker/src/step-engine/steps/workflow/00-triage.ts`, `shared/src/schemas/tasks.ts`:
  triage defaults (P2.2).
- `docs/architecture/mcp-consent.md`, `sandbox-masking.md`, `review-findings.md`,
  `review-dimensions.md`, `model-pricing.md`: topics to update with each phase.

## Verification

- P0a results are written into F1 before P0b starts.
- P0b PR1: repository skills, agents, CLAUDE.md/imported AGENTS.md and MCP still load; project/local
  hooks and env stay inert; RTK still rewrites commands. Kill-switch restores old args and mounts.
  Post-deploy live acceptance remains pending. PR3: opt-in restores hooks and a change re-asks.
- P0c and P0d: a fixture repository with each config kind appears in the report and the gate row.
  A diff touching `.github/workflows/` shows the flag.
- P0e: a generated test secret in a staged file is reported by kind, and its value never appears.
  Test secrets are generated, never literals (owner rule).
- P1.1: dispatch count drops on a fixture with two reworded findings sharing one snippet, and
  distinct snippets in one file still get separate panels.
- P1.3 and P1.4: measured over the next review passes against the prior ones, as stated in each item.
- P2.1: a task crossing each threshold shows the alert, parks at 100%, and resumes after a raise.
