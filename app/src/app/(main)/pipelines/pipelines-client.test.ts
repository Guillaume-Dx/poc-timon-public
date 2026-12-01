/**
 * A link may name a pipeline that no longer exists (deleted, or a stale
 * `?pipeline=` id): the page then shows the first one instead of nothing.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { shownPipelineId } from './pipelines-client';

const list = [{ id: 'a' }, { id: 'b' }];

test('the pipeline asked for is shown while the list holds it', () => {
  assert.equal(shownPipelineId(list, 'b'), 'b');
});

test('an unknown or deleted id falls back to the first pipeline', () => {
  assert.equal(shownPipelineId(list, 'gone'), 'a');
  assert.equal(shownPipelineId(list, null), 'a');
});

test('no pipeline, nothing selected', () => {
  assert.equal(shownPipelineId([], 'gone'), null);
});
