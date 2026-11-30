/**
 * `POST /api/missions/:id/fork`: explicit authentication (an anonymous caller
 * is refused even where the API is open), the body through zod, the same
 * ownership rule as the reads, then a fork on the source's agent by default,
 * named `<source name> (fork)`. The list carries the link back to the source.
 */
import '../../test-home.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

const missionRoutes = await import('./routes.js');
const { dbApi } = await import('../../db.js');
type ForkRunner = import('./routes.js').ForkRunner;

const OWNER = 'user-owner';
const OTHER = 'user-other';
const mine = 'mission-fork-mine';
const theirs = 'mission-fork-theirs';
const forked = 'mission-fork-child';
dbApi.createMission(mine, 'acme.main', 'Plan the release\nwith details', undefined, OWNER);
dbApi.createMission(theirs, 'acme.main', 'chat', undefined, OTHER);
dbApi.setMissionTitle(mine, 'Release plan');

let calls: Parameters<ForkRunner>[0][] = [];
const runFork: ForkRunner = async (opts) => {
  calls.push(opts);
  return { missionId: forked, cached: false };
};

beforeEach(() => { calls = []; });

async function call(
  method: 'GET' | 'POST',
  path: string,
  opts: { anonymous?: boolean; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const app = express();
  app.use(express.json());
  if (!opts.anonymous) {
    app.use((req, _res, next) => {
      req.auth = { kind: 'api-token', user: null, isSuperadmin: false, actorId: OWNER, permissions: ['missions:read'], missionId: null } as never;
      next();
    });
  }
  missionRoutes.registerRoutes(app, undefined, undefined, runFork);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(opts.body ?? {}) } : {}),
    });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  } finally { server.close(); }
}

test('an anonymous caller is refused and nothing is forked', async () => {
  assert.equal((await call('POST', `/api/missions/${mine}/fork`, { anonymous: true })).status, 401);
  assert.deepEqual(calls, []);
});

test('someone else\'s conversation answers 404, as for the reads', async () => {
  assert.equal((await call('POST', `/api/missions/${theirs}/fork`)).status, 404);
  assert.deepEqual(calls, []);
});

test('a malformed body is a 400', async () => {
  assert.equal((await call('POST', `/api/missions/${mine}/fork`, { body: { agent: 42 } })).status, 400);
  assert.equal((await call('POST', `/api/missions/${mine}/fork`, { body: { surprise: true } })).status, 400);
  assert.deepEqual(calls, []);
});

test('no agent keeps the source\'s, and the fork is named after its source', async () => {
  const r = await call('POST', `/api/missions/${mine}/fork`);
  assert.equal(r.status, 200);
  assert.equal(r.json.missionId, forked);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.sourceMissionId, mine);
  assert.equal(calls[0]?.targetAgent, 'acme.main');
  assert.equal(calls[0]?.title, 'Release plan (fork)');
});

test('the caller\'s agent, message and title are kept', async () => {
  const r = await call('POST', `/api/missions/${mine}/fork`, { body: { agent: 'acme.coder', message: 'go on', title: 'Mine' } });
  assert.equal(r.status, 200);
  assert.equal(calls[0]?.targetAgent, 'acme.coder');
  assert.equal(calls[0]?.continuation, 'go on');
  assert.equal(calls[0]?.title, 'Mine');
});

test('the list carries the link to the source and its name, within the viewer\'s scope', async () => {
  const child = 'mission-fork-listed';
  const orphan = 'mission-fork-of-theirs';
  dbApi.createMission(child, 'acme.main', 'kickoff', undefined, OWNER);
  dbApi.setForkedFrom(child, mine);
  dbApi.createMission(orphan, 'acme.main', 'kickoff', undefined, OWNER);
  dbApi.setForkedFrom(orphan, theirs);
  const r = await call('GET', '/api/missions?limit=50');
  assert.equal(r.status, 200);
  const rows = r.json.missions as { id: string; forked_from: string | null; forked_from_title: string | null }[];
  const row = (id: string) => rows.find((m) => m.id === id);
  assert.deepEqual([row(child)?.forked_from, row(child)?.forked_from_title], [mine, 'Release plan']);
  // A source the viewer cannot see lends no name.
  assert.deepEqual([row(orphan)?.forked_from, row(orphan)?.forked_from_title], [theirs, null]);
  assert.equal(row(mine)?.forked_from, null);
});
