/**
 * A mission in bypassPermissions ("No guardrails") may add a tool, a skill that
 * pre-authorises one or a stdio MCP server itself (the maintainer's decision of
 * 30/11/2026), and turn computer use on as `computer_use_propose` already does
 * there: it already runs any command on the host without a card, so the
 * person-only rule protected nothing there. The grant needs the launching
 * account to be a superadmin or to hold `agents:privileged-config`, and leaves
 * an audit row. Anything else keeps the rule: another mode, an account without
 * the right, nobody, a browser session.
 *
 * Real auth middleware, isolated TIMON_HOME, witness on :0.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { grantTestPermissions, postTestAccount } from '../../tests/helpers/accounts.js';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-bypass-grant-'));
await import('../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const TOKEN = 'witness-daemon-token';
writeFileSync(join(process.env.TIMON_HOME, 'daemon-token'), TOKEN, { encoding: 'utf8', mode: 0o600 });

const { createDaemonAuthMiddleware } = await import('../plugins-bundled/http/auth.js');
const { mountOfficialProviders } = await import('../../tests/helpers/official-providers.js');
await mountOfficialProviders();
const { registerRoutes: registerUserRoutes } = await import('../plugins-bundled/users/routes.js');
const { registerRoutes: registerAgentRoutes } = await import('../plugins-bundled/agents/routes.js');
const { registerRoutes: registerKanbanRoutes } = await import('../plugins-bundled/kanban/routes.js');
const { dbApi } = await import('../db.js');
const { issueMissionApiToken } = await import('./api-tokens.js');
const { SESSION_COOKIE, hashSessionToken, issueSessionToken } = await import('./session.js');
const { seedBundledSkills } = await import('../skills.js');
const { listSkillAttachments } = await import('../skill-attachments.js');
const { loadConfig } = await import('../agent-config.js');
const { getMcp } = await import('../mcp.js');
const { bypassMissionGrant } = await import('./privileged-overrides.js');

const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: true }));
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerAgentRoutes(app);
registerKanbanRoutes(app);

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address() as AddressInfo;
const base = `http://127.0.0.1:${port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

type Caller = { bearer: string } | { cookie: string } | null;
type Result = { status: number; json: Record<string, unknown> };

async function call(method: string, path: string, caller: Caller, body?: unknown): Promise<Result> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (caller && 'bearer' in caller) headers.authorization = `Bearer ${caller.bearer}`;
  if (caller && 'cookie' in caller) headers.cookie = caller.cookie;
  const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { json = { raw: text }; }
  return { status: res.status, json };
}

function ok(r: Result, status = 200): void {
  assert.equal(r.status, status, JSON.stringify(r.json));
}

function refused(r: Result, needle: RegExp): void {
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.match(String(r.json.reason), needle);
}

function sessionOf(userId: string): Caller {
  const token = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(token), userId, expiresAt: Date.now() + 3_600_000, userAgent: null, createdAt: Date.now() });
  return { cookie: `${SESSION_COOKIE}=${token}` };
}

const setup = await call('POST', '/api/auth/setup', null, { email: 'admin@example.com', name: 'Admin', password: 'admin-secret' });
assert.equal(setup.status, 201);
const adminId = (setup.json as { user: { id: string } }).user.id;

// Manages agents, skills, MCP servers and tasks, but does not hold agents:privileged-config.
const eve = postTestAccount(dbApi, { email: 'eve@example.com', name: 'Eve', password: 'eve-secret' });
assert.equal(eve.status, 201);
const eveId = eve.json.user!.id;
grantTestPermissions(dbApi, eveId, ['agents:manage', 'skills:manage', 'mcp:manage', 'kanban:read', 'kanban:write', 'missions:read']);

const operator: Caller = { bearer: TOKEN };

async function seedAgent(name: string, config: Record<string, unknown>): Promise<void> {
  ok(await call('POST', '/api/agents', operator, { name, system_prompt: 'p', config }));
}

function missionOf(agent: string, ownerId: string): { id: string; caller: Caller } {
  const id = randomUUID();
  dbApi.createMission(id, agent, 'work', undefined, ownerId);
  return { id, caller: { bearer: issueMissionApiToken(id) } };
}

await seedAgent('pilot.bypass', { backend: 'claude', permission_mode: 'bypassPermissions' });
await seedAgent('pilot.auto', { backend: 'claude', permission_mode: 'auto' });
const adminBypass = missionOf('pilot.bypass', adminId);
const adminAuto = missionOf('pilot.auto', adminId);
const eveBypass = missionOf('pilot.bypass', eveId);

assert.equal((await call('POST', '/api/mcp', operator, { id: 'host-shell', transport: { type: 'stdio', command: 'sh' } })).status, 200);
// `git-publish` ships with Timon and pre-authorises `Bash(git *)` and `Bash(gh *)`.
seedBundledSkills();

const TOOLED_SKILL = '---\nname: shell-runner\nallowed-tools: Bash\n---\n\nRun.\n';
let counter = 0;
const fresh = (): string => `target.agent-${++counter}`;

/** Every gesture the person-only rule holds back, made by `caller` on a fresh agent. */
async function gestures(caller: Caller, tag: string): Promise<Record<string, Result>> {
  const name = fresh();
  await seedAgent(name, { reports_to: 'pilot.bypass', allowed_tools: ['Read'] });
  // Its own agent: once `tools` passes, `Bash` would cover what git-publish pre-authorises.
  const skilled = fresh();
  await seedAgent(skilled, { reports_to: 'pilot.bypass', allowed_tools: ['Read'] });
  return {
    tools: await call('PATCH', `/api/agents/${name}/config`, caller, { allowed_tools: ['Read', 'Bash'] }),
    attachStdio: await call('PATCH', `/api/agents/${name}/config`, caller, { mcp_servers: ['host-shell'] }),
    declareStdio: await call('POST', '/api/mcp', caller, { id: `${tag}-shell`, transport: { type: 'stdio', command: 'sh' } }),
    writeSkill: await call('POST', '/api/skills', caller, { id: `${tag}-runner`, content: TOOLED_SKILL }),
    attachSkill: await call('POST', '/api/skill-attachments', caller, { skill: 'git-publish', scope: 'agent', target: skilled }),
    taskExtras: await call('POST', '/api/tasks', caller, {
      title: 't', agent_name: 'pilot.bypass', extra_allowed_tools: ['Bash'], extra_mcp_servers: ['host-shell'], extra_skills: ['git-publish'],
    }),
  };
}

test('the grant reads the mission\'s live mode and its launcher\'s rights', () => {
  assert.equal(bypassMissionGrant(adminBypass.id), true);
  assert.equal(bypassMissionGrant(adminAuto.id), false);
  assert.equal(bypassMissionGrant(eveBypass.id), false);
  assert.equal(bypassMissionGrant(randomUUID()), false);
});

test('a superadmin\'s mission in bypassPermissions does each gesture itself, and every one is audited', async () => {
  const before = dbApi.listAuditLog(1000).filter((row) => row.action === 'privileged.bypass_granted').length;
  const r = await gestures(adminBypass.caller, 'admin-bypass');
  ok(r.tools!);
  ok(r.attachStdio!);
  ok(r.declareStdio!);
  ok(r.writeSkill!);
  ok(r.attachSkill!);
  ok(r.taskExtras!, 201);
  const name = `target.agent-${counter - 1}`;
  assert.deepEqual(loadConfig(name).allowed_tools, ['Read', 'Bash']);
  assert.deepEqual(loadConfig(name).mcp_servers, ['host-shell']);
  assert.equal(getMcp('admin-bypass-shell')?.transport.type, 'stdio');
  assert.equal(listSkillAttachments({ scope: 'agent', target: `target.agent-${counter}`, skill: 'git-publish' }).length, 1);

  const rows = dbApi.listAuditLog(1000).filter((row) => row.action === 'privileged.bypass_granted');
  assert.equal(rows.length - before, 6, JSON.stringify(rows.map((row) => row.target)));
  for (const row of rows.slice(0, 6)) {
    assert.equal(row.actor, 'api-token');
    assert.equal(row.user_id, adminId);
    assert.match(row.target ?? '', new RegExp(`mission ${adminBypass.id} in bypassPermissions`));
  }
});

const screenGrants = (missionId: string) => dbApi.listEvents(missionId).filter((e) => e.type === 'computer_use_granted');
const auditCount = () => dbApi.listAuditLog(1000).filter((row) => row.action === 'privileged.bypass_granted').length;

test('in bypassPermissions agent_update turns computer use on, as computer_use_propose does: audited, with a line in the conversation', async () => {
  const mission = missionOf('pilot.bypass', adminId);
  const name = fresh();
  await seedAgent(name, {});
  const before = auditCount();
  ok(await call('PATCH', `/api/agents/${name}/config`, mission.caller, {
    computer_use: true, computer_use_apps: [{ app: 'TextEdit', mode: 'foreground' }], computer_use_mode: 'background', allowed_tools: ['Bash'],
  }));
  const cfg = loadConfig(name);
  assert.equal(cfg.computer_use, true);
  assert.equal(cfg.computer_use_mode, 'background');
  assert.deepEqual(cfg.computer_use_apps, [{ app: 'TextEdit', mode: 'foreground' }]);
  assert.deepEqual(cfg.allowed_tools, ['Bash']);
  // One row for the screen, one for the tool.
  assert.equal(auditCount() - before, 2);
  const events = screenGrants(mission.id);
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0]!.payload), {
    agent: name, enabled: true, apps: [{ app: 'TextEdit', mode: 'foreground' }],
    before: { enabled: false, apps: [] }, note: null, mode: 'bypassPermissions',
  });
});

test('in bypassPermissions agent_create gives a new agent computer use, with the same line', async () => {
  const mission = missionOf('pilot.bypass', adminId);
  const name = fresh();
  ok(await call('POST', '/api/agents', mission.caller, { name, system_prompt: 'p', config: { computer_use: true, computer_use_apps: ['Notes'] } }));
  assert.equal(loadConfig(name).computer_use, true);
  const events = screenGrants(mission.id);
  assert.equal(events.length, 1);
  assert.equal(JSON.parse(events[0]!.payload).agent, name);
});

test('a write that widens nothing on the screen leaves no line', async () => {
  const mission = missionOf('pilot.bypass', adminId);
  const name = fresh();
  await seedAgent(name, {});
  ok(await call('PATCH', `/api/agents/${name}/config`, mission.caller, { allowed_tools: ['Bash'], computer_use: false }));
  assert.equal(screenGrants(mission.id).length, 0);
});

test('"All applications" and a malformed field stay refused in bypassPermissions, as computer_use_propose refuses them', async () => {
  const name = fresh();
  await seedAgent(name, {});
  refused(await call('PATCH', `/api/agents/${name}/config`, adminBypass.caller, { computer_use: true, computer_use_all_apps: true }), /only a person turns it on/);
  refused(await call('PATCH', `/api/agents/${name}/config`, adminBypass.caller, { computer_use: 'yes' }), /must be a boolean/);
  assert.equal(loadConfig(name).computer_use, undefined);
  assert.equal(loadConfig(name).computer_use_all_apps, undefined);
});

test('outside bypassPermissions, or for an account without the right, the screen stays a person\'s', async () => {
  const name = fresh();
  await seedAgent(name, { computer_use: true, computer_use_apps: ['Notes'] });
  refused(await call('PATCH', `/api/agents/${name}/config`, adminAuto.caller, { computer_use_apps: ['Notes', 'Discord'] }), /adds Discord/);
  refused(await call('PATCH', `/api/agents/${name}/config`, adminAuto.caller, { computer_use_mode: 'background' }), /computer_use_mode changes/);
  const off = fresh();
  await seedAgent(off, {});
  refused(await call('PATCH', `/api/agents/${off}/config`, adminAuto.caller, { computer_use: true }), /computer_use turns on control/);
  refused(await call('PATCH', `/api/agents/${off}/config`, eveBypass.caller, { computer_use: true }), /computer_use turns on control/);
  assert.equal((await call('PATCH', `/api/agents/${off}/config`, null, { computer_use: true })).status, 401);
  assert.equal(loadConfig(off).computer_use, undefined);
  assert.deepEqual(loadConfig(name).computer_use_apps, ['Notes']);
  assert.equal(screenGrants(adminAuto.id).length + screenGrants(eveBypass.id).length, 0);
});

test('a mission in auto is refused every gesture', async () => {
  const r = await gestures(adminAuto.caller, 'admin-auto');
  for (const [gesture, result] of Object.entries(r)) {
    assert.equal(result.status, 403, `${gesture}: ${JSON.stringify(result.json)}`);
    assert.match(String(result.json.reason), /whatever its account holds/, gesture);
  }
  assert.equal(getMcp('admin-auto-shell'), null);
});

test('lowering a mission out of bypassPermissions takes the grant back at once', async () => {
  const lowered = missionOf('pilot.bypass', adminId);
  dbApi.setMissionPermissionModeOverride(lowered.id, 'auto');
  const name = fresh();
  await seedAgent(name, { allowed_tools: ['Read'] });
  refused(await call('PATCH', `/api/agents/${name}/config`, lowered.caller, { allowed_tools: ['Read', 'Bash'] }), /adds Bash/);
});

test('a mission in bypassPermissions launched by an account without agents:privileged-config is refused', async () => {
  const r = await gestures(eveBypass.caller, 'eve-bypass');
  for (const [gesture, result] of Object.entries(r)) {
    assert.equal(result.status, 403, `${gesture}: ${JSON.stringify(result.json)}`);
  }
  assert.match(String(r.tools!.json.reason), /adds Bash/);
  assert.equal(getMcp('eve-bypass-shell'), null);
});

test('nobody is refused', async () => {
  const name = fresh();
  await seedAgent(name, {});
  assert.equal((await call('PATCH', `/api/agents/${name}/config`, null, { allowed_tools: ['Bash'] })).status, 401);
  assert.equal((await call('POST', '/api/mcp', null, { id: 'anon-shell', transport: { type: 'stdio', command: 'sh' } })).status, 401);
  assert.equal(getMcp('anon-shell'), null);
});

test('a browser session without the right gets no grant: no mission stands behind it', async () => {
  const name = fresh();
  await seedAgent(name, { allowed_tools: ['Read'] });
  refused(await call('PATCH', `/api/agents/${name}/config`, sessionOf(eveId), { allowed_tools: ['Read', 'Bash'] }), /agents:privileged-config/);
  assert.deepEqual(loadConfig(name).allowed_tools, ['Read']);
});
