import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { FORK_TITLE_SUFFIX, forkedMissionTitle, missionListName } = await import('./mission-title-fork.js');

test('a fork is named after its source', () => {
  assert.equal(forkedMissionTitle('Release plan'), 'Release plan (fork)');
  assert.equal(forkedMissionTitle('  Release \n plan '), 'Release plan (fork)');
});

test('a fork of a fork keeps a single suffix', () => {
  assert.equal(forkedMissionTitle('Release plan (fork)'), 'Release plan (fork)');
  assert.equal(forkedMissionTitle('Release plan (fork) (fork)'), 'Release plan (fork)');
});

test('a nameless source gives no title, a long one is cut to fit', () => {
  assert.equal(forkedMissionTitle('   '), null);
  const long = forkedMissionTitle('x'.repeat(500));
  assert.ok(long);
  assert.equal(long.length, 200);
  assert.ok(long.endsWith(`…${FORK_TITLE_SUFFIX}`));
});

test('the source name follows the lists: title, then task title, then the brief\'s first line', () => {
  assert.equal(missionListName({ title: 'Mine', mission: 'brief' }, 'Task'), 'Mine');
  assert.equal(missionListName({ title: null, mission: 'brief' }, 'Task'), 'Task');
  assert.equal(missionListName({ title: null, mission: 'TASK_ID: 6cafd4b5-8815\n\nFix the rail\nmore' }, null), 'Fix the rail');
  assert.equal(missionListName({ title: '', mission: '' }, null), '');
});
