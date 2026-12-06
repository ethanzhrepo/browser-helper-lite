import { useCallback, useEffect, useRef, useState } from 'react';
import { browser, type Browser } from 'wxt/browser';
import { getTasks } from '../storage/db';
import { ACTIVE_STATUSES, AGENT_PORT_NAME, type AgentClientMessage, type AgentServerMessage, type AgentTask } from './types';

const KEEPALIVE_MS = 20_000;

export interface AgentTaskCallbacks {
  /** Called once a turn's reply has been stored in IndexedDB and is ready to reload. */
  onSettled: (task: AgentTask, meta: { continuedTaskId?: string }) => void | Promise<void>;
  /** Called when the background service appended a message directly (e.g. a consumed steer remark). */
  onMessagesChanged: (conversationId: string) => void | Promise<void>;
}

/**
 * Live agent tasks for the side panel: stored tasks of the conversation plus
 * updates pushed by the background agent service.
 */
export function useAgentTasks(conversationId: string | undefined, callbacks: AgentTaskCallbacks) {
  const [tasks, setTasks] = useState<Record<string, AgentTask>>({});
  /** Task ids whose reply is still being persisted or reloaded after leaving ACTIVE_STATUSES. */
  const [settlingIds, setSettlingIds] = useState<string[]>([]);
  const portRef = useRef<Browser.runtime.Port | undefined>(undefined);
  /** Messages sent while the port was reconnecting. */
  const queueRef = useRef<AgentClientMessage[]>([]);
  /** Task ids observed active over this port, to distinguish live completion from stored history. */
  const liveActiveRef = useRef(new Set<string>());
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  useEffect(() => {
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      const port = browser.runtime.connect({ name: AGENT_PORT_NAME });
      portRef.current = port;
      port.onMessage.addListener((message: AgentServerMessage) => {
        if (message.type === 'messagesChanged') {
          void callbacksRef.current.onMessagesChanged(message.conversationId);
          return;
        }
        if (message.type !== 'task') return;
        const task = message.task;
        setTasks((previous) => ({ ...previous, [task.id]: task }));
        if (ACTIVE_STATUSES.includes(task.status)) {
          liveActiveRef.current.add(task.id);
          return;
        }
        if (message.settled) {
          liveActiveRef.current.delete(task.id);
          setSettlingIds((previous) => (previous.includes(task.id) ? previous : [...previous, task.id]));
          void Promise.resolve(callbacksRef.current.onSettled(task, { continuedTaskId: message.continuedTaskId })).finally(() => {
            setSettlingIds((previous) => previous.filter((id) => id !== task.id));
          });
        } else if (liveActiveRef.current.has(task.id)) {
          // Terminal status broadcast before finishTask finishes storing the reply: wait for `settled`.
          setSettlingIds((previous) => (previous.includes(task.id) ? previous : [...previous, task.id]));
        }
      });
      // The service worker restarted: reconnect so updates keep flowing.
      port.onDisconnect.addListener(() => {
        if (portRef.current === port) portRef.current = undefined;
        liveActiveRef.current.clear();
        setSettlingIds([]);
        if (!disposed) retry = setTimeout(connect, 1000);
      });
      port.postMessage({ type: 'subscribe' } satisfies AgentClientMessage);
      for (const message of queueRef.current.splice(0)) port.postMessage(message);
    };
    connect();
    // Keeps the service worker awake while the panel waits on a task.
    const keepalive = setInterval(() => send({ type: 'ping' }), KEEPALIVE_MS);

    return () => {
      disposed = true;
      clearTimeout(retry);
      clearInterval(keepalive);
      portRef.current?.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!conversationId) return;
    void getTasks(conversationId).then((stored) =>
      setTasks((previous) => {
        const next = { ...previous };
        // Live updates win over what is stored.
        for (const task of stored) if (!next[task.id] || next[task.id]!.updatedAt < task.updatedAt) next[task.id] = task;
        return next;
      }),
    );
  }, [conversationId]);

  const send = useCallback((message: AgentClientMessage) => {
    try {
      if (!portRef.current) throw new Error('disconnected');
      portRef.current.postMessage(message);
    } catch {
      // Delivered once the port reconnects.
      if (message.type !== 'ping') queueRef.current.push(message);
    }
  }, []);

  /** Drops turns that were replaced (a new reply, an edited request), so they are no longer shown. */
  const forget = useCallback((gone: (task: AgentTask) => boolean) => {
    setTasks((previous) => Object.fromEntries(Object.entries(previous).filter(([, task]) => !gone(task))));
  }, []);

  const settling = Boolean(conversationId && settlingIds.some((id) => tasks[id]?.conversationId === conversationId));

  return { tasks, send, forget, settling };
}
