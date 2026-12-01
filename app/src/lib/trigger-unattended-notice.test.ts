import { test } from 'node:test';
import assert from 'node:assert/strict';
import { triggerUnattendedNotice } from './trigger-unattended-notice';

test('the notice names the trigger and every command it runs', () => {
  const notice = triggerUnattendedNotice({
    name: 'feed watch',
    scripts: [{ command: 'python3', args: ['scripts/watch.py', 'poll'], cwd: '/p' }, { command: 'node', args: [] }],
  });
  assert.match(notice, /feed watch/);
  assert.ok(notice.includes('python3 scripts/watch.py poll · node'));
});

test('a long command is cut, and an unreadable payload still says something', () => {
  const notice = triggerUnattendedNotice({ name: 'x', scripts: [{ command: 'run', args: ['a'.repeat(300)] }] });
  assert.ok(notice.includes('…'));
  assert.ok(!notice.includes('a'.repeat(200)));
  assert.match(triggerUnattendedNotice({}), /\?/);
  assert.match(triggerUnattendedNotice({ name: 42, scripts: [{ command: 7 }] }), /\?/);
});

test('a trigger without a script: named, switched on, no command to list', () => {
  const notice = triggerUnattendedNotice({ name: 'daily digest', scripts: [] });
  assert.match(notice, /daily digest/);
  assert.match(notice, /switched on/);
  assert.ok(!notice.includes('?'));
});
