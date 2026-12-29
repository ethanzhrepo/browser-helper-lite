import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { BrowserSession, SessionError, type BrowserSessionPolicy, type SessionWaitContext } from '../../src/agent/browser-session';
import { DEFAULT_SOCIAL_SETTINGS } from '../../src/agent/social';
import type { WaitResponse } from '../../src/agent/types';
import { TabLeaseRegistry } from '../../src/background/tab-leases';
import { element, World, type FakeTab } from './fake-world';

describe('BrowserSession', () => {
  let world: World;
  let policy: BrowserSessionPolicy;
  let leases: TabLeaseRegistry;
  let shared: Map<number, string>;
  let answer: (context: SessionWaitContext) => WaitResponse | Promise<WaitResponse>;
  let session: BrowserSession;

  const allow = (context: SessionWaitContext): WaitResponse =>
    context.reason.kind === 'approval' ? { kind: 'approval', actionId: context.reason.actionId, decision: 'allowOnce' } : { kind: 'continue' };

  /** Runs a call to its end without waiting for its pauses. */
  async function run<T>(call: Promise<T>): Promise<T> {
    let done = false;
    const settled = call.finally(() => (done = true));
    settled.catch(() => undefined);
    while (!done) await vi.advanceTimersByTimeAsync(50);
    return settled;
  }
  const failure = (call: Promise<unknown>) => run(call).then(() => 'no error', (error: unknown) => (error as SessionError).code);

  beforeEach(() => {
    vi.useFakeTimers();
    fakeBrowser.reset();
    world = new World();
    world.install();
    leases = new TabLeaseRegistry();
    shared = new Map();
    answer = allow;
    policy = {
      mode: 'auto',
      sitePolicies: {},
      social: DEFAULT_SOCIAL_SETTINGS,
      useCdp: false,
      tabScope: 'mcpOnly',
      approvalBehavior: 'popup',
      approvalTimeoutMs: 1000,
    };
    session = new BrowserSession({
      sessionId: 's1',
      clientName: 'codex',
      groupTitle: 'MCP',
      overlayRunningLabel: '',
      overlayWaitingLabel: () => '',
      overlayStopLabel: '',
      overlayContinueLabel: '',
      getPolicy: () => policy,
      sharedTabs: shared,
      leases,
      wait: { waitFor: async (context) => answer(context) },
    });
  });
  afterEach(() => vi.useRealTimers());

  const share = (url: string, more: Partial<FakeTab> = {}) => {
    const tab = world.add(url, more);
    shared.set(tab.id, new URL(url).origin);
    return tab;
  };

  it('does not show a tab that left the scope through browser_wait', async () => {
    policy.tabScope = 'activeAndMcp';
    const mine = world.add('https://a.example/', { active: true });
    await run(session.attachTab({}));
    expect((await run(session.wait({ seconds: 1 }))).view?.url).toBe('https://a.example/');
    world.add('https://b.example/', { active: true });
    expect(mine.active).toBe(false);
    expect(await failure(session.wait({ seconds: 1 }))).toBe('TAB_OUT_OF_SCOPE');
  });

  it('takes no picture when the tab went elsewhere while the user was deciding', async () => {
    const tab = share('https://mail.example/');
    world.passwordField = true;
    await run(session.attachTab({ tabId: tab.id }));
    answer = (context) => {
      tab.url = 'https://bank.example/';
      return allow(context);
    };
    expect(await failure(session.screenshot({ tabId: tab.id }))).toBe('TAB_OUT_OF_SCOPE');
    // Within the shared site, the page is still another one than the user was asked about.
    tab.url = 'https://mail.example/';
    answer = (context) => {
      tab.url = 'https://mail.example/other';
      return allow(context);
    };
    expect(await failure(session.screenshot({ tabId: tab.id }))).toBe('STALE_SNAPSHOT');
    expect(world.captures).toBe(0);
  });

  it('does not follow a link to a blocked site with Enter either', async () => {
    policy.sitePolicies = { 'blocked.example': 'blocked' };
    await run(session.openTab({ url: 'https://a.example/' }));
    world.target = element('Go', { tag: 'a', href: 'https://blocked.example/' });
    expect(await failure(session.click({ index: 1 }))).toBe('SITE_BLOCKED');
    expect(await failure(session.press({ keys: 'Enter' }))).toBe('SITE_BLOCKED');
    expect(world.input).toEqual([]);
    expect(await failure(session.press({ keys: 'Escape' }))).toBe('no error');
  });

  it('lists only tabs in scope beside the page view', async () => {
    policy.tabScope = 'activeAndMcp';
    const user = world.add('https://a.example/', { active: true });
    await run(session.attachTab({}));
    await run(session.openTab({ url: 'https://mine.example/' }));
    expect((await run(session.viewPage())).text).toContain('https://a.example/');
    world.add('https://c.example/', { active: true });
    user.url = 'https://bank.example/accounts';
    expect((await run(session.viewPage())).text).not.toContain('bank.example');
    expect(session.tabs.has(user.id)).toBe(false);
  });

  it('sends no input after Stop or a cancelled call, however far the action got', async () => {
    await run(session.openTab({ url: 'https://a.example/' }));
    const cancel = new AbortController();
    const cancelled = failure(session.click({ index: 1 }, cancel.signal));
    await vi.advanceTimersByTimeAsync(0);
    cancel.abort();
    expect(await cancelled).toBe('CANCELLED');

    const stopped = failure(session.click({ index: 1 }));
    await vi.advanceTimersByTimeAsync(200);
    session.handleOverlayAction('stop');
    expect(await stopped).toBe('MCP_DISABLED');
    expect(world.input).toEqual([]);
  });

  it('leaves a tab alone once the side panel took it over', async () => {
    const { view } = await run(session.openTab({ url: 'https://a.example/' }));
    const tabId = view!.tabId;
    world.target = element('Delete account');
    answer = async (context) => {
      await session.evictTab(tabId);
      leases.tryAcquire(tabId, 'agent:t1', 'Assistant');
      return allow(context);
    };
    expect(await failure(session.click({ index: 1 }))).toBe('TAB_LOCKED');
    expect(world.input).toEqual([]);
    // No other tab of its own is left to work in.
    expect(session.currentTabId).toBe(-1);
  });

  it('says that a shared tab left its site instead of showing another tab', async () => {
    await run(session.openTab({ url: 'https://mine.example/' }));
    const tab = share('https://shared.example/');
    await run(session.attachTab({ tabId: tab.id }));
    const result = await run(session.navigate({ url: 'https://elsewhere.example/' }));
    expect(tab.url).toBe('https://elsewhere.example/');
    expect(result.message).toContain('left what the user shared');
    expect(result.view).toBeUndefined();
  });

  it('reports a click as done when the page after it cannot be shown', async () => {
    const { view } = await run(session.openTab({ url: 'https://a.example/' }));
    policy.sitePolicies = { 'blocked.example': 'blocked' };
    world.onInput = () => (world.tabs.get(view!.tabId)!.url = 'https://blocked.example/');
    const result = await run(session.click({ index: 1 }));
    expect(result.message).toMatch(/^Clicked \[1\]\. This was carried out, but .*SITE_BLOCKED/);
  });

  it('follows a new tab that starts empty, but not one on its way to a blocked site', async () => {
    policy.sitePolicies = { 'blocked.example': 'blocked' };
    const { view } = await run(session.openTab({ url: 'https://a.example/' }));
    const opens = (url: string, pendingUrl?: string) => () => {
      const tab = world.add(url, { pendingUrl, openerTabId: view!.tabId });
      void fakeBrowser.tabs.onCreated.trigger(tab as never);
    };

    world.onInput = opens('', 'https://blocked.example/');
    const refused = await run(session.click({ index: 1 }));
    expect(refused.view?.url).toBe('https://a.example/');
    expect(leases.tabsOf('mcp:s1')).toEqual([view!.tabId]);

    world.onInput = () => {
      opens('about:blank')();
      const opened = [...world.tabs.values()].at(-1)!;
      setTimeout(() => (opened.url = 'https://login.example/'), 600);
    };
    const followed = await run(session.click({ index: 1 }));
    expect(followed.view?.url).toBe('https://login.example/');
  });
});
