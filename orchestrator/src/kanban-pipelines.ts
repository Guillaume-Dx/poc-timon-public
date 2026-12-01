/**
 * Kanban pipelines written by an account: storage and the core operations
 * (list, get, create, update, duplicate, delete) the routes, the MCP tools and
 * the CLI share.
 *
 * The built-ins (`full`, `code-self`, `code-group`) live in code
 * (`pipeline-modes.ts`): they are listed and readable here, never stored, never
 * written; duplicating one is how an account starts from it. A user pipeline
 * is a row of `kanban_pipelines`, owned by the account that created it.
 *
 * A chain follows the frozen copy its root took when it started
 * (`pipeline-chain.ts`), never the row: updating or deleting a pipeline
 * changes nothing for a chain in flight. A root that names a deleted pipeline
 * and has not started yet falls back to `full` when it does (`definitionFor`),
 * like any old row naming an unknown id.
 *
 * Visibility follows the tasks a pipeline is named by: its owner sees it, and
 * an account that sees every task (`tasks:read:all`, a superadmin) sees every
 * pipeline those tasks may name. Writing is its owner's or a superadmin's:
 * seeing everything does not grant changing it. No viewer = an internal,
 * unscoped caller (the daemon, a single-user install with no accounts).
 */
import { z } from 'zod';
import { dbApi, TASK_TYPES, viewerSeesAll, type DbViewer, type KanbanPipelineRow } from './db.js';
import { catalogBackend, catalogClaimsModel } from './backends/catalog.js';
import { installedProfiles } from './backends/registry.js';
import { baseBackendId } from './backends/instance-id.js';
import {
  coveredRemoteSteps, isPluginProof, isPluginStepKind, opensPullRequest, pipelineDefinitionSchema, pipelineStepSchema, requiresApproval,
  type OutputField, type PipelineDefinition, type PipelineStep, type PluginConfigValue,
} from './pipeline-definition.js';
import {
  outputContractOf, registeredProof, registeredStepKind, withPluginRecord, type ExtensionField,
} from './kanban-step-registry.js';
import { typeDefect } from './pipeline-step-output.js';
import { BUILTIN_PIPELINES, isBuiltinPipelineId, PIPELINES } from './pipeline-modes.js';
import { readPipelineCopy } from './pipeline-chain.js';

/** A pipeline as the operations return it. */
export type KanbanPipeline = {
  definition: PipelineDefinition;
  builtin: boolean;
  /** Null for a built-in, and for a row an unscoped caller created. */
  owner_user_id: string | null;
  /** Null for a built-in. */
  created_at: number | null;
  updated_at: number | null;
};

export type KanbanPipelineIssue = { path: (string | number)[]; message: string };

/**
 * `invalid` (400): the body or the definition is refused, `issues` names each
 * faulty field by its path. `not_found` (404): unknown, or not visible to the
 * caller (the two are not told apart, so an id cannot be probed). `forbidden`
 * (403): visible but not the caller's to change, a built-in included.
 * `denied` (403): its steps select a backend the caller may not
 * (`KanbanPipelineWriteOptions.authorize`).
 * `conflict` (409): the id is taken, or the pipeline changed meanwhile.
 */
export class KanbanPipelineError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'forbidden' | 'denied' | 'conflict',
    message: string,
    readonly issues: KanbanPipelineIssue[] = [],
  ) {
    super(message);
    this.name = 'KanbanPipelineError';
  }
}

/** Judges the LLM ids of a step; returns the problems, empty when fine. */
export type StepModelCheck = (step: PipelineStep) => KanbanPipelineIssue[];

export type KanbanPipelineWriteOptions = {
  /** Replaces the catalogue check (tests, or a caller with its own catalogue). */
  checkModels?: StepModelCheck;
  /** Clock, for the tests. */
  now?: () => number;
  /**
   * Whether the writer may select what the steps name (a backend, a fallback
   * backend): a refusal text, or null. Run on the definition about to be
   * stored, once it is valid; a refusal is a `denied` error and nothing is
   * stored. Absent: no judgement (the operator's CLI, the tests).
   */
  authorize?: (definition: PipelineDefinition) => string | null;
  /**
   * Whether this writer may decide that the pipeline writes on a remote
   * (default: yes, a person through the routes, the operator's CLI). `false`
   * for a plugin: a definition that needs a new decision (a remote-writing
   * step created, changed or added) is then `denied`, so only a person
   * ever allows a remote write.
   */
  decidesRemoteWrites?: boolean;
};

/** Runs `opts.authorize` on a definition about to be stored. */
function authorized(def: PipelineDefinition, opts: KanbanPipelineWriteOptions): PipelineDefinition {
  const refusal = opts.authorize?.(def);
  if (refusal) throw new KanbanPipelineError('denied', refusal);
  return def;
}

/** A user pipeline may only run on agents of a project role, which are named
 *  after the task types (`timon project roles`). */
const KNOWN_ROLES: readonly string[] = TASK_TYPES;

/** A backend the catalogue serves now, or one installed but inactive right
 *  now (no credentials yet, CLI missing): the pipeline outlives that state. */
function backendKnown(backend: string): boolean {
  if (catalogBackend(backend)) return true;
  const base = baseBackendId(backend);
  return installedProfiles().some((p) => p.id === base);
}

/**
 * The catalogue check of a step's LLM ids, with no network call: an unknown
 * backend is refused, and a model is refused only when its backend is in the
 * catalogue with a model list that does not claim it. A model with no backend,
 * or on a backend whose list is not known (a blank custom profile, an inactive
 * one), is accepted here and judged when the step's task is created.
 */
export const catalogueModelCheck: StepModelCheck = (step) => {
  const issues: KanbanPipelineIssue[] = [];
  const pairs = [
    { backend: step.backend, model: step.model, backendKey: 'backend', modelKey: 'model' },
    { backend: step.fallbackBackend, model: step.fallbackModel, backendKey: 'fallbackBackend', modelKey: 'fallbackModel' },
  ] as const;
  for (const pair of pairs) {
    if (!pair.backend || pair.backend === 'none' && pair.backendKey === 'fallbackBackend') continue;
    // The messages never repeat the value: a credential pasted into the wrong
    // field would otherwise travel back in the error, its issues and any log
    // of them. The path names the field; the caller knows what it sent.
    if (!backendKnown(pair.backend)) {
      issues.push({ path: [pair.backendKey], message: 'unknown backend (see timon backends)' });
      continue;
    }
    const entry = catalogBackend(pair.backend);
    if (pair.model && entry && entry.models.length > 0 && !catalogClaimsModel(pair.backend, pair.model)) {
      issues.push({ path: [pair.modelKey], message: 'model not served by this backend (see timon backends)' });
    }
  }
  return issues;
};

/**
 * The field names the schemas themselves declare, and the read-only fields a
 * pipeline answers with (a client may send a read back unchanged). Only these
 * are repeated in an issue. Any other key came from the caller: an output
 * field it named (a record key) or an unknown property, and a short string
 * there can be a credential as well as a field name, so it is replaced by
 * `HIDDEN_KEY`. Zod puts the caller's keys in two places, the path and the
 * message of an unknown field; its own messages never carry a value.
 */
const SCHEMA_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(pipelineDefinitionSchema.shape),
  ...Object.keys(pipelineStepSchema.shape),
  // Output fields, proofs and transitions (schemas `pipeline-definition.ts`
  // keeps to itself).
  'type', 'values', 'required', 'field', 'equals', 'pass', 'fail', 'timeout',
  // Who allowed the remote writes (set by the store, read back by a client).
  'userId', 'at',
  // A plugin proof's settings, and the plugin record (set by the store).
  'settings', 'plugin',
  // What a pipeline answers with beside its definition (the route's view).
  'owner_user_id', 'created_at', 'updated_at',
]);
const HIDDEN_KEY = '(field)';

function safeKey(key: PropertyKey): string | number {
  if (typeof key === 'number') return key;
  const text = String(key);
  return SCHEMA_KEYS.has(text) ? text : HIDDEN_KEY;
}

function issuesOf(error: z.ZodError, prefix: (string | number)[] = []): KanbanPipelineIssue[] {
  return error.issues.map((i) => {
    const path = [...prefix, ...i.path.map(safeKey)];
    if (i.code === 'unrecognized_keys') {
      const named = i.keys.filter((k) => SCHEMA_KEYS.has(k));
      const hidden = i.keys.length - named.length;
      const parts = [...named, ...(hidden ? [hidden === 1 ? 'one other' : `${hidden} others`] : [])];
      return { path, message: `unknown field${i.keys.length > 1 ? 's' : ''}: ${parts.join(', ')}` };
    }
    return { path, message: i.message };
  });
}

function describe(issues: KanbanPipelineIssue[]): string {
  return issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');
}

function invalid(issues: KanbanPipelineIssue[]): KanbanPipelineError {
  return new KanbanPipelineError('invalid', `invalid pipeline: ${describe(issues)}`, issues);
}

/**
 * A user pipeline is a line: its part steps run in the order they are written,
 * and the only way off that line is a `fail` loop back to an earlier step.
 * The slice 1 schema already refuses a forward transition that goes back; it
 * still lets one step send `pass` and `timeout` to two different steps, or
 * skip ahead, which is a branch. Checked here rather than in the schema, so
 * the built-ins (and every frozen copy already stored) parse exactly as
 * before. Job steps sit outside the line and carry no transition (schema).
 *
 * The line must also be walkable: a step followed by another part step leads
 * to it on `pass`, otherwise the chain ends there (`no_transition`) and the
 * steps after it, the terminal one included, are never reached, so the chain's
 * dependents are never released. And the evaluator identifies a finished task
 * by its kind alone (`partStepOf`): two daemon part steps of the same kind
 * would both resolve to the first one, and the line after it would loop or
 * stall. Until the evaluator identifies a task by its step, a kind appears
 * once on the line.
 */
function lineIssues(def: PipelineDefinition): KanbanPipelineIssue[] {
  const issues: KanbanPipelineIssue[] = [];
  const line = def.steps
    .map((step, index) => ({ step, index }))
    .filter(({ step }) => step.scope === 'part');
  const firstOfKind = new Map<string, string>();
  line.forEach(({ step, index }, position) => {
    if (step.createdBy === 'daemon') {
      const first = firstOfKind.get(step.kind);
      if (first === undefined) firstOfKind.set(step.kind, step.id);
      else {
        issues.push({
          path: ['steps', index, 'kind'],
          message: `step "${first}" is already a ${step.kind} step: a pipeline has one step per kind`,
        });
      }
    }
    const next = line[position + 1]?.step.id;
    if (next !== undefined && step.on.pass === undefined) {
      issues.push({
        path: ['steps', index, 'on', 'pass'],
        message: `a pass transition to the next step "${next}" is required: without it the chain stops here`,
      });
    }
    for (const event of ['pass', 'timeout'] as const) {
      const target = step.on[event];
      if (target === undefined || target === next) continue;
      // Backward targets are the schema's refusal; only a forward one that is
      // not the next step is a branch (so `next` exists here).
      if (line.findIndex((l) => l.step.id === target) <= position) continue;
      issues.push({
        path: ['steps', index, 'on', event],
        message: `a ${event} transition must lead to the next step "${next}": a pipeline has no branches`,
      });
    }
    const fail = step.on.fail;
    if (fail !== undefined && line.findIndex((l) => l.step.id === fail) > position) {
      issues.push({ path: ['steps', index, 'on', 'fail'], message: 'a fail transition can only go back to an earlier step' });
    }
  });
  return issues;
}

/** The order the step kinds run in on a line: what each kind needs exists
 *  before it (a review needs a branch, a merge an approved or finished one,
 *  a doc a chain that has ended). */
const KIND_ORDER: Readonly<Record<string, number>> = { code: 0, review: 1, merge: 2, doc: 3 };

/**
 * What the daemon needs to run a user pipeline's chain, beyond its shape. The
 * built-in behaviours of each step kind stay in code (`STEP_KIND_BEHAVIOURS`),
 * so a line only runs when its steps meet them:
 *  - the kinds come in the order code, review, merge, doc (any of the last
 *    three may be left out): a review reads a branch, a merge integrates one,
 *    and the doc is written once the chain has ended (`doc-task.ts`);
 *  - the doc step is never terminal: it documents the terminal step;
 *  - a review hands over a verdict its `review_verdict` proof reads, the only
 *    outcome a review can fail on, and a merge proves its `merged_sha`, which
 *    the merge guard refuses a DONE without;
 *  - only a review can fail, so only a review carries a `fail` transition,
 *    and a step a person approves: their request for changes takes it.
 * Each message names the faulty step and field, never a value the caller sent.
 */
function runIssues(def: PipelineDefinition): KanbanPipelineIssue[] {
  const issues: KanbanPipelineIssue[] = [];
  let previous: PipelineStep | undefined;
  def.steps.forEach((step, index) => {
    if (step.scope !== 'part' || step.createdBy !== 'daemon') return;
    if (previous && KIND_ORDER[step.kind]! < KIND_ORDER[previous.kind]!) {
      issues.push({
        path: ['steps', index, 'kind'],
        message: `a ${step.kind} step cannot come after the ${previous.kind} step "${previous.id}": the kinds run in the order code, review, merge, doc`,
      });
    }
    previous = step;
    if (step.kind === 'doc' && step.terminal) {
      issues.push({ path: ['steps', index, 'terminal'], message: 'a doc step is never terminal: it documents the chain once it has ended' });
    }
    if (step.kind === 'review' && !step.proof.some((p) => p.id === 'review_verdict')) {
      issues.push({ path: ['steps', index, 'proof'], message: 'a review step needs a review_verdict proof: its verdict is what it passes or fails on' });
    }
    if (step.kind === 'merge' && !step.proof.some((p) => p.id === 'merged_sha')) {
      issues.push({ path: ['steps', index, 'proof'], message: 'a merge step needs a merged_sha proof: the merge guard refuses a merge closed without its sha' });
    }
    if (step.kind !== 'review' && !requiresApproval(step) && step.on.fail !== undefined) {
      issues.push({
        path: ['steps', index, 'on', 'fail'],
        message: `a ${step.kind} step never fails: only a review step, or a step a person approves, has a fail transition`,
      });
    }
  });
  return issues;
}

/**
 * Why `values` do not meet `fields` (a plugin step's config, a plugin proof's
 * settings), each issue under `at`. A key the plugin did not declare came
 * from the caller: counted, never named. A declared key is the plugin's
 * word, safe to name.
 */
function declaredValueIssues(
  fields: Record<string, ExtensionField>, values: Record<string, PluginConfigValue>, at: (string | number)[],
): KanbanPipelineIssue[] {
  const issues: KanbanPipelineIssue[] = [];
  const unknown = Object.keys(values).filter((k) => !Object.hasOwn(fields, k));
  if (unknown.length > 0) {
    const declared = Object.keys(fields);
    issues.push({
      path: at,
      message: `${unknown.length === 1 ? 'one field' : `${unknown.length} fields`} not declared by the plugin `
        + `(it reads: ${declared.length ? declared.join(', ') : 'nothing'})`,
    });
  }
  const contract = outputContractOf(fields);
  for (const [key, field] of Object.entries(contract)) {
    const value = values[key];
    const empty = value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
    if (empty) {
      if (field.required) issues.push({ path: [...at, key], message: `required (${field.type})` });
      continue;
    }
    const defect = typeDefect(field, value);
    if (defect) issues.push({ path: [...at, key], message: defect });
  }
  return issues;
}

function sameField(a: OutputField | undefined, b: OutputField): boolean {
  if (!a || a.type !== b.type || a.required !== b.required) return false;
  if (a.type === 'enum' && b.type === 'enum') return a.values.length === b.values.length && a.values.every((v, i) => v === b.values[i]);
  return true;
}

/**
 * What a plugin step needs beyond the schema: a kind some plugin registers
 * now, config values its declared fields accept, the output contract the
 * kind declares (the proofs read it, the runner checks what `run` hands back
 * against it), and registered proofs reading a field of their type. A
 * definition naming a kind no plugin provides is refused here; one saved
 * before its plugin went away keeps running into `plugin_missing`.
 */
function pluginIssues(def: PipelineDefinition): KanbanPipelineIssue[] {
  const issues: KanbanPipelineIssue[] = [];
  def.steps.forEach((step, index) => {
    if (!isPluginStepKind(step.kind)) return;
    const kind = registeredStepKind(step.kind);
    if (!kind) {
      issues.push({ path: ['steps', index, 'kind'], message: 'no plugin provides this step kind now: install or enable it first' });
      return;
    }
    issues.push(...declaredValueIssues(kind.configFields, step.config ?? {}, ['steps', index, 'config']));
    const contract = outputContractOf(kind.outputFields);
    const keys = Object.keys(step.output);
    if (keys.length !== Object.keys(contract).length || !Object.entries(contract).every(([key, field]) => sameField(step.output[key], field))) {
      issues.push({
        path: ['steps', index, 'output'],
        message: `a ${kind.label} step hands over what its kind declares: ${Object.keys(contract).join(', ') || 'nothing'}`,
      });
    }
    step.proof.forEach((proof, p) => {
      if (!isPluginProof(proof)) return;
      const registered = registeredProof(proof.id);
      if (!registered) {
        issues.push({ path: ['steps', index, 'proof', p, 'id'], message: 'no plugin provides this proof now: install or enable it first' });
        return;
      }
      const field = step.output[proof.field];
      if (field && field.type !== registered.fieldType) {
        issues.push({ path: ['steps', index, 'proof', p, 'field'], message: `proof ${registered.label} reads a ${registered.fieldType} field` });
      }
      issues.push(...declaredValueIssues(registered.settingsFields, proof.settings ?? {}, ['steps', index, 'proof', p, 'settings']));
    });
  });
  return issues;
}

/** The steps of `def` through which the daemon writes on a remote: an
 *  `open_pr` step, or a plugin step whose kind declares `writesRemote`. */
export function remoteWritingSteps(def: Pick<PipelineDefinition, 'steps'>): PipelineStep[] {
  return def.steps.filter((s) => s.kind === 'open_pr' || (isPluginStepKind(s.kind) && registeredStepKind(s.kind)?.writesRemote === true));
}

/** Does saving `def` decide that the daemon writes on a remote (a forge, a
 *  plugin's remote system)? Then the store records who allowed it. */
export function writesRemotely(def: Pick<PipelineDefinition, 'steps'>): boolean {
  return opensPullRequest(def) || remoteWritingSteps(def).length > 0;
}

/**
 * Checks a definition that is about to be stored: the slice 1 schema, then
 * what only matters for a user pipeline (not a built-in id, roles that exist,
 * LLM ids the catalogue knows). Returns the parsed definition, every default
 * applied.
 */
export function validateUserPipeline(input: unknown, checkModels: StepModelCheck = catalogueModelCheck): PipelineDefinition {
  const parsed = pipelineDefinitionSchema.safeParse(input);
  if (!parsed.success) throw invalid(issuesOf(parsed.error));
  const def = parsed.data;
  const issues: KanbanPipelineIssue[] = [];
  // `id` is checked against the built-ins by the callers too, but a stored
  // definition must never claim a built-in id: `definitionFor` would never
  // reach it, and a chain could not tell the two apart.
  if (isBuiltinPipelineId(def.id)) issues.push({ path: ['id'], message: `"${def.id}" is a built-in pipeline id` });
  if (def.builtin) issues.push({ path: ['builtin'], message: 'a user pipeline is never built-in' });
  def.steps.forEach((step, i) => {
    // A step the daemon runs has no role, which the schema already checked.
    if (step.role === undefined) return;
    if (!KNOWN_ROLES.includes(step.role)) {
      issues.push({ path: ['steps', i, 'role'], message: `unknown role (expected: ${KNOWN_ROLES.join(' | ')})` });
    } else if ((step.kind === 'doc') !== (step.role === 'doc')) {
      // A doc is written by the agent that holds the librarian role, never a
      // project role's agent (`doc-task.ts`), and no other step can run on it.
      issues.push({
        path: ['steps', i, 'role'],
        message: step.kind === 'doc' ? 'a doc step runs on the librarian: its role is doc' : 'only a doc step has the doc role',
      });
    }
    for (const issue of checkModels(step)) issues.push({ path: ['steps', i, ...issue.path], message: issue.message });
  });
  issues.push(...lineIssues(def), ...runIssues(def), ...pluginIssues(def));
  if (issues.length) throw invalid(issues);
  // Which plugin provides each extension, at which version: the store's to say.
  return withPluginRecord(def);
}

// ── Visibility and ownership ────────────────────────────────────────────────

export function kanbanPipelineVisibleTo(row: Pick<KanbanPipelineRow, 'owner_user_id'>, viewer: DbViewer | null | undefined): boolean {
  if (!viewer || viewerSeesAll(viewer, 'tasks')) return true;
  return row.owner_user_id !== null && row.owner_user_id === viewer.id;
}

export function kanbanPipelineWritableBy(row: Pick<KanbanPipelineRow, 'owner_user_id'>, viewer: DbViewer | null | undefined): boolean {
  if (!viewer || viewer.isSuperadmin) return true;
  return row.owner_user_id !== null && row.owner_user_id === viewer.id;
}

// ── Reading ─────────────────────────────────────────────────────────────────

function fromBuiltin(def: PipelineDefinition): KanbanPipeline {
  // A copy: the built-ins are frozen and shared by every caller.
  return { definition: structuredClone(def), builtin: true, owner_user_id: null, created_at: null, updated_at: null };
}

/** A row as a pipeline; null when its definition can no longer be trusted. */
function fromRow(row: KanbanPipelineRow): KanbanPipeline | null {
  const def = readPipelineCopy({ pipeline_id: row.id, version: row.version, definition: row.definition });
  if (!def || def.id !== row.id || def.builtin) return null;
  return { definition: def, builtin: false, owner_user_id: row.owner_user_id, created_at: row.created_at, updated_at: row.updated_at };
}

/** Built-ins first (in their usual order), then the user pipelines the viewer
 *  sees, oldest first. A stored row that no longer passes the schema is left
 *  out rather than shown as something it cannot run. */
export function listKanbanPipelines(viewer: DbViewer | null | undefined): KanbanPipeline[] {
  const users = dbApi.listKanbanPipelines()
    .filter((row) => kanbanPipelineVisibleTo(row, viewer))
    .map(fromRow)
    .filter((p): p is KanbanPipeline => p !== null);
  return [...BUILTIN_PIPELINES.map(fromBuiltin), ...users];
}

/** A pipeline by id, null when unknown or not visible to the viewer. */
export function getKanbanPipeline(id: string, viewer: DbViewer | null | undefined): KanbanPipeline | null {
  if (isBuiltinPipelineId(id)) return fromBuiltin(BUILTIN_PIPELINES.find((d) => d.id === id)!);
  const row = dbApi.getKanbanPipeline(id);
  if (!row || !kanbanPipelineVisibleTo(row, viewer)) return null;
  return fromRow(row);
}

/**
 * A pipeline by id as the account `ownerUserId` sees it, for the moments no
 * request is left to read the viewer from (a series plan answered for a
 * mission, a task the dispatcher launches for its owner). No owning account
 * (a single-user install, the operator's CLI) reads unscoped, as every other
 * read of such a row does; an account that no longer exists sees nothing.
 */
export function getKanbanPipelineForAccount(id: string, ownerUserId: string | null): KanbanPipeline | null {
  if (!ownerUserId) return getKanbanPipeline(id, null);
  const owner = dbApi.getUserById(ownerUserId);
  if (!owner) return null;
  return getKanbanPipeline(id, { id: owner.id, isSuperadmin: owner.is_superadmin, permissions: dbApi.listPermissionsForUser(owner.id) });
}

/** The visible row, or why the viewer may not write it. */
function writableRow(id: string, viewer: DbViewer | null | undefined): KanbanPipelineRow {
  if (isBuiltinPipelineId(id)) throw new KanbanPipelineError('forbidden', `"${id}" is a built-in pipeline: duplicate it to change it`);
  const row = dbApi.getKanbanPipeline(id);
  if (!row || !kanbanPipelineVisibleTo(row, viewer)) throw new KanbanPipelineError('not_found', `unknown pipeline "${id}"`);
  if (!kanbanPipelineWritableBy(row, viewer)) throw new KanbanPipelineError('forbidden', `pipeline "${id}" belongs to another account`);
  return row;
}

// ── Writing ─────────────────────────────────────────────────────────────────

const idSchema = pipelineDefinitionSchema.shape.id;
const nameSchema = pipelineDefinitionSchema.shape.name;

/** What a caller sends to create a pipeline: the id is derived from the name
 *  when absent; version and `builtin` are the store's to set. */
export const kanbanPipelineCreateSchema = z.strictObject({
  id: idSchema.optional(),
  name: nameSchema,
  steps: z.array(z.unknown()),
});

/** What a caller sends to change a pipeline. `version`, when sent, is the
 *  version the change was made from: a newer stored one is a conflict
 *  instead of a silent overwrite. */
export const kanbanPipelineUpdateSchema = z.strictObject({
  name: nameSchema.optional(),
  steps: z.array(z.unknown()).optional(),
  version: z.number().int().min(1).optional(),
});

export const kanbanPipelineDuplicateSchema = z.strictObject({
  id: idSchema.optional(),
  name: nameSchema.optional(),
});

function parseBody<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw invalid(issuesOf(parsed.error));
  return parsed.data;
}

/** A free id from a name: `My flow!` → `my-flow`, then `my-flow-2`… when taken. */
function freeIdFrom(base: string): string {
  let stem = base.toLowerCase().normalize('NFKD').replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+/, '').replace(/-+$/, '').slice(0, 32);
  if (!stem) stem = 'pipeline';
  const taken = (id: string) => isBuiltinPipelineId(id) || dbApi.getKanbanPipeline(id) !== undefined;
  if (!taken(stem)) return stem;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${stem}-${n}`;
    if (!taken(candidate)) return candidate;
  }
  throw new KanbanPipelineError('conflict', `no free id left for "${stem}": choose one`);
}

function claimedId(id: string): void {
  if (isBuiltinPipelineId(id)) {
    throw new KanbanPipelineError('invalid', `"${id}" is a built-in pipeline id`, [{ path: ['id'], message: `reserved for the built-in pipelines (${PIPELINES.join(', ')})` }]);
  }
}


/**
 * Who allowed the pipeline to write on a remote, for a definition with an
 * `open_pr` step or a plugin step whose kind writes remotely. The record of
 * `current` (the stored definition, on an edit) is kept while every
 * remote-writing step of `def` is one it covers, unchanged: an edit elsewhere
 * keeps the first decision. Anything else (a new pipeline, a duplicate, a
 * remote-writing step added or changed) is a new decision: the writer's, now,
 * read from the caller of the write, never from the body (whose schemas have
 * no such field); the operator (the daemon token, an install without
 * accounts) is recorded with no user. A writer that may not decide
 * (`decidesRemoteWrites: false`, a plugin) is refused instead.
 */
function remoteWritesOf(
  def: PipelineDefinition, current: PipelineDefinition | undefined, viewer: DbViewer | null | undefined, now: number,
  opts: KanbanPipelineWriteOptions,
): PipelineDefinition {
  const { remoteWrites: _dropped, ...rest } = def;
  const remote = remoteWritingSteps(def);
  if (remote.length === 0) return rest;
  const steps = remote.map((s) => s.id);
  if (current?.remoteWrites) {
    const covered = new Set(coveredRemoteSteps(current));
    const before = new Map(current.steps.map((s) => [s.id, JSON.stringify(s)]));
    if (remote.every((s) => covered.has(s.id) && before.get(s.id) === JSON.stringify(s))) {
      return { ...rest, remoteWrites: { ...current.remoteWrites, steps } };
    }
  }
  if (opts.decidesRemoteWrites === false) {
    const step = remote.find((s) => !current?.remoteWrites || !coveredRemoteSteps(current).includes(s.id)) ?? remote[0]!;
    throw new KanbanPipelineError('denied', `step "${step.id}" writes on a remote: only a person allows that, by saving or duplicating the pipeline in the editor`);
  }
  const user = viewer ? dbApi.getUserById(viewer.id) : undefined;
  return { ...rest, remoteWrites: { userId: user?.id ?? null, name: (user?.name ?? '').slice(0, 200), at: now, steps } };
}

function store(def: PipelineDefinition, ownerUserId: string | null, now: number): KanbanPipeline {
  const row: KanbanPipelineRow = {
    id: def.id, name: def.name, owner_user_id: ownerUserId, definition: JSON.stringify(def),
    version: def.version, created_at: now, updated_at: now,
  };
  if (!dbApi.insertKanbanPipeline(row)) throw new KanbanPipelineError('conflict', `the pipeline id "${def.id}" is already taken`);
  return { definition: def, builtin: false, owner_user_id: ownerUserId, created_at: now, updated_at: now };
}

/** Creates a user pipeline owned by the viewer, at version 1. */
export function createKanbanPipeline(
  input: unknown,
  viewer: DbViewer | null | undefined,
  opts: KanbanPipelineWriteOptions = {},
): KanbanPipeline {
  const body = parseBody(kanbanPipelineCreateSchema, input);
  if (body.id !== undefined) claimedId(body.id);
  const id = body.id ?? freeIdFrom(body.name);
  const def = authorized(validateUserPipeline({ id, name: body.name, version: 1, builtin: false, steps: body.steps }, opts.checkModels), opts);
  const now = (opts.now ?? Date.now)();
  return store(remoteWritesOf(def, undefined, viewer, now, opts), viewer?.id ?? null, now);
}

/**
 * Changes the name and/or the steps of a user pipeline and increments its
 * version. A chain already started keeps the version it froze; the new one
 * applies to the roots that start from now on.
 */
export function updateKanbanPipeline(
  id: string,
  input: unknown,
  viewer: DbViewer | null | undefined,
  opts: KanbanPipelineWriteOptions = {},
): KanbanPipeline {
  const body = parseBody(kanbanPipelineUpdateSchema, input);
  const row = writableRow(id, viewer);
  const current = fromRow(row);
  // A stored row that no longer passes the schema can still be repaired by
  // sending its steps again; without them there is nothing valid to keep.
  if (!current && body.steps === undefined) {
    throw invalid([{ path: ['steps'], message: 'the stored definition is no longer valid: send the steps again' }]);
  }
  if (body.version !== undefined && body.version !== row.version) {
    throw new KanbanPipelineError('conflict', `pipeline "${id}" is at version ${row.version}, not ${body.version}: reload it`);
  }
  let def = validateUserPipeline({
    id,
    name: body.name ?? row.name,
    version: row.version + 1,
    builtin: false,
    steps: body.steps ?? current!.definition.steps,
  }, opts.checkModels);
  authorized(def, opts);
  const now = (opts.now ?? Date.now)();
  // A pipeline that already wrote on a remote keeps who allowed it while its
  // remote-writing steps stay as they were; one that starts to, or changes or
  // adds such a step, records this writer, and one that stops drops the record.
  def = remoteWritesOf(def, current?.definition, viewer, now, opts);
  if (!dbApi.updateKanbanPipeline(id, row.version, { name: def.name, definition: JSON.stringify(def), version: def.version, updated_at: now })) {
    throw new KanbanPipelineError('conflict', `pipeline "${id}" changed meanwhile: reload it`);
  }
  return { definition: def, builtin: false, owner_user_id: row.owner_user_id, created_at: row.created_at, updated_at: now };
}

/**
 * A new user pipeline, owned by the viewer, from a built-in or from a user
 * pipeline the viewer sees: same steps, a new id, version 1. The copy goes
 * through the user checks like any creation (a built-in's roles and kinds
 * pass them as they are).
 */
export function duplicateKanbanPipeline(
  sourceId: string,
  input: unknown,
  viewer: DbViewer | null | undefined,
  opts: KanbanPipelineWriteOptions = {},
): KanbanPipeline {
  const body = parseBody(kanbanPipelineDuplicateSchema, input ?? {});
  const source = getKanbanPipeline(sourceId, viewer);
  if (!source) throw new KanbanPipelineError('not_found', `unknown pipeline "${sourceId}"`);
  if (body.id !== undefined) claimedId(body.id);
  const name = body.name ?? `${source.definition.name} (copy)`.slice(0, 120);
  const id = body.id ?? freeIdFrom(`${source.definition.id}-copy`);
  const steps: unknown[] = structuredClone(source.definition.steps);
  const def = authorized(validateUserPipeline({ id, name, version: 1, builtin: false, steps }, opts.checkModels), opts);
  // The copy keeps the steps, not the decision: whoever duplicates allows it anew.
  const now = (opts.now ?? Date.now)();
  return store(remoteWritesOf(def, undefined, viewer, now, opts), viewer?.id ?? null, now);
}

/**
 * Deletes a user pipeline. Never refused because a chain uses it: every
 * started chain carries its own frozen copy (`chain_pipelines`), which this
 * does not touch, so it runs to its end on the definition it started with.
 */
export function deleteKanbanPipeline(id: string, viewer: DbViewer | null | undefined): void {
  writableRow(id, viewer);
  dbApi.deleteKanbanPipeline(id);
}
