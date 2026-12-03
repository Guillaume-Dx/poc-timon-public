/**
 * `openChat` (`@timon/ui`, client API 22): a plugin widget on the cockpit opens
 * a mission in the agent-chat card stacked beside it, in place.
 *
 * The pure parts (which card, the avatar added, the tab brought forward) are
 * tested on their own; then the whole path, with a fake widget host and the
 * real card mounted only once its tab is in front, as a stack paints it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { announceWidgetHost, type WidgetHostReach } from '@/components/widget-host/widget-reach';
import { dockWidget, mergeLayout, selectWidgetTab, type WidgetConstraints } from '@/components/widget-host/widget-layout';
import {
  AGENT_CHAT_CARD_PREFIX,
  chooseChatCard,
  openChat,
  resetChatRequestsForTests,
  takeChatRequest,
  withSubAgent,
} from '@/plugins-client/agent-chat/open-chat';
import {
  currentInstances,
  resetInstancesForTests,
  saveInstance,
  subscribeInstances,
  type AgentChatInstance,
} from '@/plugins-client/agent-chat/instances';

const card = (id: string, agent: string, subAgents: string[] = []): AgentChatInstance => ({
  id, agent, title: '', avatar: '', zone: '', subAgents: subAgents.map((name) => ({ agent: name })),
});
const placed = (id: string) => `${AGENT_CHAT_CARD_PREFIX}${id}`;

// The store saves through `fetch`: answered, never sent.
Object.defineProperty(globalThis, 'fetch', {
  value: async () => ({ ok: true, status: 200, json: async () => ({ agents: [] }) }),
  configurable: true,
  writable: true,
});

test('the card is the first on screen that holds the agent, in its own spelling', () => {
  const instances = [card('a', 'alice.main'), card('b', 'bob', ['Ziggy']), card('c', 'ziggy')];
  const choice = chooseChatCard(instances, ['plugin:@timon/mission-tags:main', placed('a'), placed('b'), placed('c')], 'ziggy');
  assert.equal(choice?.instance.id, 'b');
  assert.equal(choice?.agent, 'Ziggy');
  assert.equal(choice?.added, false);
});

test('a card that is not on screen, or the creation card, is never chosen', () => {
  const instances = [card('a', 'alice.main'), card('hidden', 'ziggy')];
  const choice = chooseChatCard(instances, [placed('new'), placed('a')], 'ziggy');
  assert.equal(choice?.instance.id, 'a');
  assert.equal(choice?.added, true);
  assert.equal(chooseChatCard(instances, [placed('new'), 'plugin:@timon/mission-tags:main'], 'ziggy'), null);
  assert.equal(chooseChatCard([], [placed('a')], 'ziggy'), null);
});

test('an agent no card holds joins the first card as its last avatar, as the "+" adds it', () => {
  const choice = chooseChatCard([card('a', 'alice.main', ['alice.coder']), card('b', 'bob')], [placed('a'), placed('b')], 'Vigie');
  assert.ok(choice?.added);
  assert.deepEqual(choice.instance.subAgents, [{ agent: 'alice.coder' }, { agent: 'Vigie' }]);
  assert.deepEqual(withSubAgent(card('a', 'alice.main'), 'Vigie').subAgents, [{ agent: 'Vigie' }]);
});

test('bringing the card forward selects its tab in its own stack and moves nothing else', () => {
  const constraints: WidgetConstraints[] = ['tags', 'chat', 'tasks'].map((id, defaultRank) => ({
    id, defaultZone: 'centre', defaultRank, defaultHeight: 300, minHeight: 100,
  }));
  const before = dockWidget(mergeLayout(null, constraints), 'tags', 'chat');
  assert.equal(before.find((w) => w.id === 'tags')?.activeTab, true);
  const after = selectWidgetTab(before, 'chat');
  assert.equal(after.find((w) => w.id === 'chat')?.activeTab, true);
  assert.equal(after.find((w) => w.id === 'tags')?.activeTab, false);
  const strip = (l: typeof before) => l.map(({ activeTab: _activeTab, ...rest }) => rest);
  assert.deepEqual(strip(after), strip(before));
});

test('openChat refuses at once without a host, a card or a valid target', async () => {
  resetInstancesForTests();
  resetChatRequestsForTests();
  await saveInstance(card('a', 'alice.main'));
  assert.equal(openChat({ agent: 'alice.main' }), false, 'no widget host');
  const fronted: string[] = [];
  const dispose = announceWidgetHost({ shown: () => [placed('a')], bringToFront: (id) => fronted.push(id) });
  try {
    for (const target of [{ agent: '' }, { agent: '../etc' }, { agent: 42 }, {}, null, { agent: 'alice.main', missionId: 7 }]) {
      assert.equal(openChat(target as never), false, JSON.stringify(target));
    }
    assert.deepEqual(fronted, []);
    assert.equal(takeChatRequest('a'), null);
  } finally {
    dispose();
  }
  const empty = announceWidgetHost({ shown: () => ['plugin:@timon/mission-tags:main'], bringToFront: () => {} });
  try {
    assert.equal(openChat({ agent: 'alice.main' }), false, 'no agent-chat card on screen');
  } finally {
    empty();
  }
});

test('openChat brings the card forward, adds the agent for good, and leaves the request for the card once', async () => {
  resetInstancesForTests();
  resetChatRequestsForTests();
  await saveInstance(card('a', 'alice.main'));
  const fronted: string[] = [];
  const dispose = announceWidgetHost({ shown: () => [placed('a')], bringToFront: (id) => fronted.push(id) });
  try {
    assert.equal(openChat({ agent: 'Vigie', missionId: ' m-1 ' }), true);
    assert.deepEqual(fronted, [placed('a')]);
    assert.deepEqual(currentInstances()[0]?.subAgents, [{ agent: 'Vigie' }]);
    const request = takeChatRequest('a');
    assert.equal(request?.agent, 'Vigie');
    assert.equal(request?.missionId, 'm-1');
    assert.equal(takeChatRequest('a'), null, 'taken once');
    assert.equal(openChat({ agent: 'vigie', missionId: null }), true);
    assert.equal(currentInstances()[0]?.subAgents.length, 1, 'never added twice');
    assert.equal(takeChatRequest('b'), null, 'another card does not take it');
    assert.equal(takeChatRequest('a')?.missionId, null);
  } finally {
    dispose();
  }
});

// The real card ─────────────────────────────────────────────────────────

type ChatProps = { forcedAgent?: string; forcedMission?: string };

async function mountStack(id: string) {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const install = (key: string, value: unknown) => {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent'] as const) {
    install(key, (dom.window as unknown as Record<string, unknown>)[key]);
  }
  install('IS_REACT_ACT_ENVIRONMENT', true);
  const React = await import('react');
  install('React', React);

  // Each mount of the chat, with the props it mounted on: `forcedMission`
  // is only read at mount, so a new conversation must be a new mount.
  // Through a global: the card module, cached, keeps the first test's stub.
  const mounts: ChatProps[] = [];
  install('__openChatMounts', mounts);
  function Chat(props: ChatProps) {
    React.useEffect(() => { (globalThis as unknown as { __openChatMounts: ChatProps[] }).__openChatMounts.push(props); }, []);
    return React.createElement('div', { 'data-testid': 'chat', 'data-agent': props.forcedAgent ?? '' });
  }
  const req = createRequire(import.meta.url);
  const replace = (specifier: string, exports: Record<string, unknown>) => {
    const filename = req.resolve(specifier);
    req.cache[filename] = { id: filename, filename, loaded: true, exports, children: [], paths: [] } as never;
  };
  replace('@/app/chat/chat-client', { ChatClient: Chat });
  replace('next/dynamic', { __esModule: true, default: () => Chat });

  const { createRoot } = await import('react-dom/client');
  const { AgentChatCard } = await import('../plugins-client/agent-chat/agent-chat-card');

  // The card reads its instance from the store, as `agent-chat.tsx` mounts it,
  // and is painted only while its tab is in front, as a stack paints it.
  let front = false;
  let rerender = () => {};
  function Stack() {
    const [, tick] = React.useReducer((n: number) => n + 1, 0);
    rerender = () => tick();
    const instance = React.useSyncExternalStore(subscribeInstances, currentInstances).find((i) => i.id === id);
    if (!front || !instance) return React.createElement('div', { 'data-testid': 'tags' });
    return React.createElement(AgentChatCard, {
      instance,
      onSave: (next: AgentChatInstance) => { void saveInstance(next); },
      onDelete: () => {},
    } as never);
  }
  const root = createRoot(document.getElementById('root')!);
  await React.act(async () => { root.render(React.createElement(Stack)); });

  const reach: WidgetHostReach = {
    shown: () => [placed(id)],
    bringToFront: () => { front = true; rerender(); },
  };
  const disposeHost = announceWidgetHost(reach);
  const open = async (target: { agent: string; missionId?: string | null }) => {
    let taken = false;
    await React.act(async () => { taken = openChat(target); });
    return taken;
  };
  const shortcuts = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="group"] button'));
  const click = async (button: HTMLButtonElement) => { await React.act(async () => { button.click(); }); };
  const chatAgent = () => document.querySelector('[data-testid="chat"]')?.getAttribute('data-agent');
  const unmount = async () => {
    disposeHost();
    await React.act(async () => { root.unmount(); });
    dom.window.close();
  };
  return { mounts, open, shortcuts, click, chatAgent, unmount };
}

test('a card behind its tab comes forward on the mission, switches on a second call, and an avatar click goes back', async () => {
  resetInstancesForTests();
  resetChatRequestsForTests();
  await saveInstance(card('main', 'Ziggy', ['alice.coder']));
  const stack = await mountStack('main');
  try {
    assert.equal(stack.chatAgent(), undefined, 'the tab is behind: the card is not mounted');

    assert.equal(await stack.open({ agent: 'Ziggy', missionId: 'm-1' }), true);
    assert.equal(stack.chatAgent(), 'Ziggy');
    assert.deepEqual(stack.mounts.map((m) => m.forcedMission), ['m-1'], 'mounted straight on the mission');

    assert.equal(await stack.open({ agent: 'Ziggy', missionId: 'm-2' }), true);
    assert.deepEqual(stack.mounts.map((m) => m.forcedMission), ['m-1', 'm-2'], 'same agent, new conversation');

    assert.equal(await stack.open({ agent: 'alice.coder', missionId: 'm-3' }), true);
    assert.equal(stack.chatAgent(), 'alice.coder');
    assert.deepEqual(stack.shortcuts().map((b) => b.getAttribute('aria-pressed')), ['false', 'true']);

    await stack.click(stack.shortcuts()[0]!);
    assert.equal(stack.chatAgent(), 'Ziggy');
    assert.equal(stack.mounts.at(-1)?.forcedMission, undefined, 'a manual click shows the usual conversation');
  } finally {
    await stack.unmount();
  }
});

test('an agent the card does not hold gets an avatar there, kept in the store, and is selected', async () => {
  resetInstancesForTests();
  resetChatRequestsForTests();
  await saveInstance(card('main', 'Ziggy'));
  const stack = await mountStack('main');
  try {
    assert.equal(await stack.open({ agent: 'Vigie', missionId: 'm-9' }), true);
    assert.deepEqual(currentInstances()[0]?.subAgents, [{ agent: 'Vigie' }]);
    assert.equal(stack.shortcuts().length, 2);
    assert.equal(stack.chatAgent(), 'Vigie');
    assert.equal(stack.mounts.at(-1)?.forcedMission, 'm-9');
  } finally {
    await stack.unmount();
  }
});
