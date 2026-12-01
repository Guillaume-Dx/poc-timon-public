/**
 * Schema of a declarative Kanban pipeline definition.
 *
 * A pipeline describes the steps a `code` chain goes through (code, review,
 * merge, doc…), what each step hands over to the next one (its output
 * contract) and what it must prove to leave (its proofs). The three historical
 * modes of `tasks.pipeline` are built-in definitions (`pipeline-modes.ts`)
 * that this schema accepts as they are.
 *
 * Pure on purpose (zod only, no SQLite, no I/O): the definitions are read by
 * the dispatch gates, which must stay testable without the database.
 *
 * What the schema does NOT carry: the behaviours of a step kind (a review only
 * when the branch has changes, no review or merge outside Git, a doc only when
 * the project has a librarian, an unreadable verdict blocks the review). They
 * live in the code of each kind, so a definition can neither disable nor
 * contradict them; `STEP_KIND_BEHAVIOURS` names them for display.
 */
import { z } from 'zod';

/** Every step kind the product plans to offer. Only `IMPLEMENTED_STEP_KINDS`
 *  are accepted by the schema today: the others are named so that the list
 *  stays closed and a later slice adds an implementation, not a new word. */
export const STEP_KINDS = [
  'code', 'review', 'merge', 'doc',
  'tests', 'approval', 'open_pr', 'wait_checks', 'wait_remote_review', 'wait_remote_merge', 'notify',
] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/** The kinds a part's chain runs: a task each, created by the daemon (or,
 *  for a job's grouped merge, by the pilot). */
export const CHAIN_STEP_KINDS = ['code', 'review', 'merge', 'doc'] as const satisfies readonly StepKind[];
export type ChainStepKind = (typeof CHAIN_STEP_KINDS)[number];

/**
 * How a job reaches the forge, once per job and after every other step, in
 * this order. They describe and drive the pull request landing that already
 * exists (`pr-open.ts`, `integration-poller.ts`, `landing-repair.ts`), never a
 * second one: `open_pr` is the job's final "Pull request" task the pilot
 * creates (`--landing pr`), and the `wait_*` steps are watched by the daemon
 * (`job-github-steps.ts`), with no agent and no role. The names stay
 * forge-neutral; the landing only knows GitHub today.
 */
export const GITHUB_STEP_KINDS = ['open_pr', 'wait_checks', 'wait_remote_review', 'wait_remote_merge'] as const satisfies readonly StepKind[];
export type GithubStepKind = (typeof GITHUB_STEP_KINDS)[number];

/** The steps the daemon runs itself, with no agent: no role, no instructions, no model. */
export const DAEMON_RUN_STEP_KINDS = ['wait_checks', 'wait_remote_review', 'wait_remote_merge'] as const satisfies readonly GithubStepKind[];

export const IMPLEMENTED_STEP_KINDS = [...CHAIN_STEP_KINDS, ...GITHUB_STEP_KINDS] as const satisfies readonly StepKind[];
export type ImplementedStepKind = (typeof IMPLEMENTED_STEP_KINDS)[number];

/**
 * A step kind a plugin contributes (`kanban-step-registry.ts`), named
 * `<plugin-id>:<kind>` so two plugins never claim the same word and no plugin
 * shadows a built-in. Only daemon-run job steps today: no agent, no role, no
 * part of the line. The schema stays pure: whether the kind is registered is
 * judged by the store when a definition is saved, and by the runner when it
 * runs (`plugin-job-steps.ts`).
 */
export type PluginStepKind = `${string}:${string}`;
/** A plugin id (`manifest.ts`), a colon, then a step id. Also the shape of a plugin proof id. */
export const PLUGIN_EXTENSION_ID_RE = /^[a-z0-9-]{3,40}:[a-z][a-z0-9_-]{0,39}$/;

export function isPluginStepKind(kind: string): kind is PluginStepKind {
  return PLUGIN_EXTENSION_ID_RE.test(kind);
}

/** The plugin that contributes a namespaced kind or proof. */
export function pluginIdOf(id: PluginStepKind): string {
  return id.slice(0, id.indexOf(':'));
}

export function isChainStepKind(kind: string): kind is ChainStepKind {
  return (CHAIN_STEP_KINDS as readonly string[]).includes(kind);
}

export function isGithubStepKind(kind: string): kind is GithubStepKind {
  return (GITHUB_STEP_KINDS as readonly string[]).includes(kind);
}

export function isDaemonRunStepKind(kind: string): boolean {
  return (DAEMON_RUN_STEP_KINDS as readonly string[]).includes(kind);
}

/** Built-in behaviours of a step kind, kept in code (never in a definition).
 *  Listed here so an interface can show them read-only on a step. */
export const STEP_KIND_BEHAVIOURS = {
  code: ['ends_chain_without_changes'],
  review: ['only_with_changes', 'git_only', 'unreadable_verdict_blocks'],
  merge: ['git_only'],
  doc: ['only_with_librarian'],
  open_pr: ['lands_through_pull_request', 'daemon_pushes', 'github_only'],
  wait_checks: ['run_by_daemon'],
  wait_remote_review: ['run_by_daemon', 'leaves_on_remote_approval'],
  wait_remote_merge: ['run_by_daemon', 'holds_dependents_until_merged'],
} as const satisfies Record<ImplementedStepKind, readonly string[]>;

/** What a `wait_checks` or `wait_remote_review` step does when the forge
 *  reports a failure: `ask` a person to click a repair (the landing's own
 *  behaviour), or `repair` it automatically, bounded the same way. */
export const ON_FAIL_MODES = ['ask', 'repair'] as const;
export type OnFailMode = (typeof ON_FAIL_MODES)[number];

/** Closed vocabulary of the fields a step can hand over. */
export const FIELD_TYPES = [
  'text', 'markdown', 'enum', 'list', 'boolean', 'number', 'git_sha', 'url', 'file_list', 'link_list',
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/** Every proof the product plans to offer; only `IMPLEMENTED_PROOFS` are
 *  accepted today. Only blocking proofs are modelled: annotations and the
 *  after-the-fact checks (merge integrity) stay in code. */
export const PROOFS = [
  'review_verdict', 'merged_sha',
  'commit_present', 'tests_green', 'approved_by_human', 'pr_merged', 'checks_green',
] as const;
export type ProofId = (typeof PROOFS)[number];

export const IMPLEMENTED_PROOFS = [
  'review_verdict', 'merged_sha', 'approved_by_human', 'checks_green', 'pr_merged',
] as const satisfies readonly ProofId[];

/** Proofs that read no contract field: what they prove is a person's decision
 *  (`approved_by_human`, taken after the step closed) or the forge's state
 *  (`checks_green`, `pr_merged`, read by the daemon). */
type FieldlessProof = 'approved_by_human' | 'checks_green' | 'pr_merged';

/** The step kind each forge proof belongs to: it names that kind's own exit. */
const FORGE_PROOF_KIND = { checks_green: 'wait_checks', pr_merged: 'wait_remote_merge' } as const;

/** The proofs that read a contract field, and the field type each reads. A
 *  proof names a contract field instead of redeclaring it, so the contract and
 *  the proof cannot drift apart. */
const PROOF_FIELD_TYPE = {
  review_verdict: 'enum',
  merged_sha: 'git_sha',
} as const satisfies Record<Exclude<(typeof IMPLEMENTED_PROOFS)[number], FieldlessProof>, FieldType>;

/** A plugin proof (`<plugin-id>:<proof>`); it reads one output field of a plugin step. */
export type PluginProofId = `${string}:${string}`;

export const MAX_STEPS = 20;
/** Config values of a plugin step, settings of a plugin proof. */
export const MAX_CONFIG_FIELDS = 20;
export const MAX_CONFIG_TEXT = 2000;
export const MAX_CONFIG_LIST = 50;
export const MAX_OUTPUT_FIELDS = 20;
export const MAX_PROOFS = 8;
export const MAX_INSTRUCTIONS_LENGTH = 8000;
export const DEFAULT_MAX_ITERATIONS = 3;

const slug = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, 'lowercase letters, digits, "-" or "_", 40 characters at most');

const enumValue = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);

const fieldSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('enum'),
    values: z.array(enumValue).min(1).max(20)
      .refine((values) => new Set(values).size === values.length, 'enum values must be unique'),
    required: z.boolean().default(true),
  }),
  z.strictObject({
    type: z.enum(FIELD_TYPES.filter((t): t is Exclude<FieldType, 'enum'> => t !== 'enum')),
    required: z.boolean().default(true),
  }),
]);

const builtinProofSchema = z.discriminatedUnion('id', [
  z.strictObject({ id: z.literal('review_verdict'), field: slug, equals: enumValue }),
  z.strictObject({ id: z.literal('merged_sha'), field: slug }),
  // A person approves the step once its other proofs pass (`chain-approval.ts`).
  z.strictObject({ id: z.literal('approved_by_human') }),
  // The forge's state, read by the daemon (`job-github-steps.ts`).
  z.strictObject({ id: z.literal('checks_green') }),
  z.strictObject({ id: z.literal('pr_merged') }),
]);

const isNamespaced = (value: unknown): boolean => typeof value === 'string' && PLUGIN_EXTENSION_ID_RE.test(value);

/**
 * `a` or `b`, chosen by `useB` before either parses, so a refusal names the
 * field that is wrong in the shape that was meant (a review_verdict proof
 * missing `equals`), instead of zod's union error that hides it behind
 * "Invalid input". The issues keep their code, so an unknown key is still
 * reported by name only when the schemas know it (`kanban-pipelines.ts`).
 */
function either<A extends z.ZodType, B extends z.ZodType>(useB: (value: unknown) => boolean, a: A, b: B) {
  return z.unknown().transform((value, ctx): z.output<A> | z.output<B> => {
    const parsed = (useB(value) ? b : a).safeParse(value);
    if (parsed.success) return parsed.data as z.output<A> | z.output<B>;
    // `input` is dropped: an issue never carries what the caller sent.
    for (const issue of parsed.error.issues) ctx.addIssue({ ...issue, input: undefined } as Parameters<typeof ctx.addIssue>[0]);
    return z.NEVER;
  });
}

/** A config value of a plugin step, or a setting of a plugin proof: scalars
 *  and lists of short texts only, never free JSON. */
const configValue = z.union([
  z.string().max(MAX_CONFIG_TEXT),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(500)).max(MAX_CONFIG_LIST),
]);
export type PluginConfigValue = z.output<typeof configValue>;

const configRecord = z.record(slug, configValue)
  .refine((o) => Object.keys(o).length <= MAX_CONFIG_FIELDS, `at most ${MAX_CONFIG_FIELDS} fields`);

const pluginProofSchema = z.strictObject({
  id: z.string().regex(PLUGIN_EXTENSION_ID_RE).transform((id) => id as PluginProofId),
  /** The output field of the step the proof reads. */
  field: slug,
  /** What the plugin's `check` receives beside the value. */
  settings: configRecord.optional(),
});

const proofSchema = either((value) => isNamespaced((value as { id?: unknown } | null)?.id), builtinProofSchema, pluginProofSchema);

const stepKindSchema = either(
  isNamespaced,
  z.enum(IMPLEMENTED_STEP_KINDS),
  z.string().regex(PLUGIN_EXTENSION_ID_RE).transform((kind) => kind as PluginStepKind),
);

/** A backend or model id as the catalogue spells it (`claude`, `gpt-5.5`,
 *  `vendor/model:tag`…): free text, but one token. Whether the catalogue knows
 *  it is judged by the caller, never here: the schema stays pure. */
const llmId = z.string().max(255).regex(/^[^\s\x00-\x1f\x7f]+$/, 'one token, no spaces or control characters');

const transitionsSchema = z.strictObject({
  pass: slug.optional(),
  fail: slug.optional(),
  timeout: slug.optional(),
});

export const pipelineStepSchema = z.strictObject({
  id: slug,
  /** A built-in kind, or a plugin's (`<plugin-id>:<kind>`, a daemon-run job step). */
  kind: stepKindSchema,
  /** Project role whose agent runs the step (`timon project roles`). Absent
   *  only on a step the daemon runs itself (`DAEMON_RUN_STEP_KINDS`). */
  role: slug.optional(),
  /** Step instructions given to the agent; always empty for built-ins. */
  instructions: z.string().max(MAX_INSTRUCTIONS_LENGTH).default(''),
  output: z.record(slug, fieldSchema)
    .refine((o) => Object.keys(o).length <= MAX_OUTPUT_FIELDS, `at most ${MAX_OUTPUT_FIELDS} output fields`)
    .default({}),
  proof: z.array(proofSchema).max(MAX_PROOFS).default([]),
  on: transitionsSchema.default({}),
  /** Bound of a `fail` transition back to an earlier step. */
  maxIterations: z.number().int().min(1).max(10).default(DEFAULT_MAX_ITERATIONS),
  /** Reaching this step's completion releases the chain's dependents. */
  terminal: z.boolean().default(false),
  /** `part`: once per code task. `job`: once per job, reserved — only a
   *  read-only step created by the pilot may use it today. */
  scope: z.enum(['part', 'job']).default('part'),
  createdBy: z.enum(['daemon', 'pilot']).default('daemon'),
  /** LLM of the step's task, used only when the agent running it sets none
   *  (the series plan override still wins over both). Absent on built-ins:
   *  optional rather than defaulted, so their parsed form is unchanged. */
  backend: llmId.optional(),
  model: llmId.optional(),
  /** What the step's task falls back on when its backend runs out of quota;
   *  `none` forbids the switch, as `--fallback-backend none` does on a task. */
  fallbackBackend: llmId.optional(),
  fallbackModel: llmId.optional(),
  /** `wait_checks` and `wait_remote_review` only; absent reads as `ask`.
   *  Optional rather than defaulted, so a built-in's parsed form is unchanged. */
  onFail: z.enum(ON_FAIL_MODES).optional(),
  /** A plugin step's settings, read by its `run`; checked against the kind's
   *  declared fields when the definition is saved. Plugin steps only. */
  config: configRecord.optional(),
});

/**
 * Which plugin provided each plugin kind and proof a definition uses, and at
 * what version: set by the store when it saves the definition, and again
 * when a chain freezes its copy (`pipeline-chain.ts`), never from a body. A
 * chain whose plugin no longer provides one waits (`plugin-job-steps.ts`).
 */
export const pluginRecordSchema = z.record(
  z.string().regex(PLUGIN_EXTENSION_ID_RE),
  z.strictObject({ plugin: z.string().regex(/^[a-z0-9-]{3,40}$/), version: z.string().max(100) }),
);
export type PluginRecord = z.output<typeof pluginRecordSchema>;

/**
 * Who allowed a pipeline to write on the forge (push a branch, open a pull
 * request), and when. Set by the store from the caller of the write, never
 * from what the caller sent (`kanban-pipelines.ts`): `userId` is null for the
 * operator (the daemon token, an install without accounts).
 *
 * `steps` names the remote-writing steps that decision covers, as they were
 * when it was taken: the store records a new decision as soon as one of them
 * changes or another joins, and the plugin step runner writes only for a step
 * listed here. A record without it (one saved before plugin steps existed)
 * covers the `open_pr` steps alone.
 */
export const remoteWritesSchema = z.strictObject({
  userId: z.string().min(1).max(200).nullable(),
  name: z.string().max(200),
  at: z.number().int().min(0),
  steps: z.array(slug).max(MAX_STEPS).optional(),
});

export const pipelineDefinitionSchema = z.strictObject({
  id: slug,
  name: z.string().trim().min(1).max(120),
  version: z.number().int().min(1),
  builtin: z.boolean(),
  steps: z.array(pipelineStepSchema).min(1).max(MAX_STEPS),
  /** Present when, and only when, a step writes on the forge (`open_pr`). */
  remoteWrites: remoteWritesSchema.optional(),
  /** Present when a step names a plugin kind or proof. */
  plugins: pluginRecordSchema.optional(),
}).superRefine((def, ctx) => {
  // Position of each step id (first occurrence), to check the transitions' order.
  const indexOf = new Map<string, number>();
  def.steps.forEach((step, i) => {
    if (indexOf.has(step.id)) ctx.addIssue({ code: 'custom', path: ['steps', i, 'id'], message: 'duplicate step id: an earlier step already has it' });
    else indexOf.set(step.id, i);
  });

  let terminals = 0;
  // A message never repeats a value that was refused (an unknown target, a
  // wrong verdict value, a missing field): the path already says where it is,
  // and a credential pasted into the wrong field must not travel back in an
  // error. Only ids the schema has accepted as existing are quoted.
  def.steps.forEach((step, i) => {
    const at = (...rest: (string | number)[]) => ['steps', i, ...rest];
    for (const [event, target] of Object.entries(step.on)) {
      if (target === undefined) continue;
      const targetIndex = indexOf.get(target);
      if (targetIndex === undefined) ctx.addIssue({ code: 'custom', path: at('on', event), message: 'transition to an unknown step' });
      else if (target === step.id) ctx.addIssue({ code: 'custom', path: at('on', event), message: 'a step cannot transition to itself' });
      // A job step is created by the pilot, outside the part's chain: no
      // transition of a part may lead there, and it leads nowhere itself.
      else if (step.scope === 'job') {
        ctx.addIssue({ code: 'custom', path: at('on', event), message: 'a job step has no transitions: the pilot creates it outside the chain' });
      } else if (def.steps[targetIndex]!.scope === 'job') {
        ctx.addIssue({ code: 'custom', path: at('on', event), message: `a transition cannot lead to the job step "${target}"` });
      }
      // Only `fail` may go back: it is the loop bounded by `maxIterations`.
      // A backward `pass` or `timeout` would be an unbounded loop.
      else if (event !== 'fail' && targetIndex < i) {
        ctx.addIssue({ code: 'custom', path: at('on', event), message: `a ${event} transition cannot go back to an earlier step "${target}"` });
      }
    }
    step.proof.forEach((proof, p) => {
      if (isNamespaced(proof.id)) {
        // The field it reads must exist; its type is the plugin's to declare,
        // which the store checks against the registered proof.
        if (!isPluginStepKind(step.kind)) {
          ctx.addIssue({ code: 'custom', path: at('proof', p, 'id'), message: 'a plugin proof sits on a plugin step' });
        } else if (!('field' in proof) || !step.output[proof.field]) {
          ctx.addIssue({ code: 'custom', path: at('proof', p, 'field'), message: 'proof on a field missing from the output' });
        }
        return;
      }
      if (isPluginStepKind(step.kind)) {
        ctx.addIssue({ code: 'custom', path: at('proof', p, 'id'), message: 'a plugin step carries only plugin proofs' });
        return;
      }
      if (proof.id === 'checks_green' || proof.id === 'pr_merged') {
        // The exit of one forge step, named on that step only, once.
        if (step.kind !== FORGE_PROOF_KIND[proof.id]) {
          ctx.addIssue({ code: 'custom', path: at('proof', p, 'id'), message: `proof ${proof.id} belongs to a ${FORGE_PROOF_KIND[proof.id]} step` });
        } else if (step.proof.findIndex((other) => other.id === proof.id) !== p) {
          ctx.addIssue({ code: 'custom', path: at('proof', p, 'id'), message: `a step names proof ${proof.id} once` });
        }
        return;
      }
      if (proof.id === 'approved_by_human') {
        // The chain waits for a person after this step: a built-in never does
        // (its behaviour stays exactly what it always was), a step outside
        // the part's chain has no chain to hold, and one approval is enough.
        // The one job step that may wait for a person is `open_pr`: nothing
        // is pushed before they approve (`publication-approval.ts`).
        const publication = step.kind === 'open_pr';
        if (def.builtin) ctx.addIssue({ code: 'custom', path: at('proof', p, 'id'), message: 'a built-in pipeline never waits for an approval' });
        else if (step.scope !== 'part' && !publication) {
          ctx.addIssue({ code: 'custom', path: at('proof', p, 'id'), message: 'only a part step or the open_pr step can wait for an approval' });
        } else if (step.proof.findIndex((other) => other.id === 'approved_by_human') !== p) {
          ctx.addIssue({ code: 'custom', path: at('proof', p, 'id'), message: 'a step waits for one approval at most' });
        } else if (!publication) {
          // Changes requested take the step's `fail` transition: a new code
          // round, or a new review of the code. Nothing else can answer a
          // person's comment (a merge or a doc again would redo the same).
          const target = step.on.fail === undefined ? undefined : def.steps[indexOf.get(step.on.fail) ?? -1];
          if (target && target.kind !== 'code' && target.kind !== 'review') {
            ctx.addIssue({ code: 'custom', path: at('on', 'fail'), message: 'changes a person requests go back to a code or review step' });
          }
        }
        return;
      }
      if (!('field' in proof)) return;
      const field = step.output[proof.field];
      if (!field) {
        ctx.addIssue({ code: 'custom', path: at('proof', p, 'field'), message: 'proof on a field missing from the output' });
        return;
      }
      if (proof.id !== 'review_verdict' && proof.id !== 'merged_sha') return;
      if (field.type !== PROOF_FIELD_TYPE[proof.id]) {
        ctx.addIssue({ code: 'custom', path: at('proof', p, 'field'), message: `proof ${proof.id} needs a ${PROOF_FIELD_TYPE[proof.id]} field` });
      } else if (proof.id === 'review_verdict' && field.type === 'enum' && !field.values.includes(proof.equals)) {
        ctx.addIssue({ code: 'custom', path: at('proof', p, 'equals'), message: 'not a value of the enum output field this proof names' });
      }
    });
    if (isPluginStepKind(step.kind)) pluginStepIssues(step, i, ctx);
    else if (step.config !== undefined) ctx.addIssue({ code: 'custom', path: at('config'), message: 'only a plugin step has config' });
    githubStepIssues(step, i, ctx);
    if (!isGithubStepKind(step.kind) && !isPluginStepKind(step.kind)) {
      if (step.scope === 'job' && step.createdBy !== 'pilot') {
        ctx.addIssue({ code: 'custom', path: at('scope'), message: 'a job step is reserved to a step created by the pilot' });
      }
      if (step.createdBy === 'pilot' && step.scope !== 'job') {
        ctx.addIssue({ code: 'custom', path: at('createdBy'), message: 'only a job step may be created by the pilot' });
      }
    }
    if (step.fallbackBackend === 'none' && step.fallbackModel !== undefined) {
      ctx.addIssue({ code: 'custom', path: at('fallbackModel'), message: 'no fallback model when the fallback backend is "none"' });
    }
    if (step.terminal && step.scope === 'part') terminals++;
  });
  if (terminals !== 1) ctx.addIssue({ code: 'custom', path: ['steps'], message: 'exactly one part step must be terminal' });
  if (def.steps[0]?.kind !== 'code') ctx.addIssue({ code: 'custom', path: ['steps', 0, 'kind'], message: 'a pipeline starts with a code step' });
  githubOrderIssues(def.steps, ctx);
  pluginOrderIssues(def.steps, ctx);
  if (def.builtin && def.steps.some((s) => isGithubStepKind(s.kind))) {
    ctx.addIssue({ code: 'custom', path: ['steps'], message: 'a built-in pipeline has no GitHub step' });
  }
  if (def.builtin && def.steps.some((s) => isPluginStepKind(s.kind))) {
    ctx.addIssue({ code: 'custom', path: ['steps'], message: 'a built-in pipeline has no plugin step' });
  }
  // Who allowed the remote writes of an `open_pr` step, or of a plugin step
  // whose kind writes remotely (the store knows which: `kanban-pipelines.ts`).
  if (def.remoteWrites && !def.steps.some((s) => s.kind === 'open_pr' || isPluginStepKind(s.kind))) {
    ctx.addIssue({ code: 'custom', path: ['remoteWrites'], message: 'only a pipeline that writes on a remote records who allowed it' });
  }
  if (def.plugins) {
    const used = new Set(pluginExtensionsOf(def));
    for (const id of Object.keys(def.plugins)) {
      // The key is an accepted id (the record's own schema checked it).
      if (!used.has(id)) ctx.addIssue({ code: 'custom', path: ['plugins'], message: `${id} is not used by any step` });
      else if (def.plugins[id]!.plugin !== pluginIdOf(id as PluginStepKind)) {
        ctx.addIssue({ code: 'custom', path: ['plugins'], message: `${id} is recorded for another plugin` });
      }
    }
  }
});

type StepOutput = z.output<typeof pipelineStepSchema>;

/** The plugin kinds and proofs a definition uses, each once, in step order. */
export function pluginExtensionsOf(def: { steps: readonly { kind: string; proof: readonly { id: string }[] }[] }): string[] {
  const ids = new Set<string>();
  for (const step of def.steps) {
    if (isPluginStepKind(step.kind)) ids.add(step.kind);
    for (const proof of step.proof) if (isNamespaced(proof.id)) ids.add(proof.id);
  }
  return [...ids];
}

/**
 * What a plugin step must be on its own: a job step the daemon runs, with no
 * agent (no role, instructions or model), no transition, never terminal.
 */
function pluginStepIssues(step: StepOutput, i: number, ctx: IssueSink): void {
  const at = (...rest: (string | number)[]) => ['steps', i, ...rest];
  if (step.scope !== 'job') ctx.addIssue({ code: 'custom', path: at('scope'), message: 'a plugin step runs once per job: its scope is job' });
  if (step.createdBy !== 'daemon') ctx.addIssue({ code: 'custom', path: at('createdBy'), message: 'the daemon runs a plugin step: createdBy is daemon' });
  if (step.terminal) ctx.addIssue({ code: 'custom', path: at('terminal'), message: 'a job step is never terminal: the terminal step is a part step' });
  if (step.role !== undefined) ctx.addIssue({ code: 'custom', path: at('role'), message: 'the daemon runs a plugin step: it has no role' });
  if (step.instructions !== '') ctx.addIssue({ code: 'custom', path: at('instructions'), message: 'a plugin step takes no instructions' });
  for (const key of ['backend', 'model', 'fallbackBackend', 'fallbackModel'] as const) {
    if (step[key] !== undefined) ctx.addIssue({ code: 'custom', path: at(key), message: 'a plugin step takes no model' });
  }
  if (step.onFail !== undefined) ctx.addIssue({ code: 'custom', path: at('onFail'), message: 'only a wait_checks or wait_remote_review step has onFail' });
}

/**
 * The plugin steps come after every part step, and a pipeline ends its job
 * either on the forge (the GitHub steps) or on plugin steps, not both: the
 * GitHub steps follow the pull request landing, which knows nothing of a
 * plugin step, so one ordering of the two could not be kept.
 */
function pluginOrderIssues(steps: readonly StepOutput[], ctx: IssueSink): void {
  let seenPlugin = false;
  const github = steps.some((s) => isGithubStepKind(s.kind));
  steps.forEach((step, i) => {
    if (isPluginStepKind(step.kind)) {
      if (!seenPlugin && github) {
        ctx.addIssue({ code: 'custom', path: ['steps', i, 'kind'], message: 'a pipeline with GitHub steps has no plugin step' });
      }
      seenPlugin = true;
    } else if (seenPlugin && step.scope === 'part') {
      ctx.addIssue({ code: 'custom', path: ['steps', i, 'kind'], message: 'the plugin steps come after every part step' });
    }
  });
}
type IssueSink = { addIssue: (issue: { code: 'custom'; path: (string | number)[]; message: string }) => void };

/** What one step must be on its own regarding the GitHub steps: a chain step
 *  names its role and has no `onFail`; a GitHub step runs once per job, as
 *  declared, with only the settings its runner reads. */
function githubStepIssues(step: StepOutput, i: number, ctx: IssueSink): void {
  const at = (...rest: (string | number)[]) => ['steps', i, ...rest];
  if (isPluginStepKind(step.kind)) return;
  if (!isGithubStepKind(step.kind)) {
    if (step.role === undefined) ctx.addIssue({ code: 'custom', path: at('role'), message: 'the step needs the project role whose agent runs it' });
    if (step.onFail !== undefined) ctx.addIssue({ code: 'custom', path: at('onFail'), message: 'only a wait_checks or wait_remote_review step has onFail' });
    return;
  }
  if (step.scope !== 'job') ctx.addIssue({ code: 'custom', path: at('scope'), message: `a ${step.kind} step runs once per job: its scope is job` });
  const creator = step.kind === 'open_pr' ? 'pilot' : 'daemon';
  if (step.createdBy !== creator) {
    ctx.addIssue({
      code: 'custom', path: at('createdBy'),
      message: step.kind === 'open_pr'
        ? 'the open_pr step is the pull request task the pilot creates: createdBy is pilot'
        : `the daemon runs a ${step.kind} step: createdBy is daemon`,
    });
  }
  if (step.terminal) ctx.addIssue({ code: 'custom', path: at('terminal'), message: 'a job step is never terminal: the terminal step is a part step' });
  if (isDaemonRunStepKind(step.kind)) {
    if (step.role !== undefined) ctx.addIssue({ code: 'custom', path: at('role'), message: `the daemon runs a ${step.kind} step: it has no role` });
  } else if (step.role !== 'merge') {
    // The pull request task is a `merge` task (`--landing pr`): the agent of
    // the project's merge role runs it.
    ctx.addIssue({ code: 'custom', path: at('role'), message: 'the open_pr step runs on the merge role, as the pull request task does' });
  }
  // Nothing would read them: the pilot creates the pull request task from the
  // plan's commands, and the daemon runs the wait steps without an agent.
  if (step.instructions !== '') ctx.addIssue({ code: 'custom', path: at('instructions'), message: `a ${step.kind} step takes no instructions` });
  for (const key of ['backend', 'model', 'fallbackBackend', 'fallbackModel'] as const) {
    if (step[key] !== undefined) ctx.addIssue({ code: 'custom', path: at(key), message: `a ${step.kind} step takes no model` });
  }
  if (Object.keys(step.output).length > 0) ctx.addIssue({ code: 'custom', path: at('output'), message: `a ${step.kind} step hands nothing over` });
  if (step.onFail !== undefined && step.kind !== 'wait_checks' && step.kind !== 'wait_remote_review') {
    ctx.addIssue({ code: 'custom', path: at('onFail'), message: 'only a wait_checks or wait_remote_review step has onFail' });
  }
}

/**
 * The GitHub steps come after every other step, once each, in the order of
 * `GITHUB_STEP_KINDS`, and a `wait_*` step needs the `open_pr` that opens
 * what it waits on.
 */
function githubOrderIssues(steps: readonly StepOutput[], ctx: IssueSink): void {
  let lastRank = -1;
  const hasOpen = steps.some((s) => s.kind === 'open_pr');
  steps.forEach((step, i) => {
    const rank = (GITHUB_STEP_KINDS as readonly string[]).indexOf(step.kind);
    if (rank < 0) {
      if (lastRank >= 0) ctx.addIssue({ code: 'custom', path: ['steps', i, 'kind'], message: 'the GitHub steps come after every other step' });
      return;
    }
    if (rank === lastRank) ctx.addIssue({ code: 'custom', path: ['steps', i, 'kind'], message: `a pipeline has one ${step.kind} step` });
    else if (rank < lastRank) {
      ctx.addIssue({ code: 'custom', path: ['steps', i, 'kind'], message: `the GitHub steps run in the order ${GITHUB_STEP_KINDS.join(', ')}` });
    }
    lastRank = Math.max(lastRank, rank);
    if (rank > 0 && !hasOpen) ctx.addIssue({ code: 'custom', path: ['steps', i, 'kind'], message: `a ${step.kind} step needs an open_pr step before it` });
  });
}

/** A definition as stored and read: every default applied. */
export type PipelineDefinition = z.output<typeof pipelineDefinitionSchema>;
export type PipelineStep = z.output<typeof pipelineStepSchema>;
export type OutputField = z.output<typeof fieldSchema>;
export type StepProof = z.output<typeof proofSchema>;
export type PluginStepProof = z.output<typeof pluginProofSchema>;

export function isPluginProof(proof: StepProof): proof is PluginStepProof {
  return isNamespaced(proof.id);
}

/** The GitHub steps of a definition, by kind (each absent when it has none). */
export function githubSteps(def: Pick<PipelineDefinition, 'steps'>): Partial<Record<GithubStepKind, PipelineStep>> {
  const out: Partial<Record<GithubStepKind, PipelineStep>> = {};
  for (const step of def.steps) if (isGithubStepKind(step.kind)) out[step.kind] ??= step;
  return out;
}

/** Does the pipeline land its job through a pull request (`open_pr`)? */
export function opensPullRequest(def: { steps: readonly { kind: string }[] }): boolean {
  return def.steps.some((s) => s.kind === 'open_pr');
}

/** The remote-writing step ids a person allowed (`remoteWritesSchema.steps`). */
export function coveredRemoteSteps(def: Pick<PipelineDefinition, 'steps' | 'remoteWrites'>): string[] {
  if (!def.remoteWrites) return [];
  return def.remoteWrites.steps ?? def.steps.filter((s) => s.kind === 'open_pr').map((s) => s.id);
}

/** Does the step wait for a person's approval once its other proofs pass? */
export function requiresApproval(step: Pick<PipelineStep, 'proof'>): boolean {
  return step.proof.some((p) => p.id === 'approved_by_human');
}
