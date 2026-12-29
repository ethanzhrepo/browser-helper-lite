import type { TFunction } from 'i18next';
import { browser, type Browser } from 'wxt/browser';
import { BrowserSession, SessionError, type SessionWaitContext } from '../agent/browser-session';
import { redactSensitive } from '../agent/injection';
import type { OverlayMessage, RiskLevel, WaitResponse } from '../agent/types';
import { resolveLocale } from '../i18n/resources';
import { createTranslator } from '../i18n/translator';
import {
  MCP_BRIDGE_PROTOCOL_VERSION,
  MCP_PORT_NAME,
  type BridgeToExtMessage,
  type ExtToBridgeMessage,
  type McpAuditEntry,
  type McpConnectionStatus,
  type McpErrorCode,
  type McpPendingWait,
  type McpSessionSummary,
  type McpStateSnapshot,
  type McpUiClientMessage,
  type McpUiServerMessage,
} from '../mcp/protocol';
import { dispatchMcpTool, MCP_TOOL_DEFINITIONS } from '../mcp/tools';
import { isRestrictedUrl } from '../permissions/hosts';
import { ENABLE_MCP_BRIDGE } from '../shared/build-flags';
import type { Settings } from '../shared/types';
import { ensureMcpToken, getMcpToken, loadSettings, rotateMcpToken, updateSettings, watchSettings } from '../storage/settings';
import { registerTabLeaseCleanup, tabLeases } from './tab-leases';
import { isExtensionPage } from './trust';

const MCP_ALARM_NAME = 'mcp-bridge-reconnect';
/** The shortest Chrome allows (since 120; earlier versions make it a minute). The bridge holds first calls a little longer than this. */
const MCP_ALARM_MINUTES = 0.5;
/** How long sessions outlive a lost bridge: another agent's process may take over as the hub, and their tabs should stay theirs. */
const LOST_BRIDGE_GRACE_MS = 20_000;
/** How long after connecting a client may take to show up at the hub again. */
const REJOIN_GRACE_MS = 10_000;
const PING_INTERVAL_MS = 20_000;
const INITIAL_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 30_000;
const MAX_AUDIT_ENTRIES = 200;
const MAX_TERMINATED_TOMBSTONES = 500;
const AUDIT_SESSION_KEY = 'mcp:audit:v1';
const SHARED_TABS_KEY = 'mcp:sharedTabs:v1';

interface ActiveMcpSession {
  sessionId: string;
  clientName: string;
  clientVersion?: string;
  transport: 'stdio' | 'http';
  connectedAt: number;
  lastCallAt?: number;
  activeTool?: string;
  queue: Promise<void>;
  browserSession: BrowserSession;
}

interface PendingWaitRecord {
  info: McpPendingWait;
  windowId?: number;
  notificationId: string;
  resolve: (response: WaitResponse) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

interface InFlightCall {
  sessionId: string;
  abort: AbortController;
}

let currentSettings: Settings | undefined;
/** The settings the watcher last acted on. Tool calls refresh `currentSettings` themselves, which must not hide a change from it. */
let appliedSettings: Settings | undefined;
let status: McpConnectionStatus = 'disabled';
let bridgeVersion: string | undefined;
let lastError: string | undefined;
let ws: WebSocket | undefined;
let wsAuthenticated = false;
/** The socket whose bridge has proved that it knows the pairing token. */
let provenSocket: WebSocket | undefined;
let pendingClientNonce: string | undefined;
let pendingHandshakeToken: string | undefined;
let pingTimer: ReturnType<typeof setInterval> | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let backoffMs = INITIAL_BACKOFF_MS;
let waitSeq = 0;
let auditSeq = 0;
let initialized = false;
let waitQueue: Promise<unknown> = Promise.resolve();
let orphanTimer: ReturnType<typeof setTimeout> | undefined;

const sessions = new Map<string, ActiveMcpSession>();
const terminatedSessions = new Set<string>();
const inFlightCalls = new Map<string, InFlightCall>();
const activeRequestBySession = new Map<string, string>();
const pendingWaits = new Map<string, PendingWaitRecord>();
/** Explicitly shared user tabs bound to their authorized origin (`tabId -> origin`). */
const sharedTabs = new Map<number, string>();
/** Settled once `sharedTabs` is back from session storage; Chrome may have suspended the worker since the user shared a tab. */
let sharedTabsReady: Promise<void> = Promise.resolve();
/** Sessions the connected hub has named; the others end when the grace period is over. */
const namedSessions = new Set<string>();
const uiPorts = new Set<Browser.runtime.Port>();
let auditLog: McpAuditEntry[] = [];

function notificationIdForWait(waitId: string): string {
  return `mcp-wait-${waitId}`;
}

function sanitizeClientName(raw: string | undefined): string {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, 60);
  return cleaned || 'MCP Client';
}

function originOfUrl(url: string | undefined): string {
  if (!url || isRestrictedUrl(url)) return '';
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : '';
  } catch {
    return '';
  }
}

function randomHex(byteLen: number): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function rememberTerminated(sessionId: string): void {
  terminatedSessions.add(sessionId);
  if (terminatedSessions.size > MAX_TERMINATED_TOMBSTONES) {
    const oldest = terminatedSessions.values().next().value;
    if (oldest !== undefined) terminatedSessions.delete(oldest);
  }
}

function getTranslator(): Promise<TFunction> {
  const locale = resolveLocale(currentSettings?.language ?? 'auto', browser.i18n.getUILanguage());
  return createTranslator(locale);
}

function sendToBridge(msg: ExtToBridgeMessage): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function snapshotState(): McpStateSnapshot {
  const sessionList: McpSessionSummary[] = [...sessions.values()].map((s) => ({
    sessionId: s.sessionId,
    clientName: s.clientName,
    clientVersion: s.clientVersion,
    transport: s.transport,
    connectedAt: s.connectedAt,
    lastCallAt: s.lastCallAt,
    tabIds: [...s.browserSession.tabs],
    activeTool: s.activeTool,
    hasInjectionWarning: s.browserSession.hasInjectionWarning,
  }));
  return {
    status,
    port: currentSettings?.mcp.port ?? 19222,
    bridgeVersion,
    lastError,
    sessions: sessionList,
    sharedTabIds: [...sharedTabs.keys()],
    pendingWaits: [...pendingWaits.values()].map((w) => w.info),
    audit: auditLog,
  };
}

function updateBadge(): void {
  if (!browser.action?.setBadgeText) return;
  if (pendingWaits.size > 0) {
    void browser.action.setBadgeText({ text: '!' }).catch(() => undefined);
    void browser.action.setBadgeBackgroundColor?.({ color: '#d97706' }).catch(() => undefined);
  } else if (status === 'connected') {
    void browser.action.setBadgeText({ text: 'MCP' }).catch(() => undefined);
    void browser.action.setBadgeBackgroundColor?.({ color: '#16a34a' }).catch(() => undefined);
  } else {
    void browser.action.setBadgeText({ text: '' }).catch(() => undefined);
  }
}

function broadcastState(): void {
  updateBadge();
  const payload: McpUiServerMessage = { type: 'mcp.state', state: snapshotState() };
  for (const port of uiPorts) {
    try {
      port.postMessage(payload);
    } catch {
      uiPorts.delete(port);
    }
  }
}

async function persistAudit(): Promise<void> {
  await browser.storage.session?.set({ [AUDIT_SESSION_KEY]: auditLog }).catch(() => undefined);
}

function recordAudit(entry: Omit<McpAuditEntry, 'id'>): void {
  auditSeq += 1;
  const full: McpAuditEntry = {
    ...entry,
    id: `audit_${Date.now()}_${auditSeq}`,
    target: entry.target ? redactSensitive(entry.target).slice(0, 140) : undefined,
    detail: entry.detail ? redactSensitive(entry.detail).slice(0, 200) : undefined,
  };
  auditLog = [full, ...auditLog].slice(0, MAX_AUDIT_ENTRIES);
  void persistAudit();
  broadcastState();
}

async function loadSharedTabs(): Promise<void> {
  const stored = (await browser.storage.session?.get(SHARED_TABS_KEY).catch(() => undefined))?.[SHARED_TABS_KEY];
  if (!Array.isArray(stored)) return;
  for (const [tabId, origin] of stored as [number, string][]) {
    const tab = await browser.tabs.get(tabId).catch(() => undefined);
    if (tab && originOfUrl(tab.url) === origin) sharedTabs.set(tabId, origin);
  }
}

async function setShared(tabId: number, origin: string | undefined): Promise<void> {
  await sharedTabsReady;
  if (origin) sharedTabs.set(tabId, origin);
  else if (!sharedTabs.delete(tabId)) return;
  await browser.storage.session?.set({ [SHARED_TABS_KEY]: [...sharedTabs] }).catch(() => undefined);
  if (!origin) await Promise.all([...sessions.values()].map((s) => s.browserSession.revokeOutOfScopeTabs()));
  broadcastState();
}

/** Ends the sessions no hub has named once `ms` have passed: their client is gone, and must not hold on to tabs. */
function endOrphansAfter(ms: number): void {
  clearTimeout(orphanTimer);
  orphanTimer = setTimeout(() => {
    for (const sessionId of [...sessions.keys()]) {
      if (!namedSessions.has(sessionId)) void terminateSession(sessionId);
    }
  }, ms);
}

/** Not a path WXT knows by type: builds without the MCP server have no such page. */
function approvalUrl(waitId: string): string {
  return `${browser.runtime.getURL('/')}mcp-approval.html?waitId=${waitId}`;
}

/** Nobody is left to take the results, so what is running stops. */
function abortCalls(): void {
  for (const call of inFlightCalls.values()) call.abort.abort();
  inFlightCalls.clear();
  activeRequestBySession.clear();
}

function clearTimers(): void {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = undefined;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
}

function scheduleReconnect(): void {
  if (!currentSettings?.mcp.enabled || status === 'authError') return;
  if (reconnectTimer) return;
  const delay = backoffMs;
  backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void connectBridge();
  }, delay);
}

async function createSession(
  sessionId: string,
  meta: { clientName?: string; clientVersion?: string; transport?: 'stdio' | 'http' },
): Promise<ActiveMcpSession> {
  const existing = sessions.get(sessionId);
  if (existing) return existing;
  terminatedSessions.delete(sessionId);

  const t = await getTranslator();
  const clientName = sanitizeClientName(meta.clientName);
  const groupTitle = `MCP · ${clientName.slice(0, 24)}`;

  const browserSession = new BrowserSession({
    sessionId,
    clientName,
    groupTitle,
    overlayRunningLabel: t('mcp.overlay.running', { client: clientName }),
    overlayWaitingLabel: (kind) => t(`agent.overlay.waiting.${kind}`),
    overlayStopLabel: t('agent.overlay.stop'),
    overlayContinueLabel: t('agent.overlay.continue'),
    sharedTabs,
    leases: tabLeases,
    getPolicy: () => {
      const s = currentSettings!;
      const mode = s.mcp.mode === 'followAgent' ? s.agent.mode : s.mcp.mode;
      return {
        mode,
        sitePolicies: s.sitePolicies,
        social: s.social,
        useCdp: s.agent.useCdp,
        tabScope: s.mcp.tabScope,
        approvalBehavior: s.mcp.approvalBehavior,
        approvalTimeoutMs: s.mcp.approvalTimeoutSeconds * 1000,
      };
    },
    wait: {
      waitFor: (context) => enqueueInteractiveWait(context),
      onProgress: (message) => {
        const requestId = activeRequestBySession.get(sessionId);
        if (requestId) sendToBridge({ type: 'tool.progress', requestId, status: 'waiting', message });
      },
      saveSitePolicy: async (host, policy) => {
        await updateSettings((s) => ({ ...s, sitePolicies: { ...s.sitePolicies, [host]: policy } }));
      },
    },
    onStoppedByOverlay: (reason) => {
      void terminateSession(sessionId, reason ?? 'Stopped by the user from the page overlay.');
    },
  });

  const active: ActiveMcpSession = {
    sessionId,
    clientName,
    clientVersion: meta.clientVersion ? sanitizeClientName(meta.clientVersion) : undefined,
    transport: meta.transport ?? 'stdio',
    connectedAt: Date.now(),
    queue: Promise.resolve(),
    browserSession,
  };
  sessions.set(sessionId, active);
  broadcastState();
  return active;
}

async function terminateSession(sessionId: string, reason?: string): Promise<void> {
  rememberTerminated(sessionId);
  const active = sessions.get(sessionId);
  sessions.delete(sessionId);

  // Abort all in-flight tool calls belonging to this session immediately (H6).
  for (const [reqId, call] of inFlightCalls.entries()) {
    if (call.sessionId === sessionId) {
      call.abort.abort();
      inFlightCalls.delete(reqId);
    }
  }
  activeRequestBySession.delete(sessionId);

  for (const [waitId, rec] of pendingWaits.entries()) {
    if (rec.info.sessionId === sessionId) {
      pendingWaits.delete(waitId);
      rec.cleanup();
      rec.reject(new SessionError('MCP_DISABLED', reason ?? 'MCP session closed.'));
    }
  }
  if (active) await active.browserSession.dispose();
  if (reason && wsAuthenticated) {
    sendToBridge({ type: 'session.terminated', sessionId, reason });
  }
  broadcastState();
}

/**
 * Serializes interactive approval/permission/handoff popups one at a time so
 * concurrent MCP sessions cannot flood the user's desktop with popups (M8).
 * A wait whose turn has not come yet can still be cancelled, time out, or end
 * by itself (the overlay's Continue button, a solved CAPTCHA).
 */
function enqueueInteractiveWait(context: SessionWaitContext): Promise<WaitResponse> {
  return new Promise<WaitResponse>((resolve, reject) => {
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      context.signal?.removeEventListener('abort', onAbort);
      finish();
    };
    const onAbort = () => settle(() => reject(new SessionError('CANCELLED', 'Tool call was cancelled while waiting for the user.')));
    const timeoutMs = (currentSettings?.mcp.approvalTimeoutSeconds ?? 120) * 1000;
    const timer = setTimeout(
      () => settle(() => reject(new SessionError('APPROVAL_TIMEOUT', 'Timed out: the user was still busy with another request. Try again later.'))),
      timeoutMs,
    );
    if (context.signal?.aborted) return onAbort();
    context.signal?.addEventListener('abort', onAbort, { once: true });

    const auto = context.auto?.(() => settled).catch(() => undefined);
    void auto?.then((response) => {
      if (response) settle(() => resolve(response));
    });

    const run = async () => {
      if (settled) return;
      // From here on the popup's own countdown applies.
      clearTimeout(timer);
      await coordinateWait({ ...context, auto: auto && (() => auto) }).then(
        (response) => settle(() => resolve(response)),
        (error) => settle(() => reject(error)),
      );
    };
    waitQueue = waitQueue.then(run, run);
  });
}

async function coordinateWait(context: SessionWaitContext): Promise<WaitResponse> {
  if (context.signal?.aborted) {
    throw new SessionError('CANCELLED', 'Tool call was cancelled while waiting for the user.');
  }
  const timeoutMs = (currentSettings?.mcp.approvalTimeoutSeconds ?? 120) * 1000;
  const waitId = `w_${Date.now()}_${++waitSeq}`;
  const now = Date.now();
  const info: McpPendingWait = {
    waitId,
    sessionId: context.sessionId,
    clientName: context.clientName,
    tabId: context.tabId,
    reason: context.reason,
    createdAt: now,
    expiresAt: now + timeoutMs,
  };
  const notifId = notificationIdForWait(waitId);

  return new Promise<WaitResponse>((resolve, reject) => {
    let settled = false;
    let popupWindowId: number | undefined;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      context.signal?.removeEventListener('abort', onAbort);
      pendingWaits.delete(waitId);
      void browser.notifications?.clear(notifId).catch(() => undefined);
      if (popupWindowId !== undefined) {
        const winId = popupWindowId;
        popupWindowId = undefined;
        // Brief delay lets the user's button click finish before the popup closes.
        setTimeout(() => void browser.windows?.remove(winId).catch(() => undefined), 200);
      }
      broadcastState();
    };

    const onAbort = () => {
      cleanup();
      reject(new SessionError('CANCELLED', 'Tool call was cancelled while waiting for the user.'));
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new SessionError('APPROVAL_TIMEOUT', `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for user response.`));
    }, timeoutMs);

    context.signal?.addEventListener('abort', onAbort, { once: true });

    const record: PendingWaitRecord = {
      info,
      notificationId: notifId,
      resolve: (response) => {
        cleanup();
        resolve(response);
      },
      reject: (err) => {
        cleanup();
        reject(err);
      },
      cleanup,
    };
    pendingWaits.set(waitId, record);
    broadcastState();

    // Fixed-wording Chrome notification: never interpolates raw untrusted page button/target text (L5).
    void getTranslator()
      .then(async (t) => {
        if (settled) return;
        const w = context.reason;
        if (browser.notifications && currentSettings?.agent.notifications !== false) {
          const message =
            w.kind === 'handoff'
              ? t(`agent.handoff.${w.reason}`, { site: w.site })
              : w.kind === 'approval'
                ? t('agent.approval.body', { site: w.site || w.tool })
                : w.kind === 'permission'
                  ? t('agent.notification.permission', { origin: w.origin })
                  : t('agent.notification.question');
          await browser.notifications
            .create(notifId, {
              type: 'basic',
              iconUrl: browser.runtime.getURL('/icon/128.png'),
              title: t('mcp.approval.notificationTitle', { client: context.clientName }),
              message,
              requireInteraction: true,
            })
            .catch(() => undefined);
        }
        if (settled) return;
        const popup = await browser.windows
          ?.create({
            url: approvalUrl(encodeURIComponent(waitId)),
            type: 'popup',
            width: 460,
            height: 560,
            focused: true,
          })
          .catch(() => undefined);
        if (popup?.id !== undefined) {
          if (settled) {
            void browser.windows?.remove(popup.id).catch(() => undefined);
          } else {
            popupWindowId = popup.id;
            record.windowId = popup.id;
          }
        }
      })
      .catch(() => undefined);

    if (context.auto) {
      void context.auto(() => settled).then((autoResponse) => {
        if (autoResponse && !settled) {
          record.resolve(autoResponse);
        }
      });
    }
  });
}

function enqueueToolCall(msg: Extract<BridgeToExtMessage, { type: 'tool.call' }>): void {
  // Reject calls targeting terminated or unknown sessions — never silently resurrect a stopped session (H6).
  if (terminatedSessions.has(msg.sessionId) || !sessions.has(msg.sessionId)) {
    sendToBridge({
      type: 'tool.result',
      requestId: msg.requestId,
      ok: false,
      error: {
        code: 'MCP_DISABLED',
        message: 'MCP session was disconnected or not initialized. Re-initialize the MCP client to start a fresh session.',
      },
    });
    return;
  }

  const active = sessions.get(msg.sessionId)!;
  const abort = new AbortController();
  inFlightCalls.set(msg.requestId, { sessionId: active.sessionId, abort });

  // Serialize tool execution strictly FIFO per session so concurrent calls never race currentTabId / guards (H5).
  const run = async () => {
    if (abort.signal.aborted || !sessions.has(active.sessionId)) {
      sendToBridge({
        type: 'tool.result',
        requestId: msg.requestId,
        ok: false,
        error: { code: 'CANCELLED', message: 'Tool call was cancelled.' },
      });
      return;
    }
    await executeToolCall(active, msg, abort);
  };

  active.queue = active.queue.then(run, run).finally(() => {
    inFlightCalls.delete(msg.requestId);
  });
}

async function executeToolCall(
  active: ActiveMcpSession,
  msg: Extract<BridgeToExtMessage, { type: 'tool.call' }>,
  abort: AbortController,
): Promise<void> {
  const startedAt = Date.now();
  active.lastCallAt = startedAt;
  active.activeTool = msg.tool;
  activeRequestBySession.set(active.sessionId, msg.requestId);
  broadcastState();

  let risk: RiskLevel = 0;
  let host: string | undefined;
  let target: string | undefined;

  try {
    // Always read the latest persisted settings before running a tool call so policy/scope/kill-switch changes
    // take effect immediately without racing chrome.storage.onChanged delivery.
    currentSettings = await loadSettings();
    await sharedTabsReady;
    if (!currentSettings.mcp.enabled) {
      throw new SessionError('MCP_DISABLED', 'MCP bridge is disabled in Browser Helper Lite.');
    }
    const out = await dispatchMcpTool(active.browserSession, msg.tool, msg.args ?? {}, abort.signal);
    risk = out.risk;
    host = out.host;
    target = out.target;

    sendToBridge({
      type: 'tool.result',
      requestId: msg.requestId,
      ok: true,
      content: out.content,
    });
    recordAudit({
      at: startedAt,
      sessionId: active.sessionId,
      clientName: active.clientName,
      tool: msg.tool,
      host,
      target,
      risk,
      outcome: 'done',
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    const sessionErr =
      error instanceof SessionError
        ? error
        : new SessionError('ACTION_ERROR', error instanceof Error ? error.message : String(error));
    const code: McpErrorCode = sessionErr.code;
    risk = sessionErr.meta?.risk ?? risk;
    host = sessionErr.meta?.host ?? host;
    target = sessionErr.meta?.target ?? target;

    sendToBridge({
      type: 'tool.result',
      requestId: msg.requestId,
      ok: false,
      error: {
        code,
        message: sessionErr.message,
        ...(sessionErr.meta?.freshView ? { freshView: sessionErr.meta.freshView } : {}),
      },
    });
    const outcome: McpAuditEntry['outcome'] =
      code === 'APPROVAL_TIMEOUT'
        ? 'timeout'
        : code === 'CANCELLED'
          ? 'cancelled'
          : code === 'USER_REJECTED' || code === 'SITE_BLOCKED' || code === 'PERMISSION_DENIED' || code === 'FORBIDDEN_FIELD' || code === 'TAB_OUT_OF_SCOPE'
            ? 'rejected'
            : 'error';
    recordAudit({
      at: startedAt,
      sessionId: active.sessionId,
      clientName: active.clientName,
      tool: msg.tool,
      host,
      target,
      risk,
      outcome,
      detail: sessionErr.message,
      durationMs: Date.now() - startedAt,
    });
  } finally {
    if (activeRequestBySession.get(active.sessionId) === msg.requestId) {
      activeRequestBySession.delete(active.sessionId);
    }
    if (active.activeTool === msg.tool) active.activeTool = undefined;
    broadcastState();
  }
}

async function handleChallenge(socket: WebSocket, msg: Extract<BridgeToExtMessage, { type: 'hello_challenge' }>): Promise<void> {
  if (ws !== socket || wsAuthenticated || !pendingClientNonce || !pendingHandshakeToken) return;
  const clientNonce = pendingClientNonce;
  const token = pendingHandshakeToken;
  const serverNonce = typeof msg.serverNonce === 'string' ? msg.serverNonce : '';
  const serverProof = typeof msg.serverProof === 'string' ? msg.serverProof.toLowerCase() : '';

  if (!/^[0-9a-f]{32,128}$/i.test(serverNonce) || !/^[0-9a-f]{64}$/i.test(serverProof)) {
    status = 'authError';
    lastError = 'Local bridge sent an invalid authentication challenge.';
    socket.close(4401, 'invalid challenge');
    broadcastState();
    return;
  }

  // Mutual auth (H3): verify the bridge knows our pairing token BEFORE proving our own identity.
  const expectedServerProof = await hmacSha256Hex(token, `bhl-mcp-hub:${clientNonce}:${serverNonce}`);
  if (ws !== socket) return;
  if (!constantTimeEqual(serverProof, expectedServerProof)) {
    status = 'authError';
    lastError = 'Local listener failed mutual authentication (token mismatch or untrusted listener).';
    clearTimers();
    socket.close(4401, 'hub auth failed');
    broadcastState();
    return;
  }

  const clientProof = await hmacSha256Hex(token, `bhl-mcp-ext:${serverNonce}:${clientNonce}`);
  if (ws !== socket) return;
  provenSocket = socket;
  const settings = currentSettings ?? (await loadSettings());
  const mode = settings.mcp.mode === 'followAgent' ? settings.agent.mode : settings.mcp.mode;
  const manifest = browser.runtime.getManifest();
  sendToBridge({
    type: 'hello_auth',
    clientProof,
    extensionVersion: manifest.version,
    tools: MCP_TOOL_DEFINITIONS,
    capabilities: {
      cdp: settings.agent.useCdp,
      tabScope: settings.mcp.tabScope,
      mode,
    },
  });
}

function handleBridgeMessage(socket: WebSocket, raw: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const msg = parsed as BridgeToExtMessage;

  if (msg.type === 'hello_challenge') {
    void handleChallenge(socket, msg);
    return;
  }

  if (msg.type === 'hello_error') {
    status = 'authError';
    lastError = typeof msg.message === 'string' && msg.message ? msg.message : 'Pairing token mismatch.';
    wsAuthenticated = false;
    clearTimers();
    broadcastState();
    return;
  }

  if (msg.type === 'hello_ok') {
    // Whatever listens on the port can say this. Only a bridge that proved it knows the token may give commands.
    if (provenSocket !== socket) {
      status = 'authError';
      lastError = 'Local listener skipped mutual authentication (untrusted listener).';
      clearTimers();
      socket.close(4401, 'hub not authenticated');
      broadcastState();
      return;
    }
    wsAuthenticated = true;
    pendingClientNonce = undefined;
    pendingHandshakeToken = undefined;
    status = 'connected';
    bridgeVersion = typeof msg.bridgeVersion === 'string' ? msg.bridgeVersion : undefined;
    lastError = undefined;
    backoffMs = INITIAL_BACKOFF_MS;

    // Reconcile local sessions against the Hub's live clients so restarted Hubs never leave leaked leases (M3). After a
    // hub exits, the other clients join the new one a little later than we do, so they get a moment.
    namedSessions.clear();
    for (const client of msg.activeClients ?? []) namedSessions.add(client.sessionId);
    endOrphansAfter(REJOIN_GRACE_MS);

    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      sendToBridge({ type: 'ping', ts: Date.now() });
    }, PING_INTERVAL_MS);
    broadcastState();
    return;
  }

  // Never process commands before mutual authentication completes.
  if (!wsAuthenticated) return;

  switch (msg.type) {
    case 'ping':
      sendToBridge({ type: 'pong', ts: Date.now() });
      break;
    case 'pong':
      break;
    case 'session.open':
      if (typeof msg.sessionId === 'string' && msg.sessionId) {
        namedSessions.add(msg.sessionId);
        void createSession(msg.sessionId, {
          clientName: msg.clientName,
          clientVersion: msg.clientVersion,
          transport: msg.transport,
        });
      }
      break;
    case 'session.close':
      if (typeof msg.sessionId === 'string' && msg.sessionId) {
        void terminateSession(msg.sessionId);
      }
      break;
    case 'tool.call':
      if (typeof msg.requestId === 'string' && typeof msg.sessionId === 'string' && typeof msg.tool === 'string') {
        enqueueToolCall(msg);
      }
      break;
    case 'tool.cancel': {
      const call = typeof msg.requestId === 'string' ? inFlightCalls.get(msg.requestId) : undefined;
      call?.abort.abort();
      break;
    }
  }
}

async function connectBridge(): Promise<void> {
  if (!ENABLE_MCP_BRIDGE) return;
  const settings = currentSettings ?? (await loadSettings());
  currentSettings = settings;
  if (!settings.mcp.enabled) {
    await disconnectBridge('disabled');
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const token = await ensureMcpToken();
  // MCP may have been turned off, or another attempt started, in the meantime.
  if (!currentSettings?.mcp.enabled || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) return;
  const port = currentSettings.mcp.port;
  status = 'connecting';
  lastError = undefined;
  wsAuthenticated = false;
  broadcastState();

  // Keep an alarm while enabled so Chrome wakes the MV3 Service Worker if suspended.
  void browser.alarms?.create(MCP_ALARM_NAME, { periodInMinutes: MCP_ALARM_MINUTES });

  let socket: WebSocket;
  try {
    socket = new WebSocket(`ws://127.0.0.1:${port}/ext`);
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    scheduleReconnect();
    broadcastState();
    return;
  }

  ws = socket;

  socket.addEventListener('open', () => {
    if (ws !== socket) {
      socket.close();
      return;
    }
    const clientNonce = randomHex(32);
    pendingClientNonce = clientNonce;
    pendingHandshakeToken = token;
    // Send only a random nonce first — zero secret material leaves Chrome until the Hub proves itself (H3).
    sendToBridge({
      type: 'hello_init',
      protocolVersion: MCP_BRIDGE_PROTOCOL_VERSION,
      clientNonce,
    });
  });

  socket.addEventListener('message', (event) => {
    if (ws !== socket) return;
    if (typeof event.data === 'string') handleBridgeMessage(socket, event.data);
  });

  socket.addEventListener('error', () => {
    if (ws !== socket) return;
    if (status !== 'authError') lastError = `Waiting for local bridge on 127.0.0.1:${port}`;
  });

  socket.addEventListener('close', (event) => {
    if (ws !== socket) return;
    ws = undefined;
    if (wsAuthenticated) {
      abortCalls();
      namedSessions.clear();
      endOrphansAfter(LOST_BRIDGE_GRACE_MS);
    }
    wsAuthenticated = false;
    provenSocket = undefined;
    pendingClientNonce = undefined;
    pendingHandshakeToken = undefined;
    clearTimers();
    if (event.code === 4401) {
      status = 'authError';
      lastError = lastError || 'Pairing token mismatch. Re-run setup or update ~/.browser-helper-lite/mcp.json.';
      broadcastState();
      return;
    }
    if (currentSettings?.mcp.enabled) {
      status = 'connecting';
      bridgeVersion = undefined;
      scheduleReconnect();
    } else {
      status = 'disabled';
      bridgeVersion = undefined;
      lastError = undefined;
    }
    broadcastState();
  });
}

/**
 * Connects again without ending the sessions: their clients could not come
 * back by themselves. The hub names the ones that live on in `hello_ok`.
 */
async function reconnectBridge(): Promise<void> {
  clearTimers();
  abortCalls();
  const closing = ws;
  ws = undefined;
  wsAuthenticated = false;
  provenSocket = undefined;
  pendingClientNonce = undefined;
  pendingHandshakeToken = undefined;
  namedSessions.clear();
  if (sessions.size > 0) endOrphansAfter(LOST_BRIDGE_GRACE_MS);
  closing?.close(1000, 'reconnecting');
  backoffMs = INITIAL_BACKOFF_MS;
  await connectBridge();
}

/** Ends every session for good and lets go of the bridge. */
async function disconnectBridge(nextStatus: McpConnectionStatus): Promise<void> {
  clearTimers();
  clearTimeout(orphanTimer);
  void browser.alarms?.clear(MCP_ALARM_NAME).catch(() => undefined);
  abortCalls();
  for (const [waitId, rec] of pendingWaits.entries()) {
    pendingWaits.delete(waitId);
    rec.cleanup();
    rec.reject(new SessionError('MCP_DISABLED', 'MCP was disabled by the user.'));
  }
  const activeSessions = [...sessions.keys()];
  await Promise.all(activeSessions.map((id) => terminateSession(id, 'MCP disabled by user.')));
  wsAuthenticated = false;
  provenSocket = undefined;
  namedSessions.clear();
  pendingClientNonce = undefined;
  pendingHandshakeToken = undefined;
  if (ws) {
    const closing = ws;
    ws = undefined;
    try {
      closing.close(1000, 'disabled');
    } catch {
      // Ignore close errors.
    }
  }
  status = nextStatus;
  bridgeVersion = undefined;
  lastError = undefined;
  backoffMs = INITIAL_BACKOFF_MS;
  broadcastState();
}

/** Stops all MCP activity immediately (used when erasing all extension data). */
export async function stopMcpService(): Promise<void> {
  sharedTabs.clear();
  terminatedSessions.clear();
  auditLog = [];
  await disconnectBridge('disabled');
}

/**
 * Releases any MCP session's hold on `tabId` so a user-initiated built-in side
 * panel turn can cleanly take over the tab without concurrent CDP/input races (M7).
 */
export async function releaseMcpLeasesForTab(tabId: number): Promise<void> {
  for (const active of sessions.values()) {
    if (active.browserSession.tabs.has(tabId)) {
      await active.browserSession.evictTab(tabId);
    }
  }
  broadcastState();
}

export function isTabSharedWithMcp(tabId: number): boolean {
  return sharedTabs.has(tabId);
}

/** Toggles explicit sharing for `tabId`, binding the share strictly to the tab's current origin (H7). */
export async function toggleShareTabForMcp(tabId: number): Promise<boolean> {
  await sharedTabsReady;
  if (sharedTabs.has(tabId)) {
    await setShared(tabId, undefined);
    return false;
  }
  const tab = await browser.tabs.get(tabId).catch(() => undefined);
  const origin = originOfUrl(tab?.url);
  if (!origin) return false;
  await setShared(tabId, origin);
  return true;
}

function respondToWait(waitId: string, response: WaitResponse): void {
  const rec = pendingWaits.get(waitId);
  if (!rec) return;
  const waiting = rec.info.reason;
  const matches =
    (waiting.kind === 'approval' && response.kind === 'approval' && waiting.actionId === response.actionId) ||
    (waiting.kind === 'permission' && response.kind === 'permission') ||
    (waiting.kind === 'handoff' && response.kind === 'continue');
  if (matches) rec.resolve(response);
}

function handleUiMessage(message: McpUiClientMessage, port: Browser.runtime.Port): void {
  switch (message.type) {
    case 'mcp.subscribe':
      port.postMessage({ type: 'mcp.state', state: snapshotState() } satisfies McpUiServerMessage);
      return;
    case 'mcp.reconnect':
      if (currentSettings?.mcp.enabled) void reconnectBridge();
      return;
    case 'mcp.disconnectSession':
      void terminateSession(message.sessionId, 'Disconnected by user from Settings.');
      return;
    case 'mcp.getToken':
      // Only create a token on demand when MCP is enabled (L6).
      void loadSettings()
        .then((s) => (s.mcp.enabled ? ensureMcpToken() : getMcpToken()))
        .then((token) => {
          try {
            port.postMessage({ type: 'mcp.token', token: token ?? '' } satisfies McpUiServerMessage);
          } catch {
            // Port closed.
          }
        });
      return;
    case 'mcp.rotateToken':
      void rotateMcpToken().then((token) => {
        try {
          port.postMessage({ type: 'mcp.token', token } satisfies McpUiServerMessage);
        } catch {
          // Port closed.
        }
        if (currentSettings?.mcp.enabled) {
          backoffMs = INITIAL_BACKOFF_MS;
          void disconnectBridge('connecting').then(() => connectBridge());
        }
      });
      return;
    case 'mcp.shareTab':
      void browser.tabs
        .get(message.tabId)
        .then((tab) => {
          const origin = originOfUrl(tab?.url);
          if (origin) void setShared(message.tabId, origin);
        })
        .catch(() => undefined);
      return;
    case 'mcp.unshareTab':
      void setShared(message.tabId, undefined);
      return;
    case 'mcp.clearAudit':
      auditLog = [];
      void persistAudit();
      broadcastState();
      return;
    case 'mcp.respond':
      respondToWait(message.waitId, message.response);
      return;
  }
}

export function registerMcpService(): void {
  if (initialized || !ENABLE_MCP_BRIDGE) return;
  initialized = true;
  registerTabLeaseCleanup();
  sharedTabsReady = loadSharedTabs().catch(() => undefined);

  void browser.storage.session
    ?.get(AUDIT_SESSION_KEY)
    .then((data) => {
      const stored = data?.[AUDIT_SESSION_KEY];
      if (Array.isArray(stored)) auditLog = stored as McpAuditEntry[];
    })
    .catch(() => undefined);

  browser.runtime.onConnect.addListener((port: Browser.runtime.Port) => {
    if (port.name !== MCP_PORT_NAME) return;
    if (!isExtensionPage(port.sender)) {
      port.disconnect();
      return;
    }
    uiPorts.add(port);
    port.postMessage({ type: 'mcp.state', state: snapshotState() } satisfies McpUiServerMessage);
    port.onDisconnect.addListener(() => uiPorts.delete(port));
    port.onMessage.addListener((message: McpUiClientMessage) => handleUiMessage(message, port));
  });

  // Handle Stop / Continue clicks from the in-page closed Shadow DOM overlay on MCP tabs (top frame only, L7).
  browser.runtime.onMessage.addListener((message: OverlayMessage, sender) => {
    if (message?.type !== 'agent.overlay') return undefined;
    if (sender.frameId !== undefined && sender.frameId !== 0) return undefined;
    const tabId = sender.tab?.id;
    if (tabId === undefined) return undefined;
    // The one that works there: others may have read the tab, and the side panel's assistant answers for its own.
    const owner = tabLeases.ownerOf(tabId)?.ownerId;
    const active = [...sessions.values()].find((s) => (owner ? owner === `mcp:${s.sessionId}` : s.browserSession.tabs.has(tabId)));
    if (!active) return undefined;
    if (message.action === 'stop') active.browserSession.handleOverlayAction('stop');
    else if (message.action === 'continue') active.browserSession.handleOverlayAction('continue');
    return undefined;
  });

  browser.tabs.onRemoved.addListener((tabId) => void setShared(tabId, undefined));

  // Auto-unshare a shared user tab if it navigates to a different origin (H7).
  browser.tabs.onUpdated.addListener((tabId, change) => {
    const url = change.url;
    if (!url) return;
    void sharedTabsReady.then(() => {
      const allowedOrigin = sharedTabs.get(tabId);
      if (allowedOrigin && originOfUrl(url) !== allowedOrigin) return setShared(tabId, undefined);
    });
  });

  // Closing an approval/permission popup window via X denies immediately instead of hanging until timeout (M8).
  browser.windows?.onRemoved.addListener((windowId) => {
    for (const rec of pendingWaits.values()) {
      if (rec.windowId !== windowId) continue;
      rec.windowId = undefined;
      if (rec.info.reason.kind === 'approval') {
        rec.resolve({ kind: 'approval', actionId: rec.info.reason.actionId, decision: 'deny' });
      } else if (rec.info.reason.kind === 'permission') {
        rec.resolve({ kind: 'permission', granted: false });
      }
      // For handoff, keep waiting so clicking the notification can reopen the popup or user can click overlay Continue.
    }
  });

  browser.alarms?.onAlarm.addListener((alarm) => {
    if (alarm.name === MCP_ALARM_NAME && currentSettings?.mcp.enabled) {
      void connectBridge();
    }
  });

  browser.notifications?.onClicked.addListener((id) => {
    const rec = [...pendingWaits.values()].find((w) => w.notificationId === id);
    if (!rec) return;
    void browser.notifications?.clear(id).catch(() => undefined);
    if (rec.windowId !== undefined) {
      void browser.windows?.update(rec.windowId, { focused: true }).catch(() => undefined);
    } else {
      void browser.windows
        ?.create({
          url: approvalUrl(encodeURIComponent(rec.info.waitId)),
          type: 'popup',
          width: 460,
          height: 560,
          focused: true,
        })
        .then((w) => {
          if (w?.id !== undefined) rec.windowId = w.id;
        })
        .catch(() => undefined);
    }
  });

  // React immediately when the user toggles MCP, changes port/tabScope/useCdp.
  watchSettings((next) => {
    const prev = appliedSettings;
    appliedSettings = next;
    currentSettings = next;
    const wasEnabled = Boolean(prev?.mcp.enabled);
    const portChanged = prev !== undefined && prev.mcp.port !== next.mcp.port;
    const scopeChanged = prev !== undefined && prev.mcp.tabScope !== next.mcp.tabScope;
    const cdpChanged = prev !== undefined && prev.agent.useCdp !== next.agent.useCdp;

    if (!next.mcp.enabled) {
      if (wasEnabled || status !== 'disabled') void disconnectBridge('disabled');
      return;
    }
    if (!wasEnabled || portChanged) {
      void reconnectBridge();
      return;
    }
    if (cdpChanged) {
      for (const active of sessions.values()) active.browserSession.syncPolicy();
    }
    if (scopeChanged) {
      void Promise.all([...sessions.values()].map((s) => s.browserSession.revokeOutOfScopeTabs())).finally(() => broadcastState());
    } else {
      broadcastState();
    }
  });

  void loadSettings().then((settings) => {
    currentSettings = settings;
    appliedSettings = settings;
    if (settings.mcp.enabled) {
      void connectBridge();
    } else {
      status = 'disabled';
      updateBadge();
    }
  });
}
