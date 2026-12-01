/**
 * Same-origin proxy to the duplication of a Kanban pipeline, a built-in
 * included. Authentication: the session cookie only; the daemon requires
 * `kanban-pipelines:manage` and refuses a mission.
 */
import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await props.params;
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', `/api/kanban/pipelines/${encodeURIComponent(id)}/duplicate`, body);
}
