/**
 * The LLM of a user pipeline step's task (`userStepLlmOf`, `resolveRoleSpec`,
 * `resolveTaskLlm`): the step's backend and model apply only where the agent's
 * own setting leaves the choice open, and the series plan override (per role,
 * then per group) and the task's own override still win over both. Built-in
 * steps never read anything from a pipeline.
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
await import('../tests/helpers/claude-provider.js');
const { upsertAgent } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { resolveRoleSpec, resolveTaskLlm } = await import('./dispatcher.js');
const { createKanbanPipeline } = await import('./kanban-pipelines.js');
const { taskFallbackOf, userStepLlmOf } = await import('./user-pipeline-step.js');

function agent(name: string, config: Record<string, unknown>): void {
  upsertAgent({ name, system_prompt: 'witness', config: { cwd: process.cwd(), skills: [], mcp_servers: [], memory_scope: 'NONE', ...config } });
}
agent('llm.bare', {});
agent('llm.own-model', { backend: 'claude', model: 'opus' });
agent('llm.own-backend', { backend: 'claude' });

const flow = createKanbanPipeline({
  id: 'model-flow',
  name: 'Model flow',
  steps: [
    { id: 'code', kind: 'code', role: 'code', terminal: true, backend: 'claude', model: 'sonnet', fallbackBackend: 'none' },
  ],
}, null, { checkModels: () => [] }).definition;

/** A root code task of the pipeline, started so its chain froze the copy. */
function root(agentName: string, opts: { pipeline?: string; seriesId?: string } = {}) {
  const id = randomUUID();
  dbApi.createTask(id, 'part', agentName, { type: 'code', pipeline: opts.pipeline ?? flow.id, seriesId: opts.seriesId ?? null });
  const missionId = randomUUID();
  dbApi.createMission(missionId, agentName, 'part');
  dbApi.assignTaskMission(id, missionId);
  return dbApi.getTask(id)!;
}

test('an agent with no model of its own runs the step\'s model; with no backend either, the step\'s backend', () => {
  const task = root('llm.bare');
  assert.deepEqual(userStepLlmOf(task), { backend: 'claude', model: 'sonnet', fallbackBackend: 'none', fallbackModel: undefined });
  const spec = resolveRoleSpec(task);
  assert.equal(spec.backend, 'claude');
  assert.equal(spec.model, 'sonnet');
  assert.deepEqual(resolveTaskLlm(task), { backend: 'claude', model: 'sonnet' });

  const ownBackend = root('llm.own-backend');
  assert.equal(resolveRoleSpec(ownBackend).backend, null, 'the agent\'s backend is left to the spawn');
  assert.equal(resolveRoleSpec(ownBackend).model, 'sonnet', 'same backend, no model of its own: the step\'s');
});

test('the agent\'s own model wins over the step\'s', () => {
  const task = root('llm.own-model');
  assert.equal(resolveRoleSpec(task).model, null, 'nothing above the agent: the spawn reads its config');
  assert.deepEqual(resolveTaskLlm(task), { backend: 'claude', model: 'opus' });
});

test('the series plan override wins over the step, per role then per group, and the task\'s own over all', () => {
  const seriesId = randomUUID();
  dbApi.setSeriesRole(seriesId, 'code', null, 'haiku');
  const task = root('llm.bare', { seriesId });
  assert.equal(resolveRoleSpec(task).model, 'haiku');
  assert.equal(resolveTaskLlm(task).model, 'haiku');

  dbApi.updateTask(task.id, { modelOverride: 'opus' });
  const overridden = dbApi.getTask(task.id)!;
  assert.equal(resolveRoleSpec(overridden).model, 'opus');
});

test('a built-in chain reads nothing from a pipeline', () => {
  const task = root('llm.bare', { pipeline: 'full' });
  assert.equal(userStepLlmOf(task), null);
  assert.equal(resolveRoleSpec(task).model, null);
  assert.equal(resolveRoleSpec(task).backend, null);
});

test('the step\'s fallback stands in for a task that sets none, and gives way to one that does', () => {
  const task = root('llm.bare');
  const step = userStepLlmOf(task);
  assert.deepEqual(taskFallbackOf(task, step), { backend: 'none', model: null });
  assert.deepEqual(taskFallbackOf({ ...task, fallback_backend_override: 'claude', fallback_model_override: 'haiku' }, step), { backend: 'claude', model: 'haiku' });
  assert.deepEqual(taskFallbackOf(task, null), { backend: null, model: null });
});
