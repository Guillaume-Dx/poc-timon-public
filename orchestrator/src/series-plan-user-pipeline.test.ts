/**
 * A series plan answer that names a Kanban pipeline a person wrote: its code
 * task commands carry that id instead of `full`, it is accepted with
 * `kanban-full` only, and the planner refuses one the account answering the
 * card does not see. An answer without the field gives the same commands as
 * before, to the byte.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeHomeOnExit } from '../tests/helpers/test-home.js';

const TMP_HOME = mkdtempSync(join(tmpdir(), 'timon-series-plan-pipeline-test-'));
process.env.TIMON_HOME = TMP_HOME;
removeHomeOnExit(TMP_HOME);
await import('../tests/helpers/paid-license.js');

const { requestPermission, resolvePermission, listPending } = await import('./permissions.js');
const { seriesPlanCommands, validateSeriesPlanAnswer } = await import('./series-plan.js');
const { dbApi } = await import('./db.js');
const { createKanbanPipeline } = await import('./kanban-pipelines.js');
const { createTestAccount, grantTestPermissions } = await import('../tests/helpers/accounts.js');

const steps = [
  { id: 'code', kind: 'code', role: 'code', on: { pass: 'review' } },
  {
    id: 'review', kind: 'review', role: 'review', terminal: true,
    output: { verdict: { type: 'enum', values: ['pass', 'changes_requested'] } },
    proof: [{ id: 'review_verdict', field: 'verdict', equals: 'pass' }],
    on: { fail: 'code' },
  },
];

test('the commands of a plan name its own pipeline on every part, and nothing else changes', () => {
  const volets = [{ title: 'Front' }, { title: 'Core' }];
  const before = seriesPlanCommands({ mode: 'kanban-full', roles: { review: { model: 'opus' } } }, volets);
  const after = seriesPlanCommands({ mode: 'kanban-full', roles: { review: { model: 'opus' } }, pipeline: 'ui-flow' }, volets);
  assert.deepEqual(after, before.map((c) => c.replace('--pipeline full', '--pipeline ui-flow')));
  assert.equal(after.filter((c) => c.includes('--pipeline ui-flow')).length, 2);
});

test('the answer is checked: a pipeline id, kanban-full only for a user pipeline, a built-in matching its mode', () => {
  assert.equal(validateSeriesPlanAnswer({ mode: 'kanban-full', roles: {}, pipeline: 'ui-flow' }), null);
  assert.equal(validateSeriesPlanAnswer({ mode: 'kanban-full', roles: {}, pipeline: 'full' }), null);
  assert.equal(validateSeriesPlanAnswer({ mode: 'kanban-code-self', roles: {}, pipeline: 'code-self' }), null);
  assert.match(validateSeriesPlanAnswer({ mode: 'kanban-code-group', roles: {}, pipeline: 'ui-flow' }) ?? '', /needs mode `kanban-full`/);
  assert.match(validateSeriesPlanAnswer({ mode: 'kanban-full', roles: {}, pipeline: 'code-self' }) ?? '', /does not match mode/);
  const secretish = 'sk-ant-api03 NOT AN ID';
  const refusal = validateSeriesPlanAnswer({ mode: 'kanban-full', roles: {}, pipeline: secretish }) ?? '';
  assert.match(refusal, /not a pipeline id/);
  assert.ok(!refusal.includes(secretish), 'the value sent is not repeated');
  assert.match(validateSeriesPlanAnswer({ mode: 'kanban-full', roles: {}, pipeline: 3 }) ?? '', /not a pipeline id/);
});

test('the planner refuses a pipeline the account answering does not see, and accepts its own', async () => {
  const alice = createTestAccount(dbApi, { email: 'alice@example.test', name: 'Alice', passwordHash: 'x' });
  const bob = createTestAccount(dbApi, { email: 'bob@example.test', name: 'Bob', passwordHash: 'x' });
  for (const user of [alice, bob]) grantTestPermissions(dbApi, user.id, ['kanban:read', 'kanban:write']);
  const viewer = { id: alice.id, isSuperadmin: false, permissions: dbApi.listPermissionsForUser(alice.id) };
  createKanbanPipeline({ id: 'alice-flow', name: 'Alice flow', steps }, viewer, { checkModels: () => [] });

  const form = { form: { kind: 'series_plan', chantier: 'Feature', volets: [{ title: 'Front' }] } };
  async function answer(missionId: string, owner: string, pipeline: string) {
    dbApi.createMission(missionId, 'acme.main', 'pilot', undefined, owner);
    const pending = requestPermission({ mission_id: missionId, agent: 'acme.main', tool_name: 'ask_user', input: form, tool_use_id: `tu-${missionId}` });
    resolvePermission(listPending(missionId)[0]!.id, { behavior: 'allow', updatedInput: { plan: { mode: 'kanban-full', roles: {}, pipeline } } });
    return pending;
  }

  const own = await answer('alice-pilot', alice.id, 'alice-flow');
  assert.equal(own.behavior, 'allow');
  const commands = own.behavior === 'allow' ? (own.updatedInput as { commands: string[] }).commands : [];
  assert.deepEqual(commands, ["timon task create --type code --pipeline alice-flow --title Front --description '<part brief>'"]);

  for (const [mission, pipeline] of [['bob-pilot', 'alice-flow'], ['bob-pilot-2', 'no-such-flow']] as const) {
    const refused = await answer(mission, bob.id, pipeline);
    assert.equal(refused.behavior, 'deny');
    const message = refused.behavior === 'deny' ? refused.message : '';
    assert.match(message, /unknown or not visible/);
    assert.ok(!message.includes(pipeline), 'the id is not repeated');
  }
});
