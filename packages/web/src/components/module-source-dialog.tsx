'use client';

import { useState, type FormEvent } from 'react';
import { MODULE_ID_HTML_PATTERN_SOURCE, MODULE_ID_MAX_LENGTH } from '@haive/shared/modularity';
import {
  createModuleSource,
  updateModuleSource,
  deleteModuleSource,
  type ApiError,
  type ModuleInstallSource,
  type ModuleSourceInput,
} from '@/lib/api-client';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/dialog';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';
import { Button, FormError, Input, Label } from '@/components/ui';

export type ModuleSourceTarget = {
  mode: 'add' | 'edit' | 'delete';
  source?: ModuleInstallSource;
};

// Null for text that is not a URL yet, so nothing is asked while the address is being typed.
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function ModuleSourceDialog({
  target,
  onClose,
  onSaved,
}: {
  target: ModuleSourceTarget;
  onClose: () => void;
  onSaved: () => void;
}) {
  const source = target.source;
  const deleting = target.mode === 'delete';
  const unsupported = !!source && source.kind !== 'git';
  const [moduleId, setModuleId] = useState(source?.moduleId ?? '');
  const [url, setUrl] = useState(source?.url ?? '');
  const [ref, setRef] = useState(source?.ref ?? 'main');
  const [token, setToken] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const origin = originOf(url);
  // The api refuses a blank token on such an edit: it would offer the stored token to the new host.
  const movesToken =
    !!source?.hasToken &&
    !token &&
    !clearToken &&
    origin !== null &&
    origin !== originOf(source.url ?? '');

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (running || (unsupported && !deleting)) return;
    setRunning(true);
    setError(null);
    try {
      if (deleting && source) await deleteModuleSource(source.id);
      else {
        const body: ModuleSourceInput = {
          kind: 'git',
          moduleId,
          url,
          ref,
          ...(token ? { token } : {}),
          ...(clearToken ? { clearToken: true } : {}),
        };
        if (source) await updateModuleSource(source.id, body);
        else await createModuleSource(body);
      }
      setToken('');
      onSaved();
      onClose();
    } catch (err) {
      setError((err as ApiError).message ?? 'Failed to save the install source');
    } finally {
      setRunning(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent aria-labelledby="module-source-title">
        <DialogHeader>
          <DialogTitle id="module-source-title">
            {deleting
              ? 'Delete install source'
              : source
                ? 'Edit install source'
                : 'Add install source'}
          </DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-3">
          <FormError message={error} />
          {deleting ? (
            <InlineMarkdown
              className="text-sm text-neutral-300"
              body="Delete this source and its stored access token? The installed module and its data are kept."
            />
          ) : unsupported ? (
            <InlineMarkdown
              className="text-sm text-neutral-300"
              body="Unsupported source kind. Delete this source and add a Git repository."
            />
          ) : (
            <>
              <Label htmlFor="source-module-id">Module id</Label>
              <Input
                id="source-module-id"
                value={moduleId}
                required
                maxLength={MODULE_ID_MAX_LENGTH}
                // HTML compiles patterns with the v flag, which requires literal hyphens escaped.
                pattern={MODULE_ID_HTML_PATTERN_SOURCE}
                disabled={running}
                onChange={(event) => setModuleId(event.target.value)}
              />
              <Label htmlFor="source-url">HTTPS repository URL</Label>
              <Input
                id="source-url"
                type="url"
                value={url}
                required
                disabled={running}
                onChange={(event) => setUrl(event.target.value)}
              />
              <Label htmlFor="source-ref">Requested git ref</Label>
              <Input
                id="source-ref"
                value={ref}
                required
                disabled={running}
                onChange={(event) => setRef(event.target.value)}
              />
              <Label htmlFor="source-token">Access token</Label>
              <Input
                id="source-token"
                type="password"
                autoComplete="new-password"
                value={token}
                disabled={running || clearToken}
                onChange={(event) => setToken(event.target.value)}
              />
              <InlineMarkdown
                className={movesToken ? 'hidden' : 'text-sm text-neutral-400'}
                body={
                  source?.tokenUnreadable
                    ? 'The stored token is unreadable, enter it again.'
                    : source?.tokenMissing
                      ? 'The stored token is missing, enter it again.'
                      : source?.hasToken
                        ? 'A token is stored. Leave blank to keep the stored token.'
                        : 'Optional. The token is write-only and is never displayed.'
                }
              />
              {movesToken && (
                <InlineMarkdown
                  className="text-sm text-amber-300"
                  body="The URL now points at another host, so the stored token is not sent there: enter the token again or clear it."
                />
              )}
              {source?.hasToken && (
                <Label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={clearToken}
                    disabled={running}
                    onChange={(event) => {
                      setClearToken(event.target.checked);
                      setToken('');
                    }}
                  />
                  Clear stored token
                </Label>
              )}
            </>
          )}
          {deleting && <code className="text-sm text-neutral-200">{source?.moduleId}</code>}
          <div className="mt-2 flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={deleting ? 'destructive' : 'primary'}
              disabled={running || (unsupported && !deleting)}
            >
              {running ? 'Saving…' : deleting ? 'Delete source' : 'Save source'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
