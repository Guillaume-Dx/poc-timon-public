/**
 * Creating a task with a Kanban pipeline a person wrote (`POST /api/tasks`,
 * the route behind `timon task create` and `kanban_add`, and the promotion of
 * an idea): accepted when the creator sees the pipeline, refused when it is
 * unknown or someone else's, the two refusals worded alike so an id cannot be
 * probed, and without repeating the id that was sent. The built-ins are
 * accepted as before.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-task-user-pipeline-'));
await import('../../../tests/helpers/paid-license.js');
await import('../../../tests/helpers/claude-provider.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { createTestAccount, grantTestPermissions } = await import('../../../tests/helpers/accounts.js');
const { dbApi } = await import('../../db.js');
const { agentDir } = await import('../../paths.js');
const { issueMissionApiToken } = await import('../../users/api-tokens.js');
const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes } = await import('./routes.js');
const { createKanbanPipeline } = await import('../../kanban-pipelines.js');

const OPERATOR = 'user-pipeline-operator';
for (const [name, config] of Object.entries({ _main: { role: 'orchestrator' }, worker: {} })) {
  mkdirSync(agentDir(name), { recursive: true });
  writeFileSync(join(agentDir(name), 'system-prompt.md'), 'test');
  writeFileSync(join(agentDir(name), 'config.json'), JSON.stringify({ cwd: process.env.TIMON_HOME, ...config }));
}

const alice = createTestAccount(dbApi, { email: 'alice@example.test', name: 'Alice', passwordHash: 'x' });
const bob = createTestAccount(dbApi, { email: 'bob@example.test', name: 'Bob', passwordHash: 'x' });
for (const user of [alice, bob]) grantTestPermissions(dbApi, user.id, ['kanban:read', 'kanban:write']);

const viewerOf = (id: string) => ({ id, isSuperadmin: false, permissions: dbApi.listPermissionsForUser(id) });
const steps = [
  { id: 'code', kind: 'code', role: 'code', on: { pass: 'review' } },
  {
    id: 'review', kind: 'review', role: 'review', maxIterations: 2,
    output: { verdict: { type: 'enum', values: ['pass', 'changes_requested'] } },
    proof: [{ id: 'review_verdict', field: 'verdict', equals: 'pass' }],
    on: { pass: 'merge', fail: 'code' },
  },
  {
    id: 'merge', kind: 'merge', role: 'merge', terminal: true,
    output: { merged_sha: { type: 'git_sha' } }, proof: [{ id: 'merged_sha', field: 'merged_sha' }],
  },
];
const ALICE_FLOW = createKanbanPipeline({ id: 'alice-flow', name: 'Alice flow', steps }, viewerOf(alice.id), { checkModels: () => [] }).definition.id;

function missionOf(userId: string): string {
  const id = randomUUID();
  dbApi.createMission(id, '_main', 'pilot', undefined, userId);
  return issueMissionApiToken(id);
}
const CALLERS = {
  anonymous: null,
  operator: OPERATOR,
  alice: missionOf(alice.id),
  bob: missionOf(bob.id),
} as const;
type Caller = keyof typeof CALLERS;

const app = express();
app.use(createDaemonAuthMiddleware({ token: OPERATOR, required: true }));
app.use(express.json());
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.closeAllConnections(); server.close(); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function create(as: Caller, pipeline: string | undefined): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const bearer = CALLERS[as];
  const r = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ title: 'Part', agent_name: 'worker', type: 'research', ...(pipeline ? { pipeline } : {}) }),
  });
  const text = await r.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON */ }
  return { status: r.status, body, text };
}

const pipelineOf = (body: Record<string, unknown>): unknown => (body.task as { pipeline?: unknown } | undefined)?.pipeline;

test('an anonymous request is refused before the pipeline is looked at', async () => {
  const r = await create('anonymous', ALICE_FLOW);
  assert.equal(r.status, 401);
});

test('the owner of a Kanban pipeline creates a task that names it', async () => {
  const r = await create('alice', ALICE_FLOW);
  assert.equal(r.status, 201, r.text);
  assert.equal(pipelineOf(r.body), ALICE_FLOW);
});

test('the operator, who sees every task, may name any Kanban pipeline', async () => {
  const r = await create('operator', ALICE_FLOW);
  assert.equal(r.status, 201, r.text);
  assert.equal(pipelineOf(r.body), ALICE_FLOW);
});

test('someone else\'s pipeline and an unknown one are refused alike, without the id', async () => {
  const hidden = await create('bob', ALICE_FLOW);
  const unknown = await create('bob', 'no-such-flow');
  for (const [r, id] of [[hidden, ALICE_FLOW], [unknown, 'no-such-flow']] as const) {
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'task_field_invalid');
    assert.match(String(r.body.error), /unknown pipeline/);
    assert.ok(!r.text.includes(id), 'the refused id is not repeated');
  }
  assert.equal(hidden.body.error, unknown.body.error, 'nothing tells a hidden pipeline from a missing one');
});

test('the built-ins are accepted as before', async () => {
  for (const pipeline of ['full', 'code-self', 'code-group']) {
    const r = await create('bob', pipeline);
    assert.equal(r.status, 201, r.text);
    assert.equal(pipelineOf(r.body), pipeline);
  }
});

test('a deleted pipeline can no longer be named', async () => {
  const flow = createKanbanPipeline({ id: 'short-lived', name: 'Short lived', steps }, viewerOf(alice.id), { checkModels: () => [] });
  assert.equal((await create('alice', flow.definition.id)).status, 201);
  dbApi.deleteKanbanPipeline(flow.definition.id);
  assert.equal((await create('alice', flow.definition.id)).status, 400);
});
