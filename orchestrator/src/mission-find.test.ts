/**
 * `GET /api/missions/find` — the Missions widget's search.
 *
 * What we protect: an anonymous caller is refused, the query goes through zod,
 * a mission is found by its id (full or prefix) and by what was said in it
 * (AND, exact phrase, prefix), one row per mission with a highlighted excerpt,
 * and nobody finds a mission they could not open.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { RequestAuth } from './users/identity.js';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-mission-find-test-'));

const { dbApi } = await import('./db.js');
const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');
const { excerptParts, groupMissionResults, missionIdPrefix, EXCERPT_OPEN, EXCERPT_CLOSE } = await import('./mission-search-results.js');

type Result = {
  mission_id: string;
  agent_name: string;
  match: 'id' | 'text';
  excerpt: { text: string; match: boolean }[];
  fragments: number;
  mission: string;
};
type Body = { results?: Result[]; error?: string; indexing?: boolean };

async function call(query: string, auth: RequestAuth | null): Promise<{ status: number; body: Body }> {
  const app = express();
  app.use((req, _res, next) => {
    if (auth) req.auth = auth;
    next();
  });
  registerRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/missions/find?${query}`);
    return { status: r.status, body: await r.json() as Body };
  } finally {
    server.close();
  }
}

const ROOT: RequestAuth = { kind: 'api-token', user: null, isSuperadmin: true, permissions: ['*'] };
const asUser = (id: string): RequestAuth => ({ kind: 'api-token', user: null, isSuperadmin: false, actorId: id, permissions: ['missions:read'] });

const say = (id: string, text: string) =>
  dbApi.insertEvent(id, 'assistant', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

const MOBILE = '51e1a754-0000-4000-8000-000000000001';
const BILLING = '51e1b000-0000-4000-8000-000000000002';
const THEIRS = '9a0b0c0d-0000-4000-8000-000000000003';
dbApi.createMission(MOBILE, 'acme.main', 'plan the mobile apps', undefined, 'user-a');
say(MOBILE, 'the mobile apps ship with React Native');
say(MOBILE, 'the mobile apps need push notifications');
dbApi.createMission(BILLING, 'acme.coder', 'refactor the billing worker', undefined, 'user-a');
say(BILLING, 'the billing worker retries on rate limit');
dbApi.createMission(THEIRS, 'acme.main', 'secret mobile roadmap', undefined, 'user-b');

test('an anonymous caller is refused', async () => {
  const r = await call('q=mobile', null);
  assert.equal(r.status, 401);
  assert.equal(r.body.results, undefined);
});

test('the query goes through zod: empty, too long, unknown field or bad limit is a 400', async () => {
  assert.equal((await call('q=', ROOT)).status, 400);
  assert.equal((await call('q=%20%20', ROOT)).status, 400);
  assert.equal((await call(`q=${'a'.repeat(501)}`, ROOT)).status, 400);
  assert.equal((await call('q=mobile&limit=0', ROOT)).status, 400);
  assert.equal((await call('q=mobile&limit=x', ROOT)).status, 400);
  assert.equal((await call('q=mobile&token=x', ROOT)).status, 400);
  assert.equal((await call('q=mobile&q=apps', ROOT)).status, 400);
});

test('several words are an AND, one row per mission, with a highlighted excerpt', async () => {
  const r = await call('q=mobile%20apps', asUser('user-a'));
  assert.equal(r.status, 200);
  const results = r.body.results ?? [];
  assert.deepEqual(results.map((x) => x.mission_id), [MOBILE]);
  const row = results[0] as Result;
  assert.equal(row.match, 'text');
  assert.equal(row.agent_name, 'acme.main');
  assert.equal(row.fragments, 3, 'the brief and both turns, grouped on one row');
  assert.ok(row.excerpt.some((p) => p.match && /mobile/i.test(p.text)));
  assert.ok(row.excerpt.every((p) => !p.text.includes(EXCERPT_OPEN) && !p.text.includes(EXCERPT_CLOSE)));
  assert.equal((await call('q=mobile%20billing', asUser('user-a'))).body.results?.length, 0);
});

test('an exact phrase and a word prefix', async () => {
  assert.deepEqual((await call(`q=${encodeURIComponent('"rate limit"')}`, ROOT)).body.results?.map((x) => x.mission_id), [BILLING]);
  assert.equal((await call(`q=${encodeURIComponent('"limit rate"')}`, ROOT)).body.results?.length, 0);
  assert.deepEqual((await call(`q=${encodeURIComponent('bill*')}`, ROOT)).body.results?.map((x) => x.mission_id), [BILLING]);
});

test('a full id or a prefix finds the mission, id matches first', async () => {
  const full = await call(`q=${MOBILE}`, asUser('user-a'));
  assert.deepEqual(full.body.results?.map((x) => [x.mission_id, x.match]), [[MOBILE, 'id']]);
  const prefix = await call('q=51E1', asUser('user-a'));
  assert.deepEqual(new Set(prefix.body.results?.map((x) => x.mission_id)), new Set([MOBILE, BILLING]));
  assert.ok(prefix.body.results?.every((x) => x.match === 'id'));
});

test('nobody finds a mission they cannot open, by text or by id', async () => {
  const a = await call('q=mobile', asUser('user-a'));
  assert.ok(!a.body.results?.some((x) => x.mission_id === THEIRS));
  assert.equal((await call('q=9a0b0c0d', asUser('user-a'))).body.results?.length, 0);
  assert.deepEqual((await call('q=9a0b0c0d', asUser('user-b'))).body.results?.map((x) => x.mission_id), [THEIRS]);
  assert.ok((await call('q=mobile', ROOT)).body.results?.some((x) => x.mission_id === THEIRS));
});

test('the agent filter narrows the results', async () => {
  assert.deepEqual((await call('q=51e1&agent=acme.coder', ROOT)).body.results?.map((x) => x.mission_id), [BILLING]);
  assert.equal((await call('q=mobile&agent=acme.coder', ROOT)).body.results?.length, 0);
});

test('missionIdPrefix: four hex characters at least, nothing else', () => {
  assert.equal(missionIdPrefix('51E1a'), '51e1a');
  assert.equal(missionIdPrefix(MOBILE), MOBILE);
  assert.equal(missionIdPrefix('51e'), null);
  assert.equal(missionIdPrefix('mobile'), null);
  assert.equal(missionIdPrefix('-51e1'), null);
});

test('excerptParts splits on the markers and survives an unclosed one', () => {
  assert.deepEqual(excerptParts(`…the ${EXCERPT_OPEN}mobile${EXCERPT_CLOSE} apps`), [
    { text: '…the ', match: false },
    { text: 'mobile', match: true },
    { text: ' apps', match: false },
  ]);
  assert.deepEqual(excerptParts(`${EXCERPT_OPEN}a${EXCERPT_CLOSE}${EXCERPT_OPEN}b`), [{ text: 'ab', match: true }]);
});

test('groupMissionResults caps at the limit and trims the brief', () => {
  const hit = (id: string) => ({
    mission_id: id, role: 'assistant' as const, ts: 1, event_id: 1, agent_name: 'a', status: 'completed',
    started_at: 1, mission: 'x'.repeat(5_000), title: null, task_id: null, task_title: null, snippet: 'y',
  });
  const rows = groupMissionResults([], [hit('m1'), hit('m1'), hit('m2'), hit('m3')], 2);
  assert.deepEqual(rows.map((r) => [r.mission_id, r.fragments]), [['m1', 2], ['m2', 1]]);
  assert.ok((rows[0]?.mission.length ?? 0) <= 240);
});
