import type { PushPreview } from '@haive/shared/git-origin';
import { MarkdownView } from '@/components/markdown/markdown-view';

export function PushAddresses({ preview }: { preview: PushPreview }) {
  return (
    <div className="min-w-0 max-w-full break-all text-xs">
      <div>
        Fetch: <code>{preview.fetch.join(', ')}</code>
      </div>
      <div>
        Push: <code>{preview.push.join(', ')}</code>
      </div>
      {preview.mismatch && (
        <MarkdownView body="Push will be refused. Every fetch and push address must match the approved origin, including any hidden parts." />
      )}
    </div>
  );
}
