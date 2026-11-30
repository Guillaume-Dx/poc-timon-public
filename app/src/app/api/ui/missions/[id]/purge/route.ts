import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Deletes a mission for good (TODO #252); `DELETE /api/ui/missions/:id` only stops it. No body. */
export async function POST(_req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  return proxyJson('POST', `/api/missions/${encodeURIComponent(params.id)}/purge`, {});
}
