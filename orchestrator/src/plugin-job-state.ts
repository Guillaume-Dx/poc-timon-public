/**
 * Where a job stands on its plugin steps: read only. The runner that runs
 * them lives in `plugin-job-steps.ts`; this half is what the dependency gate
 * reads (`task-deps-gate.ts`), so it imports nothing that would bring the
 * runner, or the plugin host, into the gate.
 *
 * A JOB, for a plugin step, is the code roots of one group (`group_id`, the
 * batch a plan created together), or a single code root that has no group.
 * Its plugin steps are those of the frozen pipelines its roots follow, which
 * must agree; they run once per job, in the order the definition writes them,
 * after every part is complete (`plugin-job-steps.ts`).
 */
import { dbApi, type PluginJobStepRow, type TaskRow } from './db.js';
import { isPluginStepKind, type PipelineDefinition, type PipelineStep } from './pipeline-definition.js';

export type PluginJob = {
  /** The group, or the single root's id. */
  id: string;
  /** The job's code roots, oldest first. */
  roots: TaskRow[];
};

/** Is `task` a chain root: a `code` task that is not a repair iteration? */
export function isCodeRoot(task: Pick<TaskRow, 'type' | 'verification_root_id'>): boolean {
  return task.type === 'code' && !task.verification_root_id;
}

/** The job a code root belongs to. */
export function pluginJobOf(root: TaskRow): PluginJob {
  if (!root.group_id) return { id: root.id, roots: [root] };
  const roots = dbApi.listTasksByGroup(root.group_id).filter(isCodeRoot);
  return { id: root.group_id, roots: roots.length > 0 ? roots : [root] };
}

export function pluginStepsOf(def: Pick<PipelineDefinition, 'steps'>): PipelineStep[] {
  return def.steps.filter((s) => isPluginStepKind(s.kind));
}

export type JobPluginPlan =
  | { ok: true; definition: PipelineDefinition; steps: PipelineStep[] }
  | { ok: false; reason: 'none' }
  | { ok: false; reason: 'pipelines_disagree' };

/**
 * The plugin steps a job follows: those of the frozen copies of its roots
 * that have any, which must name the same steps (a job's roots may follow
 * pipelines without plugin steps: they simply have no say). The definition
 * returned is the oldest root's, whose plugin record names the versions.
 */
export function jobPluginPlan(job: PluginJob): JobPluginPlan {
  let chosen: { definition: PipelineDefinition; steps: PipelineStep[]; text: string } | null = null;
  for (const root of job.roots) {
    const chain = dbApi.chainDefinitionOf(root);
    if (chain.source !== 'frozen') continue;
    const steps = pluginStepsOf(chain.definition);
    if (steps.length === 0) continue;
    const text = JSON.stringify(steps);
    if (!chosen) chosen = { definition: chain.definition, steps, text };
    else if (chosen.text !== text) return { ok: false, reason: 'pipelines_disagree' };
  }
  return chosen ? { ok: true, definition: chosen.definition, steps: chosen.steps } : { ok: false, reason: 'none' };
}

/** The rows of a job's plugin steps, by step id. */
export function pluginJobRows(jobId: string): Map<string, PluginJobStepRow> {
  return new Map(dbApi.listPluginJobSteps(jobId).map((row) => [row.step_id, row]));
}

/**
 * Why a dependent of `dep` waits for the plugin steps of its job, or null
 * when it does not: `dep` is not a code root whose frozen pipeline has
 * plugin steps, or every one of them passed. Read before nothing else is
 * judged: the parts' own gate (`partsDepsGate`) has already let it through.
 */
export function pluginJobHold(dep: TaskRow): string | null {
  if (!isCodeRoot(dep)) return null;
  const chain = dbApi.chainDefinitionOf(dep);
  if (chain.source !== 'frozen' || pluginStepsOf(chain.definition).length === 0) return null;
  const job = pluginJobOf(dep);
  const plan = jobPluginPlan(job);
  if (!plan.ok) {
    return plan.reason === 'pipelines_disagree'
      ? `code ${dep.id} is part of a job whose pipelines name different plugin steps: a person decides what follows`
      : null;
  }
  const rows = pluginJobRows(job.id);
  for (const step of plan.steps) {
    const row = rows.get(step.id);
    if (row?.status === 'passed') continue;
    const state = !row ? 'has not run yet'
      : row.status === 'running' ? 'is running'
        : row.status === 'waiting' ? `waits (${row.reason ?? 'plugin_missing'})`
          : `failed (${row.reason ?? 'fail'})`;
    return `code ${dep.id} waits for the plugin step "${step.id}" of its job, which ${state}`;
  }
  return null;
}
