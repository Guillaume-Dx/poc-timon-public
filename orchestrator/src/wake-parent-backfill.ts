/**
 * Places the wake missions created before wakes had a parent under the
 * mission the live rule would have given them (`wake.ts flushWakeInner`):
 * the pilot of the series their returns came from, else the mission that sent
 * the request they answered.
 *
 * Nothing is guessed. The messages a wake delivered are read from the receipt
 * of its first turn (`origin.message_ids`); a wake without one, a pilot that
 * may have changed since, or two possible parents leave the row parentless.
 * A series handover rewrites the `creator_mission_id` of the live tasks
 * (`PENDING`, `IN_PROGRESS`, `BLOCKED`), so today's value only proves the
 * pilot the wake saw when it cannot have moved since: a work return of a task
 * that was already closed when it woke the agent, or a task whose creator is
 * still the one the dispatcher copied into its mission's parent.
 *
 * Plugin missions stay as they are: the mission whose token called the plugin
 * was never recorded before `callerMissionId`, so no parent can be proved.
 *
 * Placement only, like the live rule: `parent_agent` stays NULL, so no wake is
 * ever reported back as a delegation, and the trace is left as it was.
 */
import type Database from 'better-sqlite3';
import { WAKE_SENDER } from './user-origin.js';

/** Name of this backfill in `data_backfills`, which keeps it to one run. */
const BACKFILL = 'wake-parents';

/** Task statuses a series handover rewrites (`remapSeriesStmt` in `db.ts`). */
const LIVE_TASK = new Set(['PENDING', 'IN_PROGRESS', 'BLOCKED']);

/** Payload kinds of a work return (`wake-digest.ts RETURN_KINDS`). */
const RETURN_KINDS = new Set(['mission_complete', 'task_closed']);

type WakeRow = { id: string; agent_name: string; started_at: number; first_turn: string | null };
type MessageRow = {
  id: string;
  from_mission: string;
  from_agent: string;
  kind: string;
  payload: string;
  owner_user_id: string | null;
  from_task: string | null;
  from_parent: string | null;
};
type TaskRow = { series_id: string | null; status: string; creator_mission_id: string | null };
type MissionRow = {
  id: string;
  agent_name: string;
  owner_user_id: string | null;
  started_at: number;
  source_channel: string | null;
};

function parse(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
}

/** The ids of the messages a wake's first turn delivered, or null without a receipt. */
function deliveredIds(firstTurn: string | null): string[] | null {
  const ids = field(field(parse(firstTurn), 'origin'), 'message_ids');
  if (!Array.isArray(ids) || ids.length === 0) return null;
  return ids.every((id): id is string => typeof id === 'string') ? ids : null;
}

function payloadKind(msg: MessageRow): unknown {
  return field(parse(msg.payload), 'kind');
}

function isWorkReturn(msg: MessageRow): boolean {
  const kind = payloadKind(msg);
  if (typeof kind === 'string' && RETURN_KINDS.has(kind)) return true;
  return msg.from_agent === WAKE_SENDER && kind === 'wake_recap';
}

function sameAgent(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Set the proven parents of parentless wakes. Idempotent; returns the rows placed. */
export function backfillWakeParents(db: Database.Database): number {
  const wakes = db.prepare(
    `SELECT m.id, m.agent_name, m.started_at,
            (SELECT e.payload FROM events e WHERE e.mission_id = m.id AND e.type = 'user'
              ORDER BY e.id LIMIT 1) AS first_turn
       FROM missions m
      WHERE m.source_channel = 'wake' AND m.parent_mission_id IS NULL`,
  ).all() as WakeRow[];
  const messageStmt = db.prepare(
    `SELECT am.id, am.from_mission, am.from_agent, am.kind, am.payload, am.owner_user_id,
            fm.task_id AS from_task, fm.parent_mission_id AS from_parent
       FROM agent_messages am LEFT JOIN missions fm ON fm.id = am.from_mission
      WHERE am.id = ?`,
  );
  const taskStmt = db.prepare(`SELECT series_id, status, creator_mission_id FROM tasks WHERE id = ?`);
  const missionStmt = db.prepare(`SELECT id, agent_name, owner_user_id, started_at, source_channel FROM missions WHERE id = ?`);
  const update = db.prepare(`UPDATE missions SET parent_mission_id = ? WHERE id = ? AND parent_mission_id IS NULL`);

  const task = (id: string | null) => (id ? taskStmt.get(id) as TaskRow | undefined : undefined);
  const mission = (id: string | null) => (id ? missionStmt.get(id) as MissionRow | undefined : undefined);
  /** A parent the wake could have had: another conversation, born before it.
   *  The `system` rows only hold what the daemon sends (notify.ts, wake.ts). */
  const before = (parent: MissionRow, wake: WakeRow) =>
    parent.id !== wake.id && parent.started_at < wake.started_at && parent.source_channel !== 'system';

  function parentOf(wake: WakeRow): string | null {
    const ids = deliveredIds(wake.first_turn);
    if (!ids) return null;
    const messages = ids.map((id) => messageStmt.get(id) as MessageRow | undefined);
    if (messages.some((m) => !m)) return null;
    const delivered = messages as MessageRow[];

    // The series pilot, as `workSeriesOf` read it when the wake was spawned.
    const pilots = new Set<string>();
    for (const msg of delivered) {
      let source = task(msg.from_task);
      if (!source?.series_id && msg.from_agent === WAKE_SENDER) {
        const recapTask = field(parse(msg.payload), 'task_id');
        if (payloadKind(msg) === 'wake_recap' && typeof recapTask === 'string') source = task(recapTask);
      }
      if (!source?.series_id) continue;
      // A recap whose task names no creator went to the series' pilot of the
      // day, unknown today.
      if (!source.creator_mission_id) return null;
      const frozen = isWorkReturn(msg) && !LIVE_TASK.has(source.status);
      const unmoved = msg.from_task !== null && source.creator_mission_id === msg.from_parent;
      if (!frozen && !unmoved) return null;
      const pilot = mission(source.creator_mission_id);
      if (!pilot) continue;
      const serves = sameAgent(pilot.agent_name, wake.agent_name)
        || (isWorkReturn(msg) && pilot.owner_user_id === msg.owner_user_id);
      if (!serves) continue;
      if (!before(pilot, wake)) return null;
      pilots.add(pilot.id);
    }
    if (pilots.size > 1) return null;
    if (pilots.size === 1) return [...pilots][0]!;

    // A request answered outside any series: the mission that sent it.
    const [request] = delivered;
    if (delivered.length !== 1 || !request || request.kind !== 'request' || request.from_agent === WAKE_SENDER) return null;
    const sender = mission(request.from_mission);
    return sender && before(sender, wake) && sender.owner_user_id === request.owner_user_id ? sender.id : null;
  }

  let placed = 0;
  db.transaction(() => {
    for (const wake of wakes) {
      const parent = parentOf(wake);
      if (parent) placed += update.run(parent, wake.id).changes;
    }
  })();
  return placed;
}

/**
 * Run the backfill once per database. It is idempotent on its own; the marker
 * only spares every later boot a scan of the wakes that stay parentless.
 */
export function backfillWakeParentsOnce(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS data_backfills (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)`);
  if (db.prepare(`SELECT 1 FROM data_backfills WHERE name = ?`).get(BACKFILL)) return;
  db.transaction(() => {
    backfillWakeParents(db);
    db.prepare(`INSERT INTO data_backfills (name, applied_at) VALUES (?, ?)`).run(BACKFILL, Date.now());
  })();
}
