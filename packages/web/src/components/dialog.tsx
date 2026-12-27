'use client';

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useInsertionEffect,
  useRef,
  type HTMLAttributes,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/cn';

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
  /** Override the centered wrapper's sizing (default `max-w-lg`). Merged with
   *  tailwind-merge, so e.g. `w-[95vw] max-w-6xl` widens it for a large modal. */
  className?: string;
  'aria-label'?: string;
  backdropClassName?: string;
  /** Keep terminal sign-in sessions open until Close or Escape. */
  dismissOnBackdrop?: boolean;
  /** A replacement opener, e.g. the history bell exchanged by a sticky header. */
  fallbackFocus?: () => HTMLElement | null;
}

// A panel with its own label already owns the dialog role. Otherwise the
// content takes that role and its title supplies the accessible name.
const DialogTitleId = createContext<string | undefined>(undefined);

const TABBABLE =
  'a[href], button, input, select, textarea, [tabindex], summary, iframe, [contenteditable], audio[controls], video[controls], area[href]';
const DialogAncestors = createContext<RefObject<HTMLDivElement | null>[]>([]);

// A keyed move can blur the opener before insertion effects run. Capture focus
// before the opening interaction reaches React, and forget it at the next task.
// Closed dialogs share these listeners instead of each tracking document focus.
let closedDialogs = 0;
let interactionOpener: HTMLElement | null = null;
let forgetInteraction: ReturnType<typeof setTimeout> | undefined;
function rememberOpeningInteraction() {
  const active = document.activeElement as HTMLElement | null;
  interactionOpener = active && active !== document.body ? active : null;
  clearTimeout(forgetInteraction);
  forgetInteraction = setTimeout(() => {
    interactionOpener = null;
    forgetInteraction = undefined;
  }, 0);
}
function watchOpeningInteractions() {
  if (closedDialogs++ === 0) {
    document.addEventListener('click', rememberOpeningInteraction, true);
    document.addEventListener('keydown', rememberOpeningInteraction, true);
  }
  return () => {
    if (--closedDialogs !== 0) return;
    document.removeEventListener('click', rememberOpeningInteraction, true);
    document.removeEventListener('keydown', rememberOpeningInteraction, true);
    clearTimeout(forgetInteraction);
    forgetInteraction = undefined;
    interactionOpener = null;
  };
}
const openPanels: {
  panel: HTMLElement;
  wrapper: HTMLElement;
  opener: HTMLElement | null;
  ancestors: (HTMLElement | null)[];
}[] = [];
function paintLayers() {
  openPanels.forEach((entry, index) => {
    entry.wrapper.style.zIndex = String(50 + index);
  });
}

const isRadio = (el: Element): el is HTMLInputElement => (el as HTMLInputElement).type === 'radio';
const inGroup = (a: HTMLInputElement, b: HTMLInputElement) =>
  !!a.name && a.name === b.name && a.form === b.form;
// An editing host reports tabIndex -1 although Tab reaches it, unless it carries a tabindex.
const isStop = (el: HTMLElement) =>
  el.tabIndex >= 0 || (el.isContentEditable && !el.hasAttribute('tabindex'));
const tabOrder = (el: HTMLElement) => (el.tabIndex > 0 ? el.tabIndex : Number.MAX_SAFE_INTEGER);

// Browser tab order: positive tabindex first, a radio group is one stop, `from`'s own is skipped.
function tabbables(panel: HTMLElement, from: Element | null) {
  const items = Array.from(panel.querySelectorAll<HTMLElement>(TABBABLE))
    .filter((el) => isStop(el) && !el.matches(':disabled') && el.getClientRects().length > 0)
    .sort((a, b) => tabOrder(a) - tabOrder(b));
  const radios = items.filter(isRadio);
  return items.filter(
    (el) =>
      !isRadio(el) ||
      (!(from && isRadio(from) && inGroup(from, el)) &&
        !radios.some((r) => r !== el && r.checked && inGroup(r, el))),
  );
}

// Focus must land inside the named modal even when the scrolling panel
// delegates the dialog role to DialogContent.
function focusTarget(panel: HTMLElement) {
  return panel.querySelectorAll<HTMLElement>('[data-haive-dialog-content]')[0] ?? panel;
}

function leavesPanel(panel: HTMLElement, stops: HTMLElement[], backwards: boolean) {
  const active = document.activeElement;
  const edge = backwards ? stops[0] : stops.at(-1);
  if (!edge || !active || active === edge || active === focusTarget(panel)) return true;
  if (!panel.contains(active)) return true;
  // Tab order places a listed stop, not the document: positive tabindex reorders them.
  if (stops.some((stop) => stop === active)) return false;
  const beyond = backwards ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
  return (edge.compareDocumentPosition(active) & beyond) !== 0;
}

export function Dialog({
  open,
  onOpenChange,
  children,
  className,
  'aria-label': label,
  backdropClassName,
  dismissOnBackdrop = true,
  fallbackFocus,
}: DialogProps) {
  const titleId = useId();
  const ancestors = useContext(DialogAncestors);
  const depth = ancestors.length;
  const wrapperRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const fallbackFocusRef = useRef(fallbackFocus);
  fallbackFocusRef.current = fallbackFocus;
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open || typeof document === 'undefined') return;
    return watchOpeningInteractions();
  }, [open]);
  // Insertion effects run before the layout phase, where a child's autoFocus takes focus.
  useInsertionEffect(() => {
    if (open) {
      const active = document.activeElement as HTMLElement | null;
      openerRef.current =
        active === document.body && interactionOpener?.isConnected ? interactionOpener : active;
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // A dialog stacked above this one takes the key.
      const top = openPanels.at(-1);
      if (top && top.panel !== panelRef.current) return;
      // Stop here rather than let it reach window-level handlers. The
      // data-haive-dialog marker below is not enough on its own: React flushes
      // this close synchronously on a discrete event, so the portal is already
      // gone by the time a window listener looks for it, and one Escape closed
      // both the dialog and whatever was behind it. Immediate, so a lower dialog's
      // listener registered later on this document does not take the same key.
      e.stopImmediatePropagation();
      // The window Escape listener cannot run here. Exit fullscreen only in
      // this panel, leaving a maximized view under a stacked dialog alone.
      const exit = top?.panel.querySelectorAll<HTMLButtonElement>(
        '[data-haive-exit-fullscreen]',
      )[0];
      if (exit) exit.click();
      else onOpenChange(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onOpenChange]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    const entry = {
      panel,
      wrapper: wrapperRef.current!,
      opener: openerRef.current,
      ancestors: ancestors.map((ref) => ref.current),
    };
    // Children mount first. Insert a newly mounted parent before its descendants,
    // while a later sibling still opens above the entire existing stack.
    const descendant = openPanels.findIndex((other) => other.ancestors.includes(panel));
    openPanels.splice(descendant < 0 ? openPanels.length : descendant, 0, entry);
    paintLayers();
    if (openPanels.at(-1) === entry && !panel.contains(document.activeElement))
      focusTarget(panel).focus();
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.defaultPrevented || openPanels.at(-1) !== entry) return;
      if (document.activeElement?.closest('[data-haive-toast-region]')) return;
      const ahead = tabbables(panel, document.activeElement);
      if (!leavesPanel(panel, ahead, e.shiftKey)) return;
      const stops = tabbables(panel, null);
      e.preventDefault();
      ((e.shiftKey ? stops.at(-1) : stops[0]) ?? focusTarget(panel)).focus();
    };
    // Native radio navigation and positive tabindex can choose a stop outside
    // the panel. Guard the resulting focus as well as the key's predicted order.
    let backwards = false;
    const rememberDirection = (event: KeyboardEvent) => {
      if (event.key === 'Tab') backwards = event.shiftKey;
    };
    const onFocus = () => {
      if (openPanels.at(-1) !== entry || panel.contains(document.activeElement)) return;
      // Portaled notification controls stay usable while the modal is open.
      if (document.activeElement?.closest('[data-haive-toast-region]')) return;
      const stops = tabbables(panel, null);
      ((backwards ? stops.at(-1) : stops[0]) ?? focusTarget(panel)).focus();
    };
    document.addEventListener('keydown', rememberDirection);
    document.addEventListener('focusin', onFocus);
    document.addEventListener('keydown', onTab);
    return () => {
      document.removeEventListener('keydown', rememberDirection);
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('keydown', onTab);
      const at = openPanels.indexOf(entry);
      const wasTop = at === openPanels.length - 1;
      openPanels.splice(at, 1);
      paintLayers();
      // Still attached means Strict Mode's rehearsal, not a close.
      if (panel.isConnected) return;
      openerRef.current = null;
      // A dialog opened from inside this one gives focus back where this one would have.
      for (const above of openPanels.slice(at)) {
        if (above.opener && panel.contains(above.opener)) above.opener = entry.opener;
      }
      // A dialog still open above this one keeps the focus.
      if (!wasTop) return;
      const returnTo = entry.opener?.isConnected ? entry.opener : fallbackFocusRef.current?.();
      returnTo?.focus();
      const below = openPanels.at(-1);
      const focused = document.activeElement;
      const onOpener = focused === returnTo && focused !== document.body;
      // Focus that is on neither the opener nor the dialog below goes to that dialog.
      if (below && !onOpener && !below.panel.contains(focused)) focusTarget(below.panel).focus();
    };
  }, [open, depth]);

  if (!open) return null;
  return createPortal(
    // Marked so page-level Escape handlers can tell a dialog is on top and
    // leave the key to it: without that, one Escape closes the dialog AND
    // whatever was behind it.
    <DialogAncestors value={[...ancestors, panelRef]}>
      <div
        ref={wrapperRef}
        data-haive-dialog=""
        style={{ zIndex: 50 + depth }}
        className="fixed inset-0 flex items-center justify-center"
      >
        <div
          className={cn('fixed inset-0 bg-black/60 backdrop-blur-sm', backdropClassName)}
          onClick={() => {
            if (dismissOnBackdrop) onOpenChange(false);
          }}
        />
        <div
          ref={panelRef}
          role={label ? 'dialog' : undefined}
          aria-modal={label ? true : undefined}
          aria-label={label}
          tabIndex={-1}
          className={cn(
            'relative z-10 max-h-[calc(100dvh-2rem)] w-full max-w-lg overflow-y-auto outline-none',
            className,
          )}
        >
          <DialogTitleId value={label ? undefined : titleId}>{children}</DialogTitleId>
        </div>
      </div>
    </DialogAncestors>,
    document.body,
  );
}

export function DialogContent({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  const titleId = useContext(DialogTitleId);
  return (
    <div
      data-haive-dialog-content={titleId ? '' : undefined}
      tabIndex={titleId ? -1 : undefined}
      role={titleId ? 'dialog' : undefined}
      aria-modal={titleId ? true : undefined}
      aria-labelledby={props['aria-label'] ? undefined : titleId}
      className={cn(
        'rounded-lg border border-neutral-800 bg-neutral-900 p-6 shadow-xl',
        titleId && 'outline-none',
        className,
      )}
      {...props}
    />
  );
}

export function DialogHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('mb-4 flex flex-col gap-1', className)} {...props} />;
}

export function DialogTitle({ className, ...props }: HTMLAttributes<HTMLHeadingElement>) {
  const titleId = useContext(DialogTitleId);
  return (
    <h3
      id={titleId}
      className={cn('text-lg font-semibold text-neutral-50', className)}
      {...props}
    />
  );
}
