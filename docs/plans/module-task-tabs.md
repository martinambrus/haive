# Module task-page tabs; translator Translations tab (T829)

> **Shipped** 2026-12-15: #1446 (`6e145133b`) and module #39 (`330ef2c`). Leftovers on board T833. The status below is
> as written.
>
> Status: approved 2026-12-15 (owner: "Build it next"). PR1 (host slot) in progress.
> Evidence: Codex read-only design map `.claude/tmp/codex-run/T829/design/design.md` (host 8c98cc8b2, translator 70d863b, file:line throughout).

## Context

The owner opened their finished translator task (`/tasks/ae8fb29c…`) and expected a top tab with the translations to download. T826
added only a Render-form note and a "Translations" menu entry, and the note does not reach tasks rendered before it (the stored form
is frozen). The task page tabs (Steps, Integrations, CLIs, Editor, Terminal, Activity, Attachments) are hard-coded in
`packages/web/src/app/(app)/tasks/[id]/page.tsx` ~:2264, and a module can contribute only pages and dashboard widgets
(`packages/web-kit/src/host.ts` ~:22-35). Outcome: a module can add a tab to the task page of its own task types, and translator
tasks show a Translations tab listing that task's rendered files with Download, old tasks included.

## Approach

### PR1, host: module task-tab slot (no translator code)

1. **Manifest** (`packages/shared/src/modularity/manifest.ts` ~:353): optional `taskTabs: [{ id, label, component, taskTypes }]`.
   `component` is a key into the module's browser export map, never a path; `taskTypes` lists this manifest's own local seed slugs.
   Validate strict keys, bounded labels and ids, unique ids, and that every selector is one of the module's own `taskTypes`.
2. **API** (`packages/api/src/modules/loader.ts` ~:248, the `/modules` list): return `taskTabs` with selectors expanded through
   `moduleTaskTypeSlug` (`packages/shared/src/modularity/contracts.ts` ~:50). A viewer with `compiledWeb: false` gets none.
   Deactivated/missing modules are already omitted. An older API without the field means no tabs.
3. **web-kit** (`host.ts`): `ModuleTaskTabProps = { moduleId, taskId, api, MarkdownView }` and the web-export shape (default page map
   plus optional named `taskTabs` component map). Modules keep the host's single `api` client.
4. **Codegen** (`scripts/gen-modules.mjs` ~:321-365): a new `generated/module-task-tabs.ts` of lazy loaders
   (`() => import('<pkg>/web')`) for modules that export `./web`. Pages and dashboard output unchanged; channel classification stays
   `parts: ['web']`.
5. **Task page**: a pure `moduleTaskTabs(task, modules)` helper decides eligibility: loaded task with `task.id === route id`, module
   listed with `compiledWeb === true`, a loader present, exact `task.type` match, and `moduleIdOfTaskTypeSlug(task.type) === moduleId`.
   Eligible tabs are appended to the strip as `module:<id>:<tab>` beside the core tab union; only the selected panel mounts, keyed by
   task/module/tab, inside a host error boundary with Suspense and a Retry that resets the loader. A tab that stops being eligible
   falls back to Steps. Completed and failed tasks keep the tab (no worktree needed).
6. **Docs**: `docs/architecture/modules.md` (declaration, export, props, visibility, boundary, rebuild rule); a line in
   `task-types.md`.

Deliberately not built (simplicity): no periodic or on-focus module-list refresh (existing module pages have none; the module's own
routes refuse a deactivated module, so a stale tab shows its error state); no new web-part category, URL or storage scheme for tabs.

### PR2, translator module: Translations tab

1. `src/manifest.ts`: `taskTabs: [{ id: 'translations', label: 'Translations', component: 'translations', taskTypes: ['translate'] }]`.
   The deploy carries the owner's uncommitted `selectable: true` line as before (save the diff, checkout, pull, re-apply).
2. `src/web/index.ts`: named `taskTabs` export mapping `translations` to a new `TranslatorTaskTab`.
3. `src/web/api.ts`: `taskArtifactsPath(taskId)` and `parseTaskArtifacts(raw, taskId)`, which reuse the existing list-row validator
   (the per-task route `GET /tasks/:taskId/artifacts`, `src/routes.ts` ~:55, has no taskId/title/cursor; assign the supplied taskId
   after the raw fields).
4. Extract the file list and download handling from `src/web/translator-page.tsx` (one download at a time, cancel, classified errors,
   object-URL cleanup) into a shared component used by both the page and the tab. Downloads go through the existing `fetchVerified`,
   `ObjectUrls`, `safeFilename`, `partFilename` (`src/web/download.ts`) unchanged.
5. The tab shows filenames, sizes, created time (UTC-stable) and Download, with loading/empty/error/Retry states. It shows no prose,
   so the module's MarkdownView ban stays. It ignores late results after a task switch or unmount. The route returns the newest 50
   artifacts; the tab says so when 50 come back.
6. CHANGELOG and README; a host-floor test that the host keeps `taskTabs` (like `test/provider-host-floor.test.ts`), pinning CI to a
   host commit that contains PR1.

## Order, deploy, rollback

- PR1 merges and deploys first (`pnpm docker libs` rebuilds shared, web-kit and modules; web picks up the generated registry; check
  the loaded browser code). PR2 merges after, with the manifest carry, then `pnpm docker libs`.
- Rollback: revert PR2 (the tab disappears; artifacts and tasks untouched) and/or PR1 (the slot disappears). The top-level manifest
  schema strips unknown keys (`moduleManifestSchema` is a non-strict `z.object`, ~:353), so a host without PR1 boots a module that
  still declares `taskTabs` and shows no tab; the two reverts are independent. No migration in either PR.

## Execution

`/codex-sonnet`: Codex at high effort builds each PR in its own worktree (host: `.claude/worktrees/T829-host`; module:
`git -C external-modules/translator worktree add`). Fresh Sonnet review: PR1 at xhigh (cross-package contract, visibility and
compatibility), PR2 at high. Build plus at most two fix rounds each. Host PR through `prwait.sh` + `ciwait.sh`; module PR through
`prwait-repo.sh`. Never format-write the module. Board T829; page item T829.

## Verification

- PR1 controls that fail on main and pass after: manifest accepts/refuses the shapes above and keeps `taskTabs`; `/modules` returns
  expanded tabs for an admin/owner and none for `compiledWeb: false`, a deactivated or a missing module; codegen fixtures (local and
  registry modules, default-only export, deterministic output); jsdom task-page tests with a synthetic module: its own task type shows
  the tab with exact `taskId`/`api` props, other and builtin types show none, a task A-to-B switch never mounts A's panel, a missing
  export or a throwing component shows the contained failure and Retry, nothing mounts or fetches before the tab is selected.
- PR2 controls: synthetic pre-T826 (manifest v1) and current artifacts list correctly; empty and refused lists; task switch;
  Download goes through the verified path and refuses a tampered part; the existing root page tests stay green; owner 200 and
  outsider 404 on the per-task route unchanged.
- Full host suite once at the end of PR1 (feature end); module unit + DB suites on a throwaway database; `check:host`.
- Live (browser, after both deploys): `/tasks/ae8fb29c-3bf7-4ba6-9b0a-5f8efb984f99` shows Translations, lists the rendered files,
  Download completes (file size and hash checked, the translation body not read); a non-translator task shows no Translations tab.
