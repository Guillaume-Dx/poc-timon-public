/**
 * Series plan: the TYPED form that replaces the never-ending list of multiple-choice questions.
 * The agent opens it with the MCP tool `kanban_plan` (formerly `ask_series_plan`); the
 * form keeps its `kind: 'series_plan'`, persisted in the events.
 *
 * WHY A TYPED FORM. The "parallel split" (how to run a big
 * job: sequential or Kanban, with which models and which fallbacks) went
 * through four generic questions (`ask_user` at the time) that the agent wrote itself.
 * Two structural defects:
 *   1. the agent LISTED the fallback models from memory — so it offered
 *      non-existent or stale backend/model pairs, which nothing validated;
 *   2. the UI could render nothing better than a pile of radio buttons, because
 *      it only saw free text. Recognising it from the text would have been
 *      worse: the slightest rewording of the preamble would have broken the rendering
 *      silently.
 *
 * Here the agent sends ONLY the job's context (`SeriesPlanForm`). The UI
 * builds the menus from `GET /api/backends/catalog` — a single source, so
 * a model added to a profile appears without a rebuild — and returns a structured
 * `SeriesPlanAnswer`. This module is the shared contract: validation on the
 * way out, validation on the way back, and translation of the plan into CLI commands.
 *
 * The agent APPLIES the plan itself (deliberate choice: the UI collects, it
 * does not run). `seriesPlanCommands()` gives it the exact commands so
 * that this application does not rely on its memory of the flags.
 */

import { isTaskType, type FallbackScope, type TaskType } from './db.js';
import { isBuiltinPipelineId, PIPELINES } from './pipeline-modes.js';
import type {
  SeriesPlanAnswer, SeriesPlanBranch, SeriesPlanFinish, SeriesPlanGroupRole as ContractGroupRole,
  SeriesPlanMode as ContractMode, SeriesPlanRole as ContractRole, SeriesPlanRoleConfig,
} from './plugins/contract/questions.js';
import type { TaskType as ContractTaskType } from './plugins/contract/tasks.js';
import type { Assert, Equals } from './type-equality.js';
export type {
  SeriesPlanAnswer, SeriesPlanBranch, SeriesPlanFinish, SeriesPlanGroupConfig, SeriesPlanRoleConfig,
} from './plugins/contract/questions.js';

/** An execution mode = a tile of the grid, on the UI side. */
export const SERIES_PLAN_MODES = [
  /** Everything in the current mission. No task, no spawn. */
  'sequential-here',
  /** 1→1 handoff to a new mission (blank context), the current one
   *  staying on standby for the final synthesis. */
  'sequential-new-mission',
  /** N tasks code en worktrees → review → merge. */
  'kanban-full',
  /** N code tasks, each merging its own branch. */
  'kanban-code-self',
  /** N code tasks + a final merge task that consolidates the group. */
  'kanban-code-group',
] as const;
export type SeriesPlanMode = (typeof SERIES_PLAN_MODES)[number];
/** The public contract spells the modes out; compilation fails if they part. */
type _SeriesPlanModesMatchContract = Assert<Equals<SeriesPlanMode, ContractMode>>;

/**
 * Role configurable in the form.
 *
 * `mission` is not a `TaskType`: it is the new mission of the
 * `sequential-new-mission` mode. Its fallback is nevertheless set on the
 * `orchestrator` scope — it drives its own job. The main model of the
 * roles that ARE task types is set for the series (`timon series role
 * set`), never in `roles.json`.
 *
 * `research` and `chore` are never a row of a built-in: they only show when a
 * step of a pipeline of the person's own runs on that project role.
 */
export const SERIES_PLAN_ROLES = ['orchestrator', 'mission', 'code', 'review', 'merge', 'doc', 'research', 'chore'] as const;
export type SeriesPlanRole = (typeof SERIES_PLAN_ROLES)[number];
type _SeriesPlanRolesMatchContract = Assert<Equals<SeriesPlanRole, ContractRole>>;

/** "role: model ▾ | fallback ▾" lines to display, per mode. The UI derives its
 *  rendering from it; the validator uses it to refuse an off-topic role (a
 *  reviewer configured on a pipeline without review = a dead setting). */
export const ROLES_BY_MODE: Readonly<Record<SeriesPlanMode, readonly SeriesPlanRole[]>> = Object.freeze({
  'sequential-here': ['orchestrator'],
  'sequential-new-mission': ['orchestrator', 'mission'],
  'kanban-full': ['orchestrator', 'code', 'review', 'merge', 'doc'],
  'kanban-code-self': ['orchestrator', 'code', 'doc'],
  // The grouped merge keeps a final `merge` task: the line must stay.
  'kanban-code-group': ['orchestrator', 'code', 'merge', 'doc'],
});

/** Matching `tasks.pipeline` value, or `null` for the sequential modes
 *  (no task created). */
export const PIPELINE_BY_MODE: Readonly<Record<SeriesPlanMode, string | null>> = Object.freeze({
  'sequential-here': null,
  'sequential-new-mission': null,
  'kanban-full': 'full',
  'kanban-code-self': 'code-self',
  'kanban-code-group': 'code-group',
});

/** Roles a GROUP of slices can set: those that are task types, the project
 *  roles a step may run on (`stepRoleOf`). `orchestrator` and `mission` drive
 *  the whole series — a model per group makes no sense for them, they stay
 *  global. */
export const SERIES_PLAN_GROUP_ROLES = ['code', 'review', 'merge', 'doc', 'research', 'chore'] as const;
export type SeriesPlanGroupRole = (typeof SERIES_PLAN_GROUP_ROLES)[number];
type _SeriesPlanGroupRolesMatchContract = Assert<Equals<SeriesPlanGroupRole, ContractGroupRole>>;
/** Every task type is a group role: the dispatcher reads a series choice by
 *  the role a task runs on, so a role the plan could not set would be a step
 *  whose model the person cannot choose. Stated against the contract's
 *  `TaskType`, which `db.ts` already pins to its own. */
type _GroupRolesAreTaskTypes = Assert<Equals<SeriesPlanGroupRole, ContractTaskType>>;

/** What the plan needs of a pipeline's steps (`pipeline-definition.ts`): its
 *  kind, the project role it declares, whether the daemon chains it, and the
 *  models it sets. `scope` and `createdBy` take the schema's defaults when
 *  absent. */
export type PlanPipelineStep = {
  kind: string;
  role?: string;
  scope?: string;
  createdBy?: string;
  backend?: string;
  model?: string;
  fallbackBackend?: string;
  fallbackModel?: string;
};

/** The steps of a pipeline the asking account sees, or null when it sees none
 *  by that id. The planner passes one that reads the database; without it, a
 *  pipeline of a person's own is taken to run the whole `full` chain, as
 *  before the roles followed its steps. */
export type PlanPipelineLookup = (id: string) => { steps: readonly PlanPipelineStep[] } | null;

/** The models one step sets, as the planner hands them back. */
export type PlanStepModels = Pick<PlanPipelineStep, 'backend' | 'model' | 'fallbackBackend' | 'fallbackModel'>;

/** One step kind that runs on a role, with the models its step sets. */
export type PlanPipelineRoleStep = { kind: SeriesPlanGroupRole } & PlanStepModels;

/** One project role a pipeline runs on, and the steps (by kind) that run on
 *  it: several steps may share a role, each with its own models. */
export type PlanPipelineRole = { role: SeriesPlanGroupRole; steps: PlanPipelineRoleStep[] };

/**
 * The project roles a pipeline's steps run on, as the dispatcher resolves them
 * (`stepRoleOf`, `taskRoleOf`): the role a step the daemon chains declares
 * when it is a task type, else its kind. The daemon chains the first part step
 * of each kind (`partStepOf`); a task of any other step (once per job, or
 * created by the pilot) runs on the role of its kind and reads no step models.
 * In the form's order, each role with the kinds that run on it.
 */
export function pipelineRoleBindings(steps: readonly PlanPipelineStep[]): PlanPipelineRole[] {
  const byRole = new Map<SeriesPlanGroupRole, PlanPipelineRoleStep[]>();
  for (const step of steps) {
    const kind = step.kind;
    if (!isTaskType(kind)) continue;
    const chained = steps.find((s) => s.kind === kind
      && (s.scope ?? 'part') === 'part' && (s.createdBy ?? 'daemon') === 'daemon') === step;
    const role: SeriesPlanGroupRole = chained && isTaskType(step.role) ? step.role : kind;
    const list = byRole.get(role) ?? [];
    if (list.some((s) => s.kind === kind)) continue;
    const entry: PlanPipelineRoleStep = { kind };
    if (chained) {
      for (const key of ['backend', 'model', 'fallbackBackend', 'fallbackModel'] as const) {
        if (step[key] !== undefined) entry[key] = step[key];
      }
    }
    list.push(entry);
    byRole.set(role, list);
  }
  return SERIES_PLAN_GROUP_ROLES.flatMap((role) => {
    const list = byRole.get(role);
    return list ? [{ role, steps: list }] : [];
  });
}

/** The group roles a pipeline's steps run on, in the form's order. */
export function pipelineGroupRoles(steps: readonly PlanPipelineStep[]): SeriesPlanGroupRole[] {
  return pipelineRoleBindings(steps).map((binding) => binding.role);
}

/** The steps of a pipeline of the person's own, or null for a built-in, an
 *  absent id, or one the lookup does not know: those keep the mode's table. */
function userPipelineSteps(pipeline: string | undefined, lookup?: PlanPipelineLookup): readonly PlanPipelineStep[] | null {
  if (pipeline === undefined || isBuiltinPipelineId(pipeline)) return null;
  return lookup?.(pipeline)?.steps ?? null;
}

/**
 * The roles a plan shows and sets for its general settings: the mode's table
 * for a built-in (to the byte: the built-ins' commands never move), the
 * pilot then the roles its steps run on for a pipeline of a person's own.
 */
export function planRoles(mode: SeriesPlanMode, pipeline: string | undefined, lookup?: PlanPipelineLookup): readonly SeriesPlanRole[] {
  if (!PIPELINE_BY_MODE[mode]) return ROLES_BY_MODE[mode];
  const steps = userPipelineSteps(pipeline, lookup);
  return steps ? ['orchestrator', ...pipelineGroupRoles(steps)] : ROLES_BY_MODE[mode];
}

/** The roles a group sets: those of its own pipeline, else the series ones. */
export function planGroupRoles(
  mode: SeriesPlanMode,
  seriesPipeline: string | undefined,
  groupPipeline: string | undefined,
  lookup?: PlanPipelineLookup,
): SeriesPlanGroupRole[] {
  if (groupPipeline === undefined) return planRoles(mode, seriesPipeline, lookup).filter(isGroupRole);
  if (groupPipeline === 'code-self') return ROLES_BY_MODE['kanban-code-self'].filter(isGroupRole);
  return planRoles('kanban-full', isBuiltinPipelineId(groupPipeline) ? undefined : groupPipeline, lookup).filter(isGroupRole);
}

/**
 * The `series_fallbacks` scopes a role's fallback is set on. A fallback rule
 * is read by task type (`dispatcher.ts`), a model choice by role: for a
 * pipeline of the person's own, a role's fallback goes on the kinds of the
 * steps that run on it (a review step on the `merge` role takes it from scope
 * `review`). A built-in keeps one scope per role, to the byte.
 */
function roleFallbackScopes(role: SeriesPlanRole, steps: readonly PlanPipelineStep[] | null): FallbackScope[] {
  const binding = steps ? pipelineRoleBindings(steps).find((b) => b.role === role) : undefined;
  return binding ? binding.steps.map((s) => s.kind) : [fallbackScopeForRole(role)];
}

/** Each fallback scope a plan writes, and the role whose row writes it: the
 *  last one wins, as the rule written last does. */
function scopeRoles(roles: readonly SeriesPlanRole[], steps: readonly PlanPipelineStep[] | null): Map<FallbackScope, SeriesPlanRole> {
  const map = new Map<FallbackScope, SeriesPlanRole>();
  for (const role of roles) for (const scope of roleFallbackScopes(role, steps)) map.set(scope, role);
  return map;
}

type PlanFallback = Pick<SeriesPlanRoleConfig, 'fallbackBackend' | 'fallbackModel'>;

function fallbackOf(cfg: PlanFallback | undefined): PlanFallback | undefined {
  return cfg?.fallbackBackend ? { fallbackBackend: cfg.fallbackBackend, fallbackModel: cfg.fallbackModel } : undefined;
}

function sameFallback(a: PlanFallback | undefined, b: PlanFallback | undefined): boolean {
  return a?.fallbackBackend === b?.fallbackBackend && (a?.fallbackModel ?? '') === (b?.fallbackModel ?? '');
}

/**
 * The fallbacks a group must set for itself so that what runs is what its
 * card shows. A fallback rule is read by task kind, the card shows a group's
 * rows by role: when the group's pipeline runs a kind on another role than
 * the series pipeline does, the series rule of that kind was written for the
 * wrong role. For each such kind with no fallback of the group's own, the
 * group gets the one its card shows (the series pick of its role, else its
 * step's fallback) as a rule of its own. `unsure`: kinds where the card shows
 * nothing chosen but a series rule of another role would apply, which no rule
 * can undo. A group whose kinds map as the series' gets nothing: it inherits
 * as before, and a built-in plan's commands do not move.
 */
export function groupKindFallbacks(
  seriesRoles: readonly SeriesPlanRole[],
  seriesSteps: readonly PlanPipelineStep[] | null,
  seriesPicks: Partial<Record<SeriesPlanRole, PlanFallback>>,
  groupRoles: readonly SeriesPlanRole[],
  groupSteps: readonly PlanPipelineStep[] | null,
  groupPicks: Partial<Record<SeriesPlanRole, PlanFallback>>,
): { set: { scope: FallbackScope; cfg: PlanFallback }[]; unsure: FallbackScope[] } {
  const seriesKinds = scopeRoles(seriesRoles, seriesSteps);
  const stepFallbacks = new Map<FallbackScope, PlanFallback>();
  for (const binding of groupSteps ? pipelineRoleBindings(groupSteps) : []) {
    for (const step of binding.steps) {
      const fb = fallbackOf(step);
      if (fb) stepFallbacks.set(step.kind, fb);
    }
  }
  const set: { scope: FallbackScope; cfg: PlanFallback }[] = [];
  const unsure: FallbackScope[] = [];
  for (const [scope, role] of scopeRoles(groupRoles, groupSteps)) {
    const seriesRole = seriesKinds.get(scope);
    if (seriesRole === role || fallbackOf(groupPicks[role])) continue;
    const applied = seriesRole ? fallbackOf(seriesPicks[seriesRole]) : undefined;
    const shown = (seriesRoles.includes(role) ? fallbackOf(seriesPicks[role]) : undefined) ?? stepFallbacks.get(scope);
    if (sameFallback(shown, applied)) continue;
    if (shown) set.push({ scope, cfg: shown });
    else unsure.push(scope);
  }
  return { set, unsure };
}

/** Series modes whose parts may follow another pipeline per group: each part
 *  is a chain of its own there. The grouped merge of `code-group` gathers
 *  every part of the job, so its groups keep the series pipeline. */
const GROUP_PIPELINE_MODES: readonly SeriesPlanMode[] = ['kanban-full', 'kanban-code-self'];

/** What the agent sends: the job's context, nothing more. */
export type SeriesPlanVolet = {
  title: string;
  description?: string;
  /** Short name of the group of slices ("simple", "complexe"…), proposed by
   *  the agent when the slices differ in difficulty: the form then offers
   *  model settings PER GROUP, the general settings per role
   *  staying the default. Without a group, nothing changes. */
  group?: string;
};
export type SeriesPlanForm = {
  kind: 'series_plan';
  /** Title of the job, shown at the head of the form. */
  chantier: string;
  /** Proposed split. One Kanban task per slice in the Kanban modes. */
  volets: SeriesPlanVolet[];
  /** The job's integration branch the agent proposes (`feat/topic` or
   *  `topic`), for a project that lands through pull requests. Ignored by any
   *  other project; the person answering may change it. */
  branch?: string;
  /** The Kanban pipeline the agent proposes for the parts (a built-in or the
   *  id of one the person wrote): the card opens on it. The daemon keeps it
   *  only when the account sees it and may use it; the person may pick
   *  another. Absent: the card opens on `full`, as before the field. */
  pipeline?: string;
  /** The pipeline proposed per group, under the same rule; never
   *  `code-group`, whose grouped merge gathers the whole job. */
  group_pipelines?: Record<string, string>;
};

/** A proposed branch name is a ref, not a paragraph (`plan-landing.ts`). */
export const MAX_PLAN_BRANCH_FIELD_CHARS = 200;

/** Defect of a branch field (form or answer), or null. Whether the name is a
 *  usable branch depends on the project, so it is checked where it is read. */
function branchFieldDefect(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string') return 'field `branch` is not a string';
  if (value.length > MAX_PLAN_BRANCH_FIELD_CHARS) {
    return `field \`branch\` of ${value.length} characters (maximum ${MAX_PLAN_BRANCH_FIELD_CHARS})`;
  }
  if (GROUP_NAME_CONTROL_CHARS.test(value)) return 'field `branch` holds a control character';
  return null;
}

export const SERIES_PLAN_BRANCH_KINDS = ['new', 'existing'] as const;
export const SERIES_PLAN_FINISHES = ['merge', 'keep'] as const;
type _SeriesPlanBranchKindsMatchContract = Assert<Equals<(typeof SERIES_PLAN_BRANCH_KINDS)[number], SeriesPlanBranch['kind']>>;
type _SeriesPlanFinishesMatchContract = Assert<Equals<(typeof SERIES_PLAN_FINISHES)[number], SeriesPlanFinish>>;

/** Defect of the answer's `branch`: the earlier string, or `{ kind, name }`. */
function answerBranchDefect(value: unknown): string | null {
  if (value === undefined || typeof value === 'string') return branchFieldDefect(value);
  if (!isRecord(value)) return 'field `branch` is neither a string nor an object';
  if (!(SERIES_PLAN_BRANCH_KINDS as readonly unknown[]).includes(value.kind)) {
    return `field \`branch.kind\` must be one of ${SERIES_PLAN_BRANCH_KINDS.join(', ')}`;
  }
  for (const key of Object.keys(value)) {
    if (key !== 'kind' && key !== 'name') return `field \`branch.${key}\` is unknown`;
  }
  if (typeof value.name !== 'string' || value.name.trim() === '') return 'field `branch.name` missing or empty';
  return branchFieldDefect(value.name)?.replace('`branch`', '`branch.name`') ?? null;
}

/**
 * The branch the answer chose, in one shape. The earlier bare string is a new
 * branch; `legacy` says so, since that form only ever applied to a project
 * that lands through pull requests.
 */
export function planBranchChoice(
  branch: SeriesPlanAnswer['branch'],
): (SeriesPlanBranch & { legacy: boolean }) | null {
  if (branch === undefined) return null;
  if (typeof branch === 'string') return branch.trim() ? { kind: 'new', name: branch, legacy: true } : null;
  return { kind: branch.kind, name: branch.name, legacy: false };
}

const MAX_VOLETS = 12;
/** A group name is a tab label and a command flag: short. */
export const MAX_GROUP_NAME_CHARS = 60;
/** Beyond this, the form becomes a list of dropdowns: as many groups
 *  as slices is no longer a grouping. */
export const MAX_GROUPS = 6;
/** A group name ends up between single quotes in a shell command
 *  (`seriesPlanCommands`): `shellQuote` neutralises the single quote, not a
 *  line break nor a NUL. No control character, anywhere. */
export const GROUP_NAME_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isSeriesPlanMode(v: unknown): v is SeriesPlanMode {
  return typeof v === 'string' && (SERIES_PLAN_MODES as readonly string[]).includes(v);
}

/**
 * Validates the form SENT BY THE AGENT. Same contract as
 * `validateAskUserPayload`: `null` if renderable, otherwise the named defect, meant
 * to be read again by the faulty agent.
 */
export function validateSeriesPlanForm(form: unknown): string | null {
  if (!isRecord(form)) return 'the form is not an object';
  if (form.kind !== 'series_plan') return 'field `kind` missing or other than `series_plan`';
  if (typeof form.chantier !== 'string' || form.chantier.trim() === '') {
    return 'field `chantier` missing or empty';
  }
  const { volets } = form;
  if (!Array.isArray(volets)) return 'field `volets` missing or not an array';
  if (volets.length === 0) return 'array `volets` is empty — describe at least one part';
  if (volets.length > MAX_VOLETS) return `${volets.length} parts (maximum ${MAX_VOLETS})`;
  for (let i = 0; i < volets.length; i++) {
    const v = volets[i];
    if (!isRecord(v)) return `part ${i + 1}: not an object`;
    if (typeof v.title !== 'string' || v.title.trim() === '') {
      return `part ${i + 1}: field \`title\` missing or empty`;
    }
    if (v.description !== undefined && typeof v.description !== 'string') {
      return `part ${i + 1}: field \`description\` is not a string`;
    }
    if (v.group !== undefined) {
      if (typeof v.group !== 'string' || v.group.trim() === '') {
        return `part ${i + 1}: field \`group\` is empty or not a string`;
      }
      if (v.group.length > MAX_GROUP_NAME_CHARS) {
        return `part ${i + 1}: group name of ${v.group.length} characters (maximum ${MAX_GROUP_NAME_CHARS})`;
      }
      if (GROUP_NAME_CONTROL_CHARS.test(v.group)) {
        return `part ${i + 1}: group name with a control character (line break, tab, NUL…)`;
      }
    }
  }
  const groups = planGroupNames(volets as SeriesPlanVolet[]);
  if (groups.length > MAX_GROUPS) return `${groups.length} part groups (maximum ${MAX_GROUPS})`;
  return branchFieldDefect(form.branch) ?? formPipelineDefect(form.pipeline, form.group_pipelines, groups);
}

/**
 * The shape of the pipelines a form proposes: ids, and groups the form has.
 * Whether the account may use them is judged when the card opens
 * (`permissions.ts`), where one it may not is dropped without a word: the
 * card must not say which pipelines exist. The value is never repeated.
 */
function formPipelineDefect(pipeline: unknown, groupPipelines: unknown, groups: readonly string[]): string | null {
  if (pipeline !== undefined && (typeof pipeline !== 'string' || !PIPELINE_ID.test(pipeline))) {
    return 'field `pipeline` is not a pipeline id';
  }
  if (groupPipelines === undefined) return null;
  if (!isRecord(groupPipelines)) return 'field `group_pipelines` is not an object';
  for (const [group, id] of Object.entries(groupPipelines)) {
    if (!groups.includes(group)) return `field \`group_pipelines\` names a group no part has`;
    if (typeof id !== 'string' || !PIPELINE_ID.test(id)) return `field \`group_pipelines\`, group \`${group}\`: not a pipeline id`;
    if (id === 'code-group') return `field \`group_pipelines\`, group \`${group}\`: a group cannot follow \`code-group\``;
  }
  return null;
}

/**
 * The pipelines a form proposes that the card may open on: the series one
 * when `usable` says so, and each group's when it is usable and the series
 * one lets its parts follow another (not `code-group`). What is dropped is
 * dropped silently, as an unknown id would be.
 */
export function usableFormPipelines(
  form: Pick<SeriesPlanForm, 'pipeline' | 'group_pipelines'>,
  usable: (id: string) => boolean,
): Pick<SeriesPlanForm, 'pipeline' | 'group_pipelines'> {
  const out: Pick<SeriesPlanForm, 'pipeline' | 'group_pipelines'> = {};
  if (form.pipeline !== undefined && usable(form.pipeline)) out.pipeline = form.pipeline;
  if (out.pipeline === 'code-group' || !form.group_pipelines) return out;
  const groups = Object.fromEntries(Object.entries(form.group_pipelines)
    .filter(([, id]) => id !== 'code-group' && id !== (out.pipeline ?? 'full') && usable(id)));
  if (Object.keys(groups).length > 0) out.group_pipelines = groups;
  return out;
}

/** Distinct group names, in the order of first appearance of the slices.
 *  A slice without a group (or whose `group` is not a string) does not count. */
export function planGroupNames(volets: ReadonlyArray<{ group?: string | null }>): string[] {
  const names: string[] = [];
  for (const v of volets) {
    if (typeof v.group === 'string' && v.group.trim() !== '' && !names.includes(v.group)) names.push(v.group);
  }
  return names;
}

/** Defect of a line setting (`SeriesPlanRoleConfig`), or `null`. `label`
 *  names the line in the refusal: "role `code`", "group `simple`, role `code`". */
function roleConfigDefect(label: string, cfg: unknown): string | null {
  if (!isRecord(cfg)) return `${label}: the configuration is not an object`;
  for (const field of ['backend', 'model', 'fallbackBackend', 'fallbackModel']) {
    const value = cfg[field];
    if (value !== undefined && typeof value !== 'string') {
      return `${label}: field \`${field}\` is not a string`;
    }
  }
  // A half-filled fallback translates into no command: setting it
  // would give the illusion of a net that does not exist.
  const hasBackend = typeof cfg.fallbackBackend === 'string' && cfg.fallbackBackend !== '';
  const hasModel = typeof cfg.fallbackModel === 'string' && cfg.fallbackModel !== '';
  if (hasModel && !hasBackend) return `${label}: \`fallbackModel\` without \`fallbackBackend\``;
  return null;
}

/**
 * Validates the answer SENT UP BY THE UI, before it reaches the agent.
 *
 * This guard is not symmetrical paranoia: an unknown `mode` or an
 * off-mode role would make the agent apply a configuration that matches
 * nothing the user saw on screen — exactly the class of bug this
 * form is meant to remove. Refuse rather than let it through.
 */
export function validateSeriesPlanAnswer(
  answer: unknown,
  knownGroups: Iterable<string> = [],
  lookup?: PlanPipelineLookup,
): string | null {
  if (!isRecord(answer)) return 'the answer is not an object';
  if (!isSeriesPlanMode(answer.mode)) return `unknown mode: ${String(answer.mode)}`;
  const pipelineDefect = answerPipelineDefect(answer.mode, answer.pipeline);
  if (pipelineDefect) return pipelineDefect;
  const seriesPipeline = answer.pipeline as string | undefined;
  const allowed = planRoles(answer.mode, seriesPipeline, lookup);
  const outside = (role: string) => (seriesPipeline !== undefined && !isBuiltinPipelineId(seriesPipeline)
    ? `role \`${role}\` is not a step of the chosen pipeline`
    : `role \`${role}\` is outside mode \`${answer.mode}\``);
  const roles = answer.roles ?? {};
  if (!isRecord(roles)) return 'field `roles` is not an object';
  for (const [role, cfg] of Object.entries(roles)) {
    if (!(SERIES_PLAN_ROLES as readonly string[]).includes(role)) return `unknown role: ${role}`;
    if (!allowed.includes(role as SeriesPlanRole)) return outside(role);
    const defect = roleConfigDefect(`role \`${role}\``, cfg);
    if (defect) return defect;
  }
  // A group the form did not emit is a setting that matches
  // no slice: it would never be applied, refuse it.
  if (answer.groups !== undefined) {
    if (!isRecord(answer.groups)) return 'field `groups` is not an object';
    const known = new Set(knownGroups);
    for (const [group, cfgs] of Object.entries(answer.groups)) {
      if (!known.has(group)) return `unknown group: ${group}`;
      if (!isRecord(cfgs)) return `group \`${group}\`: the configuration is not an object`;
      const groupPipelineDefect = groupPipelineFieldDefect(answer.mode, cfgs.pipeline);
      if (groupPipelineDefect) return `group \`${group}\`: ${groupPipelineDefect}`;
      const groupAllowed: readonly string[] = planGroupRoles(
        answer.mode, seriesPipeline, cfgs.pipeline as string | undefined, lookup,
      );
      for (const [role, cfg] of Object.entries(cfgs)) {
        if (role === 'pipeline') continue;
        if (!(SERIES_PLAN_GROUP_ROLES as readonly string[]).includes(role)) {
          return (SERIES_PLAN_ROLES as readonly string[]).includes(role)
            ? `group \`${group}\`: role \`${role}\` is not set per group`
            : `group \`${group}\`: unknown role: ${role}`;
        }
        if (!groupAllowed.includes(role)) {
          return cfgs.pipeline !== undefined
            ? `group \`${group}\`: role \`${role}\` is not a step of the group's pipeline`
            : `group \`${group}\`: ${outside(role)}`;
        }
        const defect = roleConfigDefect(`group \`${group}\`, role \`${role}\``, cfg);
        if (defect) return defect;
      }
    }
  }
  if (answer.note !== undefined && typeof answer.note !== 'string') {
    return 'field `note` is not a string';
  }
  if (answer.resolves_issues !== undefined && typeof answer.resolves_issues !== 'boolean') {
    return 'field `resolves_issues` is not a boolean';
  }
  if (answer.finish !== undefined && !(SERIES_PLAN_FINISHES as readonly unknown[]).includes(answer.finish)) {
    return `field \`finish\` must be one of ${SERIES_PLAN_FINISHES.join(', ')}`;
  }
  return answerBranchDefect(answer.branch);
}

/** A Kanban pipeline id as `kanban-pipelines.ts` writes one. */
const PIPELINE_ID = /^[a-z][a-z0-9_-]{0,39}$/;

/**
 * The pipeline an answer names, judged on its shape only: whether the person
 * may use it is the caller's to check (`permissions.ts`, with the database),
 * and the task creation checks it again. A user pipeline runs a whole chain of
 * its own, so it replaces the chain of `kanban-full` only: the code-only modes
 * shape their commands around their built-in (a grouped merge, a self-merge).
 * The value is never repeated: it is free text the form sent.
 */
function answerPipelineDefect(mode: SeriesPlanMode, pipeline: unknown): string | null {
  if (pipeline === undefined) return null;
  if (typeof pipeline !== 'string' || !PIPELINE_ID.test(pipeline)) return 'field `pipeline` is not a pipeline id';
  if (isBuiltinPipelineId(pipeline)) {
    return pipeline === PIPELINE_BY_MODE[mode] ? null : `field \`pipeline\` does not match mode \`${mode}\``;
  }
  return mode === 'kanban-full' ? null : `a Kanban pipeline of your own needs mode \`kanban-full\`, not \`${mode}\``;
}

/**
 * The pipeline a group names instead of the series one. Each part of a
 * `kanban-full` or `kanban-code-self` job is a chain of its own, so a group may
 * follow `full`, `code-self` or a pipeline of the person's own; `code-group`
 * needs the one grouped merge of the whole job, and a sequential job creates
 * no task. Same shape rule, and the same silence on the value, as the series
 * field.
 */
function groupPipelineFieldDefect(mode: SeriesPlanMode, pipeline: unknown): string | null {
  if (pipeline === undefined) return null;
  if (typeof pipeline !== 'string' || !PIPELINE_ID.test(pipeline)) return 'field `pipeline` is not a pipeline id';
  if (!GROUP_PIPELINE_MODES.includes(mode)) return `a pipeline per group needs mode \`kanban-full\` or \`kanban-code-self\`, not \`${mode}\``;
  return pipeline === 'code-group' ? 'a group cannot follow `code-group`: its grouped merge gathers the whole job' : null;
}

/** Every pipeline id an answer names, series first, then the groups in the
 *  order of their parts: what the planner checks the account may use. */
export function planPipelineIds(answer: Pick<SeriesPlanAnswer, 'pipeline' | 'groups'>, volets: readonly SeriesPlanVolet[] = []): string[] {
  const ids: string[] = [];
  if (answer.pipeline !== undefined) ids.push(answer.pipeline);
  for (const name of planGroupNames(volets)) {
    const id = answer.groups?.[name]?.pipeline;
    if (id !== undefined && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** The pipeline a part runs through: its group's, else the series one, else
 *  the mode's built-in; null for a sequential mode. */
export function partPipeline(answer: Pick<SeriesPlanAnswer, 'mode' | 'pipeline' | 'groups'>, group: string | undefined): string | null {
  const builtin = PIPELINE_BY_MODE[answer.mode];
  if (!builtin) return null;
  return (group !== undefined ? answer.groups?.[group]?.pipeline : undefined) ?? answer.pipeline ?? builtin;
}

/**
 * The user pipelines the parts of the job really follow, each once, sorted:
 * a series pipeline every group replaces does not count, and a built-in never
 * has GitHub steps. What the planner reads the job's GitHub steps from
 * (`job-landing-policy.ts`): if one of them opens a pull request (an
 * `open_pr` step), the whole job lands through one, whatever its project's
 * own setting (`plan-landing.ts`), since the job has one integration branch
 * and one last task.
 */
export function planPartPipelineIds(
  answer: Pick<SeriesPlanAnswer, 'mode' | 'pipeline' | 'groups'>,
  volets: readonly SeriesPlanVolet[],
): string[] {
  const groups = volets.length ? volets.map((v) => v.group) : [undefined];
  const ids = new Set<string>();
  for (const group of groups) {
    const id = partPipeline(answer, group);
    if (id && !isBuiltinPipelineId(id)) ids.add(id);
  }
  return [...ids].sort();
}

/** Roles of the form whose main model is set for the series: those that
 *  are task types. `orchestrator` and `mission` are missions, not
 *  tasks — their model does not go through the dispatcher. */
export function seriesRoleScope(role: SeriesPlanRole): TaskType | null {
  return isTaskType(role) ? role : null;
}

/** `series_fallbacks` scope targeted by a role of the form. */
export function fallbackScopeForRole(role: SeriesPlanRole): FallbackScope {
  // The new mission drives its own job: it is an orchestrator.
  if (role === 'mission' || role === 'orchestrator') return 'orchestrator';
  return isTaskType(role) ? role : '*';
}

function shellQuote(value: string): string {
  return /^[a-zA-Z0-9._/@:-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function isGroupRole(role: SeriesPlanRole): role is SeriesPlanGroupRole {
  return (SERIES_PLAN_GROUP_ROLES as readonly string[]).includes(role);
}

/** `--group '<name>'` only appears for a group setting: the global
 *  command keeps exactly its previous shape. */
function groupFlag(group: string | undefined): string {
  return group === undefined ? '' : ` --group ${shellQuote(group)}`;
}

function fallbackSetCommand(scope: FallbackScope, cfg: SeriesPlanRoleConfig, group?: string): string {
  const model = cfg.fallbackModel ? ` --model ${shellQuote(cfg.fallbackModel)}` : '';
  return `timon series fallback set --scope ${shellQuote(scope)}${groupFlag(group)} `
    + `--backend ${shellQuote(cfg.fallbackBackend!)}${model}`;
}

function roleSetCommand(scope: TaskType, cfg: SeriesPlanRoleConfig, group?: string): string {
  return `timon series role set --scope ${scope}${groupFlag(group)}`
    + (cfg.backend ? ` --backend ${shellQuote(cfg.backend)}` : '')
    + (cfg.model ? ` --model ${shellQuote(cfg.model)}` : '');
}

/**
 * A job whose project lands through a pull request (`plan-landing.ts`): every
 * task of the plan starts from `branch`, and a last task opens the pull request.
 */
export type SeriesPlanLanding = {
  /** The job's integration branch, `feat/<topic>`. */
  branch: string;
  /** Title of the job, for the pull request task's title. */
  chantier: string;
  /** The job's project, given to every task (`--project`) when the agent
   *  creating them is not in it. */
  taskProject?: string | null;
  /** The job's last task: `pr` (absent) opens the pull request, `local`
   *  merges the branch into `target` on this machine, `none` leaves the work
   *  on the branch. */
  last?: 'pr' | 'local' | 'none';
  /** The local branch a `local` last task merges into. */
  target?: string;
  /** The project's own setting: one that merges locally gets the neutral
   *  `timon job branch`, as no pull request is ever opened there. Absent:
   *  `pr`, the earlier commands to the byte. */
  projectMode?: 'pr' | 'local';
  /** The job lands through a pull request its pipeline opens, although its
   *  project merges locally: it gets `timon pr branch`, as its landing does. */
  forced?: boolean;
};

/** The command that gives a sequential job its branch and a worktree on it:
 *  named after the job's own landing, not the project's setting alone. */
export function jobBranchCommand(landing: Pick<SeriesPlanLanding, 'projectMode' | 'forced'>): string {
  return landing.projectMode === 'local' && !landing.forced ? 'timon job branch' : 'timon pr branch';
}

/** The task that ends the job, or null when the work stays on its branch. */
function lastTaskCommand(landing: SeriesPlanLanding, flags: string, deps: string | null): string | null {
  const last = landing.last ?? 'pr';
  if (last === 'none') return null;
  const after = deps ? ` --deps ${deps}` : '';
  if (last === 'local') {
    const into = landing.target ?? '<target>';
    return `timon task create --type merge --landing local${flags}${after} `
      + `--title ${shellQuote(`Merge into ${into} — ${landing.chantier}`)} --description '<what the job carries>'`;
  }
  return `timon task create --type merge --landing pr${flags}${after} `
    + `--title ${shellQuote(`Pull request — ${landing.chantier}`)} --description '<what the pull request carries>'`;
}

/**
 * Translates the plan into `timon` commands ready to run, in order.
 *
 * The model choices per role become `timon series role set`, set
 * BEFORE the tasks like the fallbacks: it is the only form that also reaches the
 * review, merge, doc and code iterations the orchestrator creates on its own,
 * without writing into `roles.json` (which would change the default of the following
 * jobs). The coder's choice is therefore no longer copied onto each code task.
 *
 * Returned to the agent with its answer: that is what keeps it from rebuilding the
 * flags from memory (`--scope`, `--pipeline`, `--group-id`) and getting one
 * notch wrong. The task creation commands stay TEMPLATES — the agent fills in
 * the titles and briefs of the slices, which only it knows.
 *
 * The PER-GROUP settings follow the global ones, in the same form with
 * `--group '<name>'` (`series role set`, `series fallback set`); the code task
 * of a grouped slice carries `--plan-group '<name>'`, which review, merge, doc and
 * iterations inherit. Without a group, the output is the previous one, to the byte.
 *
 * With `landing` (the project lands through a pull request), every task created
 * carries `--base <branch>` (and `--project <slug>` when the planning agent is
 * not in that project), and a last `merge` task with `--landing pr`, which
 * depends on the code tasks (or on the grouped merge), opens the pull request.
 * A sequential mode creates no task but that last one: its pilot first asks
 * the daemon for the branch and a worktree on it (`timon pr branch`, or
 * `timon job branch` in a project that merges locally), codes
 * there, and creates the pull request task, with no deps, once the work is in
 * the branch. Without `landing`, the output is the previous one, to the byte.
 *
 * `landing.last` changes only that last task: `local` merges the branch into
 * the project's local target (`--landing local`), `none` creates none and the
 * work stays on the branch.
 */
export function seriesPlanCommands(
  answer: SeriesPlanAnswer,
  volets: SeriesPlanVolet[] = [],
  landing: SeriesPlanLanding | null = null,
  lookup?: PlanPipelineLookup,
): string[] {
  const cmds: string[] = [];
  const seriesRoles = planRoles(answer.mode, answer.pipeline, lookup);
  // A fallback rule is read by task type, a model choice by role: see
  // `roleFallbackScopes`. A built-in gives the one scope it always gave.
  const seriesSteps = PIPELINE_BY_MODE[answer.mode] ? userPipelineSteps(answer.pipeline, lookup) : null;
  for (const role of seriesRoles) {
    const cfg = answer.roles[role];
    if (!cfg?.fallbackBackend) continue;
    for (const scope of roleFallbackScopes(role, seriesSteps)) cmds.push(fallbackSetCommand(scope, cfg));
  }

  for (const role of seriesRoles) {
    const cfg = answer.roles[role];
    const scope = seriesRoleScope(role);
    if (!scope || (!cfg?.backend && !cfg?.model)) continue;
    cmds.push(roleSetCommand(scope, cfg));
  }

  // In the order of the slices, not that of the answer's keys: it is the order
  // the agent wrote and the UI displayed. A group's own pipeline decides which
  // of its roles are read.
  for (const name of planGroupNames(volets)) {
    const cfgs = answer.groups?.[name];
    if (!cfgs) continue;
    const groupRoles = planGroupRoles(answer.mode, answer.pipeline, cfgs.pipeline, lookup);
    const groupSteps = cfgs.pipeline !== undefined ? userPipelineSteps(cfgs.pipeline, lookup) : seriesSteps;
    for (const role of groupRoles) {
      const cfg = cfgs[role];
      if (!cfg?.fallbackBackend) continue;
      for (const scope of roleFallbackScopes(role, groupSteps)) cmds.push(fallbackSetCommand(scope, cfg, name));
    }
    // A group on another pipeline: the kinds it runs on another role than
    // the series get the fallback its card shows (see `groupKindFallbacks`).
    if (cfgs.pipeline !== undefined) {
      const own = groupKindFallbacks(
        seriesRoles, seriesSteps, answer.roles,
        groupRoles, groupSteps, Object.fromEntries(groupRoles.map((role) => [role, cfgs[role]])),
      );
      for (const { scope, cfg } of own.set) cmds.push(fallbackSetCommand(scope, cfg, name));
    }
    for (const role of groupRoles) {
      const cfg = cfgs[role];
      if (cfg?.backend || cfg?.model) cmds.push(roleSetCommand(role, cfg, name));
    }
  }

  // The answer's own pipeline replaces the mode's built-in on the code tasks
  // (`answerPipelineDefect` keeps it to `kanban-full`), a group's own replaces
  // it on that group's parts; a sequential mode creates no task and keeps none.
  const pipeline = partPipeline(answer, undefined);
  if (!pipeline && landing) {
    const project = landing.taskProject ? ` --project ${shellQuote(landing.taskProject)}` : '';
    cmds.push(`${jobBranchCommand(landing)} ${shellQuote(landing.branch)}`);
    const last = lastTaskCommand(landing, ` --base ${shellQuote(landing.branch)}${project}`, null);
    if (last) cmds.push(last);
  }
  if (pipeline) {
    const group = answer.mode === 'kanban-code-group' ? ' --group-id <GROUP>' : '';
    const base = (landing ? ` --base ${shellQuote(landing.branch)}` : '')
      + (landing?.taskProject ? ` --project ${shellQuote(landing.taskProject)}` : '');
    const count = volets.length || 1;
    for (let i = 0; i < count; i++) {
      const title = volets[i]?.title ?? '<part title>';
      const planGroup = volets[i]?.group ? ` --plan-group ${shellQuote(volets[i]!.group!)}` : '';
      const own = partPipeline(answer, volets[i]?.group) ?? pipeline;
      cmds.push(
        `timon task create --type code --pipeline ${own}${group}${planGroup}${base} `
        + `--title ${shellQuote(title)} --description '<part brief>'`,
      );
    }
    if (answer.mode === 'kanban-code-group') {
      cmds.push(
        `timon task create --type merge --group-id <GROUP>${base} --deps <IDS of the code tasks> `
        + `--title ${shellQuote(`Grouped merge — <chantier>`)} --description '<consolidation>'`,
      );
    }
    if (landing) {
      const deps = answer.mode === 'kanban-code-group' ? '<ID of the grouped merge>' : '<IDS of the code tasks>';
      const last = lastTaskCommand(landing, `${group}${base}`, deps);
      if (last) cmds.push(last);
    }
  }
  return cmds;
}

/** Checks that `PIPELINE_BY_MODE` does not drift from the authoritative list of
 *  pipelines (`db.ts`). A mode wired to a non-existent pipeline would create
 *  tasks refused at insertion, long after the user's choice. */
export function seriesPlanPipelineDrift(): string | null {
  for (const [mode, pipeline] of Object.entries(PIPELINE_BY_MODE)) {
    if (pipeline && !(PIPELINES as readonly string[]).includes(pipeline)) {
      return `mode ${mode} → unknown pipeline ${pipeline}`;
    }
  }
  return null;
}
