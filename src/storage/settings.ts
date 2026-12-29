import { browser } from 'wxt/browser';
import { DEFAULT_SOCIAL_SETTINGS } from '../agent/social';
import { DEFAULT_SKILL_SETTINGS } from '../skills/skills';
import { ENABLE_MCP_BRIDGE } from '../shared/build-flags';
import type { AgentSettings, Connection, McpSettings, SearchProviderId, SearchSettings, Settings, VoiceSettings } from '../shared/types';

const SETTINGS_KEY = 'settings:v1';
/**
 * API keys live under their own key so settings can later be synced to Drive
 * without them (§9.6). Local storage is restricted to extension pages and the
 * service worker at startup (see background/trust.ts), so the scripts we
 * inject into web pages cannot read it.
 */
const SECRETS_KEY = 'secrets:v1';
/**
 * Dedicated storage key for the local MCP pairing token, isolated from
 * LLM connection API keys (`secrets:v1`) so a crafted backup with a colliding
 * `connection.id` can never overwrite or exfiltrate it.
 */
const MCP_TOKEN_KEY = 'mcpToken:v1';

type Secrets = Record<string, string>;

/** Steps a task may take: the default, and the range the setting accepts. */
export const DEFAULT_MAX_STEPS = 100;
export const MIN_MAX_STEPS = 5;
export const MAX_MAX_STEPS = 500;
/** The default until version 0.3.1. */
const OLD_DEFAULT_MAX_STEPS = 30;
const SCHEMA_VERSION = 2;

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  mode: 'auto',
  reasoningEffort: 'auto',
  useCdp: true,
  maxSteps: DEFAULT_MAX_STEPS,
  notifications: true,
  screenshots: 'auto',
  visionStrategy: 'auto',
  autoScreenshot: true,
  recordSteps: true,
  watchStopsWithTab: true,
  watchesSurviveRestart: false,
};

export const DEFAULT_SEARCH_SETTINGS: SearchSettings = {
  provider: 'browser',
  engine: 'google',
  customUrl: '',
  deepseekQuestion: false,
  deepseekFetch: true,
  cloudflare: { accountId: '', gatewayId: 'default', source: 'ceramic' },
  fallbackToBrowser: true,
};

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  engine: 'browser',
  language: 'auto',
  autoSend: false,
  speakReplies: false,
  conversation: false,
};

export const DEFAULT_MCP_PORT = 19222;
export const MIN_MCP_PORT = 1024;
export const MAX_MCP_PORT = 65535;
export const DEFAULT_MCP_APPROVAL_TIMEOUT = 120;
export const MIN_MCP_APPROVAL_TIMEOUT = 15;
export const MAX_MCP_APPROVAL_TIMEOUT = 600;
export const MCP_TOKEN_SECRET_ID = 'mcp:token';

export const DEFAULT_MCP_SETTINGS: McpSettings = {
  enabled: false,
  port: DEFAULT_MCP_PORT,
  tabScope: 'mcpOnly',
  mode: 'followAgent',
  approvalBehavior: 'popup',
  approvalTimeoutSeconds: DEFAULT_MCP_APPROVAL_TIMEOUT,
};

export function defaultSettings(): Settings {
  return {
    schemaVersion: SCHEMA_VERSION,
    connections: [],
    slots: {},
    language: 'auto',
    region: 'auto',
    agent: DEFAULT_AGENT_SETTINGS,
    search: DEFAULT_SEARCH_SETTINGS,
    voice: DEFAULT_VOICE_SETTINGS,
    sitePolicies: {},
    commands: [],
    skills: DEFAULT_SKILL_SETTINGS,
    social: DEFAULT_SOCIAL_SETTINGS,
    mcp: DEFAULT_MCP_SETTINGS,
    checkUpdates: true,
    updatedAt: 0,
  };
}

/** Settings as saved by older versions. */
type StoredSettings = Omit<Partial<Settings>, 'agent' | 'slots'> & {
  agent?: Partial<AgentSettings> & { searchEngine?: SearchSettings['engine']; customSearchUrl?: string };
  slots?: Record<string, unknown>;
};

/** Fills in fields added after the settings were first saved, and migrates old ones. */
export function withDefaults(stored: StoredSettings | undefined): Settings {
  const defaults = defaultSettings();
  // M1 kept the browser search engine with the agent settings.
  const { searchEngine, customSearchUrl, ...storedAgent } = stored?.agent ?? {};
  const agent: Partial<AgentSettings> = { ...storedAgent };
  const legacySearch: Partial<SearchSettings> = {
    ...(searchEngine ? { engine: searchEngine } : {}),
    ...(customSearchUrl ? { customUrl: customSearchUrl } : {}),
  };
  // M1's separate agent model now follows the current model.
  const { agent: _agentSlot, ...slots } = (stored?.slots ?? {}) as Settings['slots'] & { agent?: unknown };
  // Settings saved before the default step limit went up carry the old default; a limit the user sets after that is kept, whatever it is.
  if ((stored?.schemaVersion ?? 1) < SCHEMA_VERSION && agent.maxSteps === OLD_DEFAULT_MAX_STEPS) agent.maxSteps = DEFAULT_MAX_STEPS;
  const visionStrategy = agent.visionStrategy ?? (agent.autoScreenshot === false ? 'off' : defaults.agent.visionStrategy);
  return {
    ...defaults,
    ...stored,
    schemaVersion: SCHEMA_VERSION,
    slots,
    agent: { ...defaults.agent, ...agent, visionStrategy, autoScreenshot: visionStrategy !== 'off' },
    search: {
      ...defaults.search,
      ...legacySearch,
      ...stored?.search,
      cloudflare: { ...defaults.search.cloudflare, ...stored?.search?.cloudflare },
    },
    voice: { ...defaults.voice, ...stored?.voice },
    skills: { ...defaults.skills, ...stored?.skills },
    social: { ...defaults.social, ...stored?.social },
    mcp: {
      ...defaults.mcp,
      ...stored?.mcp,
      // Turned on earlier, in a build that had it.
      enabled: ENABLE_MCP_BRIDGE && (stored?.mcp?.enabled ?? defaults.mcp.enabled),
      port: clampMcpPort(stored?.mcp?.port),
      approvalTimeoutSeconds: clampMcpTimeout(stored?.mcp?.approvalTimeoutSeconds),
    },
  };
}

function clampMcpPort(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MCP_PORT;
  const rounded = Math.round(value);
  return rounded >= MIN_MCP_PORT && rounded <= MAX_MCP_PORT ? rounded : DEFAULT_MCP_PORT;
}

function clampMcpTimeout(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MCP_APPROVAL_TIMEOUT;
  return Math.min(Math.max(Math.round(value), MIN_MCP_APPROVAL_TIMEOUT), MAX_MCP_APPROVAL_TIMEOUT);
}

/** Module-level queues serialize read-modify-write updates so concurrent calls never overwrite each other. */
let settingsQueue: Promise<unknown> = Promise.resolve();
let secretsQueue: Promise<unknown> = Promise.resolve();
let mcpTokenQueue: Promise<unknown> = Promise.resolve();

function enqueue<T>(kind: 'settings' | 'secrets' | 'mcpToken', work: () => Promise<T>): Promise<T> {
  const prev = kind === 'settings' ? settingsQueue : kind === 'secrets' ? secretsQueue : mcpTokenQueue;
  const next = prev.then(work, work);
  const settled = next.catch(() => undefined);
  if (kind === 'settings') settingsQueue = settled;
  else if (kind === 'secrets') secretsQueue = settled;
  else mcpTokenQueue = settled;
  return next;
}

export async function loadSettings(): Promise<Settings> {
  return withDefaults((await browser.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] as StoredSettings | undefined);
}

async function saveSettings(settings: Settings): Promise<Settings> {
  const next = { ...settings, updatedAt: Date.now() };
  await browser.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

/** Replaces the settings and all API keys at once (restoring a backup). */
export async function replaceSettings(settings: Settings, secrets: Secrets): Promise<Settings> {
  return enqueue('settings', () =>
    enqueue('secrets', async () => {
      const next = { ...settings, updatedAt: Date.now() };
      await browser.storage.local.set({ [SETTINGS_KEY]: next, [SECRETS_KEY]: secrets });
      return next;
    }),
  );
}

export async function updateSettings(mutate: (draft: Settings) => Settings): Promise<Settings> {
  return enqueue('settings', async () => saveSettings(mutate(await loadSettings())));
}

export function watchSettings(listener: (settings: Settings) => void): () => void {
  const onChanged = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    if (area === 'local' && SETTINGS_KEY in changes) {
      listener(withDefaults(changes[SETTINGS_KEY]!.newValue as StoredSettings));
    }
  };
  browser.storage.onChanged.addListener(onChanged);
  return () => browser.storage.onChanged.removeListener(onChanged);
}

export async function loadSecrets(): Promise<Secrets> {
  return ((await browser.storage.local.get(SECRETS_KEY))[SECRETS_KEY] as Secrets | undefined) ?? {};
}

export async function getApiKey(connectionId: string): Promise<string | undefined> {
  return (await loadSecrets())[connectionId];
}

async function writeApiKey(connectionId: string, apiKey: string | undefined): Promise<void> {
  return enqueue('secrets', async () => {
    const secrets = await loadSecrets();
    if (apiKey) secrets[connectionId] = apiKey;
    else delete secrets[connectionId];
    await browser.storage.local.set({ [SECRETS_KEY]: secrets });
  });
}

export async function hasApiKey(connectionId: string): Promise<boolean> {
  return Boolean(await getApiKey(connectionId));
}

/** Search API keys share the secrets store, under `search:<provider>`. */
const searchKeyId = (provider: SearchProviderId) => `search:${provider}`;

export function getSearchKey(provider: SearchProviderId): Promise<string | undefined> {
  return getApiKey(searchKeyId(provider));
}

export function saveSearchKey(provider: SearchProviderId, key: string): Promise<void> {
  return writeApiKey(searchKeyId(provider), key.trim() || undefined);
}

function generateMcpToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function getMcpToken(): Promise<string | undefined> {
  const value = (await browser.storage.local.get(MCP_TOKEN_KEY))[MCP_TOKEN_KEY];
  return typeof value === 'string' && value.length >= 32 ? value : undefined;
}

/** Atomically returns the existing pairing token or generates and stores a fresh 256-bit token. */
export function ensureMcpToken(): Promise<string> {
  return enqueue('mcpToken', async () => {
    const existing = await getMcpToken();
    if (existing) return existing;
    const token = generateMcpToken();
    await browser.storage.local.set({ [MCP_TOKEN_KEY]: token });
    return token;
  });
}

export function rotateMcpToken(): Promise<string> {
  return enqueue('mcpToken', async () => {
    const token = generateMcpToken();
    await browser.storage.local.set({ [MCP_TOKEN_KEY]: token });
    return token;
  });
}

/** Stars or unstars a model of a connection. */
export async function toggleFavoriteModel(connectionId: string, modelId: string): Promise<Settings> {
  return updateSettings((settings) => ({
    ...settings,
    connections: settings.connections.map((c) => {
      if (c.id !== connectionId) return c;
      const favorites = c.favoriteModels ?? [];
      const next = favorites.includes(modelId) ? favorites.filter((m) => m !== modelId) : [...favorites, modelId];
      return { ...c, favoriteModels: next };
    }),
  }));
}

/**
 * Inserts or replaces a connection. `apiKey` undefined keeps the stored key,
 * an empty string removes it.
 */
export async function saveConnection(connection: Connection, apiKey?: string): Promise<Settings> {
  if (apiKey !== undefined) await writeApiKey(connection.id, apiKey);
  return updateSettings((settings) => {
    const exists = settings.connections.some((c) => c.id === connection.id);
    const connections = exists
      ? settings.connections.map((c) => (c.id === connection.id ? connection : c))
      : [...settings.connections, connection];
    return { ...settings, connections };
  });
}

/** Removes a connection, its key, and any slot that pointed at it. */
export async function deleteConnection(connectionId: string): Promise<Settings> {
  await writeApiKey(connectionId, undefined);
  return updateSettings((settings) => {
    const slots = Object.fromEntries(
      Object.entries(settings.slots).filter(([, slot]) => slot?.connectionId !== connectionId),
    );
    return { ...settings, connections: settings.connections.filter((c) => c.id !== connectionId), slots };
  });
}
