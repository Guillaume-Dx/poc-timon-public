/**
 * What the pipeline editor draws, read from a definition and nothing else:
 * the stack of the steps run once per part, the steps run once per job below
 * it, and the arrows of the transitions. Pure, so the layout of the three
 * built-ins is tested without a DOM.
 */
import type { KanbanPipelineView, PipelineStepKind, PipelineStepProof, PipelineStepView } from './pipeline-types';
import { STEP_KIND_BEHAVIOURS } from './pipeline-types';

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
 * One arrow of the canvas. Only the path is drawn: `pass` (green, forward),
 * `loop` (dashed red, a `fail` back to an earlier step, with its bound) and
 * `timeout` (forward, muted). `adjacent`: a forward arrow to the very next
 * card of the stack, drawn as a short connector between the two cards; any
 * other arrow is drawn as an arc beside the column.
 */
export type CanvasArrow = {
  from: string;
  to: string;
  kind: 'pass' | 'loop' | 'timeout';
  adjacent: boolean;
  /** The bound of a loop (`maxIterations` of the step it leaves). */
  max?: number;
};

export function canvasArrows(pipeline: Pick<KanbanPipelineView, 'steps'>): CanvasArrow[] {
  const { stack } = canvasLayout(pipeline);
  const index = new Map(stack.map((s, i) => [s.id, i]));
  const arrows: CanvasArrow[] = [];
  stack.forEach((step, i) => {
    const forward = (to: string | undefined, kind: 'pass' | 'timeout') => {
      if (!to || !index.has(to)) return;
      arrows.push({ from: step.id, to, kind, adjacent: kind === 'pass' && index.get(to) === i + 1 });
    };
    forward(step.on.pass, 'pass');
    const back = step.on.fail;
    if (back && index.has(back)) {
      const target = index.get(back)!;
      // Only a `fail` may go back (the schema refuses any other backward
      // transition); a forward `fail` is still a path, drawn like a timeout.
      if (target < i) arrows.push({ from: step.id, to: back, kind: 'loop', adjacent: false, max: step.maxIterations });
      else arrows.push({ from: step.id, to: back, kind: 'timeout', adjacent: false });
    }
    forward(step.on.timeout, 'timeout');
  });
  return arrows;
}

/** The step a pass leads to, or null at the end of the chain. */
export function passTarget(pipeline: Pick<KanbanPipelineView, 'steps'>, step: PipelineStepView): PipelineStepView | null {
  return step.on.pass ? pipeline.steps.find((s) => s.id === step.on.pass) ?? null : null;
}

/** The built-in behaviours of a step, as ids of `STEP_KIND_BEHAVIOURS`, plus
 *  the wait of a step run once per job. Read-only, from the daemon's code. */
export function stepBehaviours(step: PipelineStepView): string[] {
  const own = [...(STEP_KIND_BEHAVIOURS[step.kind] ?? [])];
  return step.scope === 'job' ? ['waits_for_every_part', ...own] : own;
}

/** A proof in plain words: the dictionary key and its arguments. */
export function proofText(proof: PipelineStepProof): { key: string; vars: Record<string, string> } {
  return proof.id === 'review_verdict'
    ? { key: 'kanbanPipelines.proof.review_verdict', vars: { field: proof.field, value: proof.equals } }
    : { key: 'kanbanPipelines.proof.merged_sha', vars: { field: proof.field } };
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
