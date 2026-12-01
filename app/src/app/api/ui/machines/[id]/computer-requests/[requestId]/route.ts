import { isMachineId } from '@/lib/machines/machine-id';
import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const REQUEST_ID = /^[A-Za-z0-9-]{1,64}$/;

/** Allow or refuse one request: only the decision is forwarded, and only a person of this computer can make it. */
export async function POST(req: Request, props: { params: Promise<{ id: string; requestId: string }> }): Promise<Response> {
  const params = await props.params;
  if (!isMachineId(params.id) || !REQUEST_ID.test(params.requestId)) {
    return Response.json({ error: 'not_found' }, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  const raw = await req.json().catch(() => ({})) as Record<string, unknown>;
  return proxyJson('POST', `/api/machines/${encodeURIComponent(params.id)}/computer-requests/${params.requestId}`, { decision: raw.decision });
}
