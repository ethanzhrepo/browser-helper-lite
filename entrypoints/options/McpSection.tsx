import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderLock,
  Globe,
  Layers,
  Package,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  Unplug,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { browser, type Browser } from 'wxt/browser';
import {
  BROWSER_HELPER_MCP_SKILL_MD,
  MCP_PLUGIN_NAME,
  MCP_SKILL_NAME,
  zipMcpPlugin,
  zipMcpSkill,
} from '../../src/mcp/client-skill';
import {
  MCP_PORT_NAME,
  type McpConnectionStatus,
  type McpStateSnapshot,
  type McpUiClientMessage,
  type McpUiServerMessage,
} from '../../src/mcp/protocol';
import {
  ALL_MCP_CLIENTS,
  buildClientSnippet,
  buildSetupCommand,
  buildSetupPrompt,
  type McpClientId,
} from '../../src/mcp/snippets';
import { ENABLE_MCP_BRIDGE } from '../../src/shared/build-flags';
import type { McpApprovalBehavior, McpModeSetting, McpSettings, McpTabScope, Settings } from '../../src/shared/types';
import {
  DEFAULT_MCP_APPROVAL_TIMEOUT,
  DEFAULT_MCP_PORT,
  MAX_MCP_APPROVAL_TIMEOUT,
  MAX_MCP_PORT,
  MIN_MCP_APPROVAL_TIMEOUT,
  MIN_MCP_PORT,
  updateSettings,
} from '../../src/storage/settings';
import { Button } from '../../src/ui/Button';
import { openOptions } from '../../src/ui/navigation';
import { Card, ChoiceCard, Field, inputClass, Section, Toggle } from './Section';

const TAB_SCOPES: { id: McpTabScope; icon: LucideIcon }[] = [
  { id: 'mcpOnly', icon: FolderLock },
  { id: 'activeAndMcp', icon: Layers },
  { id: 'allAllowed', icon: Globe },
];

const MCP_MODES: McpModeSetting[] = ['followAgent', 'query', 'manual', 'auto'];
const APPROVAL_BEHAVIORS: McpApprovalBehavior[] = ['popup', 'deny'];
const SNIPPET_TABS: (McpClientId | 'generic')[] = ['agy', 'codex', 'claude', 'cursor', 'generic'];

const STATUS_DOT: Record<McpConnectionStatus, string> = {
  disabled: 'bg-faint',
  connecting: 'bg-warning animate-pulse-dot',
  connected: 'bg-success',
  authError: 'bg-danger',
};

function saveMcp(patch: Partial<McpSettings>) {
  void updateSettings((s) => ({ ...s, mcp: { ...s.mcp, ...patch } }));
}

function downloadZip(bytes: Uint8Array, filename: string) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/zip' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function CopyButton({
  text,
  label,
  copiedLabel,
  variant = 'soft',
  disabled = false,
  testId,
}: {
  text: string;
  label: string;
  copiedLabel: string;
  variant?: 'primary' | 'soft' | 'ghost';
  disabled?: boolean;
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!text) return;
    await navigator.clipboard.writeText(text).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };
  return (
    <Button size="sm" variant={variant} disabled={disabled} onClick={() => void copy()} data-testid={testId}>
      {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
      {copied ? copiedLabel : label}
    </Button>
  );
}

export function McpSection({ settings }: { settings: Settings }) {
  const { t } = useTranslation();
  const mcp = settings.mcp;
  const portRef = useRef<Browser.runtime.Port | undefined>(undefined);

  const [state, setState] = useState<McpStateSnapshot>({
    status: mcp.enabled ? 'connecting' : 'disabled',
    port: mcp.port,
    sessions: [],
    sharedTabIds: [],
    pendingWaits: [],
    audit: [],
  });
  const [token, setToken] = useState<string>('');
  const [showToken, setShowToken] = useState(false);
  const [portInput, setPortInput] = useState(String(mcp.port));
  const [timeoutInput, setTimeoutInput] = useState(String(mcp.approvalTimeoutSeconds));

  const [selectedClients, setSelectedClients] = useState<McpClientId[]>(['agy', 'codex']);
  const [withSkill, setWithSkill] = useState(true);
  const [snippetTab, setSnippetTab] = useState<McpClientId | 'generic'>('agy');

  useEffect(() => setPortInput(String(mcp.port)), [mcp.port]);
  useEffect(() => setTimeoutInput(String(mcp.approvalTimeoutSeconds)), [mcp.approvalTimeoutSeconds]);

  useEffect(() => {
    const port = browser.runtime.connect({ name: MCP_PORT_NAME });
    portRef.current = port;
    const onMessage = (msg: McpUiServerMessage) => {
      if (msg.type === 'mcp.state') setState(msg.state);
      else if (msg.type === 'mcp.token') setToken(msg.token);
    };
    port.onMessage.addListener(onMessage);
    port.postMessage({ type: 'mcp.subscribe' } satisfies McpUiClientMessage);
    return () => {
      port.onMessage.removeListener(onMessage);
      port.disconnect();
      portRef.current = undefined;
    };
  }, []);

  useEffect(() => {
    if (mcp.enabled) {
      portRef.current?.postMessage({ type: 'mcp.getToken' } satisfies McpUiClientMessage);
    } else {
      setToken('');
      setShowToken(false);
    }
  }, [mcp.enabled]);

  const post = (msg: McpUiClientMessage) => portRef.current?.postMessage(msg);

  const commitPort = () => {
    const value = Math.min(Math.max(Math.round(Number(portInput)) || DEFAULT_MCP_PORT, MIN_MCP_PORT), MAX_MCP_PORT);
    setPortInput(String(value));
    if (value !== mcp.port) saveMcp({ port: value });
  };

  const commitTimeout = () => {
    const value = Math.min(
      Math.max(Math.round(Number(timeoutInput)) || DEFAULT_MCP_APPROVAL_TIMEOUT, MIN_MCP_APPROVAL_TIMEOUT),
      MAX_MCP_APPROVAL_TIMEOUT,
    );
    setTimeoutInput(String(value));
    if (value !== mcp.approvalTimeoutSeconds) saveMcp({ approvalTimeoutSeconds: value });
  };

  const toggleClient = (id: McpClientId) => {
    setSelectedClients((prev) => (prev.includes(id) ? prev.filter((c) => c !== id) : [...prev, id]));
  };

  const setupCmd = buildSetupCommand({ clients: selectedClients, port: mcp.port, withSkill });
  const setupPrompt = buildSetupPrompt({ clients: selectedClients, port: mcp.port, withSkill });
  const activeSnippet = buildClientSnippet(snippetTab, mcp.port);

  return (
    <Section title={t('mcp.title')} description={t('mcp.description')}>
      {/* Master Switch + Status */}
      <Card className="divide-y divide-line p-0 [&>*]:px-5 [&>*]:py-4">
        <Toggle
          id="mcp-enabled"
          checked={ENABLE_MCP_BRIDGE && mcp.enabled}
          disabled={!ENABLE_MCP_BRIDGE}
          onChange={(enabled) => saveMcp({ enabled })}
          label={t('mcp.enableLabel')}
          hint={ENABLE_MCP_BRIDGE ? t('mcp.enableHint') : t('mcp.unavailable')}
        />

        <div className="flex flex-wrap items-center justify-between gap-3" data-testid="mcp-status-row">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${STATUS_DOT[state.status]}`} />
            <div className="min-w-0">
              <div className="text-sm font-medium" data-testid="mcp-status-text">
                {t(`mcp.status.${state.status}`, { port: mcp.port, count: state.sessions.length })}
              </div>
              {state.lastError && state.status !== 'connected' && state.status !== 'disabled' && (
                <p className="mt-0.5 text-xs text-muted">{state.lastError}</p>
              )}
            </div>
          </div>
          {mcp.enabled && (
            <Button size="sm" variant="soft" onClick={() => post({ type: 'mcp.reconnect' })} data-testid="mcp-reconnect">
              <RefreshCw className="h-3.5 w-3.5" />
              {t('mcp.reconnect')}
            </Button>
          )}
        </div>

        {state.sessions.length > 0 && (
          <div className="space-y-2" data-testid="mcp-sessions">
            <h3 className="text-xs font-medium text-muted">{t('mcp.activeSessions')}</h3>
            <ul className="divide-y divide-line rounded-lg border border-line">
              {state.sessions.map((session) => (
                <li key={session.sessionId} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-fg">{session.clientName}</span>
                      <span className="rounded bg-subtle px-1.5 py-0.5 font-mono text-[11px] text-muted">
                        {session.transport}
                      </span>
                      {session.hasInjectionWarning && (
                        <span className="flex items-center gap-1 rounded bg-danger-soft px-1.5 py-0.5 text-[11px] text-danger">
                          <ShieldAlert className="h-3 w-3" />
                          {t('mcp.injectionFlag')}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-faint">
                      {t('mcp.sessionTabs', { count: session.tabIds.length })}
                      {session.activeTool ? ` · ${session.activeTool}` : ''}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => post({ type: 'mcp.disconnectSession', sessionId: session.sessionId })}
                    className="text-danger hover:bg-danger-soft"
                  >
                    <Unplug className="h-3.5 w-3.5" />
                    {t('mcp.disconnect')}
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t('mcp.portLabel')} htmlFor="mcp-port" hint={t('mcp.portHint')}>
            <input
              id="mcp-port"
              data-testid="mcp-port"
              type="number"
              min={MIN_MCP_PORT}
              max={MAX_MCP_PORT}
              className={`${inputClass} sm:w-40`}
              value={portInput}
              onChange={(e) => setPortInput(e.target.value)}
              onBlur={commitPort}
            />
          </Field>

          <Field label={t('mcp.tokenLabel')} htmlFor="mcp-token" hint={t('mcp.tokenHint')}>
            <div className="flex items-center gap-1.5">
              <input
                id="mcp-token"
                data-testid="mcp-token"
                readOnly
                type={showToken ? 'text' : 'password'}
                className={`${inputClass} font-mono text-xs`}
                value={token}
              />
              <Button
                size="sm"
                variant="ghost"
                disabled={!token}
                onClick={() => setShowToken((v) => !v)}
                aria-label={showToken ? t('mcp.hideToken') : t('mcp.showToken')}
                data-testid="mcp-token-toggle"
              >
                {showToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </Button>
              <CopyButton
                text={token}
                disabled={!token}
                label={t('mcp.copy')}
                copiedLabel={t('mcp.copied')}
                testId="mcp-token-copy"
              />
              <Button
                size="sm"
                variant="ghost"
                disabled={!mcp.enabled}
                onClick={() => post({ type: 'mcp.rotateToken' })}
                title={t('mcp.rotateToken')}
                data-testid="mcp-token-rotate"
              >
                <RotateCw className="h-3.5 w-3.5" />
              </Button>
            </div>
          </Field>
        </div>
      </Card>

      {/* Security & Isolation */}
      <div className="space-y-2" role="radiogroup" aria-label={t('mcp.tabScopeTitle')}>
        <h3 className="text-[13px] font-medium">{t('mcp.tabScopeTitle')}</h3>
        {TAB_SCOPES.map(({ id, icon }) => (
          <ChoiceCard
            key={id}
            name="mcp-tab-scope"
            value={id}
            checked={mcp.tabScope === id}
            onChange={() => saveMcp({ tabScope: id })}
            icon={icon}
            title={t(`mcp.tabScopes.${id}`)}
            description={t(`mcp.tabScopes.${id}Hint`)}
            testId={`mcp-scope-${id}`}
          />
        ))}
      </div>

      <Card className="divide-y divide-line p-0 [&>*]:px-5 [&>*]:py-4">
        <div>
          <Field label={t('mcp.modeLabel')} htmlFor="mcp-mode" hint={t('mcp.modeHint')}>
            <select
              id="mcp-mode"
              data-testid="mcp-mode"
              className={`${inputClass} sm:w-72`}
              value={mcp.mode}
              onChange={(e) => saveMcp({ mode: e.target.value as McpModeSetting })}
            >
              {MCP_MODES.map((m) => (
                <option key={m} value={m}>
                  {t(`mcp.modes.${m}`)}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <div className="space-y-4">
          <Field label={t('mcp.approvalBehaviorLabel')} htmlFor="mcp-approval-behavior" hint={t('mcp.approvalBehaviorHint')}>
            <select
              id="mcp-approval-behavior"
              data-testid="mcp-approval-behavior"
              className={`${inputClass} sm:w-72`}
              value={mcp.approvalBehavior}
              onChange={(e) => saveMcp({ approvalBehavior: e.target.value as McpApprovalBehavior })}
            >
              {APPROVAL_BEHAVIORS.map((b) => (
                <option key={b} value={b}>
                  {t(`mcp.approvalBehaviors.${b}`)}
                </option>
              ))}
            </select>
          </Field>

          {mcp.approvalBehavior === 'popup' && (
            <Field label={t('mcp.timeoutLabel')} htmlFor="mcp-timeout" hint={t('mcp.timeoutHint')}>
              <input
                id="mcp-timeout"
                data-testid="mcp-timeout"
                type="number"
                min={MIN_MCP_APPROVAL_TIMEOUT}
                max={MAX_MCP_APPROVAL_TIMEOUT}
                className={`${inputClass} sm:w-40`}
                value={timeoutInput}
                onChange={(e) => setTimeoutInput(e.target.value)}
                onBlur={commitTimeout}
              />
            </Field>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
          <span>{t('mcp.siteRulesHint')}</span>
          <Button size="sm" variant="ghost" onClick={() => openOptions('sites')}>
            {t('mcp.manageSiteRules')}
          </Button>
        </div>
      </Card>

      {/* Connect External Agents — 4-tier progressive onboarding */}
      <Card className="divide-y divide-line p-0 [&>*]:px-5 [&>*]:py-4" data-testid="mcp-connect-card">
        <div className="space-y-3">
          <div>
            <h3 className="text-sm font-semibold">{t('mcp.connect.title')}</h3>
            <p className="mt-0.5 text-xs leading-relaxed text-muted">{t('mcp.connect.description')}</p>
          </div>

          {/* Tier 1: One-click CLI setup command */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              {ALL_MCP_CLIENTS.map((client) => {
                const active = selectedClients.includes(client);
                return (
                  <label
                    key={client}
                    className={`flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                      active ? 'border-accent/50 bg-accent-soft/60 font-medium text-fg' : 'border-line text-muted hover:border-line-strong'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={active}
                      onChange={() => toggleClient(client)}
                      className="accent-[var(--accent)]"
                    />
                    {t(`mcp.clients.${client}`)}
                  </label>
                );
              })}
            </div>

            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
              <input
                type="checkbox"
                checked={withSkill}
                onChange={(e) => setWithSkill(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              {t('mcp.connect.withSkill')}
            </label>

            <div className="rounded-lg border border-line bg-subtle p-3">
              <div className="flex items-start justify-between gap-2">
                <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs text-fg" data-testid="mcp-setup-command">
                  {setupCmd}
                </pre>
                <CopyButton
                  text={setupCmd}
                  label={t('mcp.copy')}
                  copiedLabel={t('mcp.copied')}
                  variant="primary"
                  testId="mcp-copy-setup-cmd"
                />
              </div>
              <p className="mt-2 text-[11px] leading-relaxed text-muted">{t('mcp.connect.setupHint')}</p>
            </div>
          </div>

          {/* Tier 2: Agent self-configuration Setup Prompt */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-accent/25 bg-accent-soft/35 p-3">
            <div className="flex min-w-0 items-start gap-2.5">
              <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
              <div className="min-w-0">
                <div className="text-xs font-medium text-fg">{t('mcp.connect.agentPromptTitle')}</div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted">{t('mcp.connect.agentPromptHint')}</p>
              </div>
            </div>
            <CopyButton
              text={setupPrompt}
              label={t('mcp.connect.copyAgentPrompt')}
              copiedLabel={t('mcp.copied')}
              testId="mcp-copy-setup-prompt"
            />
          </div>
        </div>

        {/* Tier 3: Raw per-client config snippets */}
        <details className="group">
          <summary className="flex cursor-pointer select-none items-center gap-2 text-xs font-medium text-fg">
            <Terminal className="h-3.5 w-3.5 text-muted" />
            {t('mcp.connect.manualTitle')}
          </summary>
          <div className="mt-3 space-y-3">
            <div className="flex flex-wrap gap-1">
              {SNIPPET_TABS.map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSnippetTab(id)}
                  data-testid={`mcp-snippet-tab-${id}`}
                  className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                    snippetTab === id ? 'bg-accent text-on-accent font-medium' : 'bg-subtle text-muted hover:text-fg'
                  }`}
                >
                  {t(`mcp.clients.${id}`)}
                </button>
              ))}
            </div>

            <div className="space-y-2.5 text-xs">
              <div className="text-muted">
                {t('mcp.connect.configPathLabel')}{' '}
                <code className="rounded bg-subtle px-1.5 py-0.5 font-mono text-fg">{activeSnippet.configPath}</code>
              </div>

              {activeSnippet.cliSnippet && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-muted">CLI</span>
                    <CopyButton text={activeSnippet.cliSnippet} label={t('mcp.copy')} copiedLabel={t('mcp.copied')} variant="ghost" />
                  </div>
                  <pre className="overflow-x-auto rounded-lg bg-subtle p-2.5 font-mono text-[11px] text-fg">{activeSnippet.cliSnippet}</pre>
                </div>
              )}

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-muted">{t('mcp.connect.stdioLabel')}</span>
                  <CopyButton text={activeSnippet.stdioSnippet} label={t('mcp.copy')} copiedLabel={t('mcp.copied')} variant="ghost" />
                </div>
                <pre className="overflow-x-auto rounded-lg bg-subtle p-2.5 font-mono text-[11px] text-fg">{activeSnippet.stdioSnippet}</pre>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-muted">{t('mcp.connect.httpLabel')}</span>
                  <CopyButton text={activeSnippet.httpSnippet} label={t('mcp.copy')} copiedLabel={t('mcp.copied')} variant="ghost" />
                </div>
                <pre className="overflow-x-auto rounded-lg bg-subtle p-2.5 font-mono text-[11px] text-fg">{activeSnippet.httpSnippet}</pre>
              </div>
            </div>
          </div>
        </details>

        {/* Tier 4: Export companion Skill & token-free Plugin zip */}
        <div className="space-y-2.5">
          <div>
            <h4 className="text-xs font-semibold text-fg">{t('mcp.connect.skillExportTitle')}</h4>
            <p className="mt-0.5 text-xs leading-relaxed text-muted">{t('mcp.connect.skillExportHint')}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="soft"
              onClick={() => downloadZip(zipMcpSkill(), `${MCP_SKILL_NAME}.zip`)}
              data-testid="mcp-download-skill"
            >
              <Download className="h-3.5 w-3.5" />
              {t('mcp.connect.downloadSkill')}
            </Button>
            <CopyButton
              text={BROWSER_HELPER_MCP_SKILL_MD}
              label={t('mcp.connect.copySkillMd')}
              copiedLabel={t('mcp.copied')}
              testId="mcp-copy-skill-md"
            />
            <Button
              size="sm"
              variant="soft"
              onClick={() => downloadZip(zipMcpPlugin(), `${MCP_PLUGIN_NAME}-plugin.zip`)}
              data-testid="mcp-download-plugin"
            >
              <Package className="h-3.5 w-3.5" />
              {t('mcp.connect.downloadPlugin')}
            </Button>
          </div>
        </div>
      </Card>

      {/* Audit Log */}
      <Card className="space-y-3 p-5" data-testid="mcp-audit-card">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">{t('mcp.audit.title')}</h3>
            <p className="mt-0.5 text-xs text-muted">{t('mcp.audit.hint')}</p>
          </div>
          {state.audit.length > 0 && (
            <Button size="sm" variant="ghost" onClick={() => post({ type: 'mcp.clearAudit' })} data-testid="mcp-clear-audit">
              <Trash2 className="h-3.5 w-3.5" />
              {t('mcp.audit.clear')}
            </Button>
          )}
        </div>

        {state.audit.length === 0 ? (
          <p className="text-xs text-faint">{t('mcp.audit.empty')}</p>
        ) : (
          <div className="max-h-72 overflow-auto rounded-lg border border-line">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 border-b border-line bg-subtle text-[11px] text-muted">
                <tr>
                  <th className="px-2.5 py-1.5 font-medium">{t('mcp.audit.colTime')}</th>
                  <th className="px-2.5 py-1.5 font-medium">{t('mcp.audit.colClient')}</th>
                  <th className="px-2.5 py-1.5 font-medium">{t('mcp.audit.colTool')}</th>
                  <th className="px-2.5 py-1.5 font-medium">{t('mcp.audit.colSite')}</th>
                  <th className="px-2.5 py-1.5 font-medium">{t('mcp.audit.colResult')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {state.audit.slice(0, 50).map((entry) => (
                  <tr key={entry.id}>
                    <td className="whitespace-nowrap px-2.5 py-1.5 font-mono text-[11px] text-faint">
                      {new Date(entry.at).toLocaleTimeString()}
                    </td>
                    <td className="max-w-[100px] truncate px-2.5 py-1.5 text-fg">{entry.clientName}</td>
                    <td className="whitespace-nowrap px-2.5 py-1.5 font-mono text-[11px] text-fg">{entry.tool}</td>
                    <td className="max-w-[140px] truncate px-2.5 py-1.5 text-muted" title={entry.target ?? entry.host ?? ''}>
                      {entry.host ?? entry.target ?? '—'}
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-1.5">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                          entry.outcome === 'done'
                            ? 'bg-success-soft text-success'
                            : entry.outcome === 'rejected'
                              ? 'bg-warning-soft text-warning'
                              : 'bg-danger-soft text-danger'
                        }`}
                      >
                        {t(`mcp.audit.outcomes.${entry.outcome}`)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </Section>
  );
}
