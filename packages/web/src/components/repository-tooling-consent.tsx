'use client';
import { useEffect, useRef, useState } from 'react';
import type { FormSchema } from '@haive/shared';
import {
  toolingDisplayJson,
  toolingInlineCode,
  decisionFamilySchema,
  type DecisionFamily as Family,
} from '@haive/shared/tooling-context';
import { api } from '@/lib/api-client';
import { Button, Card, FormError, Label } from '@/components/ui';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/dialog';
import { FormRenderer } from '@/components/form-renderer';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';
import { MarkdownView } from '@/components/markdown/markdown-view';

type GrantKey = { cwdRel: string; loaderContract: string };
type InactiveGrant = GrantKey & { reason: 'former_owner' | 'older_contract' };
type Preview = GrantKey & {
  state: string;
  reason?: string;
  family: Family;
  otherGrantCwds?: string[];
  inactiveGrants?: InactiveGrant[];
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
const familyNames = { claude: 'Claude', gemini: 'Gemini', grok: 'Grok' } satisfies Record<
  Family,
  string
>;
function linkedFamily(link: URLSearchParams) {
  const parsed = decisionFamilySchema.safeParse(link.get('toolingFamily') ?? 'claude');
  return parsed.success ? parsed.data : null;
}
const revokeNotice =
  'Revoke affects future runs only. CLI runs already in progress keep their settings.';
const approvalCheck =
  'Each time a task starts a CLI, Haive checks again whether the approval still applies. The files must match the approved versions exactly.';
function inactiveReason(grant: InactiveGrant) {
  if (grant.reason === 'former_owner')
    return 'A former owner granted this approval, so it no longer applies.';
  if (grant.reason === 'older_contract')
    return 'This approval was for an older version of the loading rules and no longer applies.';
  return 'This approval no longer applies.';
}
function grantLocation(cwdRel: string, markdown = false) {
  if (cwdRel === '.') return 'the repository root';
  const path = toolingDisplayJson(cwdRel);
  return markdown ? toolingInlineCode(path) : path;
}
function loadingRulesVersion(loaderContract: string, markdown = false) {
  const version = toolingDisplayJson(loaderContract);
  return `Loading rules version ${markdown ? toolingInlineCode(version) : version}`;
}
function notice(p: Preview, scope = 'root', inReview = false) {
  const name = familyNames[p.family];
  if (p.state === 'unprotected')
    return (
      `${name} project settings protection is disabled by the administrator. This is unprotected native configuration loading.` +
      (p.family === 'grok'
        ? ' Switch changes can take time to reach workers. Re-enabling protection restores matching approvals.'
        : '')
    );
  if (p.family === 'grok') {
    switch (p.state) {
      case 'applied':
        return `The current ${scope} Grok hook declarations are approved. ${approvalCheck} Approval does not prove that a command ran.`;
      case 'changed':
        return `The ${scope} Grok hook declarations changed. The previous approval does not cover these files.`;
      case 'unavailable':
        return `The ${scope} Grok hook files are unavailable for review. Task runs remain protected.`;
      case 'unsupported':
        return `${inReview ? `${scope === 'root' ? 'Root' : 'Task'} review — ` : ''}${p.reason ?? 'This Grok hook set cannot be approved.'} Task runs remain protected.`;
      default:
        return `There is no approval for the current ${scope} Grok command hooks.`;
    }
  }
  return p.state === 'applied'
    ? `The current ${scope} ${name} tooling configuration is approved. ${approvalCheck}`
    : p.state === 'unavailable'
      ? 'The current root configuration cannot be reviewed completely. Task runs remain protected.'
      : `Repository ${name} tooling is inactive for the current root configuration. Review it to enable the supported subset.`;
}
function approvalDisabledReason(p: Preview) {
  if (p.state === 'unprotected' && p.form) {
    const name = familyNames[p.family];
    return `The administrator turned off protection for ${name}. You can’t approve ${name} tooling until protection is back on.`;
  }
  return p.reason;
}
function emptyReason(p: Preview) {
  if (!p.previewToken && (p.state === 'missing' || p.state === 'changed' || p.state === 'applied'))
    return p.reason;
}
function rootNotice(p: Preview) {
  const reason = emptyReason(p);
  if (reason) return reason;
  if (p.family === 'grok' && p.state === 'missing' && p.previewToken)
    return 'This repository has Grok command hooks to review. None are approved for the repository root.';
  return notice(p);
}
export function RepositoryToolingConsent({ repositoryId }: { repositoryId: string }) {
  // Null until the URL is read: the server renders without it, and a request made before would
  // ask for the wrong family.
  const [family, setFamily] = useState<Family | null>(null);
  useEffect(() => {
    setFamily(linkedFamily(new URLSearchParams(window.location.search)) ?? 'claude');
  }, [repositoryId]);
  const [root, setRoot] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [context, setContext] = useState('root');
  const refusalRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (review?.error) refusalRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [review?.error]);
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
    setSuccess(null);
    setDecisionError(null);
    request.current = null;
    // A task context link names one family's event; the server refuses it for the others.
    const link = new URLSearchParams(window.location.search);
    const linkFamily = linkedFamily(link);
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
    setSuccess(null);
    setDecisionError(null);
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
  async function decide(
    action: 'approve' | 'revoke',
    p: Preview,
    r: Review | null,
    inactive?: InactiveGrant,
  ) {
    const name = familyNames[p.family];
    const { cwdRel, loaderContract } = inactive ?? p;
    const location = grantLocation(cwdRel);
    // The notice is Markdown: a directory such as __pkg__ must not turn into bold text.
    const shownLocation = grantLocation(cwdRel, true);
    if (
      action === 'revoke' &&
      !window.confirm(
        inactive
          ? `Revoke inactive ${name} tooling approval for ${location}? ${inactiveReason(inactive)} ${revokeNotice}\n\n${loadingRulesVersion(loaderContract)}`
          : `Revoke ${name} tooling approval for ${location}? ${revokeNotice}`,
      )
    )
      return;
    setSuccess(null);
    setDecisionError(null);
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
              cwdRel,
              loaderContract,
              expectedGeneration: p.generation,
            },
      );
      if (activeRepository.current !== `${base}:${family}`) return;
      if (r && request.current === r.request) close();
      setSuccess(
        action === 'approve'
          ? `${name} tooling approved for ${shownLocation}.`
          : inactive
            ? `Inactive ${name} tooling approval for ${shownLocation} revoked. ${loadingRulesVersion(loaderContract, true)}`
            : `${name} tooling approval for ${shownLocation} revoked.`,
      );
      await refresh();
    } catch (e) {
      if (activeRepository.current !== `${base}:${family}`) return;
      const message = e instanceof Error ? e.message : 'Configuration changed; review again.';
      setDecisionError(message);
      if (r && request.current === r.request)
        setReview({ ...r, busy: false, stale: true, reveal: undefined, error: message });
      await refresh();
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
  const approved = review?.preview?.state === 'applied';
  const reason = review?.preview && approvalDisabledReason(review.preview);
  return (
    <Card className="border-amber-500/40 bg-amber-950/20">
      <h2 className="text-lg font-semibold text-amber-200">Repository tooling consent</h2>
      <div className="mt-3 flex flex-col gap-1.5">
        <Label htmlFor="tooling-cli-family">CLI family</Label>
        <select
          id="tooling-cli-family"
          className="h-10 w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 text-sm text-neutral-100"
          value={family ?? 'claude'}
          onChange={(e) => setFamily(decisionFamilySchema.parse(e.target.value))}
        >
          {decisionFamilySchema.options.map((value) => (
            <option key={value} value={value}>
              {familyNames[value]}
            </option>
          ))}
        </select>
      </div>
      <MarkdownView body={root ? rootNotice(root) : 'Checking the current root configuration…'} />
      {!!root?.inactiveGrants?.length && !root.hasGrant && !root.otherGrantCwds?.length && (
        <MarkdownView body="Haive keeps the inactive approvals below so you can revoke them." />
      )}
      {success && (
        <div role="status" className="text-sm text-emerald-300">
          <InlineMarkdown body={success} />
        </div>
      )}
      <FormError message={error} />
      {!review && <FormError message={decisionError} />}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button disabled={!root} onClick={() => void open('root')}>
          Review
        </Button>
        {context !== 'root' && <Button onClick={() => void open()}>Review task context</Button>}
        {root?.hasGrant && (
          <Button onClick={() => void decide('revoke', root, null)}>Revoke root approval</Button>
        )}
        {!root && <Button onClick={() => void refresh()}>Refresh status</Button>}
        {root?.otherGrantCwds?.map((cwdRel) => (
          <Button key={cwdRel} onClick={() => void decide('revoke', { ...root, cwdRel }, null)}>
            Revoke {familyNames[root.family]} approval for {toolingDisplayJson(cwdRel)}
          </Button>
        ))}
      </div>
      {root?.inactiveGrants?.map((grant) => {
        const name = familyNames[root.family];
        return (
          <div
            key={JSON.stringify([grant.cwdRel, grant.loaderContract])}
            className="mt-3 flex flex-wrap items-center gap-2 text-sm"
          >
            <InlineMarkdown
              body={`${name} approval for ${grantLocation(grant.cwdRel, true)}. ${inactiveReason(grant)} ${loadingRulesVersion(grant.loaderContract, true)}`}
            />
            <Button
              aria-label={`Revoke inactive ${name} approval for ${grantLocation(grant.cwdRel)} (${loadingRulesVersion(grant.loaderContract)})`}
              onClick={() => void decide('revoke', root, null, grant)}
            >
              Revoke inactive {name} approval
            </Button>
          </div>
        );
      })}
      <Dialog
        className="max-w-3xl"
        open={review !== null}
        onOpenChange={(value) => {
          if (!value) close();
        }}
      >
        <DialogContent className="[&_form_.haive-md]:max-h-none">
          <DialogHeader>
            <DialogTitle>Review repository tooling</DialogTitle>
          </DialogHeader>
          <Button onClick={close}>Close review</Button>
          {review?.preview &&
            !review.stale &&
            !emptyReason(review.preview) &&
            (review.preview.family === 'grok' || approved) && (
              <MarkdownView
                body={notice(review.preview, review.locator === 'root' ? 'root' : 'task', true)}
              />
            )}
          {review?.preview?.form && (
            <FormRenderer
              hideTitle
              schema={approved ? { ...review.preview.form, fields: [] } : review.preview.form}
              submitting={review.busy}
              submitDisabled={
                review.stale ||
                !review.preview.previewToken ||
                (review.preview.withheld && !review.revealToken)
              }
              onSubmit={
                approved
                  ? undefined
                  : (values) => {
                      if (
                        values.acknowledge === true &&
                        review.preview?.previewToken &&
                        !review.stale &&
                        (!review.preview.withheld || review.revealToken)
                      )
                        return decide('approve', review.preview, review);
                    }
              }
            />
          )}
          {review?.error && (
            <div ref={refusalRef} className="mt-3">
              <FormError message={review.error} />
            </div>
          )}
          {review?.preview && (
            <>
              {reason && (review.stale || review.preview.state !== 'unsupported') && (
                <MarkdownView body={reason} />
              )}
              {review.preview.hasGrant && <MarkdownView body={revokeNotice} />}
              <MarkdownView body="Environment values are never revealed." />
              <div className="flex gap-2">
                {review.preview.withheld && review.preview.previewToken && !review.reveal && (
                  <Button
                    disabled={review.busy || review.stale}
                    onClick={() => void reveal(review)}
                  >
                    {family === 'claude' ? 'Reveal hooks and permissions' : 'Reveal hooks'}
                  </Button>
                )}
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
              {review.reveal && (
                <MarkdownView body={review.reveal} className="max-h-none overflow-visible" />
              )}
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
