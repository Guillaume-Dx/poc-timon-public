/**
 * The pipeline evaluator: given a finished step of a code chain and the
 * chain's definition, says what comes next.
 *
 * Three answers, no more:
 *  - `spawned`: the definition names the next step and the daemon creates it;
 *  - `waiting`: the chain goes on, but not through the daemon now: the
 *    step's output cannot be read (an unreadable review verdict), its
 *    failure loop reached `maxIterations`, it waits for a person's approval
 *    (`approved_by_human`), or that person asked for changes the step has no
 *    `fail` transition for; a person or the pilot decides;
 *  - `ended`: the definition has nothing after this step (its terminal step,
 *    a step with no transition for this outcome, or a step it does not
 *    declare at all, such as a review in a code-only chain).
 *
 * What the evaluator does NOT decide: the built-in behaviours of a step kind
 * (`STEP_KIND_BEHAVIOURS`). A review only when the branch has changes, nothing
 * after a code task already marked merged, the review that blocks on an
 * unreadable verdict, the doc only with a librarian: the callers apply them
 * around the evaluator, as before. Nor does it assume a DONE step stays DONE
 * (a merge can be reopened by the integrity check, a root blocked at the
 * cap): it reads one finished step at a time, and the idempotence guards of
 * the callers stay where they are.
 *
 * Pure (no SQLite, no I/O): the dispatch gate (`merge-gate.ts`) and the wake
 * digest read it, and both must stay testable without the database.
 */
import { isChainStepKind, requiresApproval, type ChainStepKind, type PipelineDefinition, type PipelineStep } from './pipeline-definition.js';
import { readReviewOutput, type ContractSource } from './pipeline-contracts.js';

/** How a finished step left: its contract read as `pass`, as `fail`, or not
 *  readable at all. Only a review can fail or be unreadable today. */
export type StepOutcome = 'pass' | 'fail' | 'unreadable';

/** Where a person's approval of a finished step stands (`chain_approvals`):
 *  absent until the chain asks for one. */
export type ApprovalState = 'pending' | 'approved' | 'changes_requested';

export type ChainNext =
  | {
      kind: 'spawned';
      step: PipelineStep;
      /** Iteration of the step to create: one more when the transition goes
       *  back to an earlier step (the repair loop), the same otherwise. */
      iteration: number;
    }
  | {
      kind: 'waiting';
      /** `awaiting_approval`: the step passed its other proofs and waits for
       *  a person. `changes_requested`: that person asked for changes and the
       *  step has no `fail` transition to send them to. */
      reason: 'unreadable_output' | 'max_iterations' | 'awaiting_approval' | 'changes_requested';
      /** The finished step, whose `maxIterations` bounded the loop. */
      step: PipelineStep;
    }
  | { kind: 'ended'; reason: 'terminal' | 'no_transition' | 'not_in_definition' };

/** The step a task of this type stands for in a code chain: the step of that
 *  kind the daemon creates once per part. A step of another scope (the grouped
 *  merge the pilot creates for a whole job) is not one of the part's steps. */
export function partStepOf(def: PipelineDefinition, taskType: string): PipelineStep | undefined {
  return def.steps.find((s) => s.kind === taskType && s.scope === 'part' && s.createdBy === 'daemon');
}

/** The part step whose completion releases the chain's dependents. */
export function terminalStepOf(def: PipelineDefinition): PipelineStep | undefined {
  return def.steps.find((s) => s.terminal && s.scope === 'part');
}

/**
 * What comes after a finished step of kind `taskType`, at iteration
 * `iteration`, that left with `outcome`.
 *
 * A step carrying `approved_by_human` is judged in order: its contract was
 * checked when it closed, its field proofs gave `outcome`, and only a step
 * that passed them waits for the person (`approval`, absent until the chain
 * asks). A step that failed them takes its `fail` transition without asking
 * anyone. Approved, it takes its `pass` transition; sent back, its `fail`
 * transition, bounded by `maxIterations` like any loop.
 */
export function nextStep(
  def: PipelineDefinition,
  finished: { taskType: string; outcome: StepOutcome; iteration: number; approval?: ApprovalState | null },
): ChainNext {
  const step = partStepOf(def, finished.taskType);
  if (!step) return { kind: 'ended', reason: 'not_in_definition' };
  if (finished.outcome === 'unreadable') return { kind: 'waiting', reason: 'unreadable_output', step };
  let event: 'pass' | 'fail' = finished.outcome;
  if (event === 'pass' && requiresApproval(step)) {
    if (finished.approval === 'changes_requested') {
      if (step.on.fail === undefined) return { kind: 'waiting', reason: 'changes_requested', step };
      event = 'fail';
    } else if (finished.approval !== 'approved') {
      return { kind: 'waiting', reason: 'awaiting_approval', step };
    }
  }
  const target = step.on[event];
  if (target === undefined) return { kind: 'ended', reason: step.terminal ? 'terminal' : 'no_transition' };
  const from = def.steps.indexOf(step);
  const to = def.steps.findIndex((s) => s.id === target);
  const next = def.steps[to];
  // The schema refuses a transition to a missing step; a frozen copy that
  // slipped past it ends the chain rather than inventing a step.
  if (!next) return { kind: 'ended', reason: 'no_transition' };
  // Only `fail` may go back (schema): that loop is bounded by the finished
  // step's `maxIterations`. Going past it is a decision for a person.
  if (to < from) {
    const iteration = finished.iteration + 1;
    if (iteration > step.maxIterations) return { kind: 'waiting', reason: 'max_iterations', step };
    return { kind: 'spawned', step: next, iteration };
  }
  return { kind: 'spawned', step: next, iteration: finished.iteration };
}

/** Does the chain create a step of `kind` right after this finished step? */
export function spawnsNext(next: ChainNext, kind: ChainStepKind): next is Extract<ChainNext, { kind: 'spawned' }> {
  return next.kind === 'spawned' && next.step.kind === kind;
}

/**
 * The bound of the repair loop that starts at the step of `taskType`: the
 * `maxIterations` of that step. Undefined when the definition does not
 * declare the step.
 */
export function maxIterationsOf(def: PipelineDefinition, taskType: string): number | undefined {
  return partStepOf(def, taskType)?.maxIterations;
}

/**
 * The outcome of a finished task, read through its step kind's contract
 * (`pipeline-contracts.ts`). A review passes or fails on its verdict and is
 * unreadable without one; every other built-in kind leaves on `pass` when it
 * is DONE (a merge without a sha is refused or blocked by its own guard
 * before it gets here).
 */
export function stepOutcome(taskType: string, task: ContractSource): StepOutcome {
  if (taskType !== 'review') return 'pass';
  const reading = readReviewOutput(task);
  if (!reading.ok) return 'unreadable';
  return reading.output.verdict === 'pass' ? 'pass' : 'fail';
}

/**
 * Has the chain reached its terminal step? `done` says which steps of the
 * chain are complete, as the caller reads them (for a full chain: the merge
 * of the last iteration DONE behind reviews that all passed). A definition
 * without a terminal step never releases its dependents.
 */
export function reachedTerminal(def: PipelineDefinition, done: (kind: ChainStepKind) => boolean): boolean {
  const terminal = terminalStepOf(def);
  // A terminal step is a part step, which is always a chain kind (schema).
  return terminal && isChainStepKind(terminal.kind) ? done(terminal.kind) : false;
}

/**
 * Is a finished task of this type documented by its chain? The doc goes on
 * any terminal task, not only after the merge (a code task with no changes
 * gets it directly), so the question is whether the definition has a doc
 * step at all. A task the definition does not declare as one of its part
 * steps (a review or merge created by hand, the grouped merge of a job) is
 * documented, as every terminal task outside a pipeline is.
 */
export function documentsStep(def: PipelineDefinition, taskType: string): boolean {
  if (!partStepOf(def, taskType)) return true;
  return def.steps.some((s) => s.kind === 'doc' && s.scope === 'part' && s.createdBy === 'daemon');
}
