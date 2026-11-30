/**
 * Output contracts of the built-in step kinds, read from today's task fields.
 *
 * A built-in step hands over what its agent already writes: the close
 * comment (`done_comment`) and, for a merge, the merged commit
 * (`merged_commit_sha`). Some closings carry no typed object at all (the
 * automatic close, "mark merged", an edit from the board, a backend without
 * Timon tools), so this slice reads those fields with one parser per step
 * kind and never refuses a closing: strict validation is for user pipelines.
 *
 * Pure: no SQLite, no I/O; only the review verdict parser, itself pure.
 */
import { parseReviewVerdict } from './review-verdict.js';
import type { ImplementedStepKind } from './pipeline-definition.js';

/** The task fields a built-in contract is read from. */
export type ContractSource = {
  done_comment: string | null;
  merged_commit_sha: string | null;
};

export type CodeOutput = { summary: string | null; merged_sha: string | null };
export type ReviewOutput = {
  verdict: 'pass' | 'changes_requested';
  findings: string[] | null;
  suggested_fixes: string | null;
};
export type MergeOutput = { merged_sha: string };
export type DocOutput = { summary: string | null };

/** `ok: false` names why the output is unusable; the caller keeps today's
 *  behaviour for it (an unreadable verdict blocks the review, a merge
 *  without a sha is refused or blocked by its own guard). */
export type ContractReading<T> = { ok: true; output: T } | { ok: false; reason: 'unreadable_verdict' | 'missing_merged_sha' };

function text(value: string | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** The optional JSON details of a review (`findings`, `suggested_fixes`),
 *  read only when the JSON block parses as it is: they inform, they never
 *  decide, so no repair is attempted here. */
function reviewDetails(comment: string): Pick<ReviewOutput, 'findings' | 'suggested_fixes'> {
  const start = comment.indexOf('{');
  const end = comment.lastIndexOf('}');
  if (start < 0 || end <= start) return { findings: null, suggested_fixes: null };
  try {
    const json: unknown = JSON.parse(comment.slice(start, end + 1));
    if (!json || typeof json !== 'object') return { findings: null, suggested_fixes: null };
    const { findings, suggested_fixes: fixes } = json as { findings?: unknown; suggested_fixes?: unknown };
    return {
      findings: Array.isArray(findings)
        ? findings.map((f) => (typeof f === 'string' ? f : JSON.stringify(f)))
        : null,
      suggested_fixes: typeof fixes === 'string' && fixes.trim() ? fixes.trim() : null,
    };
  } catch {
    return { findings: null, suggested_fixes: null };
  }
}

export function readCodeOutput(task: ContractSource): ContractReading<CodeOutput> {
  return { ok: true, output: { summary: text(task.done_comment), merged_sha: text(task.merged_commit_sha) } };
}

export function readReviewOutput(task: ContractSource): ContractReading<ReviewOutput> {
  const { verdict } = parseReviewVerdict(task.done_comment);
  if (verdict === 'unknown') return { ok: false, reason: 'unreadable_verdict' };
  return { ok: true, output: { verdict, ...reviewDetails(task.done_comment ?? '') } };
}

export function readMergeOutput(task: ContractSource): ContractReading<MergeOutput> {
  const sha = text(task.merged_commit_sha);
  return sha ? { ok: true, output: { merged_sha: sha } } : { ok: false, reason: 'missing_merged_sha' };
}

export function readDocOutput(task: ContractSource): ContractReading<DocOutput> {
  return { ok: true, output: { summary: text(task.done_comment) } };
}

type OutputOf = { code: CodeOutput; review: ReviewOutput; merge: MergeOutput; doc: DocOutput };

const READERS: { [K in ImplementedStepKind]: (task: ContractSource) => ContractReading<OutputOf[K]> } = {
  code: readCodeOutput,
  review: readReviewOutput,
  merge: readMergeOutput,
  doc: readDocOutput,
};

/** The output of a built-in step of kind `kind`, read from its task. */
export function readStepOutput<K extends ImplementedStepKind>(kind: K, task: ContractSource): ContractReading<OutputOf[K]> {
  return READERS[kind](task);
}
