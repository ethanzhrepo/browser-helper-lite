export interface FallbackToolDefinition {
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

/**
 * Tool catalog returned by `tools/list` before Chrome connects, which is when
 * most clients ask for it. Keep it identical to `MCP_TOOL_DEFINITIONS` in
 * src/mcp/tools.ts (verified by unit tests); once the extension connects, its
 * own list replaces this one.
 */
export const FALLBACK_TOOLS: FallbackToolDefinition[] = [
  {
    name: 'browser_list_tabs',
    description:
      'List browser tabs accessible to this MCP session under the user\'s tab scope policy. By default only tabs opened by this session or explicitly shared by the user are visible.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'browser_open_tab',
    description:
      'Open an http(s) URL in a new tab inside this session\'s dedicated MCP tab group, switch to it, and return its numbered DOM view.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL to open.' },
        focus: { type: 'boolean', description: 'Bring the new tab to the foreground (default false).' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'browser_attach_tab',
    description:
      'Attach to an existing browser tab allowed by the user\'s tab scope and return its numbered DOM view. Omit tab_id to attach to the active tab (requires activeAndMcp/allAllowed scope or explicit tab sharing).',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Optional tab id from browser_list_tabs.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'browser_switch_tab',
    description: 'Switch this session\'s active working tab to another allowed tab and return its numbered DOM view.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Tab id from browser_list_tabs.' },
      },
      required: ['tab_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'browser_close_tab',
    description: 'Close a tab that was opened by this MCP session. User tabs cannot be closed.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Tab id opened by this session.' },
      },
      required: ['tab_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'browser_view_page',
    description:
      'Inspect the visible viewport of the current tab with numbered interactive elements like [12]<button>Search</button>, scroll position, blockers, and snapshot_id. Prefer this over screenshots for operating pages.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'browser_read_page',
    description:
      'Read the entire current page as clean Markdown (Readability + Turndown), stripped of hidden text and redacted for card numbers and credentials. Best for reading articles, docs, and long pages.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
        max_chars: { type: 'integer', minimum: 1000, maximum: 40000, description: 'Maximum characters to return (default 40000).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'browser_screenshot',
    description:
      'Capture a JPEG screenshot of the tab viewport (optionally with numbered element boxes) and return it as an image with dimensions and screenshot_id for click_at. Use for charts, canvases, images, layout, or unlabeled icons.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
        highlight: { type: 'boolean', description: 'Draw numbered element outlines (default true).' },
        compact: { type: 'boolean', description: 'Use smaller JPEG size to save tokens (default false).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'browser_navigate',
    description: 'Navigate the current working tab (or open a new MCP tab if none is active) to an http(s) URL and return the updated DOM view.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL.' },
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'browser_go_back',
    description: 'Navigate back to the previous page in the current tab and return the updated DOM view.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'browser_click',
    description:
      'Click an interactive element by its number from the latest browser_view_page output. Pass snapshot_id to guard against stale page state. High-risk actions require user approval in Chrome.',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'integer', minimum: 1, description: 'Element number in the latest view, e.g. 12 for [12].' },
        snapshot_id: { type: 'string', description: 'Recommended snapshot_id from the latest view.' },
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
      },
      required: ['index'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'browser_click_at',
    description:
      'Click a pixel coordinate (x, y) from the latest browser_screenshot image, for elements without an index (canvas, maps, unlabeled icons).',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', minimum: 0, description: 'Pixels from the left edge of the screenshot.' },
        y: { type: 'number', minimum: 0, description: 'Pixels from the top edge of the screenshot.' },
        screenshot_id: { type: 'string', description: 'screenshot_id returned by browser_screenshot.' },
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
      },
      required: ['x', 'y', 'screenshot_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'browser_type',
    description:
      'Type text into an editable element by index. Never allowed in password, payment card, or one-time code fields (use browser_hand_off instead).',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'integer', minimum: 1, description: 'Element number in the latest view.' },
        text: { type: 'string', description: 'Text to type.' },
        clear: { type: 'boolean', description: 'Replace existing text before typing (default true).' },
        submit: { type: 'boolean', description: 'Press Enter afterwards (default false).' },
        snapshot_id: { type: 'string', description: 'Recommended snapshot_id from the latest view.' },
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
      },
      required: ['index', 'text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'browser_press',
    description: 'Press a key or key combination on the focused element, e.g. "Enter", "Escape", "Tab", "Control+A".',
    inputSchema: {
      type: 'object',
      properties: {
        keys: { type: 'string', description: 'Key or shortcut string, e.g. "Enter" or "Escape".' },
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
      },
      required: ['keys'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'browser_hover',
    description: 'Move the mouse pointer over a numbered element to open menus or reveal tooltips.',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'integer', minimum: 1, description: 'Element number in the latest view.' },
        snapshot_id: { type: 'string', description: 'Recommended snapshot_id from the latest view.' },
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
      },
      required: ['index'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the page (or a scrollable element by index) up or down and return the updated DOM view.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down'] },
        amount: { type: 'number', minimum: 0.25, maximum: 10, description: 'Viewport screens to scroll (default 1).' },
        index: { type: 'integer', minimum: 1, description: 'Optional element index to scroll inside.' },
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
      },
      required: ['direction'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'browser_select_option',
    description: 'Select an option in a native <select> element by visible text or value.',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'integer', minimum: 1, description: 'Element number of the <select>.' },
        option: { type: 'string', description: 'Visible label or option value.' },
        snapshot_id: { type: 'string', description: 'Recommended snapshot_id from the latest view.' },
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
      },
      required: ['index', 'option'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'browser_wait',
    description: 'Wait 0.5 to 10 seconds for asynchronous page updates and return the refreshed DOM view.',
    inputSchema: {
      type: 'object',
      properties: {
        seconds: { type: 'number', minimum: 0.5, maximum: 10, description: 'Seconds to wait.' },
      },
      required: ['seconds'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'browser_hand_off',
    description:
      'Pause and hand control to the user in Chrome for actions only a human should perform: logging in, solving a CAPTCHA, entering a 2FA/verification code, or payment details. Waits until the user clicks Continue and returns the updated DOM view.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', enum: ['login', 'captcha', 'verification', 'other'] },
        message: { type: 'string', description: 'Clear instruction for the user.' },
        tab_id: { type: 'integer', description: 'Optional allowed tab id.' },
      },
      required: ['reason', 'message'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];
