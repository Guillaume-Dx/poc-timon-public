'use client';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { SlotSingle, useSlotEntries } from '@/lib/plugin-host/render';
import { PIPELINE_EDITOR_SLOT } from '@/lib/plugin-host/slots';
import { listKanbanPipelines, readProjectRoleAgents } from './pipeline-api';
import { PipelineEditorProvider, type PipelineEditorValue } from './pipeline-editor-context';
import { orderPipelines } from './pipeline-editor-model';
import type { KanbanPipelineView } from './pipeline-types';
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

/**
 * The editor of the Kanban pipelines: the occupant of `kanban.pipeline.editor`
 * — the plugin that took it, else the product's editor —, fed by this host.
 * The product's editor is painted directly while no plugin claims the slot,
 * as `KanbanCardHost` does: the page still works with the slot empty, and the
 * registered fallback, loaded on demand, never leaves a blank page while its
 * chunk arrives.
 */
export function PipelineEditorHost(): ReactElement {
  const occupant = useSlotEntries(PIPELINE_EDITOR_SLOT)[0];
  const [query] = useState(() => readEditorQuery(typeof window === 'undefined' ? '' : window.location.search));
  const [pipelines, setPipelines] = useState<KanbanPipelineView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(query.pipeline);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [agents, setAgents] = useState<Record<string, string>>({});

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

  // A pipeline that is not (or no longer) listed falls back to the first one.
  const selected = useMemo(
    () => pipelines.find((p) => p.id === selectedId) ?? pipelines[0] ?? null,
    [pipelines, selectedId],
  );
  const stepId = selected?.steps.some((s) => s.id === selectedStepId) ? selectedStepId : firstStep(selected);

  const select = useCallback((id: string) => {
    setSelectedId(id);
    setSelectedStepId(null);
  }, []);

  const value = useMemo<PipelineEditorValue>(() => ({
    pipelines,
    loading,
    error,
    selected,
    select,
    selectedStepId: stepId,
    selectStep: setSelectedStepId,
    project: query.project,
    agents,
    readOnly: true,
    reload,
  }), [pipelines, loading, error, selected, select, stepId, query.project, agents, reload]);

  return (
    <PipelineEditorProvider value={value}>
      {occupant && !occupant.fallback ? <SlotSingle name={PIPELINE_EDITOR_SLOT} /> : <ProductPipelineEditor />}
    </PipelineEditorProvider>
  );
}
