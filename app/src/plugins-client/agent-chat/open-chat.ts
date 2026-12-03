'use client';

/**
 * `openChat` (`@timon/ui`, client API 22): shows a mission in an agent-chat
 * card on screen, in place, instead of sending the person to `/chat`.
 *
 * The card that will show it may not be mounted: a stacked widget behind its
 * front tab is not painted. So the request goes through two hands: the widget
 * host (`widget-reach.ts`) knows which cards are on screen and brings the
 * chosen tab forward, and this module keeps the request until that card
 * mounts, or right away if it already is, and takes it (`takeChatRequest`).
 */

import { widgetHostReach } from '@/components/widget-host/widget-reach';
import { isValidAgentName } from '@/lib/agent-name-rule';
import { currentInstances, instanceModes, saveInstance, type AgentChatInstance } from './instances';

/** Placement id of an agent-chat card, before its instance id (`agent-chat.tsx`). */
export const AGENT_CHAT_CARD_PREFIX = 'plugin:@timon/agent-chat:';

export type OpenChatTarget = { agent: string; missionId?: string | null };

/** What a card is asked to show: its own spelling of the agent, and the mission or `null` for the agent's usual one. */
export type ChatRequest = { card: string; agent: string; missionId: string | null; seq: number };

/**
 * The card's spelling of `agent` when it already holds it (its own agent or a
 * sub-agent), else `null`. Case-insensitive, as the card's "+" excludes them:
 * one agent never gets two avatars on a card.
 */
export function cardSpelling(instance: AgentChatInstance, agent: string): string | null {
  const key = agent.toLowerCase();
  return instanceModes(instance).find((mode) => mode.value.toLowerCase() === key)?.value ?? null;
}

/** `instance` with `agent` added at the end of its avatars, as the card's "+" adds one. */
export function withSubAgent(instance: AgentChatInstance, agent: string): AgentChatInstance {
  return { ...instance, subAgents: [...instance.subAgents, { agent }] };
}

export type ChatCardChoice = { instance: AgentChatInstance; agent: string; added: boolean };

/**
 * The card to open `agent` in, among those on screen (`shown`, the host's
 * order): the first that holds it, else the first one with `agent` added
 * (`added`, to save). `null` when no agent-chat card is on screen.
 */
export function chooseChatCard(
  instances: readonly AgentChatInstance[],
  shown: readonly string[],
  agent: string,
): ChatCardChoice | null {
  const cards: AgentChatInstance[] = [];
  for (const id of shown) {
    if (!id.startsWith(AGENT_CHAT_CARD_PREFIX)) continue;
    // The creation card (`…:new`) has no instance and is skipped here.
    const instance = instances.find((i) => i.id === id.slice(AGENT_CHAT_CARD_PREFIX.length));
    if (instance) cards.push(instance);
  }
  for (const instance of cards) {
    const spelled = cardSpelling(instance, agent);
    if (spelled) return { instance, agent: spelled, added: false };
  }
  const first = cards[0];
  return first ? { instance: withSubAgent(first, agent), agent, added: true } : null;
}

// Pending request ──────────────────────────────────────────────────────

let pending: ChatRequest | null = null;
let seq = 0;
const listeners = new Set<() => void>();

/** The request meant for `card`, left in place: what a mounting card starts on, before its effect takes it. */
export function peekChatRequest(card: string): ChatRequest | null {
  return pending?.card === card ? pending : null;
}

/** Takes the request meant for `card`, once: a card that mounts again later must not replay it. */
export function takeChatRequest(card: string): ChatRequest | null {
  if (pending?.card !== card) return null;
  const request = pending;
  pending = null;
  return request;
}

export function subscribeChatRequests(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Opens `target.agent`'s conversation `target.missionId` (its usual one when
 * absent) in an agent-chat card on screen: its tab comes to the front, the
 * agent is added to it first when no card holds it. `true` when a card took
 * the request; `false`, synchronously, when none is on screen or the target is
 * not valid, so the caller can navigate itself. Plugins call it from plain
 * JavaScript, hence the checks on every field.
 */
export function openChat(target: OpenChatTarget): boolean {
  if (typeof target !== 'object' || target === null) return false;
  const { agent, missionId } = target as { agent?: unknown; missionId?: unknown };
  if (typeof agent !== 'string' || !isValidAgentName(agent)) return false;
  if (missionId !== undefined && missionId !== null && typeof missionId !== 'string') return false;
  const reach = widgetHostReach();
  if (!reach) return false;
  const choice = chooseChatCard(currentInstances(), reach.shown(), agent);
  if (!choice) return false;
  // Saved before the request is published: the card reads its avatars from
  // the store, and must hold the agent by the time it selects it.
  if (choice.added) void saveInstance(choice.instance);
  seq += 1;
  pending = { card: choice.instance.id, agent: choice.agent, missionId: missionId?.trim() || null, seq };
  reach.bringToFront(`${AGENT_CHAT_CARD_PREFIX}${choice.instance.id}`);
  for (const listener of listeners) listener();
  return true;
}

/** Test seam: module state must not leak from one test into the next. */
export function resetChatRequestsForTests(): void {
  pending = null;
  listeners.clear();
}
