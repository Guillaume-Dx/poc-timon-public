'use client';

/**
 * `kanban.pipeline.editor`: the editor of the Kanban pipelines, on the
 * `/kanban/pipelines` page — the list, the canvas and the inspector.
 *
 * The page owns the data and the gestures: it reads the pipelines the
 * account may see, keeps the selection, and resolves the roles against the
 * project in context. The occupant of the slot — the product's editor, or a
 * plugin that took it — paints from `usePipelineEditor()` and calls the
 * gestures it is handed; it never talks to the daemon for them.
 *
 * Kept free of the product's editor: `@timon/ui` exports the hook on every page.
 */

import { createContext, useContext } from 'react';
import type { KanbanPipelineView } from './pipeline-types';

export type PipelineEditorValue = {
  /** Built-ins first, in the daemon's order, then the account's own. */
  pipelines: readonly KanbanPipelineView[];
  /** True until the first read answered. */
  loading: boolean;
  /** Why the list could not be read; null when it was. */
  error: string | null;
  /** The pipeline on the canvas; null while none is listed. */
  selected: KanbanPipelineView | null;
  select: (id: string) => void;
  /** The step the inspector shows; null while nothing is selected. */
  selectedStepId: string | null;
  selectStep: (id: string) => void;
  /** The project the roles are resolved against; null when none is in context. */
  project: string | null;
  /** Role → the agent that runs it on `project`; empty without a project. */
  agents: Readonly<Record<string, string>>;
  /** Nothing can be changed from this editor (always true until editing ships). */
  readOnly: boolean;
  /** Reads the list again. */
  reload: () => Promise<void>;
};

const PipelineEditorContext = createContext<PipelineEditorValue | null>(null);

export const PipelineEditorProvider = PipelineEditorContext.Provider;

/** Readable by a plugin that takes the `kanban.pipeline.editor` slot; `null` outside the editor's page. */
export function usePipelineEditor(): PipelineEditorValue | null {
  return useContext(PipelineEditorContext);
}
