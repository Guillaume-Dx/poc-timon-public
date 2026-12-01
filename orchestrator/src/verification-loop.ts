/**
 * Verification loop: turns an agent that writes code into a system that
 * produces reliable code, by systematically wiring a code → review (→ code →
 * review ... bounded) cycle after every finished `code` task.
 *
 * Wiring: no listener here any more. `task-chain.ts` owns the single
 * `task_done` subscription and calls `runVerificationChain` — so the chain
 * starts from the task's CLOSURE, no longer from the death of the process that
 * ran it.
 *
 * Why that move (2026-08-21): `mission_complete` is only emitted on idle reap
 * (`TIMON_REAP_IDLE_MS` = 600,000 ms), not on closure. Measured that same
 * morning: review `98e28f1a` closed at 09:47:28 with `changes_requested`, code
 * task iter:2 created at 09:58 — 11 minutes during which the Kanban was empty
 * and the job looked finished. Systematic on every code → review → merge → doc
 * chain, not an edge case.
 *
 * Welcome side effect: the registration-order constraint disappears.
 * `task_done` is published BY the write that sets status=DONE
 * (dbApi.updateTaskStatus / setTaskStatusOnly), so the status is in the
 * database by construction when our handlers run — no more need to register
 * after `startDispatcher()`.
 *
 * Flow:
 *   1. `code` task → DONE with a non-empty diff → automatically spawns a
 *      `review` task on the same worktree (inherited through deps in the
 *      dispatcher). The iteration stays at 1 and `verification_root_id` points
 *      at the original code task.
 *   2. `review` task → DONE → we parse `done_comment` to extract a structured
 *      verdict (`pass` or `changes_requested`).
 *      - `pass` → stop, the merger (or the human) takes over.
 *      - `changes_requested` → respawn a `code` task at iteration N+1, deps on
 *        the review, worktree pre-filled (reuses the root's branch).
 *   3. Iteration cap: the `maxIterations` of the chain's review step (3 in
 *      `full`, see `pipeline-evaluator.ts`). A review that would ask for iteration MAX+1
 *      → we mark the root task BLOCKED with an explicit blocked_reason
 *      (escalation visible on the Kanban). No `ask_user` here: it requires a
 *      live mission_id and a tool_use_id (see permissions.ts), which is
 *      incompatible with a post-mortem trigger on the orchestrator side.
 *
 * Safeguards:
 *   - No second review/merge if one already depends on the task (the agent
 *     may have created it by hand through the timon-task skill). For the
 *     repair iteration the test is stricter: only a `code` task of the SAME
 *     chain at iteration N+1 counts — a series task merely pre-wired behind the
 *     review is not an answer to it (TODO #322).
 *   - Unknown verdict or empty done_comment → no-op + warning (a stall is
 *     preferable to an empty loop).
 *   - `chore`/`doc`/`research` tasks are ignored (code/review only).
 */
import { randomUUID } from 'node:crypto';
import { dbApi, type TaskRow, type TaskType } from './db.js';
import { builtinDefinitionFor, definitionFor, DEFAULT_PIPELINE } from './pipeline-modes.js';
import type { ChainDefinition } from './pipeline-chain.js';
import type { PipelineDefinition } from './pipeline-definition.js';
import { maxIterationsOf, nextStep, spawnsNext, stepOutcome } from './pipeline-evaluator.js';
import { loadConfig } from './agent.js';
import { taskProjectSlug } from './task-project.js';
import { readRoles } from './projects.js';
import { inheritedLlm, resolveRoleAgent, roleForTaskType } from './agent-seed.js';
import { stepRoleOf } from './user-pipeline-step.js';
import { approvalStateOf } from './chain-approval.js';
import { notifyUser } from './notify.js';
import { daemonMessage } from './daemon-message.js';
import { warnSandboxCascadeAhead } from './sandbox-cascade.js';
import { parseReviewVerdict } from './review-verdict.js';
import { execFileHost } from './host/index.js';
import { integrateMergeMessage } from './worktree.js';
import { branchWork } from './code-gate.js';

const exec = execFileHost;

/** The definition a task's chain follows: the root's frozen copy, else its
 *  `pipeline` (`pipeline-chain.ts`). The caller may hand in the one it
 *  already resolved (`task-chain.ts`), so a chain run reads one definition. */
function chainOf(task: TaskRow, chain?: ChainDefinition): ChainDefinition {
  return chain ?? dbApi.chainDefinitionOf(task);
}

/**
 * The definition an entry point follows. With a frozen copy, the copy: the
 * chain keeps the definition it started with. Without one (a chain started
 * before copies existed), the definition this entry point always read, named
 * by `legacy`: each entry point read a different row, so a historical chain
 * whose root's `pipeline` changed since behaves exactly as before.
 */
function definitionOf(chain: ChainDefinition, legacy: string | null): PipelineDefinition {
  return chain.source === 'frozen' ? chain.definition : builtinDefinitionFor(legacy);
}

/**
 * The `pipeline` a repair iteration records: the root's, unless the chain
 * follows a frozen copy of another mode (the root was edited after it
 * started). The row then names the mode the chain really follows, so the
 * guards that read a code task's own `pipeline` (the code-self sha guard in
 * `db.ts`) agree with the chain.
 */
function iterationPipeline(root: TaskRow, chain: ChainDefinition): string | null {
  if (chain.source !== 'frozen') return root.pipeline;
  return builtinDefinitionFor(root.pipeline).id === chain.definition.id ? root.pipeline : chain.definition.id;
}

/** The chain of a task the catch-up rules may repair: only a built-in
 *  definition. These rules are hard-coded recoveries of the built-in chain
 *  (`full`); a chain following a definition of its own is left to its
 *  nominal path, never re-driven by them. */
function builtinChainOf(task: TaskRow): ChainDefinition | null {
  const chain = dbApi.chainDefinitionOf(task);
  return chain.definition.builtin ? chain : null;
}

/** Bound of the repair loop of a chain: the `maxIterations` of its review
 *  step, shown in the review brief. */
function maxIterations(def: PipelineDefinition): number {
  return maxIterationsOf(def, 'review') ?? VERIFICATION_MAX_ITERATIONS;
}

// Parsing a review verdict lives in `review-verdict.ts`: it is shared with the
// dispatcher (dispatch gate for pre-created merge tasks). Re-exported here so
// existing imports keep working.
export { parseReviewVerdict };

async function diffSummary(task: TaskRow): Promise<{ stat: string; hasChanges: boolean } | null> {
  if (!task.worktree_path || !task.base_branch) return null;
  try {
    const r = await exec(
      'git',
      ['-C', task.worktree_path, 'diff', '--stat', `${task.base_branch}...HEAD`],
      { timeout: 5_000 },
    );
    const stat = r.stdout.trim();
    return { stat, hasChanges: stat.length > 0 };
  } catch {
    return null;
  }
}

/** Longest commit listing put into a review brief. */
const INTEGRATED_STAT_MAX_LINES = 200;

/** The coder's own commits on a branch its base already contains. */
type IntegratedWork = { start: string; head: string; count: number; stat: string };

/**
 * What a review reads when the coder merged the branch into its base and
 * `base...HEAD` is empty (TODO #1012): the first-parent commits since the
 * branch was created, never an empty diff. Null when the branch has none, or
 * when git cannot tell.
 */
async function integratedWork(task: TaskRow): Promise<IntegratedWork | null> {
  if (!task.worktree_path) return null;
  const work = branchWork(task.worktree_path, task.branch_name);
  if (!work?.start || work.commits.length === 0) return null;
  try {
    const r = await exec(
      'git',
      ['-C', task.worktree_path, 'log', '--first-parent', '--no-merges', '--stat', '--format=%h %s',
        `${work.start}..${work.head}`],
      { timeout: 5_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const lines = r.stdout.trim().split('\n');
    const stat = lines.length > INTEGRATED_STAT_MAX_LINES
      ? [...lines.slice(0, INTEGRATED_STAT_MAX_LINES), `… (${lines.length - INTEGRATED_STAT_MAX_LINES} more lines)`].join('\n')
      : lines.join('\n');
    return { start: work.start, head: work.head, count: work.commits.length, stat };
  } catch {
    return null;
  }
}

function projectOfTask(task: TaskRow): string | null {
  try {
    const cfg = loadConfig(task.agent_name);
    return taskProjectSlug(task, cfg);
  } catch {
    return null;
  }
}

/** Host cwd of a task's agent (project root) — required to seed a child agent.
 *  Null if the config cannot be read. */
function cwdOfTask(task: TaskRow): string | null {
  try {
    return loadConfig(task.agent_name).cwd ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolves the agent to assign to an auto-generated `review`/`merge` task, with
 * a sane default: the roles.json `<type>.agent` override if there is one,
 * OTHERWISE the `<slug>.<role>` convention — the agent being seeded along the
 * way through resolveRoleAgent. That way a project WITHOUT roles.json still
 * gets a dedicated reviewer/merger instead of seeing the review skipped or the
 * merge falling back on the main agent. `cwd` is needed for the seed (host path
 * of the project root).
 */
export function roleAgentForProject(
  slug: string | null,
  cwd: string | null,
  taskType: TaskType,
  root: TaskRow | null = null,
): string | null {
  if (!slug) return null;
  const role = roleForTaskType(taskType);
  let spec;
  try {
    spec = readRoles(slug.toLowerCase())[taskType];
  } catch {
    spec = undefined;
  }
  // A reviewer or merger seeded here runs for the pilot that ordered the job:
  // on its backend, not on Claude by default (TIM-0082).
  const inherit = root ? inheritedLlm(root.creator_mission_id) : null;
  return resolveRoleAgent(slug, role, { cwd, spec, inherit });
}

/** True if a task of the given type already depends on `taskId`.
 *  O(n) over the kanban — acceptable as long as tasks stay in the hundreds. */
function hasChildTask(taskId: string, type: 'review' | 'merge'): boolean {
  for (const t of dbApi.listTasks()) {
    if (t.type !== type) continue;
    let deps: string[];
    try { deps = JSON.parse(t.deps) as string[]; } catch { continue; }
    if (deps.includes(taskId)) return true;
  }
  return false;
}

/**
 * The repair iteration answering a `changes_requested` review: a `code` task of
 * the SAME verification chain at iteration N+1.
 *
 * `hasChildTask(review, 'code')` used to stand here and counted ANY `code` task
 * whose `deps` held the review — including a series task an orchestrator
 * pre-wired behind it as a gate. Such a task is not a repair: it waits for the
 * chain to converge (merge-gate `codeChainGate`), so counting it left the chain
 * with no iteration and nothing to wake it (TODO #322, 2026-10-12).
 */
export function findIterationChild(review: TaskRow, rootId: string): TaskRow | undefined {
  const next = review.iteration + 1;
  return dbApi
    .listTasksByVerificationRoot(rootId)
    .find((t) => t.type === 'code' && t.iteration === next);
}

async function handleCodeDone(task: TaskRow, resolved?: ChainDefinition): Promise<void> {
  // Without a frozen copy a code task reads its own `pipeline`, as it always
  // did (a repair iteration carries the root's).
  const definition = definitionOf(chainOf(task, resolved), task.pipeline);
  // A step carrying `approved_by_human` goes on only once a person approved
  // it (`task-chain.ts` holds the chain until then).
  const next = nextStep(definition, { taskType: 'code', outcome: 'pass', iteration: task.iteration, approval: approvalStateOf(task) });
  // A user pipeline may merge right after its code step. No built-in does, so
  // their path below is unchanged.
  if (spawnsNext(next, 'merge')) {
    await handleCodeToMerge(task);
    return;
  }
  // "Code only" pipelines (daytime mode): their definition has no review after
  // the code step. The user explicitly asked for neither a review nor a
  // verification loop. This is the ONLY automatic path to BLOCKED (iteration
  // cap): cutting it here also cuts automatic blocking, which is exactly what
  // the mode intends.
  if (!spawnsNext(next, 'review')) {
    console.log(`[verification] code ${task.id} pipeline=${task.pipeline} — skip review`);
    return;
  }
  if (hasChildTask(task.id, 'review')) return;
  // Marked merged by hand (TIM-0109): reviewing a branch already integrated
  // would only start a chain nobody needs.
  if (task.merged_commit_sha) {
    console.log(`[verification] code ${task.id} marked merged (${task.merged_commit_sha}) — skip review`);
    return;
  }

  // One live review per verification chain. `hasChildTask` only deduplicates by
  // dep (hence by code task): two code tasks of the same chain — an iteration
  // respawn and a review created by hand through the timon-task skill — each
  // produced their own review without seeing the other. That is what had two
  // iter:4 reviews running in parallel on the same commit on 2026-08-15
  // (nimbus project), with diverging verdicts and a merge based on only one of
  // the two.
  const chainRootId = task.verification_root_id ?? task.id;
  const pending = dbApi
    .listTasksByVerificationRoot(chainRootId)
    .find((t) => t.type === 'review' && t.status !== 'DONE');
  if (pending) {
    console.warn(
      `[verification] code ${task.id} DONE but review ${pending.id} (${pending.status}) ` +
      `is already live on chain ${chainRootId} — skip (no second concurrent review)`,
    );
    return;
  }

  const diff = await diffSummary(task);
  // An empty `base...HEAD` may only mean the coder merged the branch already:
  // its commits are then reviewed from where the branch started.
  const integrated = diff && !diff.hasChanges ? await integratedWork(task) : null;
  if (!diff || (!diff.hasChanges && !integrated)) {
    console.log(`[verification] code ${task.id} DONE with no diff — skip review`);
    return;
  }

  const project = projectOfTask(task);
  // The project role the pipeline's review step declares (`review` for a built-in).
  const reviewer = roleAgentForProject(project, cwdOfTask(task), stepRoleOf(definition, 'review'), task);
  if (!reviewer) {
    console.warn(`[verification] code ${task.id}: project slug not found (agent=${task.agent_name}) — skip review`);
    return;
  }

  const iteration = task.iteration;
  const rootId = chainRootId;
  const root = dbApi.getTask(rootId) ?? task;

  const reviewId = randomUUID();
  const description = [
    `Automatic review of code task [${task.id}] (iteration ${iteration}/${maxIterations(definition)}).`,
    ``,
    `Branch: \`${task.branch_name ?? '?'}\` (base \`${task.base_branch ?? '?'}\`)`,
    `Worktree: \`${task.worktree_path ?? '?'}\``,
    ``,
    ...(integrated
      ? [
          `## Branch already merged into \`${task.base_branch ?? '?'}\``,
          `The coder merged this branch into its base already, so \`git diff ${task.base_branch ?? '<base>'}...HEAD\` is empty.`,
          `Review the coder's ${integrated.count} own commit(s) instead, from where the branch started:`,
          '```bash',
          `git log -p --first-parent --no-merges ${integrated.start}..${integrated.head}`,
          '```',
          ``,
          `## Coder's commits (stat)`,
          '```',
          integrated.stat,
          '```',
        ]
      : [
          `## Diff (stat)`,
          '```',
          diff.stat,
          '```',
        ]),
    ``,
    `## Original mission (root ${rootId})`,
    root.description ?? root.title,
    // How a built-in review closes. A review of a user pipeline closes on its
    // own step's contract instead, which the dispatcher writes among the
    // closing rules (`stepClosingRules`): its verdict field and values are the
    // pipeline's, not these.
    ...(definition.builtin ? [
      ``,
      `## Expected format for your \`timon task done --comment\``,
      `**FIRST LINE MANDATORY, in plain text** (it alone carries the verdict — it survives any truncation):`,
      '```',
      `verdict: pass`,
      '```',
      `or \`verdict: changes_requested\`. The JSON details below are optional (the verdict does NOT depend on them):`,
      '```json',
      `{`,
      `  "findings": ["finding 1", "finding 2"],`,
      `  "suggested_fixes": "actionable instructions for the coder if changes_requested, otherwise empty"`,
      `}`,
      '```',
      `If the comment is long, pass it via \`--comment-file PATH\` or \`--comment-stdin\` rather than as an inline shell argument (avoids quoting truncation).`,
      `If \`changes_requested\`, the coder will be respawned automatically with your \`suggested_fixes\` injected into its prompt — be precise and actionable.`,
    ] : []),
  ].join('\n');

  dbApi.createTask(reviewId, `review iter:${iteration} — ${root.title}`, reviewer, {
    description,
    priority: Math.max(root.priority, 4),
    deps: [task.id],
    type: 'review',
    // The explicit slug propagates down the chain: without inheritance the
    // child would fall back on the agent and lose role resolution.
    project: root.project,
    // The base is part of the job too: the review carries it for the brief and
    // the merge that follows inherits it from the root.
    baseBranch: task.base_branch ?? root.base_branch,
    // How the chain lands is frozen on its first task and travels with it: a
    // project setting changed mid-way must not split one chain in two modes.
    integrationMode: task.integration_mode ?? root.integration_mode ?? null,
    baseRef: task.base_ref ?? root.base_ref ?? null,
    // Same for the job: a review belonging to no series would escape the
    // fallback plan and its returns would have no pilot.
    seriesId: root.series_id,
    // The group of volets too: it is what picks the review's LLM (TODO #433).
    planGroup: root.plan_group,
    // And the batch: outside it, the batch looked finished between the last
    // code's closure and its review, so the end-of-batch recap left before any
    // review or merge had run (TODO #521).
    groupId: root.group_id,
    creatorMissionId: root.creator_mission_id,
    parentTaskId: task.id,
  });
  dbApi.setTaskVerificationMeta(reviewId, iteration, rootId);
  console.log(
    `[verification] code ${task.id} DONE → review ${reviewId} (iter ${iteration}, reviewer=${reviewer})`,
  );
  // A chain created outside a mission (a `curl`, the board) has no pilot: its
  // returns go nowhere and the series roles do not apply (TODO #1013).
  if (!root.series_id) {
    console.warn(
      `[verification] review ${reviewId} chained from ${rootId}, which belongs to no series: ` +
      `no pilot gets its returns (attach it: timon task attach ${rootId} --series <pilot mission>)`,
    );
  }
  const created = dbApi.getTask(reviewId);
  if (created) warnSandboxCascadeAhead(created);
}

/** Review approved → creates the `merge` task that integrates the branch into
 *  main. Closes the code → review → merge → doc chain (the doc task is then
 *  created by doc-task.ts when the merge is DONE). Idempotent: skipped if a
 *  merge already depends on this review. */
async function spawnMergeTask(review: TaskRow): Promise<void> {
  if (hasChildTask(review.id, 'merge')) {
    console.log(`[verification] review ${review.id} pass → merge already exists, skip`);
    return;
  }
  // `review` is the step the merge follows: a passing review, or the code task
  // itself in a user pipeline with no review before its merge. Only the first
  // line of the brief and the log tell the two apart.
  const after = review.type === 'code'
    ? `Automatic merge: code task [${review.id}] finished, and its pipeline merges with no review before. The branch was produced by code task [${review.verification_root_id ?? review.id}].`
    : null;
  const rootId = review.verification_root_id ?? review.id;
  const root = dbApi.getTask(rootId) ?? review;
  const project = projectOfTask(review);
  // Sane default: the project's merge role (roles.json) or the {slug}.merger
  // convention seeded on the fly; falls back on the root's agent only if the
  // slug cannot be found (the root's cwd is the project root for the seed).
  // The project role the pipeline's merge step declares (`merge` for a built-in).
  const mergeRole = stepRoleOf(definitionOf(chainOf(review), root.pipeline), 'merge');
  const merger = roleAgentForProject(project, cwdOfTask(root), mergeRole, root) ?? root.agent_name;

  const branch = root.branch_name ?? review.branch_name ?? '?';
  // Known base only: a null stays null so the dispatcher's fallback is the one
  // that decides, rather than a 'main' this task never had.
  const knownBase = root.base_branch ?? review.base_branch ?? null;
  const base = knownBase ?? 'main';
  const mergeId = randomUUID();
  const description = [
    after ?? `Automatic merge: review [${review.id}] approved (verdict pass) the branch produced by code task [${rootId}].`,
    ``,
    `**Branch to integrate**: \`${branch}\` → \`${base}\``,
    ``,
    `## What to do`,
    `1. From YOUR worktree (the dispatcher created a dedicated one for you — see`,
    `   the "Where you integrate" section at the end of the brief), integrate`,
    `   \`${branch}\` and resolve conflicts sensibly. NEVER work in the main repo:`,
    `   \`git merge --no-ff -m "${integrateMergeMessage(base)}" ${branch}\``,
    `2. Check that the typecheck passes (orchestrator/ and app/ if touched) before finishing: a package's`,
    `   own \`npm run typecheck\` when it has one (its pre-step generates files git ignores, missing from`,
    `   a fresh worktree), otherwise \`npx tsc --noEmit\`. A type error is never "pre-existing" without proof on the base.`,
    `3. Move \`${base}\` with the command given at the end of the brief (by reference, never a`,
    `   fast-forward of the main repo's HEAD), read it back, then take the FULL sha (40 hex)`,
    `   for \`timon task done --merged-sha\`.`,
    `4. Non-trivial conflict or broken build → do NOT force it: leave the task BLOCKED with the reason (the orchestrator will escalate).`,
    `5. Never delete a file your branch does not ask to delete: an automatic`,
    `   check detects it and will hand the task back to you for repair.`,
    `6. The daemon checks the merge before accepting DONE: \`${branch}\` must be in \`${base}\``,
    `   and the sha must contain it. If the branch was already in \`${base}\` before you`,
    `   started (\`git merge-base --is-ancestor ${branch} ${base}\` succeeds), there is nothing`,
    `   to merge: close with the full sha of \`git rev-parse ${branch}\`.`,
    ``,
    `Merge commits carry an explicit English message (\`-m\`) with no task or mission id, and no mention of Claude/Anthropic/Co-Authored-By: git's default message names the task branch, which a public repository's commit-msg hook refuses.`,
  ].filter(Boolean).join('\n');

  dbApi.createTask(mergeId, `merge — ${root.title}`, merger, {
    description,
    priority: Math.max(root.priority, 3),
    deps: [review.id],
    type: 'merge',
    project: root.project,
    // Without it the merger advanced the repo's ACTIVE branch (18/10/2026: four
    // merges about to land on a feature branch instead of `main`).
    baseBranch: knownBase,
    integrationMode: root.integration_mode ?? review.integration_mode ?? null,
    baseRef: root.base_ref ?? review.base_ref ?? null,
    seriesId: root.series_id,
    planGroup: root.plan_group,
    groupId: root.group_id,
    creatorMissionId: root.creator_mission_id,
    parentTaskId: review.id,
  });
  console.log(after
    ? `[verification] code ${review.id} DONE → merge ${mergeId} (merger=${merger}, no review in its pipeline)`
    : `[verification] review ${review.id} pass → merge ${mergeId} (merger=${merger})`);
  const created = dbApi.getTask(mergeId);
  if (created) warnSandboxCascadeAhead(created);
}

/**
 * A code step a user pipeline merges right after (no review in between). The
 * code kind's own behaviours still apply, as before a review: nothing after a
 * branch already marked merged, nothing for a branch with no changes (the
 * chain ends there, and the doc follows if the pipeline has one), no second
 * merge on the same code task.
 */
async function handleCodeToMerge(task: TaskRow): Promise<void> {
  if (hasChildTask(task.id, 'merge')) return;
  if (task.merged_commit_sha) {
    console.log(`[verification] code ${task.id} marked merged (${task.merged_commit_sha}) — skip merge`);
    return;
  }
  const diff = await diffSummary(task);
  const integrated = diff && !diff.hasChanges ? await integratedWork(task) : null;
  if (!diff || (!diff.hasChanges && !integrated)) {
    console.log(`[verification] code ${task.id} DONE with no diff — skip merge`);
    return;
  }
  await spawnMergeTask(task);
}

async function handleReviewDone(task: TaskRow, resolved?: ChainDefinition): Promise<void> {
  if (!task.verification_root_id) {
    // A review created by hand carries no chain: nothing to iterate or merge.
    console.log(`[verification] review ${task.id} DONE outside a verification chain (no verification_root_id) — skipped`);
    return;
  }
  const chain = chainOf(task, resolved);
  // Without a frozen copy, a chain review reads no pipeline at all, as it
  // always did: it merges on `pass` and loops on `changes_requested`, which
  // is the default pipeline's definition.
  const definition = definitionOf(chain, DEFAULT_PIPELINE);
  const parsed = parseReviewVerdict(task.done_comment);
  const outcome = stepOutcome('review', task);
  if (outcome === 'pass') {
    if (!spawnsNext(nextStep(definition, { taskType: 'review', outcome, iteration: task.iteration, approval: approvalStateOf(task) }), 'merge')) {
      console.log(`[verification] review ${task.id} pass → no merge step in pipeline ${definition.id} — skipped`);
      return;
    }
    await spawnMergeTask(task);
    return;
  }
  // An unreadable verdict is the review kind's own behaviour (the evaluator
  // only says the chain waits): the review goes BLOCKED, whatever the pipeline.
  if (outcome === 'unreadable') {
    // Before: a silent `return` → the review stayed DONE and the chain died
    // quietly (no merge, no respawn, no escalation): the most common stall
    // (a reviewer writing prose instead of JSON). We now move the review to
    // BLOCKED → emits task_blocked → the wake loop wakes the orchestrator
    // (which can re-drive or escalate to the user). Never silent again.
    const excerpt = (task.done_comment ?? '(empty)').slice(0, 300);
    const reason =
      `Review verdict not parsable in done_comment (expected: JSON {"verdict":"pass"|"changes_requested",...}). ` +
      `done_comment received: ${excerpt}`;
    // `none`, not the English placeholder: the webview words an empty comment itself.
    const shown = task.done_comment ? excerpt : 'none';
    console.warn(`[verification] review ${task.id} verdict not parsable → BLOCKED (escalated through wake)`);
    dbApi.updateTaskStatus(task.id, 'BLOCKED', {
      blockedReason: reason,
      blockedReasonCode: daemonMessage('review_verdict_unparsable', { excerpt: shown }),
    });
    notifyUser(
      `Review with no usable verdict: ${task.title}`,
      `Review ${task.id} closed without a parsable JSON verdict, so the code→review→merge chain cannot continue.\n\n${reason}\n\nRe-trigger the review or decide manually (merge / new code iteration).`,
      {
        taskId: task.id,
        fromMission: task.mission_id,
        message: daemonMessage('review_verdict_unusable', { title: task.title, taskId: task.id, excerpt: shown }),
      },
    );
    return;
  }

  const rootId = task.verification_root_id;
  const root = dbApi.getTask(rootId);
  if (!root) {
    // Thrown, not returned: a silent exit let task-chain mark the chain DONE
    // with no iteration created. The throw keeps it replayable and, after
    // MAX_CHAIN_ATTEMPTS, escalates it (CHAIN_FAILED + notification).
    console.error(`[verification] review ${task.id} changes_requested → skipped: chain root ${rootId} no longer exists`);
    throw new Error(`review ${task.id} requested changes but its chain root ${rootId} no longer exists — no iteration can be created`);
  }
  const nextIter = task.iteration + 1;
  const next = nextStep(definition, { taskType: 'review', outcome, iteration: task.iteration });

  // Past the loop's bound the chain waits for a person: the ROOT goes BLOCKED,
  // a behaviour of the built-in loop, not of the review that hit the cap.
  if (next.kind === 'waiting') {
    const max = next.step.maxIterations;
    const reason = [
      `Verification loop: cap of ${max} iterations reached without a 'pass' verdict.`,
      ``,
      `Last review: ${task.id}`,
      `Last feedback:`,
      parsed.feedback ?? '(none)',
      ``,
      `Human intervention required — unblock manually after review.`,
    ].join('\n');
    dbApi.updateTaskStatus(rootId, 'BLOCKED', {
      blockedReason: reason,
      blockedReasonCode: daemonMessage('verification_cap_reached', {
        max, reviewId: task.id, feedback: parsed.feedback || 'none',
      }),
    });
    console.warn(
      `[verification] root ${rootId} → BLOCKED (cap ${max} reached, review ${task.id})`,
    );
    return;
  }
  if (!spawnsNext(next, 'code')) {
    console.log(`[verification] review ${task.id} changes_requested → no repair step in pipeline ${definition.id} — skipped`);
    return;
  }

  const existing = findIterationChild(task, rootId);
  if (existing) {
    console.log(
      `[verification] review ${task.id} changes_requested → skipped: iteration ${nextIter} ` +
      `already exists (${existing.id}, ${existing.status})`,
    );
    return;
  }

  spawnRepairIteration(task, root, chain, {
    heading: `## Reviewer feedback (iter ${task.iteration} → ${nextIter})`,
    body: parsed.feedback ?? '(the reviewer provided no suggested_fixes — read their done_comment)',
  });
}

/**
 * Iteration N+1 of a chain's code step, created after `task` (the review that
 * requested changes): the root's brief with `feedback` under it, on the same
 * branch and worktree, with the LLM and lineage of the job. The caller has
 * checked the loop's bound and that the iteration does not exist yet.
 */
export function spawnRepairIteration(
  task: TaskRow,
  root: TaskRow,
  chain: ChainDefinition,
  feedback: { heading: string; body: string },
): string {
  const rootId = root.id;
  const nextIter = task.iteration + 1;
  // The code iteration this review judged, not the root: a pilot that re-routed
  // iter:N by hand (kanban_update) means iter:N+1 to keep that choice.
  let reviewDeps: string[] = [];
  try { reviewDeps = JSON.parse(task.deps) as string[]; } catch { /* root below */ }
  const reviewed = reviewDeps
    .map((id) => dbApi.getTask(id))
    .find((t): t is TaskRow => t?.type === 'code');
  const llmSource = reviewed ?? root;

  const codeId = randomUUID();
  const description = [
    root.description ?? '',
    ``,
    `---`,
    feedback.heading,
    feedback.body,
    ``,
    `You are working on the same branch \`${root.branch_name ?? '?'}\` and the same worktree as the previous version. Amend or extend the existing commits to answer the points raised.`,
  ].join('\n');

  dbApi.createTask(codeId, `${root.title} [iter:${nextIter}]`, root.agent_name, {
    description,
    priority: root.priority,
    deps: [task.id],
    type: 'code',
    project: root.project,
    seriesId: root.series_id,
    creatorMissionId: root.creator_mission_id,
    parentTaskId: task.id,
    // The LLM chosen for the job is part of the job, like its worktree: without
    // this, iter:2 silently fell back to the role/agent model mid-job (task
    // 1a25fadc, 2026-09-17). Review and merge children deliberately do NOT
    // inherit these — they resolve on their own role/series pair, which is how
    // code and review run on different LLMs.
    backendOverride: llmSource.backend_override,
    modelOverride: llmSource.model_override,
    fallbackBackendOverride: llmSource.fallback_backend_override,
    fallbackModelOverride: llmSource.fallback_model_override,
    permissionModeOverride: llmSource.permission_mode_override,
    // Batch and pipeline are the job's lineage, like project and series: an
    // iteration outside the group lets the end-of-batch recap fire while it
    // still runs, and a null pipeline would silently mean 'full'.
    groupId: root.group_id,
    planGroup: root.plan_group,
    pipeline: iterationPipeline(root, chain),
    baseBranch: root.base_branch,
    integrationMode: root.integration_mode ?? null,
    baseRef: root.base_ref ?? null,
  });
  dbApi.setTaskVerificationMeta(codeId, nextIter, rootId);
  // Pre-fills the worktree → the dispatcher sees the columns are already set
  // and reuses them as is (see the idempotent branch of resolveWorktree),
  // instead of creating a new branch for this task.
  if (root.worktree_path && root.branch_name && root.base_branch) {
    dbApi.setTaskWorktree(codeId, root.worktree_path, root.branch_name, root.base_branch);
  }
  console.log(
    `[verification] review ${task.id} changes_requested → code ${codeId} (iter ${nextIter})`,
  );
  return codeId;
}

/**
 * A new review of a chain's latest code iteration, at `iteration`, created
 * after `sentBack` (a later step a person sent back to the review step, such
 * as a merge whose `fail` transition leads there): it depends on that code
 * iteration and on the step sent back, carries `feedback` under the root's
 * brief, and closes on its step's own contract (`stepClosingRules`). Null
 * when the chain has no code task to review or no reviewer can be resolved.
 * The caller has checked the loop's bound and that this round does not exist.
 */
export function spawnReviewRound(
  sentBack: TaskRow,
  root: TaskRow,
  chain: ChainDefinition,
  iteration: number,
  feedback: { heading: string; body: string },
): string | null {
  const code = dbApi.listTasksByVerificationRoot(root.id)
    .concat(root)
    .filter((t) => t.type === 'code' && t.status === 'DONE')
    .sort((a, b) => b.iteration - a.iteration)[0];
  if (!code) return null;
  const definition = definitionOf(chain, root.pipeline);
  const reviewer = roleAgentForProject(projectOfTask(code), cwdOfTask(code), stepRoleOf(definition, 'review'), root);
  if (!reviewer) {
    console.warn(`[verification] ${sentBack.type} ${sentBack.id} sent back: no reviewer resolved — no review round`);
    return null;
  }
  const reviewId = randomUUID();
  const description = [
    `Review of code task [${code.id}] again (iteration ${iteration}): a later step of the chain was sent back to this review.`,
    ``,
    `Branch: \`${code.branch_name ?? root.branch_name ?? '?'}\` (base \`${code.base_branch ?? root.base_branch ?? '?'}\`)`,
    `Worktree: \`${code.worktree_path ?? root.worktree_path ?? '?'}\``,
    ``,
    `## Original mission (root ${root.id})`,
    root.description ?? root.title,
    ``,
    `---`,
    feedback.heading,
    feedback.body,
  ].join('\n');
  dbApi.createTask(reviewId, `review iter:${iteration} — ${root.title}`, reviewer, {
    description,
    priority: Math.max(root.priority, 4),
    deps: [code.id, sentBack.id],
    type: 'review',
    project: root.project,
    baseBranch: code.base_branch ?? root.base_branch,
    integrationMode: code.integration_mode ?? root.integration_mode ?? null,
    baseRef: code.base_ref ?? root.base_ref ?? null,
    seriesId: root.series_id,
    planGroup: root.plan_group,
    groupId: root.group_id,
    creatorMissionId: root.creator_mission_id,
    // The step sent back: the dependency gate lets this round through it.
    parentTaskId: sentBack.id,
  });
  dbApi.setTaskVerificationMeta(reviewId, iteration, root.id);
  console.log(`[verification] ${sentBack.type} ${sentBack.id} sent back → review ${reviewId} (iter ${iteration})`);
  const created = dbApi.getTask(reviewId);
  if (created) warnSandboxCascadeAhead(created);
  return reviewId;
}

/**
 * Catch-up window. An indispensable bound: before this net existed, branches
 * were merged by hand with no `merge` task tied to their review. With no age
 * limit, reconcile would take them for broken chains and spawn merges on
 * already integrated branches. A genuinely broken chain shows up in minutes,
 * not in days.
 */
const RECONCILE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * Safety net: catches broken review→merge chains.
 *
 * `handleReviewDone` only runs on the `task_done` event, and that event is
 * volatile — it is lost if the review turns DONE while no listener is
 * registered (orchestrator restarted mid-flight, write performed by another
 * process), or if the chain fails along the way. When it is lost, the work is
 * approved but NEVER integrated, and nothing flags it: every task shows DONE.
 * Lived through on 2026-08-04 on the vault API task (review iter:2 verdict
 * `pass`, a two-commit branch never merged, found by hand).
 *
 * Rather than guessing which cause applies, we periodically rebuild the
 * expected state: every DONE review with a `pass` verdict, attached to a
 * verification chain, must have a child merge task. `spawnMergeTask` is
 * idempotent (the `hasChildTask` guard), so running over it again creates no
 * duplicate.
 *
 * Scheduled by `reconcile.ts`, which carries all of the system's invariants.
 */
export async function reconcileMissingMerges(): Promise<void> {
  const cutoff = Date.now() - RECONCILE_MAX_AGE_MS;
  for (const task of dbApi.listTasks()) {
    if (task.type !== 'review' || task.status !== 'DONE') continue;
    if (task.updated_at < cutoff) continue;
    if (!task.verification_root_id) continue;
    if (parseReviewVerdict(task.done_comment).verdict !== 'pass') continue;
    // Only a built-in chain whose definition merges after a passing review.
    const chain = builtinChainOf(task);
    if (!chain) continue;
    if (!spawnsNext(nextStep(definitionOf(chain, task.pipeline), { taskType: 'review', outcome: 'pass', iteration: task.iteration }), 'merge')) continue;
    if (hasChildTask(task.id, 'merge')) continue;
    // We do not start a further iteration here: if the root has already moved
    // on (code iter N+1), the chain is living its life and this review is a
    // legitimate dead end.
    if (findIterationChild(task, task.verification_root_id)) continue;

    console.warn(`[verification] reconcile: review ${task.id} pass with no merge → catch-up creation`);
    try {
      await spawnMergeTask(task);
    } catch (err) {
      console.error(`[verification] reconcile: failed on ${task.id}: ${(err as Error).message}`);
    }
  }
}

/**
 * Safety net: catches broken code→review chains.
 *
 * Symmetric to `reconcileMissingMerges`, and added for the same reason one
 * notch higher in the chain: nothing was watching UPSTREAM. A closed `code`
 * task whose review had never started (chain killed in flight between the
 * closure and the review's creation) fell off the radar with no signal at all —
 * and the wake loop assumed that "full pipeline ⇒ the review follows" and did
 * not wake the pilot. Result: work finished, never reviewed, never integrated,
 * and a Kanban that simply looks empty.
 *
 * The invariant: every DONE `code` task on a `full` pipeline, with a non-empty
 * diff, has a child review task. `handleCodeDone` already carries every guard
 * (existing child review, live review elsewhere on the chain, empty diff,
 * project not found) and is therefore idempotent: replaying it on a healthy
 * system creates nothing.
 *
 * Scheduled by `reconcile.ts`, which carries all of the system's invariants.
 */
export async function reconcileMissingReviews(): Promise<void> {
  const cutoff = Date.now() - RECONCILE_MAX_AGE_MS;
  for (const task of dbApi.listTasks('DONE')) {
    if (task.type !== 'code') continue;
    if (task.updated_at < cutoff) continue;
    // Only a built-in chain whose definition reviews the code step.
    const chain = builtinChainOf(task);
    if (!chain) continue;
    if (!spawnsNext(nextStep(definitionOf(chain, task.pipeline), { taskType: 'code', outcome: 'pass', iteration: task.iteration }), 'review')) continue;
    if (hasChildTask(task.id, 'review')) continue;
    // Already integrated by its coder (merge by reference into a series
    // branch): `handleCodeDone` skips it by design, so selecting it only
    // replayed the same no-op catch-up every 120 s for the whole 6 h window
    // (TODO #1215: task 1e9dbabe, 60 passes in 2 h). The sha is terminal for
    // this invariant: a merged branch is never reviewed afterwards.
    if (task.merged_commit_sha) continue;
    console.warn(`[verification] reconcile: code ${task.id} DONE with no review → catch-up`);
    try {
      // Go back through the nominal path: same guards, same logs, no duplicated
      // logic that could drift from the live version.
      await handleCodeDone(task, chain);
    } catch (err) {
      console.error(`[verification] reconcile: failed on ${task.id}: ${(err as Error).message}`);
    }
  }
}

/**
 * Safety net: catches `changes_requested` reviews that produced no iteration.
 *
 * Symmetric to `reconcileMissingMerges` / `reconcileMissingReviews` for the
 * third exit of the chain. A review closed `changes_requested` whose chain was
 * marked CHAIN_DONE without creating iteration N+1 (2026-10-12, review
 * da2cae59: a series task depending on the review was taken for the repair)
 * left the series frozen — the dispatcher only logged "waiting for the repair
 * iteration" — and `reconcileUnchainedTasks` could not see it, the chain being
 * DONE. Invariant: every DONE review with a `changes_requested` verdict on a
 * verification chain has an iteration N+1 on that chain.
 *
 * Bounds:
 *   - iteration cap respected: a review that would ask for iteration
 *     MAX+1 is left to the nominal path (explicit BLOCKED of the root). Replaying
 *     it here every 120 s would fight a human who unblocked the root;
 *   - a missing or BLOCKED root is skipped (chain abandoned by hand, or already
 *     escalated), otherwise the same failure would repeat on every pass;
 *   - 6 h window, like the other two.
 *
 * Goes back through `handleReviewDone`: same guards, same logs, no duplicated
 * logic. Idempotent: `findIterationChild` finds the iteration it created.
 *
 * Registered by the `kanban-code` plugin next to its siblings.
 */
export async function reconcileMissingChangesRequested(): Promise<void> {
  const cutoff = Date.now() - RECONCILE_MAX_AGE_MS;
  for (const task of dbApi.listTasks('DONE')) {
    if (task.type !== 'review') continue;
    if (task.updated_at < cutoff) continue;
    if (!task.verification_root_id) continue;
    if (parseReviewVerdict(task.done_comment).verdict !== 'changes_requested') continue;
    // Only a built-in chain. The evaluator answers both former filters: a
    // chain with no repair loop, and a review whose loop is at its bound
    // (left to the nominal path).
    const chain = builtinChainOf(task);
    if (!chain) continue;
    if (!spawnsNext(nextStep(definitionOf(chain, task.pipeline), { taskType: 'review', outcome: 'fail', iteration: task.iteration }), 'code')) continue;
    const root = dbApi.getTask(task.verification_root_id);
    if (!root || root.status === 'BLOCKED') continue;
    if (findIterationChild(task, task.verification_root_id)) continue;

    console.warn(`[verification] reconcile: review ${task.id} changes_requested with no iteration → catch-up`);
    try {
      await handleReviewDone(task, chain);
    } catch (err) {
      console.error(`[verification] reconcile: failed on ${task.id}: ${(err as Error).message}`);
    }
  }
}

/**
 * Safety net of the chains that follow a user pipeline: the next step the
 * definition names is missing.
 *
 * The three rules above are hard-coded recoveries of the built-in chain and
 * leave user chains alone (`builtinChainOf`). This one is their generic
 * counterpart, driven by the evaluator: for a finished step of a user chain,
 * `nextStep` says which step comes next; when the daemon creates that step
 * (`spawned`) and it does not exist, the nominal path is replayed, with every
 * guard it carries (no changes, already merged, a live review, an iteration
 * already there). The doc is not this rule's: `doc-task.ts` creates it when
 * the chain ends.
 *
 * Same bounds as the built-in rules:
 *   - the evaluator's own: an unreadable output, or a loop at its
 *     `maxIterations`, waits for a person (`waiting`) and is never replayed;
 *   - a missing or BLOCKED root is skipped (chain abandoned by hand, or
 *     already escalated);
 *   - 6 h window.
 *
 * Idempotent: each replayed path finds the step it created.
 */
export async function reconcileMissingUserSteps(): Promise<void> {
  const cutoff = Date.now() - RECONCILE_MAX_AGE_MS;
  for (const task of dbApi.listTasks('DONE')) {
    if (task.type !== 'code' && task.type !== 'review') continue;
    if (task.updated_at < cutoff) continue;
    const chain = dbApi.chainDefinitionOf(task);
    if (chain.source !== 'frozen' || chain.definition.builtin || !chain.rootId) continue;
    const outcome = stepOutcome(task.type, task);
    if (outcome === 'unreadable') continue;
    // A step waiting for a person, or one a person sent back (its iteration
    // is created by the decision itself, `chain-approval-flow.ts`), is never
    // replayed here: the evaluator answers `waiting`, or the next step is
    // not a pass of this step.
    const approval = approvalStateOf(task);
    if (approval === 'changes_requested') continue;
    const next = nextStep(chain.definition, { taskType: task.type, outcome, iteration: task.iteration, approval });
    if (next.kind !== 'spawned' || next.step.kind === 'doc') continue;
    const root = dbApi.getTask(chain.rootId);
    if (!root || root.status === 'BLOCKED') continue;
    // A review outside its chain's labels (created by hand) is not one of the
    // steps the daemon chains.
    if (task.type === 'review' && !task.verification_root_id) continue;
    const kind = next.step.kind;
    if (kind === 'review' || kind === 'merge') {
      if (hasChildTask(task.id, kind)) continue;
      if (task.type === 'code' && task.merged_commit_sha) continue;
    }
    if (task.type === 'review' && task.verification_root_id && findIterationChild(task, task.verification_root_id)) continue;
    console.warn(`[verification] reconcile: ${task.type} ${task.id} of pipeline ${chain.definition.id} has no ${kind} step → catch-up`);
    try {
      await runVerificationChain(task, chain);
    } catch (err) {
      console.error(`[verification] reconcile: failed on ${task.id}: ${(err as Error).message}`);
    }
  }
}

/**
 * Verification chain for a freshly closed task: `code` → review, `review` →
 * merge or next iteration. Called by `task-chain.ts` on closure (the
 * `task_done` event), once per task execution (the `chain_ran` guard). Other
 * types are ignored.
 *
 * Awaitable: the caller must be able to wait for the follow-up task to be
 * created before evaluating terminality (doc) or group completion — otherwise
 * it would observe a state where the follow-up does not exist yet (see
 * task-chain.ts).
 */
export async function runVerificationChain(task: TaskRow, chain?: ChainDefinition): Promise<void> {
  if (task.status !== 'DONE') return;
  if (task.type === 'code') return handleCodeDone(task, chain);
  if (task.type === 'review') return handleReviewDone(task, chain);
}

/** The repair loop's bound in the default pipeline (`full`), read from its
 *  review step; a chain reads its own definition's. */
export const VERIFICATION_MAX_ITERATIONS: number = maxIterationsOf(definitionFor(DEFAULT_PIPELINE), 'review') ?? 3;
