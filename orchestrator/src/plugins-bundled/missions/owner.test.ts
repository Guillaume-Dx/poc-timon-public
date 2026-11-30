/**
 * TIM-0118 — the mission routes expose `owner` {id, name, avatar_url}, read
 * through the viewer that already scopes the rows: an employee never learns a
 * mission (or an owner) it could not already see.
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

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-mission-owner-'));
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerRoutes: registerMissionRoutes } = await import('./routes.js');
const { dbApi } = await import('../../db.js');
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

type Owner = { id: string; name: string; avatar_url: string | null } | null;
type ListBody = { missions: Array<{ id: string; owner: Owner }> };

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

const setup = await call('POST', '/api/auth/setup', {
  body: { email: 'admin@example.com', name: 'Admin', password: 'admin-secret' },
});
assert.equal(setup.status, 201);
const adminId = (setup.json as { user: { id: string } }).user.id;

const created = await postTestAccount(dbApi, { email: 'bea@example.com', name: 'Bea', password: 'bea-secret' });
assert.equal(created.status, 201);
const beaId = (created.json as { user: { id: string } }).user.id;
dbApi.setUserAvatar(beaId, '/api/uploads/avatars/bea.png');

const adminMission = randomUUID();
dbApi.createMission(adminMission, 'admin.agent', 'admin only', undefined, adminId);
const beaMission = randomUUID();
dbApi.createMission(beaMission, 'bea.agent', 'bea only', undefined, beaId);

test('the superadmin reads the real owner of another user\'s mission, list and detail', async () => {
  const cookie = await login('admin@example.com', 'admin-secret');
  const list = await call('GET', '/api/missions', { cookie });
  assert.equal(list.status, 200);
  const byId = new Map((list.json as ListBody).missions.map((m) => [m.id, m.owner]));
  assert.deepEqual(byId.get(beaMission), { id: beaId, name: 'Bea', avatar_url: '/api/uploads/avatars/bea.png' });
  assert.deepEqual(byId.get(adminMission), { id: adminId, name: 'Admin', avatar_url: null });

  const detail = await call('GET', `/api/missions/${beaMission}?view=status`, { cookie });
  assert.equal(detail.status, 200);
  assert.deepEqual((detail.json as { owner: Owner }).owner, { id: beaId, name: 'Bea', avatar_url: '/api/uploads/avatars/bea.png' });
});

test('an employee never receives another user\'s mission, nor its owner', async () => {
  const cookie = await login('bea@example.com', 'bea-secret');
  const list = await call('GET', '/api/missions', { cookie });
  assert.equal(list.status, 200);
  const missions = (list.json as ListBody).missions;
  assert.deepEqual(missions.map((m) => m.id), [beaMission]);
  assert.equal(missions[0]!.owner?.id, beaId);
  assert.ok(!JSON.stringify(list.json).includes('Admin'), 'the superadmin\'s name leaked into the list');

  const hidden = await call('GET', `/api/missions/${adminMission}`, { cookie });
  assert.equal(hidden.status, 404);
  assert.ok(!JSON.stringify(hidden.json).includes('Admin'));
});

test('an anonymous request gets neither missions nor owners', async () => {
  const list = await call('GET', '/api/missions');
  assert.equal(list.status, 401);
  assert.ok(!('missions' in (list.json as object)));
});

test('a mission without owner (pre-setup, user removed) exposes owner: null', async () => {
  const orphan = randomUUID();
  dbApi.createMission(orphan, 'legacy.agent', 'no owner');
  const cookie = await login('admin@example.com', 'admin-secret');
  const detail = await call('GET', `/api/missions/${orphan}?view=status`, { cookie });
  assert.equal(detail.status, 200);
  assert.equal((detail.json as { owner: Owner }).owner, null);
});

// `?ancestors=1`: the parents a page names without carrying them, so the
// Missions widget can nest a child whose orchestrator fell outside the page.
type AncestorBody = ListBody & { ancestors?: Array<{ id: string; parent_mission_id: string | null }> };

function chain(owners: { root: string; wake: string; task: string }, agent: string) {
  const root = randomUUID();
  dbApi.createMission(root, `${agent}.main`, 'pilot', undefined, owners.root);
  const wake = randomUUID();
  dbApi.createMission(wake, `${agent}.main`, 'digest', { channel: 'wake' }, owners.wake);
  dbApi.setMissionLineage(wake, { parentMissionId: root });
  const task = randomUUID();
  dbApi.createMission(task, `${agent}.coder`, 'code', { channel: 'dispatcher' }, owners.task);
  dbApi.setMissionLineage(task, { parentMissionId: wake, parentAgent: `${agent}.main` });
  return { root, wake, task };
}

test('?ancestors=1 returns the whole missing chain beside the page, never inside it', async () => {
  const { root, wake, task } = chain({ root: adminId, wake: adminId, task: adminId }, 'anc');
  const cookie = await login('admin@example.com', 'admin-secret');
  const plain = await call('GET', '/api/missions?agent=anc.coder', { cookie });
  assert.equal(plain.status, 200);
  assert.equal('ancestors' in (plain.json as object), false, 'opt-in: existing clients get the same body');

  const r = await call('GET', '/api/missions?agent=anc.coder&ancestors=1', { cookie });
  assert.equal(r.status, 200);
  const body = r.json as AncestorBody;
  assert.deepEqual(body.missions.map((m) => m.id), [task]);
  assert.deepEqual(new Set(body.ancestors?.map((m) => m.id)), new Set([wake, root]));
  assert.equal(body.ancestors?.find((m) => m.id === wake)?.parent_mission_id, root);
});

test('?ancestors=1 stays within the viewer\'s missions', async () => {
  const { task } = chain({ root: adminId, wake: beaId, task: beaId }, 'mixed');
  const cookie = await login('bea@example.com', 'bea-secret');
  const r = await call('GET', '/api/missions?agent=mixed.coder&ancestors=1', { cookie });
  assert.equal(r.status, 200);
  const body = r.json as AncestorBody;
  assert.deepEqual(body.missions.map((m) => m.id), [task]);
  assert.equal(body.ancestors?.length, 1, 'her own wake only: the admin\'s pilot stays out');
  assert.ok(!JSON.stringify(body).includes('Admin'));
});

test('an ancestor carries its archive and pin, for the person who set them only', async () => {
  // Read past the archive filter, an archived head must still say it is
  // archived, or the widget offers "Archive" again after a reload.
  const { root, wake, task } = chain({ root: beaId, wake: beaId, task: beaId }, 'kept');
  dbApi.setMissionArchived(beaId, root, true);
  const pinnedAt = dbApi.setMissionPinned(beaId, wake, true);
  type StateBody = { ancestors?: Array<{ id: string; archived: boolean; pinned: boolean; pinned_at: number | null }> };
  const stateOf = (body: StateBody, id: string) => {
    const m = body.ancestors?.find((a) => a.id === id);
    assert.ok(m, `ancestor ${id} missing`);
    return { archived: m.archived, pinned: m.pinned, pinned_at: m.pinned_at };
  };

  const bea = await login('bea@example.com', 'bea-secret');
  const own = await call('GET', '/api/missions?agent=kept.coder&ancestors=1', { cookie: bea });
  assert.equal(own.status, 200);
  assert.deepEqual((own.json as AncestorBody).missions.map((m) => m.id), [task]);
  assert.deepEqual(stateOf(own.json as StateBody, root), { archived: true, pinned: false, pinned_at: null });
  assert.deepEqual(stateOf(own.json as StateBody, wake), { archived: false, pinned: true, pinned_at: pinnedAt });

  // The superadmin sees the same chain, untouched by Bea's choices.
  const admin = await login('admin@example.com', 'admin-secret');
  const other = await call('GET', '/api/missions?agent=kept.coder&ancestors=1', { cookie: admin });
  assert.equal(other.status, 200);
  assert.deepEqual(stateOf(other.json as StateBody, root), { archived: false, pinned: false, pinned_at: null });
  assert.deepEqual(stateOf(other.json as StateBody, wake), { archived: false, pinned: false, pinned_at: null });
});

test('?ancestors= refuses an anonymous caller and an unknown value', async () => {
  assert.equal((await call('GET', '/api/missions?ancestors=1')).status, 401);
  const cookie = await login('admin@example.com', 'admin-secret');
  assert.equal((await call('GET', '/api/missions?ancestors=yes', { cookie })).status, 400);
});

test('the ancestor walk is bounded, even on a cyclic chain', async () => {
  const { missingMissionAncestors, MISSION_ANCESTOR_DEPTH } = await import('./routes.js');
  type R = { id: string; parent_mission_id: string | null };
  const reads: string[][] = [];
  // An endless chain: every read invents a new parent.
  const endless = (ids: string[]): R[] => { reads.push(ids); return ids.map((id) => ({ id, parent_mission_id: `${id}+` })); };
  const found = missingMissionAncestors<R>([{ id: 'c', parent_mission_id: 'p' }], endless);
  assert.equal(reads.length, MISSION_ANCESTOR_DEPTH);
  assert.equal(found.length, MISSION_ANCESTOR_DEPTH);
  // A cycle back into the page stops at once.
  const cyclic = missingMissionAncestors<R>(
    [{ id: 'a', parent_mission_id: 'b' }],
    (ids) => ids.map((id) => ({ id, parent_mission_id: 'a' })),
  );
  assert.deepEqual(cyclic.map((m) => m.id), ['b']);
});
