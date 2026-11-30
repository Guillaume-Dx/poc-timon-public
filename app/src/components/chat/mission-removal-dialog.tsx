'use client';

/**
 * The dialog that takes a mission out of a person's way (TODO #1228): it says
 * what the gesture does, and what it leaves untouched, before doing it.
 *
 * One frame for every such gesture. Archiving opens it with a single
 * "Archive" button and a "do not show this again" box; deleting for good
 * opens it with "Archive" offered next to "Delete", so the person can still
 * pick the gesture that keeps everything. The caller owns the words and the
 * buttons; the dialog owns the frame, the focus and the box.
 */

import { useState, type ReactElement, type ReactNode } from 'react';
import { Check, TriangleAlert, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export type MissionRemovalAction = {
  key: string;
  label: string;
  /** `destructive` for a gesture that cannot be undone; it never takes the focus. */
  variant?: 'default' | 'destructive' | 'outline';
  /** Receives the state of the "do not show this again" box (`false` when there is none). */
  onSelect: (dontShowAgain: boolean) => void;
};

export function MissionRemovalDialog({
  open,
  title,
  missionTitle,
  description,
  kept,
  lost,
  danger = false,
  actions,
  dontShowAgain = false,
  onCancel,
}: {
  open: boolean;
  /** The question: "Archive this mission?". */
  title: string;
  /** The mission's name, quoted under the question so the person knows which one. */
  missionTitle: string;
  /** What the gesture does. */
  description: ReactNode;
  /** What it leaves untouched, one short line each. */
  kept?: readonly string[];
  /** What it destroys, one short line each, shown before what it keeps. */
  lost?: readonly string[];
  /** A gesture with no way back: the question is red and carries a warning sign. */
  danger?: boolean;
  /** The buttons after Cancel, in order; the last one is the main gesture. */
  actions: readonly MissionRemovalAction[];
  /** Shows the "do not show this again" box. */
  dontShowAgain?: boolean;
  onCancel: () => void;
}): ReactElement {
  const [skip, setSkip] = useState(false);
  const last = actions[actions.length - 1];
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent
        hideClose
        data-mission-removal-dialog=""
        data-danger={danger ? '' : undefined}
        // Above the context menu that opened it (z-80) and the other layers.
        overlayClassName="z-[100]"
        className="z-[100] max-w-md gap-5"
        onCloseAutoFocus={() => setSkip(false)}
      >
        <div className="flex flex-col gap-1.5">
          <DialogTitle className={cn('m-0 flex items-center gap-2 text-base font-semibold leading-snug', danger && 'text-destructive')}>
            {danger && <TriangleAlert aria-hidden className="size-4 shrink-0" />}
            {title}
          </DialogTitle>
          <p className="m-0 line-clamp-2 break-words text-sm font-medium text-foreground/80" data-mission-removal-name="">
            {missionTitle}
          </p>
        </div>
        <div className="flex flex-col gap-3">
          <DialogDescription asChild>
            <div className="text-sm text-muted-foreground">{description}</div>
          </DialogDescription>
          {lost && lost.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1.5 rounded-md bg-destructive/10 p-3 text-[13px] text-destructive" data-mission-removal-lost="">
              {lost.map((line) => (
                <li key={line} className="flex items-start gap-2">
                  <X aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                  <span>{line}</span>
                </li>
              ))}
            </ul>
          )}
          {kept && kept.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1.5 rounded-md bg-muted/50 p-3 text-[13px]">
              {kept.map((line) => (
                <li key={line} className="flex items-start gap-2">
                  <Check aria-hidden className="mt-0.5 size-3.5 shrink-0 text-primary" />
                  <span>{line}</span>
                </li>
              ))}
            </ul>
          )}
          {dontShowAgain && (
            <label className="flex cursor-pointer items-center gap-2 text-[13px] text-muted-foreground">
              <input
                type="checkbox"
                data-mission-removal-skip=""
                checked={skip}
                onChange={(e) => setSkip(e.target.checked)}
                className="size-3.5 accent-primary"
              />
              {t('missionRemoval.dontShowAgain')}
            </label>
          )}
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" data-mission-removal-choice="cancel" onClick={onCancel}>
            {t('confirmDialog.cancel')}
          </Button>
          {actions.map((action) => (
            <Button
              key={action.key}
              variant={action.variant ?? 'default'}
              data-mission-removal-choice={action.key}
              // The main gesture takes the focus, unless it destroys something.
              autoFocus={action === last && action.variant !== 'destructive'}
              onClick={() => action.onSelect(dontShowAgain && skip)}
            >
              {action.label}
            </Button>
          ))}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
