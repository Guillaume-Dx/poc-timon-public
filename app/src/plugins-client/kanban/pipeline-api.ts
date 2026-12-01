/**
 * Reads of the Kanban pipelines through the app's same-origin proxy
 * (`app/api/ui/kanban/pipelines`), which forwards the session cookie: the
 * daemon answers with what the signed-in account may see (the built-ins, then
 * its own pipelines).
 */
import { responseErrorMessage } from '@/lib/api-error';
import type { KanbanPipelineView } from './pipeline-types';

export type Read<T> = { ok: true; value: T } | { ok: false; error: string };

const BASE = '/api/ui/kanban/pipelines';

export async function listKanbanPipelines(): Promise<Read<KanbanPipelineView[]>> {
  try {
    const res = await fetch(BASE, { cache: 'no-store' });
    if (!res.ok) return { ok: false, error: await responseErrorMessage(res) };
    const body = (await res.json()) as { pipelines?: KanbanPipelineView[] };
    return { ok: true, value: Array.isArray(body.pipelines) ? body.pipelines : [] };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Who runs each kind of task on `project`, as the daemon resolves it (pin,
 * then the project's agent holding the role, then the naming default; for
 * `doc`, the librarian the doc-task creator would pick): the editor shows the
 * agent beside the role. Empty when it cannot be read.
 */
export async function readProjectRoleAgents(project: string): Promise<Record<string, string>> {
  try {
    const res = await fetch(`/api/ui/projects/${encodeURIComponent(project)}/roles`, { cache: 'no-store' });
    if (!res.ok) return {};
    const body = (await res.json()) as { resolved?: Record<string, { agent?: unknown } | undefined> };
    const out: Record<string, string> = {};
    for (const [role, preview] of Object.entries(body.resolved ?? {})) {
      if (typeof preview?.agent === 'string' && preview.agent) out[role] = preview.agent;
    }
    return out;
  } catch {
    return {};
  }
}
