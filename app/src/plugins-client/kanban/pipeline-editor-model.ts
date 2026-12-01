/**
 * What the pipeline editor draws, read from a definition and nothing else:
 * the stack of the steps run once per part, the steps run once per job below
 * it, and the arrows of the transitions. Pure, so the layout of the three
 * built-ins is tested without a DOM.
 */
import type { KanbanPipelineView, PipelineStepKind, PipelineStepProof, PipelineStepView } from './pipeline-types';
import { isDaemonRunKind, isPluginStepKind, STEP_KIND_BEHAVIOURS } from './pipeline-types';

/**
 * The canvas, top to bottom. The chain of one part is drawn once, as a stack
 * ("× N parts, in parallel"); a step run once per job (the grouped merge of
 * `code-group`, created by the pilot) waits for every part, so it sits below
 * the stack, outside it.
 */
export type CanvasLayout = { stack: PipelineStepView[]; job: PipelineStepView[] };

export function canvasLayout(pipeline: Pick<KanbanPipelineView, 'steps'>): CanvasLayout {
  return {
    stack: pipeline.steps.filter((s) => s.scope === 'part'),
    job: pipeline.steps.filter((s) => s.scope === 'job'),
  };
}

/**
 * One arrow of the canvas, one per transition of a step, so each keeps the
 * outcome it stands for: `pass` (green, forward), `fail` (a forward failure
 * path, red), `loop` (a `fail` back to an earlier step: dashed red, with its
 * bound, since `maxIterations` only bounds a backward edge) and `timeout`
 * (forward, muted). `adjacent`: a pass to the very next card of the stack,
 * drawn as a short connector between the two cards; any other arrow is drawn
 * as an arc beside the column.
 */
export type CanvasArrowKind = 'pass' | 'fail' | 'loop' | 'timeout';

export type CanvasArrow = {
  from: string;
  to: string;
  kind: CanvasArrowKind;
  adjacent: boolean;
  /** The bound of a loop (`maxIterations` of the step it leaves). */
  max?: number;
  /** Set when the definition declares the transition but the daemon does not
   *  run it (see `transitionRuns`): the canvas draws it as declared only. */
  declared?: true;
};

export function canvasArrows(pipeline: Pick<KanbanPipelineView, 'steps'>): CanvasArrow[] {
  const { stack } = canvasLayout(pipeline);
  const index = new Map(stack.map((s, i) => [s.id, i]));
  const arrows: CanvasArrow[] = [];
  stack.forEach((step, i) => {
    const pass = step.on.pass;
    if (pass && index.has(pass)) arrows.push({ from: step.id, to: pass, kind: 'pass', adjacent: index.get(pass) === i + 1 });
    const fail = step.on.fail;
    if (fail && index.has(fail)) {
      // Only a `fail` may go back (the schema refuses any other backward
      // transition), and only going back counts against `maxIterations`.
      const arrow: CanvasArrow = failGoesBack(pipeline, step)
        ? { from: step.id, to: fail, kind: 'loop', adjacent: false, max: step.maxIterations }
        : { from: step.id, to: fail, kind: 'fail', adjacent: false };
      arrows.push(transitionRuns(pipeline, step, 'fail') ? arrow : { ...arrow, declared: true });
    }
    const timeout = step.on.timeout;
    if (timeout && index.has(timeout)) arrows.push({ from: step.id, to: timeout, kind: 'timeout', adjacent: false, declared: true });
  });
  return arrows;
}

/**
 * Does the step's `fail` lead back to an earlier step? Then it is the loop the
 * daemon bounds by `maxIterations`; a forward `fail` is a plain path, with no
 * round count (`nextStep` in `pipeline-evaluator.ts`).
 */
export function failGoesBack(pipeline: Pick<KanbanPipelineView, 'steps'>, step: PipelineStepView): boolean {
  const target = step.on.fail;
  if (!target) return false;
  const to = pipeline.steps.findIndex((s) => s.id === target);
  return to >= 0 && to < pipeline.steps.indexOf(step);
}

/**
 * Does the daemon run this declared transition of the step? A definition may
 * declare more than the daemon executes today; the editor draws what is
 * declared and says what is not run. As `verification-loop.ts` reads it:
 *  - `pass`: run (the next step is created, within the kinds' own rules);
 *  - `fail`: only a review fails, and its readable `changes_requested`
 *    verdict only ever creates a code step (the repair loop); a step a
 *    person approves fails too when they request changes, into a code step
 *    or a new review; a `fail` to any other step is skipped and the chain
 *    stops there;
 *  - `timeout`: nothing in the daemon reads it yet.
 */
export function transitionRuns(
  pipeline: Pick<KanbanPipelineView, 'steps'>,
  step: PipelineStepView,
  outcome: 'pass' | 'fail' | 'timeout',
): boolean {
  const target = step.on[outcome];
  if (!target) return false;
  if (outcome === 'pass') return true;
  if (outcome === 'timeout') return false;
  const kind = pipeline.steps.find((s) => s.id === target)?.kind;
  if (hasApproval(step)) return kind === 'code' || kind === 'review';
  return step.kind === 'review' && kind === 'code';
}

/** Does a person approve the step once its other proofs pass? */
export function hasApproval(step: Pick<PipelineStepView, 'proof'>): boolean {
  return step.proof.some((p) => p.id === 'approved_by_human');
}

/**
 * What the daemon does when the person approving the step requests changes:
 *  - `loop`: back to the code or review step its `fail` names, bounded by
 *    `maxIterations`;
 *  - `forward`: on to a code or review step placed after it;
 *  - `waits`: no `fail` into one of them: the chain waits, and its pilot is told.
 */
export type ApprovalOtherwise = 'loop' | 'forward' | 'waits';

export function approvalOtherwise(pipeline: Pick<KanbanPipelineView, 'steps'>, step: PipelineStepView): ApprovalOtherwise {
  const target = step.on.fail ? pipeline.steps.find((s) => s.id === step.on.fail) : undefined;
  if (target?.kind !== 'code' && target?.kind !== 'review') return 'waits';
  return failGoesBack(pipeline, step) ? 'loop' : 'forward';
}

/**
 * What the daemon does when the step's proof is not met:
 *  - `loop`: a review sent back to its code step, bounded by `maxIterations`;
 *  - `forward`: a review whose `fail` creates a code step placed after it;
 *  - `end`: a review whose `changes_requested` verdict has no `fail`: the
 *    chain stops after it, nothing is blocked;
 *  - `declared`: the same stop, but the definition declares a `fail` the
 *    daemon does not run (see `transitionRuns`);
 *  - `block`: any other kind (a merge without a real sha is refused or
 *    blocked by its own guard).
 * An unreadable review verdict is apart: the review itself is blocked.
 */
export type ProofOtherwise = 'loop' | 'forward' | 'end' | 'declared' | 'block';

export function proofOtherwise(pipeline: Pick<KanbanPipelineView, 'steps'>, step: PipelineStepView): ProofOtherwise {
  if (step.kind !== 'review') return 'block';
  if (!step.on.fail) return 'end';
  if (!transitionRuns(pipeline, step, 'fail')) return 'declared';
  // A code step placed after the review: created, with no round count.
  return failGoesBack(pipeline, step) ? 'loop' : 'forward';
}

/** The step a pass leads to, or null at the end of the chain. */
export function passTarget(pipeline: Pick<KanbanPipelineView, 'steps'>, step: PipelineStepView): PipelineStepView | null {
  return step.on.pass ? pipeline.steps.find((s) => s.id === step.on.pass) ?? null : null;
}

/** The built-in behaviours of a step, as ids of `STEP_KIND_BEHAVIOURS`, plus
 *  the wait of a step run once per job. Read-only, from the daemon's code. */
export function stepBehaviours(step: PipelineStepView): string[] {
  // A plugin's kind has the plugin step's behaviour, kept in the daemon too.
  if (isPluginStepKind(step.kind)) return ['plugin_runs_once_parts_complete', 'plugin_holds_dependents'];
  const own = [...(STEP_KIND_BEHAVIOURS[step.kind] ?? [])];
  // A wait step follows the pull request, not the parts.
  return step.scope === 'job' && !isDaemonRunKind(step.kind) ? ['waits_for_every_part', ...own] : own;
}

/** A proof in plain words: the dictionary key and its arguments. */
export function proofText(proof: PipelineStepProof): { key: string; vars: Record<string, string> } {
  switch (proof.id) {
    case 'review_verdict': return { key: 'kanbanPipelines.proof.review_verdict', vars: { field: proof.field, value: proof.equals } };
    case 'merged_sha': return { key: 'kanbanPipelines.proof.merged_sha', vars: { field: proof.field } };
    case 'approved_by_human': return { key: 'kanbanPipelines.proof.approved_by_human', vars: {} };
    case 'checks_green': return { key: 'kanbanPipelines.proof.checks_green', vars: {} };
    case 'pr_merged': return { key: 'kanbanPipelines.proof.pr_merged', vars: {} };
    default: return { key: 'kanbanPipelines.proof.plugin', vars: { proof: proof.id, field: proof.field } };
  }
}

/**
 * What the "Leaves when" band of a step says: its proofs in plain words, and
 * for a GitHub step the exit its kind has whatever it names (the pull request
 * opened, its checks green, approved on the forge, merged), once.
 */
export function leavesWhen(step: PipelineStepView): { key: string; vars: Record<string, string> }[] {
  const lines = step.proof.map(proofText);
  const own: Partial<Record<PipelineStepKind, string>> = {
    open_pr: 'kanbanPipelines.proof.pr_opened',
    wait_checks: 'kanbanPipelines.proof.checks_green',
    wait_remote_review: 'kanbanPipelines.proof.remote_review_approved',
    wait_remote_merge: 'kanbanPipelines.proof.pr_merged',
  };
  const key = own[step.kind];
  if (key && !lines.some((l) => l.key === key)) lines.push({ key, vars: {} });
  return lines;
}

/** The steps' chain in words for the list: `code → review → merge → doc`,
 *  the steps run once per job after a `+`. */
export function chainSummary(pipeline: Pick<KanbanPipelineView, 'steps'>): { part: PipelineStepKind[]; job: PipelineStepKind[] } {
  const { stack, job } = canvasLayout(pipeline);
  return { part: stack.map((s) => s.kind), job: job.map((s) => s.kind) };
}

/** Does the step carry its own instructions? (A built-in never does.) */
export function hasOwnInstructions(step: PipelineStepView): boolean {
  return step.instructions.trim().length > 0;
}

/** Built-ins first (in the daemon's order), then the account's pipelines by name. */
export function orderPipelines(pipelines: readonly KanbanPipelineView[]): { builtin: KanbanPipelineView[]; mine: KanbanPipelineView[] } {
  return {
    builtin: pipelines.filter((p) => p.builtin),
    mine: pipelines.filter((p) => !p.builtin).sort((a, b) => a.name.localeCompare(b.name)),
  };
}
