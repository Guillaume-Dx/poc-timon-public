/**
 * The install sheet of a team pack: its document is read and held to the pack
 * rules before anything lands, and what it will create is previewed as data
 * (the sheet itself draws it).
 */
import '../test-home.js';
import '../../tests/helpers/paid-license.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { PluginInstallSources } = await import('./install-sources.js');

const WORK = mkdtempSync(join(tmpdir(), 'timon-team-preview-'));
let serial = 0;

const EDITOR = {
  key: 'editor',
  displayName: 'Editor',
  title: 'Chief editor',
  sourceRef: 'editor',
  avatar: { mime: 'image/png', dataBase64: 'iVBORw0KGgo=' },
  hints: { role: 'reviewer', secretNames: ['OPENAI_KEY'] },
  skills: [{ id: 'style-guide', content: '# Style\n' }],
  mcpServers: [{ name: 'search', transport: 'http', url: 'https://search.test/mcp', secretNames: ['SEARCH_TOKEN', 'OPENAI_KEY'] }],
  routines: [{ name: 'Morning', instruction: 'Read the drafts.', schedule: { kind: 'daily', time: '08:00' }, enabledInSource: true }],
};
const WRITER = { key: 'writer', displayName: 'Writer', sourceRef: 'writer' };
const DOCUMENT = { format: 'timon-agent-import', version: 1, source: { app: 'timon' }, agents: [EDITOR, WRITER], warnings: ['Memories were left out.'] };

/** A team pack folder; `page` combines it with a page and its browser half. */
function pack(document: unknown, opts: { page?: boolean } = {}): string {
  const dir = join(WORK, `pack-${++serial}`);
  mkdirSync(dir, { recursive: true });
  const timon = opts.page
    ? { kind: ['team', 'page'], route: '/writing', client: { entry: 'client.js', slots: ['page'] }, permissions: ['agents:read'] }
    : { kind: 'team', permissions: [] };
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: `@acme/team-${serial}`,
    version: '1.0.0',
    timon: { id: `acme-team-${serial}`, apiVersion: 21, label: 'Writing team', team: { manifest: 'team.json' }, ...timon },
  }));
  if (opts.page) writeFileSync(join(dir, 'client.js'), 'export default {};\n');
  writeFileSync(join(dir, 'team.json'), JSON.stringify(document));
  return dir;
}

function sheet(unsignedLoads = true): InstanceType<typeof PluginInstallSources> {
  const n = ++serial;
  const config = join(WORK, `config-${n}.json`);
  writeFileSync(config, '{}');
  return new PluginInstallSources({
    pluginsRoot: join(WORK, `plugins-${n}`),
    stagingRoot: join(WORK, `staging-${n}`),
    forbiddenRoots: [join(WORK, 'forbidden')],
    unsignedLoads: () => unsignedLoads,
    configFile: config,
    install: { config, builtins: [] },
  });
}

const EXPECTED_TEAM = {
  agents: [
    {
      displayName: 'Editor', title: 'Chief editor', role: 'reviewer', hasAvatar: true, skills: 1, mcpServers: 1, routines: 1,
      skillNames: ['style-guide'], mcpServerNames: ['search'], routineNames: ['Morning'],
    },
    {
      displayName: 'Writer', title: null, role: null, hasAvatar: false, skills: 0, mcpServers: 0, routines: 0,
      skillNames: [], mcpServerNames: [], routineNames: [],
    },
  ],
  secretNames: ['OPENAI_KEY', 'SEARCH_TOKEN'],
  roles: [],
  pipelines: [],
  warnings: ['Memories were left out.'],
};

test('a pure team pack: its agents on the install sheet, secrets by name only', () => {
  const preview = sheet().stagePath(pack(DOCUMENT));
  assert.equal(preview.manifestError, null);
  assert.equal(preview.installable, true);
  assert.deepEqual(preview.team, EXPECTED_TEAM);
});

test('a team pack combined with a page: the team and the permissions of the page', () => {
  const preview = sheet().stagePath(pack(DOCUMENT, { page: true }));
  assert.equal(preview.manifestError, null);
  assert.deepEqual(preview.kind, ['team', 'page']);
  assert.deepEqual(preview.permissions, ['agents:read']);
  assert.deepEqual(preview.team, EXPECTED_TEAM);
});

test('developer mode off: an unsigned pure team pack loads, a team pack with a page does not', () => {
  assert.deepEqual(sheet(false).stagePath(pack(DOCUMENT)).signature, { state: 'unsigned', loads: true });
  assert.deepEqual(sheet(false).stagePath(pack(DOCUMENT, { page: true })).signature, { state: 'unsigned', loads: false });
});

test('a team pack whose document is refused: no install button, the path of the problem, no team', () => {
  const invalid = sheet().stagePath(pack({ ...DOCUMENT, agents: [] }));
  assert.equal(invalid.installable, false);
  assert.equal(invalid.blocked, 'manifest');
  assert.match(invalid.manifestError ?? '', /^`team\.manifest` \(`team\.json`\): Not a valid timon-agent-import v1 manifest: agents: /);
  assert.equal(invalid.team, null);

  const cwd = sheet().stagePath(pack({ ...DOCUMENT, agents: [{ ...WRITER, hints: { cwd: '/home/author/novel' } }] }));
  assert.equal(cwd.installable, false);
  assert.match(cwd.manifestError ?? '', /agents\.0\.hints\.cwd: a team pack carries no working folder/);
  assert.ok(!cwd.manifestError?.includes('/home/author'), 'never the value');
});

test('a package that is not a team pack has no team section', () => {
  const dir = join(WORK, `plain-${++serial}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@acme/plain', version: '1.0.0', main: 'index.js', timon: { id: 'acme-plain', apiVersion: 1, kind: 'behavior', permissions: [] } }));
  writeFileSync(join(dir, 'index.js'), 'export function apply() {}\n');
  assert.equal(sheet().stagePath(dir).team, null);
});

test('the names on the sheet: controls removed, long ones cut, a dozen at most, the counts exact', () => {
  const skills = Array.from({ length: 15 }, (_, i) => ({ id: `skill-${i}`, content: '# S\n' }));
  const routines = [
    { name: 'Daily‮\u0007  digest', instruction: 'x', schedule: { kind: 'daily', time: '08:00' }, enabledInSource: true },
    { name: 'r'.repeat(80), instruction: 'x', schedule: { kind: 'daily', time: '09:00' }, enabledInSource: true },
    // A name made only of hidden characters: nothing to show, left out.
    { name: '​\u0007', instruction: 'x', schedule: { kind: 'daily', time: '10:00' }, enabledInSource: true },
  ];
  const preview = sheet().stagePath(pack({ ...DOCUMENT, agents: [{ ...WRITER, skills, routines }] }));
  const agent = preview.team?.agents[0];
  assert.equal(agent?.skills, 15);
  assert.deepEqual(agent?.skillNames, skills.slice(0, 12).map((s) => s.id));
  assert.equal(agent?.routines, 3);
  assert.deepEqual(agent?.routineNames, ['Daily digest', `${'r'.repeat(59)}…`]);
});

test('the roles a pack names and the pipelines it ships: by agent display name, steps counted', () => {
  const preview = sheet().stagePath(pack({
    ...DOCUMENT,
    roles: { code: 'writer', review: 'editor' },
    pipelines: [{ name: 'Draft and review', steps: [{ id: 'draft', agent: 'writer', prompt: 'Draft.' }, { id: 'review', agent: 'editor', prompt: 'Review.', deps_on: ['draft'] }] }],
  }));
  assert.equal(preview.manifestError, null);
  assert.deepEqual(preview.team?.roles, [{ role: 'code', agent: 'Writer' }, { role: 'review', agent: 'Editor' }]);
  assert.deepEqual(preview.team?.pipelines, [{ name: 'Draft and review', steps: 2 }]);
});
