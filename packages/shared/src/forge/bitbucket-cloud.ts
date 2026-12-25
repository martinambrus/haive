import { BaseForgeProvider } from './base-forge.js';
import { assertPrNumber } from './op-args.js';
import { ForgeConflictError, ForgeError, fullCommitSha, mergedPr } from './types.js';
import type {
  ForgeContext,
  ForgeProviderName,
  OpenPrInput,
  OpenPrResult,
  PrStateResult,
} from './types.js';

interface BbCloudPr {
  id: number;
  state: string;
  updated_on?: string;
  merge_commit?: { hash?: string } | null;
  links?: { html?: { href?: string } };
  source?: { branch?: { name?: string } };
  destination?: { branch?: { name?: string } };
}

/** Bitbucket Cloud (bitbucket.org). Distinct from Bitbucket Server: workspace/repo_slug
 *  path, source/destination.branch.name body. App passwords auth via Basic
 *  username:password; workspace/repo access tokens via Bearer. */
export class BitbucketCloudForgeProvider extends BaseForgeProvider {
  readonly name: ForgeProviderName = 'bitbucket_cloud';

  defaultApiBase(_host: string): string {
    return 'https://api.bitbucket.org/2.0';
  }

  protected authHeaders(ctx: ForgeContext): Record<string, string> {
    if (ctx.username) {
      const basic = Buffer.from(`${ctx.username}:${ctx.token}`).toString('base64');
      return { Authorization: `Basic ${basic}` };
    }
    return { Authorization: `Bearer ${ctx.token}` };
  }

  async openPullRequest(ctx: ForgeContext, input: OpenPrInput): Promise<OpenPrResult> {
    try {
      const pr = await this.request<BbCloudPr>(
        ctx,
        'POST',
        `/repositories/${ctx.owner}/${ctx.repo}/pullrequests`,
        {
          title: input.title,
          description: input.body,
          source: { branch: { name: input.head } },
          destination: { branch: { name: input.base } },
        },
      );
      return toResult(pr);
    } catch (err) {
      if (err instanceof ForgeConflictError) {
        const existing = await this.findOpenPullRequest(ctx, input.head, input.base);
        if (existing) return existing;
      }
      throw err;
    }
  }

  async getPullRequestState(ctx: ForgeContext, prNumber: string): Promise<PrStateResult> {
    assertPrNumber(prNumber);
    const pr = await this.request<BbCloudPr>(
      ctx,
      'GET',
      `/repositories/${ctx.owner}/${ctx.repo}/pullrequests/${prNumber}`,
    );
    if (pr.state === 'MERGED') {
      return mergedPr(
        pr.updated_on ? new Date(pr.updated_on) : null,
        await this.fullHash(ctx, pr.merge_commit?.hash),
      );
    }
    if (pr.state === 'DECLINED' || pr.state === 'SUPERSEDED') {
      return { state: 'closed', mergedAt: null };
    }
    return { state: 'open', mergedAt: null };
  }

  /** The PR may name its merge commit by an abbreviation, so the commit is read for its full id.
   *  A release is written once, so a failure that may pass (no answer, 429, 5xx) leaves the whole
   *  poll for the next tick; on any other answer the merge stands without a commit. */
  private async fullHash(ctx: ForgeContext, hash: string | undefined): Promise<unknown> {
    if (!hash || fullCommitSha(hash) || !/^[a-f0-9]{7,}$/.test(hash)) return hash;
    try {
      const commit = await this.request<{ hash?: string }>(
        ctx,
        'GET',
        `/repositories/${ctx.owner}/${ctx.repo}/commit/${hash}`,
      );
      return commit.hash;
    } catch (err) {
      const status = err instanceof ForgeError ? err.status : undefined;
      if (status === undefined || status === 429 || status >= 500) throw err;
      return undefined;
    }
  }

  private async findOpenPullRequest(
    ctx: ForgeContext,
    head: string,
    base: string,
  ): Promise<OpenPrResult | null> {
    const list = await this.request<{ values?: BbCloudPr[] }>(
      ctx,
      'GET',
      `/repositories/${ctx.owner}/${ctx.repo}/pullrequests?state=OPEN`,
    );
    const pr = (list.values ?? []).find(
      (p) => p.source?.branch?.name === head && p.destination?.branch?.name === base,
    );
    return pr ? toResult(pr) : null;
  }
}

function toResult(pr: BbCloudPr): OpenPrResult {
  return { url: pr.links?.html?.href ?? '', number: String(pr.id) };
}
