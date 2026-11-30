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
import { definitionFor, isBuiltinPipelineId } from './pipeline-modes.js';
import { partStepOf } from './pipeline-evaluator.js';
import { isDaemonChainStep } from './pipeline-chain.js';

export type UserPipelineStep = { definition: PipelineDefinition; step: PipelineStep };

/**
 * The user pipeline step `task` runs: the step of its kind in its chain's
 * frozen copy. A root code task that has not started yet has no copy: it
 * reads the definition its first start is about to freeze (`definitionFor`),
 * which the dispatcher needs to write its prompt just before that start.
 * Null for a built-in chain, a task outside any code chain, and a task the
 * definition has no part step for (a review created by hand in a chain with
 * no review step).
 *
 * Only a step the daemon created for the chain stands for a step
 * (`isDaemonChainStep`): a review or merge created by hand, a job's grouped or
 * landing merge, a doc of one of those, all locate the chain through their
 * dependency but run as ordinary tasks, with no step instructions, contract or
 * models.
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
  if (!definition || definition.builtin || !chain.rootId) return null;
  // A merge hangs off the code step only in a pipeline with no review.
  const mergesAfterCode = partStepOf(definition, 'review') === undefined;
  if (!isDaemonChainStep(task, chain.rootId, mergesAfterCode, (id) => dbApi.getTask(id))) return null;
  const step = partStepOf(definition, task.type);
  return step ? { definition, step } : null;
}

/** The LLM fields a user pipeline step may set (`pipeline-definition.ts`). */
export type StepLlm = Pick<PipelineStep, 'backend' | 'model' | 'fallbackBackend' | 'fallbackModel'>;

/** Memo for a batch of tasks (the board): the user chain roots, read once. */
export type StepLlmCache = { userRoots?: ReadonlySet<string> };

/**
 * The LLM a user pipeline step asks for, for `task`, or null. Where it sits
 * in the resolution (`dispatcher.ts`, `resolveRoleSpec`): the pipeline
 * pre-fills the models, so the step wins over the agent's own setting (the
 * project role, the agent's config); the series plan override (per group,
 * then per role), which the person chooses at launch, and the task's own
 * override win over the step. Null for every built-in step, and for a step
 * that sets none.
 *
 * Cheap on a board of built-in chains: a task is only resolved when a user
 * chain exists at all (one query, memoised in `cache`), or when it names a
 * user pipeline itself (a root that has not started yet).
 */
export function userStepLlmOf(task: TaskRow, cache?: StepLlmCache): StepLlm | null {
  if (!['code', 'review', 'merge', 'doc'].includes(task.type)) return null;
  const roots = cache?.userRoots ?? dbApi.listUserChainRoots();
  if (cache && !cache.userRoots) cache.userRoots = roots;
  const namesUser = task.pipeline != null && !isBuiltinPipelineId(task.pipeline);
  if (roots.size === 0 && !namesUser) return null;
  const step = userPipelineStepOf(task)?.step;
  if (!step) return null;
  const { backend, model, fallbackBackend, fallbackModel } = step;
  if (!backend && !model && !fallbackBackend && !fallbackModel) return null;
  return { backend, model, fallbackBackend, fallbackModel };
}

/**
 * The fallback a task's quota redirect starts from: the task's own when it
 * sets one, else its user pipeline step's (above the series rule and the
 * global setting, as a task's own is).
 */
export function taskFallbackOf(task: TaskRow, step: StepLlm | null): { backend: string | null; model: string | null } {
  if (task.fallback_backend_override || task.fallback_model_override || !step?.fallbackBackend) {
    return { backend: task.fallback_backend_override, model: task.fallback_model_override };
  }
  return { backend: step.fallbackBackend, model: step.fallbackModel ?? null };
}
