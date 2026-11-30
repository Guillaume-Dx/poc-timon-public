/**
 * The Missions widget's search field (TODO #1049): typing queries the
 * daemon's search, the results show a highlighted excerpt, the agent and the
 * date, a click reopens the mission, and an empty field gives the normal list
 * back. An archived mission carries its badge once the daemon says so.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil } from '../../lib/test-wait';

import type { MissionSummary } from './chat-types';
import { missionSearchQuery, missionSearchUrl, readMissionSearchAnswer } from '../../lib/mission-rail-search';

const requests: string[] = [];

function install(key: string, value: unknown) {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

const RESULTS = {
  q: 'mobile apps',
  indexing: false,
  results: [
    {
      mission_id: '51e1a754-0000-4000-8000-000000000001', agent_name: 'acme.main', status: 'completed',
      started_at: 1, ts: Date.now() - 60_000, title: 'Mobile apps plan', task_id: null, task_title: null,
      mission: 'plan the mobile apps', match: 'text', role: 'assistant', fragments: 3,
      excerpt: [{ text: 'the ', match: false }, { text: 'mobile', match: true }, { text: ' apps ship', match: false }],
    },
    {
      mission_id: '9a0b0c0d-0000-4000-8000-000000000002', agent_name: 'acme.coder', status: 'completed',
      started_at: 1, ts: Date.now() - 120_000, title: 'Old mobile spike', task_id: null, task_title: null,
      mission: 'spike', match: 'text', role: 'prompt', fragments: 1, archived: true,
      excerpt: [{ text: 'mobile', match: true }],
    },
  ],
};

async function setupDom() {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  for (const key of [
    'window', 'self', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Element', 'Node', 'NodeFilter',
    'DocumentFragment', 'MutationObserver', 'CustomEvent', 'Event', 'InputEvent', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'sessionStorage',
  ] as const) install(key, key === 'self' ? dom.window : (dom.window as unknown as Record<string, unknown>)[key]);
  install('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  install('IS_REACT_ACT_ENVIRONMENT', true);
  install('fetch', async (input: string) => {
    const url = String(input);
    if (url.startsWith('/api/ui/missions/find')) {
      requests.push(url);
      return new Response(JSON.stringify(RESULTS), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
  });
  return dom;
}

function mission(id: string, title: string): MissionSummary {
  return { id, mission: title, title, status: 'completed', running: false, started_at: 1, ended_at: 2 };
}

test('typing searches, a result reopens its mission, clearing gives the list back', async () => {
  const dom = await setupDom();
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { MissionRail } = await import('./mission-rail');
  const picked: string[] = [];

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => {
    root.render(React.createElement(MissionRail, {
      agentId: 'acme.main',
      missions: [mission('m-list', 'A mission of the normal list')],
      currentMissionId: null,
      onPick: (id: string) => { picked.push(id); },
      onNew: () => {},
    }));
  });
  const until = (condition: () => boolean, what: string) => waitUntil(React.act, condition, what);
  const input = () => document.querySelector<HTMLInputElement>('input[type="search"]');
  const type = async (value: string) => {
    const el = input()!;
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
    await React.act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  };

  const toggle = () => document.querySelector<HTMLButtonElement>('[data-mission-search-toggle]')!;
  const escape = async () => {
    await React.act(async () => {
      input()!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
  };

  await until(() => !!toggle(), 'the magnifier');
  assert.equal(input(), null, 'the field hides behind the magnifier');
  assert.equal(toggle().getAttribute('aria-pressed'), 'false');
  await React.act(async () => { toggle().click(); });
  await until(() => !!input(), 'the search field');
  assert.equal(document.activeElement, input(), 'opening puts the cursor in the field');
  assert.equal(toggle().getAttribute('aria-pressed'), 'true', 'the magnifier stays active while the field is open');
  assert.ok(document.body.textContent?.includes('A mission of the normal list'));
  assert.equal(requests.length, 0, 'an empty field asks nothing');

  await type('mobile apps');
  await until(() => document.querySelectorAll('[data-mission-search-row]').length === 2, 'the two results');
  assert.equal(requests.length, 1, 'keystrokes are debounced into one request');
  assert.ok(requests[0]?.includes('q=mobile+apps'));
  assert.ok(!document.body.textContent?.includes('A mission of the normal list'), 'the results replace the list');

  const first = document.querySelector<HTMLElement>('[data-mission-search-row="51e1a754-0000-4000-8000-000000000001"]')!;
  assert.equal(first.querySelector('mark')?.textContent, 'mobile');
  assert.ok(first.textContent?.includes('acme.main'), 'the agent is shown');
  assert.ok(!first.querySelector('[data-mission-archived]'), 'a live mission carries no archive badge');
  const archived = document.querySelector<HTMLElement>('[data-mission-search-row="9a0b0c0d-0000-4000-8000-000000000002"]')!;
  assert.ok(archived.hasAttribute('data-mission-archived'), 'an archived mission carries its badge');

  await React.act(async () => { first.querySelector<HTMLButtonElement>('button')!.click(); });
  assert.deepEqual(picked, ['51e1a754-0000-4000-8000-000000000001']);

  await React.act(async () => { toggle().click(); });
  assert.ok(input(), 'a field holding a query does not close on the magnifier');
  assert.equal(document.activeElement, input(), 'the magnifier brings the cursor back to it');

  await type('   ');
  await until(() => !!document.body.textContent?.includes('A mission of the normal list'), 'the normal list back');
  assert.equal(document.querySelectorAll('[data-mission-search-row]').length, 0);

  await escape();
  assert.equal(input()?.value, '', 'Escape on a query empties the field');
  assert.ok(input(), 'and keeps it open');
  await escape();
  assert.equal(input(), null, 'Escape on an empty field closes it');
  assert.equal(document.activeElement, toggle(), 'the focus goes back to the magnifier');
  assert.equal(toggle().getAttribute('aria-pressed'), 'false');

  await React.act(async () => { toggle().click(); });
  await until(() => !!input(), 'the field again');
  await React.act(async () => { toggle().click(); });
  assert.equal(input(), null, 'the magnifier closes an empty field');

  await React.act(async () => { root.unmount(); });
  host.remove();
});

test('the query and the answer are read defensively', () => {
  assert.equal(missionSearchQuery('   '), null);
  assert.equal(missionSearchQuery(' 51e1 '), '51e1');
  assert.equal(missionSearchUrl('"rate limit" bill*'), '/api/ui/missions/find?q=%22rate+limit%22+bill*&limit=30');
  const answer = readMissionSearchAnswer({ results: [{ mission_id: 'x', agent_name: 'a', ts: 1 }, { nope: true }], indexing: true });
  assert.equal(answer.results.length, 1);
  assert.deepEqual(answer.results[0]?.excerpt, []);
  assert.equal(answer.indexing, true);
  assert.deepEqual(readMissionSearchAnswer(null), { results: [], indexing: false });
});
