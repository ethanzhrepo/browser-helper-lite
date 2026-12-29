import { browser, type Browser } from 'wxt/browser';
import { truncate } from '../browser/page-context';
import { hasHostAccess, isRestrictedUrl, originPattern } from '../permissions/hosts';
import type { AgentMode, McpApprovalBehavior, McpTabScope, SitePolicy } from '../shared/types';
import type { TabLeaseRegistry } from '../background/tab-leases';
import { ActionError, AgentBrowser, type Screen } from './browser-controller';
import { parseKeyCombo } from './keys';
import { findInjection, neutralizeControlTokens, newBoundary, redactSensitive, siteOf, urlDataLeak, wrapUntrusted } from './injection';
import type { PageBlockers, TargetInfo, Viewport } from './page/types';
import { evaluateGuard, modeDecision, policyFor, type ActionKind } from './policy';
import { formatView, newTextNote, viewText, type ObservedState } from './prompt';
import { actionKind, classifyAction, downloadRisk, formSubmission } from './risk';
import { cropPreview } from './screenshot';
import { isSensitivePage } from './sensitive';
import { clip, formatInjectionNotice, hostOf, isHttpUrl, normalizeUrl, sameTarget, staticPageProblem, withoutHash } from './session-guards';
import { isSocialAct, socialLimitNote, socialPages as socialPagesLimit, socialSite, socialSites, type SocialSettings } from './social';
import type { InjectionWarning, RiskLevel, RiskReason, WaitReason, WaitResponse } from './types';

export type SessionErrorCode =
  | 'MCP_DISABLED'
  | 'TAB_OUT_OF_SCOPE'
  | 'TAB_LOCKED'
  | 'SITE_BLOCKED'
  | 'PERMISSION_DENIED'
  | 'FORBIDDEN_FIELD'
  | 'USER_REJECTED'
  | 'APPROVAL_TIMEOUT'
  | 'STALE_SNAPSHOT'
  | 'ACTION_ERROR'
  | 'CANCELLED';

export class SessionError extends Error {
  constructor(
    readonly code: SessionErrorCode,
    message: string,
    readonly meta?: { risk?: RiskLevel; target?: string; host?: string; freshView?: string },
  ) {
    super(message);
    this.name = 'SessionError';
  }
}

export interface BrowserSessionPolicy {
  mode: AgentMode;
  sitePolicies: Record<string, SitePolicy>;
  social: SocialSettings;
  useCdp: boolean;
  tabScope: McpTabScope;
  approvalBehavior: McpApprovalBehavior;
  approvalTimeoutMs: number;
}

export interface SessionWaitContext {
  sessionId: string;
  clientName: string;
  tabId?: number;
  reason: WaitReason;
  signal?: AbortSignal;
  /** Optional background detector (e.g. CAPTCHA auto-clear) that can resolve the wait early. */
  auto?: (isDone: () => boolean) => Promise<WaitResponse | undefined>;
}

export interface SessionWaitHandler {
  waitFor(context: SessionWaitContext): Promise<WaitResponse>;
  onProgress?(message: string): void;
  onInjection?(warning: InjectionWarning): void;
  saveSitePolicy?(host: string, policy: SitePolicy): Promise<void>;
}

export interface BrowserSessionOptions {
  sessionId: string;
  clientName: string;
  groupTitle: string;
  overlayRunningLabel: string;
  overlayWaitingLabel: (kind: WaitReason['kind']) => string;
  overlayStopLabel: string;
  overlayContinueLabel: string;
  getPolicy: () => BrowserSessionPolicy;
  /** Shared user tabs bound to their authorized origin (`tabId -> origin`). */
  sharedTabs: ReadonlyMap<number, string>;
  leases: TabLeaseRegistry;
  wait: SessionWaitHandler;
  onStoppedByOverlay?: (reason?: string) => void;
}

export interface ListedTab {
  tab_id: number;
  title: string;
  url: string;
  active: boolean;
  managed: boolean;
  shared: boolean;
  locked: boolean;
}

export interface ViewOutput {
  text: string;
  snapshotId: string;
  tabId: number;
  url: string;
  title: string;
  blockers?: PageBlockers;
}

export interface ReadOutput {
  text: string;
  tabId: number;
  url: string;
  title: string;
  truncated: boolean;
}

export interface ScreenshotOutput {
  image: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  scale: number;
  tabId: number;
  url: string;
  screenshotId: string;
  snapshotId?: string;
}

export interface ActionOutput {
  message: string;
  risk: RiskLevel;
  target?: string;
  host?: string;
  view?: ViewOutput;
}

const SNAPSHOT_CHARS = 14_000;
const DEFAULT_READ_PAGE_CHARS = 40_000;
const MAX_READ_PAGE_CHARS = 40_000;
const MIN_READ_PAGE_CHARS = 1_000;
const CAPTCHA_GRACE_LOOKS = 3;
const CAPTCHA_GRACE_MS = 1_000;

interface StoredSnapshot {
  id: string;
  tabId: number;
  url: string;
  viewport?: Viewport;
}

interface StoredScreen extends Screen {
  id: string;
}

function originOf(url: string | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** The tab in front in the browser window used last. Approval popups are windows too, so only normal ones count. */
async function frontUserTab(): Promise<Browser.tabs.Tab | undefined> {
  const window = await browser.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined);
  if (window?.id === undefined) return undefined;
  const [tab] = await browser.tabs.query({ active: true, windowId: window.id }).catch(() => []);
  return tab;
}

/**
 * LLM-free browser execution and security guard engine shared by external MCP
 * sessions. Wraps AgentBrowser + CdpDriver + risk/policy/sensitive/injection
 * checks so external harnesses cannot bypass extension guardrails.
 */
export class BrowserSession {
  private readonly ctl: AgentBrowser;
  private readonly boundary = newBoundary();
  private readonly leaseOwnerId: string;
  private readonly allowedThisSession = new Set<string>();
  private readonly deniedOrigins = new Set<string>();
  private readonly knownSites = new Set<string>();
  private readonly socialVisited = new Map<string, Set<string>>();
  private trustedSites: Set<string> | undefined;
  private injection: InjectionWarning | undefined;
  private engaged = false;
  private disposed = false;
  private actionSeq = 0;
  private snapshotSeq = 0;
  private screenSeq = 0;
  private lastSnapshot: StoredSnapshot | undefined;
  private lastScreen: StoredScreen | undefined;
  private lastView: { page: string; text: string[] } | undefined;
  private activeHandoffContinue: (() => void) | undefined;
  /** The input being sent right now (see checkpoint). */
  private action: { tabId: number; signal?: AbortSignal } | undefined;

  constructor(private readonly options: BrowserSessionOptions) {
    this.leaseOwnerId = `mcp:${options.sessionId}`;
    this.ctl = new AgentBrowser(-1, {
      groupTitle: options.groupTitle,
      pageProblem: (url) => this.pageProblem(url),
      onTabOpened: async (tabId) => {
        this.options.leases.tryAcquire(tabId, this.leaseOwnerId, options.clientName);
      },
      onTabSkipped: (tabId) => this.options.leases.release(tabId, this.leaseOwnerId),
      isBlocked: (url) => staticPageProblem(url, this.policy().sitePolicies) !== undefined,
      checkpoint: () => this.checkpoint(),
      onDebuggerDetached: (reason) => {
        // Respect the user clicking "Cancel" on Chrome's debugging banner by stopping the MCP session.
        if (reason === 'canceled_by_user') {
          void this.dispose();
          this.options.onStoppedByOverlay?.('User cancelled Chrome debugging bar.');
        }
      },
    });
    this.ctl.init(options.getPolicy().useCdp);
  }

  get currentTabId(): number {
    return this.ctl.currentTabId;
  }

  get tabs(): ReadonlySet<number> {
    return this.ctl.tabs;
  }

  get hasInjectionWarning(): boolean {
    return Boolean(this.injection);
  }

  /** Handles Stop / Continue buttons from the in-page closed Shadow DOM overlay. */
  handleOverlayAction(action: 'stop' | 'continue'): void {
    if (action === 'stop') {
      void this.dispose();
      this.options.onStoppedByOverlay?.('Stopped by the user from the page overlay.');
    } else if (action === 'continue') {
      this.activeHandoffContinue?.();
    }
  }

  /** Evicts a single tab (e.g. when unshared or preempted by the user's side panel). */
  async evictTab(tabId: number): Promise<void> {
    if (!this.ctl.tabs.has(tabId)) return;
    await this.ctl.evictTab(tabId);
    this.options.leases.release(tabId, this.leaseOwnerId);
    if (this.lastSnapshot?.tabId === tabId) this.lastSnapshot = undefined;
    if (this.lastScreen?.tabId === tabId) this.lastScreen = undefined;
  }

  /** Re-evaluates all adopted (non-opened) tabs whenever tabScope or sharedTabs tightens. */
  async revokeOutOfScopeTabs(): Promise<void> {
    for (const tabId of [...this.ctl.tabs]) {
      if (this.ctl.openedTabs.has(tabId)) continue;
      const tab = await browser.tabs.get(tabId).catch(() => undefined);
      if (!tab || !(await this.isTabInScope(tab))) {
        await this.evictTab(tabId);
      }
    }
  }

  /** Syncs dynamic settings changes such as disabling CDP mid-session. */
  syncPolicy(): void {
    if (this.disposed) return;
    this.ctl.init(this.policy().useCdp);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.activeHandoffContinue = undefined;
    if (this.engaged) await this.ctl.setGroupStatus('finished').catch(() => undefined);
    await this.ctl.dispose().catch(() => undefined);
    this.options.leases.releaseAll(this.leaseOwnerId);
  }

  private assertActive(signal?: AbortSignal): void {
    if (this.disposed) throw new SessionError('MCP_DISABLED', 'MCP session was closed.');
    if (signal?.aborted) throw new SessionError('CANCELLED', 'Tool call was cancelled.');
    this.ctl.init(this.policy().useCdp);
  }

  /**
   * Called right before each input event: Stop, a cancelled call, or the user's
   * own assistant taking over the tab ends an action that is already under way.
   */
  private checkpoint(): void {
    if (this.disposed) throw new SessionError('MCP_DISABLED', 'MCP session was closed.');
    if (!this.action) return;
    if (this.action.signal?.aborted) throw new SessionError('CANCELLED', 'Tool call was cancelled.');
    this.acquireLeaseOrThrow(this.action.tabId);
  }

  private async acting<T>(tabId: number, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    this.action = { tabId, signal };
    try {
      this.checkpoint();
      return await run();
    } finally {
      this.action = undefined;
    }
  }

  private policy(): BrowserSessionPolicy {
    return this.options.getPolicy();
  }

  private nextActionId(): string {
    this.actionSeq += 1;
    return `${this.options.sessionId}:a${this.actionSeq}`;
  }

  private rememberHost(url: string): void {
    const host = hostOf(url);
    if (host) this.knownSites.add(siteOf(host));
  }

  private isTrustedHost(host: string): boolean {
    return !this.trustedSites || this.trustedSites.has(siteOf(host));
  }

  private socialFor(url: string): string | undefined {
    const host = hostOf(url);
    return host ? socialSite(host, socialSites(this.policy().social)) : undefined;
  }

  private checkSocialLimit(url: string): void {
    const site = this.socialFor(url);
    if (!site) return;
    const seen = this.socialVisited.get(site);
    const limit = socialPagesLimit(this.policy().social);
    if (seen && !seen.has(withoutHash(url)) && seen.size >= limit) {
      throw new SessionError('USER_REJECTED', socialLimitNote(site, seen.size), { host: hostOf(url) });
    }
  }

  private recordSocialVisit(url: string): void {
    const site = this.socialFor(url);
    if (!site) return;
    const seen = this.socialVisited.get(site) ?? new Set<string>();
    seen.add(withoutHash(url));
    this.socialVisited.set(site, seen);
  }

  private inspect(text: string, source: InjectionWarning['source'], url?: string, hidden = false): string {
    const finding = findInjection(text);
    if (!finding) return '';
    if (!this.injection) {
      this.injection = { source, url, excerpt: clip(finding.excerpt, 200), hidden };
      this.trustedSites = new Set(this.knownSites);
      this.options.wait.onInjection?.(this.injection);
    }
    const host = url ? hostOf(url) : '';
    if (host) this.trustedSites?.delete(siteOf(host));
    return formatInjectionNotice(finding.excerpt, hidden);
  }

  private async pageProblem(url: string): Promise<string | undefined> {
    const blocked = staticPageProblem(url, this.policy().sitePolicies);
    if (blocked) return blocked.message;
    if (!(await hasHostAccess(url))) return `The extension has no site access to ${hostOf(url)}.`;
    return undefined;
  }

  private async ensurePageAccess(url: string, tabId: number, signal?: AbortSignal): Promise<void> {
    this.assertActive(signal);
    const blocked = staticPageProblem(url, this.policy().sitePolicies);
    if (blocked) throw new SessionError('SITE_BLOCKED', blocked.message, { host: hostOf(url) });
    if (await hasHostAccess(url)) return;

    const host = hostOf(url);
    const origin = originPattern(url);
    const deniedMsg = `Site access to ${host} was not granted. Allow access in Chrome or under Settings > Sites.`;
    if (this.deniedOrigins.has(origin)) {
      throw new SessionError('PERMISSION_DENIED', deniedMsg, { host });
    }
    if (this.policy().approvalBehavior === 'deny') {
      throw new SessionError('PERMISSION_DENIED', `${deniedMsg} (MCP approval behavior is set to auto-deny.)`, { host });
    }

    this.options.wait.onProgress?.(`Waiting for site access permission on ${host}…`);
    const response = await this.waitWithOverlay({ kind: 'permission', origin, url }, tabId, signal);
    if (response.kind !== 'permission' || !response.granted) {
      this.deniedOrigins.add(origin);
      throw new SessionError('PERMISSION_DENIED', deniedMsg, { host });
    }
    if (!(await hasHostAccess(url))) {
      throw new SessionError('PERMISSION_DENIED', deniedMsg, { host });
    }
    await this.ensureTabTarget(tabId, { write: false });
  }

  private async waitWithOverlay(
    reason: WaitReason,
    tabId: number | undefined,
    signal?: AbortSignal,
    auto?: (isDone: () => boolean) => Promise<WaitResponse | undefined>,
  ): Promise<WaitResponse> {
    this.assertActive(signal);
    if (this.engaged) {
      await this.ctl.setGroupStatus('waiting').catch(() => undefined);
      await this.ctl
        .setOverlay({
          mode: 'waiting',
          message: this.options.overlayWaitingLabel(reason.kind),
          stopLabel: this.options.overlayStopLabel,
          continueLabel: reason.kind === 'handoff' ? this.options.overlayContinueLabel : undefined,
        })
        .catch(() => undefined);
    }

    let overlayResolve: (() => void) | undefined;
    const wrappedAuto =
      reason.kind === 'handoff'
        ? async (isDone: () => boolean): Promise<WaitResponse | undefined> => {
            const overlayPromise = new Promise<WaitResponse | undefined>((resolve) => {
              overlayResolve = () => resolve({ kind: 'continue' });
              this.activeHandoffContinue = overlayResolve;
            });
            if (!auto) return overlayPromise;
            return Promise.race([overlayPromise, auto(isDone)]);
          }
        : auto;

    try {
      return await this.options.wait.waitFor({
        sessionId: this.options.sessionId,
        clientName: this.options.clientName,
        tabId: tabId ?? (this.ctl.currentTabId >= 0 ? this.ctl.currentTabId : undefined),
        reason,
        signal,
        auto: wrappedAuto,
      });
    } finally {
      if (this.activeHandoffContinue === overlayResolve) this.activeHandoffContinue = undefined;
      if (!this.disposed && this.engaged) {
        await this.ctl.setGroupStatus('running').catch(() => undefined);
        await this.showRunningOverlay().catch(() => undefined);
      }
    }
  }

  private async showRunningOverlay(): Promise<void> {
    if (!this.engaged || this.disposed) return;
    await this.ctl.setOverlay({
      mode: 'running',
      message: this.options.overlayRunningLabel,
      stopLabel: this.options.overlayStopLabel,
    });
  }

  private async engage(): Promise<void> {
    if (this.ctl.currentTabId < 0) return;
    if (!this.engaged) {
      this.engaged = true;
      await this.ctl.engage();
      await this.ctl.setGroupStatus('running');
    }
    await this.showRunningOverlay();
  }

  private acquireLeaseOrThrow(tabId: number): void {
    const result = this.options.leases.tryAcquire(tabId, this.leaseOwnerId, this.options.clientName);
    if (!result.ok) {
      throw new SessionError(
        'TAB_LOCKED',
        `Tab ${tabId} is currently in use by "${result.holder.ownerLabel}". Wait for it to finish or open a new tab with browser_open_tab.`,
      );
    }
  }

  /**
   * Checks whether `tab` is currently inside the allowed MCP tab scope.
   * Only tabs created by this MCP session (`openedTabs`) stay permanently in
   * scope; adopted user tabs are re-checked against `sharedTabs` (with origin
   * binding) and the current `tabScope` on every call so unsharing or scope
   * downgrades take effect immediately.
   */
  private async isTabInScope(tab: Browser.tabs.Tab): Promise<boolean> {
    const id = tab.id;
    if (id === undefined) return false;
    if (this.ctl.openedTabs.has(id)) return true;
    const sharedOrigin = this.options.sharedTabs.get(id);
    if (sharedOrigin !== undefined && originOf(tab.url) === sharedOrigin) return true;
    const scope = this.policy().tabScope;
    if (scope === 'mcpOnly') return false;
    if (scope === 'activeAndMcp') return (await frontUserTab())?.id === id;
    return true;
  }

  /**
   * After the user answered: the tab must still be on the page they were asked
   * about, and still one this session may use. Meanwhile it can have gone to
   * another page, or to the user's own assistant.
   */
  private async ensureSameTab(before: { tabId: number; url: string }, signal: AbortSignal | undefined, meta: SessionError['meta']): Promise<void> {
    this.assertActive(signal);
    const tab = await this.ensureTabTarget(before.tabId, { write: true });
    if (withoutHash(tab.url ?? '') !== withoutHash(before.url)) {
      throw new SessionError(
        'STALE_SNAPSHOT',
        'The page changed while the user was deciding, so this action was cancelled. Call browser_view_page to inspect the new page.',
        meta,
      );
    }
  }

  /**
   * Adds the page's view to the result of an action. An action can take a
   * shared tab off its site, which ends the sharing: the view must then not
   * quietly show some other tab. With `done`, the action cannot be repeated
   * safely, so a page that cannot be shown is a note and not an error, which
   * would make the client try again.
   */
  private async withView(
    result: ActionOutput,
    tabId: number,
    signal: AbortSignal | undefined,
    { newTab, done = false }: { newTab?: number; done?: boolean } = {},
  ): Promise<ActionOutput> {
    try {
      const tab = newTab === undefined ? await browser.tabs.get(tabId).catch(() => undefined) : undefined;
      if (tab && !(await this.isTabInScope(tab))) {
        await this.evictTab(tabId);
        return {
          ...result,
          message: `${result.message} The tab has left what the user shared, so this session can no longer see it. Open the address with browser_open_tab, or ask the user to share the tab again.`,
        };
      }
      // Taken over by the user's own assistant.
      if (tab) this.assertUnlocked(tabId);
      return { ...result, view: await this.observeCurrent(signal) };
    } catch (error) {
      const failure = toSessionError(error);
      if (!done || failure.code === 'MCP_DISABLED' || failure.code === 'CANCELLED') throw failure;
      return { ...result, message: `${result.message} This was carried out, but the page cannot be shown now: [${failure.code}] ${failure.message}` };
    }
  }

  private assertUnlocked(tabId: number): void {
    if (!this.options.leases.isLockedByOther(tabId, this.leaseOwnerId)) return;
    const holder = this.options.leases.ownerOf(tabId)?.ownerLabel ?? 'another agent';
    throw new SessionError('TAB_LOCKED', `Tab ${tabId} is currently locked by "${holder}".`);
  }

  /** The session's other tabs for the page view. Tabs it may no longer see are given up. */
  private async visibleOtherTabs(): Promise<ObservedState['otherTabs']> {
    const shown: ObservedState['otherTabs'] = [];
    for (const info of await this.ctl.otherTabs()) {
      const tab = await browser.tabs.get(info.id).catch(() => undefined);
      if (!tab) continue;
      if (!(await this.isTabInScope(tab))) await this.evictTab(info.id);
      else if (!info.url || !staticPageProblem(info.url, this.policy().sitePolicies)) shown.push(info);
    }
    return shown;
  }

  private async ensureTabTarget(tabId: number | undefined, { write }: { write: boolean }): Promise<Browser.tabs.Tab> {
    const resolvedId = tabId ?? (this.ctl.currentTabId >= 0 ? this.ctl.currentTabId : undefined);
    if (resolvedId === undefined) {
      throw new SessionError(
        'ACTION_ERROR',
        'No active tab in this MCP session yet. Call browser_open_tab with a URL, or browser_attach_tab to attach to an allowed tab.',
      );
    }
    const tab = await browser.tabs.get(resolvedId).catch(() => undefined);
    if (!tab || tab.id === undefined) {
      this.ctl.tabs.delete(resolvedId);
      throw new SessionError('ACTION_ERROR', `Tab ${resolvedId} no longer exists.`);
    }
    if (!(await this.isTabInScope(tab))) {
      await this.evictTab(resolvedId);
      throw new SessionError(
        'TAB_OUT_OF_SCOPE',
        `Tab ${resolvedId} is outside the allowed MCP tab scope (${this.policy().tabScope}). Use browser_open_tab to work in a dedicated MCP tab, or ask the user to share the tab via Browser Helper Lite.`,
      );
    }
    if (write) this.acquireLeaseOrThrow(resolvedId);
    else this.assertUnlocked(resolvedId);
    if (!this.ctl.tabs.has(resolvedId)) {
      await this.ctl.adoptExisting(resolvedId, { group: false });
    }
    if (this.ctl.currentTabId !== resolvedId) {
      if (this.ctl.currentTabId >= 0) await this.ctl.switchTo(resolvedId, false);
      else this.ctl.currentTabId = resolvedId;
    }
    return tab;
  }

  private async allowNavigation(url: string, tool: 'navigate' | 'open_tab', signal?: AbortSignal): Promise<void> {
    this.assertActive(signal);
    if (!isHttpUrl(url)) {
      throw new SessionError('SITE_BLOCKED', `Only http(s) URLs can be opened: ${url}`);
    }
    const host = hostOf(url);
    const blocked = staticPageProblem(url, this.policy().sitePolicies);
    if (blocked) throw new SessionError('SITE_BLOCKED', blocked.message, { host });
    this.checkSocialLimit(url);

    const download = downloadRisk(url);
    const reason: RiskReason | undefined = urlDataLeak(url)
      ? 'exfiltration'
      : download
        ? 'download'
        : this.injection && !this.isTrustedHost(host)
          ? 'injection'
          : undefined;
    if (!reason) {
      this.rememberHost(url);
      return;
    }

    const oneByOne = reason === 'exfiltration' || reason === 'injection' || (download?.risk ?? 0) >= 3;
    const allowKey = oneByOne ? undefined : `${reason}|${siteOf(host)}`;
    if (allowKey && this.allowedThisSession.has(allowKey)) {
      this.rememberHost(url);
      return;
    }

    const risk: RiskLevel = reason === 'download' ? (download?.risk ?? 2) : reason === 'exfiltration' ? 3 : 2;
    if (this.policy().approvalBehavior === 'deny') {
      throw new SessionError(
        'USER_REJECTED',
        `Navigation to ${clip(redactSensitive(url), 160)} requires user approval (${reason}), but MCP approval mode is set to auto-deny.`,
        { risk, host, target: clip(redactSensitive(url), 160) },
      );
    }

    this.options.wait.onProgress?.(`Waiting for user approval to open ${host} (${reason})…`);
    const response = await this.waitWithOverlay(
      {
        kind: 'approval',
        actionId: this.nextActionId(),
        risk,
        reason,
        site: host,
        target: url,
        tool,
      },
      this.ctl.currentTabId >= 0 ? this.ctl.currentTabId : undefined,
      signal,
    );
    const choice = response.kind === 'approval' ? response.decision : 'deny';
    if (choice === 'deny') {
      throw new SessionError('USER_REJECTED', 'The user did not allow opening this address. Do not retry it.', {
        risk,
        host,
        target: clip(redactSensitive(url), 160),
      });
    }
    if (choice === 'allowTask' && allowKey) {
      this.allowedThisSession.add(allowKey);
    }
    // Only trust the site for subsequent steps when explicitly allowed beyond a single action (never for allowOnce or exfiltration).
    if ((choice === 'allowTask' || choice === 'allowSite') && reason !== 'exfiltration') {
      this.trustedSites?.add(siteOf(host));
      this.knownSites.add(siteOf(host));
    }
  }

  private async guarded(
    tool: string,
    args: Record<string, unknown>,
    target: TargetInfo | undefined,
    run: () => Promise<string>,
    {
      recheck,
      preview,
      signal,
    }: {
      recheck?: () => Promise<TargetInfo | undefined>;
      preview?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ message: string; risk: RiskLevel; target?: string; host: string }> {
    this.assertActive(signal);
    const tab = await this.ctl.currentTab();
    const url = tab.url ?? '';
    const host = hostOf(url);

    // Links leading to restricted/blocked sites or carrying leaked data are stopped before they are followed.
    let linkLeak = false;
    // Enter on a focused link follows it just as a click does.
    const followsLink = tool === 'click' || tool === 'click_at' || (tool === 'press' && parseKeyCombo(String(args.keys ?? '')).key === 'Enter');
    if (followsLink && target?.href) {
      const linkBlocked = staticPageProblem(target.href, this.policy().sitePolicies);
      if (linkBlocked) {
        throw new SessionError('SITE_BLOCKED', linkBlocked.message, { risk: 2, target: target.label, host: hostOf(target.href) });
      }
      this.checkSocialLimit(target.href);
      if (urlDataLeak(target.href)) linkLeak = true;
    }

    const rawClassification = classifyAction(tool, args, target);
    const classification = linkLeak
      ? { ...rawClassification, risk: 3 as RiskLevel, reason: 'exfiltration' as RiskReason }
      : rawClassification;

    if (classification.forbidden) {
      const what =
        classification.forbidden === 'password'
          ? 'passwords'
          : classification.forbidden === 'payment'
            ? 'payment card details'
            : 'verification codes';
      throw new SessionError(
        'FORBIDDEN_FIELD',
        `Not allowed: the extension never types ${what}. Call browser_hand_off so the user can do it directly.`,
        { risk: 3, target: target?.label, host },
      );
    }

    const pol = this.policy();
    const sitePolicy = policyFor(host, pol.sitePolicies);
    const kind: ActionKind = actionKind(tool, args, target, classification);
    const linkHost = kind === 'browse' && target?.href ? hostOf(target.href) : undefined;
    const guard = evaluateGuard({
      mode: pol.mode,
      policy: sitePolicy,
      host,
      risk: classification.risk,
      kind,
      reason: classification.reason,
      confirm: classification.confirm,
      // H4: pass hostname (not full URL) to socialSite()!
      social: Boolean(socialSite(host, socialSites(pol.social)) && target && kind === 'change' && (classification.risk >= 2 || isSocialAct(target))),
      sensitivePage: isSensitivePage(url),
      injection: Boolean(this.injection && (kind !== 'browse' || (linkHost && !this.isTrustedHost(linkHost)))),
    });

    if (guard.decision === 'deny') {
      const reasonText =
        modeDecision(pol.mode, classification.risk, kind) === 'deny'
          ? 'Query (read-only) mode is active for MCP: reading, scrolling and following links are allowed, but clicking buttons, filling forms and submitting are blocked.'
          : `The user's site policy for ${host} (${sitePolicy}) does not allow this action.`;
      throw new SessionError('USER_REJECTED', reasonText, { risk: guard.risk, target: target?.label, host });
    }

    // Include full typed text or keys in the approval prompt (security invariant L5).
    const approvalTarget =
      tool === 'type'
        ? `${target?.label ?? 'input'} ← ${String(args.text ?? '')}`
        : linkLeak && target?.href
          ? `${target.label} (${target.href})`
          : tool === 'press'
            ? `${String(args.keys ?? '')}${target?.label ? ` on ${target.label}` : ''}`
            : (target?.label ?? tool);

    if (guard.decision === 'confirm' && !(guard.allowKey && this.allowedThisSession.has(guard.allowKey))) {
      if (pol.approvalBehavior === 'deny') {
        throw new SessionError(
          'USER_REJECTED',
          `Action "${target?.label ?? tool}" on ${host} requires user approval (L${guard.risk}: ${guard.reason}), and MCP approval behavior is set to auto-deny.`,
          { risk: guard.risk, target: target?.label, host },
        );
      }

      this.options.wait.onProgress?.(`Waiting for user approval on ${host}: ${target?.label ?? tool}…`);
      const response = await this.waitWithOverlay(
        {
          kind: 'approval',
          actionId: this.nextActionId(),
          risk: guard.risk,
          reason: guard.reason,
          site: host,
          target: approvalTarget,
          tool,
          submits: formSubmission(tool, args, target),
          preview,
        },
        tab.id,
        signal,
      );
      const choice = response.kind === 'approval' ? response.decision : 'deny';
      if (choice === 'deny') {
        throw new SessionError('USER_REJECTED', 'The user rejected this action. Do not retry it.', {
          risk: guard.risk,
          target: target?.label,
          host,
        });
      }

      // The page must not have swapped the element, or the tab changed hands, while the user was deciding.
      const meta = { risk: guard.risk, target: target?.label, host };
      await this.ensureSameTab({ tabId: tab.id!, url }, signal, meta);
      if (recheck !== undefined && !sameTarget(target, await recheck())) {
        throw new SessionError(
          'STALE_SNAPSHOT',
          'The page changed while the user was deciding, so this action was cancelled. Call browser_view_page to inspect the new page.',
          meta,
        );
      }

      if (choice === 'allowTask' && guard.allowKey) this.allowedThisSession.add(guard.allowKey);
      // M4: never trust the destination domain permanently after allowOnce or exfiltration.
      if ((choice === 'allowTask' || choice === 'allowSite') && kind === 'browse' && target?.href && !linkLeak) {
        this.trustedSites?.add(siteOf(hostOf(target.href)));
      }
      if (choice === 'allowSite' && guard.canAllowSite && this.options.wait.saveSitePolicy) {
        await this.options.wait.saveSitePolicy(host, 'auto');
      }
    }

    this.assertActive(signal);
    await this.engage();
    const message = await this.acting(tab.id!, signal, run);
    return { message, risk: guard.risk, target: target?.label, host };
  }

  /**
   * Ensures this session has already inspected `tabId` (preventing blind clicks
   * into stale element registries left by another agent) and verifies explicit
   * `snapshot_id` when supplied.
   */
  private async verifySnapshotId(expected: string | undefined, tabId: number, currentUrl: string): Promise<void> {
    const snap = this.lastSnapshot;
    const missingForTab = !snap || snap.tabId !== tabId || snap.url !== withoutHash(currentUrl);
    const mismatch = expected !== undefined && snap?.id !== expected;
    if (missingForTab || mismatch) {
      let freshView: string | undefined;
      try {
        freshView = (await this.observeCurrent()).text;
      } catch {
        // Best-effort fresh view on stale snapshot.
      }
      const msg = expected
        ? `Snapshot "${expected}" is outdated because the page changed or a newer view was taken. Inspect the latest view before acting.`
        : 'Call browser_view_page on this tab first so element numbers match the current page.';
      throw new SessionError('STALE_SNAPSHOT', msg, { freshView });
    }
  }

  private async observeCurrent(signal?: AbortSignal): Promise<ViewOutput> {
    this.assertActive(signal);
    const tab = await this.ctl.currentTab();
    const url = tab.url ?? '';
    const info = { id: tab.id!, title: tab.title ?? '', url };
    await this.ensurePageAccess(url, info.id, signal);
    this.rememberHost(url);
    this.recordSocialVisit(url);

    await this.ctl.refreshOverlay();
    let snapshot;
    try {
      snapshot = await this.ctl.page('snapshot', { maxChars: SNAPSHOT_CHARS });
      if (snapshot.blockers.captcha && (await this.captchaStays(info.id, signal))) {
        if (this.policy().approvalBehavior !== 'deny') {
          this.options.wait.onProgress?.(`CAPTCHA detected on ${hostOf(url)}; waiting for the user…`);
          await this.waitWithOverlay(
            { kind: 'handoff', reason: 'captcha', site: hostOf(url), tabId: info.id },
            info.id,
            signal,
            this.watchCaptcha(info.id, signal),
          );
          await this.ensureTabTarget(info.id, { write: false });
          await this.ctl.waitForSettle();
          snapshot = await this.ctl.page('snapshot', { maxChars: SNAPSHOT_CHARS });
        }
      }
    } catch (error) {
      if (error instanceof SessionError) throw error;
      throw new SessionError(
        'ACTION_ERROR',
        `Could not inspect page (${clip(error instanceof Error ? error.message : String(error), 200)}).`,
      );
    }

    const viewport = await this.ctl.page('viewport').catch(() => undefined);
    this.snapshotSeq += 1;
    const snapshotId = `s_${this.snapshotSeq}`;
    const finalUrl = snapshot.url || url;
    const finalTitle = snapshot.title || info.title;
    this.lastSnapshot = { id: snapshotId, tabId: info.id, url: withoutHash(finalUrl), viewport };

    const otherTabs = await this.visibleOtherTabs();
    const state: ObservedState = {
      tab: { id: info.id, title: finalTitle, url: finalUrl },
      otherTabs,
      page: { kind: 'page', snapshot },
    };

    const pageKey = `${info.id}|${withoutHash(finalUrl)}`;
    const lines = viewText(snapshot.content);
    const changes = this.lastView?.page === pageKey ? newTextNote(this.lastView.text, lines) : '';
    this.lastView = { page: pageKey, text: lines };

    const formatted = formatView(state, this.boundary, changes);
    const notice = this.inspect(formatted, 'page', finalUrl);
    const header = `snapshot_id: ${snapshotId}\n`;
    return {
      text: `${notice}${header}${formatted}`,
      snapshotId,
      tabId: info.id,
      url: finalUrl,
      title: finalTitle,
      blockers: snapshot.blockers,
    };
  }

  private async captchaStays(tabId: number, signal?: AbortSignal): Promise<boolean> {
    for (let look = 0; look < CAPTCHA_GRACE_LOOKS; look++) {
      await abortableSleep(CAPTCHA_GRACE_MS, signal);
      this.assertActive(signal);
      const blockers = await this.ctl.call(tabId, 'detectBlockers').catch(() => undefined);
      if (blockers && !blockers.captcha) return false;
    }
    return true;
  }

  private watchCaptcha(tabId: number, signal?: AbortSignal) {
    return async (isDone: () => boolean): Promise<WaitResponse | undefined> => {
      while (!isDone() && !this.disposed && !signal?.aborted) {
        await abortableSleep(2000, signal).catch(() => undefined);
        if (isDone() || this.disposed || signal?.aborted) return undefined;
        const blockers = await this.ctl.call(tabId, 'detectBlockers').catch(() => undefined);
        if (blockers && !blockers.captcha) return { kind: 'continue' };
      }
      return undefined;
    };
  }

  // ---- Public Tool Operations ----

  async listTabs(): Promise<ListedTab[]> {
    this.assertActive();
    const pol = this.policy();
    const allTabs = await browser.tabs.query({});
    const front = await frontUserTab();
    const result: ListedTab[] = [];

    for (const tab of allTabs) {
      if (tab.id === undefined) continue;
      const url = tab.url ?? '';
      const managed = this.ctl.openedTabs.has(tab.id);
      const sharedOrigin = this.options.sharedTabs.get(tab.id);
      const shared = sharedOrigin !== undefined && originOf(url) === sharedOrigin;
      const isFront = front?.id === tab.id;
      if (pol.tabScope === 'mcpOnly' && !managed && !shared) continue;
      if (pol.tabScope === 'activeAndMcp' && !managed && !shared && !isFront) continue;
      if (isRestrictedUrl(url)) continue;
      if (policyFor(hostOf(url), pol.sitePolicies) === 'blocked') continue;
      result.push({
        tab_id: tab.id,
        title: clip(neutralizeControlTokens(redactSensitive(tab.title ?? '')), 120),
        url: redactSensitive(url),
        active: tab.id === this.ctl.currentTabId,
        managed,
        shared,
        locked: this.options.leases.isLockedByOther(tab.id, this.leaseOwnerId),
      });
    }
    return result;
  }

  async openTab({ url: rawUrl, focus }: { url: string; focus?: boolean }, signal?: AbortSignal): Promise<ActionOutput> {
    const url = normalizeUrl(rawUrl);
    await this.allowNavigation(url, 'open_tab', signal);
    const tabId = await this.ctl.openTab(url, { show: focus ?? false, forceActive: focus === true });
    this.acquireLeaseOrThrow(tabId);
    if (this.ctl.currentTabId !== tabId) await this.ctl.switchTo(tabId, focus === true);
    await this.engage();
    await this.ctl.waitForSettle(tabId);
    const view = await this.observeCurrent(signal);
    return { message: `Opened tab ${tabId}.`, risk: 1, host: hostOf(url), target: clip(redactSensitive(url), 120), view };
  }

  async attachTab({ tabId }: { tabId?: number }, signal?: AbortSignal): Promise<ActionOutput> {
    this.assertActive(signal);
    let targetId = tabId;
    if (targetId === undefined) {
      const active = await frontUserTab();
      if (active?.id === undefined) throw new SessionError('ACTION_ERROR', 'No active browser tab found.');
      targetId = active.id;
    }
    const tab = await this.ensureTabTarget(targetId, { write: true });
    const view = await this.observeCurrent(signal);
    return { message: `Attached to tab ${tab.id!}.`, risk: 0, host: hostOf(tab.url ?? ''), target: clip(redactSensitive(tab.title ?? ''), 120), view };
  }

  async switchTab({ tabId }: { tabId: number }, signal?: AbortSignal): Promise<ActionOutput> {
    this.assertActive(signal);
    const tab = await this.ensureTabTarget(tabId, { write: true });
    const view = await this.observeCurrent(signal);
    return { message: `Switched to tab ${tab.id!}.`, risk: 0, host: hostOf(tab.url ?? ''), target: clip(redactSensitive(tab.title ?? ''), 120), view };
  }

  async closeTab({ tabId }: { tabId: number }, signal?: AbortSignal): Promise<{ closed: true; currentTabId: number | null }> {
    this.assertActive(signal);
    if (!this.ctl.openedTabs.has(tabId)) {
      throw new SessionError('USER_REJECTED', `Tab ${tabId} was not opened by this MCP session and cannot be closed.`);
    }
    await this.ctl.closeTab(tabId);
    this.options.leases.release(tabId, this.leaseOwnerId);
    if (this.lastSnapshot?.tabId === tabId) this.lastSnapshot = undefined;
    if (this.lastScreen?.tabId === tabId) this.lastScreen = undefined;
    return { closed: true, currentTabId: this.ctl.currentTabId >= 0 ? this.ctl.currentTabId : null };
  }

  async viewPage({ tabId }: { tabId?: number } = {}, signal?: AbortSignal): Promise<ViewOutput> {
    await this.ensureTabTarget(tabId, { write: false });
    return this.observeCurrent(signal);
  }

  async readPage({ tabId, maxChars }: { tabId?: number; maxChars?: number } = {}, signal?: AbortSignal): Promise<ReadOutput> {
    const tab = await this.ensureTabTarget(tabId, { write: false });
    const url = tab.url ?? '';
    await this.ensurePageAccess(url, tab.id!, signal);
    this.rememberHost(url);
    this.recordSocialVisit(url);
    const page = await this.ctl.pageMarkdown(tab.id!);
    const hiddenNotice = page.hiddenText ? this.inspect(page.hiddenText, 'page', page.url, true) : '';
    const limit = Math.min(Math.max(Math.round(maxChars ?? DEFAULT_READ_PAGE_CHARS), MIN_READ_PAGE_CHARS), MAX_READ_PAGE_CHARS);
    const { text, truncated } = truncate(page.markdown, limit);
    const notice = this.inspect(text, 'page', page.url);
    const wrapped = wrapUntrusted(
      'page',
      this.boundary,
      { title: clip(page.title, 200), url: page.url, ...(truncated ? { truncated: 'true' } : {}) },
      text,
    );
    return {
      text: `${hiddenNotice}${notice}${wrapped}`,
      tabId: tab.id!,
      url: page.url,
      title: page.title,
      truncated,
    };
  }

  async screenshot(
    { tabId, highlight = true, compact = false }: { tabId?: number; highlight?: boolean; compact?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<ScreenshotOutput> {
    // Write lease required because screenshot may activate the tab and inject highlight overlays.
    const tab = await this.ensureTabTarget(tabId, { write: true });
    const url = tab.url ?? '';
    const host = hostOf(url);
    await this.ensurePageAccess(url, tab.id!, signal);

    // H9: Screenshots cannot be redacted of on-screen secrets; require one-by-one approval on sensitive/credential/post-injection pages.
    const blockers = await this.ctl.call(tab.id!, 'detectBlockers').catch(() => undefined);
    const sensitive = isSensitivePage(url);
    const hasCreds = Boolean(blockers?.passwordField || blockers?.oneTimeCodeField);
    if (sensitive || hasCreds || this.injection) {
      const reason: RiskReason = sensitive ? 'sensitivePage' : hasCreds ? 'sensitiveField' : 'injection';
      if (this.policy().approvalBehavior === 'deny') {
        throw new SessionError(
          'USER_REJECTED',
          `Screenshot of ${host} requires user approval (${reason}) because screenshots cannot redact credentials on screen.`,
          { risk: 3, host, target: 'screenshot' },
        );
      }
      this.options.wait.onProgress?.(`Waiting for user approval to take a screenshot of ${host} (${reason})…`);
      const response = await this.waitWithOverlay(
        {
          kind: 'approval',
          actionId: this.nextActionId(),
          risk: 3,
          reason,
          site: host,
          target: `Screenshot of ${clip(redactSensitive(url), 160)}`,
          tool: 'browser_screenshot',
        },
        tab.id!,
        signal,
      );
      if (response.kind !== 'approval' || response.decision === 'deny') {
        throw new SessionError('USER_REJECTED', 'The user rejected taking a screenshot of this sensitive page.', {
          risk: 3,
          host,
          target: 'screenshot',
        });
      }
      // The user allowed a picture of this page, not of whatever the tab shows by now.
      await this.ensureSameTab({ tabId: tab.id!, url }, signal, { risk: 3, host, target: 'screenshot' });
    }

    this.rememberHost(url);
    const shot = await this.ctl.screen({ activate: true, compact, highlight }, tab.id!).catch((error) => {
      throw toSessionError(error);
    });
    if (!shot) throw new SessionError('ACTION_ERROR', 'Could not capture a screenshot of the tab.');
    this.screenSeq += 1;
    const screenshotId = `img_${this.screenSeq}`;
    this.lastScreen = { ...shot, id: screenshotId };
    return {
      image: shot.image,
      mimeType: 'image/jpeg',
      width: shot.width,
      height: shot.height,
      scale: shot.scale,
      tabId: shot.tabId,
      url: shot.url,
      screenshotId,
      snapshotId: this.lastSnapshot?.tabId === shot.tabId ? this.lastSnapshot.id : undefined,
    };
  }

  async navigate({ url: rawUrl, tabId }: { url: string; tabId?: number }, signal?: AbortSignal): Promise<ActionOutput> {
    const url = normalizeUrl(rawUrl);
    if (tabId === undefined && this.ctl.currentTabId < 0) {
      return this.openTab({ url }, signal);
    }
    // Check target tab scope and lease BEFORE prompting for navigation approval.
    const tab = await this.ensureTabTarget(tabId, { write: true });
    await this.allowNavigation(url, 'navigate', signal);
    // Again: the user may have been asked, and used the tab meanwhile.
    this.assertActive(signal);
    await this.ensureTabTarget(tab.id!, { write: true });
    await this.engage();
    await this.ctl.navigate(url);
    return this.withView(
      { message: `Navigated to ${redactSensitive(url)}.`, risk: 1, host: hostOf(url), target: clip(redactSensitive(url), 120) },
      tab.id!,
      signal,
    );
  }

  async goBack({ tabId }: { tabId?: number } = {}, signal?: AbortSignal): Promise<ActionOutput> {
    const tab = await this.ensureTabTarget(tabId, { write: true });
    const host = hostOf(tab.url ?? '');
    if (this.injection) {
      if (this.policy().approvalBehavior === 'deny') {
        throw new SessionError('USER_REJECTED', 'Navigating back after a prompt-injection warning requires approval.', {
          risk: 2,
          host,
          target: 'go_back',
        });
      }
      const response = await this.waitWithOverlay(
        {
          kind: 'approval',
          actionId: this.nextActionId(),
          risk: 2,
          reason: 'injection',
          site: host,
          target: 'Go back to previous page',
          tool: 'go_back',
        },
        tab.id!,
        signal,
      );
      if (response.kind !== 'approval' || response.decision === 'deny') {
        throw new SessionError('USER_REJECTED', 'The user rejected navigating back.', { risk: 2, host, target: 'go_back' });
      }
      await this.ensureSameTab({ tabId: tab.id!, url: tab.url ?? '' }, signal, { risk: 2, host, target: 'go_back' });
    }
    await this.engage();
    try {
      await this.ctl.goBack();
    } catch (error) {
      throw toSessionError(error);
    }
    return this.withView({ message: 'Went back.', risk: 1, host }, tab.id!, signal);
  }

  async click({ index, snapshotId, tabId }: { index: number; snapshotId?: string; tabId?: number }, signal?: AbortSignal): Promise<ActionOutput> {
    const tab = await this.ensureTabTarget(tabId, { write: true });
    await this.ensurePageAccess(tab.url ?? '', tab.id!, signal);
    await this.verifySnapshotId(snapshotId, tab.id!, tab.url ?? '');
    const target = unwrapOrThrow(await this.ctl.page('describeTarget', index));
    if (target.disabled) throw new SessionError('ACTION_ERROR', `Element [${index}] is disabled.`);
    const recheck = async () => {
      const now = await this.ctl.page('describeTarget', index).catch(() => undefined);
      return now?.ok ? now.value : undefined;
    };
    let newTab: number | undefined;
    const res = await this.guarded(
      'click',
      { index },
      target,
      async () => {
        if (target.href) this.rememberHost(target.href);
        newTab = await this.ctl.click(index).catch((error) => {
          throw toSessionError(error);
        });
        await this.ctl.waitForSettle();
        return newTab !== undefined ? `Clicked [${index}]. A new tab opened (tab ${newTab}); you are on it now.` : `Clicked [${index}].`;
      },
      { recheck, signal },
    );
    return this.withView(res, tab.id!, signal, { newTab, done: true });
  }

  async clickAt(
    { x: imageX, y: imageY, screenshotId, tabId }: { x: number; y: number; screenshotId: string; tabId?: number },
    signal?: AbortSignal,
  ): Promise<ActionOutput> {
    const tab = await this.ensureTabTarget(tabId, { write: true });
    await this.ensurePageAccess(tab.url ?? '', tab.id!, signal);
    const shot = this.lastScreen;
    if (!shot || shot.id !== screenshotId) {
      throw new SessionError(
        'STALE_SNAPSHOT',
        `Screenshot "${screenshotId}" is missing or outdated. Call browser_screenshot first and pass its screenshot_id.`,
      );
    }
    const viewport = await this.ctl.page('viewport');
    const moved =
      tab.id !== shot.tabId ||
      withoutHash(tab.url ?? '') !== withoutHash(shot.url) ||
      (['width', 'height', 'scrollX', 'scrollY'] as const).some((key) => viewport[key] !== shot.viewport[key]);
    if (moved) {
      throw new SessionError(
        'STALE_SNAPSHOT',
        'The page scrolled or changed since the screenshot was taken. Call browser_screenshot again.',
      );
    }
    if (!(imageX >= 0 && imageX <= shot.width && imageY >= 0 && imageY <= shot.height)) {
      throw new SessionError('ACTION_ERROR', `x and y must be inside the screenshot (${shot.width}x${shot.height}).`);
    }
    const [x, y] = [imageX * shot.scale, imageY * shot.scale];
    const describe = async () => unwrapOrThrow(await this.ctl.page('describePoint', { x, y }));
    const target = await describe();
    if (target.disabled) throw new SessionError('ACTION_ERROR', 'The element at that point is disabled.');
    const preview = await cropPreview(shot.image, imageX, imageY).catch(() => undefined);
    let newTab: number | undefined;
    const res = await this.guarded(
      'click_at',
      { x: imageX, y: imageY },
      target,
      async () => {
        if (target.href) this.rememberHost(target.href);
        newTab = await this.ctl
          .clickAt(x, y, async () => {
            if (!sameTarget(target, await describe())) {
              throw new ActionError('What is at that point changed. Look at the page again.');
            }
          })
          .catch((error) => {
            throw toSessionError(error);
          });
        await this.ctl.waitForSettle();
        return newTab !== undefined
          ? `Clicked (${Math.round(imageX)}, ${Math.round(imageY)}). A new tab opened (tab ${newTab}); you are on it now.`
          : `Clicked (${Math.round(imageX)}, ${Math.round(imageY)}).`;
      },
      { recheck: describe, preview, signal },
    );
    return this.withView(res, tab.id!, signal, { newTab, done: true });
  }

  async type(
    { index, text, clear = true, submit = false, snapshotId, tabId }: { index: number; text: string; clear?: boolean; submit?: boolean; snapshotId?: string; tabId?: number },
    signal?: AbortSignal,
  ): Promise<ActionOutput> {
    const tab = await this.ensureTabTarget(tabId, { write: true });
    await this.ensurePageAccess(tab.url ?? '', tab.id!, signal);
    await this.verifySnapshotId(snapshotId, tab.id!, tab.url ?? '');
    const target = unwrapOrThrow(await this.ctl.page('describeTarget', index));
    if (target.disabled) throw new SessionError('ACTION_ERROR', `Element [${index}] is disabled.`);
    const recheck = async () => {
      const now = await this.ctl.page('describeTarget', index).catch(() => undefined);
      return now?.ok ? now.value : undefined;
    };
    let newTab: number | undefined;
    const res = await this.guarded(
      'type',
      { index, text, clear, submit },
      target,
      async () => {
        newTab = await this.ctl.type(index, text, { clear, submit }).catch((error) => {
          throw toSessionError(error);
        });
        await this.ctl.waitForSettle();
        return newTab !== undefined ? `Typed into [${index}]. A new tab opened (tab ${newTab}).` : `Typed into [${index}].`;
      },
      { recheck, signal },
    );
    return this.withView(res, tab.id!, signal, { newTab, done: true });
  }

  async press({ keys, tabId }: { keys: string; tabId?: number }, signal?: AbortSignal): Promise<ActionOutput> {
    const tab = await this.ensureTabTarget(tabId, { write: true });
    await this.ensurePageAccess(tab.url ?? '', tab.id!, signal);
    const focused = async () => unwrapOrThrow(await this.ctl.page('describeFocused')) ?? undefined;
    const target = await focused();
    const res = await this.guarded(
      'press',
      { keys },
      target,
      async () => {
        await this.ctl.press(keys).catch((error) => {
          throw toSessionError(error);
        });
        await this.ctl.waitForSettle();
        return `Pressed ${keys}.`;
      },
      { recheck: focused, signal },
    );
    return this.withView(res, tab.id!, signal, { done: true });
  }

  async hover({ index, snapshotId, tabId }: { index: number; snapshotId?: string; tabId?: number }, signal?: AbortSignal): Promise<ActionOutput> {
    const tab = await this.ensureTabTarget(tabId, { write: true });
    await this.ensurePageAccess(tab.url ?? '', tab.id!, signal);
    await this.verifySnapshotId(snapshotId, tab.id!, tab.url ?? '');
    const target = unwrapOrThrow(await this.ctl.page('describeTarget', index));
    await this.engage();
    await this.acting(tab.id!, signal, () => this.ctl.hover(index)).catch((error) => {
      throw toSessionError(error);
    });
    return this.withView({ message: `Hovered [${index}].`, risk: 0, target: target.label, host: hostOf(tab.url ?? '') }, tab.id!, signal);
  }

  async scroll(
    { direction, amount = 1, index, tabId }: { direction: 'up' | 'down'; amount?: number; index?: number; tabId?: number },
    signal?: AbortSignal,
  ): Promise<ActionOutput> {
    const tab = await this.ensureTabTarget(tabId, { write: true });
    await this.ensurePageAccess(tab.url ?? '', tab.id!, signal);
    await this.engage();
    const clamped = Math.min(Math.max(Number(amount) || 1, 0.25), 10);
    const moved = unwrapOrThrow(await this.ctl.page('scroll', { direction, amount: clamped, index }));
    const view = await this.observeCurrent(signal);
    return {
      message: moved.moved ? `Scrolled ${direction}.` : `Did not move: already at the end in that direction.`,
      risk: 0,
      host: hostOf(tab.url ?? ''),
      view,
    };
  }

  async selectOption(
    { index, option, snapshotId, tabId }: { index: number; option: string; snapshotId?: string; tabId?: number },
    signal?: AbortSignal,
  ): Promise<ActionOutput> {
    const tab = await this.ensureTabTarget(tabId, { write: true });
    await this.ensurePageAccess(tab.url ?? '', tab.id!, signal);
    await this.verifySnapshotId(snapshotId, tab.id!, tab.url ?? '');
    const target = unwrapOrThrow(await this.ctl.page('describeTarget', index));
    if (target.disabled) throw new SessionError('ACTION_ERROR', `Element [${index}] is disabled.`);
    const recheck = async () => {
      const now = await this.ctl.page('describeTarget', index).catch(() => undefined);
      return now?.ok ? now.value : undefined;
    };
    const res = await this.guarded(
      'select_option',
      { index, option },
      target,
      async () => {
        const picked = unwrapOrThrow(await this.ctl.page('selectOption', { index, option }));
        await this.ctl.waitForSettle();
        return `Selected "${picked}".`;
      },
      { recheck, signal },
    );
    return this.withView(res, tab.id!, signal, { done: true });
  }

  async wait({ seconds }: { seconds: number }, signal?: AbortSignal): Promise<ActionOutput> {
    this.assertActive(signal);
    const clamped = Math.min(Math.max(Number(seconds) || 1, 0.5), 10);
    await abortableSleep(clamped * 1000, signal);
    this.assertActive(signal);
    if (this.ctl.currentTabId < 0) return { message: `Waited ${clamped}s.`, risk: 0 };
    await this.ensureTabTarget(undefined, { write: false });
    return { message: `Waited ${clamped}s.`, risk: 0, view: await this.observeCurrent(signal) };
  }

  async handOff(
    { reason, message, tabId }: { reason: 'login' | 'captcha' | 'verification' | 'other'; message: string; tabId?: number },
    signal?: AbortSignal,
  ): Promise<ActionOutput> {
    const tab = await this.ensureTabTarget(tabId, { write: true });
    const host = hostOf(tab.url ?? '');
    await this.engage();
    this.options.wait.onProgress?.(`Handed off to the user on ${host} (${reason})…`);
    await this.waitWithOverlay(
      { kind: 'handoff', reason, message: clip(neutralizeControlTokens(message), 400), site: host, tabId: tab.id! },
      tab.id!,
      signal,
      reason === 'captcha' ? this.watchCaptcha(tab.id!, signal) : undefined,
    );
    await this.ctl.waitForSettle(tab.id!);
    return this.withView({ message: 'The user indicated they are done.', risk: 0, host }, tab.id!, signal, { done: true });
  }
}

function unwrapOrThrow<T>(result: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!result.ok) throw new SessionError('ACTION_ERROR', result.error);
  return result.value;
}

function toSessionError(error: unknown): SessionError {
  if (error instanceof SessionError) return error;
  if (error instanceof ActionError) return new SessionError('ACTION_ERROR', error.message);
  return new SessionError('ACTION_ERROR', error instanceof Error ? error.message : String(error));
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new SessionError('CANCELLED', 'Tool call was cancelled.'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SessionError('CANCELLED', 'Tool call was cancelled.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
