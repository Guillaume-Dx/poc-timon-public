import test from 'node:test';
import assert from 'node:assert/strict';

import { nestMissionRows, type NestableRow } from './missions-page-groups';

const row = (fullId: string, parentId: string | null = null): NestableRow => ({ fullId, parentId });
const shape = (rows: readonly NestableRow[], context: readonly NestableRow[] = []) =>
  nestMissionRows(rows, context).map((n) => `${n.child ? '  ' : ''}${n.row.fullId}${n.context ? ' (context)' : ''}`);

test('each row lands one level under its highest ancestor, the group where its first row stands', () => {
  // Sorted as the table sorts them: most recent first.
  const rows = [row('review', 'code'), row('chat'), row('code', 'orch'), row('orch'), row('flat', 'unknown')];
  assert.deepEqual(shape(rows), ['orch', '  review', '  code', 'chat', 'flat']);
});

test('a head outside the page comes from the ancestors and is drawn as context', () => {
  // A wake and a task whose pilot, and the wake between, are older than the page.
  const rows = [row('task', 'wake-old'), row('chat'), row('wake', 'pilot')];
  const ancestors = [row('wake-old', 'pilot'), row('pilot')];
  assert.deepEqual(shape(rows), ['task', 'chat', 'wake'], 'without them, every row is flat');
  assert.deepEqual(shape(rows, ancestors), ['pilot (context)', '  task', '  wake', 'chat']);
});

test('a row the filters left out still heads its children, and is never drawn alone', () => {
  const kept = [row('code', 'orch'), row('chat')];
  const filteredOut = [row('orch'), row('other')];
  assert.deepEqual(shape(kept, filteredOut), ['orch (context)', '  code', 'chat']);
});

test('a cycle in the parent chain leaves its rows flat', () => {
  assert.deepEqual(shape([row('a', 'b'), row('b', 'a')]), ['a', 'b']);
});
