'use client';

/**
 * Asks before leaving a page that holds unsaved changes. Two ways out can be
 * questioned: the browser's own (reload, closing the tab, typing an address),
 * through `beforeunload`, and a link of the app, which a click listener in
 * the capture phase stops before Next's own handler sees it, asks, then
 * clicks again once the person agreed — so the link navigates as it always
 * does. A history move inside the app (Back, Forward) and a move the app
 * makes itself cannot be held: the App Router gives a page no way to. Those
 * leave the drafts in `pipeline-draft-store.ts`, where the editor finds them
 * again when the person comes back.
 */
import { useEffect } from 'react';
import { confirmAction } from '@/components/confirm-dialog/confirm-dialog-context';
import { t } from '@/lib/i18n';

type Click = Pick<MouseEvent, 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'target'>;

/** The in-app link a click leaves the page through, or null when it is not
 *  one to question: a modified click (new tab), a link to another site or a
 *  download, a link to the page already open. */
export function leavingLink(event: Click, current: URL): HTMLAnchorElement | null {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const target = event.target as Element | null;
  const anchor = target && typeof target.closest === 'function' ? target.closest<HTMLAnchorElement>('a[href]') : null;
  if (!anchor || anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self')) return null;
  const url = new URL(anchor.getAttribute('href') ?? '', current);
  if (url.origin !== current.origin || url.pathname === current.pathname) return null;
  return anchor;
}

export function useLeaveGuard(active: boolean): void {
  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    // The link the person agreed to follow: its second click goes through.
    let allowed: HTMLAnchorElement | null = null;
    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    const onClick = (e: MouseEvent) => {
      const anchor = leavingLink(e, new URL(window.location.href));
      if (!anchor) return;
      if (anchor === allowed) { allowed = null; return; }
      e.preventDefault();
      e.stopPropagation();
      void confirmAction({
        title: t('kanbanPipelines.leave.title'),
        description: t('kanbanPipelines.leave.description'),
        confirmLabel: t('kanbanPipelines.leave.confirm'),
        cancelLabel: t('kanbanPipelines.leave.cancel'),
        destructive: true,
      }).then((leave) => {
        if (!leave || !anchor.isConnected) return;
        allowed = anchor;
        anchor.click();
      });
    };
    window.addEventListener('beforeunload', onUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, [active]);
}
