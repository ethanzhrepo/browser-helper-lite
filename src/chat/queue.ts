import type { AgentTask } from '../agent/types';
import type { ContextSnapshot, MessageImage, SavedCommand } from '../shared/types';

/** Maximum number of follow-up messages queued for a single conversation. */
export const MAX_QUEUED_MESSAGES = 10;

/** A message composed while a turn is running, waiting for its own turn (or an explicit steer). */
export interface QueuedMessage {
  id: string;
  /** Raw typed text (may be empty when contexts or images are attached). */
  text: string;
  /** Snapshot of the active page captured when the message was queued. */
  pageContext?: ContextSnapshot;
  /** Other tabs attached with @. */
  tabContexts: ContextSnapshot[];
  /** Selected page text attached to the message. */
  selection?: ContextSnapshot;
  images: MessageImage[];
  command?: SavedCommand;
  skills: { name: string; label: string }[];
  byVoice?: boolean;
}

export interface ConversationQueue {
  items: QueuedMessage[];
  /** Set when the preceding turn stopped or failed, so queued items wait for the user to send. */
  paused: boolean;
}

export type QueueMap = Record<string, ConversationQueue>;

/**
 * Steering mid-turn is offered only while a multi-step agent turn is actively
 * running (not plain chat, not paused, not waiting on a card).
 */
export function canSteerTask(task: AgentTask | undefined): boolean {
  return Boolean(task && task.status === 'running' && !task.chatOnly && task.steps.length > 0);
}

/** Only plain-text messages without attachments can steer a running turn mid-flight. */
export function canSteerItem(
  item: Pick<QueuedMessage, 'text' | 'pageContext' | 'tabContexts' | 'selection' | 'images' | 'command' | 'skills'>,
): boolean {
  return (
    Boolean(item.text.trim()) &&
    !item.pageContext &&
    item.tabContexts.length === 0 &&
    !item.selection &&
    item.images.length === 0 &&
    !item.command &&
    item.skills.length === 0
  );
}

/** All context snapshots carried by a queued message, in send order. */
export function queuedContexts(item: Pick<QueuedMessage, 'pageContext' | 'tabContexts' | 'selection'>): ContextSnapshot[] {
  return [...(item.pageContext ? [item.pageContext] : []), ...item.tabContexts, ...(item.selection ? [item.selection] : [])];
}

export function enqueueMessage(queues: QueueMap, conversationId: string, item: QueuedMessage): { queues: QueueMap; added: boolean } {
  const existing = queues[conversationId];
  const items = existing?.items ?? [];
  if (items.length >= MAX_QUEUED_MESSAGES) return { queues, added: false };
  return {
    queues: {
      ...queues,
      [conversationId]: { items: [...items, item], paused: false },
    },
    added: true,
  };
}

export function removeQueuedMessage(queues: QueueMap, conversationId: string, id: string): QueueMap {
  const existing = queues[conversationId];
  if (!existing) return queues;
  const items = existing.items.filter((item) => item.id !== id);
  if (items.length === existing.items.length) return queues;
  if (items.length === 0) return clearQueue(queues, conversationId);
  return { ...queues, [conversationId]: { ...existing, items } };
}

/** Takes a specific queued item (default: the first) to send now, and unpauses any items behind it. */
export function takeQueuedMessage(queues: QueueMap, conversationId: string, id?: string): { item?: QueuedMessage; queues: QueueMap } {
  const existing = queues[conversationId];
  if (!existing || existing.items.length === 0) return { queues };
  const index = id ? existing.items.findIndex((item) => item.id === id) : 0;
  if (index < 0) return { queues };
  const item = existing.items[index];
  const rest = [...existing.items.slice(0, index), ...existing.items.slice(index + 1)];
  const next = rest.length === 0 ? clearQueue(queues, conversationId) : { ...queues, [conversationId]: { items: rest, paused: false } };
  return { item, queues: next };
}

/** Stops queued messages from auto-sending after the current turn stopped or failed. */
export function pauseQueue(queues: QueueMap, conversationId: string): QueueMap {
  const existing = queues[conversationId];
  if (!existing || existing.items.length === 0 || existing.paused) return queues;
  return { ...queues, [conversationId]: { ...existing, paused: true } };
}

export function clearQueue(queues: QueueMap, conversationId: string): QueueMap {
  if (!(conversationId in queues)) return queues;
  const next = { ...queues };
  delete next[conversationId];
  return next;
}
