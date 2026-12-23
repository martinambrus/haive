import { z } from 'zod';
import { gitRemoteUrlSchema } from './git-url.js';

export const repoSourceSchema = z.enum([
  'local_path',
  'git_https',
  'github_https',
  'github_oauth',
  'gitlab_https',
  'upload',
  /** Greenfield: no remote, no local tree. The repo queue's INIT job creates the
   *  storage dir, `git init`s it and lands one commit, so the plan canvas (and
   *  everything else repo-anchored: worktrees, task attachments, the
   *  `.haive-data/` mirror) works on a project that does not exist yet. */
  'blank',
]);

/** Which forge (git host) a credential authenticates against, selecting the PR/MR
 *  REST client used at task close. `gitea` covers Gitea, Forgejo, Codeberg, and
 *  Gogs (shared /api/v1 API). Bitbucket Cloud and Server/DC are distinct APIs,
 *  hence two values. Null/unset on a credential = git-over-HTTPS only, no PR
 *  creation. A hostname cannot reveal the forge software for self-hosted installs,
 *  so this is stored explicitly rather than inferred. */
export const forgeProviderSchema = z.enum([
  'github',
  'gitea',
  'gitlab',
  'bitbucket_cloud',
  'bitbucket_server',
]);

export type ForgeProviderName = z.infer<typeof forgeProviderSchema>;

/** A `local_path` repo is read-only end to end (its host directory is bound
 *  `:ro` into the sandbox) UNLESS it was imported in writable mode, where its
 *  working tree was copied into the haive_repos volume. Centralizes the guard
 *  shared by the API terminal gate, the worker mount resolver, and the web UI
 *  so the three never drift. Structural param so both server rows and the web
 *  RepoRow satisfy it. */
export function isReadOnlyLocalRepo(repo: { source: string; writable?: boolean | null }): boolean {
  return repo.source === 'local_path' && !repo.writable;
}

export const createRepoRequestSchema = z
  .object({
    name: z.string().max(255).optional(),
    source: repoSourceSchema,
    localPath: z.string().optional(),
    remoteUrl: gitRemoteUrlSchema.optional(),
    branch: z.string().max(255).optional(),
    credentialsId: z.string().uuid().optional(),
    writable: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    // A blank repo has neither a URL nor a path to derive a name from, so the
    // name is the only identifying input and must be supplied.
    if (val.source === 'blank' && !val.name?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['name'],
        message: 'name is required when source is blank',
      });
    }
    if (val.source === 'local_path' && !val.localPath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['localPath'],
        message: 'localPath is required when source is local_path',
      });
    }
    if (val.writable && val.source !== 'local_path') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['writable'],
        message: 'writable mode is only valid for local_path repositories',
      });
    }
    if (
      (val.source === 'git_https' ||
        val.source === 'github_https' ||
        val.source === 'github_oauth' ||
        val.source === 'gitlab_https') &&
      !val.remoteUrl
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['remoteUrl'],
        message: 'remoteUrl is required for HTTPS sources',
      });
    }
  });

export type CreateRepoRequest = z.infer<typeof createRepoRequestSchema>;

/** Point an existing repository at a Git remote it does not have yet.
 *
 *  A repository created `blank` or by upload has a working `git init` checkout
 *  and no origin, so nothing can be pushed or pulled from it — including the
 *  committed plan snapshot, which is how a plan travels between Haive installs.
 *  This binds one without recreating the repository.
 *
 *  `source` is deliberately NOT changed: it records how the repository came to
 *  exist, which stays true, and several resolvers key on it. */
export const linkRepoRemoteRequestSchema = z.object({
  remoteUrl: gitRemoteUrlSchema,
  /** Omitted keeps the saved credential; an id selects one; null clears it
   *  for a public remote or SSH/manual auth handled outside Haive. */
  credentialsId: z.string().uuid().nullable().optional(),
  branch: z.string().max(255).optional(),
});
export type LinkRepoRemoteRequest = z.infer<typeof linkRepoRemoteRequestSchema>;

export const updateRepoExclusionsRequestSchema = z.object({
  /** The onboarding/RAG scope deny list (repositories.scope_exclude_globs):
   *  directory path globs excluded from mining + RAG. Nested paths allowed
   *  (e.g. "web/modules/contrib"). */
  scopeExcludeGlobs: z.array(z.string().min(1).max(1024)).max(1024),
});

export type UpdateRepoExclusionsRequest = z.infer<typeof updateRepoExclusionsRequestSchema>;

export const archiveFormatSchema = z.enum(['zip', 'tar', 'tar.gz']);

export const initRepoUploadRequestSchema = z.object({
  name: z.string().max(255).optional(),
  branch: z.string().max(255).optional(),
  filename: z.string().min(1).max(512),
  totalSize: z.number().int().positive(),
  chunkSize: z
    .number()
    .int()
    .positive()
    .max(100 * 1024 * 1024),
});

export type InitRepoUploadRequest = z.infer<typeof initRepoUploadRequestSchema>;

export const repoUploadStatusSchema = z.enum([
  'uploading',
  'completing',
  'complete',
  'cancelled',
  'reaping',
  'reap_failed',
]);

export const repoUploadSessionSchema = z.object({
  id: z.string().uuid(),
  filename: z.string(),
  archiveFormat: archiveFormatSchema,
  totalSize: z.number().int(),
  bytesReceived: z.number().int(),
  chunkSize: z.number().int(),
  status: repoUploadStatusSchema,
});

export type RepoUploadSession = z.infer<typeof repoUploadSessionSchema>;

export const filesystemListQuerySchema = z.object({
  path: z.string().min(1),
});

export type FilesystemListQuery = z.infer<typeof filesystemListQuerySchema>;

export const filesystemEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  isDirectory: z.boolean(),
  hasGit: z.boolean(),
  hidden: z.boolean(),
});

export const filesystemListResponseSchema = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  entries: z.array(filesystemEntrySchema),
});

export type FilesystemEntry = z.infer<typeof filesystemEntrySchema>;
export type FilesystemListResponse = z.infer<typeof filesystemListResponseSchema>;

const verifyCommandSlot = z
  .string()
  .refine((v) => !/[\n\r\u0000]/.test(v), 'A command is one line without NUL')
  .trim()
  .min(1)
  .max(2000)
  .nullable()
  .optional();

/** Per slot: key absent is Auto, `null` is Off, a string is a custom command. */
export const verifyCommandsSchema = z
  .object({
    test: verifyCommandSlot,
    lint: verifyCommandSlot,
    typecheck: verifyCommandSlot,
  })
  .strict();

export type VerifyCommands = z.infer<typeof verifyCommandsSchema>;

/** Repository opt-in for the measured implementation prompt check block. */
export interface ImplementationChecksSettings {
  checksInImplementation: boolean;
}

/** Repository opt-in for the `Haive-Verification` commit trailer. */
export interface VerificationTrailerSettings {
  verificationTrailerEnabled: boolean;
}
