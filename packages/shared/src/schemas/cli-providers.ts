import {
  CLAUDE_USAGE_OAUTH_SECRET,
  isDockerClientEnvName,
  splitSecretLikeEnv,
} from '../constants/secret-env.js';
import { isVersionToken, VERSION_TOKEN_REQUIREMENT } from '../tooling/version-token.js';
import { z } from 'zod';

export const cliProviderNameSchema = z.enum([
  'claude-code',
  'codex',
  'gemini',
  'amp',
  'zai',
  'antigravity',
  'ollama',
  'muse',
  'grok',
  'openrouter',
  'muse-code',
]);

export const cliAuthModeSchema = z.enum(['subscription', 'api_key']);
export const cliSandboxBuildStatusSchema = z.enum(['idle', 'building', 'ready', 'failed']);

export const cliNetworkModeSchema = z.enum(['none', 'full', 'allowlist']);
export type CliNetworkMode = z.infer<typeof cliNetworkModeSchema>;

const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidDomainPattern(input: string): boolean {
  const d = input.trim().toLowerCase();
  if (!d || d.length > 253) return false;
  const hasPrefixWildcard = d.startsWith('*.');
  const hasSuffixWildcard = d.endsWith('.*');
  const hasLeadingDot = !hasPrefixWildcard && d.startsWith('.');
  if (hasPrefixWildcard && hasSuffixWildcard) return false;
  let core = d;
  if (hasPrefixWildcard) core = core.slice(2);
  else if (hasLeadingDot) core = core.slice(1);
  if (hasSuffixWildcard) core = core.slice(0, -2);
  if (!core || core.includes('*')) return false;
  return core.split('.').every((label) => DOMAIN_LABEL.test(label));
}

const IPV4_OCTET = /^(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$/;
const IPV6 = /^[0-9a-fA-F:]+$/;

export function isValidIpOrCidr(input: string): boolean {
  const raw = input.trim();
  if (!raw) return false;
  const [addr, cidr] = raw.includes('/') ? raw.split('/', 2) : [raw, null];
  if (!addr) return false;
  const isV6 = addr.includes(':');
  if (cidr !== null) {
    if (!/^\d+$/.test(cidr)) return false;
    const n = Number(cidr);
    const max = isV6 ? 128 : 32;
    if (n < 0 || n > max) return false;
  }
  if (isV6) return IPV6.test(addr) && addr.split(':').length <= 8;
  const parts = addr.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => IPV4_OCTET.test(p));
}

const domainPatternSchema = z.string().refine(isValidDomainPattern, {
  message:
    'Invalid domain pattern. Accepted: `example.com`, `*.example.com`, `.example.com`, `example.*`.',
});

const ipOrCidrSchema = z.string().refine(isValidIpOrCidr, {
  message: 'Invalid IP address or CIDR (IPv4 or IPv6).',
});

export const cliNetworkPolicySchema = z.object({
  mode: cliNetworkModeSchema,
  domains: z.array(domainPatternSchema).default([]),
  ips: z.array(ipOrCidrSchema).default([]),
});
export type CliNetworkPolicy = z.infer<typeof cliNetworkPolicySchema>;

export const DEFAULT_CLI_NETWORK_POLICY: CliNetworkPolicy = {
  mode: 'full',
  domains: [],
  ips: [],
};

/** The policy a run gets: the task's own `metadata.egress` when it carries one, else its provider's. */
export function effectiveNetworkPolicy(
  taskMetadata: unknown,
  providerPolicy: CliNetworkPolicy | null,
): CliNetworkPolicy | null {
  const override = (taskMetadata as { egress?: CliNetworkPolicy } | null | undefined)?.egress;
  return override ?? providerPolicy;
}

const dockerClientSecretMessage = (name: string) =>
  `${name} cannot be stored as a secret because the docker client reads that environment name itself`;

const providerSecretNameSchema = z
  .string()
  .min(1)
  .max(255)
  .superRefine((name, ctx) => {
    if (isDockerClientEnvName(name)) {
      ctx.addIssue({ code: 'custom', message: dockerClientSecretMessage(name) });
    }
  });

export const createCliProviderRequestSchema = z.object({
  name: cliProviderNameSchema,
  label: z.string().min(1).max(255),
  executablePath: z.string().optional(),
  wrapperPath: z.string().optional(),
  wrapperContent: z.string().optional(),
  // An empty or blank secret-named value would overwrite a stored secret with nothing.
  envVars: z
    .record(z.string(), z.string())
    .superRefine((env, ctx) => {
      // The worker keeps the usage grant in the encrypted store and strips this name from every
      // container env, so a typed entry would save and show but do nothing.
      if (CLAUDE_USAGE_OAUTH_SECRET in env) {
        ctx.addIssue({
          code: 'custom',
          path: [CLAUDE_USAGE_OAUTH_SECRET],
          message: `${CLAUDE_USAGE_OAUTH_SECRET} is reserved for the usage connection and cannot be set as an environment variable; use Connect usage instead`,
        });
      }
      for (const [name, value] of Object.entries(splitSecretLikeEnv(env).secrets)) {
        const parsedName = providerSecretNameSchema.safeParse(name);
        if (!parsedName.success) {
          for (const issue of parsedName.error.issues)
            ctx.addIssue({ code: 'custom', path: [name], message: issue.message });
        }
        if (value.trim() === '') {
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message: `${name} looks like a secret and needs a value; omit it to leave a stored secret unchanged`,
          });
        }
      }
    })
    .optional(),
  cliArgs: z.array(z.string()).optional(),
  authMode: cliAuthModeSchema,
  cliVersion: z
    .string()
    .refine((v) => v === '' || isVersionToken(v), {
      message: `Invalid CLI version token; ${VERSION_TOKEN_REQUIREMENT}`,
    })
    .nullable()
    .optional(),
  effortLevel: z.string().nullable().optional(),
  autoCompactWindow: z.number().int().min(100_000).max(10_000_000).nullable().optional(),
  autoCompactPercent: z.number().int().min(1).max(100).nullable().optional(),
  // Optional model override (e.g. an Ollama model name like
  // `qwen3-coder:480b-cloud` or `mannix/gemma4-98e:CD-Q6_K`).
  model: z.string().nullable().optional(),
  // Optional Ollama Modelfile (custom template/params/system on top of a base
  // model). Built via `ollama create` on the in-stack daemon.
  modelfile: z.string().nullable().optional(),
  sandboxDockerfileExtra: z.string().optional(),
  enabled: z.boolean().optional(),
  isolateAuth: z.boolean().optional(),
  disableThinking: z.boolean().optional(),
  networkPolicy: cliNetworkPolicySchema.optional(),
  // Extra egress domains for the CLI's own model/auth servers (merged at runtime
  // with adapter defaults). Same validation as allowlist domains.
  egressDomains: z.array(domainPatternSchema).optional(),
  rulesContent: z.string().optional(),
});

export const updateCliProviderRequestSchema = createCliProviderRequestSchema.partial().extend({
  // Discard what the worker learned about this provider's model (no vision, output-token
  // ceiling). Update-only: nothing is learned yet at create time. The learn is already
  // keyed by the model string, so this is for the case the MODEL itself changed behind a
  // stable name — a cloud alias gaining vision, a re-tagged local build.
  clearModelLimits: z.boolean().optional(),
  // Stored keys typed again, and stored keys to delete, with a change of where the provider
  // connects: written in the same save.
  secrets: z
    .record(
      z.string().min(1).max(255),
      z.string().refine((value) => value.trim().length > 0, {
        message: 'Secret needs a non-blank value',
      }),
    )
    // Checked here rather than as the key schema, whose failure zod reports only as
    // "Invalid key in record".
    .superRefine((secrets, ctx) => {
      for (const name of Object.keys(secrets)) {
        if (isDockerClientEnvName(name)) {
          ctx.addIssue({ code: 'custom', path: [name], message: dockerClientSecretMessage(name) });
        }
      }
    })
    .refine((secrets) => !(CLAUDE_USAGE_OAUTH_SECRET in secrets), {
      message: `${CLAUDE_USAGE_OAUTH_SECRET} is written by the usage connection only`,
    })
    .optional(),
  clearSecrets: z
    .array(z.string().min(1).max(255))
    .max(100)
    .refine((names) => !names.includes(CLAUDE_USAGE_OAUTH_SECRET), {
      message: `${CLAUDE_USAGE_OAUTH_SECRET} is removed by the usage connection only`,
    })
    .optional(),
});

export type CreateCliProviderRequest = z.infer<typeof createCliProviderRequestSchema>;
export type UpdateCliProviderRequest = z.infer<typeof updateCliProviderRequestSchema>;
export type CliSandboxBuildStatus = z.infer<typeof cliSandboxBuildStatusSchema>;

export const cliPackageVersionsEntrySchema = z.object({
  name: cliProviderNameSchema,
  versions: z.array(z.string()),
  latestVersion: z.string().nullable(),
  fetchedAt: z.string().nullable(),
  fetchError: z.string().nullable(),
});

export type CliPackageVersionsEntry = z.infer<typeof cliPackageVersionsEntrySchema>;

export const setCliProviderSecretRequestSchema = z.object({
  secretName: providerSecretNameSchema,
  value: z.string().refine((value) => value.trim().length > 0, {
    message: 'Secret needs a non-blank value',
  }),
});

export type SetCliProviderSecretRequest = z.infer<typeof setCliProviderSecretRequestSchema>;
