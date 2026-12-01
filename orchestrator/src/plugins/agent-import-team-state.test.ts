/**
 * The team assistant's and the team pack export's rules
 * (plugins/agent-import/src/team-state.ts): the request the app sends, where
 * the team goes, the memories box, what is left to do, the digest `apply`
 * sends (fetched again, never the preview's), and the export body. Also the
 * strings the new screens name, in every locale the plugin carries.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import type { ApplyResponse, ImportPreview, PreviewAgent, TeamDocumentResponse } from '../../../plugins/agent-import/src/contract.js';

type State = typeof import('../../../plugins/agent-import/src/team-state.js');
const loaded = await import('../../../plugins/agent-import/src/team-state.js') as State & { default?: State };
const {
  ADD_TEAM_EVENT, NO_WHERE, PICK_TEAM_EVENT, addTeamRequest, requestTeamPicker, leftToDo, memoryBox, packApplyOptions, packExportBody, packIdOf, packRoles, packTarget, slugOf, unknownList, withMemories,
} = loaded.default ?? loaded;

const load = async (): Promise<TeamDocumentResponse> => ({ pluginId: 'writing-team', version: '1.0.0', sha256: 'a'.repeat(64), document: '{}' });

function agent(sourceRef: string, elements: PreviewAgent['elements'], action: PreviewAgent['action'] = 'create'): PreviewAgent {
  return { sourceRef, displayName: sourceRef, action, warnings: [], role: 'librarian', elements };
}

const preview: ImportPreview = {
  warnings: [],
  agents: [
    agent('ava', { memory: { count: 8, selected: true }, routines: { count: 1, selected: true } }),
    agent('atlas', { memory: { count: 12, selected: true }, mcp: { count: 1, selected: true } }),
    agent('nova', { memory: { count: 3, selected: true } }),
  ],
};

test('the app\'s request: a pack id and a loader, the rest optional', () => {
  assert.equal(ADD_TEAM_EVENT, 'timon:agent-import:add-team');
  const request = addTeamRequest({ plugin: 'writing-team', label: ' Writing team ', installation: 'new', load });
  assert.equal(request?.plugin, 'writing-team');
  assert.equal(request?.label, 'Writing team');
  assert.equal(request?.installation, 'new');
  assert.equal(addTeamRequest({ plugin: 'writing-team', load, installation: 2 })?.installation, 2);
  assert.equal(addTeamRequest({ plugin: 'writing-team', load, installation: 0 })?.installation, undefined);
  assert.equal(addTeamRequest({ plugin: 'Writing Team', load }), null, 'not a plugin id');
  assert.equal(addTeamRequest({ plugin: 'writing-team' }), null, 'no loader');
  assert.equal(addTeamRequest(null), null);
});

test('the app request, hostile: wrong types are dropped, extra fields never travel, a prototype is never polluted', () => {
  for (const plugin of [42, '', 'ab', 'a'.repeat(41), '../agent-import', 'writing-team\u202E', ['writing-team']]) {
    assert.equal(addTeamRequest({ plugin, load }), null, JSON.stringify(plugin));
  }
  assert.equal(addTeamRequest({ plugin: 'writing-team', load: 'not a function' }), null);
  for (const installation of ['2', 1.5, -1, 0, Number.NaN, Number.POSITIVE_INFINITY, null, { n: 1 }]) {
    assert.equal(addTeamRequest({ plugin: 'writing-team', load, installation })?.installation, undefined, String(installation));
  }
  for (const label of [42, '   ', null, { toString: () => 'x' }]) {
    assert.equal(addTeamRequest({ plugin: 'writing-team', load, label })?.label, undefined, String(label));
  }
  const hostile = JSON.parse('{"plugin":"writing-team","__proto__":{"polluted":true},"token":"t","document":"{}"}') as Record<string, unknown>;
  const request = addTeamRequest({ ...hostile, load });
  assert.deepEqual(Object.keys(request ?? {}).sort(), ['load', 'plugin'], 'only what the assistant reads');
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);
});

test('apply with a loader that fails or answers nonsense refuses before the token is spent', async () => {
  for (const answer of [null, undefined, 'text', {}]) {
    const options = await packApplyOptions({}, null, async () => answer as unknown as TeamDocumentResponse).catch(() => null);
    // No digest of 64 hex characters: the daemon's schema refuses the apply (400), the staged token stays.
    assert.ok(options === null || !/^[a-f0-9]{64}$/.test(String(options.packSha256)), JSON.stringify(answer));
  }
});

test('"Teams already installed" asks the app for its picker, and knows when no app answers', (t) => {
  // The contract the app listens to (app/src/lib/team-packs.ts): a cancelable event, cancelled by whoever answers.
  assert.equal(PICK_TEAM_EVENT, 'timon:agent-import:pick-team');
  const scope = globalThis as { window?: unknown };
  const target = new EventTarget();
  scope.window = target;
  t.after(() => { delete scope.window; });
  assert.equal(requestTeamPicker(), false, 'nobody answers: the entry falls back to the Plugins page');
  target.addEventListener(PICK_TEAM_EVENT, (event) => { assert.equal(event.cancelable, true); event.preventDefault(); });
  assert.equal(requestTeamPicker(), true);
});

test('pick-team carries nothing a listener could tamper with; two listeners both hear it, one cancel answers', (t) => {
  const scope = globalThis as { window?: unknown };
  const target = new EventTarget();
  scope.window = target;
  t.after(() => { delete scope.window; });
  const heard: Event[] = [];
  target.addEventListener(PICK_TEAM_EVENT, (event) => { heard.push(event); });
  target.addEventListener(PICK_TEAM_EVENT, (event) => { heard.push(event); event.preventDefault(); });
  assert.equal(requestTeamPicker(), true);
  assert.equal(heard.length, 2);
  assert.ok(!('detail' in heard[0]!), 'a plain Event: no detail a listener could rewrite for the next one');
});

test('where the team goes: a project, a new project (its slug from its name), a workspace', () => {
  assert.equal(packTarget(NO_WHERE), null, 'no project picked');
  assert.deepEqual(packTarget({ ...NO_WHERE, project: 'blog' }), { kind: 'project', project: 'blog' });
  assert.deepEqual(packTarget({ ...NO_WHERE, kind: 'new-project', name: ' Ñandú blog ', cwd: ' ' }), { kind: 'new-project', project: 'nandu-blog', name: 'Ñandú blog' });
  assert.deepEqual(packTarget({ ...NO_WHERE, kind: 'new-project', name: 'Blog', cwd: 'D:/blog' }), { kind: 'new-project', project: 'blog', name: 'Blog', cwd: 'D:/blog' });
  assert.equal(packTarget({ ...NO_WHERE, kind: 'new-project', name: '!!!' }), null);
  assert.equal(packTarget({ ...NO_WHERE, kind: 'workspace', workspace: '  ' }), null);
  assert.deepEqual(packTarget({ ...NO_WHERE, kind: 'workspace', workspace: 'Home' }), { kind: 'workspace', workspace: 'Home' });
  assert.equal(slugOf('a'.repeat(80)).length, 64);
});

test('the roles a team sets: as the daemon decides on a new project unless unticked, none elsewhere', async () => {
  assert.equal(packRoles({ ...NO_WHERE, kind: 'new-project', name: 'Blog' }), undefined, 'ticked by default');
  assert.deepEqual(packRoles({ ...NO_WHERE, kind: 'new-project', name: 'Blog', roles: false }), []);
  assert.deepEqual(packRoles({ ...NO_WHERE, project: 'blog' }), [], 'an existing project: never');
  assert.deepEqual(packRoles({ ...NO_WHERE, kind: 'workspace', workspace: 'Home' }), []);
  // `apply` carries the choice, and nothing when the daemon decides.
  assert.deepEqual((await packApplyOptions({}, { kind: 'project', project: 'blog' }, load, [])).roles, []);
  assert.equal('roles' in await packApplyOptions({}, { kind: 'new-project', project: 'blog' }, load, undefined), false);
});

test('the memories box counts the agents brought, and one agent may drop its own', () => {
  assert.deepEqual(memoryBox(preview, {}), { count: 23, on: true });
  // Nova left out: its entries no longer count.
  assert.deepEqual(memoryBox(preview, { nova: { sourceRef: 'nova', include: false } }), { count: 20, on: true });
  // Atlas drops its memories: the box is no longer fully on.
  assert.equal(memoryBox(preview, { atlas: { sourceRef: 'atlas', elements: { memory: false } } }).on, false);
  const off = withMemories(preview, { ava: { sourceRef: 'ava', name: 'blog-ava' } }, false);
  assert.equal(off.ava?.name, 'blog-ava', 'other choices are kept');
  assert.deepEqual(['ava', 'atlas', 'nova'].map((ref) => off[ref]?.elements?.memory), [false, false, false]);
  assert.equal(memoryBox(preview, off).on, false);
  assert.equal(memoryBox(preview, withMemories(preview, off, true)).on, true);
  assert.deepEqual(memoryBox({ warnings: [], agents: [agent('x', {})] }, {}), { count: 0, on: false });
});

test('apply sends the digest the daemon serves now, never the one of the preview', async () => {
  const previewed = 'a'.repeat(64);
  const changed = 'b'.repeat(64);
  let calls = 0;
  const served = async (): Promise<TeamDocumentResponse> => {
    calls += 1;
    return { pluginId: 'writing-team', version: '1.0.0', sha256: changed, document: '{"changed":true}' };
  };
  const options = await packApplyOptions({ source: 'pack:writing-team', packSha256: previewed }, { kind: 'project', project: 'blog' }, served);
  assert.equal(calls, 1, 'the document is fetched again');
  assert.equal(options.packSha256, changed, 'a pack changed since the preview reaches the daemon as such: 409 archive_changed');
  assert.deepEqual(options.target, { kind: 'project', project: 'blog' });
  // An update has no target: it stays on its project.
  assert.equal((await packApplyOptions({}, null, served)).target, undefined);
  // A pack that cannot be read now refuses the apply rather than sending an old digest.
  await assert.rejects(packApplyOptions({}, null, async () => { throw new Error('404'); }));
});

test('left to do: each secret once, MCP servers and routines brought switched off', () => {
  const result: ApplyResponse = {
    warnings: [],
    agents: [
      { sourceRef: 'ava', displayName: 'Ava', agent: 'writing-team.ava', status: 'created', warnings: [], secretsToProvide: ['SEARCH_API_KEY'] },
      { sourceRef: 'atlas', displayName: 'Atlas', agent: 'writing-team.atlas', status: 'created', warnings: [], secretsToProvide: ['SEARCH_API_KEY'] },
      { sourceRef: 'nova', displayName: 'Nova', agent: null, status: 'skipped', warnings: [], secretsToProvide: ['NOVA_KEY'] },
    ],
  };
  assert.deepEqual(leftToDo(result, preview, {}), [
    { kind: 'secret', name: 'SEARCH_API_KEY', agent: 'writing-team.ava' },
    { kind: 'routine', agent: 'writing-team.ava', count: 1 },
    { kind: 'mcp', agent: 'writing-team.atlas', count: 1 },
  ]);
  // A routine left out is not to turn on.
  assert.deepEqual(
    leftToDo(result, preview, { ava: { sourceRef: 'ava', elements: { routines: false } } }).filter((i) => i.kind === 'routine'),
    [],
  );
});

test('the team pack export body: a valid id from the name, a version, the agents, only the switches touched', () => {
  assert.equal(packIdOf('Writing team'), 'writing-team');
  assert.equal(packIdOf('  Åsa   d\'blog_v2 '), 'asa-d-blog-v2');
  assert.deepEqual(packExportBody(['ava', 'atlas'], ' Writing team ', '1.0.0', { memories: true }), {
    agents: ['ava', 'atlas'], pack: { id: 'writing-team', label: 'Writing team', version: '1.0.0' }, include: { memories: true },
  });
  assert.equal(packExportBody([], 'Writing team', '1.0.0', {}), null, 'no agent');
  assert.equal(packExportBody(['ava'], 'ab', '1.0.0', {}), null, 'an id under 3 characters');
  assert.equal(packExportBody(['ava'], 'Writing team', '1.0', {}), null, 'not a version');
  assert.equal(packExportBody(Array.from({ length: 101 }, (_, i) => `a${i}`), 'Writing team', '1.0.0', {}), null, 'past 100 agents');
});

test('every string the team screens name exists in every locale the plugin carries', () => {
  const read = (file: string) => readFileSync(new URL(`../../../plugins/agent-import/src/${file}`, import.meta.url), 'utf8');
  const messages = JSON.parse(read('messages.json')) as Record<string, Record<string, string>>;
  const locales = Object.keys(messages);
  assert.ok(locales.includes('en') && locales.length >= 3);
  for (const locale of locales) assert.deepEqual(Object.keys(messages[locale]!).sort(), Object.keys(messages.en!).sort(), locale);
  const keys = new Set<string>();
  for (const file of ['team-assistant.tsx', 'export-dialog.tsx']) {
    for (const m of read(file).matchAll(/\bt\(\s*'([a-zA-Z0-9_.]+)'/g)) keys.add(m[1]!);
  }
  for (const step of ['where', 'agents', 'done']) keys.add(`team.step.${step}`);
  for (const kind of ['archive', 'pack']) keys.add(`export.kind.${kind}`);
  for (const role of ['code', 'review', 'merge', 'research', 'doc', 'chore']) keys.add(`team.role.${role}`);
  assert.ok(keys.size > 40, `the scan found ${keys.size} keys`);
  for (const locale of locales) for (const key of keys) assert.ok(messages[locale]![key], `${locale}: ${key}`);
});

test('the unknown placeholders keep their ellipsis when the preview holds back others', () => {
  const names = Array.from({ length: 10 }, (_, i) => `{{x${i}}}`);
  assert.equal(unknownList({ names, more: true, warning: '' }), `${names.join(', ')}…`);
  assert.equal(unknownList({ names: ['{{a}}'], more: false, warning: '' }), '{{a}}');
});
