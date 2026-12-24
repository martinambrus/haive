import { auditRepositorySettings, logAuditEvent, type AuditEvent } from '../../../audit.js';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { markProjectStateDirty } from '@haive/shared/project-state-outbox';
import type { FormSchema, TreeNode } from '@haive/shared';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { resolveConfirmedProject, loadPreviousStepOutput } from './_helpers.js';
import { buildFullExtensionSet, type ExtensionInfo } from './_extension-registry.js';
import { buildScopeTree } from '@haive/shared/scope-tree';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import {
  stripManagedKnowledgeGlobs,
  tagManagedKnowledgeNodes,
  trimGlobSlashes,
} from '@haive/shared/knowledge-paths';
import {
  agentToolingDirsInTree,
  computeSeedExcludeGlobs,
  HAIVE_STATE_DIRS,
} from './_scope-seed.js';
import {
  collectAllPaths,
  collectDefaults,
  collectDenyFrontier,
  loadRepoScopeExcludeGlobs,
  readComposerJson,
  readGitignore,
  resolveRepositoryId,
  sumFileCount,
} from './_scope.js';

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export interface RagSourceSelectionDetect {
  framework: string | null;
  tree: TreeNode[];
  /** Directories pre-unticked in the picker (the default RAG deny list). */
  defaultExcludeGlobs: string[];
  extensionSet: string[];
  totalCodeFiles: number;
}

export interface RagSourceSelectionApply {
  /** The RAG deny list (exclusion frontier) persisted to
   *  repositories.scope_exclude_globs — the repo-level global RAG scope. */
  excludeGlobs: string[];
  includedDirCount: number;
  extensionSet: string[];
  /** Legacy allow-list, retired — emitted empty so 10-rag-populate's optional
   *  dir-filter stays inert (RAG scope is the deny list now). */
  selectedDirs: string[];
}

/* ------------------------------------------------------------------ */
/* Step definition                                                     */
/* ------------------------------------------------------------------ */

export async function detectRagSourceSelection(
  ctx: StepContext,
  options: {
    framework?: string | null;
    frameworkBase?: string;
    extensionSet?: readonly string[];
    workspace?: { anchor: string; prefix: string };
  } = {},
): Promise<RagSourceSelectionDetect> {
  const workspace = options.workspace ?? workspaceAnchor(ctx.repoPath);
  const scanRoot = await lstatNoFollow(workspace.anchor, workspace.prefix, { strict: true });
  if (scanRoot?.kind !== 'directory') throw new Error('RAG scope scan requires a real directory');
  await ctx.emitProgress('Loading project metadata...');
  const framework =
    options.framework !== undefined
      ? options.framework
      : (await resolveConfirmedProject(ctx.db, ctx.taskId)).framework;

  await ctx.emitProgress('Loading extension data...');
  const rgPrev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01_5-ripgrep-config');
  const rgOutput = rgPrev?.output as { extensions?: ExtensionInfo[] } | null;
  const extensionSet = options.extensionSet
    ? new Set(options.extensionSet)
    : buildFullExtensionSet(rgOutput?.extensions ?? []);

  await ctx.emitProgress('Scanning directories...');
  const tree = tagManagedKnowledgeNodes(
    await buildScopeTree(workspace.anchor, {
      rootRel: workspace.prefix,
      ...(extensionSet.size > 0 ? { extensions: extensionSet } : {}),
    }),
  );

  // Default the RAG deny list to (in order): the repo's stored RAG scope
  // (re-onboard / repo-settings memory), else THIS run's mining pick (06_7),
  // else the deterministic framework seed. `null` from the raw repo read means
  // "never set" (fall through); `[]` means "index everything" (respected).
  const repoRaw = await loadRepoScopeExcludeGlobs(ctx.db, ctx.taskId);
  const miningPrev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '06_7-scope-selection');
  const miningExclude = (miningPrev?.output as { excludeGlobs?: string[] } | null)?.excludeGlobs;
  const treePaths = collectAllPaths(tree);
  // Keep root metadata (e.g. a Drupal site's root Composer manifest) and also
  // read the detected app's metadata. Every path is relative to its own file,
  // while IO stays anchored at the repository root with the worktree prefix.
  const metadataBases = [...new Set(['', trimGlobSlashes(options.frameworkBase ?? '')])];
  const seeds = await Promise.all(
    metadataBases.map(async (metadataBase) => {
      const prefix = `${workspace.prefix}${metadataBase ? `${metadataBase}/` : ''}`;
      const [composer, gitignore] = await Promise.all([
        readComposerJson(workspace.anchor, prefix),
        readGitignore(workspace.anchor, prefix),
      ]);
      return computeSeedExcludeGlobs({
        composer,
        gitignore,
        metadataBase,
        framework,
        frameworkBase: options.frameworkBase,
        treePaths,
      });
    }),
  );
  const seedExclude = [...new Set(seeds.flat())].sort();
  // The AI-agent tooling dirs are unioned onto the INHERITED default. The
  // mining pick answers a different question ("what should the agents read"),
  // and one made before those dirs were seeded carries them as included — so
  // inheriting it verbatim re-ticks `.claude`/`.codex`/... here. A no-op on the
  // seed branch, which already contains them. Deliberately NOT applied to
  // `repoRaw`: that IS a saved answer to THIS question, and overriding it would
  // undo a deliberate re-tick on every re-onboarding.
  const agentDirs = agentToolingDirsInTree(treePaths);
  const inherited = repoRaw ?? [
    ...(Array.isArray(miningExclude) ? miningExclude : seedExclude),
    ...agentDirs,
  ];
  // Haive's state folders join even a saved scope: RAG never indexes `.haive-data`, so a tick
  // there chose nothing.
  const stateDirs = HAIVE_STATE_DIRS.filter((dir) => treePaths.includes(dir));
  const defaultExcludeGlobs = [...new Set([...inherited, ...stateDirs])];

  const totalCodeFiles = sumFileCount(tree);
  await ctx.emitProgress(
    `Found ${totalCodeFiles} code files across ${treePaths.length} directories.`,
  );
  ctx.logger.info(
    { framework, totalCodeFiles, defaultExcludeCount: defaultExcludeGlobs.length },
    'rag-source-selection detect complete',
  );

  return {
    framework,
    tree,
    defaultExcludeGlobs,
    extensionSet: [...extensionSet],
    totalCodeFiles,
  };
}

export const ragSourceSelectionStep: StepDefinition<
  RagSourceSelectionDetect,
  RagSourceSelectionApply
> = {
  metadata: {
    id: '09_7-rag-source-selection',
    workflowType: 'onboarding',
    // Right before 10-rag-populate (14): choose what RAG indexes for this repo.
    index: 13,
    title: 'RAG index scope',
    description:
      "Pick which directories are indexed into RAG (cross-task semantic search) for this repository. Built-in framework code (Drupal core/contrib, vendor, ...) is pre-excluded so the index stays focused on this project's own code. This is the repo-level global RAG scope — saved on the repository, reused by every task, and editable later in repository settings. It defaults to your onboarding mining selection.",
    requiresCli: false,
  },

  detect: (ctx) => detectRagSourceSelection(ctx),

  form(_ctx, detected): FormSchema {
    if (detected.tree.length === 0) {
      return {
        title: 'RAG index scope',
        description: 'No directories found to scope. RAG will index the repository root only.',
        fields: [],
        submitLabel: 'Continue to RAG indexing',
      };
    }
    const defaults = collectDefaults(detected.tree, detected.defaultExcludeGlobs);
    return {
      title: 'Select the code to index into RAG',
      description: [
        `Found ${detected.totalCodeFiles} code files.`,
        'Ticked directories are indexed into the RAG semantic-search index reused across every task.',
        'Built-in framework code (Drupal core/contrib, vendor, node_modules, ...) and AI-agent tooling dirs (.claude, .codex, .gemini, .cursor, ...) are pre-unticked — leave them off to keep the RAG index focused on this project’s own code.',
        'This is the repository’s global RAG scope, including changes made outside this task. Your saved exclusions are preselected when available. Review newly added folders and adjust what RAG should cover before ingestion.',
        'Un-ticked directories become the repo RAG exclusion list; new folders added by later tasks are included automatically.',
      ].join(' '),
      fields: [
        {
          type: 'directory-tree',
          id: 'selectedDirs',
          label: 'Directories to index into RAG',
          tree: detected.tree,
          defaults,
        },
      ],
      submitLabel: 'Save RAG scope',
    };
  },

  async apply(ctx, args): Promise<RagSourceSelectionApply> {
    const detected = args.detected as RagSourceSelectionDetect;
    const values = args.formValues as { selectedDirs?: string[] };
    const selected = new Set(values.selectedDirs ?? []);

    const frontier: string[] = [];
    collectDenyFrontier(detected.tree, selected, frontier);
    // The knowledge dirs are never excludable, however the user ticks the tree —
    // this is the repo-level list, so an unticked `.haive-data` would otherwise
    // persist and follow the repo into every later task.
    // A worktree or capped tree can omit folders excluded by an earlier task.
    // Saving its visible checkboxes must not silently re-enable those paths.
    const visible = new Set(collectAllPaths(detected.tree));
    const saved = (await loadRepoScopeExcludeGlobs(ctx.db, ctx.taskId)) ?? [];
    const excludeGlobs = stripManagedKnowledgeGlobs([
      ...new Set([...frontier, ...saved.filter((rel) => !visible.has(rel))]),
    ]);
    excludeGlobs.sort();

    const repositoryId = await resolveRepositoryId(ctx.db, ctx.taskId);
    if (repositoryId) {
      const auditEvents: AuditEvent[] = [];
      await ctx.db.transaction(async (tx) => {
        const [stored] = await tx
          .select({ scopeExcludeGlobs: schema.repositories.scopeExcludeGlobs })
          .from(schema.repositories)
          .where(eq(schema.repositories.id, repositoryId))
          .for('no key update');
        if (!stored) throw new Error('Repository no longer exists');
        auditEvents.push(
          ...(await auditRepositorySettings(tx, {
            repositoryId,
            actor: { userId: ctx.userId, kind: 'task_user' },
            source: 'rag_source_selection',
            before: stored,
            updates: { scopeExcludeGlobs: excludeGlobs },
          })),
        );
        await tx
          .update(schema.repositories)
          .set({ scopeExcludeGlobs: excludeGlobs, updatedAt: new Date() })
          .where(eq(schema.repositories.id, repositoryId));
        await markProjectStateDirty(tx, repositoryId);
      });
      auditEvents.forEach(logAuditEvent);
    } else {
      ctx.logger.warn(
        'rag-source-selection: no repositoryId for task, RAG deny list not persisted',
      );
    }

    ctx.logger.info(
      { excludeCount: excludeGlobs.length, selectedCount: selected.size },
      'rag-source-selection apply complete',
    );
    return {
      excludeGlobs,
      includedDirCount: selected.size,
      extensionSet: detected.extensionSet,
      selectedDirs: [],
    };
  },
};
