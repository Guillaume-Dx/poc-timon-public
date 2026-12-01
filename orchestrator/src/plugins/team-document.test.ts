/**
 * The daemon's team document reader and the agent import's reader, held to
 * one table of limits: each case sits at a limit (both accept) and one past it
 * (both refuse). A limit changed in one reader only fails here.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { parseTeamDocument } = await import('./team-document.js');
// The plugin's src needs its own zod, which only the bundle carries.
const { parseManifestText } = await import('../../../plugins/agent-import/lib/index.js') as { parseManifestText(text: string): unknown };

const AGENT = { key: 'editor', displayName: 'Editor', sourceRef: 'editor' };
const doc = (agent: Record<string, unknown> = {}, top: Record<string, unknown> = {}) =>
  ({ format: 'timon-agent-import', version: 1, source: { app: 'acme' }, agents: [{ ...AGENT, ...agent }], ...top });
const many = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const skill = (i: number) => ({ id: `s-${i}`, content: 'x' });
const routine = (i: number) => ({ name: `R${i}`, instruction: 'x', schedule: { kind: 'daily', time: '08:00' }, enabledInSource: true });
const server = (i: number) => ({ name: `m${i}`, transport: 'http' });
const memory = () => ({ text: 'm', kind: 'preference' });
const docFile = (i: number) => ({ name: `D${i}.md`, content: 'x' });
const step = (i: number) => ({ id: `s${i}`, agent: 'editor', prompt: 'x' });
const pipeline = (i: number) => ({ name: `P${i}`, steps: [step(0)] });

/** [what, a document at the limit, the same one past it]. */
const LIMITS: Array<[string, (n: number) => unknown, number]> = [
  ['agents', (n) => doc({}, { agents: many(n, (i) => ({ key: `a${i}`, displayName: 'A', sourceRef: `a${i}` })) }), 100],
  ['skills per agent', (n) => doc({ skills: many(n, skill) }), 200],
  ['routines per agent', (n) => doc({ routines: many(n, routine) }), 64],
  ['memories per agent', (n) => doc({ memories: many(n, memory) }), 256],
  ['MCP servers per agent', (n) => doc({ mcpServers: many(n, server) }), 64],
  ['identity documents per agent', (n) => doc({ docs: many(n, docFile) }), 32],
  ['secret names', (n) => doc({ hints: { secretNames: many(n, (i) => `K${i}`) } }), 64],
  ['warnings', (n) => doc({}, { warnings: many(n, () => 'w') }), 200],
  ['groups', (n) => doc({}, { groups: many(n, (i) => ({ key: `g${i}`, name: 'G', members: [] })) }), 100],
  ['displayName length', (n) => doc({ displayName: 'd'.repeat(n) }), 100],
  ['title length', (n) => doc({ title: 't'.repeat(n) }), 120],
  ['sourceRef length', (n) => doc({ sourceRef: 'r'.repeat(n) }), 300],
  ['soul length', (n) => doc({ soul: 's'.repeat(n) }), 200_000],
  ['instructions length', (n) => doc({ instructions: 'i'.repeat(n) }), 200_000],
  ['directives length', (n) => doc({ directives: 'd'.repeat(n) }), 20_000],
  ['skill id length', (n) => doc({ skills: [{ id: 's'.repeat(n), content: 'x' }] }), 100],
  ['routine name length', (n) => doc({ routines: [{ ...routine(0), name: 'r'.repeat(n) }] }), 80],
  ['memory length', (n) => doc({ memories: [{ text: 'm'.repeat(n), kind: 'decision' }] }), 4000],
  ['role length', (n) => doc({ hints: { role: 'r'.repeat(n) } }), 32],
  ['model length', (n) => doc({ hints: { model: 'm'.repeat(n) } }), 200],
  ['source app length', (n) => doc({}, { source: { app: 'a'.repeat(n) } }), 64],
  ['warning length', (n) => doc({}, { warnings: ['w'.repeat(n)] }), 500],
  ['MCP url length', (n) => doc({ mcpServers: [{ ...server(0), url: 'u'.repeat(n) }] }), 2048],
  ['pipelines', (n) => doc({}, { pipelines: many(n, pipeline) }), 20],
  ['steps per pipeline', (n) => doc({}, { pipelines: [{ name: 'P', steps: many(n, step) }] }), 25],
  ['pipeline name length', (n) => doc({}, { pipelines: [{ ...pipeline(0), name: 'p'.repeat(n) }] }), 200],
  ['pipeline description length', (n) => doc({}, { pipelines: [{ ...pipeline(0), description: 'd'.repeat(n) }] }), 2000],
  ['step prompt length', (n) => doc({}, { pipelines: [{ name: 'P', steps: [{ ...step(0), prompt: 'p'.repeat(n) }] }] }), 20_000],
  ['step id length', (n) => doc({}, { pipelines: [{ name: 'P', steps: [{ ...step(0), id: 's'.repeat(n) }] }] }), 64],
  ['step priority', (n) => doc({}, { pipelines: [{ name: 'P', steps: [{ ...step(0), priority: n }] }] }), 5],
];

const daemon = (value: unknown): boolean => { try { parseTeamDocument(JSON.stringify(value)); return true; } catch { return false; } };
const plugin = (value: unknown): boolean => { try { parseManifestText(JSON.stringify(value)); return true; } catch { return false; } };

test('both readers accept every limit and refuse one past it', () => {
  const drift: string[] = [];
  for (const [what, make, limit] of LIMITS) {
    for (const [n, expected] of [[limit, true], [limit + 1, false]] as const) {
      const value = make(n);
      const verdicts = { daemon: daemon(value), import: plugin(value) };
      if (verdicts.daemon !== expected || verdicts.import !== expected) drift.push(`${what} = ${n}: ${JSON.stringify(verdicts)}`);
    }
  }
  assert.deepEqual(drift, []);
});

test('both readers agree on shapes: strict objects, required source, ids, avatar', () => {
  const cases: Array<[string, unknown]> = [
    ['no source', { format: 'timon-agent-import', version: 1, agents: [AGENT] }],
    ['unknown top-level field', doc({}, { extra: 1 })],
    ['unknown hint', doc({ hints: { extra: 1 } })],
    ['skill id with a slash', doc({ skills: [{ id: 'a/b', content: 'x' }] })],
    ['avatar mime', doc({ avatar: { mime: 'image/svg+xml', dataBase64: 'AAAA' } })],
    ['avatar data not base64', doc({ avatar: { mime: 'image/png', dataBase64: 'not base64!' } })],
    ['companion file outside the package', doc({ skills: [{ ...skill(0), companionFiles: ['../x'] }] })],
    ['schedule kind', doc({ routines: [{ ...routine(0), schedule: { kind: 'yearly' } }] })],
    ['system-prompt.md as a document', doc({ docs: [{ name: 'system-prompt.md', content: 'x' }] })],
    ['a role naming an unknown agent key', doc({}, { roles: { code: 'ghost' } })],
    ['a role Timon does not have', doc({}, { roles: { orchestrator: 'editor' } })],
    ['a step naming an unknown agent key', doc({}, { pipelines: [{ name: 'P', steps: [{ ...step(0), agent: 'ghost' }] }] })],
    ['a step depending on a missing step', doc({}, { pipelines: [{ name: 'P', steps: [{ ...step(0), deps_on: ['s9'] }] }] })],
    ['two steps sharing an id', doc({}, { pipelines: [{ name: 'P', steps: [step(0), step(0)] }] })],
    ['a step type that is not a task type', doc({}, { pipelines: [{ name: 'P', steps: [{ ...step(0), type: 'deploy' }] }] })],
    ['a blank pipeline name', doc({}, { pipelines: [{ ...pipeline(0), name: '   ' }] })],
  ];
  for (const [what, value] of cases) {
    assert.deepEqual({ daemon: daemon(value), import: plugin(value) }, { daemon: false, import: false }, what);
  }
  const full = doc({
    avatar: { mime: 'image/png', dataBase64: 'iVBORw==' }, hints: { main: true, hasHistory: false, deliveries: ['telegram'] },
    routines: [{ ...routine(0), timezone: null, schedule: { kind: 'weekly', days: ['mon', 3], time: '09:30' } }],
  }, {
    source: { app: 'timon', exportedAt: '2026-01-01T00:00:00Z' },
    roles: { code: 'editor', review: 'editor' },
    pipelines: [{ name: 'Write', description: null, steps: [step(0), { ...step(1), type: 'review', deps_on: ['s0'], priority: 2 }] }],
  });
  assert.deepEqual({ daemon: daemon(full), import: plugin(full) }, { daemon: true, import: true });
});
