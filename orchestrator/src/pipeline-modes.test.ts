/**
 * Tests of the pipeline mode predicates (pipeline-modes.ts).
 *
 * The predicates are fail-safe: only an explicitly recognised value may turn
 * a guard off. These cases pin that down, so a new mode or a loosened
 * comparison cannot silently disable the review or the merge guard.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PIPELINES, isCodeOnlyPipeline, isSelfMergePipeline } from './pipeline-modes.js';

test('PIPELINES lists the three modes, full first', () => {
  assert.deepEqual([...PIPELINES], ['full', 'code-self', 'code-group']);
});

test('db.js re-exports the same bindings', async () => {
  // db.js resolves the Timon home on import: point it at a throwaway folder.
  process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-pipeline-modes-test-'));
  const db = await import('./db.js');
  assert.equal(db.PIPELINES, PIPELINES);
  assert.equal(db.isCodeOnlyPipeline, isCodeOnlyPipeline);
  assert.equal(db.isSelfMergePipeline, isSelfMergePipeline);
});

test('isCodeOnlyPipeline: true only for code-self and code-group', () => {
  const expected: Record<(typeof PIPELINES)[number], boolean> = {
    full: false,
    'code-self': true,
    'code-group': true,
  };
  for (const mode of PIPELINES) assert.equal(isCodeOnlyPipeline(mode), expected[mode], mode);
});

test('isSelfMergePipeline: true only for code-self', () => {
  const expected: Record<(typeof PIPELINES)[number], boolean> = {
    full: false,
    'code-self': true,
    'code-group': false,
  };
  for (const mode of PIPELINES) assert.equal(isSelfMergePipeline(mode), expected[mode], mode);
});

test('null, undefined and unknown values fall back to the full pipeline', () => {
  const unknown = [null, undefined, '', 'none', 'Code-Self', 'code-self ', ' code-group', 'code_self', 'self', 'group'];
  for (const value of unknown) {
    assert.equal(isCodeOnlyPipeline(value), false, String(value));
    assert.equal(isSelfMergePipeline(value), false, String(value));
  }
});
