/**
 * Titles of delegated missions (TODO #383): a mission an agent delegates from a
 * titled parent is named `<parent title> – <role> – #<n>`, as a `preset`.
 *
 *   role — `config.role` of the agent the child runs on, never read from its
 *          name (a reviewer may be called anything). No role: the segment is left out.
 *   n    — the child's rank among its parent's children, by start time, from 1.
 *
 * Two moments name a child: its spawn, when the parent already has a title; and
 * the parent getting its first title later — the common case, since a
 * conversation delegates during its first turn and its title lands at the end
 * of it. The second pass only fills children that have NO title: a preset, a
 * rename or a title the launcher gave is never replaced. Naming a child
 * announces its title on the bus, which names its own children in turn.
 */
import { dbApi, type MissionRow } from './db.js';
import { loadConfig } from './agent-config.js';

/** Bound of a preset title, as `setMissionPresetTitle`'s callers cut it. */
const MAX_TITLE_CHARS = 200;
const SEPARATOR = ' – ';

/** `<parent title> – <role> – #<n>`, the parent's title cut so the whole fits. */
export function delegatedMissionTitle(parentTitle: string, role: string | null | undefined, rank: number): string {
  const tail = `${role ? `${SEPARATOR}${role}` : ''}${SEPARATOR}#${rank}`;
  const room = MAX_TITLE_CHARS - tail.length;
  const flat = parentTitle.replace(/\s+/g, ' ').trim();
  const head = flat.length > room ? `${flat.slice(0, Math.max(1, room - 1)).trimEnd()}…` : flat;
  return `${head}${tail}`;
}

function agentRole(agentName: string): string | null {
  try { return loadConfig(agentName).role ?? null; } catch { return null; }
}

/** The title a child of `parent` would get, or null when the parent has none. */
function titleFor(parent: MissionRow, child: MissionRow, siblings: MissionRow[]): string | null {
  if (!parent.title) return null;
  const rank = siblings.findIndex((m) => m.id === child.id) + 1;
  if (rank < 1) return null;
  return delegatedMissionTitle(parent.title, agentRole(child.agent_name), rank);
}

/**
 * Names one freshly delegated mission after its parent, if the parent has a
 * title and the child none. Returns whether a title was written.
 */
export function nameDelegatedMission(missionId: string): boolean {
  const child = dbApi.getMission(missionId);
  if (!child?.parent_mission_id || child.title) return false;
  const parent = dbApi.getMission(child.parent_mission_id);
  if (!parent?.title) return false;
  const title = titleFor(parent, child, dbApi.listChildMissions(parent.id));
  if (!title) return false;
  dbApi.setMissionPresetTitle(child.id, title);
  return true;
}

/** Names every untitled child of a parent that just got a title. Returns how many were named. */
export function nameDelegatedChildren(parentMissionId: string): number {
  const parent = dbApi.getMission(parentMissionId);
  if (!parent?.title) return 0;
  const siblings = dbApi.listChildMissions(parent.id);
  let named = 0;
  for (const child of siblings) {
    if (child.title) continue;
    const title = titleFor(parent, child, siblings);
    if (!title) continue;
    dbApi.setMissionPresetTitle(child.id, title);
    named += 1;
  }
  return named;
}
