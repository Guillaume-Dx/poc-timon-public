/**
 * Titles of delegated missions (TODO #383): `<parent title> – <role> – #n`,
 * a preset, the role read from `config.role` and never from the agent's name.
 *
 * `npm test -- src/mission-title-delegated.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-mission-title-delegated-test-'));

const { db, dbApi } = await import('./db.js');
const { agentDir } = await import('./paths.js');
const { delegatedMissionTitle, nameDelegatedMission, nameDelegatedChildren } = await import('./mission-title-delegated.js');
const { startMissionTitles } = await import('./mission-titles.js');

function agent(name: string, role?: string): string {
  mkdirSync(agentDir(name), { recursive: true });
  writeFileSync(join(agentDir(name), 'config.json'), JSON.stringify(role ? { role } : {}));
  return name;
}
// The role is a field: a reviewer called anything, a name that looks like a role but holds none.
const REVIEWER = agent('jean-pierre', 'reviewer');
const CODER = agent('demo.coder', 'coder');
const NO_ROLE = agent('demo.reviewer');

let clock = 1_000;
function mission(agentName: string, parent?: string): string {
  const id = randomUUID();
  dbApi.createMission(id, agentName, 'brief');
  // Children are ranked by start time: make it strictly increasing.
  db.prepare('UPDATE missions SET started_at = ? WHERE id = ?').run(clock += 1, id);
  if (parent) dbApi.setMissionLineage(id, { parentMissionId: parent, parentAgent: 'timon.main' });
  return id;
}
const title = (id: string) => [dbApi.getMission(id)?.title ?? null, dbApi.getMission(id)?.title_source ?? null];

test('the format, the missing role, and a long parent title cut to fit', () => {
  assert.equal(delegatedMissionTitle('Refonte du widget', 'coder', 2), 'Refonte du widget – coder – #2');
  assert.equal(delegatedMissionTitle('Refonte du widget', null, 1), 'Refonte du widget – #1');
  const long = delegatedMissionTitle('x'.repeat(300), 'reviewer', 12);
  assert.equal(long.length, 200);
  assert.ok(long.endsWith('… – reviewer – #12'));
});

test('a child delegated by a titled parent is named after it, ranked among its siblings, role from config.role', () => {
  const parent = mission('timon.main');
  dbApi.setMissionTitle(parent, 'Refonte du widget Missions');
  const first = mission(CODER, parent);
  const second = mission(REVIEWER, parent);
  const third = mission(NO_ROLE, parent);
  for (const id of [first, second, third]) assert.equal(nameDelegatedMission(id), true);
  assert.deepEqual(title(first), ['Refonte du widget Missions – coder – #1', 'preset']);
  assert.deepEqual(title(second), ['Refonte du widget Missions – reviewer – #2', 'preset']);
  assert.deepEqual(title(third), ['Refonte du widget Missions – #3', 'preset'], 'the name is never read for a role');
});

test('a launcher title wins; an untitled parent names nothing; a mission with no parent is left alone', () => {
  const parent = mission('timon.main');
  const named = mission(CODER, parent);
  dbApi.setMissionPresetTitle(named, 'review: feat X');
  dbApi.setMissionTitle(parent, 'Parent');
  assert.equal(nameDelegatedMission(named), false);
  assert.deepEqual(title(named), ['review: feat X', 'preset']);

  const orphanParent = mission('timon.main');
  const child = mission(CODER, orphanParent);
  assert.equal(nameDelegatedMission(child), false);
  assert.deepEqual(title(child), [null, null]);
  assert.equal(nameDelegatedMission(mission(CODER)), false);
});

test('a parent titled after it delegated names its untitled children, and theirs in turn; titled ones stay', async () => {
  const titles = startMissionTitles({ resolveLlm: () => 'off' });
  try {
    const parent = mission('timon.main');
    const child = mission(CODER, parent);
    const kept = mission(REVIEWER, parent);
    dbApi.setMissionTitle(kept, 'Le mien');
    const grandchild = mission(REVIEWER, child);
    assert.deepEqual(title(child), [null, null]);

    // The parent's generated title lands at the end of its first turn.
    dbApi.setMissionTitleIfUnclaimed(parent, 'Audit des titres', 'generated');
    await titles.idle();
    assert.deepEqual(title(child), ['Audit des titres – coder – #1', 'preset']);
    assert.deepEqual(title(kept), ['Le mien', 'manual']);
    assert.deepEqual(title(grandchild), ['Audit des titres – coder – #1 – reviewer – #1', 'preset']);

    // A later rename of the parent leaves the children's preset alone.
    dbApi.setMissionTitle(parent, 'Autre nom');
    assert.equal(nameDelegatedChildren(parent), 0);
    assert.deepEqual(title(child), ['Audit des titres – coder – #1', 'preset']);
  } finally {
    titles.stop();
  }
});
