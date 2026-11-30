/**
 * A person pins a mission for themselves: the list flags it (`pinned`,
 * `pinned_at`) for them alone, `?pinned=1` brings a pin older than the page,
 * and archiving unpins it. Agents and the daemon token have no pins. An
 * anonymous request is refused.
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

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-mission-pin-'));
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerRoutes: registerMissionRoutes } = await import('./routes.js');
const { db, dbApi } = await import('../../db.js');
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

type Row = { id: string; pinned: boolean; pinned_at: number | null; archived: boolean };
type ListBody = { missions: Row[]; pinned_missions?: Row[] };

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

async function list(path: string, opts: { cookie?: string; bearer?: string }): Promise<ListBody> {
  const r = await call('GET', path, opts);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json as ListBody;
}

const rowOf = (body: ListBody, id: string) => body.missions.find((m) => m.id === id);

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

test('an anonymous request can neither pin nor unpin', async () => {
  assert.equal((await call('POST', `/api/missions/${adminMission}/pin`, { body: {} })).status, 401);
  assert.equal((await call('POST', `/api/missions/${adminMission}/unpin`, { body: {} })).status, 401);
  assert.equal(dbApi.missionUserState(adminId, adminMission).pinned_at, null);
});

test('the daemon token has no pins of its own: refused, nothing stored', async () => {
  const r = await call('POST', `/api/missions/${adminMission}/pin`, { body: {}, bearer: TOKEN });
  assert.equal(r.status, 403);
  assert.equal((r.json as { code?: string }).code, 'pin_person_only');
});

test('a malformed pin request is a 400', async () => {
  assert.equal((await call('POST', `/api/missions/${adminMission}/pin`, { body: { at: 1 }, cookie: admin })).status, 400);
  assert.equal((await call('GET', '/api/missions?pinned=yes', { cookie: admin })).status, 400);
});

test('a person cannot pin a mission they cannot see', async () => {
  const r = await call('POST', `/api/missions/${adminMission}/pin`, { body: {}, cookie: bea });
  assert.equal(r.status, 404);
  assert.equal(dbApi.missionUserState(beaId, adminMission).pinned_at, null);
});

test('pinning flags the mission for its pinner only, and unpinning clears it', async () => {
  const r = await call('POST', `/api/missions/${beaMission}/pin`, { body: {}, cookie: admin });
  assert.equal(r.status, 200);
  const stamp = (r.json as { pinned: boolean; pinned_at: number }).pinned_at;
  assert.equal((r.json as { pinned: boolean }).pinned, true);
  assert.equal(typeof stamp, 'number');

  const mine = rowOf(await list('/api/missions', { cookie: admin }), beaMission);
  assert.equal(mine?.pinned, true);
  assert.equal(mine?.pinned_at, stamp);
  assert.equal(rowOf(await list('/api/missions', { cookie: admin }), adminMission)?.pinned, false);
  // Another account — here the mission's own owner — and the CLI see no pin.
  assert.equal(rowOf(await list('/api/missions', { cookie: bea }), beaMission)?.pinned, false);
  assert.equal(rowOf(await list('/api/missions', { bearer: TOKEN }), beaMission)?.pinned, false);

  const off = await call('POST', `/api/missions/${beaMission}/unpin`, { body: {}, cookie: admin });
  assert.equal(off.status, 200);
  assert.equal((off.json as { pinned_at: number | null }).pinned_at, null);
  assert.equal(rowOf(await list('/api/missions', { cookie: admin }), beaMission)?.pinned, false);
});

test('archiving a pinned mission unpins it; pinning an archived one restores it', async () => {
  await call('POST', `/api/missions/${adminMission}/pin`, { body: {}, cookie: admin });
  await call('POST', `/api/missions/${adminMission}/archive`, { body: {}, cookie: admin });
  assert.deepEqual(dbApi.missionUserState(adminId, adminMission).pinned_at, null);
  const archived = (await list('/api/missions?archived=only', { cookie: admin })).missions.find((m) => m.id === adminMission);
  assert.equal(archived?.pinned, false);

  await call('POST', `/api/missions/${adminMission}/pin`, { body: {}, cookie: admin });
  const state = dbApi.missionUserState(adminId, adminMission);
  assert.equal(state.archived_at, null);
  assert.notEqual(state.pinned_at, null);
  assert.equal(rowOf(await list('/api/missions', { cookie: admin }), adminMission)?.pinned, true);
  await call('POST', `/api/missions/${adminMission}/unpin`, { body: {}, cookie: admin });
});

test('`?pinned=1` brings the pins older than the first page, with its filters', async () => {
  const old = randomUUID();
  const oldOther = randomUUID();
  dbApi.createMission(old, 'admin.agent', 'old pinned', undefined, adminId);
  dbApi.createMission(oldOther, 'other.agent', 'old pinned elsewhere', undefined, adminId);
  db.prepare(`UPDATE missions SET started_at = 1 WHERE id IN (?, ?)`).run(old, oldOther);
  for (let i = 0; i < 3; i += 1) dbApi.createMission(randomUUID(), 'admin.agent', `recent ${i}`, undefined, adminId);
  await call('POST', `/api/missions/${old}/pin`, { body: {}, cookie: admin });
  await call('POST', `/api/missions/${oldOther}/pin`, { body: {}, cookie: admin });

  const page = await list('/api/missions?agent=admin.agent&limit=2&pinned=1', { cookie: admin });
  assert.ok(!page.missions.some((m) => m.id === old), 'the pin is older than the page');
  assert.deepEqual(page.pinned_missions?.map((m) => [m.id, m.pinned]), [[old, true]], 'the agent filter applies to the pins');

  // Absent unless asked, empty for the CLI, never on a later page.
  assert.equal((await list('/api/missions?agent=admin.agent&limit=2', { cookie: admin })).pinned_missions, undefined);
  assert.deepEqual((await list('/api/missions?agent=admin.agent&limit=2&pinned=1', { bearer: TOKEN })).pinned_missions, []);
  const cursor = (await call('GET', '/api/missions?agent=admin.agent&limit=2', { cookie: admin })).json as { next_cursor: string };
  const later = await list(`/api/missions?agent=admin.agent&limit=2&pinned=1&before=${encodeURIComponent(cursor.next_cursor)}`, { cookie: admin });
  assert.deepEqual(later.pinned_missions, []);

  // An archived pin is no pin: archiving takes it out of `pinned_missions`.
  await call('POST', `/api/missions/${old}/archive`, { body: {}, cookie: admin });
  assert.deepEqual((await list('/api/missions?agent=admin.agent&limit=2&pinned=1', { cookie: admin })).pinned_missions, []);
});

test('deleting a mission drops its pin', () => {
  const gone = randomUUID();
  dbApi.createMission(gone, 'admin.agent', 'short-lived', undefined, adminId);
  dbApi.setMissionPinned(adminId, gone, true);
  db.prepare(`DELETE FROM missions WHERE id = ?`).run(gone);
  assert.equal(dbApi.missionUserState(adminId, gone).pinned_at, null);
});
