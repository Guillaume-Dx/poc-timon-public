/**
 * Same-origin proxy to the Kanban pipelines of the signed-in account
 * (`plugins-bundled/kanban/kanban-pipeline-routes.ts`). Authentication: the
 * session cookie names the reader, as for every `/api/ui` route; the daemon
 * judges the rights (`kanban:read` to list, `kanban-pipelines:manage` to
 * create) and answers 401 without a session. The proxy never adds the daemon
 * token. Not the legacy workflow templates of `/api/ui/pipelines`.
 */
import { proxyJson } from '@/lib/ui/proxy';
import { readKanbanPipelineBody } from '@/lib/kanban-pipelines-body';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/kanban/pipelines');
}

export async function POST(req: Request): Promise<Response> {
  const read = await readKanbanPipelineBody(req);
  if (!read.ok) return read.response;
  return proxyJson('POST', '/api/kanban/pipelines', read.body);
}
