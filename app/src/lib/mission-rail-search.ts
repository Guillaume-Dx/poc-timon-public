/**
 * The Missions widget's search (`GET /api/ui/missions/find`, TODO #1049).
 *
 * The daemon does the work: it finds the missions the viewer can open by id
 * (full or prefix) and by what was said in them, one row per mission, the
 * excerpt already split into highlighted parts. This module only builds the
 * request and reads the answer defensively: a field an older daemon does not
 * send (`archived`) is simply absent.
 */

/** Keystrokes closer than this make one request. */
export const MISSION_SEARCH_DEBOUNCE_MS = 250;
/** Rows asked for: a narrow widget shows a handful, a person refines the query past that. */
export const MISSION_SEARCH_LIMIT = 30;

export type MissionSearchExcerptPart = { text: string; match: boolean };

export type MissionSearchResult = {
  mission_id: string;
  agent_name: string;
  status: string;
  started_at: number;
  /** When the excerpt was said; the mission's start for an id match. */
  ts: number;
  title: string | null;
  task_id: string | null;
  task_title: string | null;
  /** Start of the brief, for the title fallback (`lib/mission-title.ts`). */
  mission: string;
  match: 'id' | 'text';
  role: 'prompt' | 'user' | 'assistant' | null;
  excerpt: MissionSearchExcerptPart[];
  fragments: number;
  /** The person archived it (TODO #1228): it still answers a search, with a badge. Absent from an older daemon. */
  archived?: boolean;
};

export type MissionSearchAnswer = { results: MissionSearchResult[]; indexing: boolean };

/** The query as the search reads it, or null when the normal list should show. */
export function missionSearchQuery(raw: string): string | null {
  const q = raw.trim();
  return q ? q.slice(0, 500) : null;
}

export function missionSearchUrl(q: string, limit = MISSION_SEARCH_LIMIT): string {
  return `/api/ui/missions/find?${new URLSearchParams({ q, limit: String(limit) })}`;
}

function isResult(value: unknown): value is MissionSearchResult {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<MissionSearchResult>;
  return typeof r.mission_id === 'string' && typeof r.agent_name === 'string' && typeof r.ts === 'number';
}

/** The daemon's answer, rows it cannot read dropped rather than painted half. */
export function readMissionSearchAnswer(body: unknown): MissionSearchAnswer {
  const b = (body && typeof body === 'object' ? body : {}) as { results?: unknown; indexing?: unknown };
  const results = Array.isArray(b.results) ? b.results.filter(isResult) : [];
  return {
    results: results.map((r) => ({ ...r, excerpt: Array.isArray(r.excerpt) ? r.excerpt : [] })),
    indexing: b.indexing === true,
  };
}

export async function fetchMissionSearch(q: string, signal?: AbortSignal): Promise<MissionSearchAnswer> {
  const r = await fetch(missionSearchUrl(q), { cache: 'no-store', signal });
  if (!r.ok) throw new Error(`mission search: ${r.status}`);
  return readMissionSearchAnswer(await r.json());
}
