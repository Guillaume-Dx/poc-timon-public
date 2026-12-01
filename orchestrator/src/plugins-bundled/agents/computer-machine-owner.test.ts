/**
 * `computer_use_machine` points an agent's commands at a paired device: a person may only name a device of their
 * own account (PATCH and save), the daemon token and a superadmin may name any. Isolated TIMON_HOME, witness on 127.0.0.1:0.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { grantTestPermissions, postTestAccount } from '../../../tests/helpers/accounts.js';

const HOME = mkdtempSync(join(tmpdir(), 'timon-computer-machine-owner-'));
process.env.TIMON_HOME = HOME;
await import('../../../tests/helpers/paid-license.js');
await import('../../../tests/helpers/claude-provider.js');

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const TOKEN = 'witness-daemon-token';
writeFileSync(join(HOME, 'daemon-token'), TOKEN, { encoding: 'utf8', mode: 0o600 });

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerRoutes: registerAgentRoutes } = await import('./routes.js');
const { dbApi } = await import('../../db.js');
const { agentConfig } = await import('../../paths.js');
const { issuePairingCode, redeemPairingCode } = await import('../../users/devices.js');
const { SESSION_COOKIE } = await import('../../users/session.js');

const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: true }));
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerAgentRoutes(app);

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address() as AddressInfo;
const base = `http://127.0.0.1:${port}`;
test.after(() => { server.close(); });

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
): Promise<{ status: number; json: unknown }> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.cookie) headers.cookie = `${SESSION_COOKIE}=${encodeURIComponent(opts.cookie)}`;
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
  const text = await res.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json };
}


const setup = await call('POST', '/api/auth/setup', {
  body: { email: 'admin@example.com', name: 'Admin', password: 'admin-secret' },
});
assert.equal(setup.status, 201);

async function account(email: string, permissions: string[]): Promise<{ id: string; cookie: string }> {
  const created = await postTestAccount(dbApi, { email, name: email, password: 'pass-secret' });
  assert.equal(created.status, 201);
  const id = (created.json as { user: { id: string } }).user.id;
  grantTestPermissions(dbApi, id, permissions);
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'pass-secret' }),
  });
  const cookie = sessionCookie(res);
  assert.ok(cookie);
  return { id, cookie };
}

const alice = await account('alice@example.com', ['agents:manage', 'agents:read']);
const bob = await account('bob@example.com', ['agents:manage', 'agents:read']);

function pair(userId: string, name: string): string {
  const { code } = issuePairingCode(userId);
  const out = redeemPairingCode({ code, name, ip: null, userAgent: null });
  assert.equal(out.kind, 'ok');
  if (out.kind !== 'ok') throw new Error('pairing failed');
  return out.device.id;
}
const aliceMac = pair(alice.id, 'Alice Mac');
const bobMac = pair(bob.id, 'Bob Mac');

const cwd = mkdtempSync(join(tmpdir(), 'timon-computer-machine-cwd-'));
dbApi.upsertProject('machine-owner', { cwd });
const stored = (name: string): Record<string, unknown> => JSON.parse(readFileSync(agentConfig(name), 'utf8')) as Record<string, unknown>;
for (const name of ['owner.agent', 'owner.other']) {
  const r = await call('POST', '/api/agents', { bearer: TOKEN, body: { name, system_prompt: 'witness', config: { cwd, role: 'coder' } } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
}

test("a person can target a device of their own account, and the value reads back", async () => {
  const r = await call('PATCH', '/api/agents/owner.agent/config', { cookie: alice.cookie, body: { computer_use_machine: aliceMac } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(stored('owner.agent').computer_use_machine, aliceMac);
});

test("a person cannot target another account's device through the PATCH", async () => {
  const r = await call('PATCH', '/api/agents/owner.other/config', { cookie: alice.cookie, body: { computer_use_machine: bobMac } });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.equal((r.json as { code: string }).code, 'computer_machine_not_yours');
  assert.equal(stored('owner.other').computer_use_machine, undefined);
});

test("an unknown device is refused too", async () => {
  const r = await call('PATCH', '/api/agents/owner.other/config', { cookie: alice.cookie, body: { computer_use_machine: 'no-such-device' } });
  assert.equal(r.status, 403, JSON.stringify(r.json));
});

test("a person cannot save an agent that targets another account's device", async () => {
  const r = await call('POST', '/api/agents', { cookie: alice.cookie, body: { name: 'owner.other', system_prompt: 'witness', config: { cwd, role: 'coder', computer_use_machine: bobMac } } });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.equal(stored('owner.other').computer_use_machine, undefined);
});

test("clearing the target needs no ownership", async () => {
  const r = await call('PATCH', '/api/agents/owner.agent/config', { cookie: alice.cookie, body: { computer_use_machine: null } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(stored('owner.agent').computer_use_machine, undefined);
});

test("the daemon token (operator) may target any device", async () => {
  const r = await call('PATCH', '/api/agents/owner.other/config', { bearer: TOKEN, body: { computer_use_machine: bobMac } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(stored('owner.other').computer_use_machine, bobMac);
});
