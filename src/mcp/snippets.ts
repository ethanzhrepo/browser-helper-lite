import { MCP_SERVER_NAME } from './client-skill';

export type McpClientId = 'agy' | 'codex' | 'claude' | 'cursor';

export const ALL_MCP_CLIENTS: McpClientId[] = ['agy', 'codex', 'claude', 'cursor'];

/**
 * Builds the one-liner CLI setup command. Does not embed the secret token in
 * argv so it stays out of shell history and process listings; the CLI prompts
 * for the token (or accepts it on stdin via `--token-stdin`).
 */
export function buildSetupCommand({
  clients,
  port,
  withSkill,
}: {
  clients: McpClientId[];
  port: number;
  withSkill: boolean;
}): string {
  const parts = ['npx', '-y', 'browser-helper-mcp', 'setup', '--port', String(port)];
  if (clients.length > 0) parts.push('--clients', clients.join(','));
  if (withSkill) parts.push('--with-skill');
  return parts.join(' ');
}

/**
 * Builds an agent-executable Setup Prompt users can paste directly into
 * Antigravity / agy, Codex, Claude Code, or Cursor to let the agent configure
 * and verify Browser Helper Lite MCP automatically.
 */
export function buildSetupPrompt({
  clients,
  port,
  withSkill,
}: {
  clients: McpClientId[];
  port: number;
  withSkill: boolean;
}): string {
  const clientList = clients.length > 0 ? clients.join(', ') : 'your MCP client';
  const cmd = buildSetupCommand({ clients, port, withSkill });
  return [
    `Please help me connect you to Browser Helper Lite's local MCP server (port ${port}) so you can control my Chrome browser safely:`,
    `1. Do NOT ask me to paste the pairing token into this chat. Instead, ask me to run \`${cmd}\` in my own terminal so the token is entered silently and saved with mode 0600 into ~/.browser-helper-lite/mcp.json.`,
    `2. Verify that the token-free stdio MCP server "${MCP_SERVER_NAME}" (command: "npx", args: ["-y", "browser-helper-mcp"]) is configured for ${clientList} (and never write any token into mcp_config.json, config.toml, or project files).`,
    `3. Once I confirm setup is done and MCP is reloaded, verify the connection by calling \`browser_list_tabs\`.`,
  ].join('\n');
}

export interface ClientSnippet {
  id: McpClientId | 'generic';
  configPath: string;
  stdioSnippet: string;
  cliSnippet?: string;
  httpSnippet: string;
}

export function buildClientSnippet(client: McpClientId | 'generic', port: number): ClientSnippet {
  const stdioJson = JSON.stringify(
    {
      mcpServers: {
        [MCP_SERVER_NAME]: {
          command: 'npx',
          args: ['-y', 'browser-helper-mcp'],
        },
      },
    },
    null,
    2,
  );
  const httpUrl = `http://127.0.0.1:${port}/mcp`;
  const httpJson = JSON.stringify(
    {
      mcpServers: {
        [MCP_SERVER_NAME]: {
          url: httpUrl,
          headers: {
            Authorization: 'Bearer <YOUR_MCP_TOKEN>',
          },
        },
      },
    },
    null,
    2,
  );

  switch (client) {
    case 'agy':
      return {
        id: 'agy',
        configPath: '~/.gemini/config/mcp_config.json',
        stdioSnippet: stdioJson,
        httpSnippet: `# Antigravity Streamable HTTP requires Bearer auth.\n# Prefer the token-free Stdio snippet above (which auto-reads ~/.browser-helper-lite/mcp.json).\n# Endpoint: ${httpUrl}`,
      };
    case 'codex':
      return {
        id: 'codex',
        configPath: '~/.codex/config.toml',
        cliSnippet: `codex mcp add ${MCP_SERVER_NAME} -- npx -y browser-helper-mcp`,
        stdioSnippet: `[mcp_servers.${MCP_SERVER_NAME}]\ncommand = "npx"\nargs = ["-y", "browser-helper-mcp"]`,
        httpSnippet: `[mcp_servers.${MCP_SERVER_NAME}]\nurl = "${httpUrl}"\nbearer_token_env_var = "BHL_MCP_TOKEN"`,
      };
    case 'claude':
      return {
        id: 'claude',
        configPath: '~/.claude.json  (or .mcp.json)',
        cliSnippet: `claude mcp add --transport stdio ${MCP_SERVER_NAME} -- npx -y browser-helper-mcp`,
        stdioSnippet: stdioJson,
        httpSnippet: `# Export BHL_MCP_TOKEN in your shell (avoid literal tokens in shell history), then:\nclaude mcp add --transport http ${MCP_SERVER_NAME} ${httpUrl} --header "Authorization: Bearer \${BHL_MCP_TOKEN}"`,
      };
    case 'cursor':
      return {
        id: 'cursor',
        configPath: '~/.cursor/mcp.json',
        stdioSnippet: stdioJson,
        httpSnippet: httpJson,
      };
    case 'generic':
      return {
        id: 'generic',
        configPath: 'MCP JSON',
        stdioSnippet: stdioJson,
        httpSnippet: `# Start local Streamable HTTP bridge:\nnpx -y browser-helper-mcp serve --port ${port}\n\n# Endpoint (Bearer token from ~/.browser-helper-lite/mcp.json):\n${httpUrl}`,
      };
  }
}
