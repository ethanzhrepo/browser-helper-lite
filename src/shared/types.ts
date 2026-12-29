import type { SocialSettings } from '../agent/social';
import type { SkillSettings } from '../skills/skills';

export type Vendor = 'openai' | 'anthropic' | 'google' | 'deepseek' | 'openai-compatible';

/**
 * Capability slots (§5.1). `chat` is the current model, switched from the
 * side panel header; it also drives the agent.
 */
export type Capability = 'chat' | 'fast' | 'vision' | 'stt';

export type Locale = 'zh-CN' | 'en' | 'fr' | 'es';
export type LanguageSetting = 'auto' | Locale;

/** A vendor + endpoint + key. The key itself lives in the secrets store. */
export interface Connection {
  id: string;
  vendor: Vendor;
  /** Preset id for OpenAI-compatible connections (e.g. "ollama"). */
  presetId?: string;
  name: string;
  baseURL: string;
  /** Model ids returned by the last successful model listing. */
  models: string[];
  /** Starred models; the header's model switcher shows these first. */
  favoriteModels?: string[];
  modelsFetchedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ModelRef {
  connectionId: string;
  modelId: string;
}

export interface SlotAssignment extends ModelRef {
  temperature?: number;
}

/** Per-site agent policy (§6). Keys of `Settings.sitePolicies` are hostnames; "example.com" also covers subdomains. */
export type SitePolicy = 'blocked' | 'readOnly' | 'confirmEach' | 'confirmRisky' | 'auto';

/**
 * What the assistant may do on pages without asking (M1.5):
 * - query: read, search and follow links only; never click buttons or fill forms
 * - auto: everything, but high-risk actions (L3) need approval
 * - manual: reading, scrolling, links and searches run; every other action needs approval
 */
export type AgentMode = 'query' | 'auto' | 'manual';

/**
 * How hard reasoning models think before replying or calling tools:
 * - auto: light on simple requests, routine browser steps and helper calls; medium on planning, recovery and synthesis
 * - off: disable or minimize reasoning
 * - low / medium / high: explicit reasoning effort for the main loop
 */
export type ReasoningEffort = 'auto' | 'off' | 'low' | 'medium' | 'high';

/**
 * When page views include a screenshot alongside the DOM view:
 * - off: DOM only (screenshots only when the model calls `look`)
 * - auto: DOM-first, automatically add a screenshot when text isn't enough or an action had no effect
 * - always: DOM + compact numbered screenshot (SoM) on every view when the current model sees images
 */
export type VisionStrategy = 'off' | 'auto' | 'always';

export interface AgentSettings {
  mode: AgentMode;
  /** Thinking effort for reasoning models. */
  reasoningEffort: ReasoningEffort;
  /** Use the CDP driver when this build has the debugger permission. */
  useCdp: boolean;
  maxSteps: number;
  /** Chrome notifications when a task needs you. */
  notifications: boolean;
  /**
   * Which model reads screenshots:
   * - auto: the current model when it reads images, else the vision model
   * - main: always the current model
   * - vision: always the vision model (Model roles)
   */
  screenshots: 'auto' | 'main' | 'vision';
  /** When to attach screenshots automatically alongside the DOM page view. */
  visionStrategy: VisionStrategy;
  /** Kept in sync with `visionStrategy !== 'off'` for older backups and callers. */
  autoScreenshot: boolean;
  /** Keep a small picture of the page before each step, so a task can be replayed. Stored on this device only. */
  recordSteps: boolean;
  /** Closing the tab a watch was set up in deletes the watch, so none pile up in the background. */
  watchStopsWithTab: boolean;
  /** Watches go on after Chrome is quit and opened again (no longer tied to a tab). Off: quitting Chrome deletes them all. */
  watchesSurviveRestart: boolean;
}

export type SearchEngineSetting = 'google' | 'bing' | 'duckduckgo' | 'custom';

/** `browser` searches in a background tab; the others are APIs (§7.6). */
export type SearchProviderId = 'browser' | 'deepseek' | 'cloudflare' | 'tavily' | 'brave' | 'exa' | 'native';

export type CloudflareSearchSource = 'ceramic' | 'exa' | 'linkup';

export interface SearchSettings {
  provider: SearchProviderId;
  /** Engine for browser search, also the fallback when an API fails. */
  engine: SearchEngineSetting;
  /** For the custom engine; `%s` is replaced by the query. */
  customUrl: string;
  /** DeepSeek search uses the key of this DeepSeek connection, or its own key (DEEPSEEK_OWN_KEY). */
  deepseekConnectionId?: string;
  /** Send the start of the user's message with each DeepSeek search (`ori_question`), so it understands the search better. */
  deepseekQuestion: boolean;
  /** With DeepSeek search: let the assistant read public pages through DeepSeek's Fetch API, without opening a tab. */
  deepseekFetch: boolean;
  cloudflare: { accountId: string; gatewayId: string; source: CloudflareSearchSource };
  /** Search in the browser when the API fails. */
  fallbackToBrowser: boolean;
}

export type VoiceEngine = 'browser' | 'stt';

export interface VoiceSettings {
  /** browser: Chrome's Web Speech API; stt: record and send to the speech-to-text model. */
  engine: VoiceEngine;
  /** BCP 47 tag such as "zh-CN", or "auto" to follow the interface language. */
  language: string;
  /** Send the message as soon as you stop speaking. */
  autoSend: boolean;
  /** Read each reply aloud with the system's voices. */
  speakReplies: boolean;
  /** After a reply to a spoken question has been read, listen again. */
  conversation: boolean;
}

/**
 * A request saved from a finished task, to run again by typing its name
 * after a slash. The steps are a hint for the next run, not a script: the
 * assistant still looks at each page and is checked at each step.
 */
export interface SavedCommand {
  id: string;
  name: string;
  /** The request as the user wrote it. */
  prompt: string;
  /** What the task did, one short line a step (see outlineOf). */
  steps: string[];
  /** The page the task started on. */
  startUrl?: string;
  createdAt: number;
}

export type McpTabScope = 'mcpOnly' | 'activeAndMcp' | 'allAllowed';
export type McpModeSetting = 'followAgent' | AgentMode;
export type McpApprovalBehavior = 'popup' | 'deny';

export interface McpSettings {
  /** Master switch; off by default so no local bridge connection is opened unless opted in. */
  enabled: boolean;
  /** Loopback port for the local MCP bridge (127.0.0.1). */
  port: number;
  /** Which tabs external MCP clients may list and interact with. */
  tabScope: McpTabScope;
  /** Permission mode applied to external MCP calls (or follow the built-in agent mode). */
  mode: McpModeSetting;
  /** What to do when an action requires interactive approval: show Chrome popup or auto-deny. */
  approvalBehavior: McpApprovalBehavior;
  /** Seconds to wait for an interactive approval or permission before timing out. */
  approvalTimeoutSeconds: number;
}

export interface Settings {
  /** 2 since the step limit's default went from 30 to 100 (see withDefaults). */
  schemaVersion: number;
  connections: Connection[];
  slots: Partial<Record<Capability, SlotAssignment>>;
  language: LanguageSetting;
  /** Where the user is, for prices, shops and delivery: 'auto' (from the IP address when enabled, else the browser's language), 'none' (not told to the model) or an ISO country code (see region.ts and ip-region.ts). */
  region: string;
  agent: AgentSettings;
  search: SearchSettings;
  voice: VoiceSettings;
  sitePolicies: Record<string, SitePolicy>;
  /** Requests saved from finished tasks. */
  commands: SavedCommand[];
  /** Instructions for kinds of work, loaded when the work comes up (see skills.ts). */
  skills: SkillSettings;
  /** Which sites count as forums and social media, and how many of their pages a request looks at (see social.ts). */
  social: SocialSettings;
  /** External MCP server bridge settings (default off). */
  mcp: McpSettings;
  /** Ask GitHub once a day whether a newer release exists (an unpacked extension is not updated by Chrome). */
  checkUpdates: boolean;
  updatedAt: number;
}

export type ErrorCode =
  | 'auth'
  | 'forbidden'
  | 'notFound'
  | 'rateLimit'
  | 'badRequest'
  | 'server'
  | 'network'
  | 'noModel'
  | 'noKey'
  /** The API key would travel over plain HTTP to another machine. */
  | 'insecure'
  | 'unknown';

export interface ErrorInfo {
  code: ErrorCode;
  /** Raw detail from the provider, shown under the localized summary. */
  message: string;
  status?: number;
}

export type ContextKind = 'page' | 'selection';

/** Page content or selection captured at send time and stored with the message. */
export interface ContextSnapshot {
  kind: ContextKind;
  title: string;
  url: string;
  content: string;
  truncated: boolean;
  capturedAt: number;
}

/** A picture sent with a message: a part of a page the user marked. Stored with the message, like attached pages. */
export interface MessageImage {
  /** Base64. */
  data: string;
  mediaType: 'image/jpeg';
  width: number;
  height: number;
  /** The page it was cut from. */
  url?: string;
  title?: string;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  /** How many of the input tokens the provider read from its prompt cache (and charged less for). */
  cachedTokens?: number;
}

export type MessageRole = 'user' | 'assistant';
export type MessageStatus = 'done' | 'error' | 'aborted';

/**
 * Messages are append-only: once written they are never edited, only removed.
 * A removed message is emptied and keeps its id and `deletedAt`, which keeps
 * Drive sync a simple union (§9.4).
 */
export interface MessageRecord {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  reasoning?: string;
  contexts?: ContextSnapshot[];
  images?: MessageImage[];
  /** Skills the user chose for this request (a slash command, a quick action): their instructions go with it. */
  skills?: string[];
  /** The tab the user was on when they sent this. Kept so the message reads the same in every later call (see caching.ts). */
  tab?: { title: string; url: string };
  /** The saved command this request was started from; its steps go to the model as a hint. */
  command?: Pick<SavedCommand, 'name' | 'steps' | 'startUrl'>;
  status: MessageStatus;
  error?: ErrorInfo;
  model?: ModelRef;
  usage?: Usage;
  /** Set on an agent goal (user) and on the task's final summary (assistant). */
  taskId?: string;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface ConversationRecord {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Deleted by the user; hidden at once. */
  deletedAt?: number;
  /** Its messages and task records were erased; only this marker is left. */
  purgedAt?: number;
}
