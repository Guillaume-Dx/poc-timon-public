/**
 * The editor's own rules for a pipeline's line (`pipeline-edit-model.ts`):
 * whatever a person inserts or removes, the steps stay a line the daemon
 * accepts — checked against the daemon's schema itself, loaded by path — and
 * the API's issues land on the step and field they name.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  canRemoveStep, canRenameField, defaultStep, failTargets, hasChanges, insertableKinds, insertStep, issueField, issueStep, NEW_PIPELINE_ID,
  newPipelineDraft, newProof, normalizeLine, pipelineIssues, readIssues, removeOutputField, removeStep, setOutputField, setStepFallback,
  setStepModel, SLUG, stepIssues,
  type PipelineIssue,
} from './pipeline-edit-model';
import type { PipelineStepView } from './pipeline-types';

type SafeParse = { safeParse: (input: unknown) => { success: boolean; error?: { issues: unknown[] } } };

async function daemonSchema(): Promise<SafeParse> {
  const src = resolve(process.cwd(), '..', 'orchestrator', 'src');
  const definition = await import(pathToFileURL(resolve(src, 'pipeline-definition.ts')).href) as { pipelineDefinitionSchema: SafeParse };
  return definition.pipelineDefinitionSchema;
}

function accepted(schema: SafeParse, steps: PipelineStepView[]): void {
  const parsed = schema.safeParse({ id: 'mine', name: 'Mine', version: 1, builtin: false, steps });
  assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
}

const line = (steps: PipelineStepView[]) => steps.filter((s) => s.scope === 'part').map((s) => ({
  id: s.id, pass: s.on.pass, fail: s.on.fail, terminal: s.terminal,
}));

test('a new pipeline is one terminal code step, and the "+" offers the kinds in their order', async () => {
  const schema = await daemonSchema();
  const draft = newPipelineDraft('Mine');
  assert.equal(draft.version, 0);
  assert.deepEqual(line(draft.steps), [{ id: 'code', pass: undefined, fail: undefined, terminal: true }]);
  accepted(schema, draft.steps);
  assert.deepEqual(insertableKinds(draft.steps, 'code'), ['review', 'merge', 'doc']);
});

test('inserting keeps a line: each step passes to the next, the review loops back, the terminal is the last non-doc step', async () => {
  const schema = await daemonSchema();
  let steps = newPipelineDraft('Mine').steps;
  steps = insertStep(steps, 'code', 'merge').steps;
  assert.deepEqual(line(steps), [
    { id: 'code', pass: 'merge', fail: undefined, terminal: false },
    { id: 'merge', pass: undefined, fail: undefined, terminal: true },
  ]);
  // Between code and merge only a review fits; after merge only the doc.
  assert.deepEqual(insertableKinds(steps, 'code'), ['review']);
  assert.deepEqual(insertableKinds(steps, 'merge'), ['doc']);
  const review = insertStep(steps, 'code', 'review');
  assert.equal(review.id, 'review');
  steps = insertStep(review.steps, 'merge', 'doc').steps;
  assert.deepEqual(line(steps), [
    { id: 'code', pass: 'review', fail: undefined, terminal: false },
    { id: 'review', pass: 'merge', fail: 'code', terminal: false },
    { id: 'merge', pass: 'doc', fail: undefined, terminal: true },
    { id: 'doc', pass: undefined, fail: undefined, terminal: false },
  ]);
  accepted(schema, steps);
  // Every kind is there: no "+" anywhere.
  for (const s of steps) assert.deepEqual(insertableKinds(steps, s.id), []);
  // The new review and merge already carry what the daemon requires of them.
  const r = steps.find((s) => s.id === 'review')!;
  assert.deepEqual(r.proof, [{ id: 'review_verdict', field: 'verdict', equals: 'pass' }]);
  assert.deepEqual(steps.find((s) => s.id === 'merge')!.proof, [{ id: 'merged_sha', field: 'merged_sha' }]);
  assert.equal(steps.find((s) => s.id === 'doc')!.role, 'doc');
});

test('removing a step closes the line over it; the first code step stays', async () => {
  const schema = await daemonSchema();
  let steps = newPipelineDraft('Mine').steps;
  steps = insertStep(steps, 'code', 'review').steps;
  steps = insertStep(steps, 'review', 'merge').steps;
  assert.equal(canRemoveStep(steps, 'code'), false);
  assert.deepEqual(removeStep(steps, 'code').map((s) => s.id), ['code', 'review', 'merge'], 'refused, unchanged');
  const noReview = removeStep(steps, 'review');
  assert.deepEqual(line(noReview), [
    { id: 'code', pass: 'merge', fail: undefined, terminal: false },
    { id: 'merge', pass: undefined, fail: undefined, terminal: true },
  ]);
  accepted(schema, noReview);
  const noMerge = removeStep(steps, 'merge');
  assert.deepEqual(line(noMerge).at(-1), { id: 'review', pass: undefined, fail: 'code', terminal: true });
  accepted(schema, noMerge);
});

test('normalizing drops what the daemon would refuse: a forward fail, a fail off a review, a timeout that branches', () => {
  const base = newPipelineDraft('Mine').steps;
  const merge = { ...defaultStep('merge', base), on: { fail: 'code' } };
  const review = { ...defaultStep('review', base), on: { fail: 'merge', timeout: 'code' } };
  const steps = normalizeLine([{ ...base[0]!, on: { timeout: 'merge' } }, review, merge]);
  assert.deepEqual(steps.map((s) => s.on), [
    { pass: 'review', timeout: 'review' },
    { pass: 'merge', timeout: 'merge' },
    {},
  ]);
  assert.deepEqual(failTargets(steps, 'review').map((s) => s.id), ['code']);
});

test('a job step keeps no transition, and is not where a "+" inserts', () => {
  const steps = normalizeLine([
    { ...defaultStep('code', []), terminal: true },
    { ...defaultStep('merge', []), id: 'group-merge', scope: 'job', createdBy: 'pilot', on: { pass: 'code' } },
  ]);
  assert.deepEqual(steps[1]!.on, {});
  assert.equal(steps[0]!.terminal, true);
  assert.deepEqual(insertableKinds(steps, 'group-merge'), []);
  // The grouped merge is the pilot's: the line still lacks a merge of its own.
  assert.deepEqual(insertableKinds(steps, 'code'), ['review', 'merge', 'doc']);
});

test('models: from the agent clears the pair; "never switches" carries no fallback model', () => {
  const step = defaultStep('code', []);
  const own = setStepModel(step, { backend: 'claude', model: 'opus' });
  assert.equal(own.backend, 'claude');
  assert.equal(own.model, 'opus');
  assert.equal('backend' in setStepModel(own, null), false);
  const fallback = setStepFallback(own, { backend: 'codex', model: 'gpt' });
  assert.deepEqual([fallback.fallbackBackend, fallback.fallbackModel], ['codex', 'gpt']);
  const never = setStepFallback(fallback, 'none');
  assert.equal(never.fallbackBackend, 'none');
  assert.equal('fallbackModel' in never, false);
  assert.equal('fallbackBackend' in setStepFallback(never, null), false);
});

test('renaming a contract field onto another field\'s name changes nothing: both fields and their proofs stay', () => {
  const review = defaultStep('review', [defaultStep('code', [])]);
  const withNote = setOutputField(review, 'note', { type: 'text', required: false });
  assert.equal(canRenameField(withNote, 'note', 'verdict'), false);
  assert.equal(canRenameField(withNote, 'note', 'note'), true, 'its own name is not a collision');
  const collided = setOutputField(withNote, 'verdict', withNote.output.note!, 'note');
  assert.equal(collided, withNote, 'refused, unchanged');
  assert.deepEqual(Object.keys(collided.output), ['verdict', 'findings', 'note']);
  assert.deepEqual(collided.output.verdict, review.output.verdict);
  assert.deepEqual(collided.proof, [{ id: 'review_verdict', field: 'verdict', equals: 'pass' }]);
  // Two text fields: the case the daemon's schema would have let through.
  const two = setOutputField(setOutputField(defaultStep('code', []), 'a', { type: 'text', required: true }), 'b', { type: 'text', required: true });
  assert.deepEqual(Object.keys(setOutputField(two, 'a', two.output.b!, 'b').output), ['summary', 'a', 'b']);
});

test('the id of a new draft is outside the grammar of a stored one', () => {
  assert.equal(SLUG.test(NEW_PIPELINE_ID), false);
  assert.equal(newPipelineDraft('New pipeline').id, NEW_PIPELINE_ID);
});

test('renaming a contract field keeps its place and the proof that reads it', () => {
  const review = defaultStep('review', [defaultStep('code', [])]);
  const renamed = setOutputField(review, 'outcome', review.output.verdict!, 'verdict');
  assert.deepEqual(Object.keys(renamed.output), ['outcome', 'findings']);
  assert.deepEqual(renamed.proof, [{ id: 'review_verdict', field: 'outcome', equals: 'pass' }]);
  const gone = removeOutputField(renamed, 'outcome');
  assert.deepEqual(Object.keys(gone.output), ['findings']);
  assert.equal(newProof(gone, 'review_verdict'), null, 'no choice field left to read');
  assert.deepEqual(newProof(defaultStep('merge', []), 'merged_sha'), { id: 'merged_sha', field: 'merged_sha' });
});

test('an API issue lands on its step (by id, else by the index sent) and its field', () => {
  const steps = [{ id: 'code' }, { id: 'review' }, { id: 'merge' }];
  const issues: PipelineIssue[] = [
    { path: ['steps', 1, 'proof', 0, 'equals'], message: 'not a value', step: 'review' },
    { path: ['steps', 2, 'model'], message: 'model not served' },
    { path: ['steps'], message: 'exactly one part step must be terminal' },
    { path: ['name'], message: 'too long' },
  ];
  assert.equal(issueStep(issues[0]!, steps), 'review');
  assert.equal(issueStep(issues[1]!, steps), 'merge', 'by the index of the steps sent');
  assert.equal(issueStep(issues[2]!, steps), null);
  assert.equal(issueField(issues[0]!), 'proof.0.equals');
  assert.deepEqual(stepIssues(issues, steps, 'merge', ['backend', 'model']).map((i) => i.message), ['model not served']);
  assert.deepEqual(stepIssues(issues, steps, 'review', ['proof.0']).length, 1);
  assert.deepEqual(stepIssues(issues, steps, 'review', ['proof.1']).length, 0);
  assert.deepEqual(pipelineIssues(issues, steps).map((i) => i.message), ['exactly one part step must be terminal', 'too long']);
});

test('issues are read from a 400 body, anything else dropped', () => {
  assert.deepEqual(readIssues({ issues: [
    { path: ['steps', 0, 'role'], message: 'unknown role', step: 'code' },
    { path: 'nope', message: 'x' },
    null,
    { path: [{}, 'name'], message: 'odd' },
  ] }), [
    { path: ['steps', 0, 'role'], message: 'unknown role', step: 'code' },
    { path: ['name'], message: 'odd' },
  ]);
  assert.deepEqual(readIssues({ error: 'x' }), []);
});

test('changes are the name and the steps; a pipeline never saved always has some', () => {
  const draft = newPipelineDraft('Mine');
  assert.equal(hasChanges(null, draft), true);
  assert.equal(hasChanges(draft, { ...draft, name: ' Mine ' }), false, 'the name is saved trimmed');
  assert.equal(hasChanges(draft, { ...draft, steps: insertStep(draft.steps, 'code', 'doc').steps }), true);
});

test('an approval reads no field: offered once per part step, the daemon accepts it, a rename leaves it alone', async () => {
  const { APPROVAL_PROOF, canAddApproval, setProof } = await import('./pipeline-edit-model');
  const { approvalOtherwise, hasApproval, transitionRuns } = await import('./pipeline-editor-model');
  const schema = await daemonSchema();
  const steps = newPipelineDraft('Mine').steps;
  const code = steps[0]!;
  assert.equal(canAddApproval(code), true);
  const approved = setProof(code, code.proof.length, { id: APPROVAL_PROOF });
  assert.equal(canAddApproval(approved), false, 'once per step');
  assert.equal(hasApproval(approved), true);
  accepted(schema, [approved, ...steps.slice(1)]);
  assert.deepEqual(setOutputField(approved, 'notes', { type: 'text', required: false }, undefined).proof, [{ id: 'approved_by_human' }]);
  assert.equal(canAddApproval({ ...code, scope: 'job' }), false, 'a step run once per job has no chain to hold');

  const pipeline = { steps: [approved, ...steps.slice(1)] };
  assert.equal(approvalOtherwise(pipeline, approved), 'waits', 'a code step has no way back');
  const review = steps.find((s) => s.kind === 'review');
  if (review) {
    const sent = { ...setProof(review, review.proof.length, { id: APPROVAL_PROOF }), on: { ...review.on, fail: code.id } };
    assert.equal(approvalOtherwise({ steps: [code, sent] }, sent), 'loop');
  }
  // A merge a person sends back into a code step: the daemon runs that fail.
  const merge = { ...code, id: 'merge', kind: 'merge' as const, proof: [{ id: APPROVAL_PROOF }], on: { fail: code.id } };
  assert.equal(transitionRuns({ steps: [code, merge] }, merge, 'fail'), true);
  assert.equal(transitionRuns({ steps: [code, { ...merge, proof: [] }] }, { ...merge, proof: [] }, 'fail'), false);
});

test('a step a person approves offers only code and review steps to send changes back to', async () => {
  const { APPROVAL_PROOF, setProof } = await import('./pipeline-edit-model');
  const { approvalOtherwise, transitionRuns } = await import('./pipeline-editor-model');
  const schema = await daemonSchema();
  let steps = newPipelineDraft('Mine').steps;
  for (const kind of ['review', 'merge', 'doc'] as const) steps = insertStep(steps, steps.at(-1)!.id, kind).steps;
  const merge = steps.find((s) => s.kind === 'merge');
  const doc = steps.find((s) => s.kind === 'doc');
  assert.ok(merge && doc, 'the draft has a merge and a doc');
  const approvedDoc = setProof(doc, doc.proof.length, { id: APPROVAL_PROOF });
  const line = steps.map((s) => (s.id === doc.id ? approvedDoc : s));
  assert.deepEqual(failTargets(line, doc.id).map((s) => s.kind), ['code', 'review'], 'no merge again');
  assert.ok(failTargets(steps, doc.id).some((s) => s.kind === 'merge'), 'without an approval every earlier step stays offered');

  // A merge sent back to its review: the daemon runs it, and accepts it.
  const approvedMerge = { ...setProof(merge, merge.proof.length, { id: APPROVAL_PROOF }), on: { ...merge.on, fail: steps.find((s) => s.kind === 'review')!.id } };
  const pipeline = { steps: steps.map((s) => (s.id === merge.id ? approvedMerge : s)) };
  assert.equal(transitionRuns(pipeline, approvedMerge, 'fail'), true);
  assert.equal(approvalOtherwise(pipeline, approvedMerge), 'loop');
  accepted(schema, pipeline.steps);
});

test('the GitHub steps: offered in order, placed at their rank, removed with open_pr, and the remote-write question', async () => {
  const model = await import('./pipeline-edit-model');
  const schema = await daemonSchema();
  const line = model.newPipelineDraft('Mine').steps;
  assert.deepEqual(model.insertableGithubKinds(line), ['open_pr']);
  const withPr = model.insertGithubStep(line, 'open_pr').steps;
  assert.deepEqual(model.insertableGithubKinds(withPr), ['wait_checks', 'wait_remote_review', 'wait_remote_merge']);
  const merged = model.insertGithubStep(withPr, 'wait_remote_merge').steps;
  const both = model.insertGithubStep(merged, 'wait_checks').steps;
  assert.deepEqual(both.map((s) => s.kind), ['code', 'open_pr', 'wait_checks', 'wait_remote_merge']);
  const pr = both[1]!;
  assert.deepEqual([pr.role, pr.scope, pr.createdBy], ['merge', 'job', 'pilot']);
  assert.equal('role' in both[2]!, false, 'the daemon runs a wait step: no role');
  assert.deepEqual(both[2]!.proof, [{ id: 'checks_green' }]);
  assert.deepEqual(model.removeStep(both, pr.id).map((s) => s.kind), ['code'], 'the waits go with the pull request');
  assert.deepEqual(model.removeStep(both, both[2]!.id).map((s) => s.kind), ['code', 'open_pr', 'wait_remote_merge']);

  const approved = model.setPublicationApproval(pr, true);
  assert.deepEqual(approved.proof, [{ id: 'approved_by_human' }]);
  assert.deepEqual(model.setPublicationApproval(model.setPublicationApproval(approved, true), true).proof, [{ id: 'approved_by_human' }], 'once');
  assert.deepEqual(model.setPublicationApproval(approved, false).proof, []);
  accepted(schema, model.updateStep(both, pr.id, () => approved));

  assert.equal(model.setOnFail(both[2]!, 'repair').onFail, 'repair');
  assert.equal('onFail' in model.setOnFail({ ...both[2]!, onFail: 'repair' }, 'ask'), false, 'ask is the default: stored as absent');

  assert.equal(model.needsRemoteWriteConfirmation(null, { steps: line }), false, 'nothing written on the forge');
  assert.equal(model.needsRemoteWriteConfirmation(null, { steps: both }), true, 'a new pipeline that opens pull requests');
  assert.equal(model.needsRemoteWriteConfirmation({ steps: both, remoteWrites: { userId: 'u', name: 'U', at: 1 } }, { steps: both }), false, 'already allowed');
  const allowed = { steps: both, remoteWrites: { userId: 'u', name: 'U', at: 1, steps: [pr.id] } };
  assert.equal(model.needsRemoteWriteConfirmation(allowed, { steps: both.map((s) => ({ ...s })) }), false, 'an unchanged copy of the steps');
  assert.equal(model.needsRemoteWriteConfirmation(allowed, { steps: model.updateStep(both, pr.id, () => approved) }), true, 'a remote-writing step changed');
  assert.equal(model.needsRemoteWriteConfirmation({ ...allowed, remoteWrites: { ...allowed.remoteWrites, steps: [] } }, { steps: both }), true, 'a step the decision does not cover');
});

test('a plugin step is built as the daemon accepts it, and one job-ending family hides the other', async () => {
  const { insertableJobKinds, insertPluginStep, insertGithubStep, pluginStep, setStepConfig, writesOnForge, needsRemoteWriteConfirmation } =
    await import('./pipeline-edit-model');
  const schema = await daemonSchema();
  const view = {
    kind: 'acme-notes:post_summary' as const, plugin_id: 'acme-notes', plugin_version: '1.0.0', label: 'Post a summary',
    description: null, scope: 'job' as const,
    config_fields: { title: { type: 'text' as const, required: true } },
    output_fields: { posted: { type: 'boolean' as const, required: true }, level: { type: 'enum' as const, values: ['low', 'high'], required: false } },
    proofs: [{ id: 'acme-notes:is_true', field: 'posted' }], writes_remote: true,
  };
  const extensions = { kinds: [view], proofs: [] };
  const base = newPipelineDraft('Mine').steps;
  const step = pluginStep(view, base);
  assert.deepEqual(
    { id: step.id, scope: step.scope, createdBy: step.createdBy, role: step.role, output: step.output, proof: step.proof },
    {
      id: 'post-summary', scope: 'job', createdBy: 'daemon', role: undefined,
      output: { posted: { type: 'boolean', required: true }, level: { type: 'enum', values: ['low', 'high'], required: false } },
      proof: [{ id: 'acme-notes:is_true', field: 'posted' }],
    },
  );
  const { steps } = insertPluginStep(base, view);
  const configured = steps.map((s) => (s.id === step.id ? setStepConfig(s, 'title', 'Weekly') : s));
  accepted(schema, configured);
  assert.deepEqual(setStepConfig(configured.at(-1)!, 'title', '').config, {}, 'an empty value is stored as absent');

  assert.deepEqual(insertableJobKinds(base, extensions).plugins.map((k) => k.kind), ['acme-notes:post_summary']);
  assert.deepEqual(insertableJobKinds(base, extensions).github, ['open_pr']);
  assert.deepEqual(insertableJobKinds(steps, extensions).github, [], 'a plugin step hides the GitHub steps');
  assert.deepEqual(insertableJobKinds(insertGithubStep(base, 'open_pr').steps, extensions).plugins, [], 'and the other way round');

  assert.equal(writesOnForge({ steps }, extensions), true, 'a kind that writes remotely asks to allow it');
  assert.equal(writesOnForge({ steps }, { kinds: [{ ...view, writes_remote: false }], proofs: [] }), false);
  assert.equal(needsRemoteWriteConfirmation({ steps: base }, { steps }, extensions), true);
});
