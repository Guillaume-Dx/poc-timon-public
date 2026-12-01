import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The computers an agent of this daemon can be sent to (their desktop's state and whether they are connected),
 * read by the signed-in person. The daemon refuses every token: only a person sees the list.
 */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/computer/hosts');
}
