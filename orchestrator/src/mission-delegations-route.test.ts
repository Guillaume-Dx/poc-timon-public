/**
 * What the pilot sees of its own delegations.
 *
 * The two states that make a line appear and disappear are persisted, not
 * inferred: `parent_mission_id` (set by `setMissionLineage`) and
 * `return_notified` (set by `mission-return.ts` when the work comes back).
 * The route is exercised over HTTP because the filter is the whole feature —
 * a child whose return has been delivered must vanish, and a finished child
 * must never linger.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-delegations-route-test-'));

const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');

type Delegation = { id: string; agent_name: string; excerpt: string; started_at: number };

async function get(path: string): Promise<{ status: number; body: { delegations?: Delegation[] } }> {
  const app = express();
  app.use(express.json());
  registerRoutes(app);
  const server = app.listen(0);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const r = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: r.status, body: (await r.json()) as { delegations?: Delegation[] } };
  } finally {
    server.close();
  }
}

const parent = randomUUID();
dbApi.createMission(parent, 'timon.main', 'orchestrate');

function child(mission: string): string {
  const id = randomUUID();
  dbApi.createMission(id, 'timon.coder', mission);
  dbApi.setMissionLineage(id, { parentMissionId: parent, parentAgent: 'timon.main' });
  return id;
}

test('lists only the children still awaiting their return', async () => {
  const waiting = child('  first\n  brief  ');
  const answered = child('second brief');
  const finished = child('third brief');
  dbApi.markMissionReturnNotified(answered);
  dbApi.finishMission(finished, 'completed', 0);

  const r = await get(`/api/missions/${parent}/delegations`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.delegations?.map((d) => d.id), [waiting]);
  const only = r.body.delegations![0]!;
  assert.equal(only.agent_name, 'timon.coder');
  // Whitespace collapsed: a multi-line brief must not paint as a blank strip.
  assert.equal(only.excerpt, 'first brief');
  assert.ok(only.started_at > 0);
});

test('a child whose TASK already reported is gone, though its process lives on', async () => {
  // `enqueueMissionReturn` returns early on that path and never sets the
  // mission marker: reading `return_notified` alone would keep the line until
  // the idle reap.
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'ship the thing', 'timon.coder');
  const withTask = randomUUID();
  dbApi.createMission(withTask, 'timon.coder', 'fifth brief');
  dbApi.setMissionLineage(withTask, { parentMissionId: parent, parentAgent: 'timon.main', taskId });

  const before = await get(`/api/missions/${parent}/delegations`);
  assert.ok(before.body.delegations?.some((d) => d.id === withTask));

  dbApi.markTaskReturnNotified(taskId);
  const after = await get(`/api/missions/${parent}/delegations`);
  assert.equal(after.body.delegations?.some((d) => d.id === withTask), false);
});

test('a child no return will come from is nested, never listed as a delegation', async () => {
  // A wake of the pilot's own agent and a plugin's mission are placed under the
  // pilot for the Missions widget only: `enqueueMissionReturn` skips both, so
  // listing them would leave a line waiting for a return that never comes.
  const wake = randomUUID();
  dbApi.createMission(wake, 'timon.main', 'digest', { channel: 'wake', meta: { parent_agent: 'timon.main' } });
  dbApi.setMissionLineage(wake, { parentMissionId: parent });
  const placed = randomUUID();
  dbApi.createMission(placed, 'growth.main', 'plugin job', { channel: 'plugin:growth' });
  dbApi.setMissionLineage(placed, { parentMissionId: parent });
  const self = randomUUID();
  dbApi.createMission(self, 'timon.main', 'self delegation');
  dbApi.setMissionLineage(self, { parentMissionId: parent, parentAgent: 'timon.main' });

  const r = await get(`/api/missions/${parent}/delegations`);
  const listed = new Set(r.body.delegations?.map((d) => d.id));
  for (const id of [wake, placed, self]) assert.equal(listed.has(id), false);
  assert.ok(listed.size > 0, 'a real delegation is still listed');
});

test('an unknown parent answers 404, never an empty list', async () => {
  const r = await get(`/api/missions/${randomUUID()}/delegations`);
  assert.equal(r.status, 404);
});

test('setting the lineage publishes the arrival of the child', () => {
  const seen: Array<{ missionId: string; parentMissionId: string; agent: string }> = [];
  const onEvent = (ev: { kind: string }) => {
    if (ev.kind === 'mission_child_started') {
      seen.push(ev as unknown as { missionId: string; parentMissionId: string; agent: string });
    }
  };
  bus.on('event', onEvent);
  try {
    const id = child('fourth brief');
    assert.deepEqual(
      seen.map((e) => ({ missionId: e.missionId, parentMissionId: e.parentMissionId, agent: e.agent })),
      [{ missionId: id, parentMissionId: parent, agent: 'timon.coder' }],
    );
  } finally {
    bus.off('event', onEvent);
  }
});
