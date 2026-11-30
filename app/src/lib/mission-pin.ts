'use client';

/**
 * A person's own pins (`POST /api/missions/:id/pin`, `/unpin`): per account,
 * kept by the daemon in the same row as the archive. `GET /api/missions` flags
 * each row (`pinned`, `pinned_at`), and with `?pinned=1` adds the pins older
 * than its first page under `pinned_missions`. Archiving unpins.
 */

/** Pins (`true`) or unpins (`false`) a mission for the signed-in person; `false` when refused. */
export async function setMissionPinned(id: string, pinned: boolean): Promise<boolean> {
  try {
    const r = await fetch(`/api/ui/missions/${encodeURIComponent(id)}/${pinned ? 'pin' : 'unpin'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    return r.ok;
  } catch {
    return false;
  }
}
