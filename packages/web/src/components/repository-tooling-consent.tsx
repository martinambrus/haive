'use client';
import { useEffect, useRef, useState } from 'react';
import type { FormSchema } from '@haive/shared';
import { api } from '@/lib/api-client';
import { Button, Card, FormError, Label } from '@/components/ui';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/dialog';
import { FormRenderer } from '@/components/form-renderer';
import { MarkdownView } from '@/components/markdown/markdown-view';

type Preview = {
  state: string;
  reason?: string;
  family: 'claude' | 'gemini';
  cwdRel: string;
  loaderContract: string;
  generation: string | null;
  hasGrant: boolean;
  previewToken: string | null;
  form?: FormSchema;
  withheld?: boolean;
};
type Review = {
  request: object;
  locator?: string;
  preview?: Preview;
  error?: string;
  busy?: boolean;
  stale?: boolean;
  reveal?: string;
  revealToken?: string;
};
const notice = (p: Preview) =>
  p.state === 'applied'
    ? `The current root ${p.family === 'gemini' ? 'Gemini' : 'Claude'} tooling configuration is approved. Every managed process checks its bytes again.`
    : p.state === 'unprotected'
      ? `${p.family === 'gemini' ? 'Gemini' : 'Claude'} project settings protection is disabled by the administrator. This is unprotected native configuration loading.`
      : p.state === 'unavailable'
        ? 'The current root configuration cannot be reviewed completely. Managed calls remain protected.'
        : `Repository ${p.family === 'gemini' ? 'Gemini' : 'Claude'} tooling is inactive for the current root configuration. Review it to enable the supported subset.`;
export function RepositoryToolingConsent({ repositoryId }: { repositoryId: string }) {
  // Null until the URL is read: the server renders without it, and a request made before would
  // ask for the wrong family.
  const [family, setFamily] = useState<'claude' | 'gemini' | null>(null);
  useEffect(() => {
    setFamily(
      new URLSearchParams(window.location.search).get('toolingFamily') === 'gemini'
        ? 'gemini'
        : 'claude',
    );
  }, [repositoryId]);
  const [root, setRoot] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [context, setContext] = useState('root');
  const request = useRef<object | null>(null);
  const rootRequest = useRef<object | null>(null);
  const activeRepository = useRef<string | null>(null);
  const base = `/repositories/${repositoryId}/tooling-consent`;
  async function refresh() {
    if (family === null) return;
    const id = {};
    rootRequest.current = id;
    try {
      const p = await api.get<Preview>(`${base}?family=${family}&context=root`);
      if (rootRequest.current === id) {
        setRoot(p);
        setError(null);
      }
    } catch (e) {
      if (rootRequest.current === id) {
        setRoot(null);
        setError(e instanceof Error ? e.message : 'Configuration unavailable');
      }
    }
  }
  useEffect(() => {
    if (family === null) return;
    activeRepository.current = `${base}:${family}`;
    setRoot(null);
    setReview(null);
    setError(null);
    request.current = null;
    // A task context link names one family's event; the server refuses it for the other.
    const link = new URLSearchParams(window.location.search);
    const linkFamily = link.get('toolingFamily') === 'gemini' ? 'gemini' : 'claude';
    setContext(linkFamily === family ? (link.get('toolingContext') ?? 'root') : 'root');
    void refresh();
    return () => {
      request.current = null;
      rootRequest.current = null;
      activeRepository.current = null;
    };
    // Repository/family changes invalidate requests and ephemeral revealed text.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repositoryId, family]);
  function close() {
    request.current = null;
    setReview(null);
  }
  async function open(locator = context) {
    const id = {};
    request.current = id;
    setReview({ request: id, locator });
    try {
      const preview = await api.get<Preview>(
        `${base}?family=${family}&context=${encodeURIComponent(locator)}`,
      );
      if (request.current === id) setReview({ request: id, preview, locator });
    } catch (e) {
      if (request.current === id)
        setReview({
          request: id,
          locator,
          error: e instanceof Error ? e.message : 'Review unavailable',
        });
    }
  }
  async function decide(action: 'approve' | 'revoke', p: Preview, r: Review | null) {
    if (r) setReview({ ...r, busy: true, error: undefined });
    try {
      await api.post(
        base,
        action === 'approve'
          ? {
              action,
              previewToken: p.previewToken,
              acknowledge: true,
              ...(r?.revealToken ? { revealToken: r.revealToken } : {}),
            }
          : {
              action,
              family: p.family ?? family,
              cwdRel: p.cwdRel,
              loaderContract: p.loaderContract,
              expectedGeneration: p.generation,
            },
      );
      if (activeRepository.current !== `${base}:${family}`) return;
      if (r && request.current === r.request) close();
      await refresh();
    } catch (e) {
      if (activeRepository.current !== `${base}:${family}`) return;
      const message = e instanceof Error ? e.message : 'Configuration changed; review again.';
      if (r && request.current === r.request)
        setReview({ ...r, busy: false, stale: true, reveal: undefined, error: message });
      else if (!r) {
        await refresh();
        setError(message);
      }
    }
  }
  async function reveal(r: Review) {
    if (!r.preview?.previewToken) return;
    setReview({ ...r, busy: true });
    try {
      const result = await api.get<{ markdown: string; revealToken?: string }>(
        `${base}/hooks?previewToken=${encodeURIComponent(r.preview.previewToken)}`,
      );
      if (request.current === r.request)
        setReview({ ...r, busy: false, reveal: result.markdown, revealToken: result.revealToken });
    } catch (e) {
      if (request.current === r.request)
        setReview({
          ...r,
          busy: false,
          stale: true,
          error: e instanceof Error ? e.message : 'Review changed',
        });
    }
  }
  return (
    <Card className="border-amber-500/40 bg-amber-950/20">
      <h2 className="text-lg font-semibold text-amber-200">Repository tooling consent</h2>
      <div className="mt-3 flex flex-col gap-1.5">
        <Label htmlFor="tooling-cli-family">CLI family</Label>
        <select
          id="tooling-cli-family"
          className="h-10 w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 text-sm text-neutral-100"
          value={family ?? 'claude'}
          onChange={(e) => setFamily(e.target.value as 'claude' | 'gemini')}
        >
          <option value="claude">Claude</option>
          <option value="gemini">Gemini</option>
        </select>
      </div>
      <MarkdownView body={root ? notice(root) : 'Checking the current root configuration…'} />
      <FormError message={error} />
      <div className="mt-3 flex gap-2">
        <Button disabled={!root} onClick={() => void open('root')}>
          Review
        </Button>
        {context !== 'root' && <Button onClick={() => void open()}>Review task context</Button>}
        {root?.hasGrant && (
          <Button onClick={() => void decide('revoke', root, null)}>Revoke root approval</Button>
        )}
        {!root && <Button onClick={() => void refresh()}>Refresh status</Button>}
      </div>
      <Dialog
        open={review !== null}
        onOpenChange={(value) => {
          if (!value) close();
        }}
      >
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>Review repository tooling</DialogTitle>
          </DialogHeader>
          <Button onClick={close}>Close review</Button>
          <FormError message={review?.error ?? null} />
          {review?.preview?.form && (
            <FormRenderer
              schema={review.preview.form}
              submitting={review.busy}
              submitDisabled={
                review.stale ||
                !review.preview.previewToken ||
                (review.preview.withheld && !review.revealToken)
              }
              onSubmit={(values) => {
                if (
                  values.acknowledge === true &&
                  review.preview?.previewToken &&
                  !review.stale &&
                  (!review.preview.withheld || review.revealToken)
                )
                  return decide('approve', review.preview, review);
              }}
            />
          )}
          {review?.preview && (
            <>
              {review.preview.reason && <MarkdownView body={review.preview.reason} />}
              <MarkdownView body="Revoke affects future managed processes; current processes are unaffected. Environment values are never revealed." />
              <div className="flex gap-2">
                <Button
                  disabled={review.busy || review.stale || !review.preview.previewToken}
                  onClick={() => void reveal(review)}
                >
                  {family === 'gemini' ? 'Reveal hooks' : 'Reveal hooks and permissions'}
                </Button>
                {review.preview.hasGrant && (
                  <Button
                    disabled={review.busy}
                    onClick={() => void decide('revoke', review.preview!, review)}
                  >
                    Revoke
                  </Button>
                )}
                {review.stale && (
                  <Button onClick={() => void open(review.locator ?? 'root')}>Review again</Button>
                )}
              </div>
              {review.reveal && <MarkdownView body={review.reveal} />}
            </>
          )}
          {review && !review.preview && !review.error && (
            <MarkdownView body="Reading configuration…" />
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
