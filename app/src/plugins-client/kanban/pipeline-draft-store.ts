/**
 * The editor's unsaved drafts, kept for the life of the document.
 *
 * Some ways out of the page cannot be questioned: the browser's Back and
 * Forward inside the app, and a move the app makes itself (`router.push`).
 * The App Router gives a page no way to hold them, so the page unmounts and
 * its state goes with it. The drafts are kept here instead, and the editor
 * opens on them again when the person comes back: nothing is lost, and the
 * list still marks what is not saved. A full exit (reload, closed tab) ends
 * the document, which `beforeunload` asks about.
 *
 * They belong to one account: an editor mounted for another one starts empty.
 */
import type { KanbanPipelineView } from './pipeline-types';

type Kept = { owner: string; drafts: Record<string, KanbanPipelineView> };

let kept: Kept | null = null;

/** The drafts `owner` left, or none. */
export function keptDrafts(owner: string): Record<string, KanbanPipelineView> {
  return kept && kept.owner === owner ? kept.drafts : {};
}

/** Keeps `drafts` for `owner`, in place of whatever was kept. */
export function keepDrafts(owner: string, drafts: Record<string, KanbanPipelineView>): void {
  kept = Object.keys(drafts).length ? { owner, drafts } : null;
}

export function resetKeptDraftsForTests(): void {
  kept = null;
}
