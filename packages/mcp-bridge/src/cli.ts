#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { BRIDGE_VERSION, DEFAULT_BRIDGE_PORT, isValidToken, resolveBridgeConfig, validatePort } from './config.js';
import { McpBridgeHub } from './hub.js';
import { queryHubStatus, runStdioBridge } from './proxy.js';
import { runSetup, type SetupClientId } from './setup.js';

const VALID_CLIENTS = new Set<SetupClientId>(['agy', 'codex', 'claude', 'cursor']);
const BOOLEAN_FLAGS = new Set(['with-skill', 'token-stdin', 'local', 'help']);

function printHelp(): void {
  process.stderr.write(
    [
      `browser-helper-mcp v${BRIDGE_VERSION} — Local MCP bridge for Browser Helper Lite`,
      '',
      'Usage:',
      '  browser-helper-mcp [stdio] [--port <port>]          Run stdio MCP server (auto Hub/Proxy)',
      '  browser-helper-mcp serve [--port <port>]            Run persistent Streamable HTTP + WS Hub',
      '  browser-helper-mcp setup [options]                  Pair token (0600) and configure MCP clients',
      '  browser-helper-mcp status [--port <port>]           Check local Hub and Chrome connection status',
      '',
      'Setup options:',
      '  --port <port>              Loopback port (1024-65535, default: 19222)',
      '  --clients <list>           Comma-separated: agy,codex,claude,cursor',
      '  --with-skill               Also install companion SKILL.md for selected clients',
      '  --token-stdin              Read pairing token from stdin (avoids shell history)',
      '  --local                    Point client configs to this local cli.js instead of npx',
      '',
    ].join('\n'),
  );
}

export function parseFlags(argv: string[]): { command: string; flags: Map<string, string | boolean> } {
  let command = 'stdio';
  let start = 0;
  if (argv[0] && !argv[0].startsWith('-')) {
    command = argv[0];
    start = 1;
  }
  const flags = new Map<string, string | boolean>();
  for (let i = start; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }
    const name = arg.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags.set(name, true);
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      flags.set(name, next);
      i += 1;
    } else {
      flags.set(name, true);
    }
  }
  return { command, flags };
}

/** Reads the pairing token interactively without echoing it back to the terminal. */
function readTokenSilent(): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stderr = process.stderr;
    stderr.write('Paste MCP pairing token from Browser Helper Lite (Settings > MCP): ');

    if (!stdin.isTTY) {
      const rl = readline.createInterface({ input: stdin });
      rl.once('line', (line) => {
        rl.close();
        resolve(line.trim());
      });
      rl.once('close', () => resolve(''));
      return;
    }

    let value = '';
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();

    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };

    const onData = (chunk: Buffer) => {
      const str = chunk.toString('utf8');
      for (const ch of str) {
        if (ch === '\u0003') {
          cleanup();
          stderr.write('\n');
          reject(new Error('Cancelled.'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          stderr.write('\n');
          resolve(value.trim());
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function readAllStdin(maxBytes = 4096): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    process.stdin.on('data', (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error('Token stdin input too large.'));
        return;
      }
      chunks.push(c);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').trim()));
    process.stdin.on('error', reject);
  });
}

async function cmdSetup(flags: Map<string, string | boolean>): Promise<void> {
  if (flags.has('token')) {
    throw new Error('Passing --token as a CLI argument is disallowed (exposes secrets in shell history / ps). Use interactive prompt, --token-stdin, or BHL_MCP_TOKEN.');
  }
  const port = flags.has('port') ? validatePort(flags.get('port'), '--port') : DEFAULT_BRIDGE_PORT;
  const rawClients = typeof flags.get('clients') === 'string' ? String(flags.get('clients')) : '';
  const clients = rawClients
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean) as SetupClientId[];
  for (const c of clients) {
    if (!VALID_CLIENTS.has(c)) throw new Error(`Unknown client "${c}". Expected one of: agy, codex, claude, cursor.`);
  }
  const withSkill = flags.get('with-skill') === true;
  const useLocal = flags.get('local') === true;

  let token = process.env.BHL_MCP_TOKEN?.trim() ?? '';
  if (!token && flags.get('token-stdin') === true) {
    token = await readAllStdin();
  } else if (!token) {
    token = await readTokenSilent();
  }
  if (!isValidToken(token)) {
    throw new Error('Invalid pairing token (expected 32–256 alphanumeric/hex characters). Copy it from Browser Helper Lite > Settings > MCP.');
  }

  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const result = runSetup({
    port,
    token,
    clients,
    withSkill,
    ...(useLocal ? { command: process.execPath, args: [selfPath] } : {}),
  });
  process.stderr.write(`Saved pairing credentials (mode 0600): ${result.configPath}\n`);
  for (const file of result.updatedFiles) {
    process.stderr.write(`Configured MCP client: ${file}\n`);
  }
  for (const skill of result.installedSkills) {
    process.stderr.write(`Installed companion skill: ${skill}\n`);
  }
  process.stderr.write('\nDone! Reload your MCP client and make sure MCP is switched ON in Browser Helper Lite.\n');
}

async function cmdStatus(flags: Map<string, string | boolean>): Promise<void> {
  const portOverride = flags.has('port') ? validatePort(flags.get('port'), '--port') : undefined;
  const { port, token } = resolveBridgeConfig({ port: portOverride });
  const health = await queryHubStatus(port, token);
  process.stdout.write(`${JSON.stringify(health, null, 2)}\n`);
}

async function cmdServe(flags: Map<string, string | boolean>): Promise<void> {
  const portOverride = flags.has('port') ? validatePort(flags.get('port'), '--port') : undefined;
  const { port, token } = resolveBridgeConfig({ port: portOverride });
  const hub = new McpBridgeHub({
    port,
    token,
    onExtensionState: (connected) => {
      process.stderr.write(`[browser-helper-mcp] Chrome extension ${connected ? 'connected' : 'disconnected'}\n`);
    },
  });
  const bound = await hub.start();
  process.stderr.write(`[browser-helper-mcp] Listening on http://127.0.0.1:${bound}/mcp (WS extension endpoint: /ext)\n`);

  const shutdown = () => {
    void hub.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdStdio(flags: Map<string, string | boolean>): Promise<void> {
  const portOverride = flags.has('port') ? validatePort(flags.get('port'), '--port') : undefined;
  const { port, token } = resolveBridgeConfig({ port: portOverride });
  const running = await runStdioBridge({
    port,
    token,
    log: (line) => process.stderr.write(`[browser-helper-mcp] ${line}\n`),
  });
  const shutdown = () => {
    void running.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function main(): Promise<void> {
  const { command, flags } = parseFlags(process.argv.slice(2));
  if (flags.get('help') === true || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }
  switch (command) {
    case 'stdio':
      await cmdStdio(flags);
      break;
    case 'serve':
      await cmdServe(flags);
      break;
    case 'setup':
      await cmdSetup(flags);
      break;
    case 'status':
      await cmdStatus(flags);
      break;
    default:
      throw new Error(`Unknown subcommand "${command}". Run with --help for usage.`);
  }
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectEntrypoint()) {
  void main().catch((error: unknown) => {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
