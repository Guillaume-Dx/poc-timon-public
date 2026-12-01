/**
 * The final adversarial pass on team packs, daemon side: what the first zoo
 * (`team-pack-zoo.test.ts`) did not try. Admission against the agent import's
 * own validator (a pack `plugin check` admits must install), hostile names on
 * the install sheet, and the forms a pack written on one system takes on
 * another (letter case of `team.manifest`, CRLF).
 */
import '../test-home.js';
import '../../tests/helpers/paid-license.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { readTeamDocument } = await import('./loader.js');
const { PluginInstallSources } = await import('./install-sources.js');
// The plugin's src needs its own zod, which only the bundle carries.
const { parseManifestText } = await import('../../../plugins/agent-import/lib/index.js') as { parseManifestText(text: string): unknown };

const WORK = mkdtempSync(join(tmpdir(), 'timon-team-final-'));
test.after(() => rmSync(WORK, { recursive: true, force: true }));
let serial = 0;

const AGENT = { key: 'editor', displayName: 'Editor', sourceRef: 'editor', instructions: 'Edit.' };
const DOC = { format: 'timon-agent-import', version: 1, source: { app: 'acme' }, agents: [AGENT] };

/** A pack folder holding `document` (an object as JSON, or a string as it is) under `file`. */
function packDir(document: unknown, file = 'team.json', declared = file): string {
  const dir = join(WORK, `pack-${++serial}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: `@zoo/final-${serial}`, version: '1.0.0',
    timon: { id: `zoo-final-${serial}`, apiVersion: 21, kind: 'team', label: 'Zoo', permissions: [], team: { manifest: declared } },
  }));
  writeFileSync(join(dir, file), typeof document === 'string' ? document : JSON.stringify(document));
  return dir;
}

const admitted = (document: unknown): string | null => {
  const read = readTeamDocument(packDir(document), { team: { manifest: 'team.json' } });
  return read?.problem ?? null;
};
const imported = (document: unknown): string | null => {
  try { parseManifestText(JSON.stringify(document)); return null; } catch (err) { return (err as Error).message; }
};

test('admission refuses every document the agent import refuses, so a pack plugin check admits always installs', () => {
  const skill = (id: string) => ({ id, content: '# S\n' });
  const routine = { name: 'R', instruction: 'x', schedule: { kind: 'daily', time: '08:00' } };
  const cases: Record<string, unknown> = {
    'no source': { format: DOC.format, version: 1, agents: [AGENT] },
    'unknown top-level field': { ...DOC, extra: true },
    'unknown field in source': { ...DOC, source: { app: 'acme', machine: 'x' } },
    'unknown field in a group': { ...DOC, groups: [{ key: 'g', name: 'G', members: ['editor'], extra: 1 }] },
    'unknown field in a skill': { ...DOC, agents: [{ ...AGENT, skills: [{ ...skill('s-one'), extra: 1 }] }] },
    'skill id that is a path': { ...DOC, agents: [{ ...AGENT, skills: [skill('../escape')] }] },
    'skill id of 10k characters': { ...DOC, agents: [{ ...AGENT, skills: [skill('s'.repeat(10_000))] }] },
    '201 skills (docs: 200 per agent)': { ...DOC, agents: [{ ...AGENT, skills: Array.from({ length: 201 }, (_, i) => skill(`s-${i}`)) }] },
    'unknown field in a routine': { ...DOC, agents: [{ ...AGENT, routines: [{ ...routine, extra: 1 }] }] },
    '65 routines (docs: 64 per agent)': { ...DOC, agents: [{ ...AGENT, routines: Array.from({ length: 65 }, (_, i) => ({ ...routine, name: `R${i}` })) }] },
    'soul that is not text': { ...DOC, agents: [{ ...AGENT, soul: 42 }] },
    '257 memories (docs: 256 per agent)': { ...DOC, agents: [{ ...AGENT, memories: Array.from({ length: 257 }, () => ({ text: 'm', kind: 'preference' })) }] },
    'avatar that is not an image': { ...DOC, agents: [{ ...AGENT, avatar: { mime: 'text/html', dataBase64: 'PGI+' } }] },
  };
  const offered: string[] = [];
  for (const [name, document] of Object.entries(cases)) {
    assert.ok(imported(document), `${name}: the import refuses it (the premise of the case)`);
    if (admitted(document) === null) offered.push(name);
  }
  assert.deepEqual(offered, [], 'admitted, offered on the install sheet, then refused at pack/stage');
});

/** Characters a name must never bring to the install sheet: controls, bidi overrides, zero-width. */
const HIDDEN = /[\p{Cc}\p{Cf}]/u;

const step = (id: string, extra: Record<string, unknown> = {}) => ({ id, agent: AGENT.key, prompt: 'x', ...extra });
const pipeline = (steps: unknown[], extra: Record<string, unknown> = {}) => ({ name: 'P', steps, ...extra });

test('roles and pipelines: admission refuses every one the agent import refuses, and admits what it installs', () => {
  const cases: Record<string, unknown> = {
    'an orchestrator role': { ...DOC, roles: { orchestrator: AGENT.key } },
    'an unknown role': { ...DOC, roles: { lead: AGENT.key } },
    'a role on a key the document lacks': { ...DOC, roles: { code: 'ghost' } },
    'a role that is not a key': { ...DOC, roles: { code: 'Editor One' } },
    'roles that are a list': { ...DOC, roles: [AGENT.key] },
    '21 pipelines (docs: 20)': { ...DOC, pipelines: Array.from({ length: 21 }, (_, i) => pipeline([step('a')], { name: `P${i}` })) },
    '26 steps (docs: 25)': { ...DOC, pipelines: [pipeline(Array.from({ length: 26 }, (_, i) => step(`s${i}`)))] },
    'no step': { ...DOC, pipelines: [pipeline([])] },
    'two steps with one id': { ...DOC, pipelines: [pipeline([step('a'), step('a')])] },
    'a step id with capitals': { ...DOC, pipelines: [pipeline([step('Draft')])] },
    'a step on a key the document lacks': { ...DOC, pipelines: [pipeline([{ ...step('a'), agent: 'ghost' }])] },
    'a dependency on a missing step': { ...DOC, pipelines: [pipeline([step('a', { deps_on: ['b'] })])] },
    'a step depending on itself': { ...DOC, pipelines: [pipeline([step('a', { deps_on: ['a'] })])] },
    'steps waiting for each other': { ...DOC, pipelines: [pipeline([step('a', { deps_on: ['b'] }), step('b', { deps_on: ['a'] })])] },
    'a prompt of 20 001 characters': { ...DOC, pipelines: [pipeline([step('a', { prompt: 'x'.repeat(20_001) })])] },
    'an orchestrator step type': { ...DOC, pipelines: [pipeline([step('a', { type: 'orchestrator' })])] },
    'priority 6': { ...DOC, pipelines: [pipeline([step('a', { priority: 6 })])] },
    'priority 2.5': { ...DOC, pipelines: [pipeline([step('a', { priority: 2.5 })])] },
    'a blank name': { ...DOC, pipelines: [pipeline([step('a')], { name: '   ' })] },
    'a step choosing a model': { ...DOC, pipelines: [pipeline([step('a', { model_override: 'opus' })])] },
    'a step granting tools': { ...DOC, pipelines: [pipeline([step('a', { extra_allowed_tools: ['Bash'] })])] },
  };
  const offered: string[] = [];
  for (const [name, document] of Object.entries(cases)) {
    assert.ok(imported(document), `${name}: the import refuses it (the premise of the case)`);
    if (admitted(document) === null) offered.push(name);
  }
  assert.deepEqual(offered, [], 'admitted, offered on the install sheet, then refused at pack/stage');

  const most = { ...DOC, roles: { code: AGENT.key, review: AGENT.key }, pipelines: Array.from({ length: 20 }, (_, i) => pipeline(
    Array.from({ length: 25 }, (_, j) => step(`s${j}`, { prompt: 'x'.repeat(20_000), ...(j ? { deps_on: [`s${j - 1}`] } : {}) })), { name: `P${i}` },
  )) };
  assert.equal(imported(most), null, 'one agent in two roles, 20 pipelines of 25 steps');
  assert.equal(admitted(most), null);
});

test('a pipeline whose steps wait for each other is refused at admission and by the import, as the daemon refuses to create it', () => {
  // pipelines.ts `validateDefinition` refuses a cycle: admitted, the pack installs with the pipeline silently missing.
  const cycles: Record<string, unknown> = {
    'two steps': { ...DOC, pipelines: [pipeline([step('a', { deps_on: ['b'] }), step('b', { deps_on: ['a'] })])] },
    'three steps': { ...DOC, pipelines: [pipeline([step('a', { deps_on: ['c'] }), step('b', { deps_on: ['a'] }), step('c', { deps_on: ['b'] })])] },
  };
  const accepted = Object.entries(cycles).flatMap(([name, document]) => [
    ...(imported(document) === null ? [`${name}: import`] : []),
    ...(admitted(document) === null ? [`${name}: admission`] : []),
  ]);
  assert.deepEqual(accepted, []);
});

function sheet(): InstanceType<typeof PluginInstallSources> {
  const n = ++serial;
  const config = join(WORK, `config-${n}.json`);
  writeFileSync(config, '{}');
  return new PluginInstallSources({
    pluginsRoot: join(WORK, `plugins-${n}`), stagingRoot: join(WORK, `staging-${n}`), forbiddenRoots: [join(WORK, 'forbidden')],
    unsignedLoads: () => true, configFile: config, install: { config, builtins: [] },
  });
}

test('every text of the install sheet\'s team is plain: no control, bidi or zero-width character, whatever field it comes from', () => {
  const spoof = 'Edi\u202Etor\u200B\u0007\u001b[2J';
  const document = {
    ...DOC,
    agents: [{
      ...AGENT, displayName: spoof, title: `Chief ${spoof}`,
      hints: { role: 'rev\u202Eiew', secretNames: ['KEY\u202E\u0000'] },
      mcpServers: [{ name: `srv${spoof}`, transport: 'http', url: 'https://x.example.com/mcp', secretNames: ['TOKEN\u200B'] }],
    }],
    warnings: [`careful ${spoof}`],
    roles: { review: AGENT.key },
    pipelines: [{ name: `Ship ${spoof}`, steps: [{ id: 'a', agent: AGENT.key, prompt: 'x' }] }],
  };
  const team = sheet().stagePath(packDir(document)).team;
  assert.ok(team);
  const texts: string[] = [
    ...team.agents.flatMap((a) => [a.displayName, a.title ?? '', a.role ?? '', ...a.skillNames, ...a.mcpServerNames, ...a.routineNames]),
    ...team.secretNames, ...team.warnings,
    ...team.roles.map((r) => r.agent), ...team.pipelines.map((p) => p.name),
  ];
  assert.equal(team.roles.length, 1);
  assert.equal(team.pipelines.length, 1);
  assert.deepEqual(texts.filter((s) => HIDDEN.test(s)).map((s) => JSON.stringify(s)), [], 'shown as written: a name can pass for another one');
});

test('the sheet\'s names: 200 skills (the most an agent carries) are counted and a dozen named, a 10k-character name is cut, HTML stays text', () => {
  const html = '<img src=x onerror=alert(1)>';
  const routines = [{ name: html, instruction: 'x', schedule: { kind: 'daily', time: '08:00' }, enabledInSource: true }];
  const servers = [{ name: 'n'.repeat(10_000).slice(0, 100), transport: 'http', url: 'https://x.example.com/mcp' }];
  const skills = Array.from({ length: 200 }, (_, i) => ({ id: `s-${i}`, content: '# S\n' }));
  const team = sheet().stagePath(packDir({ ...DOC, agents: [{ ...AGENT, skills, routines, mcpServers: servers }] })).team;
  const agent = team?.agents[0];
  assert.equal(agent?.skills, 200);
  assert.equal(agent?.skillNames.length, 12);
  assert.ok(agent!.mcpServerNames[0]!.length <= 60);
  assert.deepEqual(agent?.routineNames, [html], 'the sheet gets the text; React renders it as text');
});

test('a team document with Windows line ends and a BOM is admitted, its line ends kept', () => {
  const text = `﻿${JSON.stringify(DOC, null, 2).replace(/\n/g, '\r\n')}\r\n`;
  const read = readTeamDocument(packDir(text), { team: { manifest: 'team.json' } });
  assert.equal(read?.problem, null);
  // The decoder drops the BOM; the route hashes and serves that same text, so the digest the import checks matches what it stages.
  assert.equal(read && 'text' in read ? read.text : null, text.slice(1), 'CRLF kept as shipped');
});

test('team.manifest names the file in its own letter case: `Team.json` for a file `team.json` is refused on every system', () => {
  // Admitted on Windows and macOS (case-insensitive disks), refused on Linux: a pack that works for its author breaks for others.
  const dir = packDir(DOC, 'team.json', 'Team.json');
  const read = readTeamDocument(dir, { team: { manifest: 'Team.json' } });
  assert.notEqual(read?.problem ?? null, null, `${process.platform}: admitted under another letter case`);
});

test('team.manifest may start with `./`, in the letter case of the file', () => {
  assert.equal(readTeamDocument(packDir(DOC), { team: { manifest: './team.json' } })?.problem, null);
  assert.notEqual(readTeamDocument(packDir(DOC), { team: { manifest: './Team.json' } })?.problem ?? null, null);
});
