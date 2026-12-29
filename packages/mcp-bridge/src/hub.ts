import crypto from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';
import { BRIDGE_APP_ID, BRIDGE_VERSION, computeHmacProof, constantTimeEqual } from './config.js';
import { FALLBACK_TOOLS, type FallbackToolDefinition } from './tools-fallback.js';
import {
  acceptWebSocket,
  MAX_WS_PAYLOAD_BYTES,
  PRE_AUTH_MAX_WS_PAYLOAD_BYTES,
  rejectHttpUpgrade,
  type WsConnection,
} from './ws-frame.js';

const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_HTTP_SESSIONS = 64;
const MAX_BATCH_REQUESTS = 20;
const HTTP_SESSION_IDLE_MS = 30 * 60_000;
const MAX_UNAUTH_WS_CONNECTIONS = 4;
const WS_HELLO_TIMEOUT_MS = 3_000;
const EXT_PING_INTERVAL_MS = 20_000;
const TOOL_CALL_TIMEOUT_MS = 15 * 60_000;
/**
 * How long after the hub started (or lost Chrome) a tool call waits for the extension. While no hub runs, the
 * extension only looks for one every 30 seconds, so an agent's first calls would otherwise fail for no reason.
 */
const EXTENSION_GRACE_MS = 35_000;
const SESSION_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const DISCONNECTED_BY_USER = '[MCP_DISABLED] This session was disconnected by the user in Chrome.';
const EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;
const NONCE_RE = /^[0-9a-f]{32,128}$/i;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface McpClientSession {
  sessionId: string;
  clientName: string;
  clientVersion?: string;
  transport: 'stdio' | 'http';
  initialized: boolean;
  revoked: boolean;
  lastActivityAt: number;
  sendNotification: (notification: JsonRpcNotification) => void;
  sseResponses: Set<http.ServerResponse>;
  onRevoked?: () => void;
}

interface PendingToolCall {
  requestId: string;
  rpcId: string | number | null;
  sessionId: string;
  progressToken?: string | number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: { ok: boolean; content?: unknown[]; error?: { code: string; message: string; freshView?: string } }) => void;
}

export interface HubOptions {
  port: number;
  token: string;
  /** Default false: /ext strictly requires a valid chrome-extension://<32-char-id> Origin header. */
  allowNonExtensionOrigin?: boolean;
  /** How long a tool call waits for an extension that has not connected yet (default 35 s). */
  extensionGraceMs?: number;
  /** How long a tool call may take before it is cancelled (default 15 min). */
  toolCallTimeoutMs?: number;
  /** Optional hook called when the extension connects or disconnects. */
  onExtensionState?: (connected: boolean) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeClientText(value: unknown, maxLen: number): string {
  // Strip control characters and Unicode bidi overrides so external clients cannot spoof UI/notifications.
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, maxLen);
}

function parseSafePathname(rawUrl: string | undefined): string | undefined {
  const raw = rawUrl ?? '/';
  if (!raw.startsWith('/') || raw.startsWith('//')) return undefined;
  try {
    return new URL(raw, 'http://127.0.0.1').pathname;
  } catch {
    return undefined;
  }
}

/**
 * Loopback-only MCP Hub binding strictly to 127.0.0.1.
 *
 * Endpoints:
 * - WS  /ext    : Mutual HMAC-SHA256 authenticated Chrome extension channel
 * - WS  /proxy  : Mutual HMAC-SHA256 authenticated local stdio proxy & status channel (no Origin allowed)
 * - HTTP /mcp   : Streamable HTTP MCP transport (no Origin allowed, Bearer token required)
 * - HTTP /health: Authenticated health probe (no Origin allowed, Bearer token required)
 */
export class McpBridgeHub {
  private server: http.Server | undefined;
  private boundPort: number;
  private extWs: WsConnection | undefined;
  private extPingTimer: ReturnType<typeof setInterval> | undefined;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private tools: FallbackToolDefinition[] = FALLBACK_TOOLS;
  private readonly sessions = new Map<string, McpClientSession>();
  private readonly pendingCalls = new Map<string, PendingToolCall>();
  private readonly proxySockets = new Set<WsConnection>();
  private readonly unauthedSockets = new Set<WsConnection>();
  private callSeq = 0;
  /** When Chrome was last known to be away; 0 once the user turned MCP off, so calls fail at once. */
  private offlineSince = Date.now();
  private readonly extensionWaiters = new Set<(connected: boolean) => void>();
  /** Calls held until the extension connects; they can be cancelled meanwhile. */
  private readonly heldCalls = new Set<{ sessionId: string; rpcId: string | number | null; cancelled: boolean }>();

  constructor(private readonly options: HubOptions) {
    this.boundPort = options.port;
  }

  get port(): number {
    return this.boundPort;
  }

  get extensionConnected(): boolean {
    return Boolean(this.extWs?.isOpen);
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort;
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal Server Error' }));
        }
      });
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    server.maxHeadersCount = 64;
    server.maxConnections = 128;

    server.on('upgrade', (req, socket, head) => {
      try {
        this.handleUpgrade(req, socket as net.Socket, head);
      } catch {
        rejectHttpUpgrade(socket as net.Socket, 400, 'Bad Request');
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (address && typeof address === 'object') this.boundPort = address.port;
    this.server = server;
    this.offlineSince = Date.now();

    this.sweepTimer = setInterval(() => this.evictIdleHttpSessions(), 60_000);
    this.sweepTimer.unref?.();
    return this.boundPort;
  }

  async stop(): Promise<void> {
    if (this.extPingTimer) {
      clearInterval(this.extPingTimer);
      this.extPingTimer = undefined;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const pending of this.pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: { code: 'EXTENSION_OFFLINE', message: 'MCP bridge shut down.' } });
    }
    this.pendingCalls.clear();
    for (const done of [...this.extensionWaiters]) done(false);
    for (const session of this.sessions.values()) {
      for (const sse of session.sseResponses) sse.end();
      session.sseResponses.clear();
    }
    this.sessions.clear();
    for (const ws of [...this.unauthedSockets]) ws.close(1001, 'hub shutting down');
    this.unauthedSockets.clear();
    for (const ws of [...this.proxySockets]) ws.close(1001, 'hub shutting down');
    this.proxySockets.clear();
    this.extWs?.close(1001, 'hub shutting down');
    this.extWs = undefined;
    const srv = this.server;
    this.server = undefined;
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private evictIdleHttpSessions(): void {
    const now = Date.now();
    for (const session of [...this.sessions.values()]) {
      if (session.transport === 'http' && session.sseResponses.size === 0 && now - session.lastActivityAt > HTTP_SESSION_IDLE_MS) {
        this.closeSession(session.sessionId);
      }
    }
  }

  private healthSummary() {
    return {
      ok: true,
      app: BRIDGE_APP_ID,
      version: BRIDGE_VERSION,
      pid: process.pid,
      port: this.boundPort,
      extensionConnected: this.extensionConnected,
      sessionCount: this.sessions.size,
      // Do not expose raw sessionIds on /health so another caller cannot target another session.
      clients: [...this.sessions.values()]
        .filter((s) => s.initialized)
        .map((s) => ({ clientName: s.clientName, transport: s.transport })),
    };
  }

  /** Resolves true once the extension is connected, false when it stays away for the grace period. */
  private waitForExtension(): Promise<boolean> {
    if (this.extWs?.isOpen) return Promise.resolve(true);
    const left = this.offlineSince + (this.options.extensionGraceMs ?? EXTENSION_GRACE_MS) - Date.now();
    if (left <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (connected: boolean) => {
        clearTimeout(timer);
        this.extensionWaiters.delete(done);
        resolve(connected);
      };
      const timer = setTimeout(() => done(false), left);
      this.extensionWaiters.add(done);
    });
  }

  /** The live catalog can be newer than ours (the extension updates by itself): clients that listed tools list them again. */
  private adoptTools(tools: FallbackToolDefinition[]): void {
    if (JSON.stringify(tools) === JSON.stringify(this.tools)) return;
    this.tools = tools;
    for (const session of this.sessions.values()) {
      if (session.initialized && !session.revoked) {
        session.sendNotification({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      }
    }
  }

  // ---- Local stdio & HTTP session API ----

  /**
   * `preferredId` lets a stdio client keep its session id when it moves to a
   * new hub, so the extension still knows which tabs are its own.
   */
  createSession(
    transport: 'stdio' | 'http',
    sendNotification: (n: JsonRpcNotification) => void,
    onRevoked?: () => void,
    preferredId?: string,
  ): McpClientSession {
    const sessionId = preferredId && !this.sessions.has(preferredId) ? preferredId : crypto.randomUUID();
    const session: McpClientSession = {
      sessionId,
      clientName: 'mcp-client',
      transport,
      initialized: false,
      revoked: false,
      lastActivityAt: Date.now(),
      sendNotification,
      sseResponses: new Set(),
      onRevoked,
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  closeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    for (const sse of session.sseResponses) {
      try {
        sse.end();
      } catch {
        // Ignore stream close errors.
      }
    }
    session.sseResponses.clear();
    for (const [reqId, pending] of this.pendingCalls.entries()) {
      if (pending.sessionId === sessionId) {
        clearTimeout(pending.timer);
        this.pendingCalls.delete(reqId);
        pending.resolve({ ok: false, error: { code: 'CANCELLED', message: 'Session closed.' } });
      }
    }
    if (session.initialized && this.extWs?.isOpen) {
      this.extWs.sendJson({ type: 'session.close', sessionId });
    }
  }

  async handleJsonRpc(session: McpClientSession, message: unknown): Promise<JsonRpcResponse | null> {
    session.lastActivityAt = Date.now();
    if (!isPlainObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
      };
    }

    const req = message as unknown as JsonRpcRequest;
    const isNotification = req.id === undefined;
    const id = req.id ?? null;

    if (session.revoked && req.method !== 'initialize') {
      return isNotification
        ? null
        : {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: DISCONNECTED_BY_USER }],
            },
          };
    }

    switch (req.method) {
      case 'initialize': {
        const params = isPlainObject(req.params) ? req.params : {};
        const clientInfo = isPlainObject(params.clientInfo) ? params.clientInfo : {};
        const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
        const protocolVersion = (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
          ? requestedVersion
          : SUPPORTED_MCP_PROTOCOL_VERSIONS[0];

        const cleanName = sanitizeClientText(clientInfo.name, 80);
        if (cleanName) session.clientName = cleanName;
        const cleanVer = sanitizeClientText(clientInfo.version, 40);
        if (cleanVer) session.clientVersion = cleanVer;
        session.initialized = true;
        session.revoked = false;

        if (this.extWs?.isOpen) {
          this.extWs.sendJson({
            type: 'session.open',
            sessionId: session.sessionId,
            clientName: session.clientName,
            clientVersion: session.clientVersion,
            transport: session.transport,
          });
        }

        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: true },
            },
            serverInfo: {
              name: BRIDGE_APP_ID,
              version: BRIDGE_VERSION,
            },
          },
        };
      }

      case 'notifications/initialized':
        return null;

      case 'ping':
        return isNotification ? null : { jsonrpc: '2.0', id, result: {} };

      case 'notifications/cancelled': {
        const params = isPlainObject(req.params) ? req.params : {};
        if (params.requestId !== undefined) {
          for (const held of this.heldCalls) {
            if (held.sessionId === session.sessionId && String(held.rpcId) === String(params.requestId)) held.cancelled = true;
          }
          for (const pending of this.pendingCalls.values()) {
            if (pending.sessionId === session.sessionId && String(pending.rpcId) === String(params.requestId)) {
              if (this.extWs?.isOpen) {
                this.extWs.sendJson({
                  type: 'tool.cancel',
                  requestId: pending.requestId,
                  reason: typeof params.reason === 'string' ? params.reason.slice(0, 200) : undefined,
                });
              }
            }
          }
        }
        return null;
      }

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: this.tools },
        };

      case 'tools/call': {
        if (!session.initialized) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32002, message: 'Session not initialized. Call initialize before tools/call.' },
          };
        }
        const params = isPlainObject(req.params) ? req.params : {};
        if (typeof params.name !== 'string' || !params.name) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name.' } };
        }
        const held = { sessionId: session.sessionId, rpcId: id, cancelled: false };
        this.heldCalls.add(held);
        const connected = await this.waitForExtension();
        this.heldCalls.delete(held);
        if (held.cancelled || session.revoked || this.sessions.get(session.sessionId) !== session) {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: '[CANCELLED] The call was cancelled before Chrome connected.' }] },
          };
        }
        if (!connected || !this.extWs?.isOpen) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `[EXTENSION_OFFLINE] Browser Helper Lite is not connected on 127.0.0.1:${this.boundPort}. Open Chrome, go to Browser Helper Lite > Settings > MCP, and turn on "Enable external MCP control".`,
                },
              ],
            },
          };
        }

        const meta = isPlainObject(params._meta) ? params._meta : undefined;
        const progressToken =
          typeof meta?.progressToken === 'string' || typeof meta?.progressToken === 'number' ? meta.progressToken : undefined;
        const requestId = `req_${++this.callSeq}_${crypto.randomBytes(4).toString('hex')}`;

        const toolResult = await new Promise<{
          ok: boolean;
          content?: unknown[];
          error?: { code: string; message: string; freshView?: string };
        }>((resolve) => {
          const timer = setTimeout(() => {
            if (this.pendingCalls.delete(requestId)) {
              // Otherwise its approval popup stays open, and the user could still approve a call the client has given up on.
              this.extWs?.sendJson({ type: 'tool.cancel', requestId, reason: 'timed out' });
              resolve({ ok: false, error: { code: 'APPROVAL_TIMEOUT', message: 'MCP tool call timed out waiting for Chrome.' } });
            }
          }, this.options.toolCallTimeoutMs ?? TOOL_CALL_TIMEOUT_MS);

          this.pendingCalls.set(requestId, {
            requestId,
            rpcId: id,
            sessionId: session.sessionId,
            progressToken,
            timer,
            resolve,
          });
          this.extWs!.sendJson({
            type: 'tool.call',
            requestId,
            sessionId: session.sessionId,
            tool: params.name,
            args: isPlainObject(params.arguments) ? params.arguments : {},
          });
        });

        if (toolResult.ok) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: toolResult.content ?? [{ type: 'text', text: 'ok' }],
              isError: false,
            },
          };
        }
        const err = toolResult.error ?? { code: 'ACTION_ERROR', message: 'Tool call failed.' };
        const text = err.freshView ? `[${err.code}] ${err.message}\n\n${err.freshView}` : `[${err.code}] ${err.message}`;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text }],
          },
        };
      }

      default:
        if (isNotification) return null;
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
    }
  }

  // ---- HTTP Security & Routing ----

  private isAllowedHost(req: http.IncomingMessage): boolean {
    const host = String(req.headers.host ?? '').trim().toLowerCase();
    return host === `127.0.0.1:${this.boundPort}` || host === `localhost:${this.boundPort}`;
  }

  private hasValidBearer(req: http.IncomingMessage): boolean {
    const auth = String(req.headers.authorization ?? '').trim();
    if (!auth.toLowerCase().startsWith('bearer ')) return false;
    const provided = auth.slice(7).trim();
    return Boolean(provided) && constantTimeEqual(provided, this.options.token);
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.isAllowedHost(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden host header' }));
      return;
    }

    // Browser pages MUST NEVER reach HTTP endpoints (blocks CSRF and cross-origin probes).
    if (req.headers.origin !== undefined) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Browser Origin header is not allowed on local MCP HTTP endpoints.' }));
      return;
    }

    const pathname = parseSafePathname(req.url);
    if (!pathname) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bad Request' }));
      return;
    }

    if (!this.hasValidBearer(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(this.healthSummary()));
      return;
    }

    if (pathname === '/mcp') {
      await this.handleStreamableHttpMcp(req, res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  }

  private async handleStreamableHttpMcp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const headerSessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : undefined;
    const existing = headerSessionId ? this.sessions.get(headerSessionId) : undefined;
    // Strictly isolate HTTP transport from stdio sessions so an HTTP caller cannot hijack a stdio session.
    const httpSession = existing && existing.transport === 'http' ? existing : undefined;

    if (req.method === 'DELETE') {
      if (!httpSession) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Session not found' }));
        return;
      }
      this.closeSession(httpSession.sessionId);
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET') {
      if (!httpSession) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing or unknown Mcp-Session-Id header' }));
        return;
      }
      httpSession.lastActivityAt = Date.now();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Mcp-Session-Id': httpSession.sessionId,
      });
      res.write(': connected\n\n');
      httpSession.sseResponses.add(res);
      const cleanup = () => httpSession.sseResponses.delete(res);
      req.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    let bodyText: string;
    try {
      bodyText = await readBody(req, MAX_HTTP_BODY_BYTES);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Payload too large' }));
      }
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }

    if (Array.isArray(payload) && (payload.length === 0 || payload.length > MAX_BATCH_REQUESTS)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid batch size.' } }));
      return;
    }

    const isInit = !Array.isArray(payload) && isPlainObject(payload) && payload.method === 'initialize';
    let session = httpSession;

    if (!session) {
      if (headerSessionId) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unknown MCP session' }));
        return;
      }
      if (!isInit) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32002, message: 'Initialize a session first.' } }));
        return;
      }
      this.evictIdleHttpSessions();
      const httpCount = [...this.sessions.values()].filter((s) => s.transport === 'http').length;
      if (httpCount >= MAX_HTTP_SESSIONS) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Too many active HTTP MCP sessions' }));
        return;
      }
      session = this.createSession('http', (notification) => {
        const frame = `event: message\ndata: ${JSON.stringify(notification)}\n\n`;
        for (const sse of [...session!.sseResponses]) {
          try {
            sse.write(frame);
          } catch {
            session!.sseResponses.delete(sse);
          }
        }
      });
    }

    const messages = Array.isArray(payload) ? payload : [payload];
    const responses: JsonRpcResponse[] = [];
    for (const msg of messages) {
      const response = await this.handleJsonRpc(session, msg);
      if (response) responses.push(response);
    }

    if (responses.length === 0) {
      res.writeHead(202, { 'Mcp-Session-Id': session.sessionId });
      res.end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Mcp-Session-Id': session.sessionId,
    });
    res.end(JSON.stringify(Array.isArray(payload) ? responses : responses[0]));
  }

  // ---- WebSocket Upgrade Security & Routing ----

  private handleUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): void {
    if (!this.isAllowedHost(req)) {
      rejectHttpUpgrade(socket, 403, 'Forbidden host');
      return;
    }
    const pathname = parseSafePathname(req.url);
    if (!pathname) {
      rejectHttpUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (pathname === '/ext') {
      const origin = String(req.headers.origin ?? '');
      if (!this.options.allowNonExtensionOrigin && !EXTENSION_ORIGIN_RE.test(origin)) {
        rejectHttpUpgrade(socket, 403, 'Forbidden Origin');
        return;
      }
      if (this.unauthedSockets.size >= MAX_UNAUTH_WS_CONNECTIONS) {
        rejectHttpUpgrade(socket, 429, 'Too Many Connections');
        return;
      }
      const ws = acceptWebSocket(req, socket, head, { maxPayloadBytes: PRE_AUTH_MAX_WS_PAYLOAD_BYTES });
      if (ws) this.attachExtensionSocket(ws);
      return;
    }

    if (pathname === '/proxy') {
      if (req.headers.origin !== undefined) {
        rejectHttpUpgrade(socket, 403, 'Forbidden Origin');
        return;
      }
      if (this.unauthedSockets.size >= MAX_UNAUTH_WS_CONNECTIONS) {
        rejectHttpUpgrade(socket, 429, 'Too Many Connections');
        return;
      }
      const ws = acceptWebSocket(req, socket, head, { maxPayloadBytes: PRE_AUTH_MAX_WS_PAYLOAD_BYTES });
      if (ws) this.attachProxySocket(ws);
      return;
    }

    rejectHttpUpgrade(socket, 404, 'Not Found');
  }

  private attachExtensionSocket(ws: WsConnection): void {
    this.unauthedSockets.add(ws);
    let stage: 'init' | 'challenge' | 'authed' = 'init';
    let clientNonce = '';
    let serverNonce = '';

    ws.on('error', () => {
      ws.close(1006, 'socket error');
    });

    const helloTimer = setTimeout(() => {
      if (stage !== 'authed') {
        ws.sendJson({ type: 'hello_error', code: 'UNAUTHORIZED', message: 'Handshake timed out.' });
        ws.close(4401, 'hello timeout');
      }
    }, WS_HELLO_TIMEOUT_MS);

    ws.on('message', (text: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        ws.close(1002, 'invalid json');
        return;
      }
      if (!isPlainObject(parsed)) {
        ws.close(1002, 'expected json object');
        return;
      }
      const msg = parsed;

      if (stage === 'init') {
        if (msg.type !== 'hello_init' || msg.protocolVersion !== 1 || typeof msg.clientNonce !== 'string' || !NONCE_RE.test(msg.clientNonce)) {
          clearTimeout(helloTimer);
          ws.sendJson({ type: 'hello_error', code: 'UNAUTHORIZED', message: 'Invalid hello_init handshake.' });
          ws.close(4401, 'invalid hello_init');
          return;
        }
        clientNonce = msg.clientNonce;
        serverNonce = crypto.randomBytes(32).toString('hex');
        const serverProof = computeHmacProof(this.options.token, `bhl-mcp-hub:${clientNonce}:${serverNonce}`);
        stage = 'challenge';
        ws.sendJson({ type: 'hello_challenge', serverNonce, serverProof });
        return;
      }

      if (stage === 'challenge') {
        clearTimeout(helloTimer);
        if (msg.type !== 'hello_auth' || typeof msg.clientProof !== 'string' || !/^[0-9a-f]{64}$/i.test(msg.clientProof)) {
          ws.sendJson({ type: 'hello_error', code: 'UNAUTHORIZED', message: 'Invalid hello_auth message.' });
          ws.close(4401, 'invalid hello_auth');
          return;
        }
        const expected = computeHmacProof(this.options.token, `bhl-mcp-ext:${serverNonce}:${clientNonce}`);
        if (!constantTimeEqual(msg.clientProof.toLowerCase(), expected)) {
          ws.sendJson({ type: 'hello_error', code: 'UNAUTHORIZED', message: 'Pairing token mismatch.' });
          ws.close(4401, 'unauthorized');
          return;
        }
        stage = 'authed';
        this.unauthedSockets.delete(ws);
        ws.setMaxPayloadBytes(MAX_WS_PAYLOAD_BYTES);

        if (this.extWs && this.extWs !== ws) {
          this.extWs.close(1000, 'replaced by newer extension connection');
        }
        this.extWs = ws;
        if (Array.isArray(msg.tools) && msg.tools.length > 0 && msg.tools.every((t) => isPlainObject(t) && typeof t.name === 'string')) {
          this.adoptTools(msg.tools as unknown as FallbackToolDefinition[]);
        }
        const activeClients = [...this.sessions.values()]
          .filter((s) => s.initialized && !s.revoked)
          .map((s) => ({
            sessionId: s.sessionId,
            clientName: s.clientName,
            clientVersion: s.clientVersion,
            transport: s.transport,
          }));

        ws.sendJson({
          type: 'hello_ok',
          bridgeVersion: BRIDGE_VERSION,
          hubPid: process.pid,
          activeClients,
        });

        for (const client of activeClients) {
          ws.sendJson({ type: 'session.open', ...client });
        }

        if (this.extPingTimer) clearInterval(this.extPingTimer);
        this.extPingTimer = setInterval(() => {
          if (this.extWs?.isOpen) this.extWs.sendJson({ type: 'ping', ts: Date.now() });
        }, EXT_PING_INTERVAL_MS);

        for (const done of [...this.extensionWaiters]) done(true);
        this.options.onExtensionState?.(true);
        return;
      }

      switch (msg.type) {
        case 'ping':
          ws.sendJson({ type: 'pong', ts: Date.now() });
          break;
        case 'pong':
          break;
        case 'tool.progress': {
          const pending = typeof msg.requestId === 'string' ? this.pendingCalls.get(msg.requestId) : undefined;
          const session = pending ? this.sessions.get(pending.sessionId) : undefined;
          if (pending && session && pending.progressToken !== undefined) {
            session.sendNotification({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: {
                progressToken: pending.progressToken,
                progress: 1,
                message: sanitizeClientText(msg.message ?? msg.status ?? '', 300),
              },
            });
          }
          break;
        }
        case 'tool.result': {
          const reqId = typeof msg.requestId === 'string' ? msg.requestId : '';
          const pending = this.pendingCalls.get(reqId);
          if (!pending) break;
          clearTimeout(pending.timer);
          this.pendingCalls.delete(reqId);
          pending.resolve({
            ok: Boolean(msg.ok),
            content: Array.isArray(msg.content) ? msg.content : undefined,
            error: isPlainObject(msg.error) ? (msg.error as { code: string; message: string; freshView?: string }) : undefined,
          });
          break;
        }
        case 'session.terminated': {
          const sid = typeof msg.sessionId === 'string' ? msg.sessionId : '';
          const reason = sanitizeClientText(msg.reason ?? 'Session disconnected by user.', 200);
          for (const [reqId, pending] of this.pendingCalls.entries()) {
            if (pending.sessionId === sid) {
              clearTimeout(pending.timer);
              this.pendingCalls.delete(reqId);
              pending.resolve({ ok: false, error: { code: 'MCP_DISABLED', message: reason } });
            }
          }
          const target = this.sessions.get(sid);
          if (target) {
            target.revoked = true;
            if (target.transport === 'http') {
              // Permanently invalidate HTTP session so the client must re-initialize.
              this.closeSession(sid);
            } else {
              target.onRevoked?.();
            }
          }
          break;
        }
      }
    });

    ws.on('close', (code: number, reason: string) => {
      clearTimeout(helloTimer);
      this.unauthedSockets.delete(ws);
      if (this.extWs === ws) {
        this.extWs = undefined;
        this.offlineSince = code === 1000 && reason === 'disabled' ? 0 : Date.now();
        if (this.extPingTimer) {
          clearInterval(this.extPingTimer);
          this.extPingTimer = undefined;
        }
        for (const [reqId, pending] of this.pendingCalls.entries()) {
          clearTimeout(pending.timer);
          this.pendingCalls.delete(reqId);
          pending.resolve({
            ok: false,
            error: { code: 'EXTENSION_OFFLINE', message: 'Extension disconnected while the tool call was running.' },
          });
        }
        this.options.onExtensionState?.(false);
      }
    });
  }

  /**
   * Mutual HMAC-SHA256 authenticated proxy channel used by secondary stdio bridges
   * and `browser-helper-mcp status`. Raw tokens never traverse the loopback wire.
   */
  private attachProxySocket(ws: WsConnection): void {
    this.unauthedSockets.add(ws);
    let stage: 'init' | 'challenge' | 'authed' = 'init';
    let clientNonce = '';
    let serverNonce = '';
    let session: McpClientSession | undefined;
    let preferredId: string | undefined;

    ws.on('error', () => {
      ws.close(1006, 'socket error');
    });

    const authTimer = setTimeout(() => {
      if (stage !== 'authed') {
        ws.sendJson({ type: 'proxy_error', code: 'UNAUTHORIZED', message: 'Proxy handshake timed out.' });
        ws.close(4401, 'proxy timeout');
      }
    }, WS_HELLO_TIMEOUT_MS);

    ws.on('message', (text: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        ws.close(1002, 'invalid json');
        return;
      }
      if (!isPlainObject(parsed)) {
        ws.close(1002, 'expected json object');
        return;
      }

      if (stage === 'init') {
        if (parsed.type !== 'proxy_init' || typeof parsed.clientNonce !== 'string' || !NONCE_RE.test(parsed.clientNonce)) {
          clearTimeout(authTimer);
          ws.sendJson({ type: 'proxy_error', code: 'UNAUTHORIZED', message: 'Invalid proxy_init.' });
          ws.close(4401, 'invalid proxy_init');
          return;
        }
        clientNonce = parsed.clientNonce;
        serverNonce = crypto.randomBytes(32).toString('hex');
        const serverProof = computeHmacProof(this.options.token, `bhl-mcp-proxy-hub:${clientNonce}:${serverNonce}`);
        stage = 'challenge';
        ws.sendJson({ type: 'proxy_challenge', serverNonce, serverProof });
        return;
      }

      if (stage === 'challenge') {
        clearTimeout(authTimer);
        if (parsed.type !== 'proxy_auth' || typeof parsed.clientProof !== 'string' || !/^[0-9a-f]{64}$/i.test(parsed.clientProof)) {
          ws.sendJson({ type: 'proxy_error', code: 'UNAUTHORIZED', message: 'Invalid proxy_auth.' });
          ws.close(4401, 'invalid proxy_auth');
          return;
        }
        const expected = computeHmacProof(this.options.token, `bhl-mcp-proxy-cli:${serverNonce}:${clientNonce}`);
        if (!constantTimeEqual(parsed.clientProof.toLowerCase(), expected)) {
          ws.sendJson({ type: 'proxy_error', code: 'UNAUTHORIZED', message: 'Pairing token mismatch.' });
          ws.close(4401, 'unauthorized');
          return;
        }
        stage = 'authed';
        this.unauthedSockets.delete(ws);
        ws.setMaxPayloadBytes(MAX_WS_PAYLOAD_BYTES);
        this.proxySockets.add(ws);
        if (typeof parsed.sessionId === 'string' && SESSION_ID_RE.test(parsed.sessionId)) preferredId = parsed.sessionId;
        ws.sendJson({ type: 'proxy_ok', app: BRIDGE_APP_ID, version: BRIDGE_VERSION });
        return;
      }

      if (parsed.type === 'status') {
        ws.sendJson({ type: 'status_ok', health: this.healthSummary() });
        return;
      }

      if (parsed.type !== 'rpc') return;
      if (!session) {
        session = this.createSession(
          'stdio',
          (notification) => {
            if (ws.isOpen) ws.sendJson({ type: 'rpc', payload: notification });
          },
          () => {
            // User disconnected this proxy session in Chrome: terminate proxy socket.
            ws.close(4403, 'disconnected by user');
          },
          preferredId,
        );
      }
      void this.handleJsonRpc(session, parsed.payload).then((response) => {
        if (response && ws.isOpen) ws.sendJson({ type: 'rpc', payload: response });
      });
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      this.unauthedSockets.delete(ws);
      this.proxySockets.delete(ws);
      if (session) this.closeSession(session.sessionId);
    });
  }
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (err?: Error, value?: string) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value ?? '');
    };
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        finish(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(undefined, Buffer.concat(chunks).toString('utf8')));
    req.on('aborted', () => finish(new Error('Request aborted')));
    req.on('error', (err) => finish(err));
  });
}
