import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computerUseGrantedNotice } from './computer-use-granted-notice';

test('names the agent, the applications with their mode, and why nobody was asked', () => {
  const notice = computerUseGrantedNotice({ agent: 'scout', enabled: true, apps: [{ app: 'Discord', mode: 'foreground' }, { app: 'Notes', mode: 'background' }] });
  assert.match(notice, /scout/);
  assert.match(notice, /Discord \([^)]+\), Notes \([^)]+\)/);
  assert.match(notice, /Bypass/);
});

test('turned off, or with no application, still reads', () => {
  assert.match(computerUseGrantedNotice({ agent: 'scout', enabled: false, apps: [] }), /turned off for scout/);
  assert.doesNotMatch(computerUseGrantedNotice({ agent: 'scout', enabled: true, apps: [] }), /\{apps\}/);
  assert.match(computerUseGrantedNotice({}), /\?/);
});
