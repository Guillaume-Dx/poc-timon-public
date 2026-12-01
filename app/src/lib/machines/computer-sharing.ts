/**
 * Sharing this computer's screen with a machine of the fleet, as the browser sees it: the policy (is it on, which
 * agents of that machine, which applications, in which mode) and the requests of agents the policy refused.
 * Mirrors `orchestrator/src/machines/store.ts` and `computer-consent.ts` (separate packages, no import).
 * Everything goes through `/api/ui/machines/<id>/…`, anchored on the local daemon.
 */
import { normalizeAllowedApps, type AllowedApp } from '../computer-use';

export type SharingAgent = { agent: string; apps: AllowedApp[] };
export type SharingPolicy = { share: boolean; agents: SharingAgent[] };
export type ConsentRequest = { id: string; agent: string; apps: AllowedApp[]; at: number };

export const NO_SHARING: SharingPolicy = { share: false, agents: [] };

/** Reads the daemon's policy defensively: anything unexpected shares nothing. */
export function parseSharingPolicy(raw: unknown): SharingPolicy {
  const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const policy = body.policy && typeof body.policy === 'object' ? (body.policy as Record<string, unknown>) : null;
  if (!policy) return NO_SHARING;
  const agents: SharingAgent[] = [];
  if (Array.isArray(policy.agents)) {
    for (const item of policy.agents) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.agent !== 'string' || !entry.agent.trim()) continue;
      agents.push({ agent: entry.agent, apps: normalizeAllowedApps(entry.apps, 'foreground') });
    }
  }
  return { share: policy.share === true, agents };
}

export function parseConsentRequests(raw: unknown): ConsentRequest[] {
  const list = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).requests : undefined;
  if (!Array.isArray(list)) return [];
  const out: ConsentRequest[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== 'string' || typeof r.agent !== 'string') continue;
    out.push({ id: r.id, agent: r.agent, apps: normalizeAllowedApps(r.apps, 'foreground'), at: typeof r.at === 'number' ? r.at : 0 });
  }
  return out;
}

const path = (machineId: string, tail: string): string => `/api/ui/machines/${encodeURIComponent(machineId)}/${tail}`;

/** Null when the daemon cannot answer. */
export async function fetchSharingPolicy(machineId: string): Promise<SharingPolicy | null> {
  try {
    const r = await fetch(path(machineId, 'computer-policy'), { cache: 'no-store' });
    return r.ok ? parseSharingPolicy(await r.json()) : null;
  } catch {
    return null;
  }
}

/** Saves the whole policy; the saved one, or null when it was refused. */
export async function saveSharingPolicy(machineId: string, policy: SharingPolicy): Promise<SharingPolicy | null> {
  try {
    const r = await fetch(path(machineId, 'computer-policy'), {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(policy),
    });
    return r.ok ? parseSharingPolicy(await r.json()) : null;
  } catch {
    return null;
  }
}

export async function fetchConsentRequests(machineId: string): Promise<ConsentRequest[] | null> {
  try {
    const r = await fetch(path(machineId, 'computer-requests'), { cache: 'no-store' });
    return r.ok ? parseConsentRequests(await r.json()) : null;
  } catch {
    return null;
  }
}

/** The person's answer. The new policy when it was applied (allow) or the unchanged one (refuse); null when it failed. */
export async function answerConsentRequest(machineId: string, requestId: string, decision: 'allow' | 'refuse'): Promise<SharingPolicy | null> {
  try {
    const r = await fetch(path(machineId, `computer-requests/${encodeURIComponent(requestId)}`), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision }),
    });
    return r.ok ? parseSharingPolicy(await r.json()) : null;
  } catch {
    return null;
  }
}

/** The policy once an agent is added (or its list replaced) / removed: pure, so the screen and the tests agree. */
export function withAgentApps(policy: SharingPolicy, agent: string, apps: AllowedApp[]): SharingPolicy {
  const has = policy.agents.some((entry) => entry.agent === agent);
  const agents = has ? policy.agents.map((entry) => (entry.agent === agent ? { agent, apps } : entry)) : [...policy.agents, { agent, apps }];
  return { ...policy, agents };
}

export function withoutAgent(policy: SharingPolicy, agent: string): SharingPolicy {
  return { ...policy, agents: policy.agents.filter((entry) => entry.agent !== agent) };
}
