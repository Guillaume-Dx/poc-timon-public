import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProviderContext, dialectConformance, defineConformanceTests } from '../../../packages/sdk/src/testing/index.js';
import { createClaudeProvider, extraDirArgs, writeGuardSettings, WRITE_GUARD_TIMEOUT_S } from '../../official-providers/provider-claude/lib/claude.js';
import { createClaudeToken } from '../../official-providers/provider-claude/lib/token.js';
import { createClaudeUsage } from '../../official-providers/provider-claude/lib/usage.js';
// The contract the plugin's manifest declares, which `scratch.profile` needs.
const { timon: { apiVersion } } = JSON.parse((await import('node:fs')).readFileSync(new URL('../../official-providers/provider-claude/package.json', import.meta.url), 'utf8')) as { timon: { apiVersion: number } };
const ctx = createProviderContext({ apiVersion });
const token = createClaudeToken(ctx.provider);
const usage = createClaudeUsage(ctx.provider, token);
const definition = createClaudeProvider(ctx.provider, token, usage);
ctx.provider.registerProvider(definition);
const dialect = ctx.registered.dialect('claude');
const { readFileSync } = await import('node:fs');
const { join } = await import('node:path');
const scratch = await ctx.provider.scratch.mission({ missionId: 'mission-contract-0001' } as never);
process.on('exit', () => ctx.cleanup());
defineConformanceTests(test, dialectConformance(dialect, { id: 'claude', env: { ANTHROPIC_BASE_URL: 'https://example.invalid' } }, {
 transcript: readFileSync(join(import.meta.dirname, '../backends/__fixtures__/claude.jsonl'), 'utf8'),
 sessionId: '3f9a1c52-7e64-4d0b-9a11-0b2c8de41f77', cmd: 'claude', model: 'sonnet',
}, { cwd: scratch.path, scratchDirs: [scratch.path] }), '[Claude plugin]');
test('Claude keeps its persistent process, session controls, login and model controls', () => {
  assert.equal(definition.transport.kind, 'stdio-persistent');
  assert.equal(definition.session.store, 'global');
  assert.equal(definition.session.resumable, true);
  assert.equal(definition.permission.model, 'mcp-bridge');
  assert.deepEqual(definition.reasoning.controls, ['levels', 'budget', 'toggle']);
  assert.deepEqual(ctx.provider.runtime.check.definitionProblems(definition), []);
});
test('fenced, Claude Code\'s own sandbox is kept off by command-line settings, which outrank the user\'s and the project\'s', () => {
  const declaration = { offArgs: ['--settings', '{"sandbox":{"enabled":false}}'] };
  assert.deepEqual(definition.permission.nestedSandbox, declaration);
  assert.deepEqual(dialect.nestedSandbox, declaration);
  assert.deepEqual(JSON.parse(declaration.offArgs[1]), { sandbox: { enabled: false } });
});

test('a persistent model change is acknowledged on the control channel without leaking into chat events', async () => {
  const { PassThrough } = await import('node:stream');
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let written = '';
  stdin.on('data', (chunk) => { written += String(chunk); });
  const changed = definition.session.setModel({ stdin, stdout }, 'opus');
  const request = JSON.parse(written);
  assert.equal(request.request.subtype, 'set_model');
  assert.equal(request.request.model, 'opus');
  assert.deepEqual(definition.codec.parseLine(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id } })), []);
  assert.equal(await changed, true);
  assert.equal(definition.codec.parseLine(JSON.stringify({ type: 'control_response', request_id: 'someone-else' })).length, 1);
  stdin.destroy(); stdout.destroy();
});

test('C4: a Claude sign-in is read where the CLI keeps it, and its absence says how to sign in', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const configDir = mkdtempSync(join(tmpdir(), 'timon-claude-auth-'));
  const env = { CLAUDE_CONFIG_DIR: configDir };
  const missing = await definition.declares.authStatus!(env);
  assert.equal(missing.ok, false);
  assert.equal(missing.signInCommand, 'claude');
  writeFileSync(join(configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'expired', expiresAt: 1, refreshToken: 'r' } }));
  assert.equal((await definition.declares.authStatus!(env)).ok, true, 'a refresh token renews an expired access token');
  assert.equal((await definition.declares.authStatus!({ ...env, ANTHROPIC_API_KEY: 'sk-test' })).source, 'environment');
});

test('a claude api_retry is a provider retry with its attempt, ceiling, delay and kind', () => {
  const events = definition.codec.parseLine(JSON.stringify({
    type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 1200,
    error_status: 529, error: 'overloaded_error', session_id: 's', uuid: 'u',
  }));
  assert.deepEqual(events, [{ type: 'provider_retry', payload: {
    type: 'provider_retry', attempt: 2, max: 10, delay_ms: 1200, kind: 'overloaded', cause: 'HTTP 529 overloaded_error',
  } }]);
  const [network] = definition.codec.parseLine(JSON.stringify({
    type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: null, error: 'unknown',
  }));
  assert.equal((network!.payload as { kind: string }).kind, 'transport');
});

test('#1104: the `claude` subscription profile keeps the CLI\'s own config folder', async () => {
  const spec = await dialect.buildSpawn({
    agentName: 'claude.contract', systemPrompt: 'contract', message: 'ping', resumeSession: null, missionId: 'mission-claude-config-1',
    cfg: { cwd: scratch.path, permission_mode: 'auto', mcp_servers: [] },
  } as never, { id: 'claude', cmd: 'claude', env: { ANTHROPIC_BASE_URL: 'https://example.invalid' } } as never);
  assert.equal(spec.env?.CLAUDE_CONFIG_DIR, undefined);
});

test('Claude marks the complete deny-rule value without changing its command line', async () => {
  const rule = `Read(${join(scratch.path, 'secrets.env')}*)`;
  const spec = await dialect.buildSpawn({
    agentName: 'claude.contract', systemPrompt: 'contract', message: 'ping', resumeSession: 'test-session', missionId: 'mission-claude-deny-value',
    cfg: { cwd: scratch.path, permission_mode: 'plan', mcp_servers: [], disallowed_tools: [rule, 'Write'] },
  } as never, { id: 'deepseek-fixture', cmd: 'claude', env: { ANTHROPIC_BASE_URL: 'https://example.invalid' } } as never);
  const index = spec.args.indexOf('--disallowedTools') + 1;
  assert.equal(spec.disallowedToolsValueIndex, index);
  assert.deepEqual(spec.args[index]?.split(',').slice(0, 2), [rule, 'Write']);
  assert.ok(spec.args[index]?.split(',').includes('AskUserQuestion'));
  assert.deepEqual(spec.args.slice(index + 1), ['--resume', 'test-session']);
});

test('an agent\'s extra folders: --add-dir for each, an Edit rule refused on a read one, no read one without a fence', async () => {
  const dirs = [{ path: '/srv/notes', mode: 'write' }, { path: '/srv/library/', mode: 'read' }, { path: '/srv/my books', mode: 'read' }];
  assert.deepEqual(extraDirArgs(dirs, 'linux'), {
    args: ['--add-dir', '/srv/notes', '--add-dir', '/srv/library/', '--add-dir', '/srv/my books'],
    denied: ['Edit(//srv/library/**)'],
  });
  // Windows has no fence: a read folder is left to the permission classifier.
  assert.deepEqual(extraDirArgs([{ path: 'C:\\docs', mode: 'read' }, { path: 'C:\\work', mode: 'write' }], 'win32'), {
    args: ['--add-dir', 'C:\\work'], denied: [],
  });
  assert.deepEqual(extraDirArgs(undefined, 'linux'), { args: [], denied: [] });
});

test('the write guard runs the forms server\'s Node on the hook script beside it (TODO #1239)', () => {
  const forms = { role: 'forms', type: 'stdio', command: '/opt/node/bin/node', args: ['/opt/timon/bin/permission-mcp.mjs'], env: { TIMON_ORCH_URL: 'http://127.0.0.1:3001' } };
  const linux = writeGuardSettings([forms], 'linux');
  const hook = linux?.hooks.PreToolUse[0];
  assert.match(hook?.matcher ?? '', /^Edit\|MultiEdit\|Write\|NotebookEdit\|Bash/);
  assert.equal(hook?.hooks[0]?.command, "'/opt/node/bin/node' '/opt/timon/bin/write-guard-hook.mjs'");
  assert.equal(hook?.hooks[0]?.timeout, WRITE_GUARD_TIMEOUT_S);
  // Electron's binary as Node needs its variable on the line; a Windows shell cannot set it there.
  const electron = { ...forms, env: { ...forms.env, ELECTRON_RUN_AS_NODE: '1' } };
  assert.match(writeGuardSettings([electron], 'darwin')?.hooks.PreToolUse[0]?.hooks[0]?.command ?? '', /^ELECTRON_RUN_AS_NODE='1' '/);
  assert.equal(writeGuardSettings([electron], 'win32'), null);
  const win = { ...forms, command: 'C:\\Program Files\\Timon\\node.exe', args: ['C:\\Program Files\\Timon\\bin\\permission-mcp.mjs'] };
  assert.equal(writeGuardSettings([win], 'win32')?.hooks.PreToolUse[0]?.hooks[0]?.command,
    '"C:/Program Files/Timon/node.exe" "C:/Program Files/Timon/bin/write-guard-hook.mjs"');
  // No forms server (a launch without Timon's MCP): no guard.
  assert.equal(writeGuardSettings([], 'linux'), null);
});
