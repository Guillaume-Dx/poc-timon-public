/**
 * A Kanban pipeline as `GET /api/kanban/pipelines` answers it — mirror of
 * `orchestrator/src/pipeline-definition.ts` (the parsed definition, every
 * default applied) and of the route's `view()` (`kanban-pipeline-routes.ts`).
 * The two packages are separate: the app never imports the daemon's code.
 *
 * Kept free of React and of the product editor: `@timon/ui` exports the hook
 * whose value carries these types on every page.
 */

export type PipelineStepKind = 'code' | 'review' | 'merge' | 'doc';

export type PipelineFieldType =
  | 'text' | 'markdown' | 'enum' | 'list' | 'boolean' | 'number' | 'git_sha' | 'url' | 'file_list' | 'link_list';

export type PipelineOutputField =
  | { type: 'enum'; values: string[]; required: boolean }
  | { type: Exclude<PipelineFieldType, 'enum'>; required: boolean };

export type PipelineStepProof =
  | { id: 'review_verdict'; field: string; equals: string }
  | { id: 'merged_sha'; field: string }
  /** A person approves the step once its other proofs pass: no field. */
  | { id: 'approved_by_human' };

export type PipelineTransitions = { pass?: string; fail?: string; timeout?: string };

export type PipelineStepView = {
  id: string;
  kind: PipelineStepKind;
  /** Project role whose agent runs the step. */
  role: string;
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
};

export type KanbanPipelineView = {
  id: string;
  name: string;
  version: number;
  builtin: boolean;
  steps: PipelineStepView[];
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
export const STEP_KIND_BEHAVIOURS: Readonly<Record<PipelineStepKind, readonly string[]>> = {
  code: ['ends_chain_without_changes'],
  review: ['only_with_changes', 'git_only', 'unreadable_verdict_blocks'],
  merge: ['git_only'],
  doc: ['only_with_librarian'],
};

/** The order of the built-ins in the list, as the daemon answers them. */
export const BUILTIN_PIPELINE_IDS = ['full', 'code-self', 'code-group'] as const;
