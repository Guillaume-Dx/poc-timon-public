/**
 * The step of a user pipeline a task stands for, if any: what the dispatcher
 * reads for the step's instructions, models and closing rules, and what the
 * close routes check the step's contract against.
 *
 * Built-in steps are never returned: their prompts, models and closings stay
 * exactly as they were, and nothing here may change them.
 */
import { dbApi, type TaskRow } from './db.js';
import type { PipelineDefinition, PipelineStep } from './pipeline-definition.js';
import { definitionFor } from './pipeline-modes.js';
import { partStepOf } from './pipeline-evaluator.js';

export type UserPipelineStep = { definition: PipelineDefinition; step: PipelineStep };

/**
 * The user pipeline step `task` runs: the step of its kind in its chain's
 * frozen copy. A root code task that has not started yet has no copy: it
 * reads the definition its first start is about to freeze (`definitionFor`),
 * which the dispatcher needs to write its prompt just before that start.
 * Null for a built-in chain, a task outside any code chain, and a task the
 * definition has no part step for (a review created by hand in a chain with
 * no review step).
 */
export function userPipelineStepOf(task: TaskRow): UserPipelineStep | null {
  let chain;
  try {
    chain = dbApi.chainDefinitionOf(task);
  } catch {
    return null;
  }
  let definition: PipelineDefinition | null = null;
  if (chain.source === 'frozen') definition = chain.definition;
  else if (chain.rootId === task.id && task.type === 'code' && !task.verification_root_id && !dbApi.getChainPipeline(task.id)) {
    definition = definitionFor(task.pipeline);
  }
  if (!definition || definition.builtin) return null;
  const step = partStepOf(definition, task.type);
  return step ? { definition, step } : null;
}
