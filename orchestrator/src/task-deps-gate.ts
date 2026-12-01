/**
 * Whether a task's dependencies let it run: the gate the dispatcher applies
 * before it starts a task. Kept apart from the dispatcher so every other path
 * that acts for a task (the opening of a job's pull request) holds it to the
 * same readiness.
 */
import { depApprovalOf } from './chain-approval.js';
import { chainLanding, integrationOfTask } from './chain-landing.js';
import { dbApi, type TaskRow } from './db.js';
import { releasedBeforeLanding } from './job-github-steps.js';
import { evaluateDeps, type DepGate } from './merge-gate.js';
import { pluginJobHold } from './plugin-job-state.js';

/** Evaluates a task's deps (all DONE, + `pass` verdict required on a
 *  `merge` task's `review` deps, agreement across the WHOLE verification
 *  chain, and a `code` dep of a `full` pipeline only counts once its chain's
 *  merge is DONE, and one integrated into another base only once that base
 *  landed), then the plugin steps of a `code` dep's job: they run once its
 *  parts are complete, and its dependents outside the job (not a later part,
 *  not a review of one) wait until they all passed
 *  (`plugin-job-state.ts`). Logic lives in merge-gate.ts. */
export function taskDepsGate(task: TaskRow): DepGate {
  const parts = partsDepsGate(task);
  if (!parts.ok) return parts;
  for (const depId of depIds(task)) {
    const dep = dbApi.getTask(depId);
    const waitingFor = dep ? pluginJobHold(dep, task) : null;
    if (waitingFor) return { ok: false, blockedReason: null, waitingFor };
  }
  return parts;
}

function depIds(task: Pick<TaskRow, 'deps'>): string[] {
  try {
    const deps: unknown = JSON.parse(task.deps);
    return Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];
  } catch {
    return [];
  }
}

/** The gate of the parts alone, without their job's plugin steps: what a
 *  job's plugin steps wait for before they run (`plugin-job-steps.ts`). */
export function partsDepsGate(task: Pick<TaskRow, 'type' | 'deps'> & Partial<TaskRow>): DepGate {
  return evaluateDeps(
    task,
    (id) => dbApi.getTask(id),
    (rootId) => dbApi.listTasksByVerificationRoot(rootId),
    (rootId) => dbApi.listVerificationChain(rootId),
    (dep) => {
      const row = dbApi.getTask(dep.id);
      if (!row) return 'local';
      const landing = chainLanding(row);
      // A job whose pipeline ends before the merge (GitHub steps without
      // `wait_remote_merge`) frees its dependents once its last step is met.
      if (landing === 'integrated') {
        const integration = integrationOfTask(row);
        if (integration && releasedBeforeLanding(integration)) return 'landed';
      }
      return landing;
    },
    (dep) => dbApi.gateDefinitionOf(dep),
    (dep) => depApprovalOf(dep),
  );
}
