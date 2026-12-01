/**
 * The step of a user pipeline a task stands for, if any: what the dispatcher
 * reads for the step's instructions, models and closing rules, and what the
 * close routes check the step's contract against.
 *
 * Built-in steps are never returned: their prompts, models and closings stay
 * exactly as they were, and nothing here may change them.
 */
import { dbApi, isTaskType, type TaskRow, type TaskType } from './db.js';
import { pipelineDefinitionSchema, type PipelineDefinition, type PipelineStep } from './pipeline-definition.js';
import type { TaskFallbackOverride } from './backend-fallback.js';
import { builtinDefinitionFor, isBuiltinPipelineId } from './pipeline-modes.js';
import { partStepOf } from './pipeline-evaluator.js';
import { isDaemonChainStep } from './pipeline-chain.js';
import { getKanbanPipelineForAccount } from './kanban-pipelines.js';

export type UserPipelineStep = { definition: PipelineDefinition; step: PipelineStep };

const pipelineIdSchema = pipelineDefinitionSchema.shape.id;

/**
 * What a root code task's first start reads: the definition it freezes for
 * its whole chain, or the user pipeline id it names that no longer resolves.
 */
export type PendingRoot = { definition: PipelineDefinition } | { unresolvedPipelineId: string };

/**
 * A `tasks.pipeline` value that can only have been written as a user
 * pipeline id: not a built-in, and shaped like a pipeline id. Every version
 * of Timon wrote null or a built-in id before user pipelines existed, so a
 * value that cannot be an id (another case, a stray key, an empty string) is
 * an old row's unknown value, which falls back to `full`.
 */
function namesUserPipeline(id: string | null): id is string {
  return id != null && !isBuiltinPipelineId(id) && pipelineIdSchema.safeParse(id).success;
}

/**
 * The root's pending read (`PendingRoot`), or null when `task` is not a root
 * about to start (a step of a started chain, a repair iteration, a root that
 * started before copies existed, any other type).
 *
 * A user pipeline is read for the task's owner, as their own request would
 * read it (`getKanbanPipelineForAccount`): the id was checked against the
 * creator when the task was created, but the row behind it may have been
 * deleted, or hidden from the owner, and its id taken by another account
 * since. Such a task must not run on `full` (a code-only pipeline would get a
 * review, a merge and a doc nobody chose): the read names the id that no
 * longer resolves, and the dispatcher blocks the task before its spawn
 * (`blockIfPipelineUnresolved`). Only an old row (no pipeline, or an unknown
 * legacy value) falls back to `full`.
 *
 * Each call reads the row again: the dispatcher reads it ONCE per launch and
 * hands that copy to everything that launch decides (prompt, models,
 * fallback, authorization, the frozen copy), so an edit landing mid-dispatch
 * cannot give the agent one contract and its closing another.
 */
export function pendingRootOf(task: TaskRow): PendingRoot | null {
  if (task.type !== 'code' || task.verification_root_id || task.started_at != null) return null;
  if (dbApi.getChainPipeline(task.id)) return null;
  const id = task.pipeline;
  if (!namesUserPipeline(id)) return { definition: builtinDefinitionFor(id) };
  const stored = getKanbanPipelineForAccount(id, task.owner_user_id ?? null)?.definition;
  return stored ? { definition: stored } : { unresolvedPipelineId: id };
}

/**
 * The definition `pendingRootOf` reads, or null when there is none to
 * freeze: not a root about to start, or a user pipeline that no longer
 * resolves (that task never starts, so it has no step to run).
 */
export function pendingRootDefinitionOf(task: TaskRow): PipelineDefinition | null {
  const pending = pendingRootOf(task);
  return pending && 'definition' in pending ? pending.definition : null;
}

/**
 * The user pipeline step `task` runs: the step of its kind in its chain's
 * frozen copy. A root code task that has not started yet has no copy: it
 * reads the definition its first start is about to freeze, `rootDefinition`
 * when the caller already read it (the dispatcher, see
 * `pendingRootDefinitionOf`), else read here.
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
export function userPipelineStepOf(task: TaskRow, rootDefinition?: PipelineDefinition | null): UserPipelineStep | null {
  let chain;
  try {
    chain = dbApi.chainDefinitionOf(task);
  } catch {
    return null;
  }
  let definition: PipelineDefinition | null = null;
  if (chain.source === 'frozen') definition = chain.definition;
  else if (chain.rootId === task.id) {
    definition = rootDefinition !== undefined ? rootDefinition : pendingRootDefinitionOf(task);
  }
  if (!definition || definition.builtin || !chain.rootId) return null;
  // A merge hangs off the code step only in a pipeline with no review.
  const mergesAfterCode = partStepOf(definition, 'review') === undefined;
  if (!isDaemonChainStep(task, chain.rootId, mergesAfterCode, (id) => dbApi.getTask(id))) return null;
  const step = partStepOf(definition, task.type);
  return step ? { definition, step } : null;
}

/**
 * The project role (named after a task type, `timon project roles`) whose
 * agent runs the `kind` step of `definition`: the role a user pipeline step
 * declares, the kind itself for a built-in or a kind the definition has no
 * step for. The kind's own behaviours (a review only with changes, a merge
 * only in Git, a doc only with a librarian) follow the kind, never the role.
 */
export function stepRoleOf(definition: PipelineDefinition, kind: TaskType): TaskType {
  if (definition.builtin) return kind;
  const role = partStepOf(definition, kind)?.role;
  return role && isTaskType(role) ? role : kind;
}

/** Memo for a batch of tasks (the board): the user chain roots, read once. */
export type StepLlmCache = { userRoots?: ReadonlySet<string> };

/**
 * The user pipeline step of `task`, resolved only when one can exist: a user
 * chain was started at all (one query, memoised in `cache`), or the task
 * names a user pipeline itself (a root that has not started yet). Keeps a
 * board of built-in chains as cheap as it was.
 */
function cheapUserStepOf(task: TaskRow, cache?: StepLlmCache, rootDefinition?: PipelineDefinition | null): UserPipelineStep | null {
  if (!['code', 'review', 'merge', 'doc'].includes(task.type)) return null;
  if (rootDefinition) return userPipelineStepOf(task, rootDefinition);
  const roots = cache?.userRoots ?? dbApi.listUserChainRoots();
  if (cache && !cache.userRoots) cache.userRoots = roots;
  const namesUser = task.pipeline != null && !isBuiltinPipelineId(task.pipeline);
  if (roots.size === 0 && !namesUser) return null;
  return userPipelineStepOf(task, rootDefinition);
}

/**
 * The project role whose agent, role settings and series choice a task runs
 * on: the role its user pipeline step declares, else its own type, as always.
 */
export function taskRoleOf(task: TaskRow, cache?: StepLlmCache, rootDefinition?: PipelineDefinition | null): TaskType {
  const role = cheapUserStepOf(task, cache, rootDefinition)?.step.role;
  return role && isTaskType(role) ? role : task.type as TaskType;
}

/** The LLM fields a user pipeline step may set (`pipeline-definition.ts`). */
export type StepLlm = Pick<PipelineStep, 'backend' | 'model' | 'fallbackBackend' | 'fallbackModel'>;

/**
 * The LLM a user pipeline step asks for, for `task`, or null. Where it sits
 * in the resolution (`dispatcher.ts`: `resolveRoleSpec` at spawn and
 * `resolveTaskLlm` for the preview, which agree), from weakest to strongest:
 * the agent's own setting (the default) < the pipeline step's models
 * (pre-filled by the pipeline) < the series plan override (chosen at launch,
 * per role then per group), which keeps winning exactly as before. The
 * task's own override stays above all. Null for every built-in step, and for
 * a step that sets none.
 *
 * Cheap on a board of built-in chains: a task is only resolved when a user
 * chain exists at all (one query, memoised in `cache`), or when it names a
 * user pipeline itself (a root that has not started yet). `rootDefinition`:
 * see `userPipelineStepOf`.
 */
export function userStepLlmOf(task: TaskRow, cache?: StepLlmCache, rootDefinition?: PipelineDefinition | null): StepLlm | null {
  const step = cheapUserStepOf(task, cache, rootDefinition)?.step;
  if (!step) return null;
  const { backend, model, fallbackBackend, fallbackModel } = step;
  if (!backend && !model && !fallbackBackend && !fallbackModel) return null;
  return { backend, model, fallbackBackend, fallbackModel };
}

/**
 * The fallbacks a task's quota redirect reads (`fallbackFor`): the task's own,
 * first, then, as a level of its own, its user pipeline step's. The step's
 * sits under the series plan's rules (group, then series), which the person
 * chose for this job, so a step's `none` never cancels the planner's choice;
 * and over the automatic levels and the global setting.
 */
export function taskFallbackOf(task: TaskRow, step: StepLlm | null): TaskFallbackOverride {
  return {
    backend: task.fallback_backend_override,
    model: task.fallback_model_override,
    step: step?.fallbackBackend ? { backend: step.fallbackBackend, model: step.fallbackModel ?? null } : null,
  };
}
