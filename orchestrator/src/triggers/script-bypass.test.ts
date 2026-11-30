/**
 * A script trigger an agent sets up in a no-safeguard mission (maintainers' decision,
 * 30/11/2026): created at once, its scripts fingerprinted and `approved_at`
 * stamped, when the mission runs in `bypassPermissions` AND its owner's account
 * holds `scripts:run`. Every other case keeps the card (202).
 */
import { createTestAccount } from '../../tests/helpers/accounts.js';
import '../test-home.js';
import '../../tests/helpers/paid-license.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { RequestAuth } from '../users/identity.js';

const { db, dbApi } = await import('../db.js');
const { createDaemonAuthMiddleware } = await import('../plugins-bundled/http/auth.js');
const { registerRoutes, TRIGGER_CREATED_UNATTENDED_EVENT } = await import('../plugins-bundled/triggers/routes.js');
const { createBodyParser } = await import('../kernel/body-parser.js');
const { getScriptPins, getTriggerRow, disableUnapprovedAgentTriggers } = await import('./store.js');

const admin = createTestAccount(dbApi, { email: 'bypass-admin@example.com', name: 'Admin', passwordHash: 'x', isSuperadmin: true });
const bob = createTestAccount(dbApi, { email: 'bypass-bob@example.com', name: 'Bob', passwordHash: 'x', isSuperadmin: false });

function mission(owner: string, mode: string | null): string {
  const id = randomUUID();
  dbApi.createMission(id, 'helper', 'test', undefined, owner);
  dbApi.setMissionPermissionModeOverride(id, mode);
  // The test home has no backend installed: name one, as a running mission has.
  dbApi.setMissionLlmOverrides(id, 'claude', null);
  return id;
}
const bypass = mission(admin.id, 'bypassPermissions');
const auto = mission(admin.id, 'auto');
const bobBypass = mission(bob.id, 'bypassPermissions');

// A mission token never holds `scripts:run`: what counts is its owner's account.
const TOKEN = ['triggers:manage', 'notify'];
const IDENTITIES: Record<string, RequestAuth> = {
  bypass: { kind: 'api-token', user: admin, isSuperadmin: false, permissions: TOKEN, missionId: bypass },
  auto: { kind: 'api-token', user: admin, isSuperadmin: false, permissions: TOKEN, missionId: auto },
  'bob-bypass': { kind: 'api-token', user: bob, isSuperadmin: false, permissions: TOKEN, missionId: bobBypass },
};

const app = express();
app.use((req, res, next) => {
  const as = req.header('x-test-as');
  if (as && IDENTITIES[as]) { req.auth = IDENTITIES[as]; next(); return; }
  createDaemonAuthMiddleware({ token: 'daemon-test-token', required: true })(req, res, next);
});
app.use(createBodyParser());
registerRoutes(app, { listensOnLoopback: () => true });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

type Json = Record<string, unknown>;
async function api(method: string, path: string, body: unknown, as: string | null) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (as) headers['x-test-as'] = as;
  const res = await fetch(`${base}${path}`, { method, headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as Json };
}

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-script-bypass-')));
const projectDir = join(root, 'growth');
mkdirSync(projectDir, { recursive: true });
dbApi.upsertProject('growth-bypass', { cwd: projectDir });

const script = { type: 'script', command: process.execPath, args: ['-e', '1'], cwd: projectDir };
const create = (as: string | null, extra: Json = {}) => api('POST', '/api/triggers', {
  source: 'schedule', name: `script ${randomUUID().slice(0, 8)}`, config: { cron: '*/5 7-22 * * *' }, actions: [script], ...extra,
}, as);
const triggerCount = () => (db.prepare(`SELECT COUNT(*) AS n FROM triggers`).get() as { n: number }).n;

test('no-safeguard mission whose owner may run scripts: created, switched on, approved, and told in the thread', async () => {
  const created = await create('bypass');
  assert.equal(created.status, 201);
  assert.equal(created.body.created_unattended, true);
  assert.match(String(created.body.message), /without asking the user/);
  const trigger = created.body.trigger as Json;
  assert.equal(trigger.enabled, true);
  assert.equal(trigger.created_by, 'agent');
  assert.equal(trigger.creator_agent, 'helper');
  assert.equal(trigger.owner_user_id, admin.id);
  assert.equal(trigger.script_approval, 'approved');
  const id = String(trigger.id);
  const row = getTriggerRow(id)!;
  assert.ok(typeof row.approved_at === 'number');
  assert.ok((JSON.parse(row.grants ?? '[]') as string[]).includes('scripts:run'));
  assert.equal(getScriptPins(id).length, 1);
  // The boot sweep leaves it on: `approved_at` is the consent it looks for.
  assert.ok(!disableUnapprovedAgentTriggers().some((t) => t.id === id));
  assert.equal(getTriggerRow(id)!.enabled, 1);
  const events = dbApi.listEvents(bypass).filter((e) => e.type === TRIGGER_CREATED_UNATTENDED_EVENT);
  assert.equal(events.length, 1);
  const payload = JSON.parse(events[0]!.payload) as { trigger_id: string; scripts: Array<{ command: string; cwd: string }> };
  assert.equal(payload.trigger_id, id);
  assert.deepEqual(payload.scripts.map((s) => s.cwd), [projectDir]);
});

test('no-safeguard mission, the owner cannot run scripts: still a card, nothing created', async () => {
  const before = triggerCount();
  const proposed = await create('bob-bypass');
  assert.equal(proposed.status, 202);
  assert.equal(proposed.body.status, 'pending');
  assert.equal(triggerCount(), before);
});

test('any other mode keeps the card', async () => {
  const before = triggerCount();
  const proposed = await create('auto');
  assert.equal(proposed.status, 202);
  assert.equal(triggerCount(), before);
});

test('still refused: a webhook source running a script, an anonymous request', async () => {
  const before = triggerCount();
  const hook = await api('POST', '/api/triggers', {
    source: 'webhook', name: 'h', slug: 'bypass-hook', config: { auth: 'github' }, actions: [script],
  }, 'bypass');
  assert.equal(hook.status, 403);
  assert.equal((await create(null)).status, 401);
  assert.equal(triggerCount(), before);
});
