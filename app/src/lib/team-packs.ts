/**
 * Team packs as the app reads them: the agents a pack's document names
 * (`GET /api/plugins/<id>/-/team`, served to a person allowed to create
 * agents) and the installations the agent import keeps (`packs`,
 * `packs/remove` of the `agent-import` plugin). Both go through the Next
 * proxy of plugin routes; nothing here reaches the daemon any other way.
 *
 * The app never imports the agent import's code: the assistant that installs
 * a pack is opened with a window event its browser half listens to
 * (`ADD_TEAM_EVENT`), handing it `load` because that half only reaches its
 * own routes.
 */
import { useEffect, useState } from 'react';
import { t } from '@/lib/i18n';
import { requestNavigation } from '@/lib/navigate-proposals';
import type { PluginPublic } from '@/lib/plugin-gallery';

/** The plugin that installs team packs and keeps their installations. */
const AGENT_IMPORT = '/api/ui/plugins/agent-import';

/**
 * Asks the agent import to open its team assistant for a pack (its
 * `ADD_TEAM_EVENT`). `detail`: `{ plugin, label, installation?, load }`,
 * `load` resolving to the pack's `GET /-/team` answer.
 */
export const ADD_TEAM_EVENT = 'timon:agent-import:add-team';

/**
 * The agent import's "Teams already installed" asks the app for the team
 * packs it may install (a plugin cannot list other plugins): the app answers
 * with a picker of the enabled ones, and opens the assistant for the chosen
 * one. No `detail`.
 */
export const PICK_TEAM_EVENT = 'timon:agent-import:pick-team';

/** `GET /api/plugins/<id>/-/team`, as the daemon serves it (`TeamDocumentResponse` of the agent import). */
export type TeamDocument = { pluginId: string; version: string; sha256: string; document: string };

/** One agent of a pack's document, as the sheet and the card draw it. */
export type TeamAgent = { displayName: string; role: string | null };

/** One installation, as `GET packs` lists it (`PackInstallation` of the agent import). */
export type PackInstallation = {
  id: string;
  version: string;
  author: string | null;
  label: string | null;
  installation: number;
  project: string;
  installedAt: number;
  agents: Array<{ name: string }>;
  /** The pipelines it created that still exist; absent from an older agent import. */
  pipelines?: Array<{ id: string; name: string }>;
};

/** A pack whose only kind is `team`: a document, no code (the daemon's `isPureTeamPack`). */
export function isPureTeam(kinds: readonly string[]): boolean {
  return kinds.length === 1 && kinds[0] === 'team';
}

/** The agents a team document names; anything unreadable is left out, never guessed. */
export function teamAgentsOf(documentText: string): TeamAgent[] {
  let parsed: unknown;
  try { parsed = JSON.parse(documentText); } catch { return []; }
  const agents = (parsed as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(agents)) return [];
  return agents.flatMap((raw): TeamAgent[] => {
    const agent = raw as { displayName?: unknown; hints?: { role?: unknown } } | null;
    if (typeof agent?.displayName !== 'string' || !agent.displayName) return [];
    const role = agent.hints?.role;
    return [{ displayName: agent.displayName, role: typeof role === 'string' && role ? role : null }];
  });
}

/** A team pack the picker offers. */
export type TeamPack = { id: string; label: string };

/** The packs whose document the agent import can read now: active, with a team. */
export function enabledTeamPacks(plugins: readonly PluginPublic[]): TeamPack[] {
  return plugins
    .filter((p) => p.state === 'active' && p.kind.includes('team'))
    .map((p) => ({ id: p.id, label: p.label ?? p.id }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** Agent name → the installation it comes from. */
export function provenanceByAgent(installations: readonly PackInstallation[]): Map<string, PackInstallation> {
  const out = new Map<string, PackInstallation>();
  for (const installation of installations) {
    // A list that did not come through `readInstallations` may still hold a malformed entry: it shows no badge.
    if (!Array.isArray(installation.agents)) continue;
    for (const agent of installation.agents) if (typeof agent?.name === 'string') out.set(agent.name, installation);
  }
  return out;
}

/** "From Writing team 1.0.0": where an agent comes from. */
export function packOrigin(installation: Pick<PackInstallation, 'id' | 'label' | 'version'>): string {
  return t('pluginsPage.team.from', { name: installation.label ?? installation.id, version: installation.version });
}

/** The plugin's answer, entry by entry: one that is not an installation (no id, no agent list) is dropped, never trusted. */
function readInstallations(body: unknown): PackInstallation[] {
  const list = (body as { installations?: unknown } | null)?.installations;
  if (!Array.isArray(list)) return [];
  return list.filter((entry): entry is PackInstallation => {
    const candidate = entry as Partial<PackInstallation> | null;
    return typeof candidate?.id === 'string' && Array.isArray(candidate.agents);
  });
}

// One request for every card and badge of a screen; dropped after a removal.
let installationsRequest: Promise<PackInstallation[]> | null = null;
const listeners = new Set<() => void>();

/** The account's installations; empty when the agent import is off or the account may not read agents. */
export function fetchPackInstallations(): Promise<PackInstallation[]> {
  installationsRequest ??= fetch(`${AGENT_IMPORT}/packs`, { cache: 'no-store' })
    .then(async (r) => (r.ok ? readInstallations(await r.json()) : []))
    .catch(() => []);
  return installationsRequest;
}

/** Forget the cached list and have every mounted reader fetch it again. */
export function refreshPackInstallations(): void {
  installationsRequest = null;
  for (const listener of listeners) listener();
}

export function usePackInstallations(enabled = true): PackInstallation[] | null {
  const [list, setList] = useState<PackInstallation[] | null>(null);
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    const bump = (): void => setGeneration((n) => n + 1);
    listeners.add(bump);
    return () => { listeners.delete(bump); };
  }, []);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void fetchPackInstallations().then((next) => { if (live) setList(next); });
    return () => { live = false; };
  }, [enabled, generation]);
  return list;
}

const agentsRequests = new Map<string, Promise<TeamAgent[]>>();

/** The agents of an active team pack; empty when the document cannot be read here. */
export function fetchTeamAgents(pluginId: string): Promise<TeamAgent[]> {
  let request = agentsRequests.get(pluginId);
  if (!request) {
    request = fetch(`/api/ui/plugins/${encodeURIComponent(pluginId)}/-/team`, { cache: 'no-store' })
      .then(async (r) => {
        if (!r.ok) return [];
        const body = await r.json() as { document?: unknown };
        return typeof body.document === 'string' ? teamAgentsOf(body.document) : [];
      })
      .catch(() => []);
    agentsRequests.set(pluginId, request);
  }
  return request;
}

export function useTeamAgents(pluginId: string, enabled: boolean): TeamAgent[] {
  const [agents, setAgents] = useState<TeamAgent[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void fetchTeamAgents(pluginId).then((next) => { if (live) setAgents(next); });
    return () => { live = false; };
  }, [pluginId, enabled]);
  return agents;
}

export type PackRemoveResult = { removed: true; trashed: string[]; failed: string[] };

export async function removePackInstallation(pack: string, installation: number, removeAgents: boolean): Promise<PackRemoveResult> {
  const response = await fetch(`${AGENT_IMPORT}/packs/remove`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pack, installation, removeAgents }),
  });
  if (!response.ok) throw await readError(response);
  return await response.json() as PackRemoveResult;
}

async function readError(response: Response): Promise<Error> {
  // Timon's routes answer `{ error, code }`, `error` being the readable message.
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  return new Error(typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`);
}

function loadTeamDocument(pluginId: string): Promise<TeamDocument> {
  return fetch(`/api/ui/plugins/${encodeURIComponent(pluginId)}/-/team`, { cache: 'no-store' })
    .then(async (r) => {
      if (!r.ok) throw await readError(r);
      return await r.json() as TeamDocument;
    });
}

/**
 * Opens the team assistant for a pack. `installation` absent: the first one
 * (the assistant says so and offers another project when it exists already);
 * `'new'`: another one. The assistant paints on the Agents page, reached
 * with client-side navigation: a full load would drop the request.
 */
export function openTeamAssistant(pluginId: string, label: string, installation?: 'new'): void {
  window.dispatchEvent(new CustomEvent(ADD_TEAM_EVENT, {
    detail: { plugin: pluginId, label, ...(installation ? { installation } : {}), load: () => loadTeamDocument(pluginId) },
  }));
  if (window.location?.pathname !== '/agents') requestNavigation('/agents');
}

/**
 * A team pack just enabled (the install sheet, or its switch): the assistant
 * opens only while this account has no installation of it, so enabling it
 * again installs nothing and asks nothing. Nothing opens when the agent
 * import cannot answer (off, or the account may not read agents): nobody
 * would paint the assistant. `true` when it was opened.
 */
export async function openTeamAssistantOnFirstEnable(pluginId: string, label: string): Promise<boolean> {
  const response = await fetch(`${AGENT_IMPORT}/packs`, { cache: 'no-store' }).catch(() => null);
  if (!response?.ok) return false;
  const installations = readInstallations(await response.json().catch(() => null));
  if (installations.some((i) => i.id === pluginId)) return false;
  openTeamAssistant(pluginId, label);
  return true;
}
