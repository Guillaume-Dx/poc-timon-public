/**
 * A Kanban pipeline as `GET /api/kanban/pipelines` answers it — mirror of
 * `orchestrator/src/pipeline-definition.ts` (the parsed definition, every
 * default applied) and of the route's `view()` (`kanban-pipeline-routes.ts`).
 * The two packages are separate: the app never imports the daemon's code.
 *
 * Kept free of React and of the product editor: `@timon/ui` exports the hook
 * whose value carries these types on every page.
 */

/** The kinds of a part's chain, each a task. */
export type ChainStepKind = 'code' | 'review' | 'merge' | 'doc';

/** How the job reaches the forge: once per job, after every other step, in
 *  this order (`GITHUB_STEP_KINDS` of the daemon's `pipeline-definition.ts`). */
export const GITHUB_STEP_KINDS = ['open_pr', 'wait_checks', 'wait_remote_review', 'wait_remote_merge'] as const;
export type GithubStepKind = (typeof GITHUB_STEP_KINDS)[number];

/** A step kind a plugin contributes, `<plugin-id>:<kind>`: a job step the daemon runs. */
export type PluginStepKind = `${string}:${string}`;

export type BuiltinStepKind = ChainStepKind | GithubStepKind;
export type PipelineStepKind = BuiltinStepKind | PluginStepKind;

export function isGithubStepKind(kind: string): kind is GithubStepKind {
  return (GITHUB_STEP_KINDS as readonly string[]).includes(kind);
}

/** The shape of the daemon's `PLUGIN_EXTENSION_ID_RE` (`pipeline-definition.ts`). */
const PLUGIN_EXTENSION_ID = /^[a-z0-9-]{3,40}:[a-z][a-z0-9_-]{0,39}$/;

export function isPluginStepKind(kind: string): kind is PluginStepKind {
  return PLUGIN_EXTENSION_ID.test(kind);
}

/** A plugin proof, `<plugin-id>:<proof>`. */
export function isPluginProofId(id: string): id is `${string}:${string}` {
  return PLUGIN_EXTENSION_ID.test(id);
}

/** The steps the daemon runs itself: no agent, so no role, instructions or model. */
export function isDaemonRunKind(kind: string): boolean {
  return kind === 'wait_checks' || kind === 'wait_remote_review' || kind === 'wait_remote_merge' || isPluginStepKind(kind);
}

export type PipelineFieldType =
  | 'text' | 'markdown' | 'enum' | 'list' | 'boolean' | 'number' | 'git_sha' | 'url' | 'file_list' | 'link_list';

export type PipelineOutputField =
  | { type: 'enum'; values: string[]; required: boolean }
  | { type: Exclude<PipelineFieldType, 'enum'>; required: boolean };

export type PipelineStepProof =
  | { id: 'review_verdict'; field: string; equals: string }
  | { id: 'merged_sha'; field: string }
  /** A person approves the step once its other proofs pass: no field. */
  | { id: 'approved_by_human' }
  /** The forge's state, read by the daemon: on `wait_checks` and `wait_remote_merge`. */
  | { id: 'checks_green' }
  | { id: 'pr_merged' }
  /** A plugin's proof: it reads one output field of a plugin step. */
  | { id: `${string}:${string}`; field: string; settings?: Record<string, PipelineConfigValue> };

/** A plugin step's setting, or a plugin proof's: scalars and short lists. */
export type PipelineConfigValue = string | number | boolean | string[];

export type PipelineTransitions = { pass?: string; fail?: string; timeout?: string };

export type PipelineStepView = {
  id: string;
  kind: PipelineStepKind;
  /** Project role whose agent runs the step; absent on a step the daemon runs. */
  role?: string;
  instructions: string;
  output: Record<string, PipelineOutputField>;
  proof: PipelineStepProof[];
  on: PipelineTransitions;
  maxIterations: number;
  terminal: boolean;
  /** `part`: once per code task. `job`: once per job (created by the pilot). */
  scope: 'part' | 'job';
  createdBy: 'daemon' | 'pilot';
  backend?: string;
  model?: string;
  fallbackBackend?: string;
  fallbackModel?: string;
  /** `wait_checks` and `wait_remote_review`: a failure the forge reports is
   *  left to a person (`ask`, absent) or repaired by the daemon (`repair`). */
  onFail?: 'ask' | 'repair';
  /** A plugin step's settings, read by its kind; plugin steps only. */
  config?: Record<string, PipelineConfigValue>;
};

/** Who allowed a pipeline to push and open pull requests, and when (set by
 *  the daemon; `userId` null for the operator). */
/** `steps`: the remote-writing steps the decision covers (absent: the `open_pr` steps). */
export type PipelineRemoteWrites = { userId: string | null; name: string; at: number; steps?: string[] };

export type KanbanPipelineView = {
  id: string;
  name: string;
  version: number;
  builtin: boolean;
  steps: PipelineStepView[];
  /** Present when a step writes on the forge (`open_pr`). */
  remoteWrites?: PipelineRemoteWrites;
  /** Which plugin, at which version, provides each plugin kind and proof (set by the daemon). */
  plugins?: Record<string, { plugin: string; version: string }>;
  owner_user_id: string | null;
  created_at: number | null;
  updated_at: number | null;
};

/**
 * Built-in behaviours of a step kind, kept in the daemon's code and never in
 * a definition — mirror of `STEP_KIND_BEHAVIOURS` (`pipeline-definition.ts`),
 * which `pipeline-editor-model.test.ts` reads back so the two cannot drift.
 * The editor shows them as read-only lines.
 */
export const STEP_KIND_BEHAVIOURS: Readonly<Record<BuiltinStepKind, readonly string[]>> = {
  code: ['ends_chain_without_changes'],
  review: ['only_with_changes', 'git_only', 'unreadable_verdict_blocks'],
  merge: ['git_only'],
  doc: ['only_with_librarian'],
  open_pr: ['lands_through_pull_request', 'daemon_pushes', 'github_only'],
  wait_checks: ['run_by_daemon'],
  wait_remote_review: ['run_by_daemon', 'leaves_on_remote_approval'],
  wait_remote_merge: ['run_by_daemon', 'holds_dependents_until_merged'],
};

/** The order of the built-ins in the list, as the daemon answers them. */
export const BUILTIN_PIPELINE_IDS = ['full', 'code-self', 'code-group'] as const;

/** A field a plugin declares: a step kind's config or output, a proof's setting. */
export type PluginFieldView = {
  type: PipelineFieldType;
  label?: string;
  values?: string[];
  required: boolean;
};

/** A step kind a plugin provides now, as `GET /api/kanban/pipeline-extensions` answers it. */
export type PluginStepKindView = {
  kind: PluginStepKind;
  plugin_id: string;
  plugin_version: string;
  label: string;
  description: string | null;
  scope: 'job';
  config_fields: Record<string, PluginFieldView>;
  output_fields: Record<string, PluginFieldView>;
  /** The proofs a new step of the kind starts with. */
  proofs: Array<{ id: string; field: string }>;
  writes_remote: boolean;
};

/** A proof a plugin provides now. */
export type PluginProofView = {
  proof: `${string}:${string}`;
  plugin_id: string;
  plugin_version: string;
  label: string;
  description: string | null;
  field_type: PipelineFieldType;
  settings_fields: Record<string, PluginFieldView>;
};

/** What the plugins provide now; empty while unread or unreadable. */
export type PipelineExtensions = { kinds: PluginStepKindView[]; proofs: PluginProofView[] };
