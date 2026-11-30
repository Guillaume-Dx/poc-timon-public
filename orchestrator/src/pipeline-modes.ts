/**
 * Pipeline modes of a `code` task and the predicates that read them.
 *
 * Pure on purpose (no SQLite, no I/O): the dispatch gates (`merge-gate.ts`)
 * must stay testable without opening the database, and they used to keep a
 * private copy of `isCodeOnlyPipeline` for that reason. One module removes the
 * copy, so the two can no longer drift apart.
 */

/** Accepted values for `tasks.pipeline` (null = 'full'). Validated at the API
 *  boundary: an unknown value that slipped through would silently disable the
 *  review. */
export const PIPELINES = ['full', 'code-self', 'code-group'] as const;

/** "Code-only" pipelines: no auto review, no auto doc. Any other value —
 *  including null, 'full' and any typo — falls back to the full pipeline.
 *  Fail-safe: a guard is only disabled on an explicitly recognised value. */
export function isCodeOnlyPipeline(pipeline: string | null | undefined): boolean {
  return pipeline === 'code-self' || pipeline === 'code-group';
}

/** The coder integrates their own branch: the `merged_commit_sha` guard applies
 *  to the `code` task itself (otherwise nothing detects a never-merged branch —
 *  see incident 2026-05-25). */
export function isSelfMergePipeline(pipeline: string | null | undefined): boolean {
  return pipeline === 'code-self';
}
