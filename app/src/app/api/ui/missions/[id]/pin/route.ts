import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Pins a mission at the head of the signed-in person's lists, for them only. No body. */
export async function POST(_req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  return proxyJson('POST', `/api/missions/${encodeURIComponent(params.id)}/pin`, {});
}
