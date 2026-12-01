import { isMachineId } from '@/lib/machines/machine-id';
import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The requests of remote agents the policy refused, waiting for this computer's person. */
export async function GET(_req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  if (!isMachineId(params.id)) return Response.json({ error: 'machine not found' }, { status: 404, headers: { 'cache-control': 'no-store' } });
  return proxyJson('GET', `/api/machines/${encodeURIComponent(params.id)}/computer-requests`);
}
