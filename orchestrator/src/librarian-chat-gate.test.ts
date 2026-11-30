/**
 * The post-mission librarian documents a chat of at least 5 turns. Tool
 * results, which a CLI echoes back as `user` events, are not turns: a single
 * question answered through a few tool calls used to spawn a librarian.
 *
 * `npm test -- src/librarian-chat-gate.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-librarian-chat-gate-'));

const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { startLibrarian } = await import('./librarian.js');

const say = (id: string, content: unknown) =>
  dbApi.insertEvent(id, 'user', { type: 'user', message: { role: 'user', content } });
const toolResult = (id: string) =>
  say(id, [{ tool_use_id: 'toolu_1', type: 'tool_result', content: 'docs/README.md' }]);

/** A chat that completed with these messages, each followed by tool results; returns whether the librarian took it. */
function documented(messages: number, toolResultsEach: number): boolean {
  const id = randomUUID();
  dbApi.createMission(id, 'timon.main', 'message 0');
  for (let m = 0; m < messages; m += 1) {
    say(id, `message ${m}`);
    for (let r = 0; r < toolResultsEach; r += 1) toolResult(id);
  }
  dbApi.finishMission(id, 'completed', 0);
  // The gate and the lock run synchronously in the bus handler, before any spawn.
  bus.publish({ kind: 'mission_complete', missionId: id, status: 'completed', exitCode: 0 });
  return dbApi.getMission(id)?.documented_at != null;
}

test('tool results are not chat turns: one question with tool calls is not documented', () => {
  const stop = startLibrarian();
  try {
    assert.equal(documented(1, 6), false);
    assert.equal(documented(4, 3), false, 'four messages stay under the threshold');
    assert.equal(documented(5, 2), true, 'five messages reach it');
  } finally {
    stop();
  }
});
