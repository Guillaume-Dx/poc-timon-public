/**
 * Right-click on a mission of the rail: one "Open" row of three icon buttons
 * (popup, island to the right, island to the left) replaces the six "Open …"
 * entries; each is named for a screen reader and reached with the keyboard.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil } from '../../lib/test-wait';

import type { MissionSummary } from './chat-types';
import type { DropRegion, IslandContent } from '@/lib/island-tree';

function install(key: string, value: unknown) {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

async function setupDom() {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  for (const key of [
    'window', 'self', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'Element', 'Node', 'NodeFilter',
    'DocumentFragment', 'MutationObserver', 'CustomEvent', 'Event', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'sessionStorage',
  ] as const) install(key, key === 'self' ? dom.window : (dom.window as unknown as Record<string, unknown>)[key]);
  install('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  install('IS_REACT_ACT_ENVIRONMENT', true);
  // The rail's side reads (agents, stored layout) answer empty: nothing here
  // depends on them.
  install('fetch', async () => new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } }));
  return dom;
}
let domReady: ReturnType<typeof setupDom> | null = null;

async function mount(missions: MissionSummary[], narrow = false) {
  const dom = await (domReady ??= setupDom());
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const bus = await import('@/lib/island-bus');
  const { MissionRail } = await import('./mission-rail');

  const opened: { content: IslandContent; edge: DropRegion | 'float' }[] = [];
  const handle = { open: (content: IslandContent, edge: DropRegion | 'float') => { opened.push({ content, edge }); return true; }, activate() {}, close() {} };
  const withdraw = bus.announceIslandWorkspace(handle);
  bus.publishIslandTabs(handle, [], narrow);

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => {
    root.render(React.createElement(MissionRail, {
      agentId: 'demo.main',
      missions,
      currentMissionId: null,
      onPick: () => {},
      onNew: () => {},
      onKill: async () => {},
    }));
  });
  const until = (condition: () => boolean, what: string) => waitUntil(React.act, condition, what);
  const rowOf = (missionTitle: string) => Array.from(document.querySelectorAll<HTMLElement>('[draggable], .group'))
    .find((node) => node.textContent?.includes(missionTitle));
  const items = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  const rightClick = async (missionTitle: string) => {
    await until(() => !!rowOf(missionTitle), `the row of "${missionTitle}"`);
    const row = rowOf(missionTitle)!;
    await React.act(async () => {
      row.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    await until(() => items().length > 0, `the menu of "${missionTitle}" to open`);
  };
  const key = async (name: string) => {
    await React.act(async () => { window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name })); });
  };
  const unmount = async () => { await React.act(async () => { root.unmount(); }); host.remove(); withdraw(); };
  return { opened, rightClick, items, key, until, unmount, React };
}

function mission(id: string, title: string, running = false): MissionSummary {
  return { id, mission: title, title, status: running ? 'running' : 'completed', running, started_at: 1, ended_at: running ? null : 2 };
}

test('one "Open" row of three named buttons, then rename, copy and stop; no other open entry', async () => {
  const ui = await mount([mission('m-1', 'Live one', true)]);
  try {
    await ui.rightClick('Live one');
    const row = document.querySelector<HTMLElement>('[role="menu"] [role="group"]');
    if (!row) assert.fail('no "Open" row');
    assert.equal(row.getAttribute('aria-label'), 'Open');
    const buttons = Array.from(row.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'));
    assert.deepEqual(buttons.map((b) => b.getAttribute('aria-label')), ['Open as a popup', 'Open to the right', 'Open to the left']);
    assert.deepEqual(buttons.map((b) => b.title), ['Open as a popup', 'Open to the right', 'Open to the left']);
    assert.ok(buttons.every((b) => b.textContent === ''), 'icon-only buttons');
    assert.ok(buttons.every((b) => !/\btext-/.test(b.className) && !/\btext-/.test(b.querySelector('svg')?.getAttribute('class') ?? '')),
      'no colour of their own: the picto follows the row');

    const labels = ui.items().filter((b) => !row.contains(b)).map((b) => b.textContent ?? '');
    assert.ok(labels[0]?.includes('Rename'), 'rename right after the row');
    assert.ok(labels.some((l) => l.includes('Copy ID')));
    assert.ok(labels.at(-1)?.includes('Stop'), 'stop stays last');
    for (const gone of ['below', 'above', 'in a tab', 'to the right', 'to the left', 'popup']) {
      assert.ok(!labels.some((l) => l.toLowerCase().includes(gone)), `no "${gone}" entry left`);
    }
    assert.equal(document.querySelectorAll('[role="menu"] [role="separator"], [role="menu"] hr').length, 0, 'rule 16: no separator');
  } finally {
    await ui.unmount();
  }
});

test('the keyboard reaches each button, and each opens the chat on its edge', async () => {
  const ui = await mount([mission('m-2', 'Keyboard one')]);
  try {
    await ui.rightClick('Keyboard one');
    const popup = ui.items()[0]!;
    assert.equal(document.activeElement, popup, 'the menu opens on the popup button');
    await ui.key('ArrowRight');
    assert.equal(document.activeElement?.getAttribute('aria-label'), 'Open to the right');
    await ui.key('ArrowRight');
    assert.equal(document.activeElement?.getAttribute('aria-label'), 'Open to the left');
    await ui.key('ArrowDown');
    assert.ok(document.activeElement?.textContent?.includes('Rename'), 'down leaves the row for the next entry');
    await ui.key('ArrowUp');
    await ui.React.act(async () => { (document.activeElement as HTMLButtonElement).click(); });
    assert.equal(ui.items().length, 0, 'choosing closes the menu');
    assert.deepEqual(ui.opened.at(-1), {
      content: { type: '@timon/missions:chat', params: { agent: 'demo.main', missionId: 'm-2', fresh: false } },
      edge: 'left',
    });
    for (const [index, edge] of [[0, 'float'], [1, 'right']] as const) {
      await ui.rightClick('Keyboard one');
      await ui.React.act(async () => { ui.items()[index]!.click(); });
      assert.equal(ui.opened.at(-1)!.edge, edge);
    }
  } finally {
    await ui.unmount();
  }
});

test('below 768 px the row holds the single "open in the workspace" button', async () => {
  const ui = await mount([mission('m-3', 'Narrow one')], true);
  try {
    await ui.rightClick('Narrow one');
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="group"] button'));
    assert.deepEqual(buttons.map((b) => b.getAttribute('aria-label')), ['Open in the workspace']);
  } finally {
    await ui.unmount();
  }
});
