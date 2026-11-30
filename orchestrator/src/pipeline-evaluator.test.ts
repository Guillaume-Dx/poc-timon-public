/**
 * Tests of the pipeline evaluator (pipeline-evaluator.ts).
 *
 * The built-in definitions must give, step by step, the answers the chain
 * gave when it branched on the mode strings: these cases pin each of them, so
 * a change to a built-in that would alter a chain fails here before it fails
 * in a scenario.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { definitionFor, isCodeOnlyPipeline, PIPELINES } from './pipeline-modes.js';
import type { PipelineDefinition } from './pipeline-definition.js';
import {
  documentsStep, maxIterationsOf, nextStep, partStepOf, reachedTerminal, spawnsNext, stepOutcome, terminalStepOf,
} from './pipeline-evaluator.js';

const full = definitionFor('full');
const self = definitionFor('code-self');
const group = definitionFor('code-group');

test('full: a finished code step spawns its review at the same iteration', () => {
  const next = nextStep(full, { taskType: 'code', outcome: 'pass', iteration: 2 });
  assert.ok(spawnsNext(next, 'review'));
  assert.equal(next.iteration, 2);
});

test('full: a passing review spawns the merge, a failing one the next code iteration', () => {
  const pass = nextStep(full, { taskType: 'review', outcome: 'pass', iteration: 1 });
  assert.ok(spawnsNext(pass, 'merge'));
  assert.equal(pass.iteration, 1);
  const fail = nextStep(full, { taskType: 'review', outcome: 'fail', iteration: 1 });
  assert.ok(spawnsNext(fail, 'code'));
  assert.equal(fail.iteration, 2);
});

test('full: the repair loop waits for a person past maxIterations (3)', () => {
  assert.equal(maxIterationsOf(full, 'review'), 3);
  assert.ok(spawnsNext(nextStep(full, { taskType: 'review', outcome: 'fail', iteration: 2 }), 'code'));
  const capped = nextStep(full, { taskType: 'review', outcome: 'fail', iteration: 3 });
  assert.equal(capped.kind, 'waiting');
  assert.equal(capped.kind === 'waiting' && capped.reason, 'max_iterations');
  assert.equal(capped.kind === 'waiting' && capped.step.maxIterations, 3);
});

test('full: an unreadable review waits, it never ends the chain silently', () => {
  const next = nextStep(full, { taskType: 'review', outcome: 'unreadable', iteration: 1 });
  assert.equal(next.kind, 'waiting');
  assert.equal(next.kind === 'waiting' && next.reason, 'unreadable_output');
});

test('full: the merge spawns the doc, the doc ends the chain', () => {
  assert.ok(spawnsNext(nextStep(full, { taskType: 'merge', outcome: 'pass', iteration: 1 }), 'doc'));
  assert.deepEqual(nextStep(full, { taskType: 'doc', outcome: 'pass', iteration: 1 }), { kind: 'ended', reason: 'no_transition' });
});

test('code-self and code-group: the code step is terminal, nothing follows it', () => {
  for (const def of [self, group]) {
    assert.deepEqual(nextStep(def, { taskType: 'code', outcome: 'pass', iteration: 1 }), { kind: 'ended', reason: 'terminal' }, def.id);
    assert.equal(terminalStepOf(def)?.kind, 'code', def.id);
  }
});

test('a step the definition does not declare ends the chain', () => {
  // A review in a code-only chain, and the grouped merge, which the pilot
  // creates for the whole job and which is not one of the part's steps.
  assert.deepEqual(nextStep(self, { taskType: 'review', outcome: 'pass', iteration: 1 }), { kind: 'ended', reason: 'not_in_definition' });
  assert.deepEqual(nextStep(group, { taskType: 'merge', outcome: 'pass', iteration: 1 }), { kind: 'ended', reason: 'not_in_definition' });
  assert.equal(partStepOf(group, 'merge'), undefined);
  assert.deepEqual(nextStep(full, { taskType: 'chore', outcome: 'pass', iteration: 1 }), { kind: 'ended', reason: 'not_in_definition' });
});

test('the evaluator spawns a review exactly where the mode strings did', () => {
  // Every value tasks.pipeline can hold, plus the fallbacks.
  for (const mode of [...PIPELINES, null, undefined, 'typo']) {
    const next = nextStep(definitionFor(mode), { taskType: 'code', outcome: 'pass', iteration: 1 });
    assert.equal(spawnsNext(next, 'review'), !isCodeOnlyPipeline(mode), String(mode));
  }
});

test('reachedTerminal: full waits for the merge, the code-only modes for the code', () => {
  assert.equal(terminalStepOf(full)?.kind, 'merge');
  assert.equal(reachedTerminal(full, (k) => k === 'code'), false);
  assert.equal(reachedTerminal(full, (k) => k === 'code' || k === 'merge'), true);
  assert.equal(reachedTerminal(self, (k) => k === 'code'), true);
  assert.equal(reachedTerminal(group, (k) => k === 'code'), true);
});

test('reachedTerminal: a definition without a terminal step never releases', () => {
  const none = { ...full, steps: full.steps.map((s) => ({ ...s, terminal: false })) } as PipelineDefinition;
  assert.equal(reachedTerminal(none, () => true), false);
});

test('documentsStep: a doc for every step of full, none for a code-only part', () => {
  for (const type of ['code', 'review', 'merge']) assert.equal(documentsStep(full, type), true, type);
  assert.equal(documentsStep(self, 'code'), false);
  assert.equal(documentsStep(group, 'code'), false);
});

test('documentsStep: a task the definition does not declare keeps its doc', () => {
  // The grouped merge of a code-group job, a review or merge created by hand.
  assert.equal(documentsStep(group, 'merge'), true);
  assert.equal(documentsStep(self, 'review'), true);
  assert.equal(documentsStep(self, 'merge'), true);
});

test('stepOutcome: a review leaves on its verdict, other kinds on pass', () => {
  const at = (done_comment: string | null) => ({ done_comment, merged_commit_sha: null });
  assert.equal(stepOutcome('review', at('verdict: pass')), 'pass');
  assert.equal(stepOutcome('review', at('verdict: changes_requested\nfix it')), 'fail');
  assert.equal(stepOutcome('review', at('looks fine to me')), 'unreadable');
  assert.equal(stepOutcome('review', at(null)), 'unreadable');
  assert.equal(stepOutcome('code', at(null)), 'pass');
  assert.equal(stepOutcome('merge', at(null)), 'pass');
});

test('a transition to a step missing from a frozen copy ends the chain', () => {
  const broken = {
    ...full,
    steps: full.steps.map((s) => (s.id === 'code' ? { ...s, on: { pass: 'gone' } } : s)),
  } as PipelineDefinition;
  assert.deepEqual(nextStep(broken, { taskType: 'code', outcome: 'pass', iteration: 1 }), { kind: 'ended', reason: 'no_transition' });
});
