/**
 * What an edit does to a pipeline's steps, before the daemon judges it: pure,
 * so the rules the editor keeps on its own are tested without a DOM.
 *
 * The daemon refuses a user pipeline that is not a line (`lineIssues` and
 * `runIssues` in `orchestrator/src/kanban-pipelines.ts`): every part step but
 * the last passes to the next one, the kinds come once each in the order
 * code, review, merge, doc, only a review fails, and only backwards, exactly
 * one part step is terminal and never the doc. The editor keeps those by
 * construction (`normalizeLine` after every structural edit) rather than
 * letting a person build a pipeline the save would refuse; whatever is left
 * (a proof on a field just removed, a model the catalogue no longer serves)
 * comes back from the API as issues, placed on their step and field.
 */
import {
  GITHUB_STEP_KINDS, isGithubStepKind, isPluginStepKind,
  type BuiltinStepKind, type ChainStepKind, type GithubStepKind, type KanbanPipelineView, type PipelineConfigValue,
  type PipelineExtensions, type PipelineFieldType, type PipelineOutputField, type PipelineStepKind, type PipelineStepProof,
  type PipelineStepView, type PluginFieldView, type PluginStepKindView,
} from './pipeline-types';

/** The kinds the editor can insert, in the order a line runs them. */
export const STEP_KIND_ORDER: readonly ChainStepKind[] = ['code', 'review', 'merge', 'doc'];

/** The roles a non-doc step can run on (`TASK_TYPES` of the daemon, less `doc`,
 *  which only a doc step holds: it runs on the librarian). */
export const STEP_ROLES: readonly string[] = ['code', 'review', 'merge', 'research', 'chore'];

export function rolesFor(kind: PipelineStepKind): readonly string[] {
  return kind === 'doc' ? ['doc'] : STEP_ROLES;
}

/** The closed vocabulary of an output field's type (`FIELD_TYPES`). */
export const FIELD_TYPES: readonly PipelineFieldType[] = [
  'text', 'markdown', 'enum', 'list', 'boolean', 'number', 'git_sha', 'url', 'file_list', 'link_list',
];

/** The daemon's limits (`pipeline-definition.ts`). */
export const MAX_INSTRUCTIONS_LENGTH = 8000;
export const MAX_ITERATIONS = { min: 1, max: 10 } as const;
export const MAX_OUTPUT_FIELDS = 20;
export const MAX_PROOFS = 8;

/** An id the schema accepts for a step, an output field or a pipeline. */
export const SLUG = /^[a-z][a-z0-9_-]{0,39}$/;
/** A value of an enum field. */
export const ENUM_VALUE = /^[a-z][a-z0-9_]{0,39}$/;

/** A refusal of the API, as `kanban-pipeline-routes.ts` answers it: the path
 *  of the faulty field and, for a step, the step's id when it is a valid one. */
export type PipelineIssue = { path: (string | number)[]; message: string; step?: string };

const order = (kind: PipelineStepKind): number => STEP_KIND_ORDER.indexOf(kind as ChainStepKind);

/** The steps run once per part, in the order they run. */
export function partLine(steps: readonly PipelineStepView[]): PipelineStepView[] {
  return steps.filter((s) => s.scope === 'part');
}

/** A step id not used yet: the kind itself, else `<kind>-2`, `<kind>-3`… */
export function uniqueStepId(base: string, steps: readonly PipelineStepView[]): string {
  const taken = new Set(steps.map((s) => s.id));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * A new step of `kind`, with what the daemon requires of that kind already
 * there: a review hands over a verdict its proof reads, a merge proves its
 * sha. Everything else starts empty, the model from the agent.
 */
export function defaultStep(kind: BuiltinStepKind, steps: readonly PipelineStepView[]): PipelineStepView {
  const base: PipelineStepView = {
    id: uniqueStepId(kind, steps), kind, role: kind, instructions: '', output: {}, proof: [], on: {},
    maxIterations: 3, terminal: false, scope: 'part', createdBy: 'daemon',
  };
  switch (kind) {
    case 'code':
    case 'doc':
      return { ...base, output: { summary: { type: 'markdown', required: false } } };
    case 'review': {
      const code = partLine(steps).find((s) => s.kind === 'code');
      return {
        ...base,
        output: {
          verdict: { type: 'enum', values: ['pass', 'changes_requested'], required: true },
          findings: { type: 'list', required: false },
        },
        proof: [{ id: 'review_verdict', field: 'verdict', equals: 'pass' }],
        // The repair loop, as in `full`: the only fail the daemon runs.
        on: code ? { fail: code.id } : {},
      };
    }
    case 'merge':
      return {
        ...base,
        output: { merged_sha: { type: 'git_sha', required: true } },
        proof: [{ id: 'merged_sha', field: 'merged_sha' }],
      };
    default:
      return githubStep(kind, steps);
  }
}

/**
 * A new GitHub step, as the daemon requires it: once per job, the pull request
 * task created by the pilot on the merge role, the wait steps run by the daemon
 * with no role, each naming the proof of its exit.
 */
export function githubStep(kind: GithubStepKind, steps: readonly PipelineStepView[]): PipelineStepView {
  const { role: _role, ...base }: PipelineStepView = {
    id: uniqueStepId(kind.replace(/_/g, '-'), steps), kind, instructions: '', output: {}, proof: [], on: {},
    maxIterations: 3, terminal: false, scope: 'job', createdBy: 'daemon',
  };
  switch (kind) {
    case 'open_pr': return { ...base, role: 'merge', createdBy: 'pilot' };
    case 'wait_checks': return { ...base, proof: [{ id: 'checks_green' }] };
    case 'wait_remote_review': return base;
    case 'wait_remote_merge': return { ...base, proof: [{ id: 'pr_merged' }] };
  }
}

/**
 * Rewrites the transitions and the terminal flag so the line stays one the
 * daemon accepts: each part step passes to the next one (the last to none),
 * a timeout follows the pass, a fail stays only on a review and only to an
 * earlier part step, and the terminal step is the last part step that is not
 * the doc. Job steps carry no transition.
 */
export function normalizeLine(steps: readonly PipelineStepView[]): PipelineStepView[] {
  const line = partLine(steps);
  const position = new Map(line.map((s, i) => [s.id, i]));
  const terminal = [...line].reverse().find((s) => s.kind !== 'doc') ?? line[line.length - 1];
  return steps.map((step) => {
    if (step.scope !== 'part') return step.on.pass || step.on.fail || step.on.timeout ? { ...step, on: {} } : step;
    const at = position.get(step.id)!;
    const next = line[at + 1]?.id;
    const on: PipelineStepView['on'] = {};
    if (next) on.pass = next;
    if (next && step.on.timeout) on.timeout = next;
    const fail = step.on.fail;
    if (fail && step.kind === 'review' && (position.get(fail) ?? Infinity) < at) on.fail = fail;
    return { ...step, on, terminal: step.id === terminal?.id };
  });
}

/**
 * The kinds the "+" after `afterId` may insert: those not on the line yet
 * that fit between the step before and the step after (one step per kind, in
 * the order code, review, merge, doc). Nothing goes before the first step: a
 * pipeline starts with a code step.
 */
export function insertableKinds(steps: readonly PipelineStepView[], afterId: string): ChainStepKind[] {
  const line = partLine(steps).filter((s) => s.createdBy === 'daemon');
  const at = line.findIndex((s) => s.id === afterId);
  if (at < 0) return [];
  const present = new Set(line.map((s) => s.kind));
  const prev = order(line[at]!.kind);
  const next = line[at + 1] ? order(line[at + 1]!.kind) : Infinity;
  return STEP_KIND_ORDER.filter((k) => !present.has(k) && order(k) > prev && order(k) < next);
}

/** Inserts a new step of `kind` right after `afterId` on the line. */
export function insertStep(steps: readonly PipelineStepView[], afterId: string, kind: ChainStepKind): { steps: PipelineStepView[]; id: string } {
  const step = defaultStep(kind, steps);
  const index = steps.findIndex((s) => s.id === afterId);
  const next = [...steps];
  next.splice(index < 0 ? next.length : index + 1, 0, step);
  return { steps: normalizeLine(next), id: step.id };
}

/** A step can go unless it is the code step the pipeline starts with. */
export function canRemoveStep(steps: readonly PipelineStepView[], id: string): boolean {
  const first = partLine(steps)[0];
  return steps.some((s) => s.id === id) && first?.id !== id;
}

/** Removes a step; the line closes over it (its neighbours pass to each other). */
export function removeStep(steps: readonly PipelineStepView[], id: string): PipelineStepView[] {
  if (!canRemoveStep(steps, id)) return [...steps];
  // The wait steps wait on the pull request open_pr opens: they go with it.
  const opens = steps.find((s) => s.id === id)?.kind === 'open_pr';
  return normalizeLine(steps.filter((s) => s.id !== id && !(opens && isGithubStepKind(s.kind))));
}

/** Replaces one step by `patch` applied to it. */
export function updateStep(
  steps: readonly PipelineStepView[], id: string, patch: (step: PipelineStepView) => PipelineStepView,
): PipelineStepView[] {
  return steps.map((s) => (s.id === id ? patch(s) : s));
}

/** The earlier part steps a step may fail back to. A step a person approves
 *  sends their requested changes to a code or review step only: a merge or a
 *  doc again would not answer them (the daemon's schema refuses it). */
export function failTargets(steps: readonly PipelineStepView[], id: string): PipelineStepView[] {
  const line = partLine(steps);
  const at = line.findIndex((s) => s.id === id);
  if (at < 0) return [];
  const earlier = line.slice(0, at);
  if (!line[at]!.proof.some((p) => p.id === APPROVAL_PROOF)) return earlier;
  return earlier.filter((s) => s.kind === 'code' || s.kind === 'review');
}

// ── Models ─────────────────────────────────────────────────────────────────

/** Sets or clears (`null`: from the agent) the step's own backend and model. */
export function setStepModel(step: PipelineStepView, pick: { backend: string; model: string } | null): PipelineStepView {
  const { backend: _b, model: _m, ...rest } = step;
  if (!pick) return rest;
  return { ...rest, backend: pick.backend, ...(pick.model ? { model: pick.model } : {}) };
}

/** Sets the fallback: a pair, `'none'` (never switches), or `null` (from the agent). */
export function setStepFallback(step: PipelineStepView, pick: { backend: string; model: string } | 'none' | null): PipelineStepView {
  const { fallbackBackend: _b, fallbackModel: _m, ...rest } = step;
  if (pick === null) return rest;
  // The schema refuses a fallback model beside "none".
  if (pick === 'none') return { ...rest, fallbackBackend: 'none' };
  return { ...rest, fallbackBackend: pick.backend, ...(pick.model ? { fallbackModel: pick.model } : {}) };
}

// ── Contract ───────────────────────────────────────────────────────────────

/** A field of the given type, keeping `required` and, for an enum, its values. */
export function fieldOfType(type: PipelineFieldType, previous?: PipelineOutputField): PipelineOutputField {
  const required = previous?.required ?? true;
  if (type === 'enum') return { type, values: previous?.type === 'enum' ? previous.values : ['yes', 'no'], required };
  return { type, required };
}

/** A field name not used yet on the step: `field`, `field_2`… */
export function uniqueFieldName(step: PipelineStepView): string {
  if (!step.output.field) return 'field';
  for (let n = 2; ; n++) if (!step.output[`field_${n}`]) return `field_${n}`;
}

/** Can `from` be renamed `name` on this step? Not onto another field's name:
 *  the two would merge into one and the source's proofs would read the other. */
export function canRenameField(step: PipelineStepView, from: string, name: string): boolean {
  return from === name || !Object.prototype.hasOwnProperty.call(step.output, name);
}

/**
 * Sets the field `name` (renamed from `from` when given), keeping the fields'
 * order. A proof that named the old name follows the rename. A rename onto a
 * name another field already holds changes nothing (`canRenameField`).
 */
export function setOutputField(step: PipelineStepView, name: string, field: PipelineOutputField, from?: string): PipelineStepView {
  const source = from ?? name;
  if (!canRenameField(step, source, name)) return step;
  const output: Record<string, PipelineOutputField> = {};
  let placed = false;
  for (const [key, value] of Object.entries(step.output)) {
    if (key === source) { output[name] = field; placed = true; }
    else if (key !== name) output[key] = value;
  }
  if (!placed) output[name] = field;
  const proof = source === name ? step.proof : step.proof.map((p) => ('field' in p && p.field === source ? { ...p, field: name } : p));
  return { ...step, output, proof };
}

export function removeOutputField(step: PipelineStepView, name: string): PipelineStepView {
  const { [name]: _gone, ...output } = step.output;
  return { ...step, output };
}

/** Values typed as "a, b, c": trimmed, empty ones dropped. */
export function parseEnumValues(text: string): string[] {
  return text.split(',').map((v) => v.trim()).filter(Boolean);
}

// ── Proofs ─────────────────────────────────────────────────────────────────

/** The proofs the daemon checks today, each with the field type it reads. */
export const PROOF_FIELD_TYPE = { review_verdict: 'enum', merged_sha: 'git_sha' } as const;
export type ProofId = keyof typeof PROOF_FIELD_TYPE;

/** The output fields a proof can read on this step. */
export function proofFields(step: PipelineStepView, id: ProofId): string[] {
  return Object.entries(step.output).filter(([, f]) => f.type === PROOF_FIELD_TYPE[id]).map(([name]) => name);
}

/** A proof of `id` on the step's first field of the right type, or null when it has none. */
export function newProof(step: PipelineStepView, id: ProofId): PipelineStepProof | null {
  const field = proofFields(step, id)[0];
  if (!field) return null;
  if (id === 'merged_sha') return { id, field };
  const values = step.output[field]?.type === 'enum' ? (step.output[field] as { values: string[] }).values : [];
  return { id, field, equals: values.includes('pass') ? 'pass' : values[0] ?? '' };
}

/**
 * The approval proof: a person approves the step once its other proofs pass.
 * It reads no field, so any part step may carry it, once (the daemon refuses a
 * second one and one on a step run once per job).
 */
export const APPROVAL_PROOF = 'approved_by_human' as const;

export function canAddApproval(step: PipelineStepView): boolean {
  return step.scope === 'part' && !step.proof.some((p) => p.id === APPROVAL_PROOF);
}

export function setProof(step: PipelineStepView, index: number, proof: PipelineStepProof): PipelineStepView {
  const list = [...step.proof];
  if (index >= list.length) list.push(proof);
  else list[index] = proof;
  return { ...step, proof: list };
}

export function removeProof(step: PipelineStepView, index: number): PipelineStepView {
  return { ...step, proof: step.proof.filter((_, i) => i !== index) };
}

// ── Saving ─────────────────────────────────────────────────────────────────

/** What a save sends: the name and the steps, nothing the store sets. */
export function definitionBody(pipeline: Pick<KanbanPipelineView, 'name' | 'steps'>): { name: string; steps: PipelineStepView[] } {
  return { name: pipeline.name.trim(), steps: pipeline.steps };
}

/** Does the draft differ from what was read? (name and steps only) */
export function hasChanges(saved: Pick<KanbanPipelineView, 'name' | 'steps'> | null | undefined, draft: Pick<KanbanPipelineView, 'name' | 'steps'>): boolean {
  if (!saved) return true;
  return JSON.stringify(definitionBody(saved)) !== JSON.stringify(definitionBody(draft));
}

/**
 * The id of a pipeline not saved yet: outside the grammar of a stored id
 * (`SLUG`), so no pipeline the daemon names — "New pipeline" becomes
 * `new-pipeline` — is ever taken for the draft.
 */
export const NEW_PIPELINE_ID = ':new';

/** A pipeline not saved yet: one code step, terminal. `version` 0 says so. */

export function newPipelineDraft(name: string): KanbanPipelineView {
  return {
    id: NEW_PIPELINE_ID, name, version: 0, builtin: false,
    steps: normalizeLine([defaultStep('code', [])]),
    owner_user_id: null, created_at: null, updated_at: null,
  };
}

// ── Issues ─────────────────────────────────────────────────────────────────

/**
 * The step an issue is about, as an id of the steps that were SENT (the API's
 * `step` when it named one, else the index of its path), or null for an issue
 * of the whole pipeline (its name, the terminal count).
 */
export function issueStep(issue: PipelineIssue, steps: readonly Pick<PipelineStepView, 'id'>[]): string | null {
  if (issue.path[0] !== 'steps' || typeof issue.path[1] !== 'number') return null;
  return issue.step ?? steps[issue.path[1]]?.id ?? null;
}

/** The field of the step an issue is about: the path after `steps.<i>` (`on.fail`, `proof.0.field`). */
export function issueField(issue: PipelineIssue): string {
  return issue.path[0] === 'steps' && typeof issue.path[1] === 'number'
    ? issue.path.slice(2).join('.')
    : issue.path.join('.');
}

/** The issues of one step, and those about a field starting with one of `prefixes`. */
export function stepIssues(
  issues: readonly PipelineIssue[], steps: readonly Pick<PipelineStepView, 'id'>[], id: string, prefixes?: readonly string[],
): PipelineIssue[] {
  return issues.filter((issue) => {
    if (issueStep(issue, steps) !== id) return false;
    if (!prefixes) return true;
    const field = issueField(issue);
    return prefixes.some((p) => field === p || field.startsWith(`${p}.`));
  });
}

/** Issues about no step in particular (the name, the line as a whole). */
export function pipelineIssues(issues: readonly PipelineIssue[], steps: readonly Pick<PipelineStepView, 'id'>[]): PipelineIssue[] {
  return issues.filter((issue) => issueStep(issue, steps) === null);
}

/** Reads `issues` out of a 400 body; drops anything not shaped as one. */
export function readIssues(body: unknown): PipelineIssue[] {
  const raw = body && typeof body === 'object' ? (body as { issues?: unknown }).issues : undefined;
  if (!Array.isArray(raw)) return [];
  const out: PipelineIssue[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const { path, message, step } = item as { path?: unknown; message?: unknown; step?: unknown };
    if (!Array.isArray(path) || typeof message !== 'string') continue;
    const clean = path.filter((p): p is string | number => typeof p === 'string' || typeof p === 'number');
    out.push(typeof step === 'string' ? { path: clean, message, step } : { path: clean, message });
  }
  return out;
}

// ── GitHub steps ───────────────────────────────────────────────────────────

/**
 * The GitHub steps the "+" after the part stack may add: `open_pr` while the
 * pipeline has none, then the wait steps still missing, in their order (each
 * needs the pull request `open_pr` opens).
 */
export function insertableGithubKinds(steps: readonly PipelineStepView[]): GithubStepKind[] {
  const present = new Set(steps.map((s) => s.kind));
  if (!present.has('open_pr')) return ['open_pr'];
  return GITHUB_STEP_KINDS.filter((k) => !present.has(k));
}

/** Adds a GitHub step at its place: after every other step and the GitHub
 *  steps that come before it. */
export function insertGithubStep(steps: readonly PipelineStepView[], kind: GithubStepKind): { steps: PipelineStepView[]; id: string } {
  const step = githubStep(kind, steps);
  const rank = GITHUB_STEP_KINDS.indexOf(kind);
  const after = steps.findIndex((s) => isGithubStepKind(s.kind) && GITHUB_STEP_KINDS.indexOf(s.kind) > rank);
  const next = [...steps];
  next.splice(after < 0 ? next.length : after, 0, step);
  return { steps: next, id: step.id };
}

/** Sets what a wait step does when the forge reports a failure; `ask` is the
 *  default, so it is stored as absent. */
export function setOnFail(step: PipelineStepView, mode: 'ask' | 'repair'): PipelineStepView {
  const { onFail: _gone, ...rest } = step;
  return mode === 'repair' ? { ...rest, onFail: 'repair' } : rest;
}

/**
 * Turns on or off a person's approval before the job's pull request is
 * published (`approved_by_human` on `open_pr`): nothing of the job is pushed
 * before they approve. The only approval a job step may carry.
 */
export function setPublicationApproval(step: PipelineStepView, on: boolean): PipelineStepView {
  const others = step.proof.filter((p) => p.id !== APPROVAL_PROOF);
  return { ...step, proof: on ? [{ id: APPROVAL_PROOF }, ...others] : others };
}

/** Does this step write on a remote: `open_pr`, or a plugin kind that writes remotely? */
function writesRemotely(step: Pick<PipelineStepView, 'kind'>, extensions?: PipelineExtensions): boolean {
  return step.kind === 'open_pr'
    || (isPluginStepKind(step.kind) && extensions?.kinds.some((k) => k.kind === step.kind && k.writes_remote) === true);
}

/**
 * Does the pipeline write on a remote: push and open pull requests on the
 * forge (`open_pr`), or run a plugin step whose kind writes remotely?
 */
export function writesOnForge(pipeline: Pick<KanbanPipelineView, 'steps'>, extensions?: PipelineExtensions): boolean {
  return pipeline.steps.some((s) => writesRemotely(s, extensions));
}

/**
 * Must a save ask the person first? When a remote-writing step of the draft
 * is not one the stored pipeline's decision covers as it is (a new pipeline,
 * a duplicate, one that gains such a step or changes one): the daemon then
 * records them as the one who allowed it, as it does on its side.
 */
export function needsRemoteWriteConfirmation(
  saved: Pick<KanbanPipelineView, 'steps' | 'remoteWrites'> | null | undefined,
  draft: Pick<KanbanPipelineView, 'steps'>,
  extensions?: PipelineExtensions,
): boolean {
  const remote = draft.steps.filter((s) => writesRemotely(s, extensions));
  if (remote.length === 0) return false;
  if (!saved?.remoteWrites) return true;
  const covered = saved.remoteWrites.steps ?? saved.steps.filter((s) => s.kind === 'open_pr').map((s) => s.id);
  const before = new Map(saved.steps.map((s) => [s.id, JSON.stringify(s)]));
  return !remote.every((s) => covered.includes(s.id) && before.get(s.id) === JSON.stringify(s));
}

// ── Plugin steps ───────────────────────────────────────────────────────────

/** The output contract a plugin declares, as a definition writes it. */
export function contractOf(fields: Record<string, PluginFieldView>): Record<string, PipelineOutputField> {
  const out: Record<string, PipelineOutputField> = {};
  for (const [name, field] of Object.entries(fields)) {
    out[name] = field.type === 'enum'
      ? { type: 'enum', values: [...(field.values ?? [])], required: field.required }
      : { type: field.type, required: field.required };
  }
  return out;
}

/**
 * A new step of a plugin's kind, as the daemon requires it: a job step it
 * runs itself (no role, instructions or model), handing over what the kind
 * declares, with the proofs the kind starts with. Its settings start empty:
 * the inspector asks for the required ones, and the save names what is missing.
 */
export function pluginStep(view: PluginStepKindView, steps: readonly PipelineStepView[]): PipelineStepView {
  const local = view.kind.slice(view.kind.indexOf(':') + 1).replace(/_/g, '-');
  return {
    id: uniqueStepId(SLUG.test(local) ? local : 'plugin-step', steps), kind: view.kind, instructions: '',
    output: contractOf(view.output_fields), proof: view.proofs.map((p) => ({ id: p.id as `${string}:${string}`, field: p.field })),
    on: {}, maxIterations: 3, terminal: false, scope: 'job', createdBy: 'daemon', config: {},
  };
}

/**
 * What the "+" after the part stack may add: the GitHub steps still missing,
 * and the plugin kinds registered now. A pipeline ends its job either on the
 * forge or on plugin steps, never both (the daemon refuses the mix), so one
 * family hides the other once a step of it is there.
 */
export function insertableJobKinds(
  steps: readonly PipelineStepView[], extensions: PipelineExtensions,
): { github: GithubStepKind[]; plugins: PluginStepKindView[] } {
  const hasPlugin = steps.some((s) => isPluginStepKind(s.kind));
  const hasGithub = steps.some((s) => isGithubStepKind(s.kind));
  return {
    github: hasPlugin ? [] : insertableGithubKinds(steps),
    plugins: hasGithub ? [] : extensions.kinds,
  };
}

/** Adds a plugin step after every other step. */
export function insertPluginStep(steps: readonly PipelineStepView[], view: PluginStepKindView): { steps: PipelineStepView[]; id: string } {
  const step = pluginStep(view, steps);
  return { steps: [...steps, step], id: step.id };
}

/** Sets one of a plugin step's settings; an empty value is stored as absent. */
export function setStepConfig(step: PipelineStepView, name: string, value: PipelineConfigValue | undefined): PipelineStepView {
  const config: Record<string, PipelineConfigValue> = { ...(step.config ?? {}) };
  const empty = value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
  if (empty) delete config[name];
  else config[name] = value;
  return { ...step, config };
}

/** The registered kind of a plugin step; undefined when no plugin provides it now. */
export function pluginKindOf(step: Pick<PipelineStepView, 'kind'>, extensions: PipelineExtensions): PluginStepKindView | undefined {
  return isPluginStepKind(step.kind) ? extensions.kinds.find((k) => k.kind === step.kind) : undefined;
}
