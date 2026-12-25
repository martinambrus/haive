import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { BitbucketCloudForgeProvider } from '../src/forge/bitbucket-cloud.js';
import { BitbucketServerForgeProvider } from '../src/forge/bitbucket-server.js';
import { GiteaForgeProvider } from '../src/forge/gitea.js';
import { GithubForgeProvider } from '../src/forge/github.js';
import { GitlabForgeProvider } from '../src/forge/gitlab.js';
import {
  ForgeAuthError,
  ForgeConflictError,
  ForgeError,
  type ForgeContext,
  type ForgeProvider,
  type ForgeProviderName,
} from '../src/forge/types.js';

function ctx(over: Partial<ForgeContext> = {}): ForgeContext {
  return {
    provider: 'github',
    apiBase: 'https://api.github.com',
    host: 'github.com',
    owner: 'acme',
    repo: 'app',
    token: 'tok',
    username: 'user',
    fetchFn: (input, init) => fetch(input, init),
    ...over,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function lastCall(): {
  url: string;
  init: { method?: string; headers: Record<string, string>; body?: string };
} {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) throw new Error('fetch was not called');
  return { url: call[0] as string, init: call[1] as never };
}

function lookups(): string[] {
  return fetchMock.mock.calls
    .filter(([, init]) => init?.method === 'GET')
    .map(([url]) => String(url));
}

const OPEN_INPUT = { head: 'feat', base: 'main', title: 'T', body: 'B' };

describe('github adapter', () => {
  it('opens a PR with Bearer auth and the shared body shape', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ number: 7, html_url: 'https://github.com/acme/app/pull/7' }, 201),
    );
    const res = await new GithubForgeProvider().openPullRequest(ctx(), OPEN_INPUT);
    expect(res).toEqual({ url: 'https://github.com/acme/app/pull/7', number: '7' });
    const { url, init } = lastCall();
    expect(url).toBe('https://api.github.com/repos/acme/app/pulls');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body ?? '')).toEqual({
      title: 'T',
      head: 'feat',
      base: 'main',
      body: 'B',
    });
  });

  it('maps merged / open / closed states', async () => {
    const p = new GithubForgeProvider();
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        number: 1,
        html_url: '',
        state: 'closed',
        merged: true,
        merged_at: '2026-01-02T03:04:05Z',
      }),
    );
    expect(await p.getPullRequestState(ctx(), '1')).toEqual({
      state: 'merged',
      mergedAt: new Date('2026-01-02T03:04:05Z'),
    });
    fetchMock.mockResolvedValueOnce(jsonResponse({ number: 1, html_url: '', state: 'open' }));
    expect(await p.getPullRequestState(ctx(), '1')).toEqual({ state: 'open', mergedAt: null });
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ number: 1, html_url: '', state: 'closed', merged: false }),
    );
    expect(await p.getPullRequestState(ctx(), '1')).toEqual({ state: 'closed', mergedAt: null });
  });

  it('maps 403 to ForgeAuthError', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ message: 'Resource not accessible by token' }, 403));
    await expect(new GithubForgeProvider().getPullRequestState(ctx(), '1')).rejects.toBeInstanceOf(
      ForgeAuthError,
    );
  });

  it('names the commit a merged PR landed as, never the test merge of an open one', async () => {
    const p = new GithubForgeProvider();
    const merge_commit_sha = 'c'.repeat(40);
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ number: 1, html_url: '', state: 'closed', merged: true, merge_commit_sha }),
    );
    expect(await p.getPullRequestState(ctx(), '1')).toMatchObject({
      mergeCommit: merge_commit_sha,
    });
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ number: 1, html_url: '', state: 'open', merge_commit_sha }),
    );
    expect(await p.getPullRequestState(ctx(), '1')).not.toHaveProperty('mergeCommit');
  });

  it('returns the existing PR on a create conflict', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ message: 'A pull request already exists' }, 422))
      .mockResolvedValueOnce(
        jsonResponse([{ number: 42, html_url: 'https://github.com/acme/app/pull/42' }]),
      );
    const res = await new GithubForgeProvider().openPullRequest(ctx(), OPEN_INPUT);
    expect(res).toEqual({ url: 'https://github.com/acme/app/pull/42', number: '42' });
  });
});

describe('gitea adapter', () => {
  it('uses token auth and the /api/v1 base', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ number: 3, html_url: 'https://gitea.acme.io/acme/app/pulls/3' }, 201),
    );
    const res = await new GiteaForgeProvider().openPullRequest(
      ctx({ provider: 'gitea', apiBase: 'https://gitea.acme.io/api/v1', host: 'gitea.acme.io' }),
      OPEN_INPUT,
    );
    expect(res.number).toBe('3');
    const { url, init } = lastCall();
    expect(url).toBe('https://gitea.acme.io/api/v1/repos/acme/app/pulls');
    expect(init.headers.Authorization).toBe('token tok');
  });

  it('names the commit a merged PR landed as', async () => {
    const merge_commit_sha = 'e'.repeat(40);
    fetchMock.mockResolvedValue(
      jsonResponse({ number: 1, html_url: '', state: 'closed', merged: true, merge_commit_sha }),
    );
    expect(
      await new GiteaForgeProvider().getPullRequestState(
        ctx({ provider: 'gitea', apiBase: 'https://gitea.acme.io/api/v1' }),
        '1',
      ),
    ).toMatchObject({ mergeCommit: merge_commit_sha });
  });

  describe('looking for the open PR after a create conflict', () => {
    const giteaCtx = ctx({
      provider: 'gitea',
      apiBase: 'https://gitea.acme.io/api/v1',
      host: 'gitea.acme.io',
    });
    const pulls = 'https://gitea.acme.io/api/v1/repos/acme/app/pulls';
    const pr = (number: number, head: string, base = 'main') => ({
      number,
      html_url: `https://gitea.acme.io/acme/app/pulls/${number}`,
      head: { ref: head },
      base: { ref: base },
    });
    const others = (count: number, from = 1) =>
      Array.from({ length: count }, (_, i) => pr(from + i, `other-${from + i}`));
    const conflict = () => jsonResponse({ message: 'pull request already exists' }, 409);
    const open = () => new GiteaForgeProvider().openPullRequest(giteaCtx, OPEN_INPUT);

    it('finds the existing PR past the first page, following page and limit', async () => {
      fetchMock
        .mockResolvedValueOnce(conflict())
        .mockResolvedValueOnce(jsonResponse([...others(49), pr(900, 'feat', 'release')]))
        .mockResolvedValueOnce(jsonResponse([pr(51, 'other-51'), pr(52, 'feat')]));
      expect(await open()).toEqual({
        url: 'https://gitea.acme.io/acme/app/pulls/52',
        number: '52',
      });
      expect(lookups()).toEqual([
        `${pulls}?state=open&page=1&limit=50`,
        `${pulls}?state=open&page=2&limit=50`,
      ]);
    });

    it('asks for no second page when the first one holds the PR', async () => {
      fetchMock
        .mockResolvedValueOnce(conflict())
        .mockResolvedValueOnce(jsonResponse([...others(3), pr(7, 'feat')]));
      expect((await open()).number).toBe('7');
      expect(lookups()).toHaveLength(1);
      expect(new URL(lookups()[0]!).searchParams.get('state')).toBe('open');
    });

    it('reads to the first empty page and gives the conflict back when nothing matches', async () => {
      fetchMock
        .mockResolvedValueOnce(conflict())
        .mockResolvedValueOnce(jsonResponse(others(50)))
        .mockResolvedValueOnce(jsonResponse(others(2, 51)))
        .mockResolvedValueOnce(jsonResponse([]));
      await expect(open()).rejects.toBeInstanceOf(ForgeConflictError);
      expect(lookups()).toHaveLength(3);
    });

    it('gives up after 20 pages', async () => {
      fetchMock.mockImplementation(async (_url, init) =>
        init?.method === 'POST' ? conflict() : jsonResponse(others(50)),
      );
      await expect(open()).rejects.toBeInstanceOf(ForgeConflictError);
      expect(lookups()).toHaveLength(20);
    });
  });
});

describe('gitlab adapter', () => {
  it('uses Bearer auth, an encoded project id, and source/target branch', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ iid: 9, web_url: 'https://gitlab.com/g/s/app/-/merge_requests/9' }, 201),
    );
    const res = await new GitlabForgeProvider().openPullRequest(
      ctx({
        provider: 'gitlab',
        apiBase: 'https://gitlab.com/api/v4',
        host: 'gitlab.com',
        owner: 'g/s',
        repo: 'app',
      }),
      OPEN_INPUT,
    );
    expect(res).toEqual({ url: 'https://gitlab.com/g/s/app/-/merge_requests/9', number: '9' });
    const { url, init } = lastCall();
    expect(url).toBe('https://gitlab.com/api/v4/projects/g%2Fs%2Fapp/merge_requests');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(init.headers['PRIVATE-TOKEN']).toBeUndefined();
    expect(JSON.parse(init.body ?? '')).toEqual({
      source_branch: 'feat',
      target_branch: 'main',
      title: 'T',
      description: 'B',
    });
  });

  it('maps opened -> open and merged', async () => {
    const p = new GitlabForgeProvider();
    fetchMock.mockResolvedValueOnce(jsonResponse({ iid: 1, web_url: '', state: 'opened' }));
    expect((await p.getPullRequestState(ctx({ provider: 'gitlab' }), '1')).state).toBe('open');
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ iid: 1, web_url: '', state: 'merged', merged_at: '2026-01-02T00:00:00Z' }),
    );
    expect((await p.getPullRequestState(ctx({ provider: 'gitlab' }), '1')).state).toBe('merged');
  });

  it.each([
    [
      'a merge commit',
      { merge_commit_sha: 'a'.repeat(40), squash_commit_sha: 'b'.repeat(40) },
      'a',
    ],
    ['a squash without one', { merge_commit_sha: null, squash_commit_sha: 'b'.repeat(40) }, 'b'],
    ['a fast-forward', { merge_commit_sha: null, squash_commit_sha: null }, 'd'],
  ])('names what %s lands', async (_name, shas, letter) => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ iid: 1, web_url: '', state: 'merged', sha: 'd'.repeat(40), ...shas }),
    );
    expect(
      await new GitlabForgeProvider().getPullRequestState(ctx({ provider: 'gitlab' }), '1'),
    ).toMatchObject({ mergeCommit: letter.repeat(40) });
  });
});

describe('bitbucket cloud adapter', () => {
  it('uses Basic auth and source/destination branches', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        { id: 5, links: { html: { href: 'https://bitbucket.org/acme/app/pull-requests/5' } } },
        201,
      ),
    );
    const res = await new BitbucketCloudForgeProvider().openPullRequest(
      ctx({
        provider: 'bitbucket_cloud',
        apiBase: 'https://api.bitbucket.org/2.0',
        host: 'bitbucket.org',
      }),
      OPEN_INPUT,
    );
    expect(res).toEqual({ url: 'https://bitbucket.org/acme/app/pull-requests/5', number: '5' });
    const { url, init } = lastCall();
    expect(url).toBe('https://api.bitbucket.org/2.0/repositories/acme/app/pullrequests');
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from('user:tok').toString('base64')}`);
    expect(JSON.parse(init.body ?? '')).toEqual({
      title: 'T',
      description: 'B',
      source: { branch: { name: 'feat' } },
      destination: { branch: { name: 'main' } },
    });
  });

  it('maps MERGED/DECLINED/OPEN', async () => {
    const p = new BitbucketCloudForgeProvider();
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ id: 5, state: 'MERGED', updated_on: '2026-01-02T00:00:00Z' }),
    );
    expect((await p.getPullRequestState(ctx({ provider: 'bitbucket_cloud' }), '5')).state).toBe(
      'merged',
    );
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 5, state: 'DECLINED' }));
    expect((await p.getPullRequestState(ctx({ provider: 'bitbucket_cloud' }), '5')).state).toBe(
      'closed',
    );
  });

  const cloud = () =>
    new BitbucketCloudForgeProvider().getPullRequestState(
      ctx({ provider: 'bitbucket_cloud', apiBase: 'https://api.bitbucket.org/2.0' }),
      '5',
    );

  it('resolves an abbreviated merge commit to its full hash', async () => {
    const full = `0123456789ab${'c'.repeat(28)}`;
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ id: 5, state: 'MERGED', merge_commit: { hash: full.slice(0, 12) } }),
      )
      .mockResolvedValueOnce(jsonResponse({ hash: full }));
    expect(await cloud()).toMatchObject({ state: 'merged', mergeCommit: full });
    expect(lookups().at(-1)).toBe(
      'https://api.bitbucket.org/2.0/repositories/acme/app/commit/0123456789ab',
    );
  });

  it('still reports the merge when the commit cannot be read', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ id: 5, state: 'MERGED', merge_commit: { hash: '0123456789ab' } }),
      )
      .mockResolvedValueOnce(jsonResponse({}, 403));
    const result = await cloud();
    expect(result.state).toBe('merged');
    expect(result).not.toHaveProperty('mergeCommit');
  });

  it.each([502, 429])(
    'leaves the merge for the next poll when the commit read answers %i',
    async (status) => {
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse({ id: 5, state: 'MERGED', merge_commit: { hash: '0123456789ab' } }),
        )
        .mockResolvedValueOnce(jsonResponse({}, status));
      await expect(cloud()).rejects.toMatchObject({ status });
    },
  );

  it('leaves the merge for the next poll when the commit read never answers', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ id: 5, state: 'MERGED', merge_commit: { hash: '0123456789ab' } }),
      )
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(cloud()).rejects.toThrow('fetch failed');
  });
});

describe('bitbucket server adapter', () => {
  it('uses Bearer auth and fromRef/toRef', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          id: 11,
          links: {
            self: [{ href: 'https://bb.acme.io/projects/PROJ/repos/app/pull-requests/11' }],
          },
        },
        201,
      ),
    );
    const res = await new BitbucketServerForgeProvider().openPullRequest(
      ctx({
        provider: 'bitbucket_server',
        apiBase: 'https://bb.acme.io/rest/api/1.0',
        host: 'bb.acme.io',
        owner: 'PROJ',
      }),
      OPEN_INPUT,
    );
    expect(res).toEqual({
      url: 'https://bb.acme.io/projects/PROJ/repos/app/pull-requests/11',
      number: '11',
    });
    const { url, init } = lastCall();
    expect(url).toBe('https://bb.acme.io/rest/api/1.0/projects/PROJ/repos/app/pull-requests');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body ?? '')).toEqual({
      title: 'T',
      description: 'B',
      fromRef: { id: 'refs/heads/feat' },
      toRef: { id: 'refs/heads/main' },
    });
  });

  it('names the commit a merged PR landed as', async () => {
    const id = 'f'.repeat(40);
    fetchMock.mockResolvedValue(
      jsonResponse({ id: 11, state: 'MERGED', properties: { mergeCommit: { id } } }),
    );
    expect(
      await new BitbucketServerForgeProvider().getPullRequestState(
        ctx({ provider: 'bitbucket_server', apiBase: 'https://bb.acme.io/rest/api/1.0' }),
        '11',
      ),
    ).toMatchObject({ mergeCommit: id });
  });

  describe('looking for the open PR after a create conflict', () => {
    const bbCtx = ctx({
      provider: 'bitbucket_server',
      apiBase: 'https://bb.acme.io/rest/api/1.0',
      host: 'bb.acme.io',
      owner: 'PROJ',
    });
    const pulls = 'https://bb.acme.io/rest/api/1.0/projects/PROJ/repos/app/pull-requests';
    const pr = (id: number, head: string, base = 'main') => ({
      id,
      state: 'OPEN',
      links: { self: [{ href: `https://bb.acme.io/projects/PROJ/repos/app/pull-requests/${id}` }] },
      fromRef: { displayId: head },
      toRef: { displayId: base },
    });
    const others = (count: number, from = 1) =>
      Array.from({ length: count }, (_, i) => pr(from + i, `other-${from + i}`));
    const page = (values: unknown[], nextPageStart?: number) =>
      jsonResponse(
        nextPageStart === undefined
          ? { values, isLastPage: true }
          : { values, isLastPage: false, nextPageStart },
      );
    const conflict = () => jsonResponse({ errors: [{ message: 'already exists' }] }, 409);
    const open = () => new BitbucketServerForgeProvider().openPullRequest(bbCtx, OPEN_INPUT);

    it('finds the existing PR past the first page, following nextPageStart', async () => {
      fetchMock
        .mockResolvedValueOnce(conflict())
        .mockResolvedValueOnce(page([...others(49), pr(900, 'feat', 'release')], 50))
        .mockResolvedValueOnce(page([pr(51, 'other-51'), pr(52, 'feat')]));
      expect(await open()).toEqual({
        url: 'https://bb.acme.io/projects/PROJ/repos/app/pull-requests/52',
        number: '52',
      });
      expect(lookups()).toEqual([
        `${pulls}?state=OPEN&direction=OUTGOING&start=0&limit=50`,
        `${pulls}?state=OPEN&direction=OUTGOING&start=50&limit=50`,
      ]);
    });

    it('asks for no second page when the first one holds the PR', async () => {
      fetchMock
        .mockResolvedValueOnce(conflict())
        .mockResolvedValueOnce(page([...others(3), pr(7, 'feat')], 25));
      expect((await open()).number).toBe('7');
      expect(lookups()).toHaveLength(1);
      expect(new URL(lookups()[0]!).searchParams.get('direction')).toBe('OUTGOING');
    });

    it('takes the next start from the server, which may cap the limit it was given', async () => {
      fetchMock
        .mockResolvedValueOnce(conflict())
        .mockResolvedValueOnce(page(others(25), 25))
        .mockResolvedValueOnce(page([pr(26, 'feat')]));
      expect((await open()).number).toBe('26');
      expect(new URL(lookups()[1]!).searchParams.get('start')).toBe('25');
    });

    it('stops at the last page and gives the conflict back when nothing matches', async () => {
      fetchMock
        .mockResolvedValueOnce(conflict())
        .mockResolvedValueOnce(page(others(50), 50))
        .mockResolvedValueOnce(page(others(2, 51)));
      await expect(open()).rejects.toBeInstanceOf(ForgeConflictError);
      expect(lookups()).toHaveLength(2);
    });

    it('asks for no second page when the first one is the last', async () => {
      fetchMock.mockResolvedValueOnce(conflict()).mockResolvedValueOnce(page(others(3)));
      await expect(open()).rejects.toBeInstanceOf(ForgeConflictError);
      expect(lookups()).toHaveLength(1);
    });

    it('gives up after 20 pages', async () => {
      let start = 0;
      fetchMock.mockImplementation(async (_url, init) => {
        if (init?.method === 'POST') return conflict();
        start += 50;
        return page(others(50), start);
      });
      await expect(open()).rejects.toBeInstanceOf(ForgeConflictError);
      expect(lookups()).toHaveLength(20);
    });
  });
});

describe('a forge credential reaches only the origin it was sent to', () => {
  const ADAPTERS: [ForgeProviderName, () => ForgeProvider][] = [
    ['github', () => new GithubForgeProvider(5_000)],
    ['gitea', () => new GiteaForgeProvider(5_000)],
    ['gitlab', () => new GitlabForgeProvider(5_000)],
    ['bitbucket_cloud', () => new BitbucketCloudForgeProvider(5_000)],
    ['bitbucket_server', () => new BitbucketServerForgeProvider(5_000)],
  ];
  const TOKEN = 'SECRET-TOKEN';
  const SECRETS = [TOKEN, Buffer.from(`${ctx().username}:${TOKEN}`).toString('base64')];
  const servers: Server[] = [];

  beforeEach(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  async function listen(answer: (url: string, res: ServerResponse) => void) {
    const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
    const server = createServer((req, res) => {
      seen.push({ url: req.url ?? '', headers: req.headers });
      answer(req.url ?? '', res);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
  }

  const redirectTo = (location: string) => (_url: string, res: ServerResponse) => {
    res.writeHead(302, { location });
    res.end();
  };
  const answerOpen = (_url: string, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"state":"open"}');
  };
  const carrying = (headers: IncomingHttpHeaders) =>
    Object.entries(headers)
      .filter(([, value]) => SECRETS.some((secret) => String(value).includes(secret)))
      .map(([name]) => name);
  const readPullRequest = (
    make: () => ForgeProvider,
    provider: ForgeProviderName,
    apiBase: string,
  ) =>
    make()
      .getPullRequestState(ctx({ provider, apiBase, token: TOKEN }), '1')
      .catch(() => undefined);

  it.each(ADAPTERS)(
    '%s sends nothing a redirect to another origin could carry along',
    async (provider, make) => {
      const other = await listen(answerOpen);
      const forge = await listen(redirectTo(`${other.origin}/elsewhere`));

      await readPullRequest(make, provider, forge.origin);

      expect(carrying(forge.seen[0]!.headers)).not.toEqual([]);
      expect(other.seen).toEqual([]);
    },
    10_000,
  );

  it.each(ADAPTERS)(
    '%s does not follow a redirect within the forge',
    async (provider, make) => {
      const forge = await listen((url, res) =>
        url.startsWith('/first') ? redirectTo('/second-target')(url, res) : answerOpen(url, res),
      );

      const outcome = await make()
        .getPullRequestState(ctx({ provider, apiBase: `${forge.origin}/first`, token: TOKEN }), '1')
        .catch((err: unknown) => err);

      expect(forge.seen.map((request) => request.url.split('/')[1])).toEqual(['first']);
      expect(outcome).toBeInstanceOf(ForgeError);
      expect((outcome as ForgeError).status).toBe(302);
      expect((outcome as ForgeError).message).toContain('HTTP 302');
      expect((outcome as ForgeError).message).toContain('redirect');
      expect((outcome as ForgeError).message).not.toContain('second-target');
    },
    10_000,
  );

  it.each([301, 302, 303, 307, 308])(
    'answers a %s to a poll and to an open-PR POST with a ForgeError, sending each once',
    async (status) => {
      const forge = await listen((_url, res) => {
        res.writeHead(status, { location: '/moved' });
        res.end();
      });
      const provider = new GiteaForgeProvider(5_000);
      const base = ctx({ provider: 'gitea', apiBase: forge.origin, token: TOKEN });

      const poll = await provider.getPullRequestState(base, '1').catch((err: unknown) => err);
      const open = await provider.openPullRequest(base, OPEN_INPUT).catch((err: unknown) => err);

      for (const outcome of [poll, open]) {
        expect(outcome).toBeInstanceOf(ForgeError);
        expect((outcome as ForgeError).status).toBe(status);
        expect((outcome as ForgeError).message).toContain(`HTTP ${status}`);
      }
      expect(forge.seen.map((request) => request.url.includes('/moved'))).toEqual([false, false]);
      expect(forge.seen).toHaveLength(2);
    },
    10_000,
  );

  it('sends through ctx.fetchFn when it is set, with redirects left to the caller', async () => {
    const global = vi.fn();
    vi.stubGlobal('fetch', global);
    const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse({ state: 'open' }),
    );

    await new GiteaForgeProvider(5_000).getPullRequestState(
      ctx({ provider: 'gitea', apiBase: 'https://git.example/api/v1', fetchFn }),
      '1',
    );

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
    expect(global).not.toHaveBeenCalled();
  });

  it('never falls back to the global fetch when ctx.fetchFn is missing', async () => {
    const global = vi.fn(async () => jsonResponse({ state: 'open' }));
    vi.stubGlobal('fetch', global);
    const open: Partial<ForgeContext> = ctx({
      provider: 'gitea',
      apiBase: 'https://git.example/api/v1',
    });
    delete open.fetchFn;

    await expect(
      new GiteaForgeProvider(5_000).getPullRequestState(open as ForgeContext, '1'),
    ).rejects.toBeInstanceOf(ForgeError);
    expect(global).not.toHaveBeenCalled();
  });

  it('makes ctx.fetchFn a required function', () => {
    expectTypeOf<ForgeContext['fetchFn']>().toEqualTypeOf<
      (input: string, init?: RequestInit) => Promise<Response>
    >();
  });
});
