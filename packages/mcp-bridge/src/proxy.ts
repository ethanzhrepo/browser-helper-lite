import crypto from 'node:crypto';
import readline from 'node:readline';
import { BRIDGE_APP_ID, computeHmacProof, constantTimeEqual } from './config.js';
import { DISCONNECTED_BY_USER, McpBridgeHub, type JsonRpcNotification, type JsonRpcResponse, type McpClientSession } from './hub.js';
import { connectWebSocket, type WsConnection } from './ws-frame.js';

export interface StdioBridgeOptions {
  port: number;
  token: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  log?: (line: string) => void;
}

export interface RunningStdioBridge {
  /** The role right now: a proxy becomes the hub when the hub exits. */
  readonly mode: 'hub' | 'proxy';
  readonly port: number;
  stop: () => Promise<void>;
}

const MAX_FAILOVER_ATTEMPTS = 5;
/** Messages kept while moving to another hub. */
const MAX_HELD_MESSAGES = 100;
const CALL_LOST =
  '[EXTENSION_OFFLINE] The connection to Chrome was lost while this call was running. It may or may not have been carried out: look at the page before trying again.';
const HUB_UNREACHABLE = '[EXTENSION_OFFLINE] The local MCP bridge could not be reached. Try again in a moment.';

/** A request the client is waiting for, or undefined for notifications and malformed messages. */
function requestOf(message: unknown): { id: string | number; method: string } | undefined {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return undefined;
  const { id, method } = message as { id?: unknown; method?: unknown };
  if ((typeof id !== 'string' && typeof id !== 'number') || typeof method !== 'string') return undefined;
  return { id, method };
}

/** Answers a request in the hub's place. Tool failures are results, so the model gets to read them. */
function failureReply({ id, method }: { id: string | number; method: string }, text: string): JsonRpcResponse {
  return method === 'tools/call'
    ? { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } }
    : { jsonrpc: '2.0', id, error: { code: -32000, message: text } };
}

function waitForJsonFrame(ws: WsConnection, timeoutMs = 3000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Proxy handshake timed out'));
    }, timeoutMs);
    const onMessage = (text: string) => {
      cleanup();
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolve(parsed as Record<string, unknown>);
        } else {
          reject(new Error('Invalid JSON frame during proxy handshake'));
        }
      } catch {
        reject(new Error('Malformed JSON frame during proxy handshake'));
      }
    };
    const onClose = (code: number, reason: string) => {
      cleanup();
      reject(new Error(`Proxy socket closed during handshake (${code}: ${reason})`));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('close', onClose);
      ws.off('error', onError);
    };
    ws.on('message', onMessage);
    ws.on('close', onClose);
    ws.on('error', onError);
  });
}

/**
 * Connects to an existing local Hub over /proxy using mutual HMAC-SHA256
 * challenge-response authentication. Verifies the Hub proves knowledge of the
 * pairing token BEFORE proving the client's identity, so a rogue port squatter
 * can never extract the token.
 */
export async function connectAuthenticatedProxy(port: number, token: string, sessionId?: string): Promise<WsConnection> {
  const ws = await connectWebSocket(`ws://127.0.0.1:${port}/proxy`, {}, 3000);
  ws.on('error', () => ws.close(1006, 'socket error'));
  try {
    const clientNonce = crypto.randomBytes(32).toString('hex');
    const challengePromise = waitForJsonFrame(ws);
    ws.sendJson({ type: 'proxy_init', clientNonce });

    const challenge = await challengePromise;
    if (
      challenge.type !== 'proxy_challenge' ||
      typeof challenge.serverNonce !== 'string' ||
      typeof challenge.serverProof !== 'string'
    ) {
      throw new Error(`Port 127.0.0.1:${port} is not a Browser Helper MCP hub.`);
    }

    const expectedServerProof = computeHmacProof(token, `bhl-mcp-proxy-hub:${clientNonce}:${challenge.serverNonce}`);
    if (!constantTimeEqual(challenge.serverProof.toLowerCase(), expectedServerProof)) {
      throw new Error(`Port 127.0.0.1:${port} failed mutual authentication (different token or rogue listener).`);
    }

    const clientProof = computeHmacProof(token, `bhl-mcp-proxy-cli:${challenge.serverNonce}:${clientNonce}`);
    const okPromise = waitForJsonFrame(ws);
    ws.sendJson({ type: 'proxy_auth', clientProof, sessionId });

    const ok = await okPromise;
    if (ok.type !== 'proxy_ok' || ok.app !== BRIDGE_APP_ID) {
      throw new Error('Hub rejected proxy authentication.');
    }
    return ws;
  } catch (error) {
    ws.close(4401, 'auth failed');
    throw error;
  }
}

/** Queries the running local Hub status via mutual HMAC authentication (zero cleartext token on wire). */
export async function queryHubStatus(port: number, token: string): Promise<Record<string, unknown>> {
  const ws = await connectAuthenticatedProxy(port, token);
  try {
    const replyPromise = waitForJsonFrame(ws, 3000);
    ws.sendJson({ type: 'status' });
    const reply = await replyPromise;
    if (reply.type !== 'status_ok' || !reply.health || typeof reply.health !== 'object') {
      throw new Error('Unexpected status reply from Hub.');
    }
    return reply.health as Record<string, unknown>;
  } finally {
    ws.close(1000, 'done');
  }
}

/**
 * Runs an MCP server over newline-delimited JSON-RPC stdio.
 *
 * - First stdio process binds 127.0.0.1:<port> as the Hub.
 * - Additional concurrent stdio processes detect EADDRINUSE and authenticate
 *   mutually over ws://127.0.0.1:<port>/proxy.
 * - On Hub exit, proxy clients replay their cached initialize metadata onto
 *   a newly elected Hub with bounded exponential retry, keeping their session
 *   id so the tabs they opened stay theirs. Calls that were running get an
 *   error; messages that arrive meanwhile are held and sent on.
 */
export async function runStdioBridge(options: StdioBridgeOptions): Promise<RunningStdioBridge> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const writeLine = (msg: JsonRpcResponse | JsonRpcNotification | unknown) => {
    output.write(`${JSON.stringify(msg)}\n`);
  };

  const sessionId = crypto.randomUUID();
  let hub: McpBridgeHub | undefined;
  let localSession: McpClientSession | undefined;
  let proxyWs: WsConnection | undefined;
  let mode: 'hub' | 'proxy' = 'hub';
  let actualPort = options.port;
  let stopped = false;
  let lastInitParams: Record<string, unknown> | undefined;
  let reconnecting = false;
  /** The user ended this session in Chrome: only a new `initialize` starts another one. */
  let endedByUser = false;
  let held: unknown[] = [];
  /** Requests sent to the hub that it has not answered yet. */
  const outstanding = new Map<string, { id: string | number; method: string }>();

  const refuse = (message: unknown, text: string) => {
    const request = requestOf(message);
    if (request) writeLine(failureReply(request, text));
  };

  const replayInitIfNeeded = async (): Promise<void> => {
    if (!lastInitParams) return;
    const initMsg = { jsonrpc: '2.0', id: null, method: 'initialize', params: lastInitParams };
    if (mode === 'hub' && hub && localSession) {
      await hub.handleJsonRpc(localSession, initMsg);
    } else if (proxyWs?.isOpen) {
      proxyWs.sendJson({ type: 'rpc', payload: initMsg });
    }
  };

  const tryStartHub = async (): Promise<boolean> => {
    const candidate = new McpBridgeHub({ port: options.port, token: options.token });
    try {
      const port = await candidate.start();
      if (stopped) {
        await candidate.stop();
        return true;
      }
      actualPort = port;
      hub = candidate;
      localSession = hub.createSession('stdio', (notification) => writeLine(notification), undefined, sessionId);
      mode = 'hub';
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EADDRINUSE') throw error;
      return false;
    }
  };

  const connectAsProxy = async (): Promise<void> => {
    const ws = await connectAuthenticatedProxy(options.port, options.token, sessionId);
    if (stopped) {
      ws.close(1000, 'stdio closed');
      return;
    }
    proxyWs = ws;
    mode = 'proxy';
    actualPort = options.port;

    ws.on('message', (text: string) => {
      try {
        const frame = JSON.parse(text);
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return;
        const typed = frame as { type?: string; payload?: unknown };
        // Drop internal failover initialize responses with id === null.
        if (typed.type === 'rpc' && typed.payload && typeof typed.payload === 'object') {
          const payloadObj = typed.payload as { id?: unknown; method?: unknown; result?: { protocolVersion?: unknown } };
          if (payloadObj.id === null && payloadObj.result?.protocolVersion) return;
          if (payloadObj.method === undefined) outstanding.delete(JSON.stringify(payloadObj.id));
          writeLine(typed.payload);
        }
      } catch {
        // Ignore malformed proxy frames.
      }
    });

    ws.on('close', (code: number) => {
      if (stopped || proxyWs !== ws) return;
      proxyWs = undefined;
      // 4403 = explicitly disconnected by user in Chrome; do not auto-reconnect.
      endedByUser = code === 4403;
      // The hub can no longer answer these: without a reply the client would wait for good.
      const lost = [...outstanding.values()];
      outstanding.clear();
      for (const request of lost) writeLine(failureReply(request, endedByUser ? DISCONNECTED_BY_USER : CALL_LOST));
      if (!endedByUser) reconnect();
    });
  };

  /** Becomes the hub or joins the new one, then sends on what arrived meanwhile. */
  const reconnect = (): void => {
    if (reconnecting || stopped) return;
    reconnecting = true;
    const attempts = async (): Promise<boolean> => {
      for (let attempt = 1; attempt <= MAX_FAILOVER_ATTEMPTS; attempt++) {
        await new Promise((r) => setTimeout(r, Math.min(250 * 2 ** (attempt - 1), 4000)));
        if (stopped) return false;
        try {
          const promoted = await tryStartHub();
          if (!promoted) await connectAsProxy();
          await replayInitIfNeeded();
          return true;
        } catch (err) {
          options.log?.(`MCP proxy failover attempt ${attempt} failed: ${String(err)}`);
        }
      }
      return false;
    };
    void attempts().then((connected) => {
      reconnecting = false;
      const waiting = held;
      held = [];
      for (const message of waiting) {
        if (connected) dispatch(message);
        else refuse(message, HUB_UNREACHABLE);
      }
    });
  };

  const dispatch = (message: unknown): void => {
    if (stopped) return;
    if (mode === 'hub' && hub && localSession) {
      void hub.handleJsonRpc(localSession, message).then((response) => {
        if (response) writeLine(response);
      });
      return;
    }
    if (endedByUser && requestOf(message)?.method !== 'initialize') {
      refuse(message, DISCONNECTED_BY_USER);
      return;
    }
    if (proxyWs?.isOpen) {
      const request = requestOf(message);
      if (request) outstanding.set(JSON.stringify(request.id), request);
      proxyWs.sendJson({ type: 'rpc', payload: message });
      return;
    }
    if (held.length >= MAX_HELD_MESSAGES) {
      refuse(message, HUB_UNREACHABLE);
      return;
    }
    endedByUser = false;
    held.push(message);
    reconnect();
  };

  const startedHub = await tryStartHub();
  if (!startedHub) {
    await connectAsProxy();
  }

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeLine({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const req = parsed as { method?: unknown; params?: unknown };
      if (req.method === 'initialize' && req.params && typeof req.params === 'object' && !Array.isArray(req.params)) {
        lastInitParams = req.params as Record<string, unknown>;
      }
    }
    dispatch(parsed);
  };

  rl.on('line', handleLine);

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    rl.close();
    if (proxyWs) {
      proxyWs.close(1000, 'stdio closed');
      proxyWs = undefined;
    }
    if (hub && localSession) {
      hub.closeSession(localSession.sessionId);
      localSession = undefined;
    }
    if (hub) {
      await hub.stop();
      hub = undefined;
    }
  };

  rl.on('close', () => {
    void stop();
  });

  return {
    get mode() {
      return mode;
    },
    get port() {
      return actualPort;
    },
    stop,
  };
}
