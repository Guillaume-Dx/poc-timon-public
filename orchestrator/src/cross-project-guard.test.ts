/**
 * The guard on writes into another project's folder (TODO #1239): refused at
 * once on a mission nobody watches, a person's card on a conversation, only a
 * line in the thread in `bypassPermissions`, and nothing at all for a write in
 * the mission's own project. The last tests run
 * claude's real `PreToolUse` hook (`bin/write-guard-hook.mjs`) against the
 * real route, its authentication included.
 */
import { createTestAccount } from '../tests/helpers/accounts.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-cross-project-guard-'));
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { dbApi } = await import('./db.js');
const { createDaemonAuthMiddleware, ensureDaemonToken } = await import('./plugins-bundled/http/auth.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');
const { listPending, resolvePermission } = await import('./permissions.js');
const { crossProjectWriteGuard } = await import('./cross-project-guard.js');
const { forgetProjectRoots } = await import('./cross-project-writes.js');
const { writeMeta } = await import('./projects.js');
const { agentConfig, agentDir } = await import('./paths.js');

const HOOK = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'write-guard-hook.mjs');

const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'timon-xguard-')));
const MOTION = join(WORK, 'motion');
const SITE = join(WORK, 'site');
for (const dir of [MOTION, SITE]) mkdirSync(dir, { recursive: true });
writeMeta('motion', { cwd: MOTION });
writeMeta('site', { cwd: SITE });
forgetProjectRoots();
mkdirSync(agentDir('motion.main'), { recursive: true });
writeFileSync(agentConfig('motion.main'), JSON.stringify({ cwd: MOTION, project: 'motion', backend: 'claude' }));

const owner = createTestAccount(dbApi, { email: 'owner@example.test', name: 'Owner', passwordHash: 'x' });
const CHAT = randomUUID();
const NIGHT = randomUUID();
const CHAT_BYPASS = randomUUID();
const NIGHT_BYPASS = randomUUID();
const TASK_AUTO = randomUUID();
dbApi.createMission(CHAT, 'motion.main', 'fix the hero', { channel: 'chat' }, owner.id);
dbApi.createMission(NIGHT, 'motion.main', 'nightly fix', { channel: 'routine' }, owner.id);
dbApi.createMission(CHAT_BYPASS, 'motion.main', 'move the old setup in', { channel: 'chat' }, owner.id);
dbApi.createMission(NIGHT_BYPASS, 'motion.main', 'nightly move', { channel: 'routine' }, owner.id);
dbApi.createMission(TASK_AUTO, 'motion.main', 'kanban fix', { channel: 'dispatcher' }, owner.id);
dbApi.setMissionPermissionModeOverride(CHAT_BYPASS, 'bypassPermissions');
dbApi.setMissionPermissionModeOverride(NIGHT_BYPASS, 'bypassPermissions');
dbApi.setMissionPermissionModeOverride(CHAT, 'auto');
dbApi.setMissionPermissionModeOverride(TASK_AUTO, 'auto');
const daemonToken = ensureDaemonToken();

const editSite = { file_path: join(SITE, 'src', 'hero.css'), old_string: 'a', new_string: 'b' };

async function waitForCard(missionId: string, toolUseId: string) {
  for (let i = 0; i < 150; i++) {
    const card = listPending(missionId).find((p) => p.tool_use_id === toolUseId);
    if (card) return card;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('no card was opened');
}

test('an unattended mission is refused a write into another project, with no card and a trace in its thread', async () => {
  const toolUseId = `tu-${randomUUID()}`;
  const verdict = await crossProjectWriteGuard({ missionId: NIGHT, agent: 'motion.main', toolName: 'Edit', input: editSite, toolUseId });
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.decision === 'deny' ? verdict.message : '', /another project's folder.*project site/);
  assert.ok(!listPending(NIGHT).some((p) => p.tool_use_id === toolUseId));
  const refused = dbApi.listEvents(NIGHT).filter((e) => e.type === 'cross_project_write_refused');
  assert.equal(refused.length, 1);
  assert.deepEqual(JSON.parse(refused[0]!.payload).writes, [{ project: 'site', path: editSite.file_path }]);
});

test('in bypassPermissions, a write into another project opens no card and leaves a line in the thread, attended or not', async () => {
  for (const missionId of [CHAT_BYPASS, NIGHT_BYPASS]) {
    const toolUseId = `tu-${randomUUID()}`;
    const verdict = await crossProjectWriteGuard({ missionId, agent: 'motion.main', toolName: 'Edit', input: editSite, toolUseId });
    assert.deepEqual(verdict, { decision: 'none' });
    assert.ok(!listPending(missionId).some((p) => p.tool_use_id === toolUseId));
    const events = dbApi.listEvents(missionId);
    assert.ok(!events.some((e) => e.type === 'cross_project_write_refused'));
    const noted = events.filter((e) => e.type === 'cross_project_write_unguarded');
    assert.equal(noted.length, 1);
    assert.deepEqual(JSON.parse(noted[0]!.payload).writes, [{ project: 'site', path: editSite.file_path }]);
  }
});

test('a Kanban task in auto is still refused a write into another project', async () => {
  const verdict = await crossProjectWriteGuard({ missionId: TASK_AUTO, agent: 'motion.main', toolName: 'Edit', input: editSite, toolUseId: `tu-${randomUUID()}` });
  assert.equal(verdict.decision, 'deny');
  assert.equal(dbApi.listEvents(TASK_AUTO).filter((e) => e.type === 'cross_project_write_refused').length, 1);
});

test('a conversation in auto waits for the person, on a card that names the project and remembers nothing', async () => {
  const toolUseId = `tu-${randomUUID()}`;
  const pending = crossProjectWriteGuard({
    missionId: CHAT, agent: 'motion.main', toolName: 'Bash', input: { command: `cd ${SITE} && git commit -am fit` }, toolUseId,
  });
  const card = await waitForCard(CHAT, toolUseId);
  assert.deepEqual(card.cross_project, [{ project: 'site', path: SITE }]);
  // Neither a remembered approval nor a paste button: only this write, by a person.
  assert.equal(card.scopes, undefined);
  assert.equal(card.choices, undefined);
  assert.ok(resolvePermission(card.id, { behavior: 'allow', updatedInput: {} }, 'ui_card_allow'));
  assert.deepEqual(await pending, { decision: 'allow' });

  const refusedId = `tu-${randomUUID()}`;
  const refused = crossProjectWriteGuard({ missionId: CHAT, agent: 'motion.main', toolName: 'Edit', input: editSite, toolUseId: refusedId });
  const second = await waitForCard(CHAT, refusedId);
  assert.ok(resolvePermission(second.id, { behavior: 'deny', message: '' }, 'ui_card_deny'));
  const verdict = await refused;
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.decision === 'deny' ? verdict.message : '', /refused this write into another project/);
});

test('a write in the mission\'s own project, or a read of another, asks nothing', async () => {
  for (const [toolName, input] of [
    ['Edit', { file_path: join(MOTION, 'a.css'), old_string: 'a', new_string: 'b' }],
    ['Bash', { command: `git -C ${SITE} log -3 && cat ${SITE}/README.md` }],
    ['Read', { file_path: join(SITE, 'a.css') }],
  ] as const) {
    const verdict = await crossProjectWriteGuard({ missionId: NIGHT, agent: 'motion.main', toolName, input, toolUseId: `tu-${randomUUID()}` });
    assert.deepEqual(verdict, { decision: 'none' }, toolName);
  }
});

async function listen(): Promise<{ url: string; close: () => Promise<void> }> {
  const app = express();
  app.use(createDaemonAuthMiddleware({ token: daemonToken, required: false }));
  app.use(express.json());
  registerRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((done, fail) => server.close((err) => err ? fail(err) : done())),
  };
}

/** Runs the real hook as claude would: the call on stdin, the answer on stdout. */
async function runHook(url: string, missionId: string, token: string | undefined, call: unknown): Promise<string> {
  const child = spawn(process.execPath, [HOOK], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, TIMON_ORCH_URL: url, TIMON_MISSION_ID: missionId, ...(token ? { TIMON_API_TOKEN: token } : {}) },
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => { out += c; });
  child.stdin.end(JSON.stringify(call));
  const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
  await once(child, 'close');
  clearTimeout(timer);
  return out.trim();
}

const decisionOf = (out: string) =>
  (JSON.parse(out) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput;

test('the hook: an unattended commit in another repository is denied; an own write, or a bypass mission, gets no opinion', async () => {
  const server = await listen();
  try {
    const token = issueMissionApiToken(NIGHT);
    const denied = await runHook(server.url, NIGHT, token, {
      hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `cd ${SITE} && git commit -m x` }, tool_use_id: `tu-${randomUUID()}`,
    });
    assert.equal(decisionOf(denied).permissionDecision, 'deny');
    assert.match(decisionOf(denied).permissionDecisionReason, /another project's folder/);
    const own = await runHook(server.url, NIGHT, token, {
      hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(MOTION, 'x.md'), content: 'x' }, tool_use_id: `tu-${randomUUID()}`,
    });
    assert.equal(own, '');
    const unguarded = await runHook(server.url, NIGHT_BYPASS, issueMissionApiToken(NIGHT_BYPASS), {
      hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `cd ${SITE} && git commit -m x` }, tool_use_id: `tu-${randomUUID()}`,
    });
    assert.equal(unguarded, '', 'bypassPermissions: claude decides, the hook has no opinion');
  } finally {
    await server.close();
  }
});

test('the route refuses an anonymous caller and a token of another mission; the hook then denies', async () => {
  assert.ok(dbApi.countUsers() > 0, 'accounts exist: anonymous is no longer tolerated');
  const server = await listen();
  try {
    const body = { mission_id: NIGHT, tool_name: 'Edit', tool_input: editSite, tool_use_id: `tu-${randomUUID()}` };
    const anonymous = await fetch(`${server.url}/api/permissions/write-guard`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(anonymous.status, 401);
    const other = await fetch(`${server.url}/api/permissions/write-guard`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${issueMissionApiToken(CHAT)}` },
      body: JSON.stringify(body),
    });
    assert.equal(other.status, 403);
    const out = await runHook(server.url, NIGHT, undefined, { tool_name: 'Edit', tool_input: editSite, tool_use_id: `tu-${randomUUID()}` });
    assert.equal(decisionOf(out).permissionDecision, 'deny');
  } finally {
    await server.close();
  }
});
