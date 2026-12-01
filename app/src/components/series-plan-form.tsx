'use client';

/**
 * Series planner: the form that replaces the four stacked multiple-choice
 * questions an orchestrator used to ask before launching a big piece of work.
 * The agent opens it with the MCP tool `kanban_plan` (formerly
 * `ask_series_plan`).
 *
 * WHY A DEDICATED COMPONENT. The generic rendering of a question (tool
 * `question`, formerly `ask_user`) can show option questions, not a matrix
 * "one role per row, two menus per role". The result spread over three
 * screens of radio buttons, and above all the agent had to LIST the fallback
 * models itself: it made them up from memory, so it offered some that no
 * longer exist.
 *
 * Here the agent only sends the work and its parts (`form.kind ===
 * 'series_plan'`, see `orchestrator/src/series-plan.ts`). The menus come from
 * the runtime catalogue: a model added to a profile shows up without a
 * rebuild, and nothing stale can be offered.
 *
 * The UI COLLECTS, it does not execute: the answer goes back to the agent,
 * which applies the plan through `timon series fallback set` /
 * `timon task create`. The orchestrator attaches the exact commands so it has
 * nothing to rebuild.
 */

import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight, CircleCheck, GitBranch, KanbanSquare, Sparkles, Zap } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ModelPickerPopover, type ModelPick } from '@/components/model-picker';
import { BrandMark } from '@/components/brand-mark';
import { PlanPresetBar, PresetSaveButton, type PresetColumn, type PresetPipelines } from '@/components/series-plan-presets';
import { cn } from '@/lib/utils';
import {
  backendLabel, backendLimits, modelLabel, useBackendCatalog, vendorLabel,
  type BackendCatalog,
} from '@/lib/backends';
import { hasKey, t } from '@/lib/i18n';
import { apiErrorMessage } from '@/lib/api-error';
import { sessionDraftStorage } from '@/lib/ask-user-draft';
import {
  clearSeriesPlanDraft, DEFAULT_SERIES_PLAN_MODE, loadSeriesPlanDraft, saveSeriesPlanDraft,
} from '@/lib/series-plan-draft';
import {
  answerPipelines, DEFAULT_PLAN_PIPELINE, groupPipelineChoices, isBuiltinPlanPipeline, groupPipelinesAllowed, planChain, planGroupRoles,
  PLAN_GROUP_ROLES, planMode, planPipelineOptions, planRoles, resolvePlanPipeline, stepDefault, unsureGroupFallbacks, whereOfMode,
  type PlanPipelineListState, type PlanPipelineOption, type PlanWhere, type StepDefault, type UnsureGroupFallback,
} from '@/lib/series-plan-pipelines';
import { listKanbanPipelines } from '@/plugins-client/kanban/pipeline-api';
import type { KanbanPipelineView } from '@/plugins-client/kanban/pipeline-types';

/* ── Contract shared with the orchestrator ───────────────────────────────────
 * Mirror of `orchestrator/src/series-plan.ts`. The two packages are separate
 * (no import possible); the duplication is deliberate and must stay aligned:
 * the server validator refuses anything that deviates.
 * ─────────────────────────────────────────────────────────────────────────── */

export type SeriesPlanMode =
  | 'sequential-here'
  | 'sequential-new-mission'
  | 'kanban-full'
  | 'kanban-code-self'
  | 'kanban-code-group';

/** `research` and `chore`: only for a step of a pipeline of the person's own
 *  that runs on that project role. */
export type SeriesPlanRole = 'orchestrator' | 'mission' | 'code' | 'review' | 'merge' | 'doc' | 'research' | 'chore';

/** `group`: a short name the agent offers when the parts differ in
 *  difficulty. The form then offers model settings PER GROUP, the general
 *  settings remaining the default. Without a group, nothing changes. */
export type SeriesPlanVolet = { title: string; description?: string; group?: string };

/** The roles a GROUP can set: those that are task types. `orchestrator` and
 *  `mission` pilot the whole series, they stay global. */
export type SeriesPlanGroupRole = 'code' | 'review' | 'merge' | 'doc' | 'research' | 'chore';
const GROUP_ROLES: readonly SeriesPlanGroupRole[] = ['code', 'review', 'merge', 'doc', 'research', 'chore'];
function isGroupRole(role: SeriesPlanRole): role is SeriesPlanGroupRole {
  return (GROUP_ROLES as readonly string[]).includes(role);
}

/** What applies TODAY, resolved by the orchestrator when the form opens (see
 *  `series-plan-defaults.ts`). Purely informative: do not send it back in the
 *  answer, or "change nothing" would rewrite the config. */
export type SeriesPlanDefaults = Partial<
  Record<SeriesPlanRole, { model?: string; fallback?: string }>
>;

/** The job's branch, attached by the orchestrator for the project the job is
 *  for (`plan-landing.ts`). Absent when the job has no project. Every project
 *  gets the field: a new branch or one the repository has, merged into its
 *  target at the end (through the pull request in a `pr` project) or kept. */
export type SeriesPlanLanding = {
  /** The project whose check route judges a typed name. */
  project: string;
  /** `pr`: the project lands through pull requests; `local`: it merges locally. */
  mode?: 'pr' | 'local';
  /** `feat/`: shown before the field, never typed. */
  prefix: string;
  /** The name the job would get today, already numbered (`-2`). */
  branch: string;
  base_ref: string;
  /** `branch` is the job of the series still under way: the form offers it
   *  first, picked among the existing branches; any other name starts a new job. */
  continues?: boolean;
  /** Why the agent's proposal cannot be used. */
  refusal?: string;
  /** `new` unless the job under way started from a branch it did not cut. */
  kind?: SeriesPlanBranch['kind'];
  /** Where the branch ends up: merged into `target`, or kept. */
  finish?: SeriesPlanFinish;
  target?: string;
  /** The repository's branches a job may start from, newest first. */
  branches?: Array<{ name: string; committed_at: number }>;
  /** In a project that merges locally: what the job becomes when the chosen
   *  pipeline opens a pull request (`open_pr`), and why the project cannot yet. */
  pull_request?: { base_ref: string; refusal?: string };
  /** Set by the card (`landingForPipeline`): the pipeline, not the project,
   *  lands this job through a pull request. */
  viaPipeline?: { refusal?: string };
};

export type SeriesPlanFormPayload = {
  kind: 'series_plan';
  chantier: string;
  volets: SeriesPlanVolet[];
  /** The branch the agent proposed, as it sent it. */
  branch?: string;
  defaults?: SeriesPlanDefaults;
  landing?: SeriesPlanLanding;
  /** The pipeline the agent proposed, kept by the daemon only when the
   *  account may use it: the card opens on it (a draft wins). */
  pipeline?: string;
  /** The pipeline proposed per group, same rule. */
  group_pipelines?: Record<string, string>;
};

export type SeriesPlanRoleConfig = {
  backend?: string;
  model?: string;
  fallbackBackend?: string;
  fallbackModel?: string;
};

/** `pipeline`: the Kanban pipeline the group's parts follow instead of the
 *  series one; its roles are the ones the group sets. */
export type SeriesPlanGroupConfig = Partial<Record<SeriesPlanGroupRole, SeriesPlanRoleConfig>> & { pipeline?: string };

export type SeriesPlanAnswer = {
  mode: SeriesPlanMode;
  roles: Partial<Record<SeriesPlanRole, SeriesPlanRoleConfig>>;
  /** Settings per group of parts, keys = group names of the received form.
   *  Absent when no group has a setting: touching nothing stays a no-op. */
  groups?: Record<string, SeriesPlanGroupConfig>;
  note?: string;
  /** The job's branch, only with a `landing`: a new one (full name, prefix
   *  included) or one the repository has. The daemon checks it again. */
  branch?: SeriesPlanBranch;
  /** Where the branch ends up; sent with `branch`. */
  finish?: SeriesPlanFinish;
  /** The job resolves its ideas' issues entirely: its pull request closes
   *  them (`Fixes`) even when other jobs carry the same idea. Sent when ticked. */
  resolves_issues?: boolean;
  /** A Kanban pipeline of the person's own for the parts (with
   *  `kanban-full`); absent for a built-in, which the mode says. */
  pipeline?: string;
};

/** The branch a planned job works on (`SeriesPlanAnswer.branch`). */
export type SeriesPlanBranch = { kind: 'new' | 'existing'; name: string };
/** `merge`: into the target (through the pull request in a `pr` project);
 *  `keep`: the work stays on the branch until it lands from the Jobs widget. */
export type SeriesPlanFinish = 'merge' | 'keep';

/** Distinct group names, in the order the parts first show them. */
export function planGroupNames(volets: ReadonlyArray<{ group?: string | null }>): string[] {
  const names: string[] = [];
  for (const v of volets) {
    if (typeof v.group === 'string' && v.group.trim() !== '' && !names.includes(v.group)) names.push(v.group);
  }
  return names;
}

/** A tile of "Where does it run?".
 *
 * TWO lines, not one. A single word says nothing to someone without the
 * pipeline in mind: `head` gives the place, `sub` what sets it apart from its
 * neighbour, so the comparison happens by reading, without a click. `title`
 * and `detail` say it in full. */
type WhereTile = {
  where: PlanWhere;
  Icon: LucideIcon;
  headKey: string;
  subKey: string;
  titleKey: string;
  detailKey: string;
};

const WHERE_TILES: WhereTile[] = [
  {
    where: 'here',
    Icon: Zap,
    headKey: 'taskForm.seriesPlan.where.here.head',
    subKey: 'taskForm.seriesPlan.where.here.sub',
    titleKey: 'taskForm.seriesPlan.modes.sequentialHere.title',
    detailKey: 'taskForm.seriesPlan.modes.sequentialHere.detail',
  },
  {
    where: 'new',
    Icon: Sparkles,
    headKey: 'taskForm.seriesPlan.where.new.head',
    subKey: 'taskForm.seriesPlan.where.new.sub',
    titleKey: 'taskForm.seriesPlan.modes.sequentialNewMission.title',
    detailKey: 'taskForm.seriesPlan.modes.sequentialNewMission.detail',
  },
  {
    where: 'kanban',
    Icon: KanbanSquare,
    headKey: 'taskForm.seriesPlan.where.kanban.head',
    subKey: 'taskForm.seriesPlan.where.kanban.sub',
    titleKey: 'taskForm.seriesPlan.where.kanban.title',
    detailKey: 'taskForm.seriesPlan.where.kanban.detail',
  },
];

/** The keys of a built-in's line in the list: the earlier mode tiles' words. */
const BUILTIN_KEYS: Record<string, string> = { full: 'full', 'code-self': 'codeSelf', 'code-group': 'codeGroup' };

/** A pipeline's name: a built-in's translated, a person's as they wrote it. */
function pipelineName(option: Pick<PlanPipelineOption, 'id' | 'name' | 'builtin'>): string {
  const key = `kanbanPipelines.builtinName.${option.id}`;
  return option.builtin && hasKey(key) ? t(key) : option.name;
}

/** The chain of one part in words: `Code → Review ≤3 → Merge → Doc`, the
 *  steps run once per job after it. */
function chainText(option: PlanPipelineOption): string {
  const { part, job } = planChain(option);
  const word = (step: { kind: string; loopMax: number | null }) => {
    const kind = t(`kanbanPipelines.kind.${step.kind}`);
    return step.loopMax !== null ? t('taskForm.seriesPlan.pipeline.loop', { kind, max: step.loopMax }) : kind;
  };
  const parts = part.map(word).join(' → ');
  return job.length > 0
    ? t('taskForm.seriesPlan.pipeline.withJob', { part: parts, job: job.map(word).join(' → ') })
    : parts;
}

/** The editor page on a pipeline, in the project of the job when there is one. */
function editorHref(id: string, project: string | undefined): string {
  const params = new URLSearchParams({ pipeline: id });
  if (project) params.set('project', project);
  return `/kanban/pipelines?${params.toString()}`;
}

const ROLE_LABEL: Record<SeriesPlanRole, string> = {
  orchestrator: 'taskForm.seriesPlan.roles.orchestrator',
  mission: 'taskForm.seriesPlan.roles.mission',
  code: 'taskForm.seriesPlan.roles.code',
  review: 'taskForm.seriesPlan.roles.review',
  merge: 'taskForm.seriesPlan.roles.merge',
  doc: 'taskForm.seriesPlan.roles.doc',
  research: 'taskForm.seriesPlan.roles.research',
  chore: 'taskForm.seriesPlan.roles.chore',
};

/** The roles whose MAIN MODEL can be changed here. The orchestrator is left
 *  out: it is the mission already running, changing its model midway makes no
 *  sense; only its fallback can be set. */
const MAIN_EDITABLE: Record<SeriesPlanRole, boolean> = {
  orchestrator: false,
  mission: true,
  code: true,
  review: true,
  merge: true,
  doc: true,
  research: true,
  chore: true,
};

/** Flat, borderless (the maintainer's request): the hierarchy goes through the surface
 *  veil and the focus ring, like `chat/ask-user-form.tsx`. */
const VEIL = 'bg-foreground/[0.04] dark:bg-foreground/[0.07]';
const VEIL_HOVER = 'hover:bg-foreground/[0.07] dark:hover:bg-foreground/[0.12]';
const FOCUS_RING = 'outline-none focus-visible:ring-2 focus-visible:ring-primary/50';
/** Active selection: solid in light mode (a 12% veil on light grey does not
 *  show), tinted in dark mode where it already showed. */
const ACTIVE = 'bg-primary text-primary-foreground dark:bg-primary/20 dark:text-foreground';
/** The surface of a menu placed INSIDE an already greyed panel: the page
 *  background, so the value stays readable instead of melting into the
 *  panel's grey. */
const INSET = 'bg-background dark:bg-foreground/[0.10]';

/** A chosen pair. Absent from the selections table = inherit: one choice per
 *  column (rather than separate backend + model), the pair being inseparable
 *  in the dispatcher anyway. */
type Pair = ModelPick;
/** A matrix's selections, keyed `${role}:main` / `${role}:fallback`. */
type Picks = Record<string, Pair>;

/** `backend / model`, the format of the resolved defaults
 *  (`series-plan-defaults.ts`): a group's inherit entry names the chosen
 *  general setting this way. */
function pairLabel(pair: Pair | undefined): string | undefined {
  return pair ? `${pair.backend} / ${pair.model}` : undefined;
}

/** The pair of a `backend / model` label (defaults resolved by the daemon). */
function parsePair(label: string | undefined): Pair | undefined {
  if (!label) return undefined;
  const [backend, ...rest] = label.split(' / ');
  const model = rest.join(' / ').trim();
  return backend && model ? { backend: backend.trim(), model } : undefined;
}

/** `Label · Remote` for a backend outside Timon's folder, `· Limited` for
 *  any other declared gap, the bare label otherwise. */
function limitsLabel(catalog: BackendCatalog, id: string, label: string): string {
  const limits = backendLimits(catalog, id);
  if (limits.length === 0) return label;
  return `${label} · ${t(limits.includes('worktree') ? 'llm.remote' : 'llm.limited')}`;
}

/** A model's logo, never its provider's name: "Claude / Codex" spelled out
 *  overflowed a narrow menu, especially on mobile. */
function ModelMark({ catalog, pair, className }: { catalog: BackendCatalog; pair: Pair; className?: string }) {
  const backend = catalog.backends.find((b) => b.id === pair.backend);
  const model = backend?.models.find((m) => m.slug === pair.model);
  return (
    <BrandMark
      brand={model?.brand}
      slug={pair.model}
      fallbackBrand={backend?.brand}
      fallbackIcon={backend?.icon}
      className={cn('size-3.5', className)}
    />
  );
}

/** A pair's text: the model alone. The provider reads from the logo, and in
 *  full in the tooltip, account included, since two accounts can serve the
 *  same model. */
function pairText(catalog: BackendCatalog, pair: Pair): string {
  return modelLabel(catalog, pair.backend, pair.model);
}
function pairTitle(catalog: BackendCatalog, pair: Pair): string {
  const backend = catalog.backends.find((b) => b.id === pair.backend);
  const provider = backend ? vendorLabel(backend) : backendLabel(catalog, pair.backend);
  return limitsLabel(catalog, pair.backend, `${provider} / ${pairText(catalog, pair)}`);
}

/** A pair shown read-only: logo + model, and the sub-account as a badge when
 *  it is one, so two accounts serving the same model read apart without
 *  opening the tooltip (same badge as the ModelPicker's favourites). */
function PairView({ catalog, pair, muted }: { catalog: BackendCatalog; pair: Pair; muted?: boolean }) {
  const account = catalog.backends.find((b) => b.id === pair.backend)?.account?.name;
  return (
    <span className={cn('flex min-w-0 items-center gap-1.5', muted && 'text-muted-foreground')} title={pairTitle(catalog, pair)}>
      <ModelMark catalog={catalog} pair={pair} />
      <span className="truncate">{pairText(catalog, pair)}</span>
      {account && (
        <span className="max-w-[50%] flex-none truncate rounded bg-muted px-1 py-px text-[9px] font-medium leading-tight text-muted-foreground">
          {account}
        </span>
      )}
    </span>
  );
}

/** A cell's picker: the shared `ModelPickerPopover`, behind a trigger sized
 *  for the matrix. The picker's "inherit" entry returns `null`, i.e. no
 *  setting; that is also what expresses "no fallback" when nothing is
 *  inherited. */
function ModelSelect({
  catalog,
  value,
  onChange,
  inheritLabel,
  inheritPair,
  surface,
  disabled,
  title,
}: {
  catalog: BackendCatalog;
  value: Pair | undefined;
  onChange: (v: Pair | undefined) => void;
  inheritLabel: string;
  /** The pair that will apply if nothing is chosen, when known. */
  inheritPair?: Pair;
  surface?: 'card' | 'inset';
  disabled?: boolean;
  title: string;
}) {
  return (
    <ModelPickerPopover
      value={value ?? null}
      onChange={(pick) => onChange(pick ?? undefined)}
      inherit={{ label: inheritLabel }}
      disabled={disabled}
      label={title}
      renderTrigger={(trigger) => (
        <button
          type="button"
          {...trigger}
          title={title}
          className={cn(
            'flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded px-2 text-left text-[11.5px] transition-colors disabled:cursor-default disabled:opacity-60',
            surface === 'inset' ? INSET : VEIL,
            FOCUS_RING,
          )}
        >
          <span className="flex min-w-0 flex-1">
            {value ? (
              <PairView catalog={catalog} pair={value} />
            ) : inheritPair ? (
              <PairView catalog={catalog} pair={inheritPair} muted />
            ) : (
              <span className="truncate text-muted-foreground">{inheritLabel}</span>
            )}
          </span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      )}
    />
  );
}

/** One step's setting in words, inside a "per step" entry. */
function stepValueText(catalog: BackendCatalog, value: StepDefault): string {
  switch (value.type) {
    case 'pair': return pairText(catalog, value.pair);
    case 'model': return value.model;
    case 'backend': return t('taskForm.seriesPlan.stepBackend', { backend: backendLabel(catalog, value.backend) });
    case 'none': return t('taskForm.seriesPlan.noFallback');
    case 'mixed': return '';
  }
}

/**
 * The inherit entry of a cell the pipeline sets: its words, and the pair to
 * draw when there is one. A fallback the pipeline turns off, a backend alone
 * or steps that differ draw no pair: the project's default would then read as
 * what applies, and it does not.
 */
export function stepInherit(catalog: BackendCatalog, value: StepDefault): { label: string; pair?: Pair } {
  switch (value.type) {
    case 'pair': return { label: t('taskForm.seriesPlan.fromPipeline', { value: pairLabel(value.pair)! }), pair: value.pair };
    case 'model': return { label: t('taskForm.seriesPlan.fromPipeline', { value: value.model }) };
    case 'backend':
      return { label: t('taskForm.seriesPlan.fromPipelineBackend', { backend: backendLabel(catalog, value.backend) }) };
    case 'none': return { label: t('taskForm.seriesPlan.fromPipelineNoFallback') };
    case 'mixed':
      return {
        label: t('taskForm.seriesPlan.fromPipelineMixed', {
          steps: value.steps.map((s) => `${t(`kanbanPipelines.kind.${s.kind}`)}: ${
            s.value ? stepValueText(catalog, s.value) : t('taskForm.seriesPlan.stepUnset')}`).join(', '),
        }),
      };
  }
}

/** The pair a cell shows when nothing is picked: the pipeline's when it sets
 *  one, nothing when it sets something else, the resolved default otherwise. */
function inheritedPair(step: StepDefault | undefined, resolved: string | undefined): Pair | undefined {
  if (step) return step.type === 'pair' ? step.pair : undefined;
  return parsePair(resolved);
}

/** A "role: model ▾ | fallback ▾" row. Shared by the general settings and a
 *  group's: only the inherit labels differ. */
function RoleRow({
  role,
  catalog,
  main,
  fallback,
  onMain,
  onFallback,
  inheritMain,
  inheritFallback,
  inheritMainPair,
  inheritFallbackPair,
  runningModel,
  surface,
  readOnly,
  disabled,
}: {
  role: SeriesPlanRole;
  catalog: BackendCatalog;
  main: Pair | undefined;
  fallback: Pair | undefined;
  onMain: (v: Pair | undefined) => void;
  onFallback: (v: Pair | undefined) => void;
  inheritMain: string;
  inheritFallback: string;
  inheritMainPair?: Pair;
  inheritFallbackPair?: Pair;
  /** The model shown instead of the menu when the role cannot be changed. */
  runningModel?: string;
  surface?: 'card' | 'inset';
  /** Read values, not menus: a group that follows the general settings. */
  readOnly?: boolean;
  disabled: boolean;
}) {
  const running = parsePair(runningModel);
  const staticCell = (pair: Pair | undefined, fallbackText: string, title: string) => (
    <span className={cn('flex h-8 min-w-0 flex-1 items-center rounded px-2 text-[11.5px]', surface === 'inset' ? INSET : VEIL)} title={title}>
      {pair ? <PairView catalog={catalog} pair={pair} muted /> : <span className="truncate text-muted-foreground">{fallbackText}</span>}
    </span>
  );
  return (
    <div className="flex items-center gap-2">
      <span className="w-[76px] shrink-0 text-[12px] font-medium sm:w-[92px]">{t(ROLE_LABEL[role])}</span>
      {readOnly ? (
        staticCell(main ?? inheritMainPair, inheritMain, t('taskForm.seriesPlan.mainModel'))
      ) : MAIN_EDITABLE[role] ? (
        <ModelSelect
          catalog={catalog}
          value={main}
          onChange={onMain}
          inheritLabel={inheritMain}
          inheritPair={inheritMainPair}
          surface={surface}
          disabled={disabled}
          title={t('taskForm.seriesPlan.mainModel')}
        />
      ) : (
        <span
          className={cn('flex h-8 min-w-0 flex-1 items-center truncate rounded px-2 text-[11.5px] text-muted-foreground', VEIL)}
          title={t('taskForm.seriesPlan.runningModel')}
        >
          {/* The daemon hands `backend / model`: drawn like any pair, never the raw account id. */}
          {running
            ? <PairView catalog={catalog} pair={running} muted />
            : runningModel ?? t('taskForm.seriesPlan.runningMission')}
        </span>
      )}
      {readOnly ? (
        staticCell(fallback ?? inheritFallbackPair, inheritFallback, t('taskForm.seriesPlan.fallbackTitle'))
      ) : (
        <ModelSelect
          catalog={catalog}
          value={fallback}
          onChange={onFallback}
          inheritLabel={inheritFallback}
          inheritPair={inheritFallbackPair}
          surface={surface}
          disabled={disabled}
          title={t('taskForm.seriesPlan.fallbackTitle')}
        />
      )}
    </div>
  );
}

/** What each cell SHOWS: the pick, else the pair it inherits. A preset saves
 *  that, not the picks alone — a column showing the defaults is not empty. */
function shownPicks(
  roles: readonly SeriesPlanRole[],
  picks: Picks,
  inherited: (role: SeriesPlanRole, column: PresetColumn) => Pair | undefined,
): Picks {
  const shown: Picks = {};
  for (const role of roles) {
    for (const column of ['main', 'fallback'] as const) {
      const key = `${role}:${column}`;
      const pair = picks[key] ?? inherited(role, column);
      if (pair) shown[key] = pair;
    }
  }
  return shown;
}

/** The matrix's column titles; `save` paints the floppy that stores a column as a preset, beside its title. */
function RowsHeader({ save }: { save?: (column: PresetColumn) => ReactNode }) {
  return (
    <div className="flex items-center gap-2 px-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
      <span className="w-[76px] shrink-0 sm:w-[92px]">{t('taskForm.seriesPlan.role')}</span>
      <span className="flex min-w-0 flex-1 items-center justify-between gap-1">{t('taskForm.seriesPlan.model')}{save?.('main')}</span>
      <span className="flex min-w-0 flex-1 items-center justify-between gap-1">{t('taskForm.seriesPlan.fallback')}{save?.('fallback')}</span>
    </div>
  );
}

function VoletList({ volets, numbers, tags }: {
  volets: ReadonlyArray<{ volet: SeriesPlanVolet; index: number }>;
  numbers?: boolean;
  /** Shows each part's group beside it. */
  tags?: boolean;
}) {
  return (
    <ol className="flex flex-col gap-2">
      {volets.map(({ volet: v, index: i }) => (
        <li key={`${i}-${v.title}`} className="text-[12px] leading-relaxed">
          {numbers !== false && (
            <>
              <span className="text-[10.5px] tabular-nums text-muted-foreground">{i + 1}.</span>{' '}
            </>
          )}
          <span className="font-medium">{v.title}</span>
          {v.description && <span className="text-muted-foreground"> — {v.description}</span>}
          {tags && v.group && (
            <span className="ml-1.5 rounded bg-foreground/[0.06] px-1.5 py-px text-[10px] text-muted-foreground dark:bg-foreground/10" data-testid="part-group">
              {v.group}
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}

/** Two buttons, not a switch: "follow the general settings" and "set this
 *  group" are two states we want to READ, named. */
function GroupModeToggle({
  custom,
  disabled,
  onOverride,
  onSync,
}: {
  custom: boolean;
  disabled: boolean;
  onOverride: () => void;
  onSync: () => void;
}) {
  const cell = (active: boolean) =>
    cn(
      'flex-1 rounded px-2.5 py-1.5 text-[11.5px] font-medium transition-colors',
      FOCUS_RING,
      active ? ACTIVE : cn('text-foreground/70', VEIL, VEIL_HOVER),
      disabled && 'cursor-default opacity-60',
    );
  return (
    <div className="flex gap-1.5" role="group" aria-label={t('taskForm.seriesPlan.groups.modeLabel')}>
      <button type="button" aria-pressed={!custom} disabled={disabled} onClick={onSync} className={cell(!custom)} data-group-mode="sync">
        {t('taskForm.seriesPlan.groups.sync')}
      </button>
      <button type="button" aria-pressed={custom} disabled={disabled} onClick={onOverride} className={cell(custom)} data-group-mode="override">
        {t('taskForm.seriesPlan.groups.override')}
      </button>
    </div>
  );
}

/** A group of parts: a collapsible whose header says whether it FOLLOWS the
 *  general settings or has its own, and which holds its parts then one row per
 *  role that can be set in this mode.
 *
 *  Two states, readable without opening: "General settings" (the group
 *  follows what is chosen below, and will follow it if it changes) or "Own
 *  models" (at least one setting made, or the group was opened for settings).
 *  Going back to "General settings" clears the group's settings.
 *
 *  Collapsed by default; one group is open at a time. */
function GroupSection({
  name,
  volets,
  roles,
  catalog,
  picks,
  generalPicks,
  defaults,
  open,
  custom,
  onToggle,
  onPick,
  onOverride,
  onSync,
  onApplyPreset,
  pipelineControl,
  pipelineName: followed,
  stepCell,
  presetPipelines,
  savePipeline,
  unsure = [],
  disabled,
}: {
  name: string;
  volets: ReadonlyArray<{ volet: SeriesPlanVolet; index: number }>;
  roles: readonly SeriesPlanGroupRole[];
  catalog: BackendCatalog;
  picks: Picks;
  generalPicks: Picks;
  defaults: SeriesPlanDefaults | undefined;
  open: boolean;
  /** The group has its own models (a setting made, or opened for settings). */
  custom: boolean;
  onToggle: () => void;
  onPick: (key: string, value: Pair | undefined) => void;
  onOverride: () => void;
  onSync: () => void;
  /** A preset applied to one of the group's columns: the group switches to its own models. */
  onApplyPreset: (column: PresetColumn, pairs: Partial<Record<SeriesPlanRole, Pair>>, pipeline?: string) => void;
  /** The group's own pipeline picker, when the series allows one. */
  pipelineControl?: ReactNode;
  /** The pipeline the group follows when it is not the series one. */
  pipelineName?: string;
  /** What the steps of the group's pipeline set for a role's cell, if anything. */
  stepCell: (role: SeriesPlanGroupRole, column: PresetColumn) => StepDefault | undefined;
  /** How a preset in the group selects a pipeline; absent when it cannot. */
  presetPipelines?: PresetPipelines;
  /** The pipeline the group's roles are chosen for, stored with a preset. */
  savePipeline?: { id: string; name: string };
  /** Rows whose fallback cannot run as shown: said under the rows. */
  unsure?: readonly UnsureGroupFallback[];
  disabled: boolean;
}) {
  const panelId = useId();
  // The header summary only names what will apply: a setting on a role absent
  // from the chosen mode is ignored on send, it does not count.
  const summary = roles.flatMap((role) => {
    const main = picks[`${role}:main`];
    const fb = picks[`${role}:fallback`];
    if (!main && !fb) return [];
    const parts = [main ? pairText(catalog, main) : undefined, fb ? t('taskForm.seriesPlan.groups.fallbackSummary', { value: pairText(catalog, fb) }) : undefined].filter(Boolean);
    return [`${t(ROLE_LABEL[role])} · ${parts.join(', ')}`];
  });
  const status = custom ? t('taskForm.seriesPlan.groups.statusCustom') : t('taskForm.seriesPlan.groups.statusSync');
  return (
    // Open: the background fades and a thin primary outline takes over (the maintainer's
    // request, a deliberate exception to "borderless", limited to the open
    // group). `ring-inset`: the outline stays inside the box, nothing clips it.
    <section
      className={cn('rounded-md transition-shadow', open ? 'ring-1 ring-inset ring-primary' : VEIL)}
      data-group-state={custom ? 'custom' : 'sync'}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        data-group-header
        onClick={onToggle}
        className={cn(
          'flex w-full items-center gap-2.5 rounded-md px-3 py-2.5 text-left transition-colors',
          VEIL_HOVER,
          FOCUS_RING,
        )}
      >
        <ChevronRight
          aria-hidden
          className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')}
        />
        <span className="min-w-0 flex-1 leading-tight">
          <span className="flex items-baseline gap-1.5">
            <span className="truncate text-[12.5px] font-medium">{name}</span>
            <span className="shrink-0 text-[10.5px] tabular-nums text-muted-foreground">
              {t('taskForm.seriesPlan.groups.count', { count: volets.length })}
            </span>
            {followed && (
              <span className="truncate text-[10.5px] text-primary" data-testid="group-pipeline">
                {t('taskForm.seriesPlan.groups.follows', { name: followed })}
              </span>
            )}
          </span>
          <span
            data-testid="group-summary"
            className={cn('mt-0.5 block truncate text-[10.5px]', summary.length > 0 ? 'text-foreground/75' : 'text-muted-foreground')}
          >
            {summary.length > 0 ? summary.join(' — ') : custom ? t('taskForm.seriesPlan.groups.customEmpty') : t('taskForm.seriesPlan.groups.inherits')}
          </span>
        </span>
        <span
          data-testid="group-status"
          className={cn(
            'shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium',
            custom ? 'bg-primary/15 text-primary dark:bg-primary/25' : 'bg-foreground/[0.06] text-muted-foreground dark:bg-foreground/10',
          )}
        >
          {status}
        </span>
      </button>
      {open && (
        <div id={panelId} className="flex flex-col gap-4 px-3 pb-3.5 pt-1">
          <div className={cn('rounded-md px-3 py-2.5', VEIL)} data-testid="group-volets">
            <VoletList volets={volets} />
          </div>
          {pipelineControl}
          {roles.length > 0 ? (
            <>
              <GroupModeToggle custom={custom} disabled={disabled} onOverride={onOverride} onSync={onSync} />
              <div className="flex flex-col gap-2.5">
                <PlanPresetBar
                  catalog={catalog}
                  roles={{ main: roles, fallback: roles }}
                  onApply={onApplyPreset}
                  pipelines={presetPipelines}
                  disabled={disabled}
                />
                <RowsHeader
                  save={(column) => (
                    <PresetSaveButton
                      catalog={catalog}
                      column={column}
                      roles={roles}
                      picks={shownPicks(roles, picks, (role, col) =>
                        generalPicks[`${role}:${col}`]
                        ?? inheritedPair(
                          isGroupRole(role) ? stepCell(role, col) : undefined,
                          col === 'main' ? defaults?.[role]?.model : defaults?.[role]?.fallback,
                        ))}
                      pipeline={savePipeline}
                      disabled={disabled}
                    />
                  )}
                />
                {roles.map((role) => {
                  // The inherit option says what will REALLY apply to this
                  // group: the general setting chosen below if there is one,
                  // then the model the step of its pipeline sets, otherwise
                  // the default resolved by the orchestrator (the dispatcher's
                  // order: series setting, step, project role).
                  const def = defaults?.[role];
                  const generalMain = pairLabel(generalPicks[`${role}:main`]);
                  const generalFb = pairLabel(generalPicks[`${role}:fallback`]);
                  const stepMain = stepCell(role, 'main');
                  const stepFb = stepCell(role, 'fallback');
                  return (
                    <RoleRow
                      key={role}
                      role={role}
                      catalog={catalog}
                      main={picks[`${role}:main`]}
                      fallback={picks[`${role}:fallback`]}
                      onMain={(v) => onPick(`${role}:main`, v)}
                      onFallback={(v) => onPick(`${role}:fallback`, v)}
                      inheritMain={
                        generalMain
                          ? t('taskForm.seriesPlan.groups.inheritGeneral', { value: generalMain })
                          : stepMain
                            ? stepInherit(catalog, stepMain).label
                            : def?.model
                              ? t('taskForm.seriesPlan.current', { value: def.model })
                              : t('taskForm.seriesPlan.inheritRole')
                      }
                      inheritFallback={
                        generalFb
                          ? t('taskForm.seriesPlan.groups.inheritGeneral', { value: generalFb })
                          : stepFb
                            ? stepInherit(catalog, stepFb).label
                            : def?.fallback
                              ? t('taskForm.seriesPlan.current', { value: def.fallback })
                              : t('taskForm.seriesPlan.noFallback')
                      }
                      inheritMainPair={generalPicks[`${role}:main`] ?? inheritedPair(stepMain, def?.model)}
                      inheritFallbackPair={generalPicks[`${role}:fallback`] ?? inheritedPair(stepFb, def?.fallback)}
                      readOnly={!custom}
                      disabled={disabled}
                    />
                  );
                })}
              </div>
              {unsure.map(({ role, seriesRole }) => (
                <div
                  key={`${role}:${seriesRole}`}
                  role="status"
                  className="rounded-md bg-amber-500/10 px-2.5 py-1.5 text-[11.5px] text-foreground/80"
                  data-testid="group-fallback-unsure"
                >
                  {t('taskForm.seriesPlan.groups.fallbackUnsure', { role: t(ROLE_LABEL[role]), other: t(ROLE_LABEL[seriesRole]) })}
                </div>
              ))}
            </>
          ) : (
            <div className="text-[11px] text-muted-foreground">{t('taskForm.seriesPlan.groups.noRolesInMode')}</div>
          )}
        </div>
      )}
    </section>
  );
}

/** Sets or removes (inherit) a selection, without mutating the table. */
function withPick(picks: Picks, key: string, value: Pair | undefined): Picks {
  const next = { ...picks };
  if (value) next[key] = value;
  else delete next[key];
  return next;
}

/** Lays a preset's pairs on a column; a role the preset does not set keeps
 *  its selection. */
function withPairs(picks: Picks, column: PresetColumn, pairs: Partial<Record<SeriesPlanRole, Pair>>): Picks {
  const next = { ...picks };
  for (const [role, pair] of Object.entries(pairs)) {
    if (pair) next[`${role}:${column}`] = pair;
  }
  return next;
}

/** Reads the settings of a selections table for the given roles; a row with
 *  nothing set does not appear. */
function collectRoles<R extends SeriesPlanRole>(
  picks: Picks,
  roles: readonly R[],
): Partial<Record<R, SeriesPlanRoleConfig>> {
  const out: Partial<Record<R, SeriesPlanRoleConfig>> = {};
  for (const role of roles) {
    const cfg: SeriesPlanRoleConfig = {};
    if (MAIN_EDITABLE[role]) {
      const main = picks[`${role}:main`];
      if (main) {
        cfg.backend = main.backend;
        cfg.model = main.model;
      }
    }
    const fb = picks[`${role}:fallback`];
    if (fb) {
      cfg.fallbackBackend = fb.backend;
      cfg.fallbackModel = fb.model;
    }
    if (Object.keys(cfg).length > 0) out[role] = cfg;
  }
  return out;
}

/** The picks `collectRoles` would send for these roles, still as picks: what
 *  a group inherits and a preset saves is what the answer carries, never a
 *  pick left on a role the current pipeline hides. */
export function activeRolePicks(picks: Picks, roles: readonly SeriesPlanRole[]): Picks {
  const out: Picks = {};
  for (const role of roles) {
    const main = picks[`${role}:main`];
    if (main && MAIN_EDITABLE[role]) out[`${role}:main`] = main;
    const fb = picks[`${role}:fallback`];
    if (fb) out[`${role}:fallback`] = fb;
  }
  return out;
}

/** The placeholder the daemon writes when the title gives no usable name. */
const UNNAMED_TOPIC = '<topic>';

/** What the field holds: the name without the prefix the project imposes. */
export function branchTopic(landing: SeriesPlanLanding): string {
  if (landing.branch.endsWith(UNNAMED_TOPIC)) return '';
  return landing.branch.startsWith(landing.prefix) ? landing.branch.slice(landing.prefix.length) : landing.branch;
}

/** The full name a typed topic stands for, written the daemon's way. */
export function branchFullName(topic: string, prefix: string): string {
  const name = topic.trim();
  return name.startsWith(prefix) ? name : `${prefix}${name}`;
}

/** The branch the job ends up in, for a payload older than `target`. */
export function landingTarget(landing: SeriesPlanLanding): string {
  if (landing.target) return landing.target;
  const slash = landing.base_ref.indexOf('/');
  return landing.mode !== 'local' && slash > 0 ? landing.base_ref.slice(slash + 1) : landing.base_ref;
}

/**
 * The landing the card shows once its pipelines are chosen: a pipeline that
 * opens a pull request (`open_pr`) lands the job of a project that merges
 * locally through one, as the daemon plans it (`plan-landing.ts`), so the
 * field reads as in a project that lands through pull requests.
 */
export function landingForPipeline(landing: SeriesPlanLanding, opensPr: boolean): SeriesPlanLanding {
  if (!opensPr || landing.mode !== 'local' || !landing.pull_request) return landing;
  const { refusal } = landing.pull_request;
  return {
    ...landing, mode: 'pr', base_ref: landing.pull_request.base_ref, target: landingTarget(landing),
    viaPipeline: refusal ? { refusal } : {},
  };
}

/** A project without `mode` is one the field already knew: pull requests. */
export function landsThroughPr(landing: SeriesPlanLanding): boolean {
  return landing.mode !== 'local';
}

/** The repository's branches a job may start from: never its target, which
 *  the daemon refuses. */
export function startableBranches(landing: SeriesPlanLanding): string[] {
  const target = landingTarget(landing);
  const names = (landing.branches ?? []).map((b) => b.name).filter((name) => name !== target);
  // The job under way is offered first, even when the list was cut short.
  return landing.continues ? [landing.branch, ...names.filter((name) => name !== landing.branch)] : names;
}

/** The branch kind the form opens on: the job under way is an existing branch. */
export function initialBranchKind(landing: SeriesPlanLanding, drafted?: SeriesPlanBranch['kind']): SeriesPlanBranch['kind'] {
  return drafted ?? (landing.continues ? 'existing' : 'new');
}

/** The picked branch is the job under way: nothing to ask the daemon. */
function carriesOn(landing: SeriesPlanLanding, kind: SeriesPlanBranch['kind'], picked: string): boolean {
  return landing.continues === true && kind === 'existing' && picked === landing.branch;
}

/** Beyond this many branches, the list gets a search field. */
const BRANCH_SEARCH_FROM = 8;

/** The daemon's verdict on the name in the field. */
export type BranchCheck =
  | { state: 'ok'; branch: string }
  | { state: 'refused'; message: string }
  /** Typed, not judged yet; or the check could not answer (the daemon judges at launch). */
  | { state: 'pending' };

function initialBranchCheck(landing: SeriesPlanLanding, kind: SeriesPlanBranch['kind'], topic: string, picked: string): BranchCheck {
  if (carriesOn(landing, kind, picked)) return { state: 'ok', branch: landing.branch };
  if (kind === 'existing') {
    return picked === '' ? { state: 'refused', message: t('taskForm.seriesPlan.branch.pickExisting') } : { state: 'pending' };
  }
  if (landing.refusal) return { state: 'refused', message: t('apiErrors.plan_branch_refused', { detail: landing.refusal }) };
  if (topic === '') return { state: 'refused', message: t('taskForm.seriesPlan.branch.empty') };
  if (topic !== branchTopic(landing)) return { state: 'pending' };
  return { state: 'ok', branch: landing.branch };
}

/** Asks the daemon what the name would become; `pending` when it cannot say. */
async function checkBranch(project: string, branch: string, kind: SeriesPlanBranch['kind']): Promise<BranchCheck> {
  try {
    const res = await fetch(`/api/ui/projects/${encodeURIComponent(project)}/integration/branch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch, kind }),
    });
    const body: unknown = await res.json().catch(() => null);
    if (res.ok && body && typeof (body as { branch?: unknown }).branch === 'string') {
      return { state: 'ok', branch: (body as { branch: string }).branch };
    }
    if (res.status === 400) return { state: 'refused', message: apiErrorMessage(body, { status: res.status }) };
  } catch { /* offline: the daemon checks the name again at launch */ }
  return { state: 'pending' };
}

/**
 * The branch the answer names. The job under way is picked as `existing`, so
 * the daemon takes it without a prefix: it keeps the kind it recorded, and a
 * project that merges locally needs the branch named to keep its job on it.
 */
export function answerBranch(
  landing: SeriesPlanLanding, kind: SeriesPlanBranch['kind'], topic: string, picked: string,
): SeriesPlanBranch {
  return kind === 'existing' ? { kind, name: picked } : { kind, name: branchFullName(topic, landing.prefix) };
}

/** Two or three exclusive choices side by side, the chosen one filled. */
function Segmented<V extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  testId,
}: {
  label: string;
  value: V;
  options: ReadonlyArray<{ value: V; label: string; title?: string }>;
  onChange: (value: V) => void;
  disabled: boolean;
  testId: string;
}) {
  return (
    <div role="group" aria-label={label} className={cn('flex min-w-0 flex-1 flex-wrap gap-1 rounded p-0.5', INSET)} data-testid={testId}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={o.value === value}
          disabled={disabled}
          title={o.title}
          onClick={() => onChange(o.value)}
          data-value={o.value}
          className={cn(
            'min-w-0 flex-1 truncate rounded px-2 py-1 text-[11.5px] transition-colors',
            FOCUS_RING,
            o.value === value ? ACTIVE : VEIL_HOVER,
            disabled && 'cursor-default opacity-70',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** The repository's branches, newest first, filtered by a search field when long. */
function ExistingBranchList({
  branches,
  picked,
  onPick,
  disabled,
  invalid,
}: {
  branches: string[];
  picked: string;
  onPick: (name: string) => void;
  disabled: boolean;
  invalid: boolean;
}) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const shown = needle === '' ? branches : branches.filter((name) => name.toLowerCase().includes(needle));
  if (branches.length === 0) {
    return <span className="text-[11.5px] text-muted-foreground" data-testid="plan-branch-none">{t('taskForm.seriesPlan.branch.noBranches')}</span>;
  }
  return (
    <div className={cn('flex min-w-0 flex-1 flex-col gap-1 rounded p-1', INSET, invalid && 'ring-1 ring-inset ring-destructive/60')}>
      {branches.length > BRANCH_SEARCH_FROM && (
        <input
          type="search"
          value={query}
          disabled={disabled}
          spellCheck={false}
          autoComplete="off"
          placeholder={t('taskForm.seriesPlan.branch.search')}
          aria-label={t('taskForm.seriesPlan.branch.search')}
          onChange={(e) => setQuery(e.target.value)}
          className={cn('h-7 w-full rounded px-2 text-[12px] outline-none placeholder:text-muted-foreground/60', VEIL)}
          data-testid="plan-branch-search"
        />
      )}
      <div role="listbox" aria-label={t('taskForm.seriesPlan.branch.existingList')} className="flex max-h-40 flex-col overflow-y-auto" data-testid="plan-branch-list">
        {shown.map((name) => (
          <button
            key={name}
            type="button"
            role="option"
            aria-selected={name === picked}
            disabled={disabled}
            onClick={() => onPick(name)}
            className={cn(
              'flex min-w-0 items-center gap-1.5 rounded px-2 py-1 text-left text-[12px] transition-colors',
              FOCUS_RING,
              name === picked ? ACTIVE : VEIL_HOVER,
            )}
          >
            <GitBranch aria-hidden className="size-3 shrink-0" />
            <span className="truncate">{name}</span>
          </button>
        ))}
        {shown.length === 0 && (
          <span className="px-2 py-1 text-[11.5px] text-muted-foreground">{t('taskForm.seriesPlan.branch.noMatch')}</span>
        )}
      </div>
    </div>
  );
}

/** The folded summary's destination: "merged into main", "PR to main", "kept on the branch". */
export function finishSummary(landing: SeriesPlanLanding, finish: SeriesPlanFinish): string {
  if (finish === 'keep') return t('taskForm.seriesPlan.branch.summaryKeep');
  const target = landingTarget(landing);
  return landsThroughPr(landing)
    ? t('taskForm.seriesPlan.branch.summaryPr', { target })
    : t('taskForm.seriesPlan.branch.summaryMerge', { target });
}

/**
 * The job's branch and where it ends up, folded under "Advanced": most plans
 * keep the new branch the agent proposed, merged into the target. A new name
 * takes the project's prefix, which is not typed; an existing branch is picked
 * from the repository's list. The daemon judges every name
 * (`POST …/integration/branch`), so the field never accepts one the plan's
 * answer would refuse.
 */
function BranchField({
  landing,
  kind,
  onKind,
  topic,
  onTopic,
  picked,
  onPicked,
  finish,
  onFinish,
  check,
  resolvesIssues,
  onResolvesIssues,
  disabled,
}: {
  landing: SeriesPlanLanding;
  kind: SeriesPlanBranch['kind'];
  onKind: (kind: SeriesPlanBranch['kind']) => void;
  topic: string;
  onTopic: (topic: string) => void;
  picked: string;
  onPicked: (name: string) => void;
  finish: SeriesPlanFinish;
  onFinish: (finish: SeriesPlanFinish) => void;
  check: BranchCheck;
  resolvesIssues: boolean;
  onResolvesIssues: (value: boolean) => void;
  disabled: boolean;
}) {
  const panelId = useId();
  const resolvesId = useId();
  // A name to fix opens the field: folded, the error would stay unseen.
  const [open, setOpen] = useState(() => check.state === 'refused');
  useEffect(() => { if (check.state === 'refused') setOpen(true); }, [check.state]);
  const pr = landsThroughPr(landing);
  const target = landingTarget(landing);
  const typed = branchFullName(topic, landing.prefix);
  const named = kind === 'existing' ? picked : typed;
  const shown = check.state === 'ok' ? check.branch : named;
  const refused = check.state === 'refused';
  const continuing = carriesOn(landing, kind, picked);
  // The box only means something with a pull request that closes issues.
  const offersResolves = pr && finish === 'merge';
  const labelClass = 'w-[76px] shrink-0 text-[12px] font-medium sm:w-[92px]';
  const hintClass = 'text-[10.5px] sm:pl-[100px]';
  return (
    <section className={cn('rounded-md', VEIL)} data-testid="plan-branch">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className={cn('flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors', VEIL_HOVER, FOCUS_RING)}
      >
        <ChevronRight aria-hidden className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <span className="shrink-0 text-[12px] font-medium">{t('taskForm.seriesPlan.branch.advanced')}</span>
        <span className="flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
          <GitBranch aria-hidden className="size-3 shrink-0" />
          <span className="truncate" data-testid="plan-branch-summary">{shown || t('taskForm.seriesPlan.branch.unpicked')}</span>
          <span className="shrink-0" data-testid="plan-finish-summary">· {finishSummary(landing, finish)}</span>
          {/* Folded, the ticked box would go unseen: the summary says it. */}
          {offersResolves && resolvesIssues && (
            <span className="ml-1 inline-flex shrink-0 items-center gap-1 text-foreground/75" data-testid="plan-resolves-summary" title={t('taskForm.seriesPlan.branch.resolvesIssues')}>
              <CircleCheck aria-hidden className="size-3" />{t('taskForm.seriesPlan.branch.resolvesIssuesSummary')}
            </span>
          )}
        </span>
      </button>
      {landing.viaPipeline && (
        <p className="m-0 px-2.5 pb-2 text-[11px] text-muted-foreground" data-testid="plan-pipeline-pr">
          {t('taskForm.seriesPlan.branch.pipelinePr', { target })}
          {landing.viaPipeline.refusal && (
            <span role="alert" className="block text-destructive">
              {t('taskForm.seriesPlan.branch.pipelinePrRefused', { detail: landing.viaPipeline.refusal })}
            </span>
          )}
        </p>
      )}
      {open && (
        <div id={panelId} className="flex flex-col gap-1.5 px-2.5 pb-2.5">
          <div className="flex items-center gap-2">
            <span className={labelClass}>{t('taskForm.seriesPlan.branch.label')}</span>
            <Segmented
              label={t('taskForm.seriesPlan.branch.kindLabel')}
              value={kind}
              options={[
                { value: 'new', label: t('taskForm.seriesPlan.branch.kindNew') },
                { value: 'existing', label: t('taskForm.seriesPlan.branch.kindExisting') },
              ]}
              onChange={onKind}
              disabled={disabled}
              testId="plan-branch-kind"
            />
          </div>
          <div className="flex items-start gap-2 sm:pl-[100px]">
            {kind === 'existing' ? (
              <ExistingBranchList
                branches={startableBranches(landing)}
                picked={picked}
                onPick={onPicked}
                disabled={disabled}
                invalid={refused}
              />
            ) : (
              <div
                className={cn(
                  'flex h-8 min-w-0 flex-1 items-center rounded px-2 text-[12px]',
                  INSET,
                  refused && 'ring-1 ring-inset ring-destructive/60',
                )}
              >
                <span className="shrink-0 text-muted-foreground" data-testid="plan-branch-prefix">{landing.prefix}</span>
                <input
                  aria-label={t('taskForm.seriesPlan.branch.label')}
                  value={topic}
                  disabled={disabled}
                  spellCheck={false}
                  autoComplete="off"
                  aria-invalid={refused}
                  onChange={(e) => onTopic(e.target.value)}
                  className="min-w-0 flex-1 bg-transparent outline-none disabled:opacity-70"
                  data-testid="plan-branch-input"
                />
              </div>
            )}
          </div>
          {refused ? (
            <span role="alert" className={cn(hintClass, 'text-destructive')} data-testid="plan-branch-error">{check.message}</span>
          ) : kind === 'new' && check.state === 'ok' && check.branch !== typed ? (
            <span className={cn(hintClass, 'text-muted-foreground')}>
              {t('taskForm.seriesPlan.branch.createdAs', { branch: check.branch })}
            </span>
          ) : continuing ? (
            <span className={cn(hintClass, 'text-muted-foreground')} data-testid="plan-branch-continues">{t('taskForm.seriesPlan.branch.continues')}</span>
          ) : null}
          <div className="flex items-center gap-2 pt-1">
            <span className={labelClass}>{t('taskForm.seriesPlan.branch.finishLabel')}</span>
            <Segmented
              label={t('taskForm.seriesPlan.branch.finishLabel')}
              value={finish}
              options={[
                {
                  value: 'merge',
                  label: pr ? t('taskForm.seriesPlan.branch.finishPr', { target }) : t('taskForm.seriesPlan.branch.finishMerge', { target }),
                },
                { value: 'keep', label: t('taskForm.seriesPlan.branch.finishKeep'), title: t('taskForm.seriesPlan.branch.finishKeepHint') },
              ]}
              onChange={onFinish}
              disabled={disabled}
              testId="plan-finish"
            />
          </div>
          {offersResolves && (
            <div className="flex items-center gap-2 pt-1 sm:pl-[100px]" title={t('taskForm.seriesPlan.branch.resolvesIssuesHint')}>
              <input
                id={resolvesId}
                type="checkbox"
                checked={resolvesIssues}
                disabled={disabled}
                onChange={(e) => onResolvesIssues(e.target.checked)}
                className="size-3.5 shrink-0 accent-primary"
                data-testid="plan-resolves-issues"
              />
              <label htmlFor={resolvesId} className="text-[12px]">{t('taskForm.seriesPlan.branch.resolvesIssues')}</label>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** A numbered section title of the card, with a muted hint after it. */
function SectionTitle({ n, title, hint }: { n: number; title: string; hint?: string }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="grid size-4 shrink-0 place-items-center self-center rounded-full bg-primary/15 text-[10px] font-semibold tabular-nums text-primary">
        {n}
      </span>
      <span className="text-[12.5px] font-semibold">{title}</span>
      {hint && <span className="text-[11px] text-muted-foreground">{hint}</span>}
    </div>
  );
}

/** One pipeline of the list: a radio-like row with its name, whether it is a
 *  built-in or the person's own, what it does, its chain, and a link to the
 *  editor beside it (never inside the button). */
function PipelineRow({
  option, active, disabled, onPick, href,
}: {
  option: PlanPipelineOption;
  active: boolean;
  disabled: boolean;
  onPick: () => void;
  href: string;
}) {
  const key = BUILTIN_KEYS[option.id];
  const builtin = option.builtin && key !== undefined;
  return (
    <div className={cn('flex items-stretch gap-1 rounded-md', active ? 'ring-1 ring-inset ring-primary' : VEIL)} data-pipeline={option.id}>
      <button
        type="button"
        role="radio"
        aria-checked={active}
        aria-pressed={active}
        title={builtin ? t(`taskForm.seriesPlan.modes.${key}.title`) : pipelineName(option)}
        disabled={disabled}
        onClick={onPick}
        className={cn(
          'flex min-w-0 flex-1 items-start gap-2 rounded-md px-2.5 py-2 text-left transition-colors',
          FOCUS_RING,
          !active && VEIL_HOVER,
          disabled && 'cursor-default opacity-70',
        )}
      >
        <span
          aria-hidden
          className={cn(
            'mt-0.5 grid size-3.5 shrink-0 place-items-center rounded-full',
            active ? 'bg-primary' : 'bg-foreground/[0.12]',
          )}
        >
          {active && <span className="size-1.5 rounded-full bg-primary-foreground" />}
        </span>
        <span className="min-w-0 flex-1 leading-tight">
          <span className="flex flex-wrap items-baseline gap-1.5">
            <span className="text-[12px] font-medium">{pipelineName(option)}</span>
            <span
              className={cn(
                'rounded px-1.5 py-px text-[9.5px] font-medium',
                option.builtin ? 'bg-foreground/[0.06] text-muted-foreground dark:bg-foreground/10' : 'bg-primary/15 text-primary dark:bg-primary/25',
              )}
            >
              {t(option.builtin ? 'kanbanPipelines.badge.builtin' : 'kanbanPipelines.badge.mine')}
            </span>
          </span>
          {builtin && (
            <span className="mt-0.5 block text-[10.5px] text-muted-foreground">{t(`taskForm.seriesPlan.modes.${key}.detail`)}</span>
          )}
          <span className="mt-0.5 block text-[10.5px] text-foreground/70" data-testid="pipeline-chain">{chainText(option)}</span>
        </span>
      </button>
      {/* A new tab: the card stays where the person left it. */}
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className={cn('flex shrink-0 items-center gap-0.5 self-center rounded px-2 py-1 text-[10.5px] text-muted-foreground transition-colors hover:text-primary', FOCUS_RING)}
        data-testid="pipeline-view"
      >
        {t('taskForm.seriesPlan.pipeline.view')}
        <ArrowUpRight aria-hidden className="size-3" />
      </a>
    </div>
  );
}

/** The pipeline a group follows: the series one by default, any other but
 *  `code-group`, whose grouped merge gathers the whole job. */
function GroupPipelineSelect({
  group, series, value, options, onChange, roles, disabled,
}: {
  group: string;
  series: PlanPipelineOption;
  value: string;
  options: readonly PlanPipelineOption[];
  onChange: (id: string) => void;
  roles: readonly SeriesPlanGroupRole[];
  disabled: boolean;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1" data-testid="group-pipeline-select">
      <div className="flex items-center gap-2">
        <label htmlFor={id} className="w-[76px] shrink-0 text-[12px] font-medium sm:w-[92px]">{t('taskForm.seriesPlan.pipeline.label')}</label>
        <select
          id={id}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          aria-label={t('taskForm.seriesPlan.pipeline.groupLabel', { group })}
          className={cn('h-8 min-w-0 flex-1 rounded px-2 text-[11.5px]', INSET, FOCUS_RING)}
        >
          <option value="">{t('taskForm.seriesPlan.pipeline.sameAsSeries', { name: pipelineName(series) })}</option>
          {options.filter((o) => o.id !== series.id).map((o) => (
            <option key={o.id} value={o.id}>{pipelineName(o)}</option>
          ))}
        </select>
      </div>
      {value !== '' && (
        <div className="text-[10.5px] text-muted-foreground sm:pl-[100px]">
          {t('taskForm.seriesPlan.pipeline.groupRoles', {
            roles: roles.map((role) => t(ROLE_LABEL[role])).join(', '),
          })}
        </div>
      )}
    </div>
  );
}

/** "What will happen", in plain words: where the parts run, the chain each
 *  follows (per group when a group has its own pipeline), and how the job
 *  lands. */
function PlanSummary({
  where, count, series, groups, landing, finish, branch,
}: {
  where: PlanWhere;
  count: number;
  series: PlanPipelineOption;
  groups: ReadonlyArray<{ name: string; count: number; pipeline: PlanPipelineOption | null }>;
  landing: SeriesPlanLanding | undefined;
  finish: SeriesPlanFinish;
  branch: string | undefined;
}) {
  const lines: string[] = [];
  if (where === 'kanban') {
    lines.push(t('taskForm.seriesPlan.summary.tasks', { count }));
    const own = groups.filter((g) => g.pipeline !== null);
    if (own.length === 0) {
      lines.push(t('taskForm.seriesPlan.summary.follows', { name: pipelineName(series), chain: chainText(series) }));
    } else {
      for (const g of own) {
        lines.push(t('taskForm.seriesPlan.summary.groupFollows', {
          group: g.name, count: g.count, name: pipelineName(g.pipeline!), chain: chainText(g.pipeline!),
        }));
      }
      const rest = count - own.reduce((sum, g) => sum + g.count, 0);
      if (rest > 0) {
        lines.push(t('taskForm.seriesPlan.summary.othersFollow', { count: rest, name: pipelineName(series), chain: chainText(series) }));
      }
    }
    if (!landing) lines.push(t('taskForm.seriesPlan.summary.wrapUp'));
    else if (finish === 'keep') lines.push(t('taskForm.seriesPlan.summary.wrapUpKeep', { branch: branch ?? landing.branch }));
    else if (landsThroughPr(landing)) lines.push(t('taskForm.seriesPlan.summary.wrapUpPr', { target: landingTarget(landing) }));
    else lines.push(t('taskForm.seriesPlan.summary.wrapUpMerge', { target: landingTarget(landing) }));
  } else {
    lines.push(t(where === 'here' ? 'taskForm.seriesPlan.summary.here' : 'taskForm.seriesPlan.summary.newMission', { count }));
    lines.push(t('taskForm.seriesPlan.summary.noKanban'));
  }
  return (
    <section className={cn('rounded-md px-3 py-2.5', VEIL)} data-testid="plan-summary">
      <div className="text-[12px] font-semibold">{t('taskForm.seriesPlan.summary.title')}</div>
      <ul className="mt-1 flex list-disc flex-col gap-0.5 pl-4 text-[11.5px] leading-snug text-foreground/80">
        {lines.map((line) => <li key={line}>{line}</li>)}
      </ul>
    </section>
  );
}

/**
 * The place and pipelines the card opens on. A draft (the person's own
 * choices, kept for the session) wins; else the pipelines the plan proposed,
 * which put the card on the Kanban; else `full`. Never more than the plan
 * says: no place or model is guessed from a pipeline.
 */
export function initialPipelines(
  form: Pick<SeriesPlanFormPayload, 'pipeline' | 'group_pipelines'>,
  draft: { mode: SeriesPlanMode; pipeline?: string; groupPipelines?: Record<string, string> } | null,
): { where: PlanWhere; pipeline: string; groups: Record<string, string> } {
  if (draft) {
    const { where, pipeline } = whereOfMode(draft.mode);
    return { where, pipeline: draft.pipeline ?? pipeline, groups: draft.groupPipelines ?? {} };
  }
  const fallback = whereOfMode(DEFAULT_SERIES_PLAN_MODE);
  const proposed = typeof form.pipeline === 'string' && form.pipeline !== '' ? form.pipeline : undefined;
  const groups = form.group_pipelines && typeof form.group_pipelines === 'object'
    ? Object.fromEntries(Object.entries(form.group_pipelines).filter(([, id]) => typeof id === 'string' && id !== 'code-group' && id !== (proposed ?? fallback.pipeline)))
    : {};
  // A group pipeline needs parts that are chains of their own: not under `code-group`.
  const groupsKept = proposed === 'code-group' ? {} : groups;
  if (proposed === undefined && Object.keys(groupsKept).length === 0) return { ...fallback, groups: {} };
  return { where: 'kanban', pipeline: proposed ?? fallback.pipeline, groups: groupsKept };
}

export function SeriesPlanForm({
  form,
  pending,
  busy,
  onSubmit,
  onCancel,
  missionId = null,
}: {
  form: SeriesPlanFormPayload;
  pending: boolean;
  busy: boolean;
  /** `false` when the answer did not reach the daemon: the draft is kept. */
  onSubmit: (answer: SeriesPlanAnswer) => void | boolean | Promise<boolean>;
  onCancel: () => void;
  /** Scope of the session draft (`lib/series-plan-draft.ts`); none without it. */
  missionId?: string | null;
}) {
  const catalog = useBackendCatalog();
  // A reload, or a card that expired and came back, starts from what the user
  // had already chosen. An answered card never reads it: it would show choices
  // that were not the ones sent.
  const [draft] = useState(() => (pending ? loadSeriesPlanDraft(sessionDraftStorage(), missionId, form) : null));
  /** Where the card opens: the draft, else the pipelines the plan proposed
   *  (the daemon kept only those the account may use; one the list does not
   *  have falls back to `full`, said), else `full`. */
  const [initial] = useState(() => initialPipelines(form, draft));
  const [where, setWhere] = useState<PlanWhere>(initial.where);
  /** The series pipeline, kept when the place changes: going back to the
   *  Kanban finds it again. */
  const [pipelineId, setPipelineId] = useState<string>(initial.pipeline);
  /** The pipeline a group follows instead of the series one. */
  const [groupPipelineIds, setGroupPipelineIds] = useState<Record<string, string>>(initial.groups);
  /** The account's pipelines: the built-ins show before (and without) them.
   *  A list that could not be read is not an empty one: a pipeline of the
   *  person's own stays selected, unresolved, until a retry reads it. */
  const [listed, setListed] = useState<{ state: PlanPipelineListState; pipelines: KanbanPipelineView[] }>({ state: 'loading', pipelines: [] });
  const [listAttempt, setListAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void listKanbanPipelines().then((read) => {
      if (!live) return;
      setListed((prev) => (read.ok ? { state: 'loaded', pipelines: read.value } : { state: 'failed', pipelines: prev.pipelines }));
    });
    return () => { live = false; };
  }, [listAttempt]);
  function retryList() {
    setListed((prev) => ({ ...prev, state: 'loading' }));
    setListAttempt((n) => n + 1);
  }
  /** Raw selections, keyed `${role}:main` / `${role}:fallback`. Kept flat and
   *  NEVER purged on a mode change: going back to a mode already visited must
   *  find its settings again. Filtering by mode happens on send, where only
   *  the roles of the chosen mode are read. */
  const [picks, setPicks] = useState<Picks>(() => draft?.picks ?? {});
  /** The same table, per group of parts. Same rules. */
  const [groupPicks, setGroupPicks] = useState<Record<string, Picks>>(() => draft?.groupPicks ?? {});
  /** One group open at a time: the UI stays compact (the maintainer's request). The
   *  header's summary and badge already say what each group carries. */
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  /** Groups opened for settings with nothing set yet: "Own models" shows from
   *  the click, not only at the first changed menu. */
  const [groupCustom, setGroupCustom] = useState<Record<string, boolean>>(() => draft?.groupCustom ?? {});
  const [note, setNote] = useState(() => draft?.note ?? '');
  const landing = form.landing;
  // The job under way opens picked among the existing branches; the person
  // may pick another one or name a new branch, which starts a new job.
  const [branchKind, setBranchKind] = useState<SeriesPlanBranch['kind']>(() =>
    (landing ? initialBranchKind(landing, draft?.branchKind) : 'new'));
  /** The new branch's topic, without the project's prefix. */
  const [topic, setTopic] = useState(() => (draft?.branch !== undefined ? draft.branch : landing && !landing.continues ? branchTopic(landing) : ''));
  /** The existing branch picked in the repository's list. */
  const [picked, setPicked] = useState(() => draft?.existing ?? (landing?.continues ? landing.branch : ''));
  const [finish, setFinish] = useState<SeriesPlanFinish>(() => (landing ? draft?.finish ?? landing.finish ?? 'merge' : 'merge'));
  const [branchCheck, setBranchCheck] = useState<BranchCheck>(() =>
    (landing ? initialBranchCheck(landing, branchKind, topic, picked) : { state: 'pending' }));
  const [resolvesIssues, setResolvesIssues] = useState(() => draft?.resolvesIssues === true);
  useEffect(() => {
    if (!landing || !pending) return;
    let name: string;
    if (carriesOn(landing, branchKind, picked)) { setBranchCheck({ state: 'ok', branch: landing.branch }); return; }
    if (branchKind === 'existing') {
      if (picked === '') { setBranchCheck({ state: 'refused', message: t('taskForm.seriesPlan.branch.pickExisting') }); return; }
      name = picked;
    } else {
      if (topic.trim() === '') { setBranchCheck({ state: 'refused', message: t('taskForm.seriesPlan.branch.empty') }); return; }
      // The opening already judged the proposal: no request until the name changes.
      if (topic === branchTopic(landing) && !landing.refusal) { setBranchCheck({ state: 'ok', branch: landing.branch }); return; }
      if (topic === branchTopic(landing) && landing.refusal) {
        setBranchCheck({ state: 'refused', message: t('apiErrors.plan_branch_refused', { detail: landing.refusal }) });
        return;
      }
      name = branchFullName(topic, landing.prefix);
    }
    setBranchCheck({ state: 'pending' });
    let live = true;
    // A pick is one click: no need to wait for the typing to settle.
    const timer = setTimeout(() => {
      void checkBranch(landing.project, name, branchKind).then((out) => { if (live) setBranchCheck(out); });
    }, branchKind === 'existing' ? 0 : 350);
    return () => { live = false; clearTimeout(timer); };
    // `landing` comes with `form`, a new object on every render of the card.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchKind, topic, picked, pending]);
  useEffect(() => {
    if (!pending) return;
    const proposedTopic = landing && !landing.continues ? branchTopic(landing) : '';
    const branch = landing && topic !== proposedTopic ? { branch: topic } : {};
    const kind = landing && branchKind !== initialBranchKind(landing) ? { branchKind } : {};
    const existing = landing && picked !== '' && picked !== (landing.continues ? landing.branch : '') ? { existing: picked } : {};
    const changedFinish = landing && finish !== (landing.finish ?? 'merge') ? { finish } : {};
    const resolves = resolvesIssues ? { resolvesIssues: true as const } : {};
    const ownPipeline = !isBuiltinPlanPipeline(pipelineId) ? { pipeline: pipelineId } : {};
    const groupPipelines = Object.keys(groupPipelineIds).length > 0 ? { groupPipelines: groupPipelineIds } : {};
    saveSeriesPlanDraft(sessionDraftStorage(), missionId, form, {
      mode: planMode(where, pipelineId), picks, groupPicks, groupCustom, note,
      ...branch, ...kind, ...existing, ...changedFinish, ...resolves, ...ownPipeline, ...groupPipelines,
    });
    // `form` is a new object on every render of the card; the draft follows what the user changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [where, pipelineId, groupPipelineIds, picks, groupPicks, groupCustom, note, topic, branchKind, picked, finish, resolvesIssues]);

  const options = useMemo(() => planPipelineOptions(listed.pipelines), [listed.pipelines]);
  const fullOption = options.find((o) => o.id === DEFAULT_PLAN_PIPELINE)!;
  // A pipeline deleted since the draft (or the plan) named it: `full`, said.
  const seriesResolved = resolvePlanPipeline(pipelineId, options, listed.state);
  const series = seriesResolved.option ?? fullOption;
  const mode = planMode(where, series.id);
  const kanban = where === 'kanban';
  const roles = planRoles(where, series);
  const presetRoles: Record<PresetColumn, readonly SeriesPlanRole[]> = { main: roles.filter((role) => MAIN_EDITABLE[role]), fallback: roles };
  const groupsAllowed = groupPipelinesAllowed(where, series);
  /** The pipeline a group follows when it is not the series one, the id a
   *  group named that the list no longer has, and whether its pipeline still
   *  waits for the list. A deleted one falls back to `full`, whatever the
   *  series follows: the same rule as for the series, a preset or a draft. */
  function groupPipelineOf(name: string): { option: PlanPipelineOption | null; missing: string | null; unresolved: boolean } {
    if (!groupsAllowed) return { option: null, missing: null, unresolved: false };
    const resolved = resolvePlanPipeline(groupPipelineIds[name], options, listed.state);
    const option = resolved.missing ? fullOption : resolved.option;
    if (option?.id === series.id || option?.id === 'code-group') return { option: null, missing: resolved.missing, unresolved: false };
    return { option, missing: resolved.missing, unresolved: resolved.unresolved };
  }
  const rolesOfGroup = (name: string) => planGroupRoles(where, series, groupPipelineOf(name).option);
  const tile = WHERE_TILES.find((w) => w.where === where)!;
  const disabled = !pending || busy;
  /** The backend a step model without one rides on: the role's own today. */
  const roleBackend = (role: SeriesPlanRole) => parsePair(form.defaults?.[role]?.model)?.backend;
  const stepCellOf = (option: PlanPipelineOption | null) => (role: SeriesPlanRole, column: PresetColumn) =>
    (kanban ? stepDefault(option, role, column, roleBackend(role)) : undefined);
  const seriesStep = stepCellOf(series);
  /** A preset saved with a pipeline selects it again; one deleted since falls
   *  back to `full`, for the series and for a group alike, said under the
   *  bar. Only on the Kanban: elsewhere a preset sets models only. */
  const presetPipelines = (
    fallback: PlanPipelineOption,
    rolesOf: (option: PlanPipelineOption) => readonly SeriesPlanRole[],
    /** The rows a pipeline whose steps are not read yet may have: every one,
     *  so a preset applied before the list keeps all its pairs; the rows the
     *  pipeline really has decide, once read, what is shown and sent. */
    unknownRoles: readonly SeriesPlanRole[],
  ): PresetPipelines | undefined => (
    kanban
      ? {
        known: listed.state === 'loaded' ? options.map((o) => o.id) : null,
        fallback: fallback.id,
        rolesFor: (id) => {
          const option = options.find((o) => o.id === id);
          const rows = option ? rolesOf(option) : listed.state === 'loaded' ? rolesOf(fallback) : unknownRoles;
          return { main: rows.filter((role) => MAIN_EDITABLE[role]), fallback: rows };
        },
        nameOf: (id) => {
          const option = options.find((o) => o.id === id);
          return option ? pipelineName(option) : id;
        },
      }
      : undefined
  );
  const seriesPresetPipelines = presetPipelines(fullOption, (option) => planRoles(where, option), ['orchestrator', ...PLAN_GROUP_ROLES]);
  /** The series picks the answer carries: those of the roles on screen. */
  const activePicks = activeRolePicks(picks, roles);
  const savedPipeline = (option: PlanPipelineOption) => (kanban ? { id: option.id, name: pipelineName(option) } : undefined);
  const missing = [
    ...(seriesResolved.missing ? [t('taskForm.seriesPlan.pipeline.missing', { id: seriesResolved.missing })] : []),
    ...planGroupNames(form.volets).flatMap((name) => {
      const id = groupPipelineOf(name).missing;
      return id ? [t('taskForm.seriesPlan.pipeline.missingGroup', { id, group: name })] : [];
    }),
  ];
  /** Pipelines of the person's own still selected while the list is not read
   *  (or could not be): the launch waits for them, never sends a guess. */
  const unresolved = kanban
    ? [
      ...(seriesResolved.unresolved ? [pipelineId] : []),
      ...planGroupNames(form.volets).flatMap((name) => (groupPipelineOf(name).unresolved ? [groupPipelineIds[name]!] : [])),
    ]
    : [];
  const waitsForList = unresolved.length > 0;
  // A part on a pipeline that opens a pull request lands the whole job through
  // one (`planOpensPullRequest` of the daemon), read from the pipelines the
  // parts really follow.
  const opensPr = kanban && (form.volets.length ? form.volets : [{ title: '' }]).some((volet) => {
    const own = typeof volet.group === 'string' && volet.group.trim() !== '' ? groupPipelineOf(volet.group).option : null;
    return (own ?? series).steps.some((s) => s.kind === 'open_pr');
  });
  const shownLanding = landing ? landingForPipeline(landing, opensPr) : undefined;
  // Every mode and every project: a sequential job lands the same way.
  const showsBranch = shownLanding !== undefined;
  // A project that cannot open the pull request its pipeline asks for: the
  // daemon would refuse the plan, the card says why before.
  const branchRefused = showsBranch && (branchCheck.state === 'refused' || !!shownLanding?.viaPipeline?.refusal);

  const groupNames = useMemo(() => planGroupNames(form.volets), [form.volets]);
  const indexed = form.volets.map((volet, index) => ({ volet, index }));
  const ungrouped = indexed.filter(({ volet }) => typeof volet.group !== 'string' || volet.group.trim() === '');

  function set(key: string, value: Pair | undefined) {
    setPicks((prev) => withPick(prev, key, value));
  }
  function setGroup(name: string, key: string, value: Pair | undefined) {
    setGroupPicks((prev) => ({ ...prev, [name]: withPick(prev[name] ?? {}, key, value) }));
  }
  function groupHasSettings(name: string): boolean {
    return Object.keys(collectRoles(groupPicks[name] ?? {}, rolesOfGroup(name))).length > 0
      || groupPipelineOf(name).option !== null;
  }
  const groupIsCustom = (name: string) => groupCustom[name] === true || groupHasSettings(name);
  /** Going back to the general settings clears the group's: "follow" only
   *  makes sense if nothing contradicts it. */
  function syncGroup(name: string) {
    setGroupPicks((prev) => ({ ...prev, [name]: {} }));
    setGroupCustom((prev) => ({ ...prev, [name]: false }));
    setGroupPipelineIds((prev) => {
      const next = { ...prev };
      delete next[name];
      return next;
    });
  }
  function setGroupPipeline(name: string, id: string) {
    setGroupPipelineIds((prev) => {
      const next = { ...prev };
      if (id === '' || id === series.id) delete next[name];
      else next[name] = id;
      return next;
    });
    if (id !== '' && id !== series.id) setGroupCustom((prev) => ({ ...prev, [name]: true }));
  }

  async function submit() {
    if (waitsForList) return;
    const out = collectRoles(picks, roles);
    const pipelines = answerPipelines(where, series, Object.fromEntries(groupNames.map((name) => [name, groupPipelineOf(name).option])));
    const groups: Record<string, SeriesPlanGroupConfig> = {};
    for (const name of groupNames) {
      const cfg: SeriesPlanGroupConfig = collectRoles(groupPicks[name] ?? {}, rolesOfGroup(name));
      if (pipelines.groups[name]) cfg.pipeline = pipelines.groups[name];
      if (Object.keys(cfg).length > 0) groups[name] = cfg;
    }
    const trimmed = note.trim();
    const sent = await onSubmit({
      mode,
      roles: out,
      ...(Object.keys(groups).length > 0 ? { groups } : {}),
      ...(pipelines.pipeline ? { pipeline: pipelines.pipeline } : {}),
      note: trimmed || undefined,
      ...(showsBranch ? { branch: answerBranch(shownLanding, branchKind, topic, picked), finish } : {}),
      ...(showsBranch && landsThroughPr(shownLanding) && finish === 'merge' && resolvesIssues ? { resolves_issues: true } : {}),
    });
    if (sent !== false) clearSeriesPlanDraft(sessionDraftStorage(), missionId, form);
  }

  const voletCount = form.volets.length;
  const general = (
    <div className="flex flex-col gap-2.5">
      {groupNames.length > 0 && (
        <div className="text-[12px] font-medium">{t('taskForm.seriesPlan.groups.general')}</div>
      )}
      <PlanPresetBar
        catalog={catalog}
        roles={presetRoles}
        onApply={(column, pairs, pipeline) => {
          if (pipeline !== undefined) setPipelineId(pipeline);
          setPicks((prev) => withPairs(prev, column, pairs));
        }}
        pipelines={seriesPresetPipelines}
        disabled={disabled}
      />
      <RowsHeader
        save={(column) => presetRoles[column].length > 0 && (
          <PresetSaveButton
            catalog={catalog}
            column={column}
            roles={presetRoles[column]}
            picks={shownPicks(roles, picks, (role, col) =>
              inheritedPair(seriesStep(role, col), col === 'main' ? form.defaults?.[role]?.model : form.defaults?.[role]?.fallback))}
            pipeline={savedPipeline(series)}
            disabled={disabled}
          />
        )}
      />
      {roles.map((role) => {
        // What applies today, named rather than implied: the model the step
        // of the chosen pipeline sets, else the one resolved by the
        // orchestrator; the generic label when nothing can be resolved.
        const def = form.defaults?.[role];
        const stepMain = seriesStep(role, 'main');
        const stepFb = seriesStep(role, 'fallback');
        return (
          <RoleRow
            key={role}
            role={role}
            catalog={catalog}
            main={picks[`${role}:main`]}
            fallback={picks[`${role}:fallback`]}
            onMain={(v) => set(`${role}:main`, v)}
            onFallback={(v) => set(`${role}:fallback`, v)}
            inheritMain={stepMain
              ? stepInherit(catalog, stepMain).label
              : def?.model ? t('taskForm.seriesPlan.current', { value: def.model }) : t('taskForm.seriesPlan.inheritRole')}
            inheritFallback={stepFb
              ? stepInherit(catalog, stepFb).label
              : def?.fallback ? t('taskForm.seriesPlan.current', { value: def.fallback }) : t('taskForm.seriesPlan.noFallback')}
            inheritMainPair={inheritedPair(stepMain, def?.model)}
            inheritFallbackPair={inheritedPair(stepFb, def?.fallback)}
            runningModel={def?.model}
            disabled={disabled}
          />
        );
      })}
    </div>
  );

  return (
    <div className="flex flex-col gap-3">
      <div>
        <div className="text-[12.5px] text-muted-foreground">
          {t('taskForm.seriesPlan.heading')}
        </div>
        <div className="mt-0.5 text-[13.5px] font-medium leading-snug">{form.chantier}</div>
      </div>

      <section className="flex flex-col gap-2" data-testid="plan-where">
        <SectionTitle n={1} title={t('taskForm.seriesPlan.sections.where')} />
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
          {WHERE_TILES.map(({ where: w, Icon, headKey, subKey, titleKey }) => {
            const active = w === where;
            return (
              <button
                key={w}
                type="button"
                title={t(titleKey)}
                aria-pressed={active}
                disabled={disabled}
                onClick={() => setWhere(w)}
                data-where={w}
                className={cn(
                  'flex items-start gap-2 rounded-md px-2.5 py-2 text-left transition-colors',
                  FOCUS_RING,
                  active ? ACTIVE : cn(VEIL, VEIL_HOVER),
                  disabled && 'cursor-default opacity-60',
                )}
              >
                <Icon
                  className={cn(
                    'mt-0.5 h-4 w-4 shrink-0',
                    active ? 'text-primary-foreground dark:text-[hsl(var(--primary))]' : 'text-muted-foreground',
                  )}
                />
                <span className="min-w-0 leading-tight">
                  <span
                    className={cn(
                      'block truncate text-[12px] font-medium',
                      active ? 'text-primary-foreground dark:text-foreground' : 'text-foreground/80',
                    )}
                  >
                    {t(headKey)}
                  </span>
                  <span className={cn('block text-[10.5px]', active ? 'text-primary-foreground/80 dark:text-muted-foreground' : 'text-muted-foreground')}>{t(subKey)}</span>
                </span>
              </button>
            );
          })}
        </div>
        {/* The explanation line of the selected place. Tinted with the primary
            colour: without a visual mark, it read as a caption of the grid
            rather than as the consequence of the click just made. */}
        <div className="rounded-md bg-primary/[0.08] px-2.5 py-2 text-[11.5px] leading-snug text-foreground/75 dark:bg-primary/[0.14]">
          <span className="font-medium text-foreground">{t(tile.titleKey)}</span> — {t(tile.detailKey)}
        </div>
      </section>

      {kanban && (
        <section className="flex flex-col gap-2" data-testid="plan-pipelines">
          <SectionTitle n={2} title={t('taskForm.seriesPlan.sections.pipeline')} hint={t('taskForm.seriesPlan.sections.pipelineHint')} />
          {missing.map((line) => (
            <div key={line} role="status" className="rounded-md bg-amber-500/10 px-2.5 py-1.5 text-[11.5px] text-foreground/80" data-testid="plan-pipeline-missing">
              {line}
            </div>
          ))}
          {listed.state === 'failed' && (
            <div role="alert" className="flex items-start gap-2 rounded-md bg-amber-500/10 px-2.5 py-1.5 text-[11.5px] text-foreground/80" data-testid="plan-pipelines-failed">
              <span className="min-w-0 flex-1">
                {t('taskForm.seriesPlan.pipeline.listFailed')}
                {waitsForList && ` ${t('taskForm.seriesPlan.pipeline.listFailedKept', { ids: unresolved.map((id) => `“${id}”`).join(', ') })}`}
              </span>
              <button
                type="button"
                onClick={retryList}
                className={cn('shrink-0 rounded px-2 py-0.5 text-[11px] font-medium transition-colors', VEIL, VEIL_HOVER, FOCUS_RING)}
                data-testid="plan-pipelines-retry"
              >
                {t('taskForm.seriesPlan.pipeline.retry')}
              </button>
            </div>
          )}
          {listed.state === 'loading' && waitsForList && (
            <div role="status" className="text-[11px] text-muted-foreground" data-testid="plan-pipelines-loading">
              {t('taskForm.seriesPlan.pipeline.listLoading')}
            </div>
          )}
          <div className="flex flex-col gap-1.5" role="radiogroup" aria-label={t('taskForm.seriesPlan.sections.pipeline')}>
            {/* A selection the list has not given yet stays on screen, picked. */}
            {[...options, ...(seriesResolved.unresolved ? [series] : [])].map((option) => (
              <PipelineRow
                key={option.id}
                option={option}
                active={option.id === series.id}
                disabled={disabled}
                onPick={() => setPipelineId(option.id)}
                href={editorHref(option.id, landing?.project)}
              />
            ))}
          </div>
          {groupNames.length > 0 && groupsAllowed && (
            <div className="text-[11px] text-muted-foreground">{t('taskForm.seriesPlan.pipeline.groupHint')}</div>
          )}
        </section>
      )}

      {/* The parts as the agent split them: their size is what justifies (or
          not) going to the Kanban. Hiding them would force scrolling back up
          the conversation to decide. */}
      {voletCount > 0 && (
        <section className="flex flex-col gap-2" data-testid="plan-parts">
          <SectionTitle n={kanban ? 3 : 2} title={t('taskForm.seriesPlan.sections.parts')} hint={t('taskForm.seriesPlan.sections.partsHint')} />
          <div className={cn('rounded-md px-2.5 py-2', VEIL)}>
            <VoletList volets={indexed} tags />
          </div>
        </section>
      )}

      <section className="flex flex-col gap-2.5" data-testid="plan-models">
        <SectionTitle
          n={(kanban ? 3 : 2) + (voletCount > 0 ? 1 : 0)}
          title={t('taskForm.seriesPlan.sections.models')}
          hint={kanban
            ? t('taskForm.seriesPlan.sections.modelsFromPipeline', { name: pipelineName(series) })
            : t('taskForm.seriesPlan.sections.modelsWho')}
        />
        {general}
        {/* Groups of parts: collapsibles with their own settings, after the
            general ones they inherit from. */}
        {groupNames.length > 0 && (
          <div className="flex flex-col gap-2" data-testid="plan-groups">
            {groupNames.map((name) => {
              const ownResolved = groupPipelineOf(name);
              const own = ownResolved.option;
              const groupStep = stepCellOf(own ?? series);
              return (
                <GroupSection
                  key={name}
                  name={name}
                  volets={indexed.filter(({ volet }) => volet.group === name)}
                  roles={rolesOfGroup(name)}
                  catalog={catalog}
                  picks={groupPicks[name] ?? {}}
                  generalPicks={activePicks}
                  defaults={form.defaults}
                  open={openGroup === name}
                  custom={groupIsCustom(name)}
                  onToggle={() => setOpenGroup((prev) => (prev === name ? null : name))}
                  onPick={(key, value) => setGroup(name, key, value)}
                  onOverride={() => setGroupCustom((prev) => ({ ...prev, [name]: true }))}
                  onSync={() => syncGroup(name)}
                  onApplyPreset={(column, pairs, pipeline) => {
                    // A group never follows `code-group`; the series one is "same as the series".
                    if (pipeline !== undefined && groupsAllowed && pipeline !== 'code-group') setGroupPipeline(name, pipeline);
                    setGroupPicks((prev) => ({ ...prev, [name]: withPairs(prev[name] ?? {}, column, pairs) }));
                    setGroupCustom((prev) => ({ ...prev, [name]: true }));
                  }}
                  presetPipelines={groupsAllowed ? presetPipelines(fullOption, (option) => planGroupRoles(where, series, option), PLAN_GROUP_ROLES) : undefined}
                  savePipeline={groupsAllowed ? savedPipeline(own ?? series) : undefined}
                  unsure={own
                    ? unsureGroupFallbacks(
                      series, roles, (role) => !!activePicks[`${role}:fallback`],
                      own, rolesOfGroup(name), (role) => !!groupPicks[name]?.[`${role}:fallback`],
                    )
                    : undefined}
                  pipelineName={own ? pipelineName(own) : undefined}
                  pipelineControl={groupsAllowed && (
                    <GroupPipelineSelect
                      group={name}
                      series={series}
                      value={own?.id ?? ''}
                      options={[...groupPipelineChoices(options), ...(ownResolved.unresolved && own ? [own] : [])]}
                      onChange={(id) => setGroupPipeline(name, id)}
                      roles={rolesOfGroup(name)}
                      disabled={disabled}
                    />
                  )}
                  stepCell={(role, column) => groupStep(role, column)}
                  disabled={disabled}
                />
              );
            })}
            {ungrouped.length > 0 && (
              <div className={cn('rounded-md px-2.5 py-2', VEIL)} data-testid="plan-ungrouped">
                <div className="mb-1 flex items-baseline gap-1.5">
                  <span className="text-[12px] font-medium">{t('taskForm.seriesPlan.groups.other')}</span>
                  <span className="text-[10.5px] text-muted-foreground">{t('taskForm.seriesPlan.groups.inherits')}</span>
                </div>
                <VoletList volets={ungrouped} />
              </div>
            )}
          </div>
        )}
      </section>

      {showsBranch && (
        <BranchField
          landing={shownLanding}
          kind={branchKind}
          onKind={setBranchKind}
          topic={topic}
          onTopic={setTopic}
          picked={picked}
          onPicked={setPicked}
          finish={finish}
          onFinish={setFinish}
          check={branchCheck}
          resolvesIssues={resolvesIssues}
          onResolvesIssues={setResolvesIssues}
          disabled={disabled}
        />
      )}

      <PlanSummary
        where={where}
        count={voletCount}
        series={series}
        groups={groupNames.map((name) => ({
          name,
          count: indexed.filter(({ volet }) => volet.group === name).length,
          pipeline: groupPipelineOf(name).option,
        }))}
        landing={shownLanding}
        finish={finish}
        branch={branchCheck.state === 'ok' ? branchCheck.branch : landing?.branch}
      />

      <textarea
        value={note}
        disabled={disabled}
        onChange={(e) => setNote(e.target.value)}
        placeholder={t('taskForm.seriesPlan.notePlaceholder')}
        className={cn(
          'min-h-[52px] w-full resize-y rounded-md px-2.5 py-1.5 text-[12.5px] leading-snug transition-colors',
          'placeholder:text-muted-foreground/60 focus-visible:bg-foreground/[0.06] dark:focus-visible:bg-foreground/[0.10] disabled:opacity-70',
          VEIL,
          FOCUS_RING,
        )}
      />

      {pending ? (
        <div className="flex items-center gap-2">
          <Button size="sm" disabled={busy || branchRefused || waitsForList} onClick={() => void submit()} className="h-7 gap-1.5">
            {t('taskForm.seriesPlan.launch')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={onCancel}
            className={cn('h-7 gap-1.5', VEIL, VEIL_HOVER)}
          >
            {t('taskForm.cancel')}
          </Button>
          {kanban && (
            <span className="ml-auto text-[10.5px] text-muted-foreground" data-testid="plan-models-only">
              {t('taskForm.seriesPlan.modelsOnly')}
            </span>
          )}
        </div>
      ) : (
        <span className={cn('w-fit rounded px-2 py-0.5 text-[10.5px] text-muted-foreground', VEIL)}>
          {t('taskForm.seriesPlan.answered')}
        </span>
      )}
    </div>
  );
}
