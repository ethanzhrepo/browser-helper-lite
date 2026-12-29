# browser-helper-mcp

Zero-dependency local **Model Context Protocol (MCP)** bridge for the [Browser Helper Lite](https://github.com/ethanzhrepo/browser-helper-lite) Chrome extension.

It lets external AI coding agents and harnesses — including **Antigravity (`agy`)**, **Codex**, **Claude Code**, and **Cursor** — control your real Chrome browser safely through Browser Helper Lite's built-in security guardrails (tab scope isolation, forbidden credential fields, L3 interactive approval popups, site rules, and prompt-injection filtering).

> **Zero third-party runtime dependencies.** Uses only Node.js built-in modules (`node:http`, `node:crypto`, `node:fs`, `node:net`, `node:readline`). Requires Node.js `>= 20`.

---

## Quick Start / 快速开始

1. Open Chrome → **Browser Helper Lite → Settings → MCP**, and toggle **Enable external MCP control** ON.
2. Copy the 256-bit pairing token displayed in Settings.
3. Run the one-step setup command in your terminal (the token is entered silently without echoing and stored only in `~/.browser-helper-lite/mcp.json` with mode `0600`):

```bash
npx -y browser-helper-mcp setup --clients agy,codex,claude,cursor --with-skill
```

4. Reload your MCP client. Your agent can now call `browser_list_tabs`, `browser_open_tab`, `browser_view_page`, `browser_read_page`, `browser_screenshot`, `browser_click`, `browser_type`, `browser_hand_off`, etc.

---

## Commands

| Command | Description |
| --- | --- |
| `browser-helper-mcp [stdio] [--port <port>]` | Run as a `stdio` MCP server (default). Multiple concurrent agents automatically multiplex over one loopback Hub/Proxy (`127.0.0.1:<port>`). |
| `browser-helper-mcp serve [--port <port>]` | Run as a persistent Streamable HTTP (`/mcp`) + WebSocket Hub (`/ext`) server on `127.0.0.1`. |
| `browser-helper-mcp setup [options]` | Pair the extension token (`0600` `~/.browser-helper-lite/mcp.json`) and write token-free MCP client configs & optional companion `SKILL.md`. |
| `browser-helper-mcp status [--port <port>]` | Check whether the local Hub and Chrome extension are connected (authenticated via mutual HMAC-SHA256). |

### Setup Options

- `--port <port>`: Loopback port (`1024–65535`, default `19222`).
- `--clients <list>`: Comma-separated targets: `agy`, `codex`, `claude`, `cursor`.
- `--with-skill`: Also install the companion `browser-helper-mcp` Agent Skill (`SKILL.md`) for selected clients.
- `--token-stdin`: Read the pairing token from `stdin` instead of interactive silent prompt (CLI `--token` flag is intentionally disabled to prevent shell history / `ps` leaks).

---

## Security Architecture

- **Loopback-only binding**: Binds exclusively to `127.0.0.1` with strict `Host` (exact port) and `Origin` checks to block CSRF and DNS rebinding.
- **Mutual HMAC-SHA256 challenge-response**: Both the Chrome extension (`/ext`) and local proxy clients (`/proxy`, `status`) verify that the local Hub proves knowledge of the 256-bit pairing token *before* sending their own proof — protecting against rogue local port squatters with zero cleartext tokens on the wire.
- **Token-free client configs**: Pairing credentials live only in `~/.browser-helper-lite/mcp.json` (mode `0600`, written atomically with symlink refusal). Client configs (`mcp_config.json`, `config.toml`, `.claude.json`, `.cursor/mcp.json`) never contain tokens.
- **Extension-enforced safety**: Default `mcpOnly` tab isolation, hard-blocked password/card/OTP fields, L3 interactive approval popups with 500ms anti-accidental-click cooldown, sensitive-page screenshot approval, prompt-injection stripping, and instant Kill Switch.

See the full security audit in [`docs/security/2026-12-14-mcp-audit.md`](https://github.com/ethanzhrepo/browser-helper-lite/blob/main/docs/security/2026-12-14-mcp-audit.md).

## License

Apache-2.0
