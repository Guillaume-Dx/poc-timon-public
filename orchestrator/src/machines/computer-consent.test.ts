/**
 * Remote computer use, host side: a refused agent leaves a request that a person of this computer
 * allows or refuses. People-only routes (anonymous 401, agent and device 403, another person 404).
 */
import { createTestAccount } from '../../tests/helpers/accounts.js';
import '../test-home.js';
await import('../../tests/helpers/paid-license.js');
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { dbApi } from '../db.js';
import { executeHostCommand } from './computer-host.js';
import { CONSENT_REFUSED_MS, listConsentRequests, recordConsentRequest, resetConsentForTests, resolveConsentRequest } from './computer-consent.js';
import { registerMachineRoutes } from './http.js';
import { getMachineById, machineComputerPolicy, savePairedMachine, setMachineComputerPolicy } from './store.js';

const alice = createTestAccount(dbApi, { email: 'consent-alice@example.com', name: 'Alice', passwordHash: 'x' });
const bob = createTestAccount(dbApi, { email: 'consent-bob@example.com', name: 'Bob', passwordHash: 'x' });
const remoteUser = { email: 'a@vps', name: 'A', is_superadmin: false };
const row = savePairedMachine({ ownerUserId: alice.id, name: 'VPS', url: 'https://vps.example', token: 'tdev_consent', remoteDeviceId: 'dev-c', remoteUser }).row;
const stub = async (command: string) => ({ done: command });
const click = (agent: string, apps: { app: string; mode: 'foreground' | 'background' }[]) => ({ id: 'x', agent, command: 'click', args: { x: 1, y: 2 }, allowedApps: apps });
const fresh = () => ({ ...getMachineById(row.id)! });

test('an agent the policy does not list is refused and leaves a request with what it asked', async () => {
  resetConsentForTests();
  setMachineComputerPolicy(alice.id, row.id, { share: true, agents: [] });
  const outcome = await executeHostCommand(fresh(), click('bot', [{ app: 'Notes', mode: 'background' }]), stub);
  assert.equal(outcome.ok, false);
  const open = listConsentRequests(alice.id, row.id);
  assert.equal(open.length, 1);
  assert.equal(open[0]!.agent, 'bot');
  assert.deepEqual(open[0]!.apps, [{ app: 'Notes', mode: 'background' }]);
  // A second refusal widens the same request instead of raising another.
  await executeHostCommand(fresh(), click('bot', [{ app: 'Mail', mode: 'foreground' }]), stub);
  assert.equal(listConsentRequests(alice.id, row.id).length, 1);
  assert.deepEqual(listConsentRequests(alice.id, row.id)[0]!.apps.map((a) => a.app), ['Notes', 'Mail']);
  assert.deepEqual(listConsentRequests(bob.id, row.id), []);
});

test('a listed agent asking for an unlisted application leaves a request for that application only', async () => {
  resetConsentForTests();
  setMachineComputerPolicy(alice.id, row.id, { share: true, agents: [{ agent: 'bot', apps: [{ app: 'Notes', mode: 'foreground' }] }] });
  const outcome = await executeHostCommand(fresh(), click('bot', [{ app: 'notes', mode: 'foreground' }, { app: 'Safari', mode: 'foreground' }]), stub);
  assert.equal(outcome.ok, true);
  assert.deepEqual(listConsentRequests(alice.id, row.id)[0]!.apps, [{ app: 'Safari', mode: 'foreground' }]);
});

test('allowing writes the policy; refusing drops the request and is not asked again soon', () => {
  resetConsentForTests();
  setMachineComputerPolicy(alice.id, row.id, { share: true, agents: [{ agent: 'bot', apps: [{ app: 'Notes', mode: 'background' }] }] });
  const request = recordConsentRequest(row, 'bot', [{ app: 'notes', mode: 'foreground' }, { app: 'Safari', mode: 'foreground' }])!;
  assert.equal(resolveConsentRequest(bob.id, row.id, request.id, 'allow'), null, 'not theirs');
  const done = resolveConsentRequest(alice.id, row.id, request.id, 'allow')!;
  // The stricter mode stays on an application already listed.
  assert.deepEqual(done.policy.agents, [{ agent: 'bot', apps: [{ app: 'Notes', mode: 'background' }, { app: 'Safari', mode: 'foreground' }] }]);
  assert.deepEqual(machineComputerPolicy(getMachineById(row.id)!).agents, done.policy.agents);
  assert.equal(resolveConsentRequest(alice.id, row.id, request.id, 'allow'), null, 'answered once');

  const again = recordConsentRequest(row, 'other', [{ app: 'Mail', mode: 'foreground' }])!;
  assert.ok(resolveConsentRequest(alice.id, row.id, again.id, 'refuse'));
  assert.equal(machineComputerPolicy(getMachineById(row.id)!).agents.some((a) => a.agent === 'other'), false);
  assert.equal(recordConsentRequest(row, 'other', [], Date.now() + 1_000), null);
  assert.ok(recordConsentRequest(row, 'other', [], Date.now() + CONSENT_REFUSED_MS + 1_000));
});

test('the request routes are for people only', async () => {
  resetConsentForTests();
  setMachineComputerPolicy(alice.id, row.id, { share: true, agents: [] });
  const pending = recordConsentRequest(row, 'bot', [{ app: 'Notes', mode: 'foreground' }])!;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const who = req.headers['x-who'];
    if (who === 'person') req.auth = { kind: 'session', user: dbApi.getUserByEmail('consent-alice@example.com')! } as typeof req.auth;
    else if (who === 'bob') req.auth = { kind: 'session', user: dbApi.getUserByEmail('consent-bob@example.com')! } as typeof req.auth;
    else if (who === 'device') req.auth = { kind: 'device', user: dbApi.getUserByEmail('consent-alice@example.com')! } as typeof req.auth;
    else if (who === 'agent') req.auth = { kind: 'api-token', missionId: 'm1' } as typeof req.auth;
    next();
  });
  registerMachineRoutes(app);
  const s = app.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}/api/machines/${row.id}/computer-requests`;
  const send = (who: string | null, path: string, body?: unknown) => fetch(`${base}${path}`, {
    method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(who ? { 'x-who': who } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  try {
    assert.equal((await send(null, '')).status, 401);
    assert.equal((await send(null, `/${pending.id}`, { decision: 'allow' })).status, 401);
    for (const who of ['agent', 'device']) {
      assert.equal((await send(who, '')).status, 403, who);
      assert.equal((await send(who, `/${pending.id}`, { decision: 'allow' })).status, 403, who);
    }
    assert.equal((await send('bob', '')).status, 404);
    assert.equal((await send('bob', `/${pending.id}`, { decision: 'allow' })).status, 404);
    assert.equal(machineComputerPolicy(getMachineById(row.id)!).agents.length, 0, 'nothing was granted by the refused calls');
    assert.equal(((await (await send('person', '')).json()) as { requests: unknown[] }).requests.length, 1);
    assert.equal((await send('person', `/${pending.id}`, { decision: 'maybe' })).status, 400);
    assert.equal((await send('person', `/${pending.id}`, { decision: 'allow' })).status, 200);
    assert.equal(machineComputerPolicy(getMachineById(row.id)!).agents[0]!.agent, 'bot');
    assert.equal((await send('person', `/${pending.id}`, { decision: 'allow' })).status, 404);
  } finally {
    s.closeAllConnections();
    s.close();
  }
});
