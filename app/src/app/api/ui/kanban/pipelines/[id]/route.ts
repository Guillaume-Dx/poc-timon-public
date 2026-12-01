/**
 * Same-origin proxy to one Kanban pipeline: read, change (with its version),
 * delete. Authentication: the session cookie only; the daemon judges the
 * rights (`kanban:read`, `kanban-pipelines:manage`) and the owner rules, a
 * pipeline someone else owns answering 404.
 */
import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ id: string }> };

export async function GET(_req: Request, props: Props): Promise<Response> {
  const { id } = await props.params;
  return proxyJson('GET', `/api/kanban/pipelines/${encodeURIComponent(id)}`);
}

export async function PATCH(req: Request, props: Props): Promise<Response> {
  const { id } = await props.params;
  const body = await req.json().catch(() => ({}));
  return proxyJson('PATCH', `/api/kanban/pipelines/${encodeURIComponent(id)}`, body);
}

export async function DELETE(_req: Request, props: Props): Promise<Response> {
  const { id } = await props.params;
  return proxyJson('DELETE', `/api/kanban/pipelines/${encodeURIComponent(id)}`);
}
