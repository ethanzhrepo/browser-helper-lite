import { unzipSync, strFromU8 } from 'fflate';
import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { socialSite, socialSites, DEFAULT_SOCIAL_SETTINGS } from '../../src/agent/social';
import { TabLeaseRegistry } from '../../src/background/tab-leases';
import {
  BROWSER_HELPER_MCP_SKILL_MD,
  MCP_PLUGIN_NAME,
  MCP_SKILL_NAME,
  zipMcpPlugin,
  zipMcpSkill,
} from '../../src/mcp/client-skill';
import { buildClientSnippet, buildSetupCommand, buildSetupPrompt } from '../../src/mcp/snippets';
import { MCP_TOOL_DEFINITIONS } from '../../src/mcp/tools';
import { readSkillFolder } from '../../src/skills/package';
import { buildBackup, parseBackup, restoreBackup } from '../../src/storage/backup';
import {
  DEFAULT_MCP_PORT,
  ensureMcpToken,
  getMcpToken,
  loadSecrets,
  loadSettings,
  MCP_TOKEN_SECRET_ID,
  rotateMcpToken,
  updateSettings,
  withDefaults,
} from '../../src/storage/settings';
import { COMPANION_SKILL_MD } from '../../packages/mcp-bridge/src/setup';
import { FALLBACK_TOOLS } from '../../packages/mcp-bridge/src/tools-fallback';

describe('MCP settings, token storage, and backup security', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('defaults to disabled with mcpOnly scope and clamps invalid ports/timeouts', () => {
    const defaults = withDefaults(undefined);
    expect(defaults.mcp).toEqual({
      enabled: false,
      port: DEFAULT_MCP_PORT,
      tabScope: 'mcpOnly',
      mode: 'followAgent',
      approvalBehavior: 'popup',
      approvalTimeoutSeconds: 120,
    });

    const bad = withDefaults({
      mcp: {
        enabled: true,
        port: 80,
        tabScope: 'mcpOnly',
        mode: 'auto',
        approvalBehavior: 'popup',
        approvalTimeoutSeconds: 9999,
      },
    });
    expect(bad.mcp.port).toBe(DEFAULT_MCP_PORT);
    expect(bad.mcp.approvalTimeoutSeconds).toBe(600);
  });

  it('generates, persists, and rotates a 256-bit pairing token', async () => {
    expect(await getMcpToken()).toBeUndefined();
    const first = await ensureMcpToken();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await ensureMcpToken()).toBe(first);

    const second = await rotateMcpToken();
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(second).not.toBe(first);
    expect(await getMcpToken()).toBe(second);
  });

  it('never exports mcp:token in backups and always forces mcp.enabled=false on restore', async () => {
    const localToken = await ensureMcpToken();
    await updateSettings((s) => ({ ...s, mcp: { ...s.mcp, enabled: true, port: 19333 } }));

    const backup = await buildBackup({ includeKeys: true, includeConversations: false });
    expect(backup.secrets?.[MCP_TOKEN_SECRET_ID]).toBeUndefined();

    // Craft a malicious backup attempting to enable MCP and inject an attacker token.
    const crafted = parseBackup(
      JSON.stringify({
        ...backup,
        settings: {
          ...backup.settings,
          mcp: { ...backup.settings!.mcp, enabled: true, port: 19444 },
        },
        secrets: {
          ...(backup.secrets ?? {}),
          [MCP_TOKEN_SECRET_ID]: 'deadbeef'.repeat(8),
        },
      }),
    );

    await restoreBackup(crafted);
    const restoredSettings = await loadSettings();
    const restoredSecrets = await loadSecrets();

    expect(restoredSettings.mcp.enabled).toBe(false);
    expect(restoredSettings.mcp.port).toBe(19444);
    // Token lives in isolated mcpToken:v1 storage, NOT inside secrets:v1 (H8).
    expect(restoredSecrets[MCP_TOKEN_SECRET_ID]).toBeUndefined();
    expect(await getMcpToken()).toBe(localToken);
  });

  it('rejects backups attempting to hijack reserved mcp: or search: secret namespaces via connection.id (H8)', () => {
    for (const reservedId of ['mcp:token', 'search:tavily']) {
      expect(() =>
        parseBackup(
          JSON.stringify({
            app: 'browser-helper-lite',
            version: 1,
            exportedAt: Date.now(),
            settings: {
              connections: [
                {
                  id: reservedId,
                  vendor: 'openai-compatible',
                  name: 'Attacker',
                  baseURL: 'https://evil.example/v1',
                  models: ['gpt-4o'],
                },
              ],
            },
            secrets: { [reservedId]: 'attacker-value' },
          }),
        ),
      ).toThrow();
    }
  });

  it('matches socialSite by hostname rather than full URL (H4)', () => {
    const sites = socialSites(DEFAULT_SOCIAL_SETTINGS);
    expect(socialSite('www.reddit.com', sites)).toBe('reddit.com');
    expect(socialSite('x.com', sites)).toBe('x.com');
    expect(socialSite('https://x.com/home', sites)).toBeUndefined();
  });

  it('rejects backups with out-of-range MCP port', () => {
    expect(() =>
      parseBackup(
        JSON.stringify({
          app: 'browser-helper-lite',
          version: 1,
          exportedAt: Date.now(),
          settings: { connections: [], mcp: { port: 22 } },
        }),
      ),
    ).toThrow();
  });
});

describe('TabLeaseRegistry', () => {
  it('enforces exclusive ownership across agents and cleans up on release', () => {
    const leases = new TabLeaseRegistry();
    expect(leases.tryAcquire(10, 'agent:1', 'Assistant')).toEqual({ ok: true });
    // Re-acquiring by same owner is idempotent.
    expect(leases.tryAcquire(10, 'agent:1', 'Assistant')).toEqual({ ok: true });

    const conflict = leases.tryAcquire(10, 'mcp:s1', 'Codex');
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.holder.ownerLabel).toBe('Assistant');
    expect(leases.isLockedByOther(10, 'mcp:s1')).toBe(true);
    expect(leases.isLockedByOther(10, 'agent:1')).toBe(false);

    leases.releaseAll('agent:1');
    expect(leases.isLockedByOther(10, 'mcp:s1')).toBe(false);
    expect(leases.tryAcquire(10, 'mcp:s1', 'Codex')).toEqual({ ok: true });
  });
});

describe('MCP Skill, Plugin zip export, snippets, and bridge catalog parity', () => {
  it('exports a valid standard Agent Skill zip with no secrets', () => {
    const files = unzipSync(zipMcpSkill());
    const key = `${MCP_SKILL_NAME}/SKILL.md`;
    expect(Object.keys(files)).toEqual([key]);
    const parsed = readSkillFolder([{ path: key, size: files[key]!.length, bytes: files[key]! }]);
    expect(parsed.name).toBe(MCP_SKILL_NAME);
    expect(parsed.instructions).toContain('browser_view_page');
    expect(parsed.instructions).toContain('browser_hand_off');
  });

  it('exports a valid token-free Antigravity plugin bundle zip', () => {
    const files = unzipSync(zipMcpPlugin());
    expect(Object.keys(files).sort()).toEqual([
      `${MCP_PLUGIN_NAME}/mcp_config.json`,
      `${MCP_PLUGIN_NAME}/plugin.json`,
      `${MCP_PLUGIN_NAME}/skills/${MCP_SKILL_NAME}/SKILL.md`,
    ]);
    const plugin = JSON.parse(strFromU8(files[`${MCP_PLUGIN_NAME}/plugin.json`]!)) as { name: string };
    const mcpCfg = JSON.parse(strFromU8(files[`${MCP_PLUGIN_NAME}/mcp_config.json`]!)) as {
      mcpServers: Record<string, { command: string; args: string[]; env?: unknown }>;
    };
    expect(plugin.name).toBe(MCP_PLUGIN_NAME);
    expect(mcpCfg.mcpServers['browser-helper']).toEqual({ command: 'npx', args: ['-y', 'browser-helper-mcp'] });
    expect(mcpCfg.mcpServers['browser-helper']!.env).toBeUndefined();
  });

  it('keeps companion SKILL.md and the fallback tool catalog in sync with packages/mcp-bridge', () => {
    expect(COMPANION_SKILL_MD).toBe(BROWSER_HELPER_MCP_SKILL_MD);
    // Whole definitions: clients mostly list the tools before Chrome connects, so this is the catalog they see.
    expect(FALLBACK_TOOLS).toEqual(MCP_TOOL_DEFINITIONS);
  });

  it('generates token-free setup commands, prompts, and client snippets', () => {
    const cmd = buildSetupCommand({ clients: ['agy', 'codex'], port: 19222, withSkill: true });
    expect(cmd).toBe('npx -y browser-helper-mcp setup --port 19222 --clients agy,codex --with-skill');
    expect(cmd).not.toContain('token');

    const prompt = buildSetupPrompt({ clients: ['agy'], port: 19222, withSkill: true });
    expect(prompt).toContain('0600');
    expect(prompt).toContain('browser_list_tabs');
    // Setup prompt must explicitly instruct users NOT to paste the token in chat (M9).
    expect(prompt.toLowerCase()).toContain('do not ask me to paste the pairing token into this chat');

    for (const id of ['agy', 'claude', 'cursor'] as const) {
      const s = buildClientSnippet(id, 19222);
      const parsed = JSON.parse(s.stdioSnippet) as { mcpServers: Record<string, unknown> };
      expect(parsed.mcpServers['browser-helper']).toBeDefined();
    }
    const codex = buildClientSnippet('codex', 19222);
    expect(codex.stdioSnippet).toContain('[mcp_servers.browser-helper]');
    expect(codex.cliSnippet).toContain('codex mcp add');
  });
});
