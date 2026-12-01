'use client';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { useCan } from '@/hooks/use-me';
import { SlotSingle, useSlotEntries } from '@/lib/plugin-host/render';
import { PIPELINE_EDITOR_SLOT } from '@/lib/plugin-host/slots';
import {
  createKanbanPipeline, deleteKanbanPipeline, duplicateKanbanPipeline, listKanbanPipelines, readProjectRoleAgents, updateKanbanPipeline,
} from './pipeline-api';
import { definitionBody, hasChanges, NEW_PIPELINE_ID, newPipelineDraft, type PipelineIssue } from './pipeline-edit-model';
import { PipelineEditorProvider, type PipelineEditorValue } from './pipeline-editor-context';
import { orderPipelines } from './pipeline-editor-model';
import { useLeaveGuard } from './pipeline-leave-guard';
import type { KanbanPipelineView, PipelineStepView } from './pipeline-types';
import { ProductPipelineEditor } from './product-pipeline-editor';

/** `?pipeline=<id>&project=<slug>`: what a link to the editor opens on. */
export function readEditorQuery(search: string): { pipeline: string | null; project: string | null } {
  const params = new URLSearchParams(search);
  return { pipeline: params.get('pipeline') || null, project: params.get('project') || null };
}

/** The first step the inspector shows: the one a person most often looks at
 *  first is where the work starts. */
function firstStep(pipeline: KanbanPipelineView | null): string | null {
  return pipeline?.steps[0]?.id ?? null;
}

/** What the last write of one pipeline left to say. */
type WriteNote = { error: string | null; conflict: boolean; issues: PipelineIssue[] };
const NO_NOTE: WriteNote = { error: null, conflict: false, issues: [] };

/**
 * The editor of the Kanban pipelines: the occupant of `kanban.pipeline.editor`
 * — the plugin that took it, else the product's editor —, fed by this host.
 * The product's editor is painted directly while no plugin claims the slot,
 * as `KanbanCardHost` does: the page still works with the slot empty, and the
 * registered fallback, loaded on demand, never leaves a blank page while its
 * chunk arrives.
 *
 * Unsaved changes live here, one draft per pipeline, so moving the selection
 * to another pipeline or step keeps them; leaving the page with any of them
 * asks first (`useLeaveGuard`).
 */
export function PipelineEditorHost(): ReactElement {
  const occupant = useSlotEntries(PIPELINE_EDITOR_SLOT)[0];
  const canEdit = useCan('kanban-pipelines:manage') === true;
  const [query] = useState(() => readEditorQuery(typeof window === 'undefined' ? '' : window.location.search));
  const [pipelines, setPipelines] = useState<KanbanPipelineView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(query.pipeline);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [agents, setAgents] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, KanbanPipelineView>>({});
  const [notes, setNotes] = useState<Record<string, WriteNote>>({});
  const [saving, setSaving] = useState(false);

  const reload = useCallback(async () => {
    const read = await listKanbanPipelines();
    if (read.ok) {
      const { builtin, mine } = orderPipelines(read.value);
      setPipelines([...builtin, ...mine]);
      setError(null);
    } else {
      setError(read.error);
    }
    setLoading(false);
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  useEffect(() => {
    if (!query.project) return;
    let cancelled = false;
    void readProjectRoleAgents(query.project).then((resolved) => { if (!cancelled) setAgents(resolved); });
    return () => { cancelled = true; };
  }, [query.project]);

  const savedById = useMemo(() => new Map(pipelines.map((p) => [p.id, p])), [pipelines]);
  const dirtyIds = useMemo(
    () => Object.keys(drafts).filter((id) => id === NEW_PIPELINE_ID || hasChanges(savedById.get(id), drafts[id]!)),
    [drafts, savedById],
  );

  // The list as the person sees it: each pipeline with its draft, then the new one.
  const shown = useMemo(() => {
    const listed = pipelines.map((p) => drafts[p.id] ?? p);
    const fresh = drafts[NEW_PIPELINE_ID];
    return fresh ? [...listed, fresh] : listed;
  }, [pipelines, drafts]);

  // A pipeline that is not (or no longer) listed falls back to the first one.
  const selected = useMemo(
    () => shown.find((p) => p.id === selectedId) ?? shown[0] ?? null,
    [shown, selectedId],
  );
  const stepId = selected?.steps.some((s) => s.id === selectedStepId) ? selectedStepId : firstStep(selected);
  const readOnly = !canEdit || !selected || selected.builtin;
  const note = (selected && notes[selected.id]) || NO_NOTE;

  useLeaveGuard(dirtyIds.length > 0);

  const select = useCallback((id: string) => {
    setSelectedId(id);
    setSelectedStepId(null);
  }, []);

  const setNote = useCallback((id: string, next: WriteNote | null) => {
    setNotes((all) => {
      const { [id]: _old, ...rest } = all;
      return next ? { ...rest, [id]: next } : rest;
    });
  }, []);

  const dropDraft = useCallback((id: string) => {
    setDrafts((all) => {
      const { [id]: _gone, ...rest } = all;
      return rest;
    });
  }, []);

  const edit = useCallback((next: { name: string; steps: PipelineStepView[] }) => {
    if (readOnly || !selected) return;
    const id = selected.id;
    setDrafts((all) => ({ ...all, [id]: { ...(all[id] ?? selected), name: next.name, steps: next.steps } }));
  }, [readOnly, selected]);

  const save = useCallback(async (): Promise<boolean> => {
    if (readOnly || !selected || saving) return false;
    const id = selected.id;
    const body = definitionBody(selected);
    setSaving(true);
    try {
      const written = id === NEW_PIPELINE_ID
        ? await createKanbanPipeline(body)
        : await updateKanbanPipeline(id, { ...body, version: savedById.get(id)?.version ?? selected.version });
      if (!written.ok) {
        setNote(id, { error: written.error, conflict: written.conflict, issues: written.issues });
        return false;
      }
      setNote(id, null);
      dropDraft(id);
      // The stored pipeline at once, the list read again behind it.
      setPipelines((all) => {
        const others = all.filter((p) => p.id !== written.value.id);
        const { builtin, mine } = orderPipelines([...others, written.value]);
        return [...builtin, ...mine];
      });
      if (id === NEW_PIPELINE_ID) setSelectedId(written.value.id);
      void reload();
      return true;
    } finally {
      setSaving(false);
    }
  }, [readOnly, selected, saving, savedById, setNote, dropDraft, reload]);

  const discard = useCallback(() => {
    if (!selected) return;
    dropDraft(selected.id);
    setNote(selected.id, null);
  }, [selected, dropDraft, setNote]);

  const create = useCallback((name: string) => {
    if (!canEdit) return;
    setDrafts((all) => (all[NEW_PIPELINE_ID] ? all : { ...all, [NEW_PIPELINE_ID]: newPipelineDraft(name) }));
    setSelectedId(NEW_PIPELINE_ID);
    setSelectedStepId(null);
  }, [canEdit]);

  const duplicate = useCallback(async (id: string, name?: string): Promise<boolean> => {
    if (!canEdit || saving || id === NEW_PIPELINE_ID) return false;
    setSaving(true);
    try {
      const copy = await duplicateKanbanPipeline(id, name ? { name } : {});
      if (!copy.ok) { setNote(id, { error: copy.error, conflict: false, issues: copy.issues }); return false; }
      setNote(id, null);
      await reload();
      setSelectedId(copy.value.id);
      setSelectedStepId(null);
      return true;
    } finally {
      setSaving(false);
    }
  }, [canEdit, saving, setNote, reload]);

  const remove = useCallback(async (id: string): Promise<boolean> => {
    if (!canEdit || saving) return false;
    if (id === NEW_PIPELINE_ID) { dropDraft(id); setNote(id, null); return true; }
    if (savedById.get(id)?.builtin) return false;
    setSaving(true);
    try {
      const gone = await deleteKanbanPipeline(id);
      if (!gone.ok) { setNote(id, { error: gone.error, conflict: false, issues: [] }); return false; }
      dropDraft(id);
      setNote(id, null);
      await reload();
      return true;
    } finally {
      setSaving(false);
    }
  }, [canEdit, saving, savedById, dropDraft, setNote, reload]);

  const value = useMemo<PipelineEditorValue>(() => ({
    pipelines: shown,
    loading,
    error,
    selected,
    select,
    selectedStepId: stepId,
    selectStep: setSelectedStepId,
    project: query.project,
    agents,
    canEdit,
    readOnly,
    reload,
    dirty: !!selected && dirtyIds.includes(selected.id),
    dirtyIds,
    edit,
    save,
    discard,
    create,
    duplicate,
    remove,
    saving,
    conflict: note.conflict,
    writeError: note.error,
    issues: note.issues,
  }), [shown, loading, error, selected, select, stepId, query.project, agents, canEdit, readOnly, reload, dirtyIds, edit, save,
    discard, create, duplicate, remove, saving, note]);

  return (
    <PipelineEditorProvider value={value}>
      {occupant && !occupant.fallback ? <SlotSingle name={PIPELINE_EDITOR_SLOT} /> : <ProductPipelineEditor />}
    </PipelineEditorProvider>
  );
}
