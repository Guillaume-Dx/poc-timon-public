/**
 * The wakes stored before wakes had a parent get the one their first turn's
 * receipt proves, and only that one: a doubt leaves the row parentless.
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';

const { db } = await import('./db.js');
const { backfillWakeParents, backfillWakeParentsOnce } = await import('./wake-parent-backfill.js');

const OWNER = 'user-1';
let clock = 1_000_000;

function mission(
  agent: string,
  opts: { channel?: string; owner?: string | null; task?: string; parent?: string } = {},
): string {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO missions (id, agent_name, mission, status, started_at, source_channel, owner_user_id, task_id, parent_mission_id)
     VALUES (?, ?, 'brief', 'completed', ?, ?, ?, ?, ?)`,
  ).run(id, agent, (clock += 10), opts.channel ?? 'web', opts.owner === undefined ? OWNER : opts.owner,
    opts.task ?? null, opts.parent ?? null);
  return id;
}

function task(creator: string | null, status: string, series: string | null = randomUUID()): string {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO tasks (id, title, agent_name, status, created_at, updated_at, series_id, creator_mission_id)
     VALUES (?, 'task', 'coder', ?, 0, 0, ?, ?)`,
  ).run(id, status, series, creator);
  return id;
}

function message(from: string, opts: { agent?: string; to?: string; kind?: string; payload?: unknown } = {}): string {
  const id = randomUUID();
  const payload = typeof opts.payload === 'string' ? opts.payload : JSON.stringify(opts.payload ?? { kind: 'task_closed' });
  db.prepare(
    `INSERT INTO agent_messages (id, from_mission, from_agent, to_agent, kind, payload, created_at, status, owner_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'picked', ?)`,
  ).run(id, from, opts.agent ?? 'coder', opts.to ?? 'timon.main', opts.kind ?? 'notification', payload, clock, OWNER);
  return id;
}

/** A wake whose first turn delivered `ids` (no receipt when `ids` is null). */
function wake(ids: string[] | null, agent = 'timon.main'): string {
  const id = mission(agent, { channel: 'wake' });
  const origin = ids ? { kind: 'agent', from: 'coder', message_ids: ids } : { kind: 'agent', from: 'coder' };
  db.prepare(`INSERT INTO events (mission_id, type, timestamp, payload) VALUES (?, 'user', ?, ?)`)
    .run(id, clock, JSON.stringify({ message: { content: 'digest' }, origin }));
  return id;
}

/** The return of a closed task of a series piloted by `pilot`. */
function closedReturn(pilot: string, status = 'DONE'): string {
  const t = task(pilot, status);
  return message(mission('coder', { task: t }));
}

const parentOf = (id: string) =>
  db.prepare(`SELECT parent_mission_id, parent_agent FROM missions WHERE id = ?`).get(id) as {
    parent_mission_id: string | null;
    parent_agent: string | null;
  };

test('the backfill ran once when the database opened, and does not run again', () => {
  assert.ok(db.prepare(`SELECT 1 FROM data_backfills WHERE name = 'wake-parents'`).get());
  const pilot = mission('timon.main');
  const w = wake([closedReturn(pilot)]);
  backfillWakeParentsOnce(db);
  assert.equal(parentOf(w).parent_mission_id, null);
});

test('a wake that carried a closed task return goes under the series pilot, for placement only', () => {
  const pilot = mission('timon.main');
  const w = wake([closedReturn(pilot), closedReturn(pilot, 'FAILED')]);
  backfillWakeParents(db);
  assert.deepEqual(parentOf(w), { parent_mission_id: pilot, parent_agent: null });
});

test('a wake answering a request outside any series goes under the mission that sent it', () => {
  const sender = mission('ext.reviewer');
  const w = wake([message(sender, { agent: 'ext.reviewer', kind: 'request', payload: 'Can you check this?' })]);
  backfillWakeParents(db);
  assert.equal(parentOf(w).parent_mission_id, sender);
});

test('a request a task mission sent to another agent goes under that task mission', () => {
  const pilot = mission('timon.main');
  const sender = mission('coder', { task: task(pilot, 'IN_PROGRESS'), parent: pilot });
  const w = wake([message(sender, { kind: 'request', to: 'ext.reviewer', payload: 'Review?' })], 'ext.reviewer');
  backfillWakeParents(db);
  assert.equal(parentOf(w).parent_mission_id, sender);
});

test('a doubt leaves the wake without a parent', () => {
  const pilot = mission('timon.main');
  const other = mission('timon.main');
  const noReceipt = wake(null);
  // Blocked, then handed over: the pilot the wake saw is unknown.
  const liveTask = wake([message(mission('coder', { task: task(pilot, 'BLOCKED') }))]);
  const handedOver = wake([message(mission('coder', { task: task(other, 'IN_PROGRESS'), parent: pilot }), {
    kind: 'request', payload: 'Still on it?',
  })]);
  const twoPilots = wake([closedReturn(pilot), closedReturn(other)]);
  const unknownMessage = wake([randomUUID()]);
  const w = wake([]);
  const laterPilot = mission('timon.main');
  db.prepare(`UPDATE missions SET started_at = ? WHERE id = ?`).run(clock + 1_000, laterPilot);
  const pilotBornAfter = wake([closedReturn(laterPilot)]);
  const twoRequests = wake([
    message(mission('ext.reviewer'), { kind: 'request', payload: 'a' }),
    message(mission('ext.reviewer'), { kind: 'request', payload: 'b' }),
  ]);
  const daemon = mission('timon.main', { channel: 'system' });
  const fromDaemon = wake([message(daemon, { agent: 'timon.main', kind: 'request', payload: 'd' })]);
  const otherOwner = mission('ext.reviewer', { owner: 'user-2' });
  const crossOwner = wake([message(otherOwner, { kind: 'request', payload: 'c' })]);
  backfillWakeParents(db);
  for (const id of [noReceipt, liveTask, handedOver, twoPilots, unknownMessage, w, pilotBornAfter, twoRequests, fromDaemon, crossOwner]) {
    assert.equal(parentOf(id).parent_mission_id, null, id);
  }
});

test('a pilot of another agent only takes a work return, as when the wake was spawned', () => {
  const pilot = mission('other.main');
  const sender = mission('coder', { task: task(pilot, 'IN_PROGRESS'), parent: pilot });
  const w = wake([message(sender, { kind: 'msg', payload: 'FYI' })]);
  backfillWakeParents(db);
  assert.equal(parentOf(w).parent_mission_id, null);
  const r = wake([closedReturn(pilot)]);
  backfillWakeParents(db);
  assert.equal(parentOf(r).parent_mission_id, pilot);
});

test('a plugin mission and a wake already placed are left as they are; a second run changes nothing', () => {
  const caller = mission('timon.main');
  const plugin = mission('acme-studio.main', { channel: 'plugin:acme-studio', owner: 'plugin:acme-studio' });
  const placed = wake([closedReturn(mission('timon.main'))]);
  db.prepare(`UPDATE missions SET parent_mission_id = ? WHERE id = ?`).run(caller, placed);
  backfillWakeParents(db);
  assert.equal(parentOf(plugin).parent_mission_id, null);
  assert.equal(parentOf(placed).parent_mission_id, caller);
  assert.equal(backfillWakeParents(db), 0);
});
