/**
 * The pipeline side of the series planner (`series-plan-form.tsx`): where the
 * job runs, which Kanban pipeline its parts follow (for the whole series, then
 * per group), the roles the card shows for it and the models its steps
 * already set.
 *
 * Pure on purpose: the card and its tests share these rules. They mirror
 * `orchestrator/src/series-plan.ts` (`planRoles`, `planGroupRoles`,
 * `partPipeline`), which judges the answer again: a drift shows as a refused
 * plan, never as a plan the person did not see.
 */
import type { ModelPick } from '@/components/model-picker';
import type {
  SeriesPlanGroupRole, SeriesPlanMode, SeriesPlanRole,
} from '@/components/series-plan-form';
import type { KanbanPipelineView, PipelineStepKind, PipelineStepView } from '@/plugins-client/kanban/pipeline-types';

/** Where the work runs: the three choices at the top of the card. */
export type PlanWhere = 'here' | 'new' | 'kanban';

export const BUILTIN_PLAN_PIPELINES = ['full', 'code-self', 'code-group'] as const;
export type BuiltinPlanPipeline = (typeof BUILTIN_PLAN_PIPELINES)[number];
export const DEFAULT_PLAN_PIPELINE: BuiltinPlanPipeline = 'full';

export function isBuiltinPlanPipeline(id: string | undefined | null): id is BuiltinPlanPipeline {
  return (BUILTIN_PLAN_PIPELINES as readonly string[]).includes(id ?? '');
}

/** The roles each mode shows: the daemon's `ROLES_BY_MODE`, to the role. */
export const ROLES_BY_MODE: Readonly<Record<SeriesPlanMode, readonly SeriesPlanRole[]>> = {
  'sequential-here': ['orchestrator'],
  'sequential-new-mission': ['orchestrator', 'mission'],
  'kanban-full': ['orchestrator', 'code', 'review', 'merge', 'doc'],
  'kanban-code-self': ['orchestrator', 'code', 'doc'],
  'kanban-code-group': ['orchestrator', 'code', 'merge', 'doc'],
};

const GROUP_ROLES: readonly SeriesPlanGroupRole[] = ['code', 'review', 'merge', 'doc'];

function isGroupRole(role: SeriesPlanRole): role is SeriesPlanGroupRole {
  return (GROUP_ROLES as readonly string[]).includes(role);
}

/** The mode an answer sends for a place and a series pipeline: a pipeline of
 *  the person's own runs a whole chain, so it rides on `kanban-full`. */
export function planMode(where: PlanWhere, pipeline: string): SeriesPlanMode {
  if (where === 'here') return 'sequential-here';
  if (where === 'new') return 'sequential-new-mission';
  if (pipeline === 'code-self') return 'kanban-code-self';
  if (pipeline === 'code-group') return 'kanban-code-group';
  return 'kanban-full';
}

/** The place and the built-in pipeline a mode stands for (a draft, a mode
 *  read back). */
export function whereOfMode(mode: SeriesPlanMode): { where: PlanWhere; pipeline: BuiltinPlanPipeline } {
  switch (mode) {
    case 'sequential-here': return { where: 'here', pipeline: DEFAULT_PLAN_PIPELINE };
    case 'sequential-new-mission': return { where: 'new', pipeline: DEFAULT_PLAN_PIPELINE };
    case 'kanban-code-self': return { where: 'kanban', pipeline: 'code-self' };
    case 'kanban-code-group': return { where: 'kanban', pipeline: 'code-group' };
    default: return { where: 'kanban', pipeline: 'full' };
  }
}

/** The steps the built-ins run, for when the daemon's list could not be read:
 *  the card still draws their chain and their roles. */
const BUILTIN_CHAINS: Record<BuiltinPlanPipeline, { part: PipelineStepKind[]; job: PipelineStepKind[] }> = {
  full: { part: ['code', 'review', 'merge', 'doc'], job: [] },
  'code-self': { part: ['code'], job: [] },
  'code-group': { part: ['code'], job: ['merge'] },
};

/** One entry of the card's pipeline list. */
export type PlanPipelineOption = {
  id: string;
  /** The stored name; a built-in's is translated by the card. */
  name: string;
  builtin: boolean;
  /** Empty for a built-in the daemon's list did not give. */
  steps: PipelineStepView[];
};

/**
 * The card's list: the built-ins first (always, even when the daemon's list
 * could not be read), then the person's own pipelines by name.
 */
export function planPipelineOptions(listed: readonly KanbanPipelineView[]): PlanPipelineOption[] {
  const builtin = BUILTIN_PLAN_PIPELINES.map((id) => {
    const found = listed.find((p) => p.id === id && p.builtin);
    return { id, name: found?.name ?? id, builtin: true, steps: found?.steps ?? [] };
  });
  const mine = listed
    .filter((p) => !p.builtin)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((p) => ({ id: p.id, name: p.name, builtin: false, steps: p.steps }));
  return [...builtin, ...mine];
}

/** A step of the chain as the card draws it: its kind, and the bound of the
 *  loop back when its `fail` returns to an earlier step. */
export type PlanChainStep = { kind: PipelineStepKind; loopMax: number | null };

/** The chain of one part, then the steps run once per job. */
export function planChain(option: PlanPipelineOption): { part: PlanChainStep[]; job: PlanChainStep[] } {
  if (option.steps.length === 0) {
    const chain = isBuiltinPlanPipeline(option.id) ? BUILTIN_CHAINS[option.id] : { part: [], job: [] };
    return {
      part: chain.part.map((kind) => ({ kind, loopMax: kind === 'review' ? 3 : null })),
      job: chain.job.map((kind) => ({ kind, loopMax: null })),
    };
  }
  const index = new Map(option.steps.map((s, i) => [s.id, i]));
  const at = (step: PipelineStepView, i: number): PlanChainStep => {
    const back = step.on.fail !== undefined && (index.get(step.on.fail) ?? i) < i;
    return { kind: step.kind, loopMax: back ? step.maxIterations : null };
  };
  return {
    part: option.steps.flatMap((s, i) => (s.scope === 'part' ? [at(s, i)] : [])),
    job: option.steps.flatMap((s, i) => (s.scope === 'job' ? [at(s, i)] : [])),
  };
}

/** The group roles a pipeline's steps run, in the card's order. */
function stepRoles(option: PlanPipelineOption): SeriesPlanGroupRole[] {
  const chain = planChain(option);
  const kinds = new Set([...chain.part, ...chain.job].map((s) => s.kind));
  return GROUP_ROLES.filter((role) => kinds.has(role));
}

/**
 * The roles of the general rows: the mode's table for a sequential job or a
 * built-in (the rows it always had), the pilot then the agent steps for a
 * pipeline of the person's own.
 */
export function planRoles(where: PlanWhere, pipeline: PlanPipelineOption): readonly SeriesPlanRole[] {
  const mode = planMode(where, pipeline.id);
  if (where !== 'kanban' || pipeline.builtin) return ROLES_BY_MODE[mode];
  return ['orchestrator', ...stepRoles(pipeline)];
}

/** The roles a group sets: those of its own pipeline, else the series ones. */
export function planGroupRoles(
  where: PlanWhere, series: PlanPipelineOption, group: PlanPipelineOption | null,
): SeriesPlanGroupRole[] {
  if (where !== 'kanban') return [];
  if (!group) return planRoles(where, series).filter(isGroupRole);
  if (group.builtin) return ROLES_BY_MODE[planMode('kanban', group.id)].filter(isGroupRole);
  return stepRoles(group);
}

/** May a group follow another pipeline than the series one? Only where each
 *  part is a chain of its own: never under `code-group`, whose grouped merge
 *  gathers the whole job, nor outside the Kanban. */
export function groupPipelinesAllowed(where: PlanWhere, series: PlanPipelineOption): boolean {
  return where === 'kanban' && series.id !== 'code-group';
}

/** The pipelines a group may pick: every one but `code-group`. */
export function groupPipelineChoices(options: readonly PlanPipelineOption[]): PlanPipelineOption[] {
  return options.filter((o) => o.id !== 'code-group');
}

/** The models a pipeline's step sets for a role, as the card's cells hold
 *  them. A model without its backend rides on the backend that runs the step
 *  (`fallbackBackend`), so it is drawn with it; `none` sets no fallback. */
export function stepModels(
  option: PlanPipelineOption | null, role: SeriesPlanRole, fallbackBackend?: string,
): { main?: ModelPick; fallback?: ModelPick } {
  const step = option?.steps.find((s) => s.kind === role);
  if (!step) return {};
  const out: { main?: ModelPick; fallback?: ModelPick } = {};
  const backend = step.backend ?? fallbackBackend;
  if (step.model && backend) out.main = { backend, model: step.model };
  if (step.fallbackBackend && step.fallbackBackend !== 'none' && step.fallbackModel) {
    out.fallback = { backend: step.fallbackBackend, model: step.fallbackModel };
  }
  return out;
}

/** A pipeline named by a draft (or a plan) that the list no longer has:
 *  the series falls back to `full`, a group to the series pipeline, and the
 *  card says so. Nothing is judged before the list is read. */
export function resolvePlanPipeline(
  id: string | undefined, options: readonly PlanPipelineOption[], loaded: boolean,
): { option: PlanPipelineOption | null; missing: string | null } {
  if (id === undefined) return { option: null, missing: null };
  const found = options.find((o) => o.id === id);
  if (found) return { option: found, missing: null };
  if (!loaded) return { option: { id, name: id, builtin: false, steps: [] }, missing: null };
  return { option: null, missing: id };
}

/** The pipeline fields of the answer: none for a built-in series pipeline (its
 *  mode says it, and the answer stays the one it always was), and a group's
 *  only when it differs from the series one and the mode allows it. */
export function answerPipelines(
  where: PlanWhere,
  series: PlanPipelineOption,
  groups: Readonly<Record<string, PlanPipelineOption | null>>,
): { pipeline?: string; groups: Record<string, string> } {
  if (where !== 'kanban') return { groups: {} };
  const out: { pipeline?: string; groups: Record<string, string> } = { groups: {} };
  if (!series.builtin) out.pipeline = series.id;
  if (!groupPipelinesAllowed(where, series)) return out;
  for (const [name, group] of Object.entries(groups)) {
    if (group && group.id !== series.id && group.id !== 'code-group') out.groups[name] = group.id;
  }
  return out;
}
