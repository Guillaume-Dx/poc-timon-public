/**
 * The pipeline rules of the series planner card, apart from the DOM: the
 * roles it shows follow the chosen pipeline's agent steps (the mode's table
 * for a built-in, as before), the rows are pre-filled from the steps' models,
 * a group may follow another pipeline only where each part is a chain of its
 * own, and a built-in leaves the answer as it always was.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  answerPipelines, groupPipelineChoices, groupPipelinesAllowed, planChain, planGroupRoles, planMode, planPipelineOptions,
  planRoles, resolvePlanPipeline, stepModels, whereOfMode, type PlanPipelineOption,
} from './series-plan-pipelines';
import type { KanbanPipelineView, PipelineStepView } from '@/plugins-client/kanban/pipeline-types';

function step(s: Partial<PipelineStepView> & Pick<PipelineStepView, 'id' | 'kind'>): PipelineStepView {
  return {
    role: s.kind, instructions: '', output: {}, proof: [], on: {}, maxIterations: 3, terminal: false, scope: 'part', createdBy: 'daemon', ...s,
  };
}
function view(id: string, name: string, builtin: boolean, steps: PipelineStepView[]): KanbanPipelineView {
  return { id, name, version: 1, builtin, steps, owner_user_id: builtin ? null : 'u1', created_at: null, updated_at: null };
}

const uiFlow = view('ui-flow', 'UI change', false, [
  step({ id: 'code', kind: 'code', on: { pass: 'review' }, model: 'sonnet' }),
  step({ id: 'review', kind: 'review', on: { fail: 'code' }, maxIterations: 2, terminal: true, backend: 'claude', model: 'opus', fallbackBackend: 'codex', fallbackModel: 'gpt-5.5' }),
]);
const options = planPipelineOptions([view('alpha', 'Alpha', false, [step({ id: 'code', kind: 'code', terminal: true })]), uiFlow]);
const byId = (id: string) => options.find((o) => o.id === id)!;

test('the list keeps the three built-ins first, even when the daemon gave none, then the person\'s own by name', () => {
  assert.deepEqual(options.map((o) => o.id), ['full', 'code-self', 'code-group', 'alpha', 'ui-flow']);
  // A built-in the daemon did not list still draws its chain.
  assert.deepEqual(planChain(byId('code-group')), { part: [{ kind: 'code', loopMax: null }], job: [{ kind: 'merge', loopMax: null }] });
  assert.deepEqual(planChain(byId('ui-flow')).part, [{ kind: 'code', loopMax: null }, { kind: 'review', loopMax: 2 }]);
});

test('a place and a pipeline give the mode the daemon expects, and back', () => {
  assert.equal(planMode('here', 'ui-flow'), 'sequential-here');
  assert.equal(planMode('new', 'full'), 'sequential-new-mission');
  assert.equal(planMode('kanban', 'code-self'), 'kanban-code-self');
  assert.equal(planMode('kanban', 'code-group'), 'kanban-code-group');
  assert.equal(planMode('kanban', 'ui-flow'), 'kanban-full');
  assert.deepEqual(whereOfMode('kanban-code-group'), { where: 'kanban', pipeline: 'code-group' });
  assert.deepEqual(whereOfMode('sequential-here'), { where: 'here', pipeline: 'full' });
});

test('the roles follow the agent steps of the chosen pipeline; a built-in keeps the rows it always had', () => {
  assert.deepEqual(planRoles('kanban', byId('full')), ['orchestrator', 'code', 'review', 'merge', 'doc']);
  assert.deepEqual(planRoles('kanban', byId('code-self')), ['orchestrator', 'code', 'doc']);
  assert.deepEqual(planRoles('kanban', byId('ui-flow')), ['orchestrator', 'code', 'review']);
  assert.deepEqual(planRoles('new', byId('ui-flow')), ['orchestrator', 'mission']);
  // A group: its own pipeline's roles, else the series ones; none outside the Kanban.
  assert.deepEqual(planGroupRoles('kanban', byId('full'), byId('ui-flow')), ['code', 'review']);
  assert.deepEqual(planGroupRoles('kanban', byId('ui-flow'), null), ['code', 'review']);
  assert.deepEqual(planGroupRoles('kanban', byId('ui-flow'), byId('full')), ['code', 'review', 'merge', 'doc']);
  assert.deepEqual(planGroupRoles('kanban', byId('full'), byId('code-self')), ['code', 'doc']);
  assert.deepEqual(planGroupRoles('here', byId('full'), null), []);
});

test('the rows are pre-filled from the models the steps set', () => {
  const ui = byId('ui-flow');
  assert.deepEqual(stepModels(ui, 'review'), {
    main: { backend: 'claude', model: 'opus' },
    fallback: { backend: 'codex', model: 'gpt-5.5' },
  });
  // A model without its backend rides on the backend that runs the step.
  assert.deepEqual(stepModels(ui, 'code', 'claude'), { main: { backend: 'claude', model: 'sonnet' } });
  assert.deepEqual(stepModels(ui, 'code'), {});
  assert.deepEqual(stepModels(ui, 'merge'), {});
  const none: PlanPipelineOption = { ...ui, steps: [step({ id: 'code', kind: 'code', fallbackBackend: 'none' })] };
  assert.deepEqual(stepModels(none, 'code'), {});
});

test('a group may follow another pipeline only where each part is a chain of its own', () => {
  assert.equal(groupPipelinesAllowed('kanban', byId('full')), true);
  assert.equal(groupPipelinesAllowed('kanban', byId('ui-flow')), true);
  assert.equal(groupPipelinesAllowed('kanban', byId('code-group')), false);
  assert.equal(groupPipelinesAllowed('here', byId('full')), false);
  assert.deepEqual(groupPipelineChoices(options).map((o) => o.id), ['full', 'code-self', 'alpha', 'ui-flow']);
});

test('the answer names a pipeline only when it is not a built-in, and a group only when it differs', () => {
  assert.deepEqual(answerPipelines('kanban', byId('full'), { simple: null, complex: byId('ui-flow') }), { groups: { complex: 'ui-flow' } });
  assert.deepEqual(answerPipelines('kanban', byId('ui-flow'), { simple: byId('ui-flow') }), { pipeline: 'ui-flow', groups: {} });
  assert.deepEqual(answerPipelines('kanban', byId('code-group'), { simple: byId('ui-flow') }), { groups: {} });
  assert.deepEqual(answerPipelines('new', byId('ui-flow'), { simple: byId('full') }), { groups: {} });
});

test('a pipeline the list no longer has is said missing once the list is read, never before', () => {
  assert.deepEqual(resolvePlanPipeline('gone', options, true), { option: null, missing: 'gone' });
  assert.equal(resolvePlanPipeline('gone', options, false).missing, null);
  assert.equal(resolvePlanPipeline('ui-flow', options, true).option?.name, 'UI change');
  assert.deepEqual(resolvePlanPipeline(undefined, options, true), { option: null, missing: null });
});
