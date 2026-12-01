/**
 * Tests of the pipeline definition schema (pipeline-definition.ts): the three
 * built-ins pass it unchanged, and a malformed definition is refused with the
 * reason named.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_STEPS, pipelineDefinitionSchema, type PipelineDefinition } from './pipeline-definition.js';
import { BUILTIN_PIPELINES, definitionFor } from './pipeline-modes.js';

/** A plain mutable copy of the `full` built-in to break in each case. */
function fullCopy(): Record<string, unknown> & { steps: Record<string, unknown>[] } {
  return structuredClone(definitionFor('full')) as unknown as Record<string, unknown> & { steps: Record<string, unknown>[] };
}

function refusal(input: unknown): string {
  const result = pipelineDefinitionSchema.safeParse(input);
  assert.equal(result.success, false, 'the definition should be refused');
  return result.error!.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
}

test('the schema accepts the three built-ins as they are', () => {
  assert.equal(BUILTIN_PIPELINES.length, 3);
  for (const def of BUILTIN_PIPELINES) {
    const parsed = pipelineDefinitionSchema.safeParse(def);
    assert.ok(parsed.success, `${def.id}: ${parsed.error?.message}`);
    // Every default is already written out: parsing changes nothing.
    assert.deepEqual(parsed.data, def, def.id);
  }
});

test('the schema applies the defaults of a minimal definition', () => {
  const parsed: PipelineDefinition = pipelineDefinitionSchema.parse({
    id: 'mini', name: 'Mini', version: 1, builtin: false,
    steps: [{ id: 'code', kind: 'code', role: 'code', terminal: true }],
  });
  assert.deepEqual(parsed.steps[0], {
    id: 'code', kind: 'code', role: 'code', instructions: '', output: {}, proof: [], on: {},
    maxIterations: 3, terminal: true, scope: 'part', createdBy: 'daemon',
  });
});

test('an unknown key is refused, at the top and in a step', () => {
  assert.match(refusal({ ...fullCopy(), owner: 'me' }), /owner/);
  const def = fullCopy();
  def.steps[0]!.condition = 'has_changes';
  assert.match(refusal(def), /condition/);
});

test('an unknown step kind is refused, a declared but unimplemented one too', () => {
  for (const kind of ['deploy', 'approval', 'open_pr']) {
    const def = fullCopy();
    def.steps[1]!.kind = kind;
    assert.match(refusal(def), /steps\.1\.kind/, kind);
  }
});

test('a proof on a field missing from the output is refused', () => {
  const def = fullCopy();
  def.steps[2]!.output = {};
  assert.match(refusal(def), /steps\.2\.proof\.0\.field: proof on a field missing from the output$/m);
});

test('a proof on a field of the wrong type, or an impossible value, is refused', () => {
  const wrongType = fullCopy();
  wrongType.steps[2]!.output = { merged_sha: { type: 'text', required: true } };
  assert.match(refusal(wrongType), /merged_sha needs a git_sha field/);

  const wrongValue = fullCopy();
  wrongValue.steps[1]!.proof = [{ id: 'review_verdict', field: 'verdict', equals: 'approved' }];
  assert.match(refusal(wrongValue), /steps\.1\.proof\.0\.equals: not a value of the enum output field this proof names/);
  assert.doesNotMatch(refusal(wrongValue), /approved/, 'the refused value is never repeated');
});

test('a transition to a missing step, or to itself, is refused', () => {
  const missing = fullCopy();
  missing.steps[1]!.on = { pass: 'deploy', fail: 'code' };
  assert.match(refusal(missing), /steps\.1\.on\.pass: transition to an unknown step$/m);
  assert.doesNotMatch(refusal(missing), /deploy/, 'the refused target is never repeated');

  const loop = fullCopy();
  loop.steps[1]!.on = { fail: 'review' };
  assert.match(refusal(loop), /cannot transition to itself/);
});

test('a pass or timeout transition back to an earlier step is refused', () => {
  const backPass = fullCopy();
  backPass.steps[2]!.on = { pass: 'review' };
  assert.match(refusal(backPass), /steps\.2\.on\.pass: a pass transition cannot go back to an earlier step "review"/);

  const backTimeout = fullCopy();
  backTimeout.steps[1]!.on = { fail: 'code', timeout: 'code' };
  assert.match(refusal(backTimeout), /steps\.1\.on\.timeout: a timeout transition cannot go back to an earlier step "code"/);
});

test('a fail transition from review back to code, and forward pass and timeout, are accepted', () => {
  const def = fullCopy();
  assert.equal((def.steps[1]!.on as { fail?: string }).fail, 'code');
  def.steps[1]!.on = { pass: 'merge', fail: 'code', timeout: 'doc' };
  const parsed = pipelineDefinitionSchema.safeParse(def);
  assert.ok(parsed.success, parsed.error?.message);
});

test('more than the maximum number of steps is refused', () => {
  const steps = Array.from({ length: MAX_STEPS + 1 }, (_, i) => ({
    id: `s${i}`, kind: i === 0 ? 'code' : 'doc', role: 'doc', terminal: i === 0,
  }));
  assert.match(refusal({ id: 'long', name: 'Long', version: 1, builtin: false, steps }), /steps/);
  // The maximum itself is accepted.
  assert.ok(pipelineDefinitionSchema.safeParse({ id: 'long', name: 'Long', version: 1, builtin: false, steps: steps.slice(0, MAX_STEPS) }).success);
});

test('duplicate step ids, no terminal step or two of them are refused', () => {
  const dup = fullCopy();
  dup.steps[3]!.id = 'merge';
  assert.match(refusal(dup), /steps\.\d+\.id: duplicate step id: an earlier step already has it/);

  const none = fullCopy();
  none.steps[2]!.terminal = false;
  assert.match(refusal(none), /exactly one part step must be terminal/);

  const two = fullCopy();
  two.steps[3]!.terminal = true;
  assert.match(refusal(two), /exactly one part step must be terminal/);
});

test('a job step is only accepted as a read-only step of the pilot', () => {
  const daemonJob = fullCopy();
  daemonJob.steps[3]!.scope = 'job';
  assert.match(refusal(daemonJob), /reserved to a step created by the pilot/);

  const pilotPart = fullCopy();
  pilotPart.steps[3]!.createdBy = 'pilot';
  assert.match(refusal(pilotPart), /only a job step may be created by the pilot/);
});

test('a job step stays outside the chain: no transition leads to it or leaves it', () => {
  const groupCopy = () => structuredClone(definitionFor('code-group')) as unknown as { steps: Record<string, unknown>[] };

  const into = groupCopy();
  into.steps[0]!.on = { pass: 'group-merge' };
  assert.match(refusal(into), /steps\.0\.on\.pass: a transition cannot lead to the job step "group-merge"/);

  const intoOnFail = groupCopy();
  intoOnFail.steps[0]!.on = { fail: 'group-merge' };
  assert.match(refusal(intoOnFail), /steps\.0\.on\.fail: a transition cannot lead to the job step/);

  for (const event of ['pass', 'fail', 'timeout']) {
    const out = groupCopy();
    out.steps[1]!.on = { [event]: 'code' };
    assert.match(refusal(out), new RegExp(`steps\\.1\\.on\\.${event}: a job step has no transitions`), event);
  }
});

test('a pipeline starts with a code step', () => {
  const def = fullCopy();
  def.steps = def.steps.slice(1);
  def.steps[1]!.terminal = true;
  assert.match(refusal(def), /starts with a code step/);
});

test('ids, names and versions are bounded', () => {
  assert.match(refusal({ ...fullCopy(), id: 'Full Pipeline' }), /^id:/m);
  assert.match(refusal({ ...fullCopy(), name: '  ' }), /^name:/m);
  assert.match(refusal({ ...fullCopy(), version: 0 }), /^version:/m);
  const long = fullCopy();
  long.steps[0]!.instructions = 'x'.repeat(8001);
  assert.match(refusal(long), /instructions/);
});

test('a step may name its models; built-ins name none', () => {
  const def = fullCopy();
  def.steps[0]!.backend = 'claude';
  def.steps[0]!.model = 'vendor/model:tag';
  def.steps[1]!.fallbackBackend = 'none';
  const parsed = pipelineDefinitionSchema.safeParse(def);
  assert.ok(parsed.success, parsed.error?.message);
  assert.equal(parsed.data.steps[0]!.model, 'vendor/model:tag');
  // Optional, not defaulted: a step that names none keeps no key at all.
  assert.equal('backend' in parsed.data.steps[2]!, false);
  for (const builtin of BUILTIN_PIPELINES) {
    for (const step of builtin.steps) assert.equal('model' in step || 'backend' in step, false, `${builtin.id}.${step.id}`);
  }
});

test('a model id with spaces, or a fallback model with no fallback allowed, is refused', () => {
  const spaced = fullCopy();
  spaced.steps[0]!.model = 'gpt 5';
  assert.match(refusal(spaced), /steps\.0\.model: one token/);

  const contradictory = fullCopy();
  contradictory.steps[0]!.fallbackBackend = 'none';
  contradictory.steps[0]!.fallbackModel = 'gpt-5.5';
  assert.match(refusal(contradictory), /steps\.0\.fallbackModel: no fallback model when the fallback backend is "none"/);
});

/** A user copy of `full`: what an account would write starting from it. */
function userCopy(): Record<string, unknown> & { steps: Record<string, unknown>[] } {
  return { ...fullCopy(), id: 'mine', name: 'Mine', builtin: false };
}

test('an approval proof names no field and is accepted on any part step of a user pipeline', () => {
  const def = userCopy();
  for (const step of def.steps) (step.proof as unknown[]).push({ id: 'approved_by_human' });
  const parsed = pipelineDefinitionSchema.safeParse(def);
  assert.ok(parsed.success, parsed.error?.message);
  assert.deepEqual(parsed.data.steps[0]!.proof, [{ id: 'approved_by_human' }]);
  assert.deepEqual(parsed.data.steps[1]!.proof.at(-1), { id: 'approved_by_human' });
});

test('only the approval proof may leave its field out', () => {
  const def = userCopy();
  def.steps[2]!.proof = [{ id: 'merged_sha' }];
  assert.match(refusal(def), /steps\.2\.proof\.0\.field/);
  const named = userCopy();
  named.steps[0]!.proof = [{ id: 'approved_by_human', field: 'summary' }];
  assert.match(refusal(named), /steps\.0\.proof\.0/);
});

test('a step waits for one approval at most', () => {
  const def = userCopy();
  def.steps[0]!.proof = [{ id: 'approved_by_human' }, { id: 'approved_by_human' }];
  assert.match(refusal(def), /steps\.0\.proof\.1\.id: a step waits for one approval at most/);
});

test('a built-in never carries an approval, nor does a job step', () => {
  const builtin = fullCopy();
  builtin.steps[2]!.proof = [...(builtin.steps[2]!.proof as unknown[]), { id: 'approved_by_human' }];
  assert.match(refusal(builtin), /steps\.2\.proof\.1\.id: a built-in pipeline never waits for an approval/);

  const job = { ...(structuredClone(definitionFor('code-group')) as unknown as Record<string, unknown> & { steps: Record<string, unknown>[] }), id: 'grouped', builtin: false };
  job.steps[1]!.proof = [{ id: 'approved_by_human' }];
  assert.match(refusal(job), /steps\.1\.proof\.0\.id: only a part step can wait for an approval/);
  for (const def of BUILTIN_PIPELINES) {
    for (const step of def.steps) assert.equal(step.proof.some((p) => p.id === 'approved_by_human'), false, `${def.id}.${step.id}`);
  }
});

test('changes a person requests go back to a code or review step only', () => {
  for (const target of ['code', 'review']) {
    const def = userCopy();
    def.steps[2]!.proof = [...(def.steps[2]!.proof as unknown[]), { id: 'approved_by_human' }];
    def.steps[2]!.on = { pass: 'doc', fail: target };
    const parsed = pipelineDefinitionSchema.safeParse(def);
    assert.ok(parsed.success, `${target}: ${parsed.error?.message}`);
  }
  const doc = userCopy();
  doc.steps[3]!.proof = [{ id: 'approved_by_human' }];
  doc.steps[3]!.on = { fail: 'merge' };
  assert.match(refusal(doc), /steps\.3\.on\.fail: changes a person requests go back to a code or review step/);
  // Without an approval, a fail to a merge stays what it was: declared.
  const plain = userCopy();
  plain.steps[3]!.on = { fail: 'merge' };
  assert.ok(pipelineDefinitionSchema.safeParse(plain).success);
});
