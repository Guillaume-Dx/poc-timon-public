/**
 * What a user pipeline's line must meet to run (`validateUserPipeline`), and
 * how the dependency gate (`merge-gate.ts`) judges a `code` dependency whose
 * chain follows a user pipeline: on that chain's definition, its terminal
 * step releasing the dependents, with or without a review step.
 *
 * Pure: no database, the definitions are handed in.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TaskRow } from './db.js';

// `kanban-pipelines.ts` reads the database module: a throwaway home.
process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-user-pipeline-gate-'));
const { evaluateDeps } = await import('./merge-gate.js');
const { KanbanPipelineError, validateUserPipeline } = await import('./kanban-pipelines.js');
const { pipelineDefinitionSchema } = await import('./pipeline-definition.js');

const verdict = { verdict: { type: 'enum', values: ['pass', 'changes_requested'] } };
const reviewProof = [{ id: 'review_verdict', field: 'verdict', equals: 'pass' }];
const sha = { merged_sha: { type: 'git_sha' } };
const shaProof = [{ id: 'merged_sha', field: 'merged_sha' }];

function issuesOf(steps: unknown[]): { path: (string | number)[]; message: string }[] {
  try {
    validateUserPipeline({ id: 'flow', name: 'Flow', version: 1, builtin: false, steps }, () => []);
    return [];
  } catch (err) {
    assert.ok(err instanceof KanbanPipelineError);
    return err.issues;
  }
}

test('a line runs its kinds in order: code, review, merge, doc', () => {
  const issues = issuesOf([
    { id: 'code', kind: 'code', role: 'code', on: { pass: 'merge' } },
    { id: 'merge', kind: 'merge', role: 'merge', output: sha, proof: shaProof, on: { pass: 'review' } },
    { id: 'review', kind: 'review', role: 'review', output: verdict, proof: reviewProof, terminal: true },
  ]);
  assert.deepEqual(issues.map((i) => i.path.join('.')), ['steps.2.kind']);
  assert.match(issues[0]!.message, /cannot come after the merge step "merge"/);
});

test('a doc step is never terminal, a review proves its verdict, a merge its sha, only a review fails', () => {
  const issues = issuesOf([
    { id: 'code', kind: 'code', role: 'code', on: { pass: 'review' } },
    { id: 'review', kind: 'review', role: 'review', output: verdict, on: { pass: 'merge', fail: 'code' } },
    { id: 'merge', kind: 'merge', role: 'merge', output: sha, on: { pass: 'doc', fail: 'code' } },
    { id: 'doc', kind: 'doc', role: 'doc', terminal: true },
  ]);
  assert.deepEqual(issues.map((i) => i.path.join('.')).sort(), [
    'steps.1.proof', 'steps.2.on.fail', 'steps.2.proof', 'steps.3.terminal',
  ]);
});

test('every built-in still passes the user checks: duplicating one stays possible', async () => {
  const { BUILTIN_PIPELINES } = await import('./pipeline-modes.js');
  for (const def of BUILTIN_PIPELINES) {
    assert.doesNotThrow(() => validateUserPipeline({ ...structuredClone(def), id: `${def.id}-copy`, builtin: false }, () => []), def.id);
  }
});

type DepRow = Pick<TaskRow, 'id' | 'type' | 'status' | 'done_comment'>
  & Partial<Pick<TaskRow, 'iteration' | 'verification_root_id' | 'pipeline' | 'branch_name' | 'deps' | 'merged_commit_sha'>>;

function definition(steps: unknown[]) {
  return pipelineDefinitionSchema.parse({ id: 'flow', name: 'Flow', version: 1, builtin: false, steps });
}

const codeThenMerge = definition([
  { id: 'code', kind: 'code', role: 'code', on: { pass: 'merge' } },
  { id: 'merge', kind: 'merge', role: 'merge', output: sha, proof: shaProof, terminal: true },
]);
const codeThenReview = definition([
  { id: 'code', kind: 'code', role: 'code', on: { pass: 'review' } },
  { id: 'review', kind: 'review', role: 'review', output: verdict, proof: reviewProof, on: { fail: 'code' }, terminal: true },
]);

function gate(chain: DepRow[], def: ReturnType<typeof definition>) {
  const rows = new Map(chain.map((t) => [t.id, t]));
  return evaluateDeps(
    { type: 'code', deps: '["c1"]' },
    (id) => rows.get(id),
    () => chain,
    () => chain,
    () => 'local',
    () => def,
  );
}

const code: DepRow = { id: 'c1', type: 'code', status: 'DONE', done_comment: 'done', pipeline: 'flow', branch_name: 'feat', iteration: 1 };

test('code then merge: a dependent waits for the merge of the code task, then starts', () => {
  const waiting = gate([code], codeThenMerge);
  assert.equal(waiting.ok, false);
  assert.match(waiting.ok ? '' : waiting.waitingFor ?? '', /its merge has not been created yet/);
  const open: DepRow = { id: 'm1', type: 'merge', status: 'PENDING', done_comment: null, deps: '["c1"]' };
  assert.match((g => g.ok ? '' : g.waitingFor ?? '')(gate([code, open], codeThenMerge)), /merge m1 of code c1 is PENDING/);
  assert.deepEqual(gate([code, { ...open, status: 'DONE' }], codeThenMerge), { ok: true });
});

test('a review as terminal step: its pass releases the dependents, with no merge at all', () => {
  const review: DepRow = { id: 'r1', type: 'review', status: 'DONE', done_comment: 'verdict: changes_requested', verification_root_id: 'c1', iteration: 1, deps: '["c1"]' };
  assert.equal(gate([code, review], codeThenReview).ok, false);
  assert.deepEqual(gate([code, { ...review, done_comment: 'verdict: pass' }], codeThenReview), { ok: true });
});

test('without a definition lookup, a user pipeline dependency is held like full, as before', () => {
  const rows = new Map([[code.id, code]]);
  const held = evaluateDeps({ type: 'code', deps: '["c1"]' }, (id) => rows.get(id), () => [code], () => [code]);
  assert.equal(held.ok, false);
  assert.match(held.ok ? '' : held.waitingFor ?? '', /its review has not been created yet/);
});
