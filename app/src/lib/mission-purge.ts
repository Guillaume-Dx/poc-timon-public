'use client';

/**
 * Deleting a mission for good (TODO #252): `POST /api/missions/:id/purge`
 * takes its conversation, its trace, its search entries and its files, and
 * leaves its tasks and the missions it launched without the link. There is no
 * way back; the archive (`mission-archive.ts`) is the gesture that keeps all.
 */

import type { MissionSummary } from '@/components/chat/chat-types';
import type { ActingUser } from '@/lib/machines/acting-account';

export type MissionPurgeOutcome = 'deleted' | 'running' | 'failed';

/** Deletes the mission; `running` when the daemon refused because it runs. */
export async function purgeMission(id: string): Promise<MissionPurgeOutcome> {
  try {
    const r = await fetch(`/api/ui/missions/${encodeURIComponent(id)}/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (r.ok) return 'deleted';
    return r.status === 409 ? 'running' : 'failed';
  } catch {
    return 'failed';
  }
}

/**
 * Whether the menu offers "Delete": a mission that does not run, owned by the
 * person or seen by a superadmin. Only hides the entry: the route is what
 * refuses. An owner the daemon did not send (older daemon) leaves it to the route.
 */
export function mayPurgeMission(mission: Pick<MissionSummary, 'running' | 'owner'>, viewer: ActingUser | null): boolean {
  if (mission.running || !viewer) return false;
  if (viewer.is_superadmin) return true;
  if (mission.owner === undefined) return true;
  return mission.owner?.id === viewer.id;
}
