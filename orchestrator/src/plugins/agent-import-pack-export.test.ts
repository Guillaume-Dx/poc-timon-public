/**
 * Export as a team pack (plugins/agent-import, built `lib/index.js`): the
 * real plugin context, the daemon's body parser, a real HTTP server and a
 * real loader. Who may export, what never leaves (folders, paths, emails,
 * credential-shaped tokens, a server that runs a program), what leaves only
 * when asked, a preview that says exactly what the zip holds, and the round
 * trip: the zip passes `plugin check`, is admitted as an active team pack,
 * then staged, previewed and installed through `pack/stage`.
 */
import { createTestAccount, grantTestPermissions } from '../../tests/helpers/accounts.js';
import '../test-home.js';
import '../../tests/helpers/paid-license.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { Context } from '@deepseek-ai/cordis';
import { createPluginContext, daemonHost, type PluginContext } from './context.js';
import { readManifest } from './manifest.js';
import { PluginLoader } from './loader.js';
import { attachPluginLoader } from './runtime.js';
import { checkPluginFolder } from './preship-check.js';
import { createHttpPlugin } from '../kernel/http-service.js';
import { createBodyParser } from '../kernel/body-parser.js';
import { dbApi } from '../db.js';
import { getAgent, patchAgentConfig, readDoc, upsertAgent, writeDoc } from '../agent.js';
import { upsertMcp } from '../mcp.js';
import { upsertSkill } from '../skills.js';
import { setAgentSkills } from '../skill-attachments.js';
import { mountOfficialProviders } from '../../tests/helpers/official-providers.js';
import { setMcpHostLookupForTest } from '../mcp-url-guard.js';

const { unzipSync, strFromU8 } = createRequire(new URL('../../../plugins/agent-import/package.json', import.meta.url))('fflate') as {
  unzipSync(data: Uint8Array): Record<string, Uint8Array>;
  strFromU8(data: Uint8Array): string;
};

await mountOfficialProviders();
setMcpHostLookupForTest(async () => [{ address: '93.184.215.14', family: 4 }]);
test.after(() => { setMcpHostLookupForTest(null); });

const pkg = (await import('../../../plugins/agent-import/package.json', { with: { type: 'json' } })).default as { timon: unknown };
const lib = await import('../../../plugins/agent-import/lib/index.js') as { apply(ctx: PluginContext): void };

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });

type Answer = { status: number; body: Record<string, unknown>; bytes: Buffer; type: string };

type Loaded = {
  call: (route: string, user: string | null, body: unknown, type?: string) => Promise<Answer>;
  admit: (files: Record<string, Uint8Array>, name: string) => Promise<string>;
  /** A declared setting of the agent import, as Settings would store it. */
  setting: (key: string, value: boolean) => void;
};

async function loaded(): Promise<Loaded> {
  const root = new Context();
  const app = express();
  app.use((req, _res, next) => {
    const user = dbApi.getUserById(String(req.headers['x-test-user'] ?? ''));
    if (user) req.auth = { kind: 'session', user, isSuperadmin: user.is_superadmin };
    next();
  });
  app.use(createBodyParser());
  await root.plugin(createHttpPlugin(app));
  const dir = mkdtempSync(join(tmpdir(), 'timon-pack-export-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'timon-plugins', private: true, dependencies: {} }));
  const loader = new PluginLoader(root, { dir, host: daemonHost(root), plugins: () => ({}), allowUnsigned: () => true });
  attachPluginLoader(app, loader);
  await loader.update();

  let inner!: Context;
  await root.plugin({ name: 'holder', apply(ctx: Context) { inner = ctx; } });
  const manifest = readManifest(pkg);
  assert.ok(manifest.ok, manifest.ok ? '' : manifest.message);
  lib.apply(createPluginContext(inner, { manifest: manifest.manifest, version: '0.1.0' }, daemonHost(root)));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  cleanup.push(async () => {
    await loader.dispose();
    await new Promise((resolve) => server.close(resolve));
    await root.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/plugins/agent-import`;
  const call = async (route: string, user: string | null, body: unknown, type = 'application/json'): Promise<Answer> => {
    const headers: Record<string, string> = { 'content-type': type };
    if (user) headers['x-test-user'] = user;
    const res = await fetch(`${base}/${route}`, { method: 'POST', headers, body: body instanceof Uint8Array ? body : JSON.stringify(body) });
    const bytes = Buffer.from(await res.arrayBuffer());
    const kind = res.headers.get('content-type') ?? '';
    return { status: res.status, type: kind, bytes, body: kind.startsWith('application/json') && bytes.length ? JSON.parse(bytes.toString('utf8')) as Record<string, unknown> : {} };
  };
  /** The pack's files as an installed package of this loader; its folder. */
  const admit = async (files: Record<string, Uint8Array>, name: string): Promise<string> => {
    const packDir = join(dir, 'node_modules', name);
    mkdirSync(packDir, { recursive: true });
    for (const [file, data] of Object.entries(files)) writeFileSync(join(packDir, file), data);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'timon-plugins', private: true, dependencies: { [name]: 'file:pack' } }));
    await loader.update();
    return packDir;
  };
  const host = daemonHost(root);
  const setting = (key: string, value: boolean): void => { host.kv.set('agent-import', `@settings/${key}`, JSON.stringify(value)); };
  cleanup.push(() => { for (const key of ['importMemoriesByDefault', 'exportMemoriesByDefault']) host.kv.del('agent-import', `@settings/${key}`); });
  return { call, admit, setting };
}

function account(permissions: string[]): string {
  const id = randomUUID();
  createTestAccount(dbApi, { id, email: `pack-export-${id}@example.test`, name: 'Ada', passwordHash: 'unused', status: 'active' });
  grantTestPermissions(dbApi, id, ['plugin:agent-import', ...permissions]);
  return id;
}

let seq = 0;
const LEAKS = ['C:\\Users\\ada', '/home/ada', 'ada.lovelace@gmail.com', 'sk-abcdefghijklmnop123456', 'HEADER-SECRET', 'ENV-SECRET', 'QUERY-SECRET'];

/** An agent with private things in every place a pack could carry them. */
function privateAgent(owner: string): { name: string; team: string } {
  const name = `pk-${++seq}`;
  const cwd = mkdtempSync(join(tmpdir(), 'timon-pack-cwd-'));
  upsertAgent({
    name,
    system_prompt: `You are ${name}. Work in C:\\Users\\ada\\repo and /home/ada/notes. Write to ada.lovelace@gmail.com. Key sk-abcdefghijklmnop123456. Docs at https://docs.example.com/var/guide.`,
    config: { role: 'coder', backend: 'claude', model: 'opus', cwd, mcp_servers: [`${name}-web`, `${name}-local`] },
  });
  writeDoc(name, 'SOUL.md', `# ${name}\n\nI keep notes in /Users/ada/Desktop.`);
  writeDoc(name, 'USER.md', 'The owner likes tea.');
  upsertMcp({ id: `${name}-web`, name: 'Web search', transport: { type: 'http', url: 'https://mcp.example.com/sse?api_key=QUERY-SECRET', headers: { Authorization: 'Bearer HEADER-SECRET' } } });
  upsertMcp({ id: `${name}-local`, name: 'Local tool', transport: { type: 'stdio', command: 'tool', args: ['--now'], env: { TOOL_KEY: 'ENV-SECRET' } } });
  dbApi.insertRule({ scope: 'agent', agent: name, kind: 'preference', text: `${name} answers in short sentences.` });
  const team = dbApi.createTeam(`tm-${name}`, `Team ${name}`, { color: '#abcdef', ownerUserId: owner });
  patchAgentConfig(name, { team: team.id });
  return { name, team: team.id };
}

const PACK = (id: string) => ({ id, label: 'Writing team', description: 'An editor and a writer.', author: 'Acme' });

test('export/pack and its preview: anonymous 401, an account that may not read agents 403, an invalid body 400', async () => {
  const { call } = await loaded();
  const body = { all: true, pack: PACK('team-auth') };
  for (const route of ['export/pack', 'export/pack/preview']) {
    assert.equal((await call(route, null, body)).status, 401, route);
    const refused = await call(route, account(['skills:manage']), body);
    assert.equal(refused.status, 403, route);
    assert.equal(refused.type.startsWith('application/zip'), false);
  }
  const reader = account(['agents:read']);
  const { name } = privateAgent(reader);
  for (const bad of [
    { pack: PACK('team-auth') },
    { agents: [name], all: true, pack: PACK('team-auth') },
    { agents: [name] },
    { agents: [name], pack: { ...PACK('team-auth'), id: 'No Spaces' } },
    { agents: [name], pack: { ...PACK('team-auth'), version: 'one' } },
    { agents: [name], pack: PACK('team-auth'), include: { history: true } },
  ]) {
    assert.equal((await call('export/pack/preview', reader, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await call('export/pack/preview', reader, { team: 'no-such-team', pack: PACK('team-auth') })).status, 404);
});

test('a pack carries no folder, path, email or token, and only what the user ticks; the preview is the zip', async () => {
  const { call } = await loaded();
  const reader = account(['agents:read']);
  const { name, team } = privateAgent(reader);
  const body = { team, pack: PACK('team-private') };

  const preview = await call('export/pack/preview', reader, body);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const p = preview.body as {
    files: string[]; include: Record<string, boolean>; fileName: string; pack: Record<string, unknown>;
    agents: Array<{ name: string; carries: Record<string, unknown>; leftOut: Record<string, unknown> }>; scrubbed: Record<string, number>;
  };
  assert.deepEqual(p.files, ['package.json', 'README.md', 'team.json']);
  assert.deepEqual(p.include, { memories: false, identityDocs: false, secretNames: false, roles: true, pipelines: true });
  assert.equal(p.pack.signed, false);
  assert.equal(p.fileName, 'team-private-1.0.0.zip');
  assert.deepEqual(p.agents.map((a) => a.name), [name], 'the team, and only it');
  assert.deepEqual(p.agents[0]!.leftOut, { workingFolder: true, docs: ['USER.md'], memories: 1, secretNames: 2, localServers: ['Local tool'] });
  assert.equal(p.agents[0]!.carries.memories, 0);
  assert.deepEqual(p.agents[0]!.carries.docs, ['SOUL.md']);
  assert.deepEqual(p.agents[0]!.carries.mcpServers, ['Web search']);
  assert.deepEqual(p.agents[0]!.carries.secretNames, []);
  assert.deepEqual(p.scrubbed, { paths: 3, emails: 1, tokens: 1 });

  const res = await call('export/pack', reader, body);
  assert.equal(res.status, 200, res.bytes.toString('utf8').slice(0, 300));
  assert.equal(res.type, 'application/zip');
  const files = unzipSync(new Uint8Array(res.bytes));
  assert.deepEqual(Object.keys(files), p.files, 'the preview named every entry');
  const text = Object.values(files).map((f) => strFromU8(f)).join('\n');
  for (const leak of LEAKS) assert.ok(!text.includes(leak) && !text.includes(leak.replace(/\\/g, '\\\\')), `${leak} never leaves`);
  assert.ok(!text.includes('likes tea'), 'USER.md stays');
  assert.ok(text.includes('https://docs.example.com/var/guide'), 'an address is not a path');

  const document = JSON.parse(strFromU8(files['team.json']!)) as { agents: Array<Record<string, unknown>> };
  const agent = document.agents[0]!;
  assert.deepEqual(agent.hints, { backend: 'claude', model: 'opus', role: 'coder' }, 'no folder, project or main seat');
  assert.match(String(agent.instructions), /Work in <path> and <path>\. Write to <email>\. Key <redacted>\./);
  assert.equal(agent.memories, undefined);
  assert.deepEqual(agent.mcpServers, [{ name: 'Web search', transport: 'http', url: 'https://mcp.example.com/sse' }]);
  const manifest = JSON.parse(strFromU8(files['package.json']!)) as { timon: Record<string, unknown>; files: string[] };
  assert.deepEqual(manifest.timon, {
    id: 'team-private', apiVersion: 21, kind: 'team', label: 'Writing team', description: 'An editor and a writer.', author: 'Acme',
    permissions: [], team: { manifest: 'team.json' }, license: { required: false },
  });
  assert.deepEqual(manifest.files, ['team.json', 'README.md']);
  assert.match(strFromU8(files['README.md']!), /This pack is unsigned/);

  // Ticked: memories, USER.md and the secret names travel; folders and paths still do not.
  const all = await call('export/pack/preview', reader, { ...body, include: { memories: true, identityDocs: true, secretNames: true } });
  const a = (all.body as typeof p).agents[0]!;
  assert.equal(a.carries.memories, 1);
  assert.deepEqual(a.carries.docs, ['SOUL.md', 'USER.md']);
  assert.deepEqual(a.carries.secretNames, ['Authorization', 'api_key']);
  assert.deepEqual(a.leftOut, { workingFolder: true, docs: [], memories: 0, secretNames: 0, localServers: ['Local tool'] });
});

test('a pack carries no email or token in a name, a server label or a skill id, and no id of this machine in its refs', async () => {
  const { call } = await loaded();
  const reader = account(['agents:read']);
  const name = `pk-${++seq}.sk-abcdefghijklmnop123456`;
  upsertAgent({ name, system_prompt: 'Help.', config: { role: 'coder', mcp_servers: [`pk-${seq}-labelled`] } });
  upsertMcp({ id: `pk-${seq}-labelled`, name: 'Search of ada.lovelace@gmail.com', transport: { type: 'http', url: 'https://mcp.example.com/sse' } });
  const tokenSkill = `ghp_packskill${seq}abcdefghijkl`;
  upsertSkill(tokenSkill, '---\nname: x\ndescription: x\n---\nDo.');
  upsertSkill(`plain-skill-${seq}`, '---\nname: y\ndescription: y\n---\nDo.');
  setAgentSkills(name, [tokenSkill, `plain-skill-${seq}`], { prune: true });

  const exported = async (id: string): Promise<{ text: string; agent: Record<string, unknown> }> => {
    const res = await call('export/pack', reader, { agents: [name], pack: PACK(id) });
    assert.equal(res.status, 200, res.bytes.toString('utf8').slice(0, 300));
    const files = unzipSync(new Uint8Array(res.bytes));
    const document = JSON.parse(strFromU8(files['team.json']!)) as { agents: Array<Record<string, unknown>> };
    return { text: Object.values(files).map((f) => strFromU8(f)).join('\n'), agent: document.agents[0]! };
  };
  const { text, agent } = await exported('team-names');
  for (const leak of ['sk-abcdefghijklmnop123456', 'ada.lovelace@gmail.com', tokenSkill]) assert.ok(!text.includes(leak), `${leak} never leaves`);
  assert.equal(agent.displayName, `pk-${seq}.<redacted>`);
  assert.deepEqual(agent.mcpServers, [{ name: 'Search of <email>', transport: 'http', url: 'https://mcp.example.com/sse' }]);
  assert.deepEqual((agent.skills as Array<{ id: string }>).map((sk) => sk.id), [`plain-skill-${seq}`]);

  // The ref is the pack's: no instance or agent id of this machine, the same at the next export, another in another pack.
  const plain = await call('export', reader, { agents: [name] });
  const local = (JSON.parse(strFromU8(unzipSync(new Uint8Array(plain.bytes))['timon-agent-import.json']!)) as { agents: Array<{ sourceRef: string }> }).agents[0]!.sourceRef;
  const [, instance, , agentId] = local.split(':');
  assert.match(String(agent.sourceRef), /^pack:team-names:[0-9a-f]{32}$/);
  for (const id of [instance!, agentId!]) assert.ok(!text.includes(id), 'no id of this machine');
  assert.equal((await exported('team-names')).agent.sourceRef, agent.sourceRef, 'an update of the pack finds the same agent');
  assert.notEqual((await exported('team-other')).agent.sourceRef, agent.sourceRef, 'two packs are not linked');
});

test('round trip: the exported pack passes plugin check, is admitted, then staged, previewed and installed', async () => {
  const { call, admit } = await loaded();
  const owner = account(['agents:read', 'agents:manage', 'projects:manage', 'mcp:manage', 'skills:manage', 'triggers:manage', 'kanban:write', 'plugin:team-trip']);
  const { name } = privateAgent(owner);
  const res = await call('export/pack', owner, { agents: [name], pack: PACK('team-trip') });
  assert.equal(res.status, 200);
  const files = unzipSync(new Uint8Array(res.bytes));

  const dir = await admit(files, 'team-trip');
  const report = await checkPluginFolder(dir, { pack: async () => ({ files: Object.keys(files) }) });
  assert.equal(report.ok, true, JSON.stringify(report.findings));
  assert.equal(report.signature, 'unsigned');

  const document = strFromU8(files['team.json']!);
  const staged = await call('pack/stage', owner, { plugin: 'team-trip', document });
  assert.equal(staged.status, 201, JSON.stringify(staged.body));
  const token = staged.body.token as string;
  const preview = await call('preview', owner, { token, options: { target: { kind: 'new-project', project: 'team-trip-a' } } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const sha = createHash('sha256').update(document).digest('hex');
  assert.equal((preview.body.pack as { sha256: string }).sha256, sha);

  const applied = await call('apply', owner, { token, options: { target: { kind: 'new-project', project: 'team-trip-a' }, packSha256: sha } });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  const created = (applied.body.agents as Array<{ agent: string; status: string }>)[0]!;
  assert.equal(created.status, 'created');
  const agent = getAgent(created.agent);
  assert.ok(agent);
  assert.equal(agent.project, 'team-trip-a');
  assert.match(readDoc(created.agent, 'SOUL.md') ?? '', /I keep notes in <path>\./);
  assert.equal(readDoc(created.agent, 'USER.md'), null, 'not in the pack, not installed');
});

test('memories travel as the settings say, and a choice of the request or the preview wins', async () => {
  const { call, setting } = await loaded();
  const owner = account(['agents:read', 'agents:manage']);
  const { name } = privateAgent(owner);
  const body = { agents: [name], pack: PACK('team-memories') };
  type Preview = { include: { memories: boolean }; agents: Array<{ carries: { memories: number } }> };

  setting('exportMemoriesByDefault', true);
  const on = (await call('export/pack/preview', owner, body)).body as Preview;
  assert.equal(on.include.memories, true);
  assert.equal(on.agents[0]!.carries.memories, 1);
  const off = (await call('export/pack/preview', owner, { ...body, include: { memories: false } })).body as Preview;
  assert.equal(off.agents[0]!.carries.memories, 0, 'the request wins over the setting');

  // The import: the memories box follows importMemoriesByDefault until the user touches it.
  const archive = (await call('export', owner, { agents: [name] })).bytes;
  const memoryBox = async (options?: unknown): Promise<{ count: number; selected: boolean }> => {
    const staged = await call('stage', owner, new Uint8Array(archive), 'application/zip');
    assert.equal(staged.status, 201, JSON.stringify(staged.body));
    const preview = await call('preview', owner, { token: staged.body.token, ...(options ? { options } : {}) });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    await call('discard', owner, { token: staged.body.token });
    return (preview.body.preview as { agents: Array<{ elements: { memory: { count: number; selected: boolean } } }> }).agents[0]!.elements.memory;
  };
  assert.deepEqual(await memoryBox(), { count: 1, selected: true }, 'on out of the box');
  setting('importMemoriesByDefault', false);
  assert.deepEqual(await memoryBox(), { count: 1, selected: false });
  const sourceRef = (JSON.parse(strFromU8(unzipSync(new Uint8Array(archive))['timon-agent-import.json']!)) as { agents: Array<{ sourceRef: string }> }).agents[0]!.sourceRef;
  assert.deepEqual(await memoryBox({ agents: [{ sourceRef, elements: { memory: true } }] }), { count: 1, selected: true }, 'the box of the agent wins');
});

test('hostile local data: every box on, nothing private leaves in any text, and the zip re-imports cleanly', async () => {
  const { call, admit } = await loaded();
  const owner = account(['agents:read', 'agents:manage', 'projects:manage', 'mcp:manage', 'skills:manage', 'triggers:manage', 'kanban:write', 'plugin:team-hostile']);
  const name = `hx-${++seq}`;
  // Each one a private thing of this machine or person, in a form the first zoo did not try.
  const leaks: Record<string, string> = {
    'file URL of a Unix home': 'file:///home/ada/notes.txt',
    'file URL of a Windows home': 'file:///C:/Users/ada/notes.txt',
    'Windows home with a space, last in the path': 'C:\\Users\\Ada Lovelace',
    'UNC share': '\\\\fileserver\\share\\ada',
    'long Windows path': '\\\\?\\C:\\Users\\ada\\deep',
    'home shortcut': '~/secrets/ada.txt',
    'home of a named user': '~ada/notes',
    'home variable': '%USERPROFILE%\\Documents\\ada',
    'macOS home': '/Users/ada/Library/notes',
    'JWT bearer': 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZGEifQ.c2lnbmF0dXJlc2lnbmF0dXJl',
    'Google API key': 'AIzaSyA1234567890abcdefghijklmnopqrstu',
    'email with an accented local part': 'adélaïde@example.org', // french-ok: an accented address is the case under test
  };
  const all = Object.values(leaks).join(' and ');
  upsertAgent({
    name,
    system_prompt: `Notes: ${all}. It takes ~half the time.`,
    config: { role: 'coder', backend: 'llamacpp', model: 'C:\\Users\\ada\\models\\llama.gguf', mcp_servers: [`${name}-web`] },
  });
  writeDoc(name, 'SOUL.md', `# Soul\n${all}`);
  writeDoc(name, 'USER.md', `Owner: ${all}`);
  upsertMcp({ id: `${name}-web`, name: 'Web', transport: { type: 'http', url: 'https://mcp.example.com/u/ada.lovelace@gmail.com/sse' } });
  dbApi.insertRule({ scope: 'agent', agent: name, kind: 'preference', text: `Remember ${all}` });
  upsertSkill(`hx-skill-${seq}`, `---\nname: hx\ndescription: x\n---\n${all}`);
  setAgentSkills(name, [`hx-skill-${seq}`], { prune: true });
  const team = dbApi.createTeam(`tm-${name}`, 'Team of ada.lovelace@gmail.com', { color: '#abcdef', ownerUserId: owner });
  patchAgentConfig(name, { team: team.id });

  const res = await call('export/pack', owner, { team: team.id, pack: PACK('team-hostile'), include: { memories: true, identityDocs: true, secretNames: true } });
  assert.equal(res.status, 200, res.bytes.toString('utf8').slice(0, 300));
  const files = unzipSync(new Uint8Array(res.bytes));
  const text = Object.values(files).map((f) => strFromU8(f)).join('\n');
  const escaped = (s: string): string => JSON.stringify(s).slice(1, -1);
  const secrets = { ...leaks, 'email in an MCP address': 'ada.lovelace@gmail.com', 'model path': 'C:\\Users\\ada\\models', 'last name in a home path': 'Lovelace' };
  const left = Object.entries(secrets).filter(([, leak]) => text.includes(leak) || text.includes(escaped(leak))).map(([what]) => what);
  assert.deepEqual(left, [], 'private data in the shared zip');
  assert.ok(text.includes('It takes ~half the time.'), 'a tilde before a plain word is English, not a home');

  // Whatever it holds, the zip installs: admitted, staged, previewed.
  await admit(files, 'team-hostile');
  const staged = await call('pack/stage', owner, { plugin: 'team-hostile', document: strFromU8(files['team.json']!) });
  assert.equal(staged.status, 201, JSON.stringify(staged.body));
  const preview = await call('preview', owner, { token: staged.body.token, options: { target: { kind: 'new-project', project: `hx-${seq}` } } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
});

test('memories off: no memory text leaves, whatever it holds; on: it leaves scrubbed', async () => {
  const { call } = await loaded();
  const owner = account(['agents:read']);
  const { name } = privateAgent(owner);
  dbApi.insertRule({ scope: 'agent', agent: name, kind: 'decision', text: 'Private decision about C:\\Users\\ada\\vault and ada.lovelace@gmail.com.' });
  const zip = async (memories: boolean): Promise<string> => {
    const res = await call('export/pack', owner, { agents: [name], pack: PACK('team-mem'), include: { memories } });
    assert.equal(res.status, 200);
    return Object.values(unzipSync(new Uint8Array(res.bytes))).map((f) => strFromU8(f)).join('\n');
  };
  const off = await zip(false);
  assert.ok(!off.includes('Private decision') && !off.includes('short sentences'), 'no memory text');
  const on = await zip(true);
  assert.match(on, /Private decision about <path> and <email>\./);
});

test('the repository template (examples/plugin-team), its own package: admitted, installed, exported as a pack, installed again the same', async () => {
  const { call, admit } = await loaded();
  const owner = account(['agents:read', 'agents:manage', 'projects:manage', 'mcp:manage', 'skills:manage', 'triggers:manage', 'kanban:write', 'plugin:example-team', 'plugin:example-again']);
  const example = new URL('../../../examples/plugin-team/', import.meta.url);
  const read = (file: string): Uint8Array => new Uint8Array(readFileSync(new URL(file, example)));
  const files = { 'package.json': read('package.json'), 'team.json': read('team.json'), 'README.md': read('README.md') };
  const manifest = readManifest(JSON.parse(strFromU8(files['package.json'])));
  assert.ok(manifest.ok, manifest.ok ? '' : manifest.message);
  await admit(files, 'example-team');

  type Agent = { displayName: string; role?: string | null; elements?: Record<string, { count: number }> };
  const installPack = async (plugin: string, document: string, project: string) => {
    const staged = await call('pack/stage', owner, { plugin, document });
    assert.equal(staged.status, 201, JSON.stringify(staged.body));
    const target = { kind: 'new-project', project };
    const preview = await call('preview', owner, { token: staged.body.token, options: { target } });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const sha = createHash('sha256').update(document).digest('hex');
    const applied = await call('apply', owner, { token: staged.body.token, options: { target, packSha256: sha } });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    // MCP servers are left out of the comparison: a pack declares them and never attaches them, so an export cannot see them.
    const shown = (preview.body.preview as { agents: Agent[] }).agents.map((a) => ({
      displayName: a.displayName, role: a.role ?? null,
      counts: Object.fromEntries(Object.entries(a.elements ?? {}).filter(([k]) => k !== 'mcp').map(([k, v]) => [k, v.count])),
    }));
    return { shown, created: (applied.body.agents as Array<{ agent: string }>).map((a) => a.agent) };
  };
  const first = await installPack('example-team', strFromU8(files['team.json']), `ex-a-${++seq}`);
  assert.equal(first.created.length, 3);

  const res = await call('export/pack', owner, { agents: first.created, pack: { id: 'example-again', label: 'Writing team', version: '1.0.0' } });
  assert.equal(res.status, 200, res.bytes.toString('utf8').slice(0, 300));
  const exported = unzipSync(new Uint8Array(res.bytes));
  await admit(exported, 'example-again');
  const again = await installPack('example-again', strFromU8(exported['team.json']!), `ex-b-${seq}`);
  assert.deepEqual(again.shown, first.shown, 'the same names, roles, skills and routines as the template');
});
