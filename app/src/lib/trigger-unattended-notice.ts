/**
 * The sentence rendered in the thread when an agent's trigger was created
 * switched on without a card (persisted `trigger_created_unattended` event,
 * orchestrator/src/plugins-bundled/triggers/routes.ts): the conversation runs
 * in Bypass, so this line is the only place the user learns what now runs on
 * their own. A trigger without a script carries an empty `scripts` list.
 */
import { t } from './i18n';

/** Payload of the `trigger_created_unattended` event. */
export type TriggerUnattendedPayload = { name?: unknown; scripts?: unknown };

const MAX_COMMAND = 120;

function commandLine(script: unknown): string | null {
  if (!script || typeof script !== 'object') return null;
  const { command, args } = script as { command?: unknown; args?: unknown };
  if (typeof command !== 'string' || !command.trim()) return null;
  const argv = Array.isArray(args) ? args.filter((a): a is string => typeof a === 'string') : [];
  const line = [command, ...argv].join(' ');
  return line.length > MAX_COMMAND ? `${line.slice(0, MAX_COMMAND - 1)}…` : line;
}

export function triggerUnattendedNotice(payload: TriggerUnattendedPayload): string {
  const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : '?';
  if (Array.isArray(payload.scripts) && payload.scripts.length === 0) return t('chatPage.triggerCreatedUnattendedNoScript', { name });
  const lines = (Array.isArray(payload.scripts) ? payload.scripts : []).map(commandLine).filter((l): l is string => l !== null);
  return t('chatPage.triggerCreatedUnattended', { name, scripts: lines.length ? lines.join(' · ') : '?' });
}
