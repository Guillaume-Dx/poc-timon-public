/**
 * What a mission running with no safeguards (`bypassPermissions`) sets up
 * without a card: the mode read from the mission, the thread line that says
 * what now runs, and what the agent reads back. Shared by the triggers and
 * the routines, whose rows are the same table.
 */
import type { Request } from 'express';
import { bus } from '../bus.js';
import { dbApi, type MissionRow } from '../db.js';
import { missionPermissionState } from '../mission-permission-mode.js';
import { viewerFromRequest } from '../users/identity.js';
import { missionOverrideAuthority } from '../users/privileged-overrides.js';
import { scopedDb } from '../users/scoped-db.js';
import type { ScriptPin, TriggerRow } from './store.js';

/** The mission event that tells the thread a script trigger was created without a card. */
export const TRIGGER_CREATED_UNATTENDED_EVENT = 'trigger_created_unattended';

const NO_SAFEGUARDS = 'without asking the user: this mission runs with no safeguards (bypassPermissions)';
const SCRIPTS_PINNED = 'What each script runs is fingerprinted as it is now: a file changed later is refused until '
  + 'the user approves it again (Triggers page).';
const TELL_THE_USER = 'Tell the user what you set up.';

/** What the agent reads after a trigger saved without a card: true to the switch it was saved with. */
export function unattendedMessage(enabled: boolean, scripts: boolean): string {
  if (enabled) {
    return scripts
      ? `Created and switched on ${NO_SAFEGUARDS} and its owner may run scripts. ${SCRIPTS_PINNED} ${TELL_THE_USER}`
      : `Created and switched on ${NO_SAFEGUARDS}. ${TELL_THE_USER}`;
  }
  return scripts
    ? `Created switched off, as asked, ${NO_SAFEGUARDS}. ${SCRIPTS_PINNED} It runs only once the user switches it on `
      + `(Triggers page). ${TELL_THE_USER}`
    : `Created switched off, as asked, ${NO_SAFEGUARDS}. It runs once switched on: by the user (Triggers page), or `
      + `by you while this mission runs with no safeguards. ${TELL_THE_USER}`;
}

/** Mission tokens are agents. Read from the credential, never from a header. */
function callerIsAgent(req: Request): boolean {
  return req.auth?.kind === 'api-token';
}

/** The mission's effective mode, read from the mission; no backend to resolve it against fails closed. */
export function missionBypasses(mission: MissionRow): boolean {
  try {
    return missionPermissionState(mission.id, missionOverrideAuthority(mission.id))?.mode === 'bypassPermissions';
  } catch {
    return false;
  }
}

/**
 * The caller's mission when it runs in `bypassPermissions` and its owner's
 * account is active, else null: what such a mission sets up needs no one to
 * switch it on, its shell already runs any command (maintainers' decision,
 * 30/11/2026). Read from the credential and the mission, never from the body.
 */
export function bypassMission(req: Request): MissionRow | null {
  if (!callerIsAgent(req)) return null;
  const missionId = req.auth?.missionId;
  const owner = req.auth?.user ?? null;
  if (!missionId || !owner || owner.status !== 'active') return null;
  const mission = scopedDb(viewerFromRequest(req)).getMission(missionId);
  return mission && missionBypasses(mission) ? mission : null;
}

/**
 * Tells the thread what now runs without anyone having switched it on: the
 * only place in the conversation the user learns it. Nothing to say for a
 * trigger saved off. A routine is a schedule trigger without a script.
 */
export function traceUnattended(
  mission: MissionRow, row: Pick<TriggerRow, 'id' | 'name' | 'source' | 'enabled'>, scripts: readonly ScriptPin[],
): void {
  if (row.enabled !== 1) return;
  const payload = {
    trigger_id: row.id, name: row.name, source: row.source, enabled: true,
    scripts: scripts.map((pin) => ({ command: pin.command, args: pin.args, cwd: pin.cwd })),
  };
  const event = dbApi.insertEvent(mission.id, TRIGGER_CREATED_UNATTENDED_EVENT, payload);
  bus.publish({ kind: 'event', missionId: mission.id, type: TRIGGER_CREATED_UNATTENDED_EVENT, timestamp: event.timestamp, payload });
}
