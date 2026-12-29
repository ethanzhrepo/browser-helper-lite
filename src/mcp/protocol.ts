import type { SessionErrorCode } from '../agent/browser-session';
import type { RiskLevel, WaitReason, WaitResponse } from '../agent/types';
import type { AgentMode, McpTabScope } from '../shared/types';

export const MCP_BRIDGE_PROTOCOL_VERSION = 1;

export type McpErrorCode =
  | 'EXTENSION_OFFLINE'
  | 'UNAUTHORIZED'
  | 'INVALID_ARGS'
  | SessionErrorCode;

export type McpContentItem =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: 'image/jpeg' | 'image/png' };

export interface McpToolResultPayload {
  requestId: string;
  ok: boolean;
  content?: McpContentItem[];
  error?: {
    code: McpErrorCode;
    message: string;
    freshView?: string;
  };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

/** Messages sent from the extension Service Worker to the local MCP bridge over loopback WS. */
export type ExtToBridgeMessage =
  | {
      type: 'hello_init';
      protocolVersion: number;
      clientNonce: string;
    }
  | {
      type: 'hello_auth';
      clientProof: string;
      extensionVersion: string;
      tools: McpToolDefinition[];
      capabilities: {
        cdp: boolean;
        tabScope: McpTabScope;
        mode: AgentMode;
      };
    }
  | ({ type: 'tool.result' } & McpToolResultPayload)
  | { type: 'tool.progress'; requestId: string; status: string; message: string }
  | { type: 'session.terminated'; sessionId: string; reason: string }
  | { type: 'ping'; ts: number }
  | { type: 'pong'; ts: number };

/** Messages sent from the local MCP bridge to the extension Service Worker over loopback WS. */
export type BridgeToExtMessage =
  | {
      type: 'hello_challenge';
      serverNonce: string;
      serverProof: string;
    }
  | {
      type: 'hello_ok';
      bridgeVersion: string;
      hubPid: number;
      activeClients?: Array<{
        sessionId: string;
        clientName: string;
        clientVersion?: string;
        transport: 'stdio' | 'http';
      }>;
    }
  | { type: 'hello_error'; code: McpErrorCode; message: string }
  | {
      type: 'session.open';
      sessionId: string;
      clientName: string;
      clientVersion?: string;
      transport: 'stdio' | 'http';
    }
  | { type: 'session.close'; sessionId: string }
  | {
      type: 'tool.call';
      requestId: string;
      sessionId: string;
      tool: string;
      args: Record<string, unknown>;
    }
  | { type: 'tool.cancel'; requestId: string; reason?: string }
  | { type: 'ping'; ts: number }
  | { type: 'pong'; ts: number };

// ---- Extension-internal live state & approval protocol ----

export const MCP_PORT_NAME = 'mcp';

export type McpConnectionStatus = 'disabled' | 'connecting' | 'connected' | 'authError';

export interface McpSessionSummary {
  sessionId: string;
  clientName: string;
  clientVersion?: string;
  transport: 'stdio' | 'http';
  connectedAt: number;
  lastCallAt?: number;
  tabIds: number[];
  activeTool?: string;
  hasInjectionWarning?: boolean;
}

export interface McpAuditEntry {
  id: string;
  at: number;
  sessionId: string;
  clientName: string;
  tool: string;
  host?: string;
  target?: string;
  risk: RiskLevel;
  outcome: 'done' | 'rejected' | 'error' | 'timeout' | 'cancelled';
  detail?: string;
  durationMs: number;
}

export interface McpPendingWait {
  waitId: string;
  sessionId: string;
  clientName: string;
  tabId?: number;
  reason: WaitReason;
  createdAt: number;
  expiresAt: number;
}

export interface McpStateSnapshot {
  status: McpConnectionStatus;
  port: number;
  bridgeVersion?: string;
  lastError?: string;
  sessions: McpSessionSummary[];
  sharedTabIds: number[];
  pendingWaits: McpPendingWait[];
  audit: McpAuditEntry[];
}

export type McpUiClientMessage =
  | { type: 'mcp.subscribe' }
  | { type: 'mcp.reconnect' }
  | { type: 'mcp.disconnectSession'; sessionId: string }
  | { type: 'mcp.rotateToken' }
  | { type: 'mcp.getToken' }
  | { type: 'mcp.shareTab'; tabId: number }
  | { type: 'mcp.unshareTab'; tabId: number }
  | { type: 'mcp.clearAudit' }
  | { type: 'mcp.respond'; waitId: string; response: WaitResponse };

export type McpUiServerMessage =
  | { type: 'mcp.state'; state: McpStateSnapshot }
  | { type: 'mcp.token'; token: string };
