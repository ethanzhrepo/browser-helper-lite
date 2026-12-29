import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { TargetInfo } from '../../src/agent/page/types';

export interface FakeTab {
  id: number;
  url: string;
  pendingUrl?: string;
  title: string;
  active: boolean;
  windowId: number;
  openerTabId?: number;
  index: number;
  status: 'complete';
}

export const element = (label: string, more: Partial<TargetInfo> = {}): TargetInfo => ({
  tag: 'button',
  text: label,
  label: `button "${label}"`,
  inForm: false,
  isSubmit: false,
  isPassword: false,
  isPaymentField: false,
  isOneTimeCode: false,
  isSelect: false,
  isSearchField: false,
  editable: false,
  disabled: false,
  ...more,
});

/** A browser with tabs whose pages have one element, and what reached those pages. */
export class World {
  tabs = new Map<number, FakeTab>();
  target = element('Next');
  /** Input that reached a page: `domClick@3`. */
  input: string[] = [];
  onInput: (method: string, tabId: number) => void = () => undefined;
  captures = 0;
  passwordField = false;
  private nextId = 100;

  add(url: string, more: Partial<FakeTab> = {}): FakeTab {
    const tab: FakeTab = { id: this.nextId++, url, title: `Title of ${url}`, active: false, windowId: 1, index: 0, status: 'complete', ...more };
    if (tab.active) this.show(tab.id);
    this.tabs.set(tab.id, tab);
    return tab;
  }

  show(tabId: number) {
    for (const tab of this.tabs.values()) if (tab.windowId === 1) tab.active = tab.id === tabId;
  }

  page(tabId: number, method: string): unknown {
    const tab = this.tabs.get(tabId)!;
    const blockers = { captcha: false, passwordField: this.passwordField, oneTimeCodeField: false };
    if (method.startsWith('dom')) {
      this.input.push(`${method}@${tabId}`);
      this.onInput(method, tabId);
      return { ok: true, value: true };
    }
    switch (method) {
      case 'snapshot':
        return {
          url: tab.url, title: tab.title, content: `[1]<button>${tab.url}</button>`, elementCount: 1, above: 0, below: 0, pixelsAbove: 0,
          pixelsBelow: 0, truncated: false, blockers, visual: { drawn: 0, frames: 0, pictures: 0, unlabeled: 0 },
        };
      case 'detectBlockers':
        return blockers;
      case 'viewport':
        return { width: 800, height: 600, scrollX: 0, scrollY: 0, pixelRatio: 1 };
      case 'describeTarget':
      case 'describeFocused':
        return { ok: true, value: this.target };
      case 'locate':
        return { ok: true, value: { x: 10, y: 10 } };
      default:
        return true;
    }
  }

  install() {
    const find = (id: number) => {
      const tab = this.tabs.get(id);
      if (!tab) throw new Error(`No tab with id: ${id}`);
      return { ...tab };
    };
    Object.assign(fakeBrowser.tabs, {
      get: async (id: number) => find(id),
      query: async (query: { active?: boolean; windowId?: number }) =>
        [...this.tabs.values()].filter((t) => (query.active === undefined || t.active === query.active) && (query.windowId === undefined || t.windowId === query.windowId)),
      create: async ({ url }: { url: string }) => this.add(url),
      update: async (id: number, change: { url?: string; active?: boolean }) => {
        if (change.url) this.tabs.get(id)!.url = change.url;
        if (change.active) this.show(id);
        return find(id);
      },
      captureVisibleTab: async () => {
        this.captures += 1;
        return 'data:image/jpeg;base64,AAAA';
      },
    });
    Object.assign(fakeBrowser.windows, {
      // An approval popup (window 2) is the window used last, unless only normal windows are asked for.
      getLastFocused: async (query?: { windowTypes?: string[] }) => ({ id: query?.windowTypes?.includes('normal') ? 1 : 2 }),
    });
    const extra = fakeBrowser as unknown as Record<string, unknown>;
    extra.permissions = { contains: async () => true };
    extra.scripting = {
      executeScript: async ({ target, args }: { target: { tabId: number }; args?: [string, unknown[]] }) => [
        { result: args && { status: 'ok', value: this.page(target.tabId, args[0]) } },
      ],
    };
    extra.debugger = undefined;
  }
}
