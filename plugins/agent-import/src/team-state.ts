/**
 * The team assistant's and the team pack export's rules, kept out of React so
 * they are tested on their own: where the team goes, the memories box, what is
 * left to do once it is installed, the digest `apply` sends, and the body of
 * a team pack export.
 */
import {
  ADD_TEAM_EVENT, PICK_TEAM_EVENT,
  type AddTeamRequest, type AgentChoice, type ApplyResponse, type ImportOptions, type ImportPreview,
  type PackExportInclude, type PackExportRequest, type PackTarget, type TeamDocumentResponse,
} from './contract.js';
import { shownChoice } from './assistant-state.js';
import { EXPORT_DIALOG_MAX } from './export-state.js';

export { ADD_TEAM_EVENT, PICK_TEAM_EVENT };

/** Asks the app for its picker of enabled team packs ({@link PICK_TEAM_EVENT}); `false` when no app answers. */
export function requestTeamPicker(): boolean {
  return !window.dispatchEvent(new Event(PICK_TEAM_EVENT, { cancelable: true }));
}

/** The `detail` of an {@link ADD_TEAM_EVENT}, or `null` when it is not one. */
export function addTeamRequest(detail: unknown): AddTeamRequest | null {
  if (detail === null || typeof detail !== 'object') return null;
  const d = detail as Record<string, unknown>;
  if (typeof d.plugin !== 'string' || !/^[a-z0-9-]{3,40}$/.test(d.plugin) || typeof d.load !== 'function') return null;
  const installation = d.installation === 'new' || (typeof d.installation === 'number' && Number.isInteger(d.installation) && d.installation >= 1)
    ? d.installation as 'new' | number
    : undefined;
  return {
    plugin: d.plugin,
    load: d.load as AddTeamRequest['load'],
    ...(typeof d.label === 'string' && d.label.trim() ? { label: d.label.trim() } : {}),
    ...(installation !== undefined ? { installation } : {}),
  };
}

/** Step 1 of the assistant, as typed. */
export type TeamWhere = {
  kind: PackTarget['kind'];
  /** The existing project, for `project`. */
  project: string;
  /** The new project's name, for `new-project`. */
  name: string;
  /** An existing folder of this machine, optional, for `new-project`. */
  cwd: string;
  /** The workspace's name, for `workspace`. */
  workspace: string;
  /** "Set the project's roles from the pack", for `new-project`. */
  roles: boolean;
};

export const NO_WHERE: TeamWhere = { kind: 'project', project: '', name: '', cwd: '', workspace: '', roles: true };

/**
 * The roles `apply` sets: on a new project, as the daemon decides (every role
 * the pack names, the project having none) unless the box is unticked; none
 * in an existing project or a workspace, where the assistant says so.
 */
export function packRoles(where: TeamWhere): string[] | undefined {
  return where.kind === 'new-project' && where.roles ? undefined : [];
}

/** The unknown placeholders as the assistant lists them, `…` when the preview holds back others. */
export function unknownList(unknown: NonNullable<ImportPreview['unknownVariables']>): string {
  return unknown.names.join(', ') + (unknown.more ? '…' : '');
}

/** The options of a team pack's preview or `apply`: the target and the roles, when chosen. */
export function withPackChoices(options: ImportOptions, target: PackTarget | null, roles: string[] | undefined): ImportOptions {
  return { ...options, ...(target ? { target } : {}), ...(roles ? { roles } : {}) };
}

/** A project slug from a name: what `new-project` registers. */
export function slugOf(name: string): string {
  return name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 64);
}

/** Where the team goes, or `null` while step 1 is incomplete. */
export function packTarget(where: TeamWhere): PackTarget | null {
  if (where.kind === 'project') return where.project ? { kind: 'project', project: where.project } : null;
  if (where.kind === 'workspace') {
    const workspace = where.workspace.trim();
    return workspace ? { kind: 'workspace', workspace } : null;
  }
  const name = where.name.trim();
  const project = slugOf(name);
  if (!project) return null;
  const cwd = where.cwd.trim();
  return { kind: 'new-project', project, name, ...(cwd ? { cwd } : {}) };
}

/** The agents' memories box: the entries of the agents brought, and whether every one of them brings its own. */
export function memoryBox(
  preview: ImportPreview | null,
  choices: Readonly<Record<string, AgentChoice>>,
): { count: number; on: boolean } {
  let count = 0;
  let on = true;
  for (const agent of preview?.agents ?? []) {
    const memory = agent.elements?.memory;
    if (!memory || memory.count === 0) continue;
    const shown = shownChoice(agent, choices[agent.sourceRef]);
    if (!shown.include) continue;
    count += memory.count;
    if (shown.elements.memory !== true) on = false;
  }
  return { count, on: count > 0 && on };
}

/** The choices with every agent's memories brought (`on`) or left (`off`). */
export function withMemories(
  preview: ImportPreview | null,
  choices: Readonly<Record<string, AgentChoice>>,
  on: boolean,
): Record<string, AgentChoice> {
  const next: Record<string, AgentChoice> = { ...choices };
  for (const agent of preview?.agents ?? []) {
    if (!agent.elements?.memory?.count) continue;
    const before = choices[agent.sourceRef] ?? { sourceRef: agent.sourceRef };
    next[agent.sourceRef] = { ...before, elements: { ...before.elements, memory: on } };
  }
  return next;
}

/**
 * The options `apply` sends for a team pack. The digest is the one the
 * daemon serves NOW, fetched again right here, never the preview's: a pack
 * changed on disk since the preview then answers `409 archive_changed`
 * instead of installing what the preview showed.
 */
export async function packApplyOptions(
  options: ImportOptions,
  target: PackTarget | null,
  load: () => Promise<TeamDocumentResponse>,
  roles?: string[],
): Promise<ImportOptions> {
  const served = await load();
  return { ...withPackChoices(options, target, roles), packSha256: served.sha256 };
}

/** One thing left to do once the team is installed, with the agent it concerns. */
export type LeftToDo =
  | { kind: 'secret'; name: string; agent: string }
  | { kind: 'mcp'; agent: string; count: number }
  | { kind: 'routine'; agent: string; count: number };

/**
 * What the user still has to do: the secrets to enter, and the MCP servers
 * and routines a pack creates switched off, per installed agent.
 */
export function leftToDo(
  result: ApplyResponse,
  preview: ImportPreview | null,
  choices: Readonly<Record<string, AgentChoice>>,
): LeftToDo[] {
  const out: LeftToDo[] = [];
  const secrets = new Set<string>();
  for (const agent of result.agents) {
    if (!agent.agent || (agent.status !== 'created' && agent.status !== 'updated')) continue;
    for (const name of agent.secretsToProvide ?? []) {
      if (secrets.has(name)) continue;
      secrets.add(name);
      out.push({ kind: 'secret', name, agent: agent.agent });
    }
    const shown = preview?.agents.find((a) => a.sourceRef === agent.sourceRef);
    if (!shown) continue;
    const elements = shownChoice(shown, choices[shown.sourceRef]).elements;
    const mcp = shown.elements?.mcp?.count ?? 0;
    const routines = shown.elements?.routines?.count ?? 0;
    if (mcp > 0 && elements.mcp === true) out.push({ kind: 'mcp', agent: agent.agent, count: mcp });
    if (routines > 0 && elements.routines === true) out.push({ kind: 'routine', agent: agent.agent, count: routines });
  }
  return out;
}

/** Same rules as the host's `PACK_ID_RE` / `PACK_VERSION_RE` (`export.ts`, which the browser bundle does not load). */
const PACK_ID_RE = /^[a-z0-9-]{3,40}$/;
const PACK_VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?$/;

/** A pack id from its name: lowercase letters, digits and dashes. */
export function packIdOf(label: string): string {
  return slugOf(label).replace(/[._]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

/**
 * The body of `export/pack` and its preview, or `null` while the name, the
 * version or the selection is not valid. `include` holds only what the user
 * switched: the daemon fills the rest (memories from `exportMemoriesByDefault`).
 */
export function packExportBody(
  selected: readonly string[],
  label: string,
  version: string,
  include: Partial<PackExportInclude>,
): PackExportRequest | null {
  const name = label.trim();
  const id = packIdOf(name);
  if (!name || name.length > 100 || !PACK_ID_RE.test(id) || !PACK_VERSION_RE.test(version.trim())) return null;
  if (selected.length === 0 || selected.length > EXPORT_DIALOG_MAX) return null;
  return { agents: [...selected], pack: { id, label: name, version: version.trim() }, include };
}
