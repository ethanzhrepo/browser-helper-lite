import { describe, expect, it } from 'vitest';
import type { AgentTask } from '../../src/agent/types';
import {
  canSteerItem,
  canSteerTask,
  clearQueue,
  enqueueMessage,
  MAX_QUEUED_MESSAGES,
  pauseQueue,
  queuedContexts,
  removeQueuedMessage,
  takeQueuedMessage,
  type QueuedMessage,
  type QueueMap,
} from '../../src/chat/queue';

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: 't1',
    conversationId: 'c1',
    goal: 'test',
    anchorMessageId: 'm1',
    status: 'running',
    steps: [{ index: 1, actions: [] }],
    draft: '',
    usage: {},
    model: { connectionId: 'conn', modelId: 'm' },
    mode: 'auto',
    startTabId: 1,
    maxSteps: 30,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeItem(id: string, overrides: Partial<QueuedMessage> = {}): QueuedMessage {
  return {
    id,
    text: `message ${id}`,
    tabContexts: [],
    images: [],
    skills: [],
    ...overrides,
  };
}

describe('steer eligibility', () => {
  it('allows steering only while a multi-step agent turn is actively running', () => {
    expect(canSteerTask(makeTask())).toBe(true);
    expect(canSteerTask(undefined)).toBe(false);
    expect(canSteerTask(makeTask({ steps: [] }))).toBe(false);
    expect(canSteerTask(makeTask({ chatOnly: true }))).toBe(false);
    expect(canSteerTask(makeTask({ status: 'paused' }))).toBe(false);
    expect(canSteerTask(makeTask({ status: 'waiting', waiting: { kind: 'question', question: '?' } }))).toBe(false);
    expect(canSteerTask(makeTask({ status: 'done' }))).toBe(false);
    expect(canSteerTask(makeTask({ status: 'stopped' }))).toBe(false);
    expect(canSteerTask(makeTask({ status: 'failed' }))).toBe(false);
  });

  it('allows steering only for plain-text queued items without attachments', () => {
    expect(canSteerItem(makeItem('1'))).toBe(true);
    expect(canSteerItem(makeItem('2', { text: '   ' }))).toBe(false);
    expect(
      canSteerItem(makeItem('3', { pageContext: { kind: 'page', title: 'P', url: 'https://a.test', content: 'x', truncated: false, capturedAt: 1 } })),
    ).toBe(false);
    expect(
      canSteerItem(makeItem('4', { tabContexts: [{ kind: 'page', title: 'T', url: 'https://b.test', content: 'y', truncated: false, capturedAt: 1 }] })),
    ).toBe(false);
    expect(
      canSteerItem(makeItem('5', { selection: { kind: 'selection', title: 'S', url: 'https://a.test', content: 'z', truncated: false, capturedAt: 1 } })),
    ).toBe(false);
    expect(
      canSteerItem(makeItem('6', { images: [{ data: 'abc', mediaType: 'image/jpeg', width: 10, height: 10 }] })),
    ).toBe(false);
    expect(
      canSteerItem(makeItem('7', { command: { id: 'cmd', name: 'go', prompt: 'go', steps: [], createdAt: 1 } })),
    ).toBe(false);
    expect(canSteerItem(makeItem('8', { skills: [{ name: 'compare-prices', label: 'Compare prices' }] }))).toBe(false);
  });
});

describe('conversation message queue', () => {
  it('enqueues and dequeues FIFO per conversation and enforces the queue cap', () => {
    let queues: QueueMap = {};
    for (let i = 1; i <= MAX_QUEUED_MESSAGES; i += 1) {
      const res = enqueueMessage(queues, 'c1', makeItem(`q${i}`));
      expect(res.added).toBe(true);
      queues = res.queues;
    }
    const overflow = enqueueMessage(queues, 'c1', makeItem('overflow'));
    expect(overflow.added).toBe(false);
    expect(overflow.queues.c1?.items).toHaveLength(MAX_QUEUED_MESSAGES);

    // Another conversation has its own independent queue.
    const other = enqueueMessage(queues, 'c2', makeItem('other1'));
    expect(other.added).toBe(true);
    queues = other.queues;

    const first = takeQueuedMessage(queues, 'c1');
    expect(first.item?.id).toBe('q1');
    expect(first.queues.c1?.items[0]?.id).toBe('q2');
    expect(first.queues.c2?.items).toHaveLength(1);
  });

  it('pauses on stopped/failed turn and unpauses when the user sends or queues again', () => {
    let queues = enqueueMessage({}, 'c1', makeItem('q1')).queues;
    queues = enqueueMessage(queues, 'c1', makeItem('q2')).queues;

    queues = pauseQueue(queues, 'c1');
    expect(queues.c1?.paused).toBe(true);

    // Sending an item explicitly unpauses remaining items behind it.
    const sent = takeQueuedMessage(queues, 'c1', 'q1');
    expect(sent.item?.id).toBe('q1');
    expect(sent.queues.c1?.paused).toBe(false);
    expect(sent.queues.c1?.items.map((i) => i.id)).toEqual(['q2']);

    // Pausing again and queuing a new message while a new turn runs also unpauses.
    const pausedAgain = pauseQueue(sent.queues, 'c1');
    expect(pausedAgain.c1?.paused).toBe(true);
    const reEnqueued = enqueueMessage(pausedAgain, 'c1', makeItem('q3')).queues;
    expect(reEnqueued.c1?.paused).toBe(false);
    expect(reEnqueued.c1?.items.map((i) => i.id)).toEqual(['q2', 'q3']);
  });

  it('cleans up the conversation entry when the last item is removed or cleared', () => {
    let queues = enqueueMessage({}, 'c1', makeItem('q1')).queues;
    queues = removeQueuedMessage(queues, 'c1', 'q1');
    expect(queues.c1).toBeUndefined();

    queues = enqueueMessage({}, 'c1', makeItem('q1')).queues;
    queues = enqueueMessage(queues, 'c1', makeItem('q2')).queues;
    queues = clearQueue(queues, 'c1');
    expect(queues.c1).toBeUndefined();
  });

  it('collects contexts in page → tabs → selection order', () => {
    const page = { kind: 'page' as const, title: 'Page', url: 'https://p.test', content: 'p', truncated: false, capturedAt: 1 };
    const tab = { kind: 'page' as const, title: 'Tab', url: 'https://t.test', content: 't', truncated: false, capturedAt: 2 };
    const sel = { kind: 'selection' as const, title: 'Sel', url: 'https://p.test', content: 's', truncated: false, capturedAt: 3 };
    const item = makeItem('ctx', { pageContext: page, tabContexts: [tab], selection: sel });
    expect(queuedContexts(item)).toEqual([page, tab, sel]);
  });
});
