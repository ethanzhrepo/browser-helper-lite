import { Check, Clock, ExternalLink, Hand, KeyRound, ShieldAlert, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { browser, type Browser } from 'wxt/browser';
import type { ApprovalDecision, WaitResponse } from '../../src/agent/types';
import {
  MCP_PORT_NAME,
  type McpPendingWait,
  type McpStateSnapshot,
  type McpUiClientMessage,
  type McpUiServerMessage,
} from '../../src/mcp/protocol';
import { requestHostAccess } from '../../src/permissions/hosts';
import { BrandMark, Button } from '../../src/ui/Button';

/** Prevent accidental approval clicks right as the popup steals focus (§8.1). */
const ALLOW_COOLDOWN_MS = 500;

const ONE_BY_ONE_REASONS = new Set(['sensitivePage', 'exfiltration', 'secret', 'injection', 'unseen', 'social', 'download']);

export function McpApproval() {
  const { t } = useTranslation();
  const requestedWaitId = new URLSearchParams(location.search).get('waitId');
  const [wait, setWait] = useState<McpPendingWait | undefined>();
  const [loaded, setLoaded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [allowReady, setAllowReady] = useState(false);
  const [sent, setSent] = useState(false);
  const sentRef = useRef(false);
  const portRef = useRef<Browser.runtime.Port | undefined>(undefined);

  useEffect(() => {
    const port = browser.runtime.connect({ name: MCP_PORT_NAME });
    portRef.current = port;
    const onMessage = (msg: McpUiServerMessage) => {
      if (msg.type !== 'mcp.state') return;
      const state: McpStateSnapshot = msg.state;
      const matched = requestedWaitId
        ? state.pendingWaits.find((w) => w.waitId === requestedWaitId)
        : state.pendingWaits[0];
      setWait(matched);
      setLoaded(true);
      if (!matched && sentRef.current) setTimeout(() => window.close(), 150);
    };
    port.onMessage.addListener(onMessage);
    port.postMessage({ type: 'mcp.subscribe' } satisfies McpUiClientMessage);
    return () => {
      port.onMessage.removeListener(onMessage);
      port.disconnect();
      portRef.current = undefined;
    };
  }, [requestedWaitId]);

  useEffect(() => {
    if (!wait) return;
    setAllowReady(false);
    const cool = setTimeout(() => setAllowReady(true), ALLOW_COOLDOWN_MS);
    const tick = setInterval(() => setNow(Date.now()), 500);
    return () => {
      clearTimeout(cool);
      clearInterval(tick);
    };
  }, [wait?.waitId]);

  const sendResponse = (response: WaitResponse) => {
    if (!wait || sentRef.current) return;
    sentRef.current = true;
    setSent(true);
    portRef.current?.postMessage({ type: 'mcp.respond', waitId: wait.waitId, response } satisfies McpUiClientMessage);
    setTimeout(() => window.close(), 180);
  };

  const focusTab = async () => {
    if (wait?.tabId === undefined) return;
    const tab = await browser.tabs.get(wait.tabId).catch(() => undefined);
    if (!tab) return;
    await browser.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
    await browser.tabs.update(wait.tabId, { active: true }).catch(() => undefined);
  };

  const remainingSec = wait ? Math.max(0, Math.ceil((wait.expiresAt - now) / 1000)) : 0;

  if (!loaded) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg p-6 text-sm text-muted">
        {t('mcp.approval.loading')}
      </div>
    );
  }

  if (!wait) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-bg p-6 text-center text-fg">
        <BrandMark size="md" />
        <p className="text-sm font-medium">{t('mcp.approval.resolved')}</p>
        <Button size="sm" variant="soft" onClick={() => window.close()}>
          {t('mcp.approval.close')}
        </Button>
      </div>
    );
  }

  const reason = wait.reason;

  return (
    <div className="flex min-h-screen flex-col bg-bg text-fg" data-testid="mcp-approval-popup">
      <header className="flex items-center justify-between gap-2 border-b border-line bg-surface px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <BrandMark size="sm" />
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold">{t('mcp.approval.title')}</div>
            <div className="truncate text-xs text-muted">{t('mcp.approval.fromClient', { client: wait.clientName })}</div>
          </div>
        </div>
        <span className="flex shrink-0 items-center gap-1 rounded-full bg-subtle px-2.5 py-1 font-mono text-xs tabular-nums text-muted">
          <Clock className="h-3.5 w-3.5" />
          {remainingSec}s
        </span>
      </header>

      <main className="flex-1 space-y-4 p-4">
        {reason.kind === 'approval' && (() => {
          const oneByOne = reason.risk >= 3 || ONE_BY_ONE_REASONS.has(reason.reason);
          const allow = (decision: ApprovalDecision) =>
            sendResponse({ kind: 'approval', actionId: reason.actionId, decision });

          return (
            <div className="space-y-4" data-testid="mcp-approval-card">
              <div className="flex items-start gap-3 rounded-xl border border-warning/35 bg-warning-soft/40 p-3.5">
                <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold">{reason.site || reason.tool}</span>
                    <span className="rounded bg-warning/20 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-warning">
                      L{reason.risk}
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-muted">
                    {t(`agent.approval.reason.${reason.reason}`, { defaultValue: reason.reason })}
                  </p>
                </div>
              </div>

              <div className="space-y-2 rounded-xl border border-line bg-surface p-3.5 text-xs">
                <div className="flex items-center justify-between gap-2 text-faint">
                  <span>{t('mcp.approval.actionLabel')}</span>
                  <span className="font-mono text-fg">{reason.tool}</span>
                </div>
                <div className="break-all rounded-lg bg-subtle p-2.5 font-mono text-xs text-fg" data-testid="mcp-approval-target">
                  {reason.target}
                </div>
                {reason.submits !== undefined && (
                  <p className="text-xs text-warning">
                    {reason.submits
                      ? t('agent.approval.submits', { button: reason.submits })
                      : t('agent.approval.submitsForm')}
                  </p>
                )}
                {reason.preview && (
                  <img
                    src={reason.preview}
                    alt={t('agent.approval.preview')}
                    className="mt-2 max-h-40 w-full rounded-lg border border-line object-contain bg-subtle"
                  />
                )}
              </div>

              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!allowReady || sent}
                  onClick={() => allow('allowOnce')}
                  data-testid="mcp-approve-once"
                >
                  <Check className="h-3.5 w-3.5" />
                  {t('agent.approval.allowOnce')}
                </Button>
                {!oneByOne && (
                  <>
                    <Button
                      variant="soft"
                      size="sm"
                      disabled={!allowReady || sent}
                      onClick={() => allow('allowTask')}
                      data-testid="mcp-approve-session"
                    >
                      {t('mcp.approval.allowSession')}
                    </Button>
                    <Button
                      variant="soft"
                      size="sm"
                      disabled={!allowReady || sent}
                      onClick={() => allow('allowSite')}
                      data-testid="mcp-approve-site"
                    >
                      {t('agent.approval.allowSite')}
                    </Button>
                  </>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={sent}
                  onClick={() => allow('deny')}
                  className="ml-auto text-danger hover:bg-danger-soft"
                  data-testid="mcp-approve-deny"
                >
                  <X className="h-3.5 w-3.5" />
                  {t('agent.approval.deny')}
                </Button>
              </div>
            </div>
          );
        })()}

        {reason.kind === 'permission' && (
          <div className="space-y-4" data-testid="mcp-permission-card">
            <div className="flex items-start gap-3 rounded-xl border border-accent/30 bg-accent-soft/50 p-3.5">
              <KeyRound className="mt-0.5 h-5 w-5 shrink-0 text-accent" />
              <div className="min-w-0 space-y-1">
                <div className="text-sm font-semibold">{t('agent.permission.title')}</div>
                <p className="text-xs leading-relaxed text-muted">
                  {t('mcp.approval.permissionHint', { client: wait.clientName, origin: reason.origin })}
                </p>
              </div>
            </div>
            <div className="break-all rounded-lg bg-subtle p-2.5 font-mono text-xs text-fg">{reason.url}</div>
            <div className="flex gap-2">
              <Button
                variant="primary"
                size="sm"
                disabled={!allowReady || sent}
                data-testid="mcp-permission-grant"
                onClick={() => {
                  // Must call chrome.permissions.request synchronously inside the user click handler.
                  void requestHostAccess(reason.url)
                    .then((granted) => sendResponse({ kind: 'permission', granted }))
                    .catch(() => sendResponse({ kind: 'permission', granted: false }));
                }}
              >
                <Check className="h-3.5 w-3.5" />
                {t('agent.permission.allowSite')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={sent}
                onClick={() => sendResponse({ kind: 'permission', granted: false })}
                data-testid="mcp-permission-deny"
              >
                {t('agent.approval.deny')}
              </Button>
            </div>
          </div>
        )}

        {reason.kind === 'handoff' && (
          <div className="space-y-4" data-testid="mcp-handoff-card">
            <div className="flex items-start gap-3 rounded-xl border border-warning/35 bg-warning-soft/40 p-3.5">
              <Hand className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
              <div className="min-w-0 space-y-1">
                <div className="text-sm font-semibold">
                  {t(`agent.handoff.${reason.reason}`, { site: reason.site })}
                </div>
                {reason.message && (
                  <div className="mt-1.5 rounded-lg border border-line bg-surface p-2 text-xs leading-relaxed text-fg">
                    <div className="mb-0.5 text-[11px] font-medium text-muted">
                      {t('mcp.approval.fromClient', { client: wait.clientName })}
                    </div>
                    <p>{reason.message}</p>
                  </div>
                )}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {wait.tabId !== undefined && (
                <Button variant="soft" size="sm" onClick={() => void focusTab()}>
                  <ExternalLink className="h-3.5 w-3.5" />
                  {t('mcp.approval.focusTab')}
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                disabled={!allowReady || sent}
                onClick={() => sendResponse({ kind: 'continue' })}
                data-testid="mcp-handoff-continue"
              >
                <Check className="h-3.5 w-3.5" />
                {t('agent.overlay.continue')}
              </Button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
