/**
 * The guard on writes into another project's folder (TODO #1239, decision of
 * 28/11/2026): such a write, outside the mission's `write` extra folders,
 * waits for a person's confirmation on a conversation, and is refused at once
 * on a mission nobody watches (a Kanban task, a routine, a delegated mission).
 *
 * Except in `bypassPermissions` (decision of 30/11/2026): whoever picked "no
 * guard rail" meant it, and moving another tool's setup into Timon writes in
 * other folders on purpose. The write then goes through, attended or not, and
 * only leaves a line in the mission's thread.
 *
 * Two doors reach it:
 *   - `POST /api/permissions/write-guard`, called by claude's `PreToolUse`
 *     hook (`bin/write-guard-hook.mjs`) before EVERY write tool and shell
 *     command, in every permission mode: the hook asks, the guard decides
 *     from the mission's effective mode;
 *   - the permission gate of a session driver (ACP, pi), for the calls its
 *     agent chooses to ask about.
 * A backend that asks nothing mid-turn (codex, copilot, grok: `sandbox`) is
 * not interceptable here: its own sandbox and the fence keep it in its
 * folders, and the trace still records what got through.
 */
import { isAutonomousMission, missionWriteScope } from './agent.js';
import { bus } from './bus.js';
import { refusedByPersonMessage, toolCallProjectWrites, unattendedRefusalMessage, type ProjectWrite, type WriteScope } from './cross-project-writes.js';
import { dbApi } from './db.js';
import { missionPermissionState } from './mission-permission-mode.js';
import { requestPermission } from './permissions.js';
import { RESTRICTED } from './users/privileged-overrides.js';

export type WriteGuardVerdict =
  /** Not a write into another project: the backend decides as it always does. */
  | { decision: 'none' }
  /** A person allowed this very call. */
  | { decision: 'allow' }
  | { decision: 'deny'; message: string };

export type WriteGuardInput = {
  missionId: string;
  agent: string;
  toolName: string;
  input: unknown;
  toolUseId: string;
  signal?: AbortSignal;
  /** Cf. `RequestInput.retireAtOnce`: a session driver never re-asks the same call. */
  retireAtOnce?: boolean;
  /** Read from the running process by default; given by tests. */
  scope?: WriteScope | null;
};

/** The writes of a call that need a person: in another project, outside the extra folders. */
export function foreignWritesOf(scope: WriteScope | null, toolName: string, input: unknown): ProjectWrite[] {
  if (!scope) return [];
  return toolCallProjectWrites(scope, toolName, input).filter((w) => w.via === 'foreign');
}

type GuardEvent = 'cross_project_write_refused' | 'cross_project_write_unguarded';

/** Leaves the guard's answer in the mission's thread: the person learns of it with no card. */
function journal(input: WriteGuardInput, writes: readonly ProjectWrite[], type: GuardEvent): void {
  const payload = {
    tool_name: input.toolName,
    tool_use_id: input.toolUseId,
    writes: writes.map((w) => ({ project: w.project, path: w.path })),
  };
  try {
    const row = dbApi.insertEvent(input.missionId, type, payload);
    bus.publish({ kind: 'event', missionId: input.missionId, type, timestamp: row.timestamp, payload });
  } catch (err) {
    console.warn(`[cross-project] ${type} of ${input.missionId.slice(0, 8)} not journaled: ${(err as Error).message}`);
  }
}

/** Refuses the call of an unattended mission, and leaves the refusal in its thread. */
function refuseUnattended(input: WriteGuardInput, writes: readonly ProjectWrite[]): WriteGuardVerdict {
  journal(input, writes, 'cross_project_write_refused');
  console.log(
    `[cross-project] unattended mission ${input.missionId.slice(0, 8)} (${input.agent}) refused a write into `
    + `${[...new Set(writes.map((w) => w.project))].join(', ')}`,
  );
  return { decision: 'deny', message: unattendedRefusalMessage(writes) };
}

/**
 * Whether the mission really runs in `bypassPermissions`, as the composer shows
 * it (the authority only shapes `choices`). A mode it cannot read is a guarded
 * one: the guard never loosens on an error.
 */
function missionRunsInBypass(missionId: string): boolean {
  try {
    return missionPermissionState(missionId, RESTRICTED)?.mode === 'bypassPermissions';
  } catch (err) {
    console.warn(`[cross-project] permission mode of ${missionId.slice(0, 8)} unreadable: ${(err as Error).message}`);
    return false;
  }
}

/**
 * What to answer for one tool call. Never throws on a call it cannot read: a
 * call it does not understand is not a write it knows of (`none`).
 */
export async function crossProjectWriteGuard(input: WriteGuardInput): Promise<WriteGuardVerdict> {
  const scope = input.scope === undefined ? missionWriteScope(input.missionId) : input.scope;
  const writes = foreignWritesOf(scope, input.toolName, input.input);
  if (!writes.length) return { decision: 'none' };
  const mission = dbApi.getMission(input.missionId);
  if (mission && missionRunsInBypass(input.missionId)) {
    journal(input, writes, 'cross_project_write_unguarded');
    return { decision: 'none' };
  }
  if (!mission || isAutonomousMission(mission)) return refuseUnattended(input, writes);
  const decision = await requestPermission({
    mission_id: input.missionId,
    agent: input.agent,
    tool_name: input.toolName,
    input: input.input,
    tool_use_id: input.toolUseId,
    crossProject: writes,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.retireAtOnce ? { retireAtOnce: true } : {}),
  });
  if (decision.behavior === 'allow') return { decision: 'allow' };
  return { decision: 'deny', message: decision.message || refusedByPersonMessage(writes) };
}
