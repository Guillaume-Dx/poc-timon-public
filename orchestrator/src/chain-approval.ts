/**
 * Where a chain stands on a person's approval (`approved_by_human`): read
 * only. What asks for the approval and what a decision sets off live in
 * `chain-approval-flow.ts`; this half is what the rest of the chain reads (the
 * chain run, the doc, the dependency gate, the pilot's return), so it imports
 * nothing that would bring the wake loop back into them.
 *
 * An approval is not a task status: the step's task stays DONE, and what
 * waits is its chain. A step waits only once its contract was accepted at its
 * closing and its field proofs passed (`stepOutcome`): a review whose verdict
 * sends the work back takes its `fail` transition without asking anyone.
 */
import { dbApi, type ChainApprovalRow, type TaskRow } from './db.js';
import { requiresApproval, type PipelineDefinition, type PipelineStep } from './pipeline-definition.js';
import { stepOutcome, terminalStepOf, type ApprovalState } from './pipeline-evaluator.js';
import { userPipelineStepOf } from './user-pipeline-step.js';

/** Longest comment a person leaves with a decision. */
export const APPROVAL_COMMENT_MAX = 4000;

/** A closed step whose chain needs a person's approval to go on. */
export type ApprovalGate = {
  definition: PipelineDefinition;
  step: PipelineStep;
  rootId: string;
  /** The approval its closing asked for, absent until the chain asks. */
  approval: ChainApprovalRow | undefined;
};

/**
 * The approval gate a closed task stands at, or null when it stands at none:
 * not DONE, not a step of a user pipeline (a built-in never waits), a step
 * that carries no `approved_by_human`, or one whose field proofs failed.
 */
export function approvalGateOf(task: TaskRow): ApprovalGate | null {
  if (task.status !== 'DONE') return null;
  const user = userPipelineStepOf(task);
  if (!user || !requiresApproval(user.step)) return null;
  if (stepOutcome(task.type, task) !== 'pass') return null;
  const rootId = dbApi.chainDefinitionOf(task).rootId;
  if (!rootId) return null;
  return { definition: user.definition, step: user.step, rootId, approval: dbApi.chainApprovalOfTask(task.id) };
}

/** The decision a task's closing is waiting on or got, for the evaluator. */
export function approvalStateOf(task: Pick<TaskRow, 'id'>): ApprovalState | null {
  return dbApi.chainApprovalOfTask(task.id)?.status ?? null;
}

/** Does the chain of this closed task wait for a person before it goes on? */
export function awaitsApproval(task: TaskRow): boolean {
  const gate = approvalGateOf(task);
  return !!gate && gate.approval?.status !== 'approved';
}

/**
 * Is a `code` dependency's chain held at its terminal step by an approval not
 * given yet? A terminal step that carries `approved_by_human` releases the
 * chain's dependents only once a person approved it: the latest approval
 * asked on that step, every iteration together, must say so. A chain with no
 * frozen copy of a user pipeline is never held.
 */
export function terminalApprovalHolds(dep: Pick<TaskRow, 'id'>): boolean {
  const row = dbApi.getTask(dep.id);
  if (!row) return false;
  const chain = dbApi.chainDefinitionOf(row);
  if (chain.source !== 'frozen' || chain.definition.builtin || !chain.rootId) return false;
  const terminal = terminalStepOf(chain.definition);
  if (!terminal || !requiresApproval(terminal)) return false;
  return dbApi.latestChainApproval(chain.rootId, terminal.id)?.status !== 'approved';
}
