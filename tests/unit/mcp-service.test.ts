import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { McpStateSnapshot } from '../../src/mcp/protocol';
import { getMcpToken, updateSettings } from '../../src/storage/settings';

type Frame = Record<string, any>;
type Listener = (...args: any[]) => unknown;

/** A bridge as the extension sees it: the test plays the hub. */
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Frame[] = [];
  closed: { code: number; reason: string } | undefined;
  private listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  private emit(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = { code, reason };
    this.readyState = 3;
    this.emit('close', { code, reason });
  }
  open() {
    this.readyState = 1;
    this.emit('open', {});
  }
  receive(frame: Frame) {
    this.emit('message', { data: JSON.stringify(frame) });
  }
  has(type: string): Frame | undefined {
    return this.sent.find((frame) => frame.type === type);
  }
}

/** An event whose listeners the test calls itself. */
function fakeEvent() {
  const listeners: Listener[] = [];
  return { addListener: (l: Listener) => void listeners.push(l), removeListener: () => undefined, emit: (...args: unknown[]) => listeners.forEach((l) => l(...args)) };
}

const hmac = (token: string, text: string) => crypto.createHmac('sha256', token).update(text).digest('hex');

describe('MCP service', () => {
  let onConnect: ReturnType<typeof fakeEvent>;
  let onMessage: ReturnType<typeof fakeEvent>;
  let tabs: Map<number, { id: number; url: string }>;

  beforeEach(async () => {
    vi.resetModules();
    fakeBrowser.reset();
    FakeSocket.all = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    onConnect = fakeEvent();
    onMessage = fakeEvent();
    tabs = new Map([[7, { id: 7, url: 'https://shared.example/page' }]]);
    const target = fakeBrowser as unknown as Record<string, any>;
    Object.assign(target.runtime, { onConnect, onMessage, getManifest: () => ({ version: '0.0.0' }) });
    Object.assign(target.tabs, {
      get: async (id: number) => {
        if (!tabs.has(id)) throw new Error('No tab');
        return tabs.get(id);
      },
    });
    Object.assign(target.windows, { onRemoved: fakeEvent(), create: async () => ({ id: 50 }), remove: async () => undefined });
    target.permissions = { contains: async () => true };
    target.scripting = { executeScript: async () => [{ result: { status: 'ok', value: true } }] };
    target.action = undefined;
    target.debugger = undefined;
    target.i18n = { getUILanguage: () => 'en' };
  });
  afterEach(() => vi.unstubAllGlobals());

  /** Starts the service with MCP on, as after Chrome started its worker. */
  async function start() {
    const service = await import('../../src/background/mcp-service');
    service.registerMcpService();
    await updateSettings((s) => ({ ...s, mcp: { ...s.mcp, enabled: true } }));
    const socket = await nextSocket(0);
    let state: McpStateSnapshot | undefined;
    const post = fakeEvent();
    onConnect.emit({
      name: 'mcp',
      sender: { id: fakeBrowser.runtime.id, url: fakeBrowser.runtime.getURL('/options.html' as never) },
      postMessage: (message: { type: string; state: McpStateSnapshot }) => {
        if (message.type === 'mcp.state') state = message.state;
      },
      onDisconnect: fakeEvent(),
      onMessage: post,
    });
    return { service, socket, state: () => state!, ui: (message: Frame) => post.emit(message) };
  }
  const nextSocket = (index: number) => vi.waitFor(() => FakeSocket.all[index] ?? Promise.reject(new Error('No socket yet')));

  /** Plays a genuine hub: proves that it knows the token, then names its clients. */
  async function connect(socket: FakeSocket, activeClients: Frame[] = []) {
    socket.open();
    const token = (await getMcpToken())!;
    const { clientNonce } = socket.has('hello_init')!;
    const serverNonce = 'ab'.repeat(32);
    socket.receive({ type: 'hello_challenge', serverNonce, serverProof: hmac(token, `bhl-mcp-hub:${clientNonce}:${serverNonce}`) });
    await vi.waitFor(() => expect(socket.has('hello_auth')?.clientProof).toBe(hmac(token, `bhl-mcp-ext:${serverNonce}:${clientNonce}`)));
    socket.receive({ type: 'hello_ok', bridgeVersion: '0.1.0', hubPid: 1, activeClients });
    for (const client of activeClients) socket.receive({ type: 'session.open', ...client });
  }
  const client = (sessionId: string) => ({ sessionId, clientName: sessionId, transport: 'stdio' });

  it('takes no commands from a listener that skips the proof that it knows the token', async () => {
    const { socket, state } = await start();
    socket.open();
    socket.receive({ type: 'hello_ok', bridgeVersion: '0.1.0', hubPid: 1 });
    expect(socket.closed?.code).toBe(4401);
    expect(state().status).toBe('authError');
    socket.receive({ type: 'session.open', ...client('rogue') });
    socket.receive({ type: 'tool.call', requestId: 'r1', sessionId: 'rogue', tool: 'browser_list_tabs', args: {} });
    await new Promise((r) => setTimeout(r, 20));
    expect(state().sessions).toEqual([]);
    expect(socket.sent.map((frame) => frame.type)).toEqual(['hello_init']);
  });

  it('keeps the sessions when the user clicks Reconnect', async () => {
    const { socket, state, ui } = await start();
    await connect(socket, [client('claude')]);
    await vi.waitFor(() => expect(state().sessions.map((s) => s.sessionId)).toEqual(['claude']));
    const since = state().sessions[0]!.connectedAt;

    ui({ type: 'mcp.reconnect' });
    expect(socket.closed).toEqual({ code: 1000, reason: 'reconnecting' });
    expect(socket.has('session.terminated')).toBeUndefined();
    await connect(await nextSocket(1), [client('claude')]);
    await vi.waitFor(() => expect(state().status).toBe('connected'));
    expect(state().sessions).toMatchObject([{ sessionId: 'claude', connectedAt: since }]);
  });

  it('ends sessions for good when MCP is turned off', async () => {
    const { socket, state } = await start();
    await connect(socket, [client('claude')]);
    await vi.waitFor(() => expect(state().sessions).toHaveLength(1));
    await updateSettings((s) => ({ ...s, mcp: { ...s.mcp, enabled: false } }));
    await vi.waitFor(() => expect(socket.closed).toEqual({ code: 1000, reason: 'disabled' }));
    expect(socket.has('session.terminated')?.sessionId).toBe('claude');
    expect(state()).toMatchObject({ status: 'disabled', sessions: [] });
  });

  it('remembers shared tabs when Chrome restarts the worker, unless they left the site', async () => {
    const first = await start();
    tabs.set(8, { id: 8, url: 'https://other.example/' });
    expect(await first.service.toggleShareTabForMcp(7)).toBe(true);
    expect(await first.service.toggleShareTabForMcp(8)).toBe(true);

    tabs.get(8)!.url = 'https://moved.example/';
    vi.resetModules();
    const again = await import('../../src/background/mcp-service');
    again.registerMcpService();
    await vi.waitFor(() => expect(again.isTabSharedWithMcp(7)).toBe(true));
    expect(again.isTabSharedWithMcp(8)).toBe(false);
    // Sharing again takes it back, so nothing of it is left behind.
    expect(await again.toggleShareTabForMcp(7)).toBe(false);
    expect(await fakeBrowser.storage.session.get('mcp:sharedTabs:v1')).toEqual({ 'mcp:sharedTabs:v1': [] });
  });

  it('stops the agent that works in a tab, not one that only read it', async () => {
    const { socket, state } = await start();
    await connect(socket, [client('reader'), client('worker')]);
    await vi.waitFor(() => expect(state().sessions).toHaveLength(2));
    const { tabLeases } = await import('../../src/background/tab-leases');
    const { BrowserSession } = await import('../../src/agent/browser-session');
    vi.spyOn(BrowserSession.prototype, 'tabs', 'get').mockReturnValue(new Set([7]));

    tabLeases.tryAcquire(7, 'mcp:worker', 'worker');
    onMessage.emit({ type: 'agent.overlay', action: 'stop' }, { frameId: 0, tab: { id: 7 } });
    await vi.waitFor(() => expect(state().sessions.map((s) => s.sessionId)).toEqual(['reader']));

    // The side panel's assistant works there now: its Stop button is not ours.
    tabLeases.releaseAll('mcp:worker');
    tabLeases.tryAcquire(7, 'agent:t1', 'Assistant');
    onMessage.emit({ type: 'agent.overlay', action: 'stop' }, { frameId: 0, tab: { id: 7 } });
    await new Promise((r) => setTimeout(r, 20));
    expect(state().sessions).toHaveLength(1);
  });

  it('lets a request that waits for its turn be cancelled while another one is open', async () => {
    const { socket, state } = await start();
    await connect(socket, [client('a'), client('b')]);
    await vi.waitFor(() => expect(state().sessions).toHaveLength(2));
    await updateSettings((s) => ({ ...s, mcp: { ...s.mcp, tabScope: 'allAllowed' } }));
    tabs.set(8, { id: 8, url: 'https://other.example/' });
    const handOff = (sessionId: string, tabId: number) =>
      socket.receive({
        type: 'tool.call', requestId: `${sessionId}1`, sessionId, tool: 'browser_hand_off', args: { reason: 'login', message: 'Log in', tab_id: tabId },
      });
    handOff('a', 7);
    await vi.waitFor(() => expect(state().pendingWaits.map((w) => w.sessionId)).toEqual(['a']));
    handOff('b', 8);
    await vi.waitFor(() => expect(state().sessions.find((s) => s.sessionId === 'b')?.activeTool).toBe('browser_hand_off'));
    await new Promise((r) => setTimeout(r, 50));

    socket.receive({ type: 'tool.cancel', requestId: 'b1' });
    await vi.waitFor(() => expect(socket.sent.find((f) => f.requestId === 'b1' && f.type === 'tool.result')?.error.code).toBe('CANCELLED'));
    expect(state().pendingWaits.map((w) => w.sessionId)).toEqual(['a']);
  });
});
