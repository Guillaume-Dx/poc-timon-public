'use client';

import { useCallback, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import {
  BookOpen, Code2, Copy, GitMerge, GitPullRequest, ListChecks, Lock, Plus, Puzzle, SearchCheck, Trash2, UserCheck, type LucideIcon,
} from 'lucide-react';
import { confirmAction } from '@/components/confirm-dialog/confirm-dialog-context';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { hasKey, t } from '@/lib/i18n';
import { formatDate } from '@/lib/intl';
import { usePipelineEditor, type PipelineEditorValue } from './pipeline-editor-context';
import {
  canRemoveStep, needsRemoteWriteConfirmation, NEW_PIPELINE_ID, pipelineIssues, pluginKindOf, removeStep, stepIssues, writesOnForge,
} from './pipeline-edit-model';
import {
  AddJobStepButton, AddProof, AgentFields, ContractFields, InsertStepButton, IssueLines, OnFailField, PluginConfigFields, ProofRow,
  PublicationApprovalField, TransitionFields,
} from './pipeline-step-editing';
import {
  canvasArrows, canvasLayout, chainSummary, approvalOtherwise, failGoesBack, hasOwnInstructions, leavesWhen, orderPipelines, passTarget, proofOtherwise,
  proofText, stepBehaviours, transitionRuns, type CanvasArrow, type CanvasArrowKind,
} from './pipeline-editor-model';
import {
  isDaemonRunKind, isGithubStepKind, isPluginProofId, isPluginStepKind, type BuiltinStepKind, type ChainStepKind, type KanbanPipelineView,
  type PipelineOutputField, type PipelineStepKind, type PipelineStepView, type PluginFieldView,
} from './pipeline-types';

/** Each kind's picture and colour (theme tokens: the same in light and dark). */
const KIND_LOOK: Record<BuiltinStepKind, { icon: LucideIcon; tint: string }> = {
  code: { icon: Code2, tint: '--primary' },
  review: { icon: SearchCheck, tint: '--primary' },
  merge: { icon: GitMerge, tint: '--success' },
  doc: { icon: BookOpen, tint: '--info' },
  open_pr: { icon: GitPullRequest, tint: '--success' },
  wait_checks: { icon: ListChecks, tint: '--warning' },
  wait_remote_review: { icon: UserCheck, tint: '--info' },
  wait_remote_merge: { icon: GitMerge, tint: '--success' },
};
/** Every plugin's kind: the plugin's own label names it, never its picture. */
const PLUGIN_LOOK = { icon: Puzzle, tint: '--info' };

const kindLabel = (kind: PipelineStepKind): string =>
  isPluginStepKind(kind) ? t('kanbanPipelines.kind.plugin') : t(`kanbanPipelines.kind.${kind}`);

/**
 * The name shown for a pipeline. A built-in's name is the daemon's English
 * label, so it is translated by the built-in's id; an account's pipeline keeps
 * the name its author gave it, in whatever language.
 */
function pipelineName(pipeline: Pick<KanbanPipelineView, 'id' | 'name' | 'builtin'>): string {
  const key = `kanbanPipelines.builtinName.${pipeline.id}`;
  return pipeline.builtin && hasKey(key) ? t(key) : pipeline.name;
}

/** "Code", or "Code · group-merge" when the step's id says more than its kind. */
function stepTitle(step: PipelineStepView): string {
  return step.id === step.kind ? kindLabel(step.kind) : t('kanbanPipelines.stepTitle', { kind: kindLabel(step.kind), id: step.id });
}

/** Who runs the step: the role, and the project's agent for it when a project is in context. */
function runnerText(step: PipelineStepView, agents: Readonly<Record<string, string>>): string {
  if (step.role === undefined) return t('kanbanPipelines.runnerDaemon');
  const agent = agents[step.role];
  return agent ? t('kanbanPipelines.runnerAgent', { role: step.role, agent }) : t('kanbanPipelines.runnerRole', { role: step.role });
}

/** Who runs a plugin step: the plugin by its label, or that none provides it now. */
function pluginRunnerText(step: PipelineStepView, editor: PipelineEditorValue): string {
  const kind = pluginKindOf(step, editor.extensions);
  return kind ? t('kanbanPipelines.plugin.runner', { label: kind.label }) : t('kanbanPipelines.plugin.missingShort');
}

function KindTile({ kind, size = 'sm' }: { kind: PipelineStepKind; size?: 'sm' | 'md' }): ReactElement {
  const { icon: Icon, tint } = isPluginStepKind(kind) ? PLUGIN_LOOK : KIND_LOOK[kind];
  return (
    <span
      aria-hidden
      className={cn('grid flex-none place-items-center rounded-lg', size === 'md' ? 'size-9' : 'size-7')}
      style={{ background: `hsl(var(${tint}) / 0.16)`, color: `hsl(var(${tint}))` }}
    >
      <Icon className={size === 'md' ? 'size-[18px]' : 'size-4'} />
    </span>
  );
}

function Chip({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | 'accent' }): ReactElement {
  return (
    <span className={cn(
      'inline-flex flex-none items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
      tone === 'accent' ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground',
    )}>
      {children}
    </span>
  );
}

// ─── List ────────────────────────────────────────────────────────────────

function ListItem({ pipeline, active, dirty, onSelect }: { pipeline: KanbanPipelineView; active: boolean; dirty: boolean; onSelect: () => void }): ReactElement {
  const chain = chainSummary(pipeline);
  const words = chain.part.map(kindLabel).join(' → ');
  const job = chain.job.map(kindLabel).join(' → ');
  return (
    <li>
      <button
        type="button"
        data-pipeline-item={pipeline.id}
        aria-current={active ? 'true' : undefined}
        onClick={onSelect}
        className={cn(
          'flex w-full flex-col items-start gap-0.5 rounded-lg px-3 py-2 text-left transition-colors',
          active ? 'bg-primary/10 text-foreground' : 'hover:bg-muted/60',
        )}
      >
        <span className="flex w-full items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">{pipelineName(pipeline) || t('kanbanPipelines.edit.untitled')}</span>
          {dirty && (
            <span data-unsaved-dot title={t('kanbanPipelines.edit.unsaved')} className="size-2 flex-none rounded-full bg-warning">
              <span className="sr-only">{t('kanbanPipelines.edit.unsaved')}</span>
            </span>
          )}
        </span>
        <span className="text-[11.5px] text-muted-foreground">
          {job ? t('kanbanPipelines.list.chainWithJob', { part: words, job }) : words}
        </span>
      </button>
    </li>
  );
}

function PipelineList({ editor }: { editor: PipelineEditorValue }): ReactElement {
  const { builtin, mine } = orderPipelines(editor.pipelines);
  const section = (title: string, items: KanbanPipelineView[], empty: string | null, action?: ReactNode) => (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2 px-3">
        <h3 className="m-0 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
        {action}
      </div>
      {items.length ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {items.map((p) => (
            <ListItem key={p.id} pipeline={p} active={editor.selected?.id === p.id} dirty={editor.dirtyIds.includes(p.id)}
              onSelect={() => editor.select(p.id)} />
          ))}
        </ul>
      ) : empty ? <p className="m-0 px-3 text-[12px] text-muted-foreground">{empty}</p> : null}
    </div>
  );
  const create = editor.canEdit && !editor.pipelines.some((p) => p.id === NEW_PIPELINE_ID) ? (
    <button type="button" data-pipeline-create onClick={() => editor.create(t('kanbanPipelines.edit.newName'))}
      className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium text-primary hover:bg-primary/10">
      <Plus className="size-3.5" aria-hidden />{t('kanbanPipelines.edit.new')}
    </button>
  ) : undefined;
  return (
    <nav aria-label={t('kanbanPipelines.list.label')} className="timon-island flex max-h-64 w-full flex-none flex-col gap-4 overflow-y-auto p-3 lg:max-h-none lg:w-64">
      {section(t('kanbanPipelines.list.builtin'), builtin, null)}
      {section(t('kanbanPipelines.list.mine'), mine, t('kanbanPipelines.list.mineEmpty'), create)}
    </nav>
  );
}

// ─── Canvas ──────────────────────────────────────────────────────────────

function StepCard({ step, editor, pipeline }: { step: PipelineStepView; editor: PipelineEditorValue; pipeline: KanbanPipelineView }): ReactElement {
  const selected = editor.selectedStepId === step.id;
  const behaviour = stepBehaviours(step)[0];
  // The API's refusals land on their step: a ring and a count, the card's layout unchanged.
  const issues = stepIssues(editor.issues, pipeline.steps, step.id).length;
  const exits = leavesWhen(step);
  return (
    <button
      type="button"
      data-step-card={step.id}
      data-step-kind={step.kind}
      data-step-issues={issues || undefined}
      aria-pressed={selected}
      onClick={() => editor.selectStep(step.id)}
      className={cn(
        'relative flex w-60 flex-col overflow-hidden rounded-xl bg-card text-left shadow-sm transition-shadow',
        selected ? 'ring-2 ring-primary' : issues ? 'ring-2 ring-destructive' : 'hover:shadow-md',
      )}
    >
      <span className="flex items-center gap-2.5 px-3 py-2.5">
        <KindTile kind={step.kind} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[13px] font-semibold">{stepTitle(step)}</span>
          <span className="truncate text-[11.5px] text-muted-foreground">
            {isPluginStepKind(step.kind) ? pluginRunnerText(step, editor) : runnerText(step, editor.agents)}
          </span>
          {issues > 0 && (
            <span className="truncate text-[11.5px] font-medium text-destructive">{t('kanbanPipelines.edit.issueCount', { count: issues })}</span>
          )}
        </span>
        {step.scope === 'job'
          ? <Chip>{t('kanbanPipelines.badge.oncePerJob')}</Chip>
          : <Chip tone={hasOwnInstructions(step) ? 'accent' : 'muted'}>
              {t(hasOwnInstructions(step) ? 'kanbanPipelines.badge.ownInstructions' : 'kanbanPipelines.badge.noInstructions')}
            </Chip>}
      </span>
      {behaviour && (
        <span data-behaviour-line className="px-3 pb-2 text-[11px] text-muted-foreground">
          {t(`kanbanPipelines.behaviour.${behaviour}`)}
        </span>
      )}
      {exits.length > 0 && (
        <span data-leaves-when className="flex flex-col gap-0.5 bg-muted/60 px-3 py-2 text-[11.5px]">
          <span className="text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">{t('kanbanPipelines.leavesWhen')}</span>
          {exits.map(({ key, vars }, i) => <span key={i} data-leaves-line={key.split('.').pop()}>{t(key, vars)}</span>)}
        </span>
      )}
    </button>
  );
}

const ARROW_TINT: Record<CanvasArrowKind, string> = {
  pass: 'hsl(var(--success))',
  fail: 'hsl(var(--destructive))',
  loop: 'hsl(var(--destructive))',
  timeout: 'hsl(var(--muted-foreground))',
};

/** A short connector between two cards one below the other. */
function Connector({ tint, dashed = false, arrow }: { tint: string; dashed?: boolean; arrow?: CanvasArrow }): ReactElement {
  return (
    <svg
      aria-hidden
      width="14"
      height="30"
      viewBox="0 0 14 30"
      className="flex-none"
      data-arrow={arrow?.kind}
      data-arrow-from={arrow?.from}
      data-arrow-to={arrow?.to}
    >
      <path d="M7 1 L7 23" stroke={tint} strokeWidth="1.6" fill="none" strokeDasharray={dashed ? '3 3' : undefined} />
      <path d="M2.5 22 L7 29 L11.5 22 Z" fill={tint} />
    </svg>
  );
}

type Box = { top: number; bottom: number; left: number; right: number };

/** The word on a forward arc: the outcome it stands for (a pass needs none). */
const ARC_LABEL: Partial<Record<CanvasArrowKind, string>> = { fail: 'kanbanPipelines.arrow.fail', timeout: 'kanbanPipelines.arrow.timeout' };

/**
 * The arrows that do not join two neighbours — a loop back, a pass that skips
 * a card, a forward fail, a timeout — drawn as arcs beside the column. Laid over the canvas
 * from the cards' measured boxes; each arc keeps its own lane so two loops do
 * not overlap. The labels are always in the drawing, measured or not.
 */
function Arcs({ arrows, boxes }: { arrows: CanvasArrow[]; boxes: ReadonlyMap<string, Box> }): ReactElement {
  let left = 0;
  let right = 0;
  return (
    <svg aria-hidden className="pointer-events-none absolute inset-0 size-full overflow-visible">
      <defs>
        {(['pass', 'fail', 'loop', 'timeout'] as const).map((kind) => (
          <marker key={kind} id={`kp-arrow-${kind}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0 0L10 5L0 10z" fill={ARROW_TINT[kind]} />
          </marker>
        ))}
      </defs>
      {arrows.map((arrow) => {
        const a = boxes.get(arrow.from);
        const b = boxes.get(arrow.to);
        const ay = a ? (a.top + a.bottom) / 2 : 0;
        const by = b ? (b.top + b.bottom) / 2 : 0;
        // A step has one transition per outcome, and each outcome its own
        // kind: a fail and a timeout to the same step stay two arrows.
        const key = `${arrow.kind}:${arrow.from}:${arrow.to}`;
        // Declared but not run by the daemon: drawn faded, its word says so.
        const declared = arrow.declared === true;
        const notRun = declared ? ` · ${t('kanbanPipelines.arrow.notRun')}` : '';
        const look = { 'data-arrow': arrow.kind, 'data-arrow-from': arrow.from, 'data-arrow-to': arrow.to,
          'data-declared': declared ? 'true' : undefined, opacity: declared ? 0.5 : undefined };
        if (arrow.kind === 'loop') {
          left += 1;
          const ax = a?.left ?? 0;
          const bx = b?.left ?? 0;
          const lx = Math.min(ax, bx) - 18 - left * 16;
          return (
            <g key={key} {...look}>
              <path d={`M${ax} ${ay} C${lx} ${ay},${lx} ${by},${bx - 2} ${by}`} stroke={ARROW_TINT.loop} strokeWidth="1.4"
                strokeDasharray="5 3" fill="none" markerEnd="url(#kp-arrow-loop)" />
              <text x={lx - 4} y={(ay + by) / 2 + 4} fill={ARROW_TINT.loop} fontSize="10.5" textAnchor="end">
                {t('kanbanPipelines.arrow.max', { max: arrow.max ?? 0 })}{notRun}
              </text>
            </g>
          );
        }
        right += 1;
        const ax = a?.right ?? 0;
        const bx = b?.right ?? 0;
        const rx = Math.max(ax, bx) + 18 + right * 16;
        const label = ARC_LABEL[arrow.kind];
        return (
          <g key={key} {...look}>
            <path d={`M${ax} ${ay} C${rx} ${ay},${rx} ${by},${bx + 2} ${by}`} stroke={ARROW_TINT[arrow.kind]} strokeWidth="1.4"
              strokeDasharray={arrow.kind === 'timeout' || declared ? '2 3' : undefined} fill="none" markerEnd={`url(#kp-arrow-${arrow.kind})`} />
            {label && (
              <text x={rx + 4} y={(ay + by) / 2 + 4} fill={ARROW_TINT[arrow.kind]} fontSize="10.5">{t(label)}{notRun}</text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function Canvas({ pipeline, editor }: { pipeline: KanbanPipelineView; editor: PipelineEditorValue }): ReactElement {
  const { stack, job } = canvasLayout(pipeline);
  const arrows = canvasArrows(pipeline);
  const arcs = arrows.filter((a) => !a.adjacent);
  const area = useRef<HTMLDivElement>(null);
  // By step id in a `Map`: a step named `constructor` must not read `Object.prototype`.
  const [boxes, setBoxes] = useState<ReadonlyMap<string, Box>>(() => new Map());

  const measure = useCallback(() => {
    const root = area.current;
    if (!root) return;
    const origin = root.getBoundingClientRect();
    const next = new Map<string, Box>();
    root.querySelectorAll<HTMLElement>('[data-step-card]').forEach((el) => {
      const r = el.getBoundingClientRect();
      next.set(el.dataset.stepCard!, { top: r.top - origin.top, bottom: r.bottom - origin.top, left: r.left - origin.left, right: r.right - origin.left });
    });
    setBoxes(next);
  }, []);

  useLayoutEffect(() => {
    measure();
    const root = area.current;
    if (!root || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [measure, pipeline]);

  return (
    <div ref={area} data-pipeline-canvas={pipeline.id} className="relative mx-auto flex w-fit flex-col items-center px-16 py-6 sm:px-24">
      <div data-part-stack className="relative">
        {/* Two offset layers behind the stack say "one chain per part" at a glance. */}
        <div aria-hidden className="absolute inset-0 translate-x-3.5 translate-y-3.5 rounded-2xl bg-muted/25" />
        <div aria-hidden className="absolute inset-0 translate-x-[7px] translate-y-[7px] rounded-2xl bg-muted/40" />
        <div className="relative flex flex-col items-center rounded-2xl bg-muted/60 px-10 pb-6 pt-3">
          <div className="mb-3 flex w-full items-center justify-between gap-6 text-[11px] text-muted-foreground">
            <span className="font-semibold uppercase tracking-wide">{t('kanbanPipelines.stack.perPart')}</span>
            <span>{t('kanbanPipelines.stack.parallel')}</span>
          </div>
          {stack.map((step, i) => {
            const next = stack[i + 1];
            const adjacent = next ? arrows.find((a) => a.adjacent && a.from === step.id && a.to === next.id) : undefined;
            // The "+" sits beside the middle of the arrow after the step (or
            // below the last step, where the line can grow).
            const insert = <InsertStepButton editor={editor} pipeline={pipeline} afterId={step.id} kindLabel={kindLabel} />;
            return (
              <div key={step.id} className="flex flex-col items-center">
                <StepCard step={step} editor={editor} pipeline={pipeline} />
                {next ? (
                  <div className="relative flex flex-col items-center">
                    {adjacent ? <Connector tint={ARROW_TINT.pass} arrow={adjacent} /> : <div aria-hidden className="h-[30px]" />}
                    <span className="absolute left-[calc(50%+12px)] top-1/2 -translate-y-1/2">{insert}</span>
                  </div>
                ) : !editor.readOnly && (
                  <div className="flex h-[34px] items-end">{insert}</div>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {job.map((step) => (
        <div key={step.id} className="flex flex-col items-center">
          {/* Not a transition: the step waits for every part (a wait step,
              for the pull request), then runs once for the job. */}
          <div className="h-3.5" aria-hidden />
          <Connector tint={ARROW_TINT.timeout} dashed />
          <StepCard step={step} editor={editor} pipeline={pipeline} />
        </div>
      ))}
      {/* After the stack: the GitHub steps the job still lacks, in order, or a plugin's step. */}
      {!editor.readOnly && (
        <div className="flex h-[34px] items-end">
          <AddJobStepButton editor={editor} pipeline={pipeline} kindLabel={kindLabel} />
        </div>
      )}
      <Arcs arrows={arcs} boxes={boxes} />
    </div>
  );
}

// ─── Inspector ───────────────────────────────────────────────────────────

function Section({ title, children }: { title: string; children: ReactNode }): ReactElement {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="m-0 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function Row({ children, aside }: { children: ReactNode; aside?: ReactNode }): ReactElement {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/50 px-3 py-2 text-[12.5px]">
      <span className="min-w-0">{children}</span>
      {aside != null && <span className="flex-none text-[11.5px] text-muted-foreground">{aside}</span>}
    </div>
  );
}

function Locked({ title, children }: { title: string; children: ReactNode }): ReactElement {
  return (
    <details className="rounded-lg bg-muted/30 px-3 py-2 text-[12px] text-muted-foreground">
      <summary className="flex cursor-pointer items-center gap-1.5">
        <Lock className="size-3.5" aria-hidden />
        <span className="font-medium text-foreground">{title}</span>
        <span>{t('kanbanPipelines.inspector.fromDaemon')}</span>
      </summary>
      <div className="pt-1.5">{children}</div>
    </details>
  );
}

function fieldTypeText(field: PipelineOutputField): string {
  return field.type === 'enum'
    ? t('kanbanPipelines.fieldType.enumOf', { values: field.values.join(' · ') })
    : t(`kanbanPipelines.fieldType.${field.type}`);
}

/** The models of the step: "from the agent" unless the step sets its own. */
function modelText(step: PipelineStepView): string {
  if (!step.backend && !step.model) return t('kanbanPipelines.inspector.modelFromAgent');
  return [step.backend, step.model].filter(Boolean).join(' · ');
}

function fallbackText(step: PipelineStepView): string | null {
  if (step.fallbackBackend === 'none') return t('kanbanPipelines.inspector.fallbackNone');
  if (!step.fallbackBackend && !step.fallbackModel) return null;
  return [step.fallbackBackend, step.fallbackModel].filter(Boolean).join(' · ');
}

const CONTEXT_LINES: Record<ChainStepKind, number> = { code: 3, review: 4, merge: 2, doc: 1 };

/** Repairs per job the landing allows (`REPAIR_CAP` of the daemon's `landing-repair.ts`). */
const REPAIR_CAP = 3;

/** "Allowed by Ada on 1 Dec 2026", from what the daemon recorded. */
function remoteWritesText(writes: NonNullable<KanbanPipelineView['remoteWrites']>): string {
  const date = formatDate(writes.at);
  // A plugin's job saved it: the daemon records the plugin by its owner name.
  if (writes.userId === null && writes.name.startsWith('plugin:')) {
    return t('kanbanPipelines.remoteWrites.byPlugin', { plugin: writes.name.slice('plugin:'.length), date });
  }
  return writes.userId === null || !writes.name
    ? t('kanbanPipelines.remoteWrites.byOperator', { date })
    : t('kanbanPipelines.remoteWrites.by', { name: writes.name, date });
}

/** What happens when a GitHub step's exit is not met; `approval`: the line
 *  of a person's approval before the pull request is published. */
function githubOtherwise(step: PipelineStepView, approval = false): string {
  if (approval) return t('kanbanPipelines.publication.otherwise');
  if (step.kind === 'wait_checks' || step.kind === 'wait_remote_review') {
    return step.onFail === 'repair'
      ? t('kanbanPipelines.githubOtherwise.repair', { max: REPAIR_CAP })
      : t('kanbanPipelines.githubOtherwise.ask');
  }
  return t(`kanbanPipelines.githubOtherwise.${step.kind}`);
}

/**
 * What a GitHub step shows in place of an agent and a contract: who runs it
 * (the daemon, or the merge role for the pull request task), who allowed the
 * pipeline to write on the forge, and its exit with what happens otherwise.
 * Nothing else is set on these steps: the daemon refuses it.
 */
function GithubStepSections({ pipeline, editor, step }: {
  pipeline: KanbanPipelineView; editor: PipelineEditorValue; step: PipelineStepView;
}): ReactElement {
  const editing = !editor.readOnly;
  const writes = pipeline.remoteWrites;
  const onFail = step.kind === 'wait_checks' || step.kind === 'wait_remote_review';
  return (
    <>
      <Section title={t('kanbanPipelines.inspector.runs')}>
        {isDaemonRunKind(step.kind) ? (
          <Row>{t('kanbanPipelines.inspector.runByDaemon')}</Row>
        ) : (
          <Row aside={editor.agents.merge ?? (editor.project ? null : t('kanbanPipelines.inspector.noProject'))}>
            {t('kanbanPipelines.runnerRole', { role: 'merge' })}
          </Row>
        )}
        <p className="m-0 text-[11.5px] text-muted-foreground">{t(`kanbanPipelines.kindHelp.${step.kind}`)}</p>
      </Section>
      {step.kind === 'open_pr' && (
        <Section title={t('kanbanPipelines.remoteWrites.title')}>
          <p data-remote-writes={writes ? 'allowed' : 'pending'} className="m-0 rounded-lg bg-muted/50 px-3 py-2 text-[12px]">
            {writes ? remoteWritesText(writes) : t('kanbanPipelines.remoteWrites.pending')}
          </p>
        </Section>
      )}
      <Section title={t('kanbanPipelines.leavesWhen')}>
        {leavesWhen(step).map(({ key, vars }) => {
          const approval = key === 'kanbanPipelines.proof.approved_by_human';
          return (
            <div key={key} data-proof={key.split('.').pop()} data-otherwise={onFail ? step.onFail ?? 'ask' : undefined}
              className="flex flex-col gap-0.5 rounded-lg bg-muted/50 px-3 py-2 text-[12px]">
              <span className="font-medium">{approval ? t('kanbanPipelines.publication.leaves') : t(key, vars)}</span>
              <span className="text-[11.5px] text-muted-foreground">{githubOtherwise(step, approval)}</span>
            </div>
          );
        })}
        {step.kind === 'open_pr' && editing && <PublicationApprovalField editor={editor} pipeline={pipeline} step={step} />}
        {onFail && (editing
          ? <OnFailField editor={editor} pipeline={pipeline} step={step} />
          : <Row aside={t(`kanbanPipelines.onFail.${step.onFail ?? 'ask'}`)}>{t('kanbanPipelines.onFail.label')}</Row>)}
      </Section>
    </>
  );
}

/** "text", "enum: a, b", as a plugin's field reads in the inspector. */
function pluginFieldText(field: PluginFieldView): string {
  return field.type === 'enum' ? `enum: ${(field.values ?? []).join(', ')}` : field.type;
}

/**
 * What a plugin step shows in place of an agent and a contract: the plugin
 * that runs it (or that none provides it now: the job then waits, never on a
 * built-in), its settings drawn from the fields the plugin declares, what it
 * hands over (the kind's, fixed), and its proofs with what happens otherwise.
 */
function PluginStepSections({ pipeline, editor, step }: {
  pipeline: KanbanPipelineView; editor: PipelineEditorValue; step: PipelineStepView;
}): ReactElement {
  const kind = pluginKindOf(step, editor.extensions);
  const editing = !editor.readOnly;
  const recorded = pipeline.plugins?.[step.kind];
  const settings = Object.entries(step.config ?? {});
  const output = Object.entries(step.output);
  const proofLabel = (id: string) => editor.extensions.proofs.find((p) => p.proof === id)?.label ?? id;
  return (
    <>
      <Section title={t('kanbanPipelines.inspector.runs')}>
        {kind ? (
          <>
            <Row aside={t('kanbanPipelines.plugin.version', { version: kind.plugin_version })}>
              <span data-plugin-kind={step.kind}>{t('kanbanPipelines.plugin.runBy', { label: kind.label, plugin: kind.plugin_id })}</span>
            </Row>
            {kind.description && <p className="m-0 text-[11.5px] text-muted-foreground">{kind.description}</p>}
          </>
        ) : (
          <p data-plugin-missing={step.kind} className="m-0 rounded-lg bg-warning/10 px-3 py-2 text-[12px]">
            {t('kanbanPipelines.plugin.missing', { plugin: recorded?.plugin ?? step.kind.slice(0, step.kind.indexOf(':')) })}
          </p>
        )}
      </Section>
      {kind?.writes_remote && (
        <Section title={t('kanbanPipelines.remoteWrites.title')}>
          <p data-remote-writes={pipeline.remoteWrites ? 'allowed' : 'pending'} className="m-0 rounded-lg bg-muted/50 px-3 py-2 text-[12px]">
            {pipeline.remoteWrites ? remoteWritesText(pipeline.remoteWrites) : t('kanbanPipelines.remoteWrites.pendingPlugin')}
          </p>
        </Section>
      )}
      <Section title={t('kanbanPipelines.plugin.settings')}>
        {editing && kind ? <PluginConfigFields editor={editor} pipeline={pipeline} step={step} kind={kind} /> : settings.length ? settings.map(([name, value]) => (
          <Row key={name} aside={Array.isArray(value) ? value.join(', ') : String(value)}>
            <span data-plugin-setting={name}>{kind?.config_fields[name]?.label ?? name}</span>
          </Row>
        )) : <p className="m-0 text-[12px] text-muted-foreground">{t('kanbanPipelines.plugin.noSettings')}</p>}
      </Section>
      <Section title={t('kanbanPipelines.inspector.handsOver')}>
        {output.length ? output.map(([name, field]) => (
          <div key={name} data-output-field={name} className="flex items-center gap-2 rounded-lg bg-muted/50 px-3 py-1.5 text-[12px]">
            <span className="font-medium">{kind?.output_fields[name]?.label ?? name}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {kind?.output_fields[name] ? pluginFieldText(kind.output_fields[name]) : fieldTypeText(field)}
            </span>
          </div>
        )) : <p className="m-0 text-[12px] text-muted-foreground">{t('kanbanPipelines.inspector.handsOverEmpty')}</p>}
        <p className="m-0 text-[11.5px] text-muted-foreground/80">{t('kanbanPipelines.plugin.handsOverNote')}</p>
      </Section>
      <Section title={t('kanbanPipelines.leavesWhen')}>
        {step.proof.filter((p) => isPluginProofId(p.id)).map((proof, i) => (
          <div key={`${i}:${proof.id}`} data-proof={proof.id} className="flex flex-col gap-0.5 rounded-lg bg-muted/50 px-3 py-2 text-[12px]">
            <span className="font-medium">
              {t('kanbanPipelines.plugin.proof', { proof: proofLabel(proof.id), field: 'field' in proof ? proof.field : '' })}
            </span>
          </div>
        ))}
        <div data-proof="plugin_outcome" className="flex flex-col gap-0.5 rounded-lg bg-muted/50 px-3 py-2 text-[12px]">
          <span className="font-medium">{t('kanbanPipelines.plugin.passes')}</span>
          <span className="text-[11.5px] text-muted-foreground">{t('kanbanPipelines.plugin.otherwise')}</span>
        </div>
      </Section>
    </>
  );
}

function Inspector({ pipeline, editor }: { pipeline: KanbanPipelineView; editor: PipelineEditorValue }): ReactElement | null {
  const step = pipeline.steps.find((s) => s.id === editor.selectedStepId) ?? pipeline.steps[0];
  if (!step) return null;
  const byId = (id: string | undefined) => (id ? pipeline.steps.find((s) => s.id === id) ?? null : null);
  const behaviours = stepBehaviours(step);
  const fields = Object.entries(step.output);
  const required = fields.filter(([, f]) => f.required).map(([name]) => name);
  const optional = fields.filter(([, f]) => !f.required).map(([name]) => name);
  const own = hasOwnInstructions(step);
  const fallback = fallbackText(step);
  const next = passTarget(pipeline, step);
  const fail = byId(step.on.fail);
  // Only a fail that goes back is a loop, and only a loop has a round limit.
  const loops = !!fail && failGoesBack(pipeline, step);
  const timeout = byId(step.on.timeout);
  const failRuns = transitionRuns(pipeline, step, 'fail');
  // What the daemon does, not only what the definition declares.
  const unmet = proofOtherwise(pipeline, step);
  const failName = fail ? stepTitle(fail) : '';
  const otherwise = {
    loop: () => t('kanbanPipelines.inspector.otherwiseBack', { step: failName, max: step.maxIterations }),
    forward: () => t('kanbanPipelines.inspector.otherwiseForward', { step: failName }),
    end: () => t('kanbanPipelines.inspector.otherwiseEnd'),
    declared: () => t('kanbanPipelines.inspector.otherwiseDeclared', { step: failName }),
    block: () => t('kanbanPipelines.inspector.otherwiseBlock'),
  }[unmet]();
  // The approval's "otherwise" is a person's request for changes, not a failed field.
  const approvalUnmet = approvalOtherwise(pipeline, step);
  const approvalText = {
    loop: () => t('kanbanPipelines.inspector.approvalBack', { step: failName, max: step.maxIterations }),
    forward: () => t('kanbanPipelines.inspector.approvalForward', { step: failName }),
    waits: () => t('kanbanPipelines.inspector.approvalWaits'),
  }[approvalUnmet]();
  const editing = !editor.readOnly;
  const issuesOf = (...prefixes: string[]) => stepIssues(editor.issues, pipeline.steps, step.id, prefixes);
  // Issues of the step no section shows (its id, kind, scope).
  const headIssues = issuesOf('id', 'kind', 'scope', 'createdBy');

  return (
    <aside data-pipeline-inspector={step.id} aria-label={t('kanbanPipelines.inspector.label')}
      className="timon-island flex w-full flex-none flex-col gap-4 p-4 lg:w-80 lg:overflow-y-auto">
      {/* While a save is in flight its draft stays as it was sent. */}
      <fieldset disabled={editor.saving} className="contents">
        <header className="flex items-center gap-3">
          <KindTile kind={step.kind} size="md" />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[14px] font-semibold">{stepTitle(step)}</span>
            <span className="text-[11.5px] text-muted-foreground">
              {t(step.scope === 'job' ? 'kanbanPipelines.inspector.oncePerJob' : 'kanbanPipelines.inspector.perPart')}
              {!editing && <>{' · '}{t('kanbanPipelines.readOnly')}</>}
            </span>
          </div>
          {editing && canRemoveStep(pipeline.steps, step.id) && (
            <button type="button" data-step-remove={step.id} disabled={editor.saving}
              aria-label={t('kanbanPipelines.edit.removeStep', { step: stepTitle(step) })}
              title={t('kanbanPipelines.edit.removeStep', { step: stepTitle(step) })}
              onClick={() => editor.edit({ name: pipeline.name, steps: removeStep(pipeline.steps, step.id) })}
              className="grid size-8 flex-none place-items-center rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive">
              <Trash2 className="size-4" aria-hidden />
            </button>
          )}
        </header>
        <IssueLines issues={headIssues} />

        {behaviours.length > 0 && (
          <Section title={t('kanbanPipelines.inspector.builtinBehaviour')}>
            {behaviours.map((b) => (
              <p key={b} data-behaviour-line className="m-0 text-[12px] text-muted-foreground">{t(`kanbanPipelines.behaviour.${b}`)}</p>
            ))}
            <p className="m-0 text-[11.5px] text-muted-foreground/80">{t('kanbanPipelines.inspector.builtinBehaviourNote')}</p>
          </Section>
        )}

        {isGithubStepKind(step.kind) ? <GithubStepSections pipeline={pipeline} editor={editor} step={step} />
          : isPluginStepKind(step.kind) ? <PluginStepSections pipeline={pipeline} editor={editor} step={step} /> : (<>
        <Section title={t('kanbanPipelines.inspector.agent')}>
          {editing ? <AgentFields editor={editor} pipeline={pipeline} step={step} /> : (
            <>
              <Row aside={editor.agents[step.role ?? ''] ?? (editor.project ? null : t('kanbanPipelines.inspector.noProject'))}>
                {t('kanbanPipelines.runnerRole', { role: step.role ?? '' })}
              </Row>
              <Row aside={modelText(step)}>{t('kanbanPipelines.inspector.models')}</Row>
              {fallback && <Row aside={fallback}>{t('kanbanPipelines.inspector.fallback')}</Row>}
              <div className="flex items-center justify-between gap-2 pt-1 text-[12px]">
                <span className="font-medium">{t('kanbanPipelines.inspector.instructions')}</span>
                <Chip tone={own ? 'accent' : 'muted'}>
                  {t(own ? 'kanbanPipelines.badge.ownInstructions' : 'kanbanPipelines.badge.noInstructions')}
                </Chip>
              </div>
              <p className="m-0 whitespace-pre-wrap rounded-lg bg-muted/50 px-3 py-2 text-[12px] text-muted-foreground">
                {own ? step.instructions : t('kanbanPipelines.inspector.noInstructionsHint')}
              </p>
            </>
          )}
          <Locked title={t('kanbanPipelines.inspector.generatedContext')}>
            <ul className="m-0 flex list-disc flex-col gap-0.5 pl-4">
              {Array.from({ length: CONTEXT_LINES[step.kind as ChainStepKind] }, (_, i) => (
                <li key={i}>{t(`kanbanPipelines.context.${step.kind}.${i}`)}</li>
              ))}
            </ul>
            <p className="m-0 pt-1">{t('kanbanPipelines.context.asData')}</p>
          </Locked>
          {(step.kind === 'code' || step.kind === 'merge') && (
            <Locked title={t('kanbanPipelines.inspector.workspaceRules')}>
              <p className="m-0">{t(`kanbanPipelines.workspace.${step.kind}`)}</p>
            </Locked>
          )}
          <Locked title={t('kanbanPipelines.inspector.closingRules')}>
            <p className="m-0">
              {required.length
                ? t('kanbanPipelines.closing.required', { fields: required.join(', ') })
                : t('kanbanPipelines.closing.none')}
              {optional.length > 0 && ` ${t('kanbanPipelines.closing.optional', { fields: optional.join(', ') })}`}
            </p>
          </Locked>
        </Section>

        <Section title={t('kanbanPipelines.inspector.handsOver')}>
          {editing ? <ContractFields editor={editor} pipeline={pipeline} step={step} /> : fields.length ? fields.map(([name, field]) => (
            <div key={name} data-output-field={name} className="flex items-center gap-2 rounded-lg bg-muted/50 px-3 py-1.5 text-[12px]">
              <span className="font-medium">{name}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{fieldTypeText(field)}</span>
              <span className="text-[11px] text-muted-foreground">
                {t(field.required ? 'kanbanPipelines.inspector.required' : 'kanbanPipelines.inspector.optional')}
              </span>
            </div>
          )) : <p className="m-0 text-[12px] text-muted-foreground">{t('kanbanPipelines.inspector.handsOverEmpty')}</p>}
          <p className="m-0 text-[11.5px] text-muted-foreground/80">{t('kanbanPipelines.inspector.handsOverNote')}</p>
        </Section>

        <Section title={t('kanbanPipelines.leavesWhen')}>
          {step.proof.length ? step.proof.map((proof, i) => {
            const { key, vars } = proofText(proof);
            const approval = proof.id === 'approved_by_human';
            const said = approval ? approvalText : otherwise;
            const state = approval ? approvalUnmet : unmet;
            const body = (
              <>
                <span className="font-medium">{approval ? t('kanbanPipelines.proofKind.approved_by_human') : t(key, vars)}</span>
                <span className="text-[11.5px] text-muted-foreground">{said}</span>
                {/* A verdict that cannot be read is not a failed one: the review's own guard blocks it. */}
                {proof.id === 'review_verdict' && (
                  <span data-unreadable className="text-[11.5px] text-muted-foreground">{t('kanbanPipelines.inspector.unreadableBlocks')}</span>
                )}
              </>
            );
            return editing ? (
              // Keyed by place and kind: a removed proof does not hand its popover to the next one.
              <div key={`${i}:${proof.id}`} data-proof={proof.id} data-otherwise={state} className="flex flex-col gap-1">
                <ProofRow editor={editor} pipeline={pipeline} step={step} index={i} otherwise={said} issues={issuesOf(`proof.${i}`)}>
                  {body}
                </ProofRow>
              </div>
            ) : (
              <div key={i} data-proof={proof.id} data-otherwise={state} className="flex flex-col gap-0.5 rounded-lg bg-muted/50 px-3 py-2 text-[12px]">
                {body}
              </div>
            );
          }) : <p className="m-0 text-[12px] text-muted-foreground">{t('kanbanPipelines.inspector.noProof')}</p>}
          {editing && (
            <>
              {/* A refusal about the proofs as a whole (a review without its verdict proof). */}
              <IssueLines issues={issuesOf('proof').filter((i) => typeof i.path[3] !== 'number')} />
              <AddProof editor={editor} pipeline={pipeline} step={step} />
            </>
          )}
        </Section>

        </>)}

        <Section title={t('kanbanPipelines.inspector.then')}>
          <Row aside={next ? null : t(step.scope === 'job' ? 'kanbanPipelines.inspector.endOfJob' : 'kanbanPipelines.inspector.endOfChain')}>
            <span data-then="pass" className="font-medium text-success">{t('kanbanPipelines.port.pass')}</span>
            {' → '}
            {next ? stepTitle(next) : t('kanbanPipelines.inspector.end')}
          </Row>
          {fail && (
            <Row aside={!failRuns
              ? t('kanbanPipelines.inspector.declaredOnly')
              : loops ? t('kanbanPipelines.inspector.maxRounds', { max: step.maxIterations }) : null}>
              <span data-then={loops ? 'loop' : 'fail'} data-declared={failRuns ? undefined : 'true'} className="font-medium text-destructive">
                {t(loops ? 'kanbanPipelines.port.back' : 'kanbanPipelines.port.fail')}
              </span>
              {' → '}
              {stepTitle(fail)}
            </Row>
          )}
          {timeout && (
            <Row aside={t('kanbanPipelines.inspector.declaredOnly')}>
              <span data-then="timeout" data-declared="true" className="font-medium text-muted-foreground">{t('kanbanPipelines.port.timeout')}</span>
              {' → '}
              {stepTitle(timeout)}
            </Row>
          )}
          {step.terminal && <p className="m-0 text-[11.5px] text-muted-foreground/80">{t('kanbanPipelines.inspector.terminalNote')}</p>}
          {editing && <TransitionFields editor={editor} pipeline={pipeline} step={step} stepName={stepTitle} />}
        </Section>
      </fieldset>
    </aside>
  );
}

/** The outcomes the canvas draws for this pipeline, each in its own look. */
const LEGEND: ReadonlyArray<{ kind: CanvasArrowKind; key: string; tone: string }> = [
  { kind: 'pass', key: 'kanbanPipelines.legend.pass', tone: 'text-success' },
  { kind: 'fail', key: 'kanbanPipelines.legend.fail', tone: 'text-destructive' },
  { kind: 'loop', key: 'kanbanPipelines.legend.back', tone: 'text-destructive' },
  { kind: 'timeout', key: 'kanbanPipelines.legend.timeout', tone: 'text-muted-foreground' },
];

function Legend({ pipeline }: { pipeline: KanbanPipelineView }): ReactElement | null {
  const arrows = canvasArrows(pipeline);
  const drawn = new Set(arrows.map((a) => a.kind));
  const entries = LEGEND.filter((e) => drawn.has(e.kind));
  if (!entries.length) return null;
  return (
    <span data-legend className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-muted-foreground">
      {entries.map((e) => <span key={e.kind} data-legend-kind={e.kind} className={e.tone}>{t(e.key)}</span>)}
      {arrows.some((a) => a.declared) && <span data-legend-kind="declared" className="opacity-60">{t('kanbanPipelines.legend.declared')}</span>}
    </span>
  );
}

// ─── Header and actions ──────────────────────────────────────────────────

function Banner({ tone, children, action }: { tone: 'muted' | 'danger' | 'warning'; children: ReactNode; action?: ReactNode }): ReactElement {
  return (
    <div role={tone === 'muted' ? 'note' : 'alert'} className={cn(
      'flex flex-wrap items-center gap-2 rounded-lg px-3 py-2 text-[12.5px]',
      tone === 'danger' ? 'bg-destructive/10 text-destructive' : tone === 'warning' ? 'bg-warning/10 text-warning' : 'bg-muted/60 text-muted-foreground',
    )}>
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
}

function PipelineHeader({ pipeline, editor }: { pipeline: KanbanPipelineView; editor: PipelineEditorValue }): ReactElement {
  const editing = !editor.readOnly;
  const isNew = pipeline.id === NEW_PIPELINE_ID;
  const nameIssues = editor.issues.filter((i) => i.path[0] === 'name' || i.path[0] === 'id');
  const wholeIssues = pipelineIssues(editor.issues, pipeline.steps).filter((i) => !nameIssues.includes(i));
  const remove = async () => {
    const yes = await confirmAction({
      title: t('kanbanPipelines.edit.deleteTitle', { name: pipelineName(pipeline) || t('kanbanPipelines.edit.untitled') }),
      description: t(isNew ? 'kanbanPipelines.edit.deleteNewDescription' : 'kanbanPipelines.edit.deleteDescription'),
      confirmLabel: t('kanbanPipelines.edit.delete'),
      destructive: true,
    });
    if (yes) await editor.remove(pipeline.id);
  };
  // A pipeline that pushes and opens pull requests is a decision the person
  // takes: asked the first time (a new one, a duplicate, one that gains
  // open_pr), after which the daemon records who took it.
  // A plugin step that writes remotely says so in its own words: it is not GitHub.
  const forge = pipeline.steps.some((s) => s.kind === 'open_pr');
  const confirmRemoteWrites = (): Promise<boolean> => confirmAction({
    title: t(forge ? 'kanbanPipelines.remoteWrites.confirmTitle' : 'kanbanPipelines.remoteWrites.confirmTitlePlugin'),
    description: t(forge ? 'kanbanPipelines.remoteWrites.confirmDescription' : 'kanbanPipelines.remoteWrites.confirmDescriptionPlugin'),
    confirmLabel: t('kanbanPipelines.remoteWrites.confirm'),
  });
  const save = async () => {
    if (needsRemoteWriteConfirmation(pipeline, pipeline, editor.extensions) && !(await confirmRemoteWrites())) return;
    await editor.save();
  };
  const duplicate = async () => {
    if (writesOnForge(pipeline, editor.extensions) && !(await confirmRemoteWrites())) return;
    await editor.duplicate(pipeline.id);
  };
  // A reload that could not read the list keeps the draft and says why.
  const [reloadFailed, setReloadFailed] = useState(false);
  // While it reads, `saving` holds: Reload and the fields wait, and Save does
  // not claim to be saving.
  const [reloading, setReloading] = useState(false);
  const reloadAfterConflict = async () => {
    setReloading(true);
    try {
      setReloadFailed(!(await editor.resolveConflict()));
    } finally {
      setReloading(false);
    }
  };
  return (
    <div className="flex flex-col gap-2 px-5 pt-4">
      <header className="flex flex-wrap items-center gap-2">
        {editing ? (
          <Input
            data-pipeline-name
            aria-label={t('kanbanPipelines.edit.name')}
            value={pipeline.name}
            maxLength={120}
            placeholder={t('kanbanPipelines.edit.untitled')}
            disabled={editor.saving}
            onChange={(e) => editor.edit({ name: e.target.value, steps: pipeline.steps })}
            className={cn('h-8 w-64 max-w-full text-[15px] font-semibold', nameIssues.length && 'ring-1 ring-destructive')}
          />
        ) : (
          <h2 className="m-0 text-[16px] font-semibold">{pipelineName(pipeline)}</h2>
        )}
        <Chip>{t(pipeline.builtin ? 'kanbanPipelines.badge.builtin' : 'kanbanPipelines.badge.mine')}</Chip>
        {!editing && <Chip>{t('kanbanPipelines.readOnly')}</Chip>}
        {editor.dirty && <Chip tone="accent">{t(isNew ? 'kanbanPipelines.edit.notSavedYet' : 'kanbanPipelines.edit.unsaved')}</Chip>}
        <span className="ml-auto flex flex-wrap items-center gap-1.5">
          {editor.canEdit && !isNew && (
            <Button type="button" size="sm" variant={pipeline.builtin ? 'default' : 'ghost'} data-pipeline-duplicate
              disabled={editor.saving} onClick={() => void duplicate()}>
              <Copy aria-hidden />{t(pipeline.builtin ? 'kanbanPipelines.edit.duplicateToEdit' : 'kanbanPipelines.edit.duplicate')}
            </Button>
          )}
          {editing && (
            <Button type="button" size="sm" variant="ghost" data-pipeline-delete disabled={editor.saving} onClick={() => void remove()}
              className="text-destructive hover:bg-destructive/10 hover:text-destructive">
              <Trash2 aria-hidden />{t('kanbanPipelines.edit.delete')}
            </Button>
          )}
          {editing && editor.dirty && !isNew && (
            <Button type="button" size="sm" variant="ghost" data-pipeline-discard disabled={editor.saving} onClick={editor.discard}>
              {t('kanbanPipelines.edit.discard')}
            </Button>
          )}
          {editing && (
            <Button type="button" size="sm" data-pipeline-save disabled={!editor.dirty || editor.saving || editor.conflict}
              onClick={() => void save()}>
              {t(editor.saving && !reloading ? 'kanbanPipelines.edit.saving' : 'kanbanPipelines.edit.save')}
            </Button>
          )}
        </span>
      </header>
      {!editor.canEdit && <Banner tone="muted">{t('kanbanPipelines.edit.noRight')}</Banner>}
      {editor.canEdit && pipeline.builtin && <Banner tone="muted">{t('kanbanPipelines.edit.builtinNote')}</Banner>}
      {pipeline.remoteWrites && writesOnForge(pipeline, editor.extensions) && (
        <Banner tone="muted"><span data-pipeline-remote-writes>{t('kanbanPipelines.remoteWrites.banner', { who: remoteWritesText(pipeline.remoteWrites) })}</span></Banner>
      )}
      {editor.conflict ? (
        <Banner tone="warning" action={(
          <Button type="button" size="sm" variant="ghost" data-pipeline-reload disabled={editor.saving}
            onClick={() => void reloadAfterConflict()}>
            {t('kanbanPipelines.edit.reload')}
          </Button>
        )}>
          <span data-pipeline-conflict>{t('kanbanPipelines.edit.conflict')}</span>
          {reloadFailed && editor.writeError && <span data-pipeline-reload-error className="block">{editor.writeError}</span>}
        </Banner>
      ) : editor.issues.length > 0 ? (
        // The issues themselves are on their steps and fields: say only where to look.
        <Banner tone="danger"><span data-pipeline-refused>{t('kanbanPipelines.edit.refused', { count: editor.issues.length })}</span></Banner>
      ) : editor.writeError && (
        <Banner tone="danger"><span data-pipeline-write-error>{editor.writeError}</span></Banner>
      )}
      <IssueLines issues={[...nameIssues, ...wholeIssues]} />
      <Legend pipeline={pipeline} />
    </div>
  );
}

// ─── Editor ──────────────────────────────────────────────────────────────

/**
 * The product's pipeline editor: the fallback occupant of
 * `kanban.pipeline.editor`. It shows every pipeline the account sees exactly
 * as its definition says, and lets an account holding
 * `kanban-pipelines:manage` change its own (a built-in is duplicated first).
 */
export function ProductPipelineEditor(): ReactElement | null {
  const editor = usePipelineEditor();
  if (!editor) return null;
  const pipeline = editor.selected;
  return (
    // Narrower than `lg`, the three areas no longer fit side by side: they
    // stack (list, canvas, inspector) and the editor scrolls as a whole, the
    // canvas scrolling sideways on its own when its drawing is wider.
    <div
      data-pipeline-editor
      className="timon-island-backdrop flex min-h-0 flex-1 flex-col gap-[var(--timon-island-gap)] overflow-y-auto rounded-[var(--timon-island-radius)] p-[var(--timon-island-gap)] lg:flex-row lg:overflow-hidden"
    >
      <PipelineList editor={editor} />
      <section aria-label={t('kanbanPipelines.canvas.label')} className="timon-island flex min-w-0 flex-none flex-col overflow-x-auto lg:flex-1 lg:overflow-auto">
        {editor.error ? (
          <p role="alert" className="m-auto p-6 text-[13px] text-destructive">{editor.error}</p>
        ) : !pipeline ? (
          <p className="m-auto p-6 text-[13px] text-muted-foreground">
            {t(editor.loading ? 'kanbanPipelines.loading' : 'kanbanPipelines.empty')}
          </p>
        ) : (
          <>
            <PipelineHeader pipeline={pipeline} editor={editor} />
            <Canvas pipeline={pipeline} editor={editor} />
          </>
        )}
      </section>
      {pipeline && !editor.error && <Inspector pipeline={pipeline} editor={editor} />}
    </div>
  );
}
