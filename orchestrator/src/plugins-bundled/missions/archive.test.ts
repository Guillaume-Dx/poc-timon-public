/**
 * TODO #1228 — a person archives a mission for themselves: it leaves their
 * lists and nobody else's, comes back with `archived=only`, and nothing else
 * moves (status, search index). Agents and the daemon token have no archive:
 * they keep listing every mission and cannot archive one. An anonymous
 * request is refused.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { postTestAccount } from '../../../tests/helpers/accounts.js';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-mission-archive-'));
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerRoutes: registerMissionRoutes } = await import('./routes.js');
const { db, dbApi, missionListQuery } = await import('../../db.js');
const { SESSION_COOKIE } = await import('../../users/session.js');

const TOKEN = 'witness-daemon-token';

const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: true }));
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerMissionRoutes(app);

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address() as AddressInfo;
const base = `http://127.0.0.1:${port}`;
test.after(() => { server.close(); });

type ListBody = { missions: Array<{ id: string; archived: boolean }> };

function sessionCookie(res: Response): string | undefined {
  for (const line of res.headers.getSetCookie()) {
    const match = new RegExp(`(?:^|,\\s*)${SESSION_COOKIE}=([^;]+)`).exec(line);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  return undefined;
}

async function call(
  method: string,
  path: string,
  opts: { body?: unknown; cookie?: string; bearer?: string } = {},
): Promise<{ status: number; json: unknown; res: Response }> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.cookie) headers.cookie = `${SESSION_COOKIE}=${encodeURIComponent(opts.cookie)}`;
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
  return { status: res.status, json: await res.json(), res };
}

async function login(email: string, password: string): Promise<string> {
  const res = await call('POST', '/api/auth/login', { body: { email, password } });
  const cookie = sessionCookie(res.res);
  assert.ok(cookie, `no session for ${email}`);
  return cookie;
}

async function ids(path: string, opts: { cookie?: string; bearer?: string }): Promise<Map<string, boolean>> {
  const r = await call('GET', path, opts);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return new Map((r.json as ListBody).missions.map((m) => [m.id, m.archived]));
}

const setup = await call('POST', '/api/auth/setup', {
  body: { email: 'admin@example.com', name: 'Admin', password: 'admin-secret' },
});
assert.equal(setup.status, 201);
const adminId = (setup.json as { user: { id: string } }).user.id;
const created = await postTestAccount(dbApi, { email: 'bea@example.com', name: 'Bea', password: 'bea-secret' });
assert.equal(created.status, 201);
const beaId = (created.json as { user: { id: string } }).user.id;

const adminMission = randomUUID();
dbApi.createMission(adminMission, 'admin.agent', 'admin only', undefined, adminId);
const beaMission = randomUUID();
dbApi.createMission(beaMission, 'bea.agent', 'bea only', undefined, beaId);
const admin = await login('admin@example.com', 'admin-secret');
const bea = await login('bea@example.com', 'bea-secret');

test('an anonymous request can neither archive, restore nor list', async () => {
  assert.equal((await call('POST', `/api/missions/${adminMission}/archive`, { body: {} })).status, 401);
  assert.equal((await call('POST', `/api/missions/${adminMission}/unarchive`, { body: {} })).status, 401);
  assert.equal((await call('GET', '/api/missions?archived=only')).status, 401);
  assert.equal(dbApi.missionArchivedAt(adminId, adminMission), null);
});

test('the daemon token has no archive of its own: refused, nothing stored', async () => {
  const r = await call('POST', `/api/missions/${adminMission}/archive`, { body: {}, bearer: TOKEN });
  assert.equal(r.status, 403);
  assert.equal((r.json as { code?: string }).code, 'archive_person_only');
});

test('a malformed archive request is a 400', async () => {
  assert.equal((await call('POST', `/api/missions/${adminMission}/archive`, { body: { at: 1 }, cookie: admin })).status, 400);
  assert.equal((await call('GET', '/api/missions?archived=yes', { cookie: admin })).status, 400);
});

test('a person cannot archive a mission they cannot see', async () => {
  const r = await call('POST', `/api/missions/${adminMission}/archive`, { body: {}, cookie: bea });
  assert.equal(r.status, 404);
  assert.equal(dbApi.missionArchivedAt(beaId, adminMission), null);
});

test('archiving hides the mission from its archiver only, and changes nothing else', async () => {
  const statusBefore = dbApi.getMission(beaMission)?.status;
  const searchRows = () => (db.prepare(`SELECT COUNT(*) AS n FROM mission_search WHERE mission_id = ?`).get(beaMission) as { n: number }).n;
  const indexedBefore = searchRows();

  const r = await call('POST', `/api/missions/${beaMission}/archive`, { body: {}, cookie: admin });
  assert.equal(r.status, 200);
  assert.equal((r.json as { archived: boolean }).archived, true);

  // The archiver: out of the default list, alone under `only`, flagged under `include`.
  const hidden = await ids('/api/missions', { cookie: admin });
  assert.ok(!hidden.has(beaMission));
  assert.ok(hidden.has(adminMission));
  assert.deepEqual([...(await ids('/api/missions?archived=only', { cookie: admin })).entries()], [[beaMission, true]]);
  const all = await ids('/api/missions?archived=include', { cookie: admin });
  assert.equal(all.get(beaMission), true);
  assert.equal(all.get(adminMission), false);

  // Another account — here the mission's own owner — still sees it.
  assert.equal((await ids('/api/missions', { cookie: bea })).get(beaMission), false);
  assert.equal((await ids('/api/missions?archived=only', { cookie: bea })).size, 0);
  // Agents and the CLI list every mission, archived or not.
  assert.ok((await ids('/api/missions', { bearer: TOKEN })).has(beaMission));

  assert.equal(dbApi.getMission(beaMission)?.status, statusBefore);
  assert.equal(searchRows(), indexedBefore);
});

test('restoring brings the mission back into the list', async () => {
  await call('POST', `/api/missions/${adminMission}/archive`, { body: {}, cookie: admin });
  assert.ok(!(await ids('/api/missions', { cookie: admin })).has(adminMission));
  const r = await call('POST', `/api/missions/${adminMission}/unarchive`, { body: {}, cookie: admin });
  assert.equal(r.status, 200);
  assert.equal((r.json as { archived: boolean }).archived, false);
  assert.equal(dbApi.missionArchivedAt(adminId, adminMission), null);
  assert.ok((await ids('/api/missions', { cookie: admin })).has(adminMission));
});

test('without a person, `only` is empty and `hide` filters nothing', () => {
  assert.equal(missionListQuery(undefined, undefined, null, undefined, { archived: 'only' }), 'none');
  assert.equal(missionListQuery(undefined, undefined, null, undefined, { archived: 'hide' }), 'all');
  const scoped = missionListQuery(undefined, undefined, null, undefined, { archived: 'hide', archivedFor: adminId });
  assert.ok(scoped !== 'all' && scoped !== 'none');
  assert.match(scoped.sql, /NOT EXISTS \(SELECT 1 FROM mission_user_state/);
});

test('the archive probe uses the primary key, not a scan', () => {
  const query = missionListQuery(undefined, undefined, null, undefined, { archived: 'hide', archivedFor: adminId });
  assert.ok(query !== 'all' && query !== 'none');
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params, 10) as { detail: string }[])
    .map((row) => row.detail).filter((detail) => detail.includes('mission_user_state'));
  assert.ok(plan.length > 0, 'the archive table is not in the plan');
  for (const detail of plan) assert.match(detail, /USING (COVERING )?(PRIMARY KEY|INDEX sqlite_autoindex_mission_user_state)/, detail);
});

test('deleting a mission drops its archive rows', () => {
  const gone = randomUUID();
  dbApi.createMission(gone, 'admin.agent', 'short-lived', undefined, adminId);
  dbApi.setMissionArchived(adminId, gone, true);
  db.prepare(`DELETE FROM missions WHERE id = ?`).run(gone);
  assert.equal(dbApi.missionArchivedAt(adminId, gone), null);
});

test('the chat\'s default pick skips the person\'s archived missions, not anyone else\'s', async () => {
  const older = randomUUID();
  const newer = randomUUID();
  dbApi.createMission(older, 'pick.agent', 'older', undefined, adminId);
  dbApi.createMission(newer, 'pick.agent', 'newer', undefined, adminId);
  db.prepare(`UPDATE missions SET started_at = ?, status = 'completed' WHERE id = ?`).run(1_000, older);
  db.prepare(`UPDATE missions SET started_at = ?, status = 'completed' WHERE id = ?`).run(2_000, newer);
  const latest = async (opts: { cookie?: string; bearer?: string }) =>
    ((await call('GET', '/api/missions/latest?agent=pick.agent', opts)).json as { mission: { id: string } | null }).mission?.id;
  assert.equal(await latest({ cookie: admin }), newer);
  await call('POST', `/api/missions/${newer}/archive`, { body: {}, cookie: admin });
  assert.equal(await latest({ cookie: admin }), older);
  assert.equal(await latest({ bearer: TOKEN }), newer, 'the CLI has no archive');
  assert.equal((await call('GET', '/api/missions/latest?agent=pick.agent')).status, 401);
});

test('the widget\'s search still finds an archived mission, flagged for its archiver only', async () => {
  const found = randomUUID();
  dbApi.createMission(found, 'admin.agent', 'searchable', undefined, adminId);
  await call('POST', `/api/missions/${found}/archive`, { body: {}, cookie: admin });
  const find = async (opts: { cookie?: string; bearer?: string }) => {
    const r = await call('GET', `/api/missions/find?q=${found}`, opts);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json as { results: { mission_id: string; archived: boolean }[] }).results.find((x) => x.mission_id === found);
  };
  assert.equal((await find({ cookie: admin }))?.archived, true);
  assert.equal((await find({ bearer: TOKEN }))?.archived, false, 'the CLI has no archive');
});
