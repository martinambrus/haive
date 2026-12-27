'use client';

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { Components, ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import type { Element, ElementContent } from 'hast';
import { cn } from '@/lib/cn';
import {
  COLLAPSE_LINES,
  hasCollapsibleContent,
  segmentMarkdownBody,
  type Segment,
} from './markdown-segments';
import { remarkSoftBreaks } from './remark-soft-breaks';
import { QuizBlock } from './quiz-block';
import { MermaidBlock } from './mermaid-block';
import { BeforeAfterBlock, BeforeAfterPanel } from './before-after-block';
import { JsonTreeBlock } from './json-tree-block';
import { downloadMarkdownHtml } from './export-html';
import { looksLikeMarkdown } from './looks-like-markdown';
import { Markdown } from './markdown';

function textOf(nodes: ElementContent[] | undefined): string {
  if (!nodes) return '';
  let out = '';
  for (const n of nodes) {
    if (n.type === 'text') out += n.value;
    else if (n.type === 'element') out += textOf(n.children);
  }
  return out;
}

function fenceLanguage(node: Element | undefined): string | null {
  const code = node?.children?.[0];
  if (!code || code.type !== 'element' || code.tagName !== 'code') return null;
  const className = code.properties?.className;
  if (!Array.isArray(className)) return null;
  for (const cls of className) {
    const m = /^language-(.+)$/.exec(String(cls));
    if (m) return m[1]!;
  }
  return null;
}

/** When a fenced block strictly parses as JSON, PreBlock renders it as a
 *  collapsible tree instead of a flat <pre>. Eligible fences: tagged
 *  json/jsonc/json5, or an unlabeled fence whose body opens with `{`/`[`.
 *  Anything that fails JSON.parse (truncated, NDJSON, comments, trailing
 *  commas) returns null and falls through to the normal <pre>. The wrapper
 *  object lets a valid parse of `null`/`false`/`0` be told apart from "not
 *  JSON". */
const JSON_FENCE_LANGS = new Set(['json', 'jsonc', 'json5']);
function parseJsonFence(lang: string | null, raw: string): { value: unknown } | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const eligible =
    lang !== null ? JSON_FENCE_LANGS.has(lang) : trimmed[0] === '{' || trimmed[0] === '[';
  if (!eligible) return null;
  try {
    return { value: JSON.parse(trimmed) };
  } catch {
    return null;
  }
}

type PreProps = React.ComponentPropsWithoutRef<'pre'> & ExtraProps;

/** react-markdown v10 only produces <pre> for fenced code blocks, so this is
 *  the reliable interception point (there is no `inline` prop in v10).
 *  mermaid fences render as diagrams; unpaired before/after fences as a
 *  single tinted panel; long fences collapse into an UNCONTROLLED <details>
 *  (no `open` prop) so the expand/collapse-all DOM mutation doesn't fight
 *  React. */
function PreBlock({ node, children, ...rest }: PreProps) {
  const lang = fenceLanguage(node);
  const raw = textOf(node?.children).replace(/\n$/, '');
  if (lang === 'mermaid') return <MermaidBlock source={raw} />;
  if (lang === 'before' || lang === 'after') return <BeforeAfterPanel side={lang} code={raw} />;
  const json = parseJsonFence(lang, raw);
  if (json) return <JsonTreeBlock value={json.value} />;
  const lines = raw.length === 0 ? 0 : raw.split('\n').length;
  if (lines > COLLAPSE_LINES) {
    return (
      <details className="haive-code-details">
        <summary>
          Show code — {lines} lines{lang ? ` (${lang})` : ''}
        </summary>
        <pre {...rest}>{children}</pre>
      </details>
    );
  }
  return <pre {...rest}>{children}</pre>;
}

const MD_COMPONENTS: Components = {
  pre: PreBlock,
  // Links inside info content open in a new tab so following a reference never
  // navigates away from (and loses) the task/form the user is in.
  a({ node: _node, children, ...rest }) {
    return (
      <a {...rest} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
};

/** Markdown renderer for infoSection bodies. `enhanced` (default) upgrades
 *  the spec's authoring conventions: interactive comprehension quiz, mermaid
 *  diagrams, side-by-side before/after pairs, collapsed long code blocks
 *  with an expand/collapse-all toolbar. Non-spec bodies are unaffected —
 *  without those conventions this renders exactly like plain ReactMarkdown. */
function MarkdownViewImpl({
  body,
  enhanced = true,
  className,
  title,
  toolbar = false,
}: {
  body: string;
  enhanced?: boolean;
  className?: string;
  /** Filename stem for the HTML download and the fullscreen header. */
  title?: string;
  /** Show the hover-revealed Maximize + Download toolbar. Off by default so
   *  existing callers (step summaries, source previews) are unchanged. */
  toolbar?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const maximizeRef = useRef<HTMLButtonElement>(null);
  const [maximized, setMaximized] = useState(false);
  const wasMaximized = useRef(false);
  const segments = useMemo<Segment[]>(
    () => (enhanced ? segmentMarkdownBody(body) : [{ kind: 'markdown', text: body }]),
    [body, enhanced],
  );
  const collapsible = useMemo(
    () => enhanced && hasCollapsibleContent(segments),
    [segments, enhanced],
  );
  // A body that IS one JSON object or array (a CLI's structured reply in the Clean tab) gets
  // the same tree a fenced JSON block gets, by the same rule as an unlabeled fence. Anything
  // else, JSON followed by prose included, stays markdown.
  const wholeJson = useMemo(() => parseJsonFence(null, body), [body]);
  const remarkPlugins = useMemo(
    () => (looksLikeMarkdown(body) ? [remarkGfm] : [remarkGfm, remarkSoftBreaks]),
    [body],
  );

  const setAll = (open: boolean) => {
    rootRef.current?.querySelectorAll('details').forEach((d) => {
      d.open = open;
    });
  };

  // Leaving fullscreen unmounts the header buttons. If one of them held focus, the
  // browser drops it to the body and a keyboard user loses their place, so it goes
  // back to Maximize. Focus anywhere else is left where it is.
  useEffect(() => {
    if (wasMaximized.current && !maximized) {
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected) maximizeRef.current?.focus();
    }
    wasMaximized.current = maximized;
  }, [maximized]);

  // Esc exits fullscreen (mirrors commit-diff-viewer).
  useEffect(() => {
    if (!maximized) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMaximized(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [maximized]);

  // Rendered once and shared across the toolbar/maximize branches so the
  // subtree (and its already-rendered mermaid SVGs) never remounts on toggle.
  const content = (
    <>
      {collapsible && (
        <div data-md-export-skip className="mb-1 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => setAll(true)}
            className="text-[11px] text-neutral-400 hover:text-neutral-200"
          >
            Expand all
          </button>
          <button
            type="button"
            onClick={() => setAll(false)}
            className="text-[11px] text-neutral-400 hover:text-neutral-200"
          >
            Collapse all
          </button>
        </div>
      )}
      {wholeJson ? (
        <JsonTreeBlock value={wholeJson.value} />
      ) : (
        segments.map((segment, i) => {
          if (segment.kind === 'quiz') return <QuizBlock key={i} quiz={segment.quiz} />;
          if (segment.kind === 'before-after') {
            return <BeforeAfterBlock key={i} before={segment.before} after={segment.after} />;
          }
          return (
            <Markdown
              key={i}
              remarkPlugins={remarkPlugins}
              rehypePlugins={[[rehypeHighlight, { ignoreMissing: true }]]}
              components={MD_COMPONENTS}
            >
              {segment.text}
            </Markdown>
          );
        })
      )}
    </>
  );

  // Default callers render exactly as before — no wrapper, no toolbar.
  if (!toolbar) {
    return (
      <div ref={rootRef} className={cn('haive-md max-h-96 overflow-auto px-3 py-2', className)}>
        {content}
      </div>
    );
  }

  const onDownload = (): void => {
    if (rootRef.current) downloadMarkdownHtml(title ?? 'document', rootRef.current);
  };

  const btnClass =
    'rounded border border-neutral-800 px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-900';

  return (
    <div
      className={
        maximized ? 'fixed inset-0 z-50 flex flex-col gap-2 bg-neutral-950 p-3' : 'group relative'
      }
    >
      {maximized && (
        <div className="flex items-center justify-between gap-2 px-1">
          <span className="text-sm font-medium text-neutral-200">{title ?? 'Document'}</span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onDownload} className={btnClass}>
              Download
            </button>
            <button
              type="button"
              data-haive-exit-fullscreen
              onClick={() => setMaximized(false)}
              className={btnClass}
            >
              Exit fullscreen
            </button>
          </div>
        </div>
      )}
      {!maximized && (
        <div className="pointer-events-none absolute right-2 top-2 z-10 flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <button
            ref={maximizeRef}
            type="button"
            onClick={() => setMaximized(true)}
            className={cn(btnClass, 'pointer-events-auto bg-neutral-950/80')}
          >
            Maximize
          </button>
          <button
            type="button"
            onClick={onDownload}
            className={cn(btnClass, 'pointer-events-auto bg-neutral-950/80')}
          >
            Download
          </button>
        </div>
      )}
      <div
        ref={rootRef}
        className={cn(
          'haive-md overflow-auto px-3 py-2',
          maximized ? 'min-h-0 flex-1' : 'max-h-96',
          className,
        )}
      >
        {content}
      </div>
    </div>
  );
}

// react-markdown@10's <Markdown> rebuilds its processor and re-parses the whole
// body on EVERY render (no internal memo). Memoize on the props (all primitives —
// shallow compare is exact) so a parent re-render (the task page's 2s poll, a
// sibling timer tick, or a keystroke in a steer/form input) never re-parses an
// unchanged body. This is what made long-task pages lock up and typing lag ~1s
// per letter — each keystroke was re-running micromark over every visible body.
export const MarkdownView = memo(MarkdownViewImpl);
