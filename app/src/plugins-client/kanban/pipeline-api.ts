/**
 * Reads and writes of the Kanban pipelines through the app's same-origin proxy
 * (`app/api/ui/kanban/pipelines`), which forwards the session cookie: the
 * daemon answers with what the signed-in account may see (the built-ins, then
 * its own pipelines).
 */
import { apiErrorMessage, responseErrorMessage } from '@/lib/api-error';
import { readIssues, type PipelineIssue } from './pipeline-edit-model';
import type { KanbanPipelineView, PipelineExtensions, PipelineStepView } from './pipeline-types';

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
    // No prototype: a role is a name the person chose, and the editor looks
    // it up here (`constructor` must not read `Object.prototype`).
    const out: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [role, preview] of Object.entries(body.resolved ?? {})) {
      if (typeof preview?.agent === 'string' && preview.agent) out[role] = preview.agent;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * What a write answers: the pipeline as stored, or why not. `conflict`: the
 * pipeline changed elsewhere since it was read (a PATCH answering 409); a
 * POST's 409 (no free id left for the name) is a plain refusal the person
 * fixes by renaming, never a stale version to reload. `issues`: a refused
 * definition (400), each issue naming its step and field.
 */
export type Write =
  | { ok: true; value: KanbanPipelineView }
  | { ok: false; error: string; status: number; conflict: boolean; issues: PipelineIssue[] };

async function write(url: string, method: 'POST' | 'PATCH', body: unknown): Promise<Write> {
  try {
    const res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      const json = (await res.json()) as { pipeline?: KanbanPipelineView };
      if (json.pipeline) return { ok: true, value: json.pipeline };
      return { ok: false, error: apiErrorMessage(json, { status: res.status }), status: res.status, conflict: false, issues: [] };
    }
    const json: unknown = await res.json().catch(() => null);
    return {
      ok: false,
      error: apiErrorMessage(json, { status: res.status }),
      status: res.status,
      conflict: method === 'PATCH' && res.status === 409,
      issues: res.status === 400 ? readIssues(json) : [],
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), status: 0, conflict: false, issues: [] };
  }
}

/** Creates a pipeline owned by the account: the daemon derives its id from the name. */
export function createKanbanPipeline(body: { name: string; steps: PipelineStepView[] }): Promise<Write> {
  return write(BASE, 'POST', body);
}

/** Saves a pipeline from the version it was read at: a newer stored one answers 409. */
export function updateKanbanPipeline(id: string, body: { name: string; steps: PipelineStepView[]; version: number }): Promise<Write> {
  return write(`${BASE}/${encodeURIComponent(id)}`, 'PATCH', body);
}

/** Copies a built-in or an own pipeline into a new one of the account. */
export function duplicateKanbanPipeline(id: string, body: { name?: string } = {}): Promise<Write> {
  return write(`${BASE}/${encodeURIComponent(id)}/duplicate`, 'POST', body);
}

export async function deleteKanbanPipeline(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await fetch(`${BASE}/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) return { ok: false, error: await responseErrorMessage(res) };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The step kinds and proofs plugins provide now (`/api/kanban/pipeline-extensions`):
 * what the "+" after the part stack offers and the inspector draws. Empty
 * when it cannot be read: the editor then offers the built-ins only.
 */
export async function readPipelineExtensions(): Promise<PipelineExtensions> {
  try {
    const res = await fetch('/api/ui/kanban/pipeline-extensions', { cache: 'no-store' });
    if (!res.ok) return { kinds: [], proofs: [] };
    const body = (await res.json()) as Partial<PipelineExtensions>;
    return { kinds: Array.isArray(body.kinds) ? body.kinds : [], proofs: Array.isArray(body.proofs) ? body.proofs : [] };
  } catch {
    return { kinds: [], proofs: [] };
  }
}
