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

/** Evaluates a task's deps (all DONE, + `pass` verdict required on a
 *  `merge` task's `review` deps, agreement across the WHOLE verification
 *  chain, and a `code` dep of a `full` pipeline only counts once its chain's
 *  merge is DONE, and one integrated into another base only once that base
 *  landed). Logic lives in merge-gate.ts. */
export function taskDepsGate(task: TaskRow): DepGate {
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
