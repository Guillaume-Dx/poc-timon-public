import { isMachineId } from '@/lib/machines/machine-id';
import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ id: string }> };

function notFound(): Response {
  return Response.json({ error: 'machine not found' }, { status: 404, headers: { 'cache-control': 'no-store' } });
}

/** What this machine's agents may do on THIS computer. People only: the daemon refuses every token. */
export async function GET(_req: Request, props: Params): Promise<Response> {
  const params = await props.params;
  if (!isMachineId(params.id)) return notFound();
  return proxyJson('GET', `/api/machines/${encodeURIComponent(params.id)}/computer-policy`);
}

/** Replaces the policy; the daemon validates `{ share, agents }` (zod, strict). */
export async function PUT(req: Request, props: Params): Promise<Response> {
  const params = await props.params;
  if (!isMachineId(params.id)) return notFound();
  const raw = await req.json().catch(() => ({})) as Record<string, unknown>;
  return proxyJson('PUT', `/api/machines/${encodeURIComponent(params.id)}/computer-policy`, { share: raw.share, agents: raw.agents });
}
