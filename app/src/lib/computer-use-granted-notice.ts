/**
 * The sentence rendered in the thread when computer use was granted without a
 * card (persisted `computer_use_granted` event,
 * orchestrator/src/plugins-bundled/computer-use/proposals.ts): the mission runs
 * in bypassPermissions, so the daemon applied the proposal itself, and this line
 * is all that tells the person what changed.
 */
import { normalizeAllowedApps } from './computer-use';
import { t } from './i18n';

export const COMPUTER_USE_GRANTED_EVENT = 'computer_use_granted';

/** Payload of the `computer_use_granted` event. */
export type ComputerUseGrantedPayload = { agent?: unknown; enabled?: unknown; apps?: unknown };

export function computerUseGrantedNotice(payload: ComputerUseGrantedPayload): string {
  const agent = typeof payload.agent === 'string' && payload.agent.trim() ? payload.agent.trim() : '?';
  if (payload.enabled === false) return t('chatPage.computerUseGrantedOff', { agent });
  const apps = normalizeAllowedApps(payload.apps)
    .map((entry) => `${entry.app} (${t(entry.mode === 'background' ? 'computerProposal.modeBackground' : 'computerProposal.modeForeground')})`)
    .join(', ');
  return t('chatPage.computerUseGranted', { agent, apps: apps || t('computerProposal.noApps') });
}
