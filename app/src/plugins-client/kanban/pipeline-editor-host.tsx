'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import { useCan, useMe } from '@/hooks/use-me';
import { actingUser } from '@/lib/auth';
import { SlotSingle, useSlotEntries } from '@/lib/plugin-host/render';
import { PIPELINE_EDITOR_SLOT } from '@/lib/plugin-host/slots';
import {
  createKanbanPipeline, deleteKanbanPipeline, duplicateKanbanPipeline, listKanbanPipelines, readPipelineExtensions, readProjectRoleAgents,
  updateKanbanPipeline,
} from './pipeline-api';
import {
  beginWrite, endWrite, isWriting, keptDrafts, subscribeDrafts, updateDrafts, type Drafts,
} from './pipeline-draft-store';
import { definitionBody, hasChanges, NEW_PIPELINE_ID, newPipelineDraft, type PipelineIssue } from './pipeline-edit-model';
import { PipelineEditorProvider, type PipelineEditorValue } from './pipeline-editor-context';
import { orderPipelines } from './pipeline-editor-model';
import { useLeaveGuard } from './pipeline-leave-guard';
import type { KanbanPipelineView, PipelineExtensions, PipelineStepView } from './pipeline-types';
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
const NO_DRAFTS: Drafts = new Map();
// What the editor knows per pipeline is keyed by its id in a `Map`: an id
// comes from a name the person chose, and a plain object would answer
// `constructor` with `Object.prototype`'s.
const NO_NOTES: ReadonlyMap<string, WriteNote> = new Map();
const NO_AGENTS: Readonly<Record<string, string>> = Object.freeze(Object.create(null) as Record<string, string>);
const NO_EXTENSIONS: PipelineExtensions = Object.freeze({ kinds: [], proofs: [] }) as PipelineExtensions;

/** `all` with `stored` in place of its earlier version, in the editor's order. */
function listWith(all: KanbanPipelineView[], stored: KanbanPipelineView): KanbanPipelineView[] {
  const { builtin, mine } = orderPipelines([...all.filter((p) => p.id !== stored.id), stored]);
  return [...builtin, ...mine];
}

/** `all` without the draft of `id`; the same map when there is none. */
function withoutDraft(all: Drafts, id: string): Drafts {
  if (!all.has(id)) return all;
  const rest = new Map(all);
  rest.delete(id);
  return rest;
}

/** `all` with `draft` as the draft of `id`. */
function withDraft(all: Drafts, id: string, draft: KanbanPipelineView): Drafts {
  return new Map(all).set(id, draft);
}

/**
 * The editor of the Kanban pipelines: the occupant of `kanban.pipeline.editor`
 * — the plugin that took it, else the product's editor —, fed by this host.
 * The product's editor is painted directly while no plugin claims the slot,
 * as `KanbanCardHost` does: the page still works with the slot empty, and the
 * registered fallback, loaded on demand, never leaves a blank page while its
 * chunk arrives.
 *
 * Unsaved changes are kept one draft per pipeline, so moving the selection to
 * another pipeline or step keeps them; leaving the page with any of them asks
 * first (`useLeaveGuard`). They and the running write live in
 * `pipeline-draft-store.ts`, not in this component: a way out nothing can
 * question keeps them for when the person comes back, and a write that ends
 * after the page unmounted still settles the draft it stored.
 *
 * A draft carries the version of the pipeline it was started from, and a
 * save sends that one: a list read again in between (another pipeline saved
 * or duplicated, a plugin's reload) moves the stored version but not the
 * draft, so a change made elsewhere still answers 409. While a save is in
 * flight the pipeline cannot be edited (`edit` refuses), and the draft is
 * only dropped when it is still the one that was sent.
 *
 * A conflict is settled by `resolveConflict`: the list is read again first,
 * and only once it was read is the draft that conflicted dropped — that very
 * draft, never a newer one. The read holds the write lock, so Reload and
 * editing wait for it. A failed read keeps the draft and the conflict, says
 * why, and can be tried again. Only a save of a stored pipeline (PATCH) can
 * conflict: a create refused with 409 (no free id for its name) is a plain
 * error, the draft stays, and a rename lets it be saved.
 */
export function PipelineEditorHost(): ReactElement {
  const occupant = useSlotEntries(PIPELINE_EDITOR_SLOT)[0];
  const me = useMe();
  const canEdit = useCan('kanban-pipelines:manage') === true;
  // Whose drafts these are: `null` until the account is known.
  const owner = me ? actingUser(me)?.id ?? '' : null;
  const [query] = useState(() => readEditorQuery(typeof window === 'undefined' ? '' : window.location.search));
  const [pipelines, setPipelines] = useState<KanbanPipelineView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(query.pipeline);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [agents, setAgents] = useState<Readonly<Record<string, string>>>(NO_AGENTS);
  const [extensions, setExtensions] = useState<PipelineExtensions>(NO_EXTENSIONS);
  const [notes, setNotes] = useState<ReadonlyMap<string, WriteNote>>(NO_NOTES);
  // The account's drafts and whether one of its writes runs, as the store
  // keeps them: an editor mounted again finds both.
  const drafts = useSyncExternalStore(
    subscribeDrafts,
    () => (owner === null ? NO_DRAFTS : keptDrafts(owner)),
    () => NO_DRAFTS,
  );
  const saving = useSyncExternalStore(subscribeDrafts, () => owner !== null && isWriting(owner), () => false);
  const setDrafts = useCallback((change: (all: Drafts) => Drafts) => {
    if (owner !== null) updateDrafts(owner, change);
  }, [owner]);

  const reload = useCallback(async () => {
    const listed = await listKanbanPipelines();
    if (listed.ok) {
      const { builtin, mine } = orderPipelines(listed.value);
      setPipelines([...builtin, ...mine]);
      setError(null);
    } else {
      setError(listed.error);
    }
    setLoading(false);
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  // A write that ends — this editor's, or one an earlier mount of the page
  // started — has changed the list: read it again.
  // A conflict reload holds the same lock but changed nothing, and read the
  // list itself: its end reads nothing more (a failed read would otherwise
  // be read again as the page's error, taking the conflict off the screen).
  const wasSaving = useRef(saving);
  const lockWasReload = useRef(false);
  useEffect(() => {
    if (wasSaving.current && !saving && !lockWasReload.current) void reload();
    if (!saving) lockWasReload.current = false;
    wasSaving.current = saving;
  }, [saving, reload]);

  // The step kinds and proofs plugins provide: read with the list, so a
  // plugin enabled since shows up on the next reload.
  useEffect(() => {
    let cancelled = false;
    void readPipelineExtensions().then((read) => { if (!cancelled) setExtensions(read); });
    return () => { cancelled = true; };
  }, [pipelines]);

  useEffect(() => {
    if (!query.project) return;
    let cancelled = false;
    void readProjectRoleAgents(query.project).then((resolved) => { if (!cancelled) setAgents(resolved); });
    return () => { cancelled = true; };
  }, [query.project]);

  const savedById = useMemo(() => new Map(pipelines.map((p) => [p.id, p])), [pipelines]);
  const dirtyIds = useMemo(
    // A draft of a pipeline no longer listed (deleted elsewhere) is nothing to save.
    () => [...drafts].filter(([id, draft]) => id === NEW_PIPELINE_ID || (savedById.has(id) && hasChanges(savedById.get(id), draft)))
      .map(([id]) => id),
    [drafts, savedById],
  );

  // The list as the person sees it: each pipeline with its draft, then the new one.
  const shown = useMemo(() => {
    const listed = pipelines.map((p) => drafts.get(p.id) ?? p);
    const fresh = drafts.get(NEW_PIPELINE_ID);
    return fresh ? [...listed, fresh] : listed;
  }, [pipelines, drafts]);

  // A pipeline that is not (or no longer) listed falls back to the first one.
  const selected = useMemo(
    () => shown.find((p) => p.id === selectedId) ?? shown[0] ?? null,
    [shown, selectedId],
  );
  const stepId = selected?.steps.some((s) => s.id === selectedStepId) ? selectedStepId : firstStep(selected);
  const readOnly = !canEdit || !selected || selected.builtin;
  const note = (selected && notes.get(selected.id)) || NO_NOTE;

  useLeaveGuard(dirtyIds.length > 0);

  const select = useCallback((id: string) => {
    setSelectedId(id);
    setSelectedStepId(null);
  }, []);

  const setNote = useCallback((id: string, next: WriteNote | null) => {
    setNotes((all) => {
      if (!next && !all.has(id)) return all;
      const rest = new Map(all);
      if (next) rest.set(id, next);
      else rest.delete(id);
      return rest;
    });
  }, []);

  const dropDraft = useCallback((id: string) => {
    setDrafts((all) => withoutDraft(all, id));
  }, [setDrafts]);

  const edit = useCallback((next: { name: string; steps: PipelineStepView[] }) => {
    // The store is read, not `saving`: a change in the same frame as a save sees it.
    if (readOnly || !selected || owner === null || isWriting(owner)) return;
    const id = selected.id;
    setDrafts((all) => withDraft(all, id, { ...(all.get(id) ?? selected), name: next.name, steps: next.steps }));
  }, [readOnly, selected, owner, setDrafts]);

  /** Starts a write of the account, whose it is; null while one is in
   *  flight, here or from an earlier mount of the page. */
  const begin = useCallback((): string | null => (owner !== null && beginWrite(owner) ? owner : null), [owner]);

  const save = useCallback(async (): Promise<boolean> => {
    if (readOnly || !selected) return false;
    const who = begin();
    if (who === null) return false;
    const id = selected.id;
    const sent = selected;
    const body = definitionBody(sent);
    try {
      const written = id === NEW_PIPELINE_ID
        ? await createKanbanPipeline(body)
        // The version the draft was read at, never the list's latest.
        : await updateKanbanPipeline(id, { ...body, version: sent.version });
      if (!written.ok) {
        setNote(id, { error: written.error, conflict: written.conflict, issues: written.issues });
        return false;
      }
      setNote(id, null);
      const stored = written.value;
      // The draft goes only if it is still the one that was sent: one that
      // changed meanwhile keeps its changes, moved onto the stored version.
      // Through the store, for the account that saved: this editor may be
      // gone, and the one mounted since must not offer the draft again.
      updateDrafts(who, (all) => {
        const current = all.get(id);
        if (!current) return all;
        const rest = withoutDraft(all, id);
        if (current === sent || !hasChanges(stored, current)) return rest;
        return withDraft(rest, stored.id, { ...current, id: stored.id, version: stored.version, owner_user_id: stored.owner_user_id });
      });
      // The stored pipeline at once; the end of the write reads the list again.
      setPipelines((all) => listWith(all, stored));
      if (id === NEW_PIPELINE_ID) setSelectedId(stored.id);
      return true;
    } finally {
      endWrite(who);
    }
  }, [readOnly, selected, begin, setNote]);

  const discard = useCallback(() => {
    if (!selected) return;
    dropDraft(selected.id);
    setNote(selected.id, null);
  }, [selected, dropDraft, setNote]);

  const resolveConflict = useCallback(async (): Promise<boolean> => {
    if (!selected) return false;
    // The read holds the account's write: while it runs, `saving` disables
    // Reload and every edit, so a second click cannot start another read and
    // nothing is typed into a draft about to go.
    const who = begin();
    if (who === null) return false;
    // The pipeline that conflicted, whatever is selected once the list is read,
    // and the draft the person agreed to give up.
    const id = selected.id;
    const agreed = keptDrafts(who).get(id);
    try {
      const listed = await listKanbanPipelines();
      if (!listed.ok) {
        // Said on the conflict, not as the page's error: the page keeps the
        // draft on screen, and the conflict its way to try again.
        setNote(id, { error: listed.error, conflict: true, issues: [] });
        return false;
      }
      const { builtin, mine } = orderPipelines(listed.value);
      setPipelines([...builtin, ...mine]);
      setError(null);
      // Only that draft: one that changed meanwhile is not what was agreed to.
      updateDrafts(who, (all) => (all.get(id) === agreed ? withoutDraft(all, id) : all));
      setNote(id, null);
      return true;
    } finally {
      lockWasReload.current = true;
      endWrite(who);
    }
  }, [selected, begin, setNote]);

  const create = useCallback((name: string) => {
    if (!canEdit) return;
    setDrafts((all) => (all.has(NEW_PIPELINE_ID) ? all : withDraft(all, NEW_PIPELINE_ID, newPipelineDraft(name))));
    setSelectedId(NEW_PIPELINE_ID);
    setSelectedStepId(null);
  }, [canEdit, setDrafts]);

  const duplicate = useCallback(async (id: string, name?: string): Promise<boolean> => {
    if (!canEdit || id === NEW_PIPELINE_ID) return false;
    const who = begin();
    if (who === null) return false;
    try {
      const copy = await duplicateKanbanPipeline(id, name ? { name } : {});
      if (!copy.ok) { setNote(id, { error: copy.error, conflict: false, issues: copy.issues }); return false; }
      setNote(id, null);
      setPipelines((all) => listWith(all, copy.value));
      setSelectedId(copy.value.id);
      setSelectedStepId(null);
      return true;
    } finally {
      endWrite(who);
    }
  }, [canEdit, begin, setNote]);

  const remove = useCallback(async (id: string): Promise<boolean> => {
    if (!canEdit || owner === null || isWriting(owner)) return false;
    if (id === NEW_PIPELINE_ID) { dropDraft(id); setNote(id, null); return true; }
    if (savedById.get(id)?.builtin) return false;
    const who = begin();
    if (who === null) return false;
    try {
      const gone = await deleteKanbanPipeline(id);
      if (!gone.ok) { setNote(id, { error: gone.error, conflict: false, issues: [] }); return false; }
      updateDrafts(who, (all) => withoutDraft(all, id));
      setNote(id, null);
      setPipelines((all) => all.filter((p) => p.id !== id));
      return true;
    } finally {
      endWrite(who);
    }
  }, [canEdit, owner, begin, savedById, dropDraft, setNote]);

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
    extensions,
    canEdit,
    readOnly,
    reload,
    dirty: !!selected && dirtyIds.includes(selected.id),
    dirtyIds,
    edit,
    save,
    discard,
    resolveConflict,
    create,
    duplicate,
    remove,
    saving,
    conflict: note.conflict,
    writeError: note.error,
    issues: note.issues,
  }), [shown, loading, error, selected, select, stepId, query.project, agents, extensions, canEdit, readOnly, reload, dirtyIds, edit, save,
    discard, resolveConflict, create, duplicate, remove, saving, note]);

  return (
    <PipelineEditorProvider value={value}>
      {occupant && !occupant.fallback ? <SlotSingle name={PIPELINE_EDITOR_SLOT} /> : <ProductPipelineEditor />}
    </PipelineEditorProvider>
  );
}
