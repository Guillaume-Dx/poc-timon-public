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
  for (const kind of ['deploy', 'approval', 'notify', 'tests']) {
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

test('a built-in never carries an approval, nor does a job step other than open_pr', () => {
  const builtin = fullCopy();
  builtin.steps[2]!.proof = [...(builtin.steps[2]!.proof as unknown[]), { id: 'approved_by_human' }];
  assert.match(refusal(builtin), /steps\.2\.proof\.1\.id: a built-in pipeline never waits for an approval/);

  const job = { ...(structuredClone(definitionFor('code-group')) as unknown as Record<string, unknown> & { steps: Record<string, unknown>[] }), id: 'grouped', builtin: false };
  job.steps[1]!.proof = [{ id: 'approved_by_human' }];
  assert.match(refusal(job), /steps\.1\.proof\.0\.id: only a part step or the open_pr step can wait for an approval/);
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

// ── GitHub steps ───────────────────────────────────────────────────────────

const OPEN_PR = { id: 'pr', kind: 'open_pr', role: 'merge', scope: 'job', createdBy: 'pilot' };
const WAIT_CHECKS = { id: 'checks', kind: 'wait_checks', scope: 'job', proof: [{ id: 'checks_green' }] };
const WAIT_REVIEW = { id: 'remote-review', kind: 'wait_remote_review', scope: 'job' };
const WAIT_MERGE = { id: 'merged', kind: 'wait_remote_merge', scope: 'job', proof: [{ id: 'pr_merged' }] };

function withGithub(...steps: Record<string, unknown>[]): Record<string, unknown> & { steps: Record<string, unknown>[] } {
  const def = userCopy();
  def.steps.push(...structuredClone(steps));
  return def;
}

test('the GitHub steps are accepted once per job, after the part steps, in their order', () => {
  const parsed = pipelineDefinitionSchema.safeParse(withGithub(OPEN_PR, WAIT_CHECKS, WAIT_REVIEW, WAIT_MERGE));
  assert.ok(parsed.success, parsed.error?.message);
  const [pr, checks, review, merged] = parsed.data.steps.slice(-4);
  assert.equal(pr!.role, 'merge');
  for (const step of [checks!, review!, merged!]) {
    assert.equal(step.role, undefined, `${step.id}: the daemon runs it, no role`);
    assert.equal(step.createdBy, 'daemon');
    assert.equal(step.scope, 'job');
  }
  // Each one is optional; open_pr alone is a pipeline that only opens.
  assert.ok(pipelineDefinitionSchema.safeParse(withGithub(OPEN_PR)).success);
  assert.ok(pipelineDefinitionSchema.safeParse(withGithub(OPEN_PR, WAIT_MERGE)).success);
});

test('a GitHub step out of order, twice, or before a part step is refused', () => {
  assert.match(refusal(withGithub(OPEN_PR, WAIT_MERGE, WAIT_CHECKS)), /steps\.6\.kind: the GitHub steps run in the order open_pr, wait_checks, wait_remote_review, wait_remote_merge/);
  assert.match(refusal(withGithub(OPEN_PR, WAIT_CHECKS, { ...WAIT_CHECKS, id: 'checks-2' })), /steps\.6\.kind: a pipeline has one wait_checks step/);
  const before = userCopy();
  before.steps.splice(3, 0, structuredClone(OPEN_PR));
  assert.match(refusal(before), /steps\.4\.kind: the GitHub steps come after every other step/);
});

test('a wait step needs the open_pr step', () => {
  for (const wait of [WAIT_CHECKS, WAIT_REVIEW, WAIT_MERGE]) {
    assert.match(refusal(withGithub(wait)), new RegExp(`steps\\.4\\.kind: a ${wait.kind} step needs an open_pr step before it`));
  }
});

test('a GitHub step is a job step, created as declared, never terminal', () => {
  assert.match(refusal(withGithub({ ...OPEN_PR, scope: 'part', createdBy: 'daemon' })), /steps\.4\.scope: a open_pr step runs once per job/);
  assert.match(refusal(withGithub({ ...OPEN_PR, createdBy: 'daemon' })), /steps\.4\.createdBy: the open_pr step is the pull request task the pilot creates/);
  assert.match(refusal(withGithub(OPEN_PR, { ...WAIT_CHECKS, createdBy: 'pilot' })), /steps\.5\.createdBy: the daemon runs a wait_checks step/);
  assert.match(refusal(withGithub({ ...OPEN_PR, terminal: true })), /steps\.4\.terminal: a job step is never terminal/);
  assert.match(refusal(withGithub({ ...OPEN_PR, on: { pass: 'code' } })), /steps\.4\.on\.pass: a job step has no transitions/);
});

test('a step the daemon runs has no role, no instructions, no model; open_pr runs on the merge role', () => {
  assert.match(refusal(withGithub(OPEN_PR, { ...WAIT_CHECKS, role: 'code' })), /steps\.5\.role: the daemon runs a wait_checks step: it has no role/);
  assert.match(refusal(withGithub(OPEN_PR, { ...WAIT_REVIEW, instructions: 'look' })), /steps\.5\.instructions: a wait_remote_review step takes no instructions/);
  assert.match(refusal(withGithub(OPEN_PR, { ...WAIT_MERGE, model: 'm' })), /steps\.5\.model: a wait_remote_merge step takes no model/);
  assert.match(refusal(withGithub({ ...OPEN_PR, backend: 'claude' })), /steps\.4\.backend: a open_pr step takes no model/);
  assert.match(refusal(withGithub({ ...OPEN_PR, role: 'code' })), /steps\.4\.role: the open_pr step runs on the merge role/);
  const { role: _role, ...noRole } = OPEN_PR;
  assert.match(refusal(withGithub(noRole)), /steps\.4\.role/);
  // Every other step still names its role.
  const chain = userCopy();
  delete chain.steps[0]!.role;
  assert.match(refusal(chain), /steps\.0\.role: the step needs the project role whose agent runs it/);
});

test('the forge proofs sit on their own step, once, with no field', () => {
  const parsed = pipelineDefinitionSchema.parse(withGithub(OPEN_PR, WAIT_CHECKS, WAIT_MERGE));
  assert.deepEqual(parsed.steps.at(-2)!.proof, [{ id: 'checks_green' }]);
  assert.deepEqual(parsed.steps.at(-1)!.proof, [{ id: 'pr_merged' }]);
  assert.match(refusal(withGithub(OPEN_PR, { ...WAIT_CHECKS, proof: [{ id: 'pr_merged' }] })), /steps\.5\.proof\.0\.id: proof pr_merged belongs to a wait_remote_merge step/);
  assert.match(refusal(withGithub(OPEN_PR, { ...WAIT_CHECKS, proof: [{ id: 'checks_green' }, { id: 'checks_green' }] })), /steps\.5\.proof\.1\.id: a step names proof checks_green once/);
  const onMerge = userCopy();
  onMerge.steps[2]!.proof = [...(onMerge.steps[2]!.proof as unknown[]), { id: 'checks_green' }];
  assert.match(refusal(onMerge), /steps\.2\.proof\.1\.id: proof checks_green belongs to a wait_checks step/);
  assert.match(refusal(withGithub(OPEN_PR, { ...WAIT_CHECKS, proof: [{ id: 'checks_green', field: 'x' }] })), /field/);
  // A person may approve the pull request before anything is pushed, once;
  // no wait step waits for a person.
  const approved = pipelineDefinitionSchema.parse(withGithub({ ...OPEN_PR, proof: [{ id: 'approved_by_human' }] }));
  assert.deepEqual(approved.steps.at(-1)!.proof, [{ id: 'approved_by_human' }]);
  assert.match(refusal(withGithub({ ...OPEN_PR, proof: [{ id: 'approved_by_human' }, { id: 'approved_by_human' }] })), /steps\.4\.proof\.1\.id: a step waits for one approval at most/);
  assert.match(refusal(withGithub(OPEN_PR, { ...WAIT_CHECKS, proof: [{ id: 'approved_by_human' }] })), /steps\.5\.proof\.0\.id: only a part step or the open_pr step can wait for an approval/);
});

test('onFail is a wait_checks or wait_remote_review setting, absent by default', () => {
  const parsed = pipelineDefinitionSchema.parse(withGithub(OPEN_PR, { ...WAIT_CHECKS, onFail: 'repair' }, { ...WAIT_REVIEW, onFail: 'ask' }, WAIT_MERGE));
  assert.equal(parsed.steps.at(-3)!.onFail, 'repair');
  assert.equal(parsed.steps.at(-2)!.onFail, 'ask');
  assert.equal(parsed.steps.at(-1)!.onFail, undefined);
  assert.match(refusal(withGithub(OPEN_PR, { ...WAIT_MERGE, onFail: 'repair' })), /steps\.5\.onFail: only a wait_checks or wait_remote_review step has onFail/);
  const onCode = userCopy();
  onCode.steps[0]!.onFail = 'ask';
  assert.match(refusal(onCode), /steps\.0\.onFail/);
  assert.match(refusal(withGithub(OPEN_PR, { ...WAIT_CHECKS, onFail: 'retry' })), /steps\.5\.onFail/);
});

test('a built-in has no GitHub step, and only a pipeline that opens records remote writes', () => {
  const builtin = fullCopy();
  builtin.steps.push(structuredClone(OPEN_PR));
  assert.match(refusal(builtin), /steps: a built-in pipeline has no GitHub step/);
  const record = { userId: 'u1', name: 'Ada', at: 1 };
  assert.ok(pipelineDefinitionSchema.safeParse({ ...withGithub(OPEN_PR), remoteWrites: record }).success);
  assert.match(refusal({ ...userCopy(), remoteWrites: record }), /remoteWrites: only a pipeline that writes on a remote records who allowed it/);
  assert.match(refusal({ ...withGithub(OPEN_PR), remoteWrites: { ...record, extra: true } }), /remoteWrites/);
  for (const def of BUILTIN_PIPELINES) assert.equal(def.steps.some((s) => s.onFail !== undefined || s.role === undefined), false, def.id);
});

// ── Plugin steps and proofs (slice 6) ──────────────────────────────────────

const PLUGIN_STEP = {
  id: 'summary', kind: 'acme-notes:post_summary', scope: 'job',
  output: { posted: { type: 'boolean' } },
  proof: [{ id: 'acme-notes:is_true', field: 'posted' }],
  config: { title: 'Done', tags: ['a', 'b'], loud: false, limit: 3 },
};

test('a plugin step is a namespaced daemon-run job step after the part steps', () => {
  const parsed = pipelineDefinitionSchema.safeParse(withGithub(PLUGIN_STEP));
  assert.ok(parsed.success, parsed.error?.message);
  const step = parsed.data.steps.at(-1)!;
  assert.equal(step.kind, 'acme-notes:post_summary');
  assert.equal(step.createdBy, 'daemon');
  assert.deepEqual(step.config, PLUGIN_STEP.config);
  // A kind that is not namespaced, or a malformed namespace, stays refused.
  for (const kind of ['post_summary', 'Acme:post', 'ab:post', 'acme-notes:', 'acme-notes:Post']) {
    assert.match(refusal(withGithub({ ...PLUGIN_STEP, kind })), /steps\.4\.kind/, kind);
  }
});

test('a plugin step has no agent, no transition, and is never terminal', () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ role: 'code' }, /steps\.4\.role: the daemon runs a plugin step/],
    [{ instructions: 'do it' }, /steps\.4\.instructions: a plugin step takes no instructions/],
    [{ model: 'm' }, /steps\.4\.model: a plugin step takes no model/],
    [{ scope: 'part' }, /steps\.4\.scope: a plugin step runs once per job/],
    [{ createdBy: 'pilot' }, /steps\.4\.createdBy: the daemon runs a plugin step/],
    [{ terminal: true }, /steps\.4\.terminal: a job step is never terminal/],
    [{ on: { pass: 'code' } }, /steps\.4\.on\.pass: a job step has no transitions/],
    [{ onFail: 'repair' }, /steps\.4\.onFail/],
  ];
  for (const [patch, expected] of cases) assert.match(refusal(withGithub({ ...PLUGIN_STEP, ...patch })), expected);
});

test('plugin proofs sit on plugin steps, and plugin steps carry only plugin proofs', () => {
  assert.match(refusal(withGithub({ ...PLUGIN_STEP, proof: [{ id: 'acme-notes:is_true', field: 'missing' }] })),
    /steps\.4\.proof\.0\.field: proof on a field missing from the output/);
  assert.match(refusal(withGithub({ ...PLUGIN_STEP, proof: [{ id: 'approved_by_human' }] })),
    /steps\.4\.proof\.0\.id: a plugin step carries only plugin proofs/);
  const def = userCopy();
  (def.steps[0]!.proof as unknown[]).push({ id: 'acme-notes:is_true', field: 'x' });
  assert.match(refusal(def), /steps\.0\.proof\.0\.id: a plugin proof sits on a plugin step/);
  // A built-in proof keeps its precise refusal behind the namespaced alternative.
  const review = userCopy();
  (review.steps[1]!.proof as Record<string, unknown>[])[0] = { id: 'review_verdict', field: 'verdict' };
  assert.match(refusal(review), /steps\.1\.proof\.0\.equals/);
});

test('only a plugin step has config, and config holds scalars and short lists', () => {
  const def = userCopy();
  def.steps[0]!.config = { a: 1 };
  assert.match(refusal(def), /steps\.0\.config: only a plugin step has config/);
  assert.match(refusal(withGithub({ ...PLUGIN_STEP, config: { nested: { a: 1 } } })), /steps\.4\.config/);
  assert.match(refusal(withGithub({ ...PLUGIN_STEP, config: { text: 'x'.repeat(2001) } })), /steps\.4\.config/);
});

test('plugin steps come after the part steps, never beside GitHub steps or in a built-in', () => {
  const before = userCopy();
  before.steps.splice(1, 0, structuredClone(PLUGIN_STEP));
  assert.match(refusal(before), /the plugin steps come after every part step/);
  assert.match(refusal(withGithub(OPEN_PR, PLUGIN_STEP)), /a pipeline with GitHub steps has no plugin step/);
  const builtin = fullCopy();
  builtin.steps.push(structuredClone(PLUGIN_STEP));
  assert.match(refusal(builtin), /steps: a built-in pipeline has no plugin step/);
});

test('the plugin record names only the extensions the steps use, each for its own plugin', () => {
  const record = { 'acme-notes:post_summary': { plugin: 'acme-notes', version: '1.0.0' }, 'acme-notes:is_true': { plugin: 'acme-notes', version: '1.0.0' } };
  assert.ok(pipelineDefinitionSchema.safeParse({ ...withGithub(PLUGIN_STEP), plugins: record }).success);
  assert.match(refusal({ ...withGithub(PLUGIN_STEP), plugins: { ...record, 'acme-notes:other': { plugin: 'acme-notes', version: '1' } } }),
    /plugins: acme-notes:other is not used by any step/);
  assert.match(refusal({ ...withGithub(PLUGIN_STEP), plugins: { ...record, 'acme-notes:is_true': { plugin: 'other-one', version: '1' } } }),
    /plugins: acme-notes:is_true is recorded for another plugin/);
  // A plugin step may record who allowed its remote writes (the store decides when).
  assert.ok(pipelineDefinitionSchema.safeParse({ ...withGithub(PLUGIN_STEP), remoteWrites: { userId: null, name: '', at: 1 } }).success);
});
