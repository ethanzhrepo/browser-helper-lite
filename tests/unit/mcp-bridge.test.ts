import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFlags } from '../../packages/mcp-bridge/src/cli';
import { computeHmacProof, saveStoredConfig, validatePort } from '../../packages/mcp-bridge/src/config';
import { McpBridgeHub, type HubOptions } from '../../packages/mcp-bridge/src/hub';
import { connectAuthenticatedProxy, queryHubStatus, runStdioBridge, type RunningStdioBridge } from '../../packages/mcp-bridge/src/proxy';
import { mergeCodexToml, runSetup } from '../../packages/mcp-bridge/src/setup';
import { computeWebSocketAccept, connectWebSocket, type WsConnection } from '../../packages/mcp-bridge/src/ws-frame';

const TEST_TOKEN = 'a'.repeat(64);
const VALID_EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

function httpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: {
          Host: `127.0.0.1:${options.port}`,
          ...(options.body ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(options.body)) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function rawHttpExchange(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    sock.on('data', (c: Buffer) => chunks.push(c));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', reject);
  });
}

function createWsReader(ws: WsConnection) {
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<{ resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }> = [];
  ws.on('message', (text: string) => {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(parsed);
    else queue.push(parsed);
  });
  ws.on('close', (code: number, reason: string) => {
    for (const w of waiters.splice(0)) w.reject(new Error(`WS closed (${code}: ${reason})`));
  });
  return {
    next(): Promise<Record<string, unknown>> {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
  };
}

/** Completes the mutual HMAC-SHA256 /ext handshake as a mock Chrome extension. */
async function connectMockExtension(
  port: number,
  token: string,
  sockets: WsConnection[],
): Promise<{
  ws: WsConnection;
  reader: ReturnType<typeof createWsReader>;
  helloOk: Record<string, unknown>;
  /** Waits for the first message of a type the hub sent since the connection opened. */
  received: (type: string) => Promise<Record<string, any>>;
}> {
  const ws = await connectWebSocket(`ws://127.0.0.1:${port}/ext`, { Origin: VALID_EXT_ORIGIN });
  sockets.push(ws);
  const reader = createWsReader(ws);
  const inbox: Record<string, any>[] = [];
  ws.on('message', (text: string) => inbox.push(JSON.parse(text)));
  const received = (type: string) =>
    vi.waitFor(
      () => {
        const found = inbox.find((m) => m.type === type);
        if (!found) throw new Error(`No ${type} yet`);
        return found;
      },
      { timeout: 4000, interval: 10 },
    );
  const clientNonce = crypto.randomBytes(32).toString('hex');
  ws.sendJson({ type: 'hello_init', protocolVersion: 1, clientNonce });
  const challenge = await reader.next();
  expect(challenge.type).toBe('hello_challenge');
  const serverNonce = String(challenge.serverNonce);
  const expectedServerProof = computeHmacProof(token, `bhl-mcp-hub:${clientNonce}:${serverNonce}`);
  expect(challenge.serverProof).toBe(expectedServerProof);
  const clientProof = computeHmacProof(token, `bhl-mcp-ext:${serverNonce}:${clientNonce}`);
  ws.sendJson({ type: 'hello_auth', clientProof, extensionVersion: '0.3.6', tools: [] });
  const helloOk = await reader.next();
  expect(helloOk.type).toBe('hello_ok');
  return { ws, reader, helloOk, received };
}

function readNextLine(stream: PassThrough): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let buf = '';
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        stream.off('data', onData);
        const line = buf.slice(0, idx).trim();
        const rest = buf.slice(idx + 1);
        if (rest) stream.unshift(Buffer.from(rest, 'utf8'));
        resolve(JSON.parse(line) as Record<string, unknown>);
      }
    };
    stream.on('data', onData);
  });
}

function encodeClientFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i & 3]!;
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([b0, 0x80 | payload.length]), mask, masked]);
  }
  if (payload.length < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = b0;
    hdr[1] = 0x80 | 126;
    hdr.writeUInt16BE(payload.length, 2);
    return Buffer.concat([hdr, mask, masked]);
  }
  const hdr = Buffer.alloc(10);
  hdr[0] = b0;
  hdr[1] = 0x80 | 127;
  hdr.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([hdr, mask, masked]);
}

describe('MCP Bridge Hub security & transports', () => {
  const hubs: McpBridgeHub[] = [];
  const sockets: WsConnection[] = [];
  const stdios: RunningStdioBridge[] = [];

  afterEach(async () => {
    for (const s of stdios.splice(0)) await s.stop();
    for (const ws of sockets.splice(0)) ws.close();
    for (const hub of hubs.splice(0)) await hub.stop();
  });

  async function startHub(options: Partial<HubOptions> = {}) {
    const hub = new McpBridgeHub({ port: 0, token: TEST_TOKEN, extensionGraceMs: 0, ...options });
    hubs.push(hub);
    const port = await hub.start();
    return { hub, port };
  }

  it('computes the RFC 6455 Section 1.3 Sec-WebSocket-Accept vector', () => {
    expect(computeWebSocketAccept('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  it('enforces Host (with exact port), Origin, Bearer auth, and /health privacy on HTTP endpoints', async () => {
    const { port } = await startHub();

    // Missing Bearer -> 401
    const noAuth = await httpRequest({ port, method: 'GET', path: '/health' });
    expect(noAuth.status).toBe(401);

    // Wrong Bearer -> 401
    const badAuth = await httpRequest({ port, method: 'GET', path: '/health', headers: { Authorization: 'Bearer wrong' } });
    expect(badAuth.status).toBe(401);

    // Browser Origin header -> 403 (blocks CSRF)
    const withOrigin = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { Authorization: `Bearer ${TEST_TOKEN}`, Origin: 'https://evil.example' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(withOrigin.status).toBe(403);

    // Non-loopback Host header -> 403 (blocks DNS rebinding)
    const badHost = await httpRequest({
      port,
      method: 'GET',
      path: '/health',
      headers: { Host: 'evil.example:19222', Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(badHost.status).toBe(403);

    // Wrong-port loopback Host header -> 403
    const wrongPortHost = await httpRequest({
      port,
      method: 'GET',
      path: '/health',
      headers: { Host: '127.0.0.1:9999', Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(wrongPortHost.status).toBe(403);

    // Valid authenticated health request -> 200 and never leaks raw sessionIds
    const ok = await httpRequest({ port, method: 'GET', path: '/health', headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
    expect(ok.status).toBe(200);
    const data = JSON.parse(ok.body) as { ok: boolean; extensionConnected: boolean; clients: Array<Record<string, unknown>> };
    expect(data.ok).toBe(true);
    expect(data.extensionConnected).toBe(false);
    expect(data.clients).toEqual([]);
  });

  it('handles malformed HTTP and WebSocket upgrade URLs without crashing (H1)', async () => {
    const { port } = await startHub();

    // Protocol-relative path with invalid port used to crash `new URL(req.url, ...)` uncaught.
    const badHttp = await rawHttpExchange(
      port,
      `GET //x:99999 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TEST_TOKEN}\r\nConnection: close\r\n\r\n`,
    );
    expect(badHttp).toContain('400 Bad Request');

    const key = crypto.randomBytes(16).toString('base64');
    const badUpgrade = await rawHttpExchange(
      port,
      `GET //x:99999 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nOrigin: ${VALID_EXT_ORIGIN}\r\n\r\n`,
    );
    expect(badUpgrade).toContain('400 Bad Request');

    // Hub is still alive and responsive after malformed requests.
    const health = await httpRequest({ port, method: 'GET', path: '/health', headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
    expect(health.status).toBe(200);
  });

  it('rejects non-extension Origin, bad extension IDs, wrong HMAC proofs, and JSON null frames (H2, H3)', async () => {
    const { port } = await startHub();

    // Malicious web page Origin -> 403.
    await expect(connectWebSocket(`ws://127.0.0.1:${port}/ext`, { Origin: 'https://evil.example' })).rejects.toThrow(/403/);
    // Invalid extension ID format -> 403.
    await expect(connectWebSocket(`ws://127.0.0.1:${port}/ext`, { Origin: 'chrome-extension://short' })).rejects.toThrow(/403/);

    // JSON literal `null` must close cleanly with 1002 without crashing the Hub (H2).
    const nullWs = await connectWebSocket(`ws://127.0.0.1:${port}/ext`, { Origin: VALID_EXT_ORIGIN });
    sockets.push(nullWs);
    const nullClosed = new Promise<number>((resolve) => nullWs.once('close', (code: number) => resolve(code)));
    nullWs.sendText('null');
    expect(await nullClosed).toBe(1002);

    // Extension Origin with wrong clientProof must receive hello_error and close 4401.
    const ws = await connectWebSocket(`ws://127.0.0.1:${port}/ext`, { Origin: VALID_EXT_ORIGIN });
    sockets.push(ws);
    const reader = createWsReader(ws);
    const closed = new Promise<number>((resolve) => ws.once('close', (code: number) => resolve(code)));
    const clientNonce = crypto.randomBytes(32).toString('hex');
    ws.sendJson({ type: 'hello_init', protocolVersion: 1, clientNonce });
    const challenge = await reader.next();
    expect(challenge.type).toBe('hello_challenge');
    ws.sendJson({ type: 'hello_auth', clientProof: '0'.repeat(64), extensionVersion: '0.3.6', tools: [] });
    const reply = await reader.next();
    expect(reply.type).toBe('hello_error');
    expect(await closed).toBe(4401);

    // Hub stays alive.
    const health = await httpRequest({ port, method: 'GET', path: '/health', headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
    expect(health.status).toBe(200);
  });

  it('aborts proxy mutual authentication against a rogue Hub before sending any client proof (H3)', async () => {
    // Rogue Hub running with a DIFFERENT token on loopback port.
    const { port } = await startHub({ token: 'b'.repeat(64) });

    await expect(connectAuthenticatedProxy(port, TEST_TOKEN)).rejects.toThrow(/mutual authentication/i);
    await expect(queryHubStatus(port, TEST_TOKEN)).rejects.toThrow(/mutual authentication/i);

    // Legitimate Hub passes queryHubStatus without sending cleartext token over HTTP.
    const legit = await startHub();
    const status = await queryHubStatus(legit.port, TEST_TOKEN);
    expect(status.ok).toBe(true);
    expect(status.extensionConnected).toBe(false);
  });

  it('enforces WebSocket anti-DoS caps: unauthed connection cap, binary rejection, and fragment flood (M1)', async () => {
    const { port } = await startHub();

    // Open 4 unauthed /ext connections; 5th must be rejected with 429.
    const unauthed: WsConnection[] = [];
    for (let i = 0; i < 4; i++) {
      const ws = await connectWebSocket(`ws://127.0.0.1:${port}/ext`, { Origin: VALID_EXT_ORIGIN });
      sockets.push(ws);
      unauthed.push(ws);
    }
    await expect(connectWebSocket(`ws://127.0.0.1:${port}/ext`, { Origin: VALID_EXT_ORIGIN })).rejects.toThrow(/429/);
    for (const ws of unauthed) ws.close();

    // Wait briefly for close cleanup on Hub.
    await new Promise((r) => setTimeout(r, 40));

    // Binary frame on /ext is rejected immediately with close 1003.
    const key = crypto.randomBytes(16).toString('base64');
    const binaryCloseCode = await new Promise<number>((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(
          `GET /ext HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nOrigin: ${VALID_EXT_ORIGIN}\r\n\r\n`,
        );
      });
      let upgraded = false;
      let buf: Buffer = Buffer.alloc(0);
      sock.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) return;
          upgraded = true;
          buf = buf.subarray(idx + 4);
          // Send a binary (opcode 0x2) frame.
          sock.write(encodeClientFrame(0x2, Buffer.from([1, 2, 3]), true));
        }
        if (upgraded && buf.length >= 4 && (buf[0]! & 0x0f) === 0x8) {
          const len = buf[1]! & 0x7f;
          if (buf.length >= 2 + len && len >= 2) {
            const code = buf.readUInt16BE(2);
            sock.destroy();
            resolve(code);
          }
        }
      });
      sock.on('error', reject);
    });
    expect(binaryCloseCode).toBe(1003);

    // 0-byte continuation fragment flood (> 1024 fragments) closes with 1009.
    const floodCloseCode = await new Promise<number>((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(
          `GET /ext HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nOrigin: ${VALID_EXT_ORIGIN}\r\n\r\n`,
        );
      });
      let upgraded = false;
      let buf: Buffer = Buffer.alloc(0);
      sock.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) return;
          upgraded = true;
          buf = buf.subarray(idx + 4);
          const frames: Buffer[] = [encodeClientFrame(0x1, Buffer.alloc(0), false)];
          for (let i = 0; i < 1026; i++) frames.push(encodeClientFrame(0x0, Buffer.alloc(0), false));
          sock.write(Buffer.concat(frames));
        }
        if (upgraded && buf.length >= 4 && (buf[0]! & 0x0f) === 0x8) {
          const len = buf[1]! & 0x7f;
          if (buf.length >= 2 + len && len >= 2) {
            const code = buf.readUInt16BE(2);
            sock.destroy();
            resolve(code);
          }
        }
      });
      sock.on('error', reject);
    });
    expect(floodCloseCode).toBe(1009);
  });

  it('routes Streamable HTTP MCP calls end-to-end, enforces session isolation & revocation (H6, M2)', async () => {
    const { hub, port } = await startHub();

    // Non-initialize POST without Mcp-Session-Id -> 400 (M2).
    const uninit = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_list_tabs', arguments: {} } }),
    });
    expect(uninit.status).toBe(400);

    // HTTP cannot touch or delete a stdio session by ID (M2).
    const stdioSession = hub.createSession('stdio', () => undefined);
    const stealStdio = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Mcp-Session-Id': stdioSession.sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(stealStdio.status).toBe(404);
    const delStdio = await httpRequest({
      port,
      method: 'DELETE',
      path: '/mcp',
      headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Mcp-Session-Id': stdioSession.sessionId },
    });
    expect(delStdio.status).toBe(404);

    // Initialize HTTP MCP session before extension connects.
    const init = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'codex', version: '1.0' } },
      }),
    });
    expect(init.status).toBe(200);
    const sessionId = String(init.headers['mcp-session-id']);
    expect(sessionId.length).toBeGreaterThan(10);

    // /health lists client metadata but NEVER raw sessionIds.
    const healthRes = await httpRequest({ port, method: 'GET', path: '/health', headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
    expect(healthRes.body).not.toContain(sessionId);

    // Calling tool while extension is offline yields EXTENSION_OFFLINE error.
    const offline = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_list_tabs', arguments: {} } }),
    });
    const offlineRpc = JSON.parse(offline.body) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(offlineRpc.result.isError).toBe(true);
    expect(offlineRpc.result.content[0]!.text).toContain('EXTENSION_OFFLINE');

    // Connect mock extension over /ext with mutual HMAC handshake.
    const { ws: ext, reader } = await connectMockExtension(port, TEST_TOKEN, sockets);

    // Extension receives re-announced session.open for the existing HTTP session.
    const opened = await reader.next();
    expect(opened.type).toBe('session.open');
    expect(opened.clientName).toBe('codex');

    // Return a >100KB payload (verifies multi-byte extended WS frame lengths).
    const bigImage = 'A'.repeat(120_000);
    ext.on('message', (text: string) => {
      const msg = JSON.parse(text) as { type: string; requestId?: string };
      if (msg.type === 'tool.call') {
        ext.sendJson({
          type: 'tool.result',
          requestId: msg.requestId,
          ok: true,
          content: [{ type: 'image', data: bigImage, mimeType: 'image/jpeg' }],
        });
      }
    });

    const call = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_screenshot', arguments: {} } }),
    });
    expect(call.status).toBe(200);
    const callRpc = JSON.parse(call.body) as { result: { isError: boolean; content: Array<{ data: string }> } };
    expect(callRpc.result.isError).toBe(false);
    expect(callRpc.result.content[0]!.data.length).toBe(120_000);

    // Extension revokes the session via session.terminated -> HTTP session is permanently invalidated (404) (H6).
    ext.sendJson({ type: 'session.terminated', sessionId, reason: 'Disconnected by user.' });
    await new Promise((r) => setTimeout(r, 30));

    const afterRevoke = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_list_tabs', arguments: {} } }),
    });
    expect(afterRevoke.status).toBe(404);
  });

  it('multiplexes two concurrent stdio bridges (Hub + Proxy) over one Chrome extension', async () => {
    const in1 = new PassThrough();
    const out1 = new PassThrough();
    const in2 = new PassThrough();
    const out2 = new PassThrough();

    const first = await runStdioBridge({ port: 0, token: TEST_TOKEN, input: in1, output: out1 });
    stdios.push(first);
    expect(first.mode).toBe('hub');

    // Second stdio instance on the same port automatically attaches as Proxy via mutual HMAC.
    const second = await runStdioBridge({ port: first.port, token: TEST_TOKEN, input: in2, output: out2 });
    stdios.push(second);
    expect(second.mode).toBe('proxy');

    // Connect mock extension.
    const { ws: ext } = await connectMockExtension(first.port, TEST_TOKEN, sockets);

    ext.on('message', (text: string) => {
      const msg = JSON.parse(text) as { type: string; requestId?: string; sessionId?: string; tool?: string };
      if (msg.type === 'tool.call') {
        ext.sendJson({
          type: 'tool.result',
          requestId: msg.requestId,
          ok: true,
          content: [{ type: 'text', text: `handled:${msg.tool}:${msg.sessionId}` }],
        });
      }
    });

    // Calling tools/call before initialize must fail with -32002 (M2).
    const preInitP = readNextLine(out1);
    in1.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'browser_list_tabs', arguments: {} } })}\n`);
    const preInit = (await preInitP) as { error?: { code: number } };
    expect(preInit.error?.code).toBe(-32002);

    // Initialize both stdio clients (agy + codex).
    const r1InitP = readNextLine(out1);
    in1.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'agy' } } })}\n`);
    expect((await r1InitP).id).toBe(1);

    const r2InitP = readNextLine(out2);
    in2.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } })}\n`);
    expect((await r2InitP).id).toBe(1);

    // Call tools through both clients simultaneously.
    const c1P = readNextLine(out1);
    const c2P = readNextLine(out2);
    in1.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_list_tabs', arguments: {} } })}\n`);
    in2.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_view_page', arguments: {} } })}\n`);

    const c1 = (await c1P) as { result: { content: Array<{ text: string }> } };
    const c2 = (await c2P) as { result: { content: Array<{ text: string }> } };
    expect(c1.result.content[0]!.text).toContain('handled:browser_list_tabs:');
    expect(c2.result.content[0]!.text).toContain('handled:browser_view_page:');
  });

  /** A stdio client whose replies can be awaited by request id. */
  async function startClient(port: number, name: string) {
    const input = new PassThrough();
    const output = new PassThrough();
    const messages: Record<string, any>[] = [];
    let buffered = '';
    output.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const lines = buffered.split('\n');
      buffered = lines.pop()!;
      for (const line of lines) messages.push(JSON.parse(line));
    });
    const bridge = await runStdioBridge({ port, token: TEST_TOKEN, input, output });
    stdios.push(bridge);
    const send = (message: Record<string, unknown>) => void input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const reply = (id: number) => vi.waitFor(() => {
      const found = messages.find((m) => m.id === id);
      if (!found) throw new Error(`No reply to request ${id}`);
      return found;
    }, { timeout: 8000, interval: 10 });
    const call = (id: number) => send({ id, method: 'tools/call', params: { name: 'browser_list_tabs', arguments: {} } });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name } } });
    await reply(1);
    return { bridge, messages, send, reply, call };
  }

  it('answers a proxied call when the user disconnects the session, and says so afterwards', async () => {
    const { port } = await startHub();
    const { ws: ext, received } = await connectMockExtension(port, TEST_TOKEN, sockets);
    const client = await startClient(port, 'cursor');
    client.call(2);
    const call = await received('tool.call');
    ext.sendJson({ type: 'session.terminated', sessionId: call.sessionId, reason: 'Stopped by the user.' });
    expect((await client.reply(2)).result.content[0].text).toContain('MCP_DISABLED');

    client.call(3);
    expect((await client.reply(3)).result.content[0].text).toContain('disconnected by the user');
    // Only a new initialize starts another session.
    client.send({ id: 4, method: 'initialize', params: { clientInfo: { name: 'cursor' } } });
    expect((await client.reply(4)).result.serverInfo).toBeDefined();
  });

  it('answers running calls when the hub exits, and keeps the session id and held messages through the failover', async () => {
    const { hub, port } = await startHub();
    const { ws: ext, received } = await connectMockExtension(port, TEST_TOKEN, sockets);
    const client = await startClient(port, 'cursor');
    client.call(2);
    const before = (await received('tool.call')).sessionId;

    await hub.stop();
    expect((await client.reply(2)).result.content[0].text).toContain('may or may not have been carried out');
    client.call(3);

    await vi.waitFor(() => expect(client.bridge.mode).toBe('hub'), { timeout: 8000 });
    const { ws: extAgain, helloOk, received: receivedAgain } = await connectMockExtension(port, TEST_TOKEN, sockets);
    expect((helloOk.activeClients as { sessionId: string }[]).map((c) => c.sessionId)).toEqual([before]);
    const call = await receivedAgain('tool.call');
    expect(call.sessionId).toBe(before);
    extAgain.sendJson({ type: 'tool.result', requestId: call.requestId, ok: true, content: [{ type: 'text', text: 'after failover' }] });
    expect((await client.reply(3)).result.content[0].text).toBe('after failover');
  }, 20_000);

  it('holds the first calls until the extension connects, but not after the user turned MCP off', async () => {
    const { port } = await startHub({ extensionGraceMs: 5000 });
    const client = await startClient(port, 'codex');
    client.call(2);
    client.call(3);
    client.send({ method: 'notifications/cancelled', params: { requestId: 3 } });
    await new Promise((r) => setTimeout(r, 100));
    expect(client.messages.some((m) => m.id === 2)).toBe(false);

    const { ws: ext, received } = await connectMockExtension(port, TEST_TOKEN, sockets);
    const call = await received('tool.call');
    ext.sendJson({ type: 'tool.result', requestId: call.requestId, ok: true, content: [{ type: 'text', text: 'ok' }] });
    expect((await client.reply(2)).result.content[0].text).toBe('ok');
    expect((await client.reply(3)).result.content[0].text).toContain('CANCELLED');

    ext.close(1000, 'disabled');
    await new Promise((r) => setTimeout(r, 50));
    const asked = Date.now();
    client.call(4);
    expect((await client.reply(4)).result.content[0].text).toContain('EXTENSION_OFFLINE');
    expect(Date.now() - asked).toBeLessThan(1000);
  });

  it('cancels a call in Chrome when it runs out of time', async () => {
    const { port } = await startHub({ toolCallTimeoutMs: 100 });
    const { ws: ext, received } = await connectMockExtension(port, TEST_TOKEN, sockets);
    const client = await startClient(port, 'codex');
    client.call(2);
    const call = await received('tool.call');
    expect((await received('tool.cancel')).requestId).toBe(call.requestId);
    expect((await client.reply(2)).result.content[0].text).toContain('APPROVAL_TIMEOUT');
  });

  it('notices a client that was killed without closing its connection', async () => {
    const { hub, port } = await startHub();
    const ws = await connectAuthenticatedProxy(port, TEST_TOKEN);
    ws.sendJson({ type: 'rpc', payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'killed' } } } });
    const clients = async () => ((await queryHubStatus(port, TEST_TOKEN)).clients as { clientName: string }[]).map((c) => c.clientName);
    await vi.waitFor(async () => expect(await clients()).toEqual(['killed']));
    // What the system does for a killed process: the socket ends, without a WebSocket Close frame.
    (ws as unknown as { socket: net.Socket }).socket.end();
    await vi.waitFor(async () => expect(await clients()).toEqual([]));
    expect(hub.extensionConnected).toBe(false);
  });

  it('tells clients to list the tools again when the extension brings other ones', async () => {
    const { port } = await startHub();
    const client = await startClient(port, 'codex');
    const ws = await connectWebSocket(`ws://127.0.0.1:${port}/ext`, { Origin: VALID_EXT_ORIGIN });
    sockets.push(ws);
    const reader = createWsReader(ws);
    const clientNonce = crypto.randomBytes(32).toString('hex');
    ws.sendJson({ type: 'hello_init', protocolVersion: 1, clientNonce });
    const { serverNonce } = await reader.next();
    ws.sendJson({
      type: 'hello_auth',
      clientProof: computeHmacProof(TEST_TOKEN, `bhl-mcp-ext:${serverNonce}:${clientNonce}`),
      tools: [{ name: 'browser_new_tool', description: '', inputSchema: { type: 'object' } }],
    });
    await vi.waitFor(() => expect(client.messages.map((m) => m.method)).toContain('notifications/tools/list_changed'));
    client.send({ id: 2, method: 'tools/list' });
    expect((await client.reply(2)).result.tools.map((t: { name: string }) => t.name)).toEqual(['browser_new_tool']);
  });
});

describe('MCP Bridge setup, CLI parsing & config hardening (M10)', () => {
  it('writes 0600 pairing config and merges token-free client configs + skills idempotently', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bhl-mcp-setup-'));
    try {
      // Seed pre-existing configs to confirm non-destructive merge.
      const agyDir = path.join(tmpHome, '.gemini', 'config');
      fs.mkdirSync(agyDir, { recursive: true });
      fs.writeFileSync(
        path.join(agyDir, 'mcp_config.json'),
        JSON.stringify({ mcpServers: { existing: { command: 'foo', args: [] } } }, null, 2),
      );
      const codexDir = path.join(tmpHome, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });
      fs.writeFileSync(path.join(codexDir, 'config.toml'), 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "bar"\n');

      const res = runSetup({
        port: 19222,
        token: TEST_TOKEN,
        clients: ['agy', 'codex', 'claude', 'cursor'],
        withSkill: true,
        homeDir: tmpHome,
      });

      // Pairing config has restrictive 0600 permissions.
      const stat = fs.statSync(res.configPath);
      if (process.platform !== 'win32') {
        expect(stat.mode & 0o777).toBe(0o600);
      }
      expect(JSON.parse(fs.readFileSync(res.configPath, 'utf8')).token).toBe(TEST_TOKEN);

      // Client configs preserve existing entries and contain ZERO token strings.
      const agyCfg = fs.readFileSync(path.join(agyDir, 'mcp_config.json'), 'utf8');
      expect(agyCfg).not.toContain(TEST_TOKEN);
      expect(JSON.parse(agyCfg).mcpServers.existing).toBeDefined();
      expect(JSON.parse(agyCfg).mcpServers['browser-helper']).toEqual({ command: 'npx', args: ['-y', 'browser-helper-mcp'] });

      const codexToml = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
      expect(codexToml).not.toContain(TEST_TOKEN);
      expect(codexToml).toContain('[mcp_servers.other]');
      expect(codexToml).toContain('[mcp_servers.browser-helper]');

      // Re-running mergeCodexToml is idempotent (no duplicate sections).
      const mergedAgain = mergeCodexToml(codexToml, 'npx', ['-y', 'browser-helper-mcp']);
      expect(mergedAgain.match(/\[mcp_servers\.browser-helper\]/g)?.length).toBe(1);

      // All 4 companion SKILL.md files were installed.
      expect(res.installedSkills.length).toBe(4);
      for (const skillPath of res.installedSkills) {
        expect(fs.readFileSync(skillPath, 'utf8')).toContain('name: browser-helper-mcp');
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('rejects invalid tokens/ports, symlinked config targets, and preserves complex TOML (M10)', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bhl-mcp-harden-'));
    try {
      // Token validation rejects CRLF / whitespace / short tokens.
      expect(() => saveStoredConfig({ port: 19222, token: 'short' }, path.join(tmpHome, 'mcp.json'))).toThrow();
      expect(() =>
        saveStoredConfig({ port: 19222, token: `${'a'.repeat(32)}\r\nX-Injected: 1` }, path.join(tmpHome, 'mcp.json')),
      ).toThrow();

      // Port validation rejects out-of-range and non-integer ports.
      expect(() => validatePort(80)).toThrow();
      expect(() => validatePort(70000)).toThrow();
      expect(() => validatePort('abc')).toThrow();

      // Symlink refusal prevents clobbering arbitrary target files.
      const agyDir = path.join(tmpHome, '.gemini', 'config');
      fs.mkdirSync(agyDir, { recursive: true });
      const victim = path.join(tmpHome, 'victim.txt');
      fs.writeFileSync(victim, 'DO NOT TOUCH', 'utf8');
      fs.symlinkSync(victim, path.join(agyDir, 'mcp_config.json'));

      expect(() =>
        runSetup({
          port: 19222,
          token: TEST_TOKEN,
          clients: ['agy'],
          withSkill: false,
          homeDir: tmpHome,
        }),
      ).toThrow(/symlink/i);
      expect(fs.readFileSync(victim, 'utf8')).toBe('DO NOT TOUCH');

      // mergeCodexToml handles inline comments, single-quoted table headers, and multiline arrays.
      const trickyToml = [
        'model = "gpt-5"',
        'prompt = """',
        '[mcp_servers.browser-helper]',
        'fake = true',
        '"""',
        "[mcp_servers.'browser-helper'] # inline comment",
        'command = "old"',
        'args = [',
        '  "a",',
        '  "b"',
        ']',
        '[mcp_servers.keep]',
        'command = "keep-me"',
        '',
      ].join('\n');
      const merged = mergeCodexToml(trickyToml, 'npx', ['-y', 'browser-helper-mcp']);
      expect(merged).toContain('fake = true');
      expect(merged).toContain('[mcp_servers.keep]');
      expect(merged).toContain('command = "keep-me"');
      expect(merged).not.toContain('command = "old"');
      expect(merged).toContain('command = "npx"');

      // Codex names tables after paths; a "#" can be inside a string, and a "[" line inside an array.
      const own = '[mcp_servers.browser-helper]\ncommand = "old"\nargs = ["#1"]\nnested = [\n  ["a"],\n]';
      const project = '[projects."/Users/me/src/app"]\ntrust_level = "trusted"';
      const notify = 'notify = ["bash", "-c", "echo #done"]';
      expect(mergeCodexToml(`${notify}\n\n${own}\n\n${project}\n`, 'npx', ['x'])).toBe(
        `${notify}\n\n[mcp_servers.browser-helper]\ncommand = "npx"\nargs = ["x"]\n\n${project}\n`,
      );

      // CLI boolean flags do not swallow subsequent arguments.
      const parsed = parseFlags(['setup', '--with-skill', '--port', '19333', '--local', '--clients', 'agy']);
      expect(parsed.command).toBe('setup');
      expect(parsed.flags.get('with-skill')).toBe(true);
      expect(parsed.flags.get('local')).toBe(true);
      expect(parsed.flags.get('port')).toBe('19333');
      expect(parsed.flags.get('clients')).toBe('agy');

      // Executing built dist/cli.js through an npm-style symlink still triggers CLI entrypoint.
      const distCli = path.resolve(process.cwd(), 'packages/mcp-bridge/dist/cli.js');
      if (fs.existsSync(distCli)) {
        const binLink = path.join(tmpHome, 'browser-helper-mcp');
        fs.symlinkSync(distCli, binLink);
        const res = spawnSync(process.execPath, [binLink, '--help'], { encoding: 'utf8' });
        expect(res.status).toBe(0);
        expect(res.stderr).toContain('browser-helper-mcp');
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
