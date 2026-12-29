import { browser } from 'wxt/browser';

export interface TabLease {
  ownerId: string;
  ownerLabel: string;
  acquiredAt: number;
}

export type LeaseResult = { ok: true } | { ok: false; holder: TabLease };

/**
 * Coordinates exclusive write ownership of browser tabs across built-in side
 * panel agent turns and external MCP sessions so two controllers never act on
 * the same tab simultaneously.
 */
export class TabLeaseRegistry {
  private readonly leases = new Map<number, TabLease>();

  tryAcquire(tabId: number, ownerId: string, ownerLabel: string): LeaseResult {
    if (tabId < 0) return { ok: true };
    const current = this.leases.get(tabId);
    if (current && current.ownerId !== ownerId) return { ok: false, holder: current };
    if (!current) {
      this.leases.set(tabId, { ownerId, ownerLabel, acquiredAt: Date.now() });
    }
    return { ok: true };
  }

  release(tabId: number, ownerId?: string): void {
    const current = this.leases.get(tabId);
    if (!current) return;
    if (ownerId !== undefined && current.ownerId !== ownerId) return;
    this.leases.delete(tabId);
  }

  releaseAll(ownerId: string): void {
    for (const [tabId, lease] of this.leases.entries()) {
      if (lease.ownerId === ownerId) this.leases.delete(tabId);
    }
  }

  ownerOf(tabId: number): TabLease | undefined {
    return this.leases.get(tabId);
  }

  isLockedByOther(tabId: number, ownerId: string): boolean {
    const current = this.leases.get(tabId);
    return Boolean(current && current.ownerId !== ownerId);
  }

  tabsOf(ownerId: string): number[] {
    const result: number[] = [];
    for (const [tabId, lease] of this.leases.entries()) {
      if (lease.ownerId === ownerId) result.push(tabId);
    }
    return result;
  }

  clear(): void {
    this.leases.clear();
  }
}

export const tabLeases = new TabLeaseRegistry();

let registered = false;

/** Releases leases automatically when Chrome closes a tab. */
export function registerTabLeaseCleanup(): void {
  if (registered || !browser?.tabs?.onRemoved) return;
  registered = true;
  browser.tabs.onRemoved.addListener((tabId) => {
    tabLeases.release(tabId);
  });
}
