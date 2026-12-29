import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BRIDGE_PORT = 19222;
export const MIN_BRIDGE_PORT = 1024;
export const MAX_BRIDGE_PORT = 65535;
export const BRIDGE_APP_ID = 'browser-helper-mcp';
export const BRIDGE_VERSION = '0.1.0';

/** Valid pairing token: 32..256 URL-safe token chars, no whitespace or control/CRLF chars. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

export interface StoredBridgeConfig {
  port: number;
  token: string;
  updatedAt: number;
}

export function isValidToken(token: string): boolean {
  return TOKEN_PATTERN.test(token);
}

export function validatePort(value: unknown, label = 'port'): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num) || num < MIN_BRIDGE_PORT || num > MAX_BRIDGE_PORT) {
    throw new Error(`Invalid ${label}: expected integer between ${MIN_BRIDGE_PORT} and ${MAX_BRIDGE_PORT}.`);
  }
  return num;
}

export function defaultConfigPath(homeDir = os.homedir()): string {
  if (process.env.BHL_MCP_CONFIG) return path.resolve(process.env.BHL_MCP_CONFIG);
  return path.join(homeDir, '.browser-helper-lite', 'mcp.json');
}

export function loadStoredConfig(filePath = defaultConfigPath()): StoredBridgeConfig | undefined {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredBridgeConfig>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.token !== 'string') return undefined;
    const token = parsed.token.trim();
    if (!isValidToken(token)) return undefined;
    const port =
      typeof parsed.port === 'number' && Number.isInteger(parsed.port) && parsed.port >= MIN_BRIDGE_PORT && parsed.port <= MAX_BRIDGE_PORT
        ? parsed.port
        : DEFAULT_BRIDGE_PORT;
    return { port, token, updatedAt: Number(parsed.updatedAt) || 0 };
  } catch {
    return undefined;
  }
}

/**
 * Atomically writes the local pairing config using O_CREAT|O_EXCL (flag 'wx')
 * and restrictive permissions (0600) so symlinks are never followed and other
 * OS users cannot read the pairing token.
 */
export function saveStoredConfig(
  { port, token }: { port: number; token: string },
  filePath = defaultConfigPath(),
): StoredBridgeConfig {
  const validPort = validatePort(port);
  const cleanToken = token.trim();
  if (!isValidToken(cleanToken)) {
    throw new Error('Invalid pairing token format (expected 32–256 alphanumeric/hex characters without whitespace).');
  }
  const dir = path.dirname(filePath);
  const dirExisted = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Only tighten permissions on our dedicated config directory or freshly created directories (never chmod $HOME).
  if (!dirExisted || path.basename(dir) === '.browser-helper-lite') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore on platforms without POSIX chmod.
    }
  }
  try {
    const existing = fs.lstatSync(filePath);
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked config file: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  const data: StoredBridgeConfig = { port: validPort, token: cleanToken, updatedAt: Date.now() };
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx', encoding: 'utf8' });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // Ignore on Windows.
  }
  fs.renameSync(tmp, filePath);
  return data;
}

export function resolveBridgeConfig(overrides: { port?: number; token?: string; configPath?: string } = {}): {
  port: number;
  token: string;
  configPath: string;
} {
  const configPath = overrides.configPath ?? defaultConfigPath();
  const stored = loadStoredConfig(configPath);
  let port = stored?.port ?? DEFAULT_BRIDGE_PORT;
  if (process.env.BHL_MCP_PORT !== undefined && process.env.BHL_MCP_PORT.trim() !== '') {
    port = validatePort(process.env.BHL_MCP_PORT.trim(), 'BHL_MCP_PORT');
  }
  if (overrides.port !== undefined) {
    port = validatePort(overrides.port, '--port');
  }
  const token = (overrides.token ?? process.env.BHL_MCP_TOKEN ?? stored?.token ?? '').trim();
  if (!token) {
    throw new Error(
      `No MCP pairing token configured. Open Browser Helper Lite > Settings > MCP, turn MCP on, and run:\n  npx -y browser-helper-mcp setup --port ${port}`,
    );
  }
  if (!isValidToken(token)) {
    throw new Error('Invalid MCP pairing token format. Re-copy the token from Browser Helper Lite > Settings > MCP.');
  }
  return { port, token, configPath };
}

/** Constant-time string comparison via SHA-256 digest so length never leaks or throws. */
export function constantTimeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Computes a hex HMAC-SHA256 authentication proof for mutual challenge-response handshakes. */
export function computeHmacProof(token: string, context: string): string {
  return crypto.createHmac('sha256', token).update(context).digest('hex');
}
