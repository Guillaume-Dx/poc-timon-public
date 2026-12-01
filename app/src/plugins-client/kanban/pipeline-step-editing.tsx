'use client';

/**
 * The editing controls of the product's pipeline editor: the "+" that inserts
 * a step on an arrow, and the inspector's fields when the selected pipeline
 * can be changed (an own pipeline, with `kanban-pipelines:manage`). Every
 * change goes through `editor.edit` with the whole steps list, rewritten by
 * the pure helpers of `pipeline-edit-model.ts`; nothing here talks to the
 * daemon.
 */

import { useId, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { ChevronDown, Plus, Trash2 } from 'lucide-react';
import { AnchoredPopover } from '@/components/anchored-popover';
import { ModelPickerPopover, type ModelPick, type ModelPickerTriggerProps } from '@/components/model-picker';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { PipelineEditorValue } from './pipeline-editor-context';
import {
  APPROVAL_PROOF, canAddApproval, ENUM_VALUE, FIELD_TYPES, failTargets, fieldOfType, insertableJobKinds, insertableKinds, insertGithubStep,
  insertPluginStep, insertStep, MAX_INSTRUCTIONS_LENGTH, MAX_ITERATIONS, setStepConfig,
  MAX_OUTPUT_FIELDS, MAX_PROOFS, newProof, parseEnumValues, PROOF_FIELD_TYPE, proofFields, removeOutputField, removeProof,
  rolesFor, setOnFail, setOutputField, setPublicationApproval, setProof, setStepFallback, setStepModel, SLUG, stepIssues, uniqueFieldName, updateStep,
  type PipelineIssue, type ProofId,
} from './pipeline-edit-model';
import { hasApproval } from './pipeline-editor-model';
import type {
  ChainStepKind, GithubStepKind, KanbanPipelineView, PipelineConfigValue, PipelineFieldType, PipelineOutputField, PipelineStepKind, PipelineStepProof,
  PipelineStepView, PluginFieldView, PluginStepKindView,
} from './pipeline-types';

const SELECT = 'h-8 min-w-0 rounded-md border border-input bg-muted/40 px-2 text-[12.5px]';

/** Applies `patch` to one step of the selected pipeline. */
function useStepPatch(editor: PipelineEditorValue, pipeline: KanbanPipelineView) {
  return (id: string, patch: (step: PipelineStepView) => PipelineStepView) =>
    editor.edit({ name: pipeline.name, steps: updateStep(pipeline.steps, id, patch) });
}

/** The API's refusals about one part of a step, in the daemon's words, where the field is. */
export function IssueLines({ issues }: { issues: readonly PipelineIssue[] }): ReactElement | null {
  if (!issues.length) return null;
  return (
    <ul data-step-issues className="m-0 flex list-none flex-col gap-0.5 p-0">
      {issues.map((issue, i) => (
        <li key={i} role="alert" className="rounded-md bg-destructive/10 px-2 py-1 text-[11.5px] text-destructive">{issue.message}</li>
      ))}
    </ul>
  );
}

// ─── "+" on an arrow ─────────────────────────────────────────────────────

/** The "+" on the arrow after `afterId`: inserts a step of a kind the line
 *  still lacks and that fits there. Absent when none fits. */
export function InsertStepButton({
  editor, pipeline, afterId, kindLabel,
}: {
  editor: PipelineEditorValue;
  pipeline: KanbanPipelineView;
  afterId: string;
  kindLabel: (kind: PipelineStepKind) => string;
}): ReactElement | null {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const kinds = insertableKinds(pipeline.steps, afterId);
  if (editor.readOnly || !kinds.length) return null;
  const insert = (kind: ChainStepKind) => {
    const next = insertStep(pipeline.steps, afterId, kind);
    editor.edit({ name: pipeline.name, steps: next.steps });
    editor.selectStep(next.id);
    setOpen(false);
  };
  return (
    <>
      <button
        ref={anchor}
        type="button"
        data-insert-after={afterId}
        aria-label={t('kanbanPipelines.edit.insertAfter', { step: afterId })}
        aria-expanded={open}
        disabled={editor.saving}
        onClick={() => setOpen((o) => !o)}
        className="grid size-6 place-items-center rounded-full bg-card text-muted-foreground shadow-sm ring-1 ring-success/50 transition-colors hover:bg-primary hover:text-primary-foreground"
      >
        <Plus className="size-3.5" aria-hidden />
      </button>
      <AnchoredPopover open={open} onClose={() => setOpen(false)} anchorRef={anchor} align="start" width={220}
        label={t('kanbanPipelines.edit.insertTitle')}>
        <div className="flex flex-col gap-1 p-2">
          <p className="m-0 px-2 pb-1 text-[11.5px] text-muted-foreground">{t('kanbanPipelines.edit.insertTitle')}</p>
          {kinds.map((kind) => (
            <button key={kind} type="button" data-insert-kind={kind} onClick={() => insert(kind)}
              className="rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-muted">
              {kindLabel(kind)}
            </button>
          ))}
        </div>
      </AnchoredPopover>
    </>
  );
}

// ─── Agent ───────────────────────────────────────────────────────────────

/** The trigger of a step's model picker: what the step runs on, or "from the agent". */
function modelTrigger(
  props: ModelPickerTriggerProps,
  { label, value, inherit, issue }: { label: string; value: string | null; inherit: string; issue: boolean },
): ReactElement {
  return (
    <button type="button" {...props} title={label}
      className={cn('flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md bg-muted/50 px-2 text-left text-[12px] hover:bg-muted disabled:opacity-60',
        issue && 'ring-1 ring-destructive')}>
      <span className={cn('min-w-0 flex-1 truncate', !value && 'text-muted-foreground')}>{value ?? inherit}</span>
      <ChevronDown className="size-3.5 flex-none text-muted-foreground" aria-hidden />
    </button>
  );
}

function Labelled({ label, children }: { label: string; children: ReactNode }): ReactElement {
  return (
    <label className="flex items-center justify-between gap-3 text-[12px]">
      <span className="flex-none font-medium">{label}</span>
      {children}
    </label>
  );
}

/** Role, models and instructions of the step, editable. */
export function AgentFields({
  editor, pipeline, step,
}: { editor: PipelineEditorValue; pipeline: KanbanPipelineView; step: PipelineStepView }): ReactElement {
  const patch = useStepPatch(editor, pipeline);
  const instructionsId = useId();
  const issuesOf = (...prefixes: string[]) => stepIssues(editor.issues, pipeline.steps, step.id, prefixes);
  const roleIssues = issuesOf('role');
  const modelIssues = issuesOf('backend', 'model');
  const fallbackIssues = issuesOf('fallbackBackend', 'fallbackModel');
  const instructionIssues = issuesOf('instructions');
  const model: ModelPick | null = step.backend ? { backend: step.backend as ModelPick['backend'], model: step.model ?? '' } : null;
  const fallback: ModelPick | null = step.fallbackBackend && step.fallbackBackend !== 'none'
    ? { backend: step.fallbackBackend as ModelPick['backend'], model: step.fallbackModel ?? '' }
    : null;
  const never = step.fallbackBackend === 'none';
  // Every step this edits names its role (the daemon runs the others).
  const role = step.role ?? '';
  const agent = editor.agents[role];
  const inherit = t('kanbanPipelines.inspector.modelFromAgent');
  return (
    <div data-edit-agent className="flex flex-col gap-2">
      <Labelled label={t('kanbanPipelines.edit.role')}>
        <span className="flex min-w-0 items-center gap-2">
          {agent && <span className="truncate text-[11.5px] text-muted-foreground">{agent}</span>}
          <select data-edit-role value={role} disabled={step.kind === 'doc'}
            onChange={(e) => patch(step.id, (s) => ({ ...s, role: e.target.value }))}
            className={cn(SELECT, roleIssues.length && 'ring-1 ring-destructive')}>
            {!rolesFor(step.kind).includes(role) && <option value={role}>{role}</option>}
            {rolesFor(step.kind).map((role) => <option key={role} value={role}>{role}</option>)}
          </select>
        </span>
      </Labelled>
      {step.kind === 'doc' && <p className="m-0 text-[11.5px] text-muted-foreground">{t('kanbanPipelines.edit.docRole')}</p>}
      <IssueLines issues={roleIssues} />

      <Labelled label={t('kanbanPipelines.inspector.models')}>
        <span data-edit-model className="flex min-w-0 flex-1 justify-end">
          <ModelPickerPopover
            value={model}
            onChange={(pick) => patch(step.id, (s) => setStepModel(s, pick))}
            inherit={{ label: inherit, hint: t('kanbanPipelines.edit.modelFromAgentHint') }}
            label={t('kanbanPipelines.inspector.models')}
            allowCustomSlug
            renderTrigger={(props) => modelTrigger(props, {
              label: t('kanbanPipelines.inspector.models'),
              value: model ? [model.backend, model.model].filter(Boolean).join(' · ') : null,
              inherit,
              issue: modelIssues.length > 0,
            })}
          />
        </span>
      </Labelled>
      <IssueLines issues={modelIssues} />

      <Labelled label={t('kanbanPipelines.inspector.fallback')}>
        <span data-edit-fallback className="flex min-w-0 flex-1 justify-end">
          <ModelPickerPopover
            value={fallback}
            disabled={never}
            onChange={(pick) => patch(step.id, (s) => setStepFallback(s, pick))}
            inherit={{ label: inherit }}
            label={t('kanbanPipelines.inspector.fallback')}
            allowCustomSlug
            renderTrigger={(props) => modelTrigger(props, {
              label: t('kanbanPipelines.inspector.fallback'),
              value: never ? t('kanbanPipelines.inspector.fallbackNone')
                : fallback ? [fallback.backend, fallback.model].filter(Boolean).join(' · ') : null,
              inherit,
              issue: fallbackIssues.length > 0,
            })}
          />
        </span>
      </Labelled>
      <label className="flex items-center gap-2 text-[11.5px] text-muted-foreground">
        <input type="checkbox" data-edit-fallback-never checked={never}
          onChange={(e) => patch(step.id, (s) => setStepFallback(s, e.target.checked ? 'none' : null))} />
        {t('kanbanPipelines.edit.fallbackNever')}
      </label>
      <IssueLines issues={fallbackIssues} />

      <label htmlFor={instructionsId} className="pt-1 text-[12px] font-medium">{t('kanbanPipelines.inspector.instructions')}</label>
      <Textarea
        id={instructionsId}
        data-edit-instructions
        value={step.instructions}
        maxLength={MAX_INSTRUCTIONS_LENGTH}
        rows={5}
        placeholder={t('kanbanPipelines.inspector.noInstructionsHint')}
        onChange={(e) => patch(step.id, (s) => ({ ...s, instructions: e.target.value }))}
        className={cn('text-[12.5px] md:text-[12.5px]', instructionIssues.length && 'ring-1 ring-destructive')}
      />
      <span className="self-end text-[11px] text-muted-foreground">
        {t('kanbanPipelines.edit.instructionsCount', { count: step.instructions.length, max: MAX_INSTRUCTIONS_LENGTH })}
      </span>
      <IssueLines issues={instructionIssues} />
    </div>
  );
}

// ─── Hands over (the contract) ───────────────────────────────────────────

function FieldRow({
  name, field, taken, onChange, onRemove, issues,
}: {
  name: string;
  field: PipelineOutputField;
  /** The step's other field names: a rename onto one of them is refused. */
  taken: readonly string[];
  onChange: (name: string, field: PipelineOutputField) => void;
  onRemove: () => void;
  issues: readonly PipelineIssue[];
}): ReactElement {
  // The name and the enum values are typed freely and applied once they are
  // valid, so a half-typed name never renames the field (nor its proofs).
  const [typedName, setTypedName] = useState(name);
  const [typedValues, setTypedValues] = useState(field.type === 'enum' ? field.values.join(', ') : '');
  const nameTaken = typedName !== name && taken.includes(typedName);
  const nameValid = SLUG.test(typedName) && !nameTaken;
  const values = parseEnumValues(typedValues);
  const valuesValid = values.length > 0 && values.every((v) => ENUM_VALUE.test(v)) && new Set(values).size === values.length;
  return (
    <div data-output-field={name} className={cn('flex flex-col gap-1.5 rounded-lg bg-muted/50 px-2.5 py-2', issues.length && 'ring-1 ring-destructive')}>
      <div className="flex items-center gap-1.5">
        <Input
          data-edit-field-name
          aria-label={t('kanbanPipelines.edit.fieldName')}
          value={typedName}
          aria-invalid={!nameValid}
          onChange={(e) => setTypedName(e.target.value)}
          onBlur={() => { if (nameValid && typedName !== name) onChange(typedName, field); else setTypedName(name); }}
          className={cn('h-8 min-w-0 flex-1 text-[12.5px] md:text-[12.5px]', !nameValid && 'ring-1 ring-destructive')}
        />
        <select data-edit-field-type aria-label={t('kanbanPipelines.edit.fieldType')} value={field.type}
          onChange={(e) => {
            const next = fieldOfType(e.target.value as PipelineFieldType, field);
            if (next.type === 'enum') setTypedValues(next.values.join(', '));
            onChange(name, next);
          }}
          className={cn(SELECT, 'w-32')}>
          {FIELD_TYPES.map((type) => <option key={type} value={type}>{t(`kanbanPipelines.fieldType.${type === 'enum' ? 'enum' : type}`)}</option>)}
        </select>
        <button type="button" data-edit-field-remove aria-label={t('kanbanPipelines.edit.fieldRemove', { field: name })} onClick={onRemove}
          className="grid size-7 flex-none place-items-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive">
          <Trash2 className="size-3.5" aria-hidden />
        </button>
      </div>
      {nameTaken && (
        <p data-field-name-taken className="m-0 text-[11.5px] text-destructive">
          {t('kanbanPipelines.edit.fieldNameTaken', { field: typedName })}
        </p>
      )}
      {field.type === 'enum' && (
        <Input
          data-edit-field-values
          aria-label={t('kanbanPipelines.edit.fieldValues')}
          placeholder={t('kanbanPipelines.edit.fieldValuesHint')}
          value={typedValues}
          aria-invalid={!valuesValid}
          onChange={(e) => setTypedValues(e.target.value)}
          onBlur={() => { if (valuesValid) onChange(name, { ...field, values }); }}
          className={cn('h-8 text-[12.5px] md:text-[12.5px]', !valuesValid && 'ring-1 ring-destructive')}
        />
      )}
      <label className="flex items-center gap-2 text-[11.5px] text-muted-foreground">
        <input type="checkbox" data-edit-field-required checked={field.required}
          onChange={(e) => onChange(name, { ...field, required: e.target.checked })} />
        {t('kanbanPipelines.inspector.required')}
      </label>
      <IssueLines issues={issues} />
    </div>
  );
}

export function ContractFields({
  editor, pipeline, step,
}: { editor: PipelineEditorValue; pipeline: KanbanPipelineView; step: PipelineStepView }): ReactElement {
  const patch = useStepPatch(editor, pipeline);
  const fields = Object.entries(step.output);
  const all = stepIssues(editor.issues, pipeline.steps, step.id, ['output']);
  // An issue's path names the field only when it is a schema word: the
  // daemon hides any other key, so those stay at the section's foot.
  const ofField = (name: string) => all.filter((i) => i.path[3] === name);
  const loose = all.filter((i) => !fields.some(([name]) => i.path[3] === name));
  return (
    <div data-edit-contract className="flex flex-col gap-1.5">
      {fields.map(([name, field]) => (
        <FieldRow key={name} name={name} field={field} issues={ofField(name)}
          taken={fields.map(([other]) => other).filter((other) => other !== name)}
          onChange={(next, value) => patch(step.id, (s) => setOutputField(s, next, value, name))}
          onRemove={() => patch(step.id, (s) => removeOutputField(s, name))} />
      ))}
      {!fields.length && <p className="m-0 text-[12px] text-muted-foreground">{t('kanbanPipelines.inspector.handsOverEmpty')}</p>}
      <IssueLines issues={loose} />
      {fields.length < MAX_OUTPUT_FIELDS && (
        <Button type="button" variant="ghost" size="sm" data-edit-field-add className="self-start"
          onClick={() => patch(step.id, (s) => setOutputField(s, uniqueFieldName(s), { type: 'text', required: true }))}>
          <Plus aria-hidden />{t('kanbanPipelines.edit.fieldAdd')}
        </Button>
      )}
    </div>
  );
}

// ─── Leaves when (the proofs) ────────────────────────────────────────────

/**
 * A proof's popover: what it checks, its settings, what happens otherwise,
 * then validate or remove. The settings are a local copy until validated, so
 * the row behind it never changes shape while a person is choosing.
 */
function ProofPopover({
  step, proof, otherwise, anchor, open, onClose, onValidate, onRemove,
}: {
  step: PipelineStepView;
  proof: PipelineStepProof;
  otherwise: string;
  anchor: React.RefObject<HTMLButtonElement | null>;
  open: boolean;
  onClose: () => void;
  onValidate: (proof: PipelineStepProof) => void;
  onRemove: () => void;
}): ReactElement {
  const [draft, setDraft] = useState<PipelineStepProof>(proof);
  const enumValues = (field: string) => {
    const f = step.output[field];
    return f?.type === 'enum' ? f.values : [];
  };
  const values = draft.id === 'review_verdict' ? enumValues(draft.field) : [];
  // The approval reads no field: what it checks is a person's decision.
  const approval = draft.id === 'approved_by_human';
  return (
    <AnchoredPopover open={open} onClose={onClose} anchorRef={anchor} align="start" width={300}
      label={t(`kanbanPipelines.proofKind.${draft.id}`)}>
      <div data-proof-popover={draft.id} className="flex flex-col gap-3 p-3 text-[12.5px]">
        <div className="flex flex-col gap-0.5">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t('kanbanPipelines.edit.proofChecks')}</span>
          <span className="font-medium">{t(`kanbanPipelines.proofKind.${draft.id}`)}</span>
          <span className="text-[11.5px] text-muted-foreground">{t(`kanbanPipelines.proofHelp.${draft.id}`)}</span>
        </div>
        {!('field' in draft) ? (
          <div data-proof-approvers className="flex flex-col gap-0.5">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t('kanbanPipelines.edit.approvalWho')}</span>
            <span className="text-[11.5px] text-muted-foreground">{t('kanbanPipelines.edit.approvalWhoText')}</span>
          </div>
        ) : (
          <ProofFieldSelect step={step} draft={draft} enumValues={enumValues} onChange={setDraft} />
        )}
        {draft.id === 'review_verdict' && (
          <Labelled label={t('kanbanPipelines.edit.proofEquals')}>
            <select data-proof-equals value={draft.equals} className={SELECT}
              onChange={(e) => setDraft({ ...draft, equals: e.target.value })}>
              {!values.includes(draft.equals) && <option value={draft.equals}>{draft.equals}</option>}
              {values.map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </Labelled>
        )}
        <div className="flex flex-col gap-0.5 rounded-md bg-muted/50 px-2.5 py-2">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t(approval ? 'kanbanPipelines.edit.approvalOtherwise' : 'kanbanPipelines.edit.proofOtherwise')}
          </span>
          <span className="text-[11.5px] text-muted-foreground">{otherwise}</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" size="sm" data-proof-remove onClick={onRemove}
            className="text-destructive hover:bg-destructive/10 hover:text-destructive">
            <Trash2 aria-hidden />{t('kanbanPipelines.edit.proofRemove')}
          </Button>
          <Button type="button" size="sm" data-proof-validate onClick={() => onValidate(draft)}>{t('kanbanPipelines.edit.proofValidate')}</Button>
        </div>
      </div>
    </AnchoredPopover>
  );
}

/** The contract field a field proof reads; a verdict keeps an expected value of the new field. */
function ProofFieldSelect({
  step, draft, enumValues, onChange,
}: {
  step: PipelineStepView;
  draft: Extract<PipelineStepProof, { field: string }>;
  enumValues: (field: string) => string[];
  onChange: (proof: PipelineStepProof) => void;
}): ReactElement {
  // A plugin's proof is set in the plugin step's own section, never here.
  const fields = draft.id === 'review_verdict' || draft.id === 'merged_sha' ? proofFields(step, draft.id) : [];
  return (
    <Labelled label={t('kanbanPipelines.edit.proofField')}>
      <select data-proof-field value={draft.field} className={SELECT}
        onChange={(e) => onChange(draft.id === 'review_verdict'
          ? { ...draft, field: e.target.value, equals: enumValues(e.target.value).includes(draft.equals) ? draft.equals : enumValues(e.target.value)[0] ?? '' }
          : { ...draft, field: e.target.value })}>
        {!fields.includes(draft.field) && <option value={draft.field}>{draft.field}</option>}
        {fields.map((f) => <option key={f} value={f}>{f}</option>)}
      </select>
    </Labelled>
  );
}

/** One proof row: a button whose look never changes; its settings open in a popover. */
export function ProofRow({
  editor, pipeline, step, index, children, otherwise, issues,
}: {
  editor: PipelineEditorValue;
  pipeline: KanbanPipelineView;
  step: PipelineStepView;
  index: number;
  children: ReactNode;
  otherwise: string;
  issues: readonly PipelineIssue[];
}): ReactElement {
  const patch = useStepPatch(editor, pipeline);
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const proof = step.proof[index]!;
  return (
    <>
      <button ref={anchor} type="button" data-proof-open={proof.id} aria-expanded={open} onClick={() => setOpen((o) => !o)}
        className={cn('flex w-full flex-col gap-0.5 rounded-lg bg-muted/50 px-3 py-2 text-left text-[12px] hover:bg-muted',
          issues.length && 'ring-1 ring-destructive')}>
        {children}
      </button>
      {open && (
        <ProofPopover step={step} proof={proof} otherwise={otherwise} anchor={anchor} open={open} onClose={() => setOpen(false)}
          onValidate={(next) => { patch(step.id, (s) => setProof(s, index, next)); setOpen(false); }}
          onRemove={() => { patch(step.id, (s) => removeProof(s, index)); setOpen(false); }} />
      )}
      <IssueLines issues={issues} />
    </>
  );
}

/** "+ Add a proof": the proofs the daemon checks whose field type the step hands over. */
export function AddProof({ editor, pipeline, step }: { editor: PipelineEditorValue; pipeline: KanbanPipelineView; step: PipelineStepView }): ReactElement | null {
  const patch = useStepPatch(editor, pipeline);
  const fieldChoices = (Object.keys(PROOF_FIELD_TYPE) as ProofId[])
    .map((id) => ({ id, proof: newProof(step, id) }))
    .filter((c): c is { id: ProofId; proof: PipelineStepProof } => c.proof !== null);
  // The approval reads no field: any part step may wait for a person, once.
  const choices: { id: PipelineStepProof['id']; proof: PipelineStepProof }[] = canAddApproval(step)
    ? [...fieldChoices, { id: APPROVAL_PROOF, proof: { id: APPROVAL_PROOF } }]
    : fieldChoices;
  if (step.proof.length >= MAX_PROOFS) return null;
  const needsField = !fieldChoices.length
    ? <p className="m-0 text-[11.5px] text-muted-foreground">{t('kanbanPipelines.edit.proofNeedsField')}</p>
    : null;
  if (!choices.length) return needsField;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap gap-1.5">
        {choices.map(({ id, proof }) => (
          <Button key={id} type="button" variant="ghost" size="sm" data-proof-add={id}
            onClick={() => patch(step.id, (s) => setProof(s, s.proof.length, proof))}>
            <Plus aria-hidden />{t('kanbanPipelines.edit.proofAdd', { proof: t(`kanbanPipelines.proofKind.${id}`) })}
          </Button>
        ))}
      </div>
      {needsField}
    </div>
  );
}

// ─── Then (the transitions) ──────────────────────────────────────────────

export function TransitionFields({
  editor, pipeline, step, stepName,
}: {
  editor: PipelineEditorValue;
  pipeline: KanbanPipelineView;
  step: PipelineStepView;
  stepName: (step: PipelineStepView) => string;
}): ReactElement | null {
  const patch = useStepPatch(editor, pipeline);
  if (step.scope !== 'part') return null;
  const targets = failTargets(pipeline.steps, step.id);
  const next = pipeline.steps.find((s) => s.id === step.on.pass);
  const failIssues = stepIssues(editor.issues, pipeline.steps, step.id, ['on.fail', 'maxIterations']);
  const timeoutIssues = stepIssues(editor.issues, pipeline.steps, step.id, ['on.timeout', 'on.pass', 'terminal']);
  // A review fails on its verdict; a step a person approves fails when they
  // request changes. Only an earlier step can take the work back.
  const fails = step.kind === 'review' || (hasApproval(step) && targets.length > 0);
  return (
    <div data-edit-transitions className="flex flex-col gap-2">
      {fails && (
        <>
          <Labelled label={t('kanbanPipelines.edit.failTo')}>
            <select data-edit-fail value={step.on.fail ?? ''} className={cn(SELECT, failIssues.length && 'ring-1 ring-destructive')}
              onChange={(e) => patch(step.id, (s) => {
                const { fail: _old, ...on } = s.on;
                return { ...s, on: e.target.value ? { ...on, fail: e.target.value } : on };
              })}>
              <option value="">{t('kanbanPipelines.edit.failNone')}</option>
              {targets.map((target) => <option key={target.id} value={target.id}>{stepName(target)}</option>)}
            </select>
          </Labelled>
          {step.on.fail && (
            <Labelled label={t('kanbanPipelines.edit.maxIterations')}>
              <Input type="number" data-edit-max-iterations min={MAX_ITERATIONS.min} max={MAX_ITERATIONS.max} value={step.maxIterations}
                onChange={(e) => {
                  const n = Math.round(Number(e.target.value));
                  if (Number.isFinite(n)) patch(step.id, (s) => ({ ...s, maxIterations: Math.min(MAX_ITERATIONS.max, Math.max(MAX_ITERATIONS.min, n)) }));
                }}
                className="h-8 w-20 text-[12.5px] md:text-[12.5px]" />
            </Labelled>
          )}
          <IssueLines issues={failIssues} />
        </>
      )}
      {next && (
        <label className="flex items-center gap-2 text-[11.5px] text-muted-foreground">
          <input type="checkbox" data-edit-timeout checked={!!step.on.timeout}
            onChange={(e) => patch(step.id, (s) => {
              const { timeout: _old, ...on } = s.on;
              return { ...s, on: e.target.checked ? { ...on, timeout: next.id } : on };
            })} />
          {t('kanbanPipelines.edit.timeoutTo', { step: stepName(next) })}
        </label>
      )}
      <IssueLines issues={timeoutIssues} />
      <p className="m-0 text-[11.5px] text-muted-foreground/80">{t('kanbanPipelines.edit.lineNote')}</p>
    </div>
  );
}

// ─── GitHub steps ────────────────────────────────────────────────────────

/**
 * The "+" after the part stack: the GitHub steps the job still lacks, in
 * their order (`open_pr` first), and the step kinds plugins provide now, by
 * their label. A pipeline ends its job on one family or the other, so one
 * hides the other once a step of it is there. Absent when none is offered.
 */
export function AddJobStepButton({
  editor, pipeline, kindLabel,
}: {
  editor: PipelineEditorValue;
  pipeline: KanbanPipelineView;
  kindLabel: (kind: PipelineStepKind) => string;
}): ReactElement | null {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const { github, plugins } = insertableJobKinds(pipeline.steps, editor.extensions);
  if (editor.readOnly || (!github.length && !plugins.length)) return null;
  const done = (next: { steps: PipelineStepView[]; id: string }) => {
    editor.edit({ name: pipeline.name, steps: next.steps });
    editor.selectStep(next.id);
    setOpen(false);
  };
  const insertGithub = (kind: GithubStepKind) => done(insertGithubStep(pipeline.steps, kind));
  const insertPlugin = (view: PluginStepKindView) => done(insertPluginStep(pipeline.steps, view));
  return (
    <>
      <button
        ref={anchor}
        type="button"
        data-insert-github
        aria-label={t('kanbanPipelines.edit.addJobStep')}
        title={t('kanbanPipelines.edit.addJobStep')}
        aria-expanded={open}
        disabled={editor.saving}
        onClick={() => setOpen((o) => !o)}
        className="grid size-6 place-items-center rounded-full bg-card text-muted-foreground shadow-sm ring-1 ring-muted-foreground/40 transition-colors hover:bg-primary hover:text-primary-foreground"
      >
        <Plus className="size-3.5" aria-hidden />
      </button>
      <AnchoredPopover open={open} onClose={() => setOpen(false)} anchorRef={anchor} align="start" width={280}
        label={t('kanbanPipelines.edit.addJobStep')}>
        <div className="flex flex-col gap-1 p-2">
          <p className="m-0 px-2 pb-1 text-[11.5px] text-muted-foreground">{t('kanbanPipelines.edit.addJobStepHint')}</p>
          {github.map((kind) => (
            <button key={kind} type="button" data-insert-kind={kind} onClick={() => insertGithub(kind)}
              className="flex flex-col rounded-md px-2 py-1.5 text-left hover:bg-muted">
              <span className="text-[13px]">{kindLabel(kind)}</span>
              <span className="text-[11.5px] text-muted-foreground">{t(`kanbanPipelines.kindHelp.${kind}`)}</span>
            </button>
          ))}
          {plugins.length > 0 && (
            <p className="m-0 px-2 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              {t('kanbanPipelines.plugin.fromPlugins')}
            </p>
          )}
          {plugins.map((view) => (
            <button key={view.kind} type="button" data-insert-kind={view.kind} data-insert-plugin-kind={view.kind}
              onClick={() => insertPlugin(view)} className="flex flex-col rounded-md px-2 py-1.5 text-left hover:bg-muted">
              <span className="text-[13px]">{view.label}</span>
              <span className="text-[11.5px] text-muted-foreground">
                {view.description ?? t('kanbanPipelines.plugin.providedBy', { plugin: view.plugin_id })}
              </span>
            </button>
          ))}
        </div>
      </AnchoredPopover>
    </>
  );
}

/** A list setting in a text area: one item per line. */
function linesOf(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/**
 * One setting of a plugin step, drawn from the closed field vocabulary the
 * plugin declared: never from the plugin's own markup.
 */
function PluginConfigInput({
  name, field, value, onChange,
}: {
  name: string;
  field: PluginFieldView;
  value: PipelineConfigValue | undefined;
  onChange: (value: PipelineConfigValue | undefined) => void;
}): ReactElement {
  const label = field.label ?? name;
  const id = useId();
  switch (field.type) {
    case 'boolean':
      return (
        <label data-plugin-config={name} className="flex items-center justify-between gap-3 text-[12px]">
          <span className="font-medium">{label}</span>
          <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        </label>
      );
    case 'enum':
      return (
        <Labelled label={label}>
          <select data-plugin-config={name} value={typeof value === 'string' ? value : ''} className={SELECT}
            onChange={(e) => onChange(e.target.value || undefined)}>
            <option value="">{t(field.required ? 'kanbanPipelines.plugin.choose' : 'kanbanPipelines.plugin.none')}</option>
            {(field.values ?? []).map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </Labelled>
      );
    case 'number':
      return (
        <Labelled label={label}>
          <Input data-plugin-config={name} type="number" className="h-8 w-28 text-[12.5px]"
            value={typeof value === 'number' ? String(value) : ''}
            onChange={(e) => onChange(e.target.value === '' || !Number.isFinite(Number(e.target.value)) ? undefined : Number(e.target.value))} />
        </Labelled>
      );
    case 'markdown':
    case 'list':
    case 'file_list':
    case 'link_list': {
      const list = field.type !== 'markdown';
      const text = Array.isArray(value) ? value.join('\n') : typeof value === 'string' ? value : '';
      return (
        <div className="flex flex-col gap-1 text-[12px]">
          <label htmlFor={id} className="font-medium">{label}</label>
          <Textarea id={id} data-plugin-config={name} rows={3} className="text-[12.5px]" value={text}
            placeholder={list ? t('kanbanPipelines.plugin.onePerLine') : undefined}
            onChange={(e) => onChange(list ? linesOf(e.target.value) : e.target.value)} />
        </div>
      );
    }
    default:
      return (
        <div className="flex flex-col gap-1 text-[12px]">
          <label htmlFor={id} className="font-medium">{label}</label>
          <Input id={id} data-plugin-config={name} className="h-8 text-[12.5px]" value={typeof value === 'string' ? value : ''}
            onChange={(e) => onChange(e.target.value)} />
        </div>
      );
  }
}

/** The settings of a plugin step, as its kind declares them. */
export function PluginConfigFields({
  editor, pipeline, step, kind,
}: { editor: PipelineEditorValue; pipeline: KanbanPipelineView; step: PipelineStepView; kind: PluginStepKindView }): ReactElement {
  const patch = useStepPatch(editor, pipeline);
  const fields = Object.entries(kind.config_fields);
  if (!fields.length) return <p className="m-0 text-[12px] text-muted-foreground">{t('kanbanPipelines.plugin.noSettings')}</p>;
  return (
    <div className="flex flex-col gap-2">
      {fields.map(([name, field]) => (
        <div key={name} className="flex flex-col gap-1">
          <PluginConfigInput name={name} field={field} value={step.config?.[name]}
            onChange={(value) => patch(step.id, (s) => setStepConfig(s, name, value))} />
          <IssueLines issues={stepIssues(editor.issues, pipeline.steps, step.id, [`config.${name}`])} />
        </div>
      ))}
      <IssueLines issues={stepIssues(editor.issues, pipeline.steps, step.id, ['config']).filter((i) => i.path.length <= 3)} />
    </div>
  );
}

/** The pull request step's approval: a person approves before anything of
 *  the job is pushed. */
export function PublicationApprovalField({
  editor, pipeline, step,
}: { editor: PipelineEditorValue; pipeline: KanbanPipelineView; step: PipelineStepView }): ReactElement {
  const patch = useStepPatch(editor, pipeline);
  const issues = stepIssues(editor.issues, pipeline.steps, step.id, ['proof']);
  return (
    <div data-edit-publication-approval className="flex flex-col gap-1">
      <label className="flex items-center gap-2 text-[12px]">
        <input type="checkbox" checked={hasApproval(step)}
          onChange={(e) => patch(step.id, (s) => setPublicationApproval(s, e.target.checked))} />
        {t('kanbanPipelines.publication.toggle')}
      </label>
      <p className="m-0 text-[11.5px] text-muted-foreground">{t('kanbanPipelines.publication.hint')}</p>
      <IssueLines issues={issues} />
    </div>
  );
}

/** What a wait step does when the forge reports a failure: ask a person
 *  (the default) or repair automatically, within the landing's cap. */
export function OnFailField({
  editor, pipeline, step,
}: { editor: PipelineEditorValue; pipeline: KanbanPipelineView; step: PipelineStepView }): ReactElement {
  const patch = useStepPatch(editor, pipeline);
  const mode = step.onFail ?? 'ask';
  const issues = stepIssues(editor.issues, pipeline.steps, step.id, ['onFail']);
  return (
    <div data-edit-onfail className="flex flex-col gap-1">
      <Labelled label={t('kanbanPipelines.onFail.label')}>
        <select data-onfail value={mode} className={cn(SELECT, issues.length && 'ring-1 ring-destructive')}
          onChange={(e) => patch(step.id, (s) => setOnFail(s, e.target.value === 'repair' ? 'repair' : 'ask'))}>
          <option value="ask">{t('kanbanPipelines.onFail.ask')}</option>
          <option value="repair">{t('kanbanPipelines.onFail.repair')}</option>
        </select>
      </Labelled>
      <IssueLines issues={issues} />
    </div>
  );
}
