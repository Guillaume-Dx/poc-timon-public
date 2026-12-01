/**
 * Remote computer use, HOST side: an agent asks, a person of this computer decides.
 *
 * A remote agent the policy does not list (or an application it does not list)
 * is refused. The refusal also leaves a REQUEST here, in memory: the agent's
 * mission lives on another daemon, so the shared proposal cards (which hang on a
 * mission of this one) do not fit. The person sees the request in Settings ›
 * Machines (and as a notification) and allows or refuses it; allowing writes the
 * policy of that machine, nothing else does. A restart drops the requests: the
 * agent's next refused command asks again.
 */
import { randomUUID } from 'node:crypto';
import { createNotification } from '../notifications.js';
import { setMachineComputerPolicy, machineComputerPolicy, getOwnedMachine, type ComputerHostPolicy } from './store.js';

type Mode = 'foreground' | 'background';
export type ConsentApp = { app: string; mode: Mode };

export type ConsentRequest = {
  id: string;
  machineId: string;
  /** The agent's name on the daemon it runs on. */
  agent: string;
  /** What it asked to drive; empty when it only asked to be let in. */
  apps: ConsentApp[];
  at: number;
};

/** A request nobody answered for this long is forgotten: the agent asks again. */
export const CONSENT_TTL_MS = 24 * 60 * 60 * 1000;
/** A refused request is not raised again for this long (the agent loops). */
export const CONSENT_REFUSED_MS = 60 * 60 * 1000;
export const CONSENT_MAX = 50;

type Stored = ConsentRequest & { ownerUserId: string; machineName: string };
const pending = new Map<string, Stored>();
const refused = new Map<string, number>();

const norm = (value: string): string => value.trim().toLowerCase();
const keyOf = (machineId: string, agent: string): string => `${machineId}\u0000${agent}`;

function sweep(now: number): void {
  for (const [id, request] of pending) if (now - request.at > CONSENT_TTL_MS) pending.delete(id);
  for (const [key, until] of refused) if (until <= now) refused.delete(key);
}

/** Records what a refused command asked for. A repeat widens the one request; a recent refusal is not asked again. */
export function recordConsentRequest(
  machine: { id: string; name: string; owner_user_id: string },
  agent: string,
  apps: readonly ConsentApp[],
  now: number = Date.now(),
): ConsentRequest | null {
  sweep(now);
  const key = keyOf(machine.id, agent);
  if (refused.has(key)) return null;
  const existing = [...pending.values()].find((request) => request.machineId === machine.id && request.agent === agent);
  if (existing) {
    for (const wanted of apps) {
      const at = existing.apps.findIndex((have) => norm(have.app) === norm(wanted.app));
      if (at >= 0) existing.apps[at] = { app: existing.apps[at]!.app, mode: wanted.mode === 'background' || existing.apps[at]!.mode === 'background' ? 'background' : 'foreground' };
      else existing.apps.push({ app: wanted.app, mode: wanted.mode });
    }
    return existing;
  }
  if (pending.size >= CONSENT_MAX) return null;
  const request: Stored = {
    id: randomUUID(), machineId: machine.id, agent, apps: apps.map((entry) => ({ ...entry })), at: now,
    ownerUserId: machine.owner_user_id, machineName: machine.name,
  };
  pending.set(request.id, request);
  const listing = request.apps.length ? request.apps.map((entry) => entry.app).join(', ') : 'this computer';
  try {
    createNotification({
      type: 'action_required',
      urgent: false,
      title: `${agent} on ${machine.name} asks to control ${listing}`,
      body: 'Allow or refuse it in Settings › Machines.',
      ownerUserId: machine.owner_user_id,
      anchor: request.id,
    });
  } catch { /* the request stands without its notification */ }
  return request;
}

const view = ({ ownerUserId: _o, machineName: _m, ...request }: Stored): ConsentRequest => ({ ...request, apps: request.apps.map((entry) => ({ ...entry })) });

/** The open requests of one machine of this person. */
export function listConsentRequests(ownerUserId: string, machineId: string, now: number = Date.now()): ConsentRequest[] {
  sweep(now);
  return [...pending.values()].filter((request) => request.ownerUserId === ownerUserId && request.machineId === machineId).sort((a, b) => a.at - b.at).map(view);
}

/**
 * The person's answer. Allow adds the agent and the applications it asked for to the machine's policy
 * (an application already listed keeps the stricter mode); refuse drops the request. Null: unknown or not theirs.
 */
export function resolveConsentRequest(
  ownerUserId: string,
  machineId: string,
  id: string,
  decision: 'allow' | 'refuse',
  now: number = Date.now(),
): { policy: ComputerHostPolicy } | null {
  sweep(now);
  const request = pending.get(id);
  const machine = getOwnedMachine(ownerUserId, machineId);
  if (!request || !machine || request.ownerUserId !== ownerUserId || request.machineId !== machineId) return null;
  pending.delete(id);
  const policy = machineComputerPolicy(machine);
  if (decision === 'refuse') {
    refused.set(keyOf(machineId, request.agent), now + CONSENT_REFUSED_MS);
    return { policy };
  }
  const agents = policy.agents.map((entry) => ({ ...entry, apps: entry.apps.map((app) => ({ ...app })) }));
  let entry = agents.find((candidate) => candidate.agent === request.agent);
  if (!entry) { entry = { agent: request.agent, apps: [] }; agents.push(entry); }
  for (const wanted of request.apps) {
    const at = entry.apps.findIndex((have) => norm(have.app) === norm(wanted.app));
    if (at >= 0) entry.apps[at] = { app: entry.apps[at]!.app, mode: wanted.mode === 'background' || entry.apps[at]!.mode === 'background' ? 'background' : 'foreground' };
    else entry.apps.push({ app: wanted.app, mode: wanted.mode });
  }
  const saved = setMachineComputerPolicy(ownerUserId, machineId, { share: policy.share, agents })!;
  return { policy: machineComputerPolicy(saved) };
}

/** Tests only. */
export function resetConsentForTests(): void {
  pending.clear();
  refused.clear();
}
