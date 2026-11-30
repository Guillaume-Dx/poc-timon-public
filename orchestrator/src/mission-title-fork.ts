/**
 * Title of a fork (the Missions widget's "Fork", `mission_fork`, `timon mission
 * fork`): `<source name> (fork)`, written as a `preset` so the one-shot title
 * generation leaves it alone.
 *
 * The source name follows the lists' rule (`app/src/lib/mission-title.ts`): its
 * stored title, else its Kanban task title, else the first line of its brief
 * without the `TASK_ID: <uuid>` preamble. The fork's own brief is the summary
 * kickoff, which would make a poor name.
 */
import { dbApi, type MissionRow } from './db.js';

/** Bound of a preset title, as `setMissionPresetTitle`'s callers cut it. */
const MAX_TITLE_CHARS = 200;
export const FORK_TITLE_SUFFIX = ' (fork)';

function flat(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

/** The name the lists show for `m`, empty when it has none. */
export function missionListName(m: Pick<MissionRow, 'title' | 'mission'>, taskTitle?: string | null): string {
  const own = flat(m.title);
  if (own) return own;
  const task = flat(taskTitle);
  if (task) return task;
  const brief = (m.mission ?? '').replace(/^TASK_ID:\s*[0-9a-f-]{8,}\s*\n+/i, '').trim().split('\n')[0] ?? '';
  return flat(brief);
}

/** `<name> (fork)`, the name cut so the whole fits; null for a nameless source. */
export function forkedMissionTitle(sourceName: string): string | null {
  let head = flat(sourceName);
  // A fork of a fork keeps a single suffix: the row's link carries the lineage.
  while (head.endsWith(FORK_TITLE_SUFFIX)) head = head.slice(0, -FORK_TITLE_SUFFIX.length).trimEnd();
  if (!head) return null;
  const room = MAX_TITLE_CHARS - FORK_TITLE_SUFFIX.length;
  if (head.length > room) head = `${head.slice(0, room - 1).trimEnd()}…`;
  return `${head}${FORK_TITLE_SUFFIX}`;
}

/** The name of a mission as the lists show it, its task title read when it has one. */
export function missionNameOf(m: MissionRow): string {
  const taskTitle = m.task_id ? dbApi.getTask(m.task_id)?.title ?? null : null;
  return missionListName(m, taskTitle);
}

/** The preset title a fork of `source` gets. */
export function forkTitleFor(source: MissionRow): string | null {
  return forkedMissionTitle(missionNameOf(source));
}
