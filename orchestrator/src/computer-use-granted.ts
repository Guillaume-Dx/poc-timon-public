/**
 * The line a computer-use grant made without a card leaves in a mission's
 * conversation (`computer_use_granted`, rendered by
 * app/src/lib/computer-use-granted-notice.ts). Two paths write it for a
 * mission in bypassPermissions: `computer_use_propose`
 * (plugins-bundled/computer-use/proposals.ts) and `agent_update` /
 * `agent_create` widening the screen control fields
 * (plugins-bundled/agents/routes.ts). Without a card, this line is all that
 * tells the person what changed.
 */
import type { ComputerUseApp } from './agent-config.js';
import { bus } from './bus.js';
import { dbApi } from './db.js';

export const COMPUTER_USE_GRANTED_EVENT = 'computer_use_granted';

export type ComputerUseGrant = {
  agent: string;
  enabled: boolean;
  apps: ComputerUseApp[];
  before: { enabled: boolean; apps: ComputerUseApp[] };
  note: string | null;
};

/** Persisted, so it survives a reload, and published for the open thread. */
export function recordComputerUseGranted(missionId: string, grant: ComputerUseGrant): void {
  const payload = { ...grant, mode: 'bypassPermissions' };
  const event = dbApi.insertEvent(missionId, COMPUTER_USE_GRANTED_EVENT, payload);
  bus.publish({ kind: 'event', missionId, type: COMPUTER_USE_GRANTED_EVENT, timestamp: event.timestamp, payload });
}
