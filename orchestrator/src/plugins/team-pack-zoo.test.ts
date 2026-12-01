/**
 * A zoo of fake team packs, held to admission (`readManifest`,
 * `discoverPlugins`, the loader) and to the install sheet (`install-sources`):
 * a perfect pack, a combined one, packs that hide code, paths that lead out
 * of the package, and documents built to break the reader. Each pack is
 * written in a temporary folder by `writePack`; the install side of the same
 * packs is `agent-import-pack-zoo.test.ts`.
 */
import '../test-home.js';
import '../../tests/helpers/paid-license.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';

const { discoverPlugins, PluginLoader, TEAM_DOCUMENT_MAX_BYTES } = await import('./loader.js');
const { readManifest } = await import('./manifest.js');
const { PluginInstallSources } = await import('./install-sources.js');
const { daemonHost } = await import('./context.js');

const WORK = mkdtempSync(join(tmpdir(), 'timon-team-zoo-'));
test.after(() => rmSync(WORK, { recursive: true, force: true }));
let serial = 0;

/** A 1×1 PNG. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** The perfect pure pack: three agents in a team, skills, an http MCP server, routines, avatars. */
const PERFECT = {
  format: 'timon-agent-import',
  version: 1,
  source: { app: 'acme' },
  agents: [
    {
      key: 'editor', displayName: 'Editor', title: 'Chief editor', sourceRef: 'editor', soul: 'Careful.', instructions: 'Edit the drafts.',
      avatar: { mime: 'image/png', dataBase64: PNG },
      hints: { role: 'reviewer', secretNames: ['OPENAI_KEY'] },
      skills: [{ id: 'zoo-style-guide', content: '# Style\nShort sentences.\n' }],
      mcpServers: [{ name: 'search', transport: 'http', url: 'https://search.example.com/mcp', secretNames: ['SEARCH_TOKEN'] }],
      routines: [{ name: 'Morning', instruction: 'Read the drafts.', schedule: { kind: 'daily', time: '08:00' }, enabledInSource: true }],
    },
    {
      key: 'writer', displayName: 'Writer', sourceRef: 'writer', instructions: 'Write.',
      avatar: { mime: 'image/png', dataBase64: PNG },
      routines: [{ name: 'Weekly', instruction: 'Plan the week.', schedule: { kind: 'weekly', days: ['mon'], time: '09:00' }, enabledInSource: true }],
    },
    { key: 'proofreader', displayName: 'Proofreader', sourceRef: 'proofreader', instructions: 'Proofread.', avatar: { mime: 'image/png', dataBase64: PNG } },
  ],
  groups: [{ key: 'writing', name: 'Writing', members: ['editor', 'writer', 'proofreader'] }],
};

type PackOptions = {
  /** `timon` fields over those of a pure pack. */
  timon?: Record<string, unknown>;
  /** Top-level fields of `package.json` (`main`, `exports`…). */
  json?: Record<string, unknown>;
  /** Other files of the package, by relative path. */
  files?: Record<string, string | Buffer>;
};

/**
 * Writes a pack under a plugins root of its own (the layout `discoverPlugins`
 * reads) and returns both. `document`: an object (as JSON), a string or bytes
 * (as they are), `null` for none.
 */
function writePack(document: unknown, opts: PackOptions = {}): { root: string; dir: string; id: string } {
  const n = ++serial;
  const id = `zoo-team-${n}`;
  const root = join(WORK, `root-${n}`);
  const dir = join(root, 'node_modules', '@zoo', `team-${n}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'timon-plugins', private: true, dependencies: { [`@zoo/team-${n}`]: 'file:x' } }));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: `@zoo/team-${n}`,
    version: '1.0.0',
    ...opts.json,
    timon: { id, apiVersion: 21, kind: 'team', label: 'Zoo team', author: 'Zoo', permissions: [], team: { manifest: 'team.json' }, ...opts.timon },
  }));
  if (document !== null) {
    writeFileSync(join(dir, 'team.json'), typeof document === 'string' || Buffer.isBuffer(document) ? document : JSON.stringify(document));
  }
  for (const [rel, content] of Object.entries(opts.files ?? {})) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return { root, dir, id };
}

/** What admission decides: the package admitted (with its host entry), or its refusal. */
function admit(root: string): { admitted: true; entry: string | null } | { admitted: false; message: string } {
  const found = discoverPlugins(root);
  assert.equal(found.length, 1);
  const [one] = found;
  if ('refusal' in one!) return { admitted: false, message: one.refusal.message };
  return { admitted: true, entry: one!.entry };
}

function sheet(): InstanceType<typeof PluginInstallSources> {
  const n = ++serial;
  const config = join(WORK, `config-${n}.json`);
  writeFileSync(config, '{}');
  return new PluginInstallSources({
    pluginsRoot: join(WORK, `plugins-${n}`),
    stagingRoot: join(WORK, `staging-${n}`),
    forbiddenRoots: [join(WORK, 'forbidden')],
    unsignedLoads: () => true,
    configFile: config,
    install: { config, builtins: [] },
  });
}

const refused = (root: string, pattern: RegExp, why: string): string => {
  const res = admit(root);
  assert.equal(res.admitted, false, `${why}: admitted`);
  assert.match(res.admitted ? '' : res.message, pattern, why);
  return res.admitted ? '' : res.message;
};

// 1 — the perfect pure pack.

test('zoo 1: the perfect pure pack is admitted as data and previewed agent by agent', () => {
  const { root, dir } = writePack(PERFECT, { files: { 'README.md': '# Zoo\n' } });
  assert.deepEqual(admit(root), { admitted: true, entry: null });
  const preview = sheet().stagePath(dir);
  assert.equal(preview.manifestError, null);
  assert.equal(preview.installable, true);
  assert.deepEqual(preview.permissions, []);
  assert.deepEqual(preview.team, {
    agents: [
      { displayName: 'Editor', title: 'Chief editor', role: 'reviewer', hasAvatar: true, skills: 1, mcpServers: 1, routines: 1,
        skillNames: ['zoo-style-guide'], mcpServerNames: ['search'], routineNames: ['Morning'] },
      { displayName: 'Writer', title: null, role: null, hasAvatar: true, skills: 0, mcpServers: 0, routines: 1,
        skillNames: [], mcpServerNames: [], routineNames: ['Weekly'] },
      { displayName: 'Proofreader', title: null, role: null, hasAvatar: true, skills: 0, mcpServers: 0, routines: 0,
        skillNames: [], mcpServerNames: [], routineNames: [] },
    ],
    secretNames: ['OPENAI_KEY', 'SEARCH_TOKEN'],
    roles: [],
    pipelines: [],
    warnings: [],
  });
});

// 2 — combined with a page.

test('zoo 2: a team combined with a page is admitted, and the page rules still apply', () => {
  const page = { kind: ['team', 'page'], route: '/zoo-writing', client: { entry: 'client.js', slots: ['page'] }, permissions: ['agents:read'] };
  const ok = writePack(PERFECT, { timon: page, files: { 'client.js': 'export default {};\n' } });
  assert.equal(admit(ok.root).admitted, true);
  const preview = sheet().stagePath(ok.dir);
  assert.equal(preview.manifestError, null);
  assert.deepEqual(preview.permissions, ['agents:read'], 'the page asks, the sheet shows it');
  assert.equal(preview.team?.agents.length, 3);

  // The page part is held to the page rules: a page without its route is no page.
  const { route: _route, ...noRoute } = page;
  refused(writePack(PERFECT, { timon: noRoute, files: { 'client.js': 'export default {};\n' } }).root, /route/, 'a page without a route');
  // And the team part to the team rules, combined or not.
  refused(writePack(PERFECT, { timon: { ...page, team: undefined }, files: { 'client.js': 'export default {};\n' } }).root, /`team` block/, 'a team kind without a team block');
  refused(writePack({ ...PERFECT, agents: [{ ...PERFECT.agents[1], hints: { cwd: '/home/author/zoo' } }] }, { timon: page, files: { 'client.js': 'export default {};\n' } }).root,
    /agents\.0\.hints\.cwd/, 'a working folder in a combined pack');
  refused(writePack(PERFECT, { timon: { ...page, apiVersion: 20 }, files: { 'client.js': 'export default {};\n' } }).root, /apiVersion: 21/, 'a team on an older contract');
  refused(writePack(PERFECT, { timon: { kind: ['team', 'bundle'], contains: ['zoo-other'] } }).root, /bundle/, 'a team mixed with a bundle');
});

// 3 — a pure pack hiding code.

test('zoo 3: a pure pack that declares code is refused, the field named', () => {
  for (const [json, field] of [
    [{ main: 'index.js' }, 'main'],
    [{ main: '' }, 'main'],
    [{ exports: './index.js' }, 'exports'],
    [{ exports: { '.': { import: './index.js' } } }, 'exports'],
  ] as const) {
    const res = readManifest({ name: '@zoo/x', version: '1.0.0', ...json, timon: { id: 'zoo-code', apiVersion: 21, kind: 'team', permissions: [], team: { manifest: 'team.json' } } });
    assert.equal(res.ok, false, field);
    assert.match(res.ok ? '' : res.message, new RegExp(`no \`${field}\``), field);
  }
  refused(writePack(PERFECT, { timon: { client: { entry: 'client.js', slots: ['page'] } }, files: { 'client.js': 'x' } }).root, /no `client`/, 'a browser half');
  refused(writePack(PERFECT, { timon: { permissions: ['agents:manage'] } }).root, /no `permissions`/, 'permissions');
  refused(writePack(PERFECT, { timon: { kind: ['team'], permissions: ['http:public-images'] } }).root, /no `permissions`/, 'permissions in a kind array');
});

test('zoo 3: a stray index.js in a pure pack is never imported, by discovery nor by the loader', async () => {
  const marker = join(WORK, `imported-${++serial}`);
  const code = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\nexport function apply() {}\n`;
  const { root } = writePack(PERFECT, { files: { 'index.js': code, 'lib/index.js': code, 'client.js': code } });
  assert.deepEqual(admit(root), { admitted: true, entry: null });

  const ctx = new Context();
  const loader = new PluginLoader(ctx, { dir: root, host: daemonHost(ctx), plugins: () => ({}), allowUnsigned: () => true });
  try {
    await loader.update();
    const [status] = loader.list();
    assert.equal(status?.state, 'active', JSON.stringify(status));
    assert.equal(existsSync(marker), false, 'the stray code never ran');
  } finally {
    await loader.dispose();
    await ctx.fiber.dispose();
  }
});

// 5 — paths that lead out of the package, and working folders.

test('zoo 5: team.manifest takes no absolute path, no drive, no `..`, no backslash', () => {
  for (const manifest of [
    '/etc/team.json', 'C:/team.json', 'C:\\team.json', 'c:team.json', '\\\\server\\share\\team.json',
    '../team.json', '..\\team.json', 'sub/../team.json', 'sub\\team.json', 'team.json\u0000.json', 'team.JSON', 'team.json::$DATA',
  ]) {
    const res = readManifest({ name: '@zoo/x', version: '1.0.0', timon: { id: 'zoo-path', apiVersion: 21, kind: 'team', permissions: [], team: { manifest } } });
    assert.equal(res.ok, false, JSON.stringify(manifest));
  }
});

test('zoo 5: a team.manifest that is not a file of the package is refused', () => {
  const outside = join(WORK, `outside-${++serial}`);
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'team.json'), JSON.stringify(PERFECT));

  // Absent, a folder, or a reserved device name of Windows.
  refused(writePack(null).root, /not a file of the package/, 'absent');
  const folder = writePack(null);
  mkdirSync(join(folder.dir, 'team.json'));
  refused(folder.root, /not a file of the package/, 'a folder');
  for (const device of ['CON.json', 'NUL.json', 'aux.json']) refused(writePack(PERFECT, { timon: { team: { manifest: device } } }).root, /not a file of the package/, device);

  // A junction (no privilege needed on Windows) or a symbolic link that leads out.
  const junction = writePack(null, { timon: { team: { manifest: 'linked/team.json' } } });
  symlinkSync(outside, join(junction.dir, 'linked'), 'junction');
  refused(junction.root, /not a file of the package/, 'a junction to outside');
  assert.throws(() => sheet().stagePath(junction.dir), { code: 'link' }, 'the install sheet refuses a link');

  const link = writePack(null);
  try {
    symlinkSync(join(outside, 'team.json'), join(link.dir, 'team.json'), 'file');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return; // Windows without the symlink privilege.
    throw err;
  }
  refused(link.root, /not a file of the package/, 'a file link to outside');
});

test('zoo 5: a working folder in any form is refused, and never shown', () => {
  for (const cwd of ['/home/author/secret-zoo', 'C:\\Users\\author\\secret-zoo', 'D:/secret-zoo', '\\\\nas\\secret-zoo', 'secret-zoo', '~/secret-zoo', '', null, {}]) {
    const document = { ...PERFECT, agents: [PERFECT.agents[0], { ...PERFECT.agents[1], hints: { cwd } }] };
    const { root, dir } = writePack(document);
    const message = refused(root, /agents\.1\.hints\.cwd: a team pack carries no working folder/, JSON.stringify(cwd));
    assert.ok(!message.includes('secret-zoo'), 'never the value');
    const preview = sheet().stagePath(dir);
    assert.equal(preview.installable, false);
    assert.equal(preview.team, null);
    assert.ok(!(preview.manifestError ?? '').includes('secret-zoo'));
  }
});

// 6 — documents built to break the reader.

test('zoo 6: oversized, 101 agents, no agent, a wrong format: refused by path, never by value', () => {
  const big = writePack(' '.repeat(TEAM_DOCUMENT_MAX_BYTES + 1));
  refused(big.root, /larger than 10 MiB/, 'oversized');

  const many = Array.from({ length: 101 }, (_, i) => ({ key: `a${i}`, displayName: `Agent ${i}`, sourceRef: `a${i}` }));
  refused(writePack({ ...PERFECT, agents: many }).root, /: agents: /, '101 agents');
  refused(writePack({ ...PERFECT, agents: [] }).root, /: agents: /, 'no agent');
  refused(writePack({ ...PERFECT, format: 'something-else' }).root, /: format: /, 'another format');
  refused(writePack({ ...PERFECT, version: 2 }).root, /: version: /, 'another version');

  const secret = 'sk-zoo-NEVER-SHOWN';
  const message = refused(writePack({ ...PERFECT, agents: [{ ...PERFECT.agents[1], key: secret }] }).root, /agents\.0\.key: /, 'a bad key');
  assert.ok(!message.includes(secret), 'never the value');
  const long = refused(writePack({ ...PERFECT, agents: [{ ...PERFECT.agents[1], displayName: `${secret}${'x'.repeat(200)}` }] }).root, /agents\.0\.displayName: /, 'a long name');
  assert.ok(!long.includes(secret), 'never the value');
});

test('zoo 6: deeply nested JSON, a BOM, a JSON that is not an object: no crash', () => {
  const depth = 200_000;
  const nested = `${'['.repeat(depth)}${']'.repeat(depth)}`;
  // Inside a field the reader checks, and inside one it leaves to the import.
  const inSkills = writePack(JSON.stringify(PERFECT).replace('"skills":[', `"skills":[${nested},`));
  assert.doesNotThrow(() => discoverPlugins(inSkills.root));
  const asAgent = writePack(`{"format":"timon-agent-import","version":1,"source":{"app":"a"},"agents":[${nested}]}`);
  refused(asAgent.root, /agents\.0/, 'a nested array for an agent');
  assert.doesNotThrow(() => sheet().stagePath(asAgent.dir));

  // A BOM, as an editor on Windows writes it: the same document.
  const bom = writePack(`\uFEFF${JSON.stringify(PERFECT)}`);
  assert.deepEqual(admit(bom.root), { admitted: true, entry: null });

  for (const text of ['null', '[]', '"team"', '42', '', '\uFEFF', '{"__proto__":{"agents":[]}}']) {
    const res = admit(writePack(text).root);
    assert.equal(res.admitted, false, JSON.stringify(text));
  }
});

test('zoo 6: a team document that is not valid UTF-8 is refused', () => {
  const text = Buffer.from(JSON.stringify({ ...PERFECT, agents: [{ ...PERFECT.agents[1], displayName: 'Wr@ter' }] }));
  // `@` becomes a byte no UTF-8 text holds: the file is not text.
  text[text.indexOf('Wr@ter') + 2] = 0xff;
  const { root, dir } = writePack(text);
  refused(root, /team\.manifest/, 'invalid UTF-8');
  assert.equal(sheet().stagePath(dir).installable, false);
});

test('zoo 6: admission refuses a document the agent import would refuse (duplicate keys, duplicate sourceRefs, unknown fields)', () => {
  const [editor, writer] = PERFECT.agents;
  const cases: Array<[string, unknown]> = [
    ['duplicate keys', { ...PERFECT, agents: [editor, { ...writer, key: 'editor' }] }],
    ['duplicate sourceRefs', { ...PERFECT, agents: [editor, { ...writer, sourceRef: 'editor' }] }],
    ['an unknown agent field', { ...PERFECT, agents: [{ ...writer, permissionMode: 'bypassPermissions' }] }],
    ['a header with a secret value', { ...PERFECT, agents: [{ ...writer, mcpServers: [{ name: 'x', transport: 'http', url: 'https://x.example.com', headers: { Authorization: 'Bearer sk-zoo' } }] }] }],
  ];
  const admitted: string[] = [];
  for (const [what, document] of cases) {
    const { root, dir } = writePack(document);
    if (admit(root).admitted || sheet().stagePath(dir).installable) admitted.push(what);
  }
  // The install sheet would show an install button for a team that can never be installed.
  assert.deepEqual(admitted, [], `admitted although the import refuses them: ${admitted.join(', ')}`);
});

test('zoo 6: a member name given twice is read the same way by admission and the install sheet', () => {
  // JSON.parse keeps the last one; both readers parse the same text, so both see the second team.
  const first = JSON.stringify({ ...PERFECT, agents: [PERFECT.agents[2]] });
  const text = first.replace('"agents":[', `"agents":${JSON.stringify([PERFECT.agents[1]])},"agents":[`);
  const { root, dir } = writePack(text);
  assert.equal(admit(root).admitted, true);
  assert.deepEqual(sheet().stagePath(dir).team?.agents.map((a) => a.displayName), ['Proofreader']);
});
