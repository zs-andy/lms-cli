import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { atomicWrite, locked, stateHome } from './config.js';
import { LmsError } from './errors.js';
import { mcpConfig } from './runtime.js';
import { codexExecutable, connectCodex, type CodexRunner } from './codex.js';

export const SUPPORTED_CLIENTS = ['codex', 'claude', 'claude-desktop', 'cursor', 'mcp'] as const;
export type ClientTarget = typeof SUPPORTED_CLIENTS[number];

export function defaultClaudeCodeConfigPath(home = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  if (env.LMS_CLAUDE_CONFIG && isAbsolute(env.LMS_CLAUDE_CONFIG)) return env.LMS_CLAUDE_CONFIG;
  return join(home, '.claude.json');
}

export function defaultClaudeDesktopConfigPath(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.LMS_CLAUDE_DESKTOP_CONFIG && isAbsolute(env.LMS_CLAUDE_DESKTOP_CONFIG)) return env.LMS_CLAUDE_DESKTOP_CONFIG;
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Claude', 'claude_desktop_config.json');
}

export function defaultCursorConfigPath(home = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  if (env.LMS_CURSOR_CONFIG && isAbsolute(env.LMS_CURSOR_CONFIG)) return env.LMS_CURSOR_CONFIG;
  return join(home, '.cursor', 'mcp.json');
}

function hasBinaryOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  check: (path: string) => boolean = existsSync,
): boolean {
  const filenames = platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
  const rawPath = env.PATH ?? env.Path ?? '';
  return rawPath.split(delimiter).filter(dir => isAbsolute(dir)).some(dir => filenames.some(file => check(join(dir, file))));
}

/** Read-only detection of AI clients installed on this machine so `lms setup` can guide users seamlessly. */
export function detectInstalledClients(options: {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  hasFile?: (path: string) => boolean;
} = {}) {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const check = options.hasFile ?? existsSync;

  let codex = false;
  if (!options.hasFile && !options.home && !options.env) {
    try { codexExecutable(); codex = true; } catch { codex = false; }
  } else {
    codex = hasBinaryOnPath('codex', env, platform, check) || (platform === 'darwin' && (check('/Applications/Codex.app/Contents/Resources/codex') || check(join(home, 'Applications/Codex.app/Contents/Resources/codex'))));
  }
  const claude = Boolean(
    env.LMS_CLAUDE_CONFIG ||
    hasBinaryOnPath('claude', env, platform, check) ||
    check(defaultClaudeCodeConfigPath(home, env)) ||
    check(join(home, '.claude')),
  );
  const claudeDesktop = Boolean(
    env.LMS_CLAUDE_DESKTOP_CONFIG ||
    check(dirname(defaultClaudeDesktopConfigPath(home, platform, env))) ||
    (platform === 'darwin' && check('/Applications/Claude.app')),
  );
  const cursor = Boolean(
    env.LMS_CURSOR_CONFIG ||
    check(dirname(defaultCursorConfigPath(home, env))) ||
    (platform === 'darwin' && check('/Applications/Cursor.app')),
  );
  const detected: ClientTarget[] = [
    ...(codex ? ['codex' as const] : []),
    ...(claude ? ['claude' as const] : []),
    ...(cursor ? ['cursor' as const] : []),
    ...(claudeDesktop ? ['claude-desktop' as const] : []),
  ];
  return { codex, claude, 'claude-desktop': claudeDesktop, cursor, detected };
}

function stableEquals(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Safely merge `mcpServers.lms` into a JSON client config without altering unrelated keys or servers.
 * Refuses to overwrite invalid JSON or a conflicting non-matching `lms` entry unless `replace` is true.
 */
export async function upsertMcpJsonConfig(
  configPath: string,
  options: { replace?: boolean; serverName?: string } = {},
) {
  if (!isAbsolute(configPath)) {
    throw new LmsError('BAD_INPUT', 'Client MCP configuration path must be an absolute path.');
  }
  const serverName = options.serverName ?? 'lms';
  const generated = mcpConfig().mcpServers.lms;

  return locked(async () => {
    let root: Record<string, unknown> = {};
    let existed = false;
    try {
      const raw = await readFile(configPath, 'utf8');
      existed = true;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('root not object');
      }
      root = parsed as Record<string, unknown>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new LmsError(
          'CLIENT_CONFIG_INVALID',
          `Existing client config at ${configPath} is not valid JSON; it was not modified.`,
          'Fix the JSON syntax in that file or specify another path with --config.',
        );
      }
    }

    const existingServers = root.mcpServers;
    if (existingServers !== undefined && (!existingServers || typeof existingServers !== 'object' || Array.isArray(existingServers))) {
      throw new LmsError(
        'CLIENT_CONFIG_INVALID',
        `Existing "mcpServers" field in ${configPath} is not a JSON object; it was not modified.`,
      );
    }

    const servers: Record<string, unknown> = { ...((existingServers as Record<string, unknown> | undefined) ?? {}) };
    const previous = servers[serverName];
    if (previous !== undefined) {
      if (stableEquals(previous, generated)) {
        return { configPath, serverName, existed, updated: false, alreadyConfigured: true, entry: generated };
      }
      if (!options.replace) {
        throw new LmsError(
          'CLIENT_CONFIG_CONFLICT',
          `An existing "${serverName}" MCP entry in ${configPath} differs from the current lms-cli runtime.`,
          'Re-run with --replace-plugin to update this entry safely; other MCP servers and settings will be preserved.',
        );
      }
    }

    servers[serverName] = generated;
    root.mcpServers = servers;
    await mkdir(dirname(configPath), { recursive: true });
    await atomicWrite(configPath, `${JSON.stringify(root, null, 2)}\n`);
    return { configPath, serverName, existed, updated: true, alreadyConfigured: false, entry: generated };
  });
}

function resolveBundledClaudePluginDir(): string {
  const candidates = [
    fileURLToPath(new URL('../../plugins/lms-cli-claude/', import.meta.url)),
    fileURLToPath(new URL('../plugins/lms-cli-claude/', import.meta.url)),
  ];
  const found = candidates.find(existsSync);
  if (!found) throw new LmsError('CONNECTOR_UNAVAILABLE', 'Bundled Claude Code plugin files are missing from this installation.');
  return found;
}

/** Stage a managed copy of plugins/lms-cli-claude/ with absolute launcher MCP config under $LMS_HOME. */
async function stageClaudePlugin(): Promise<string> {
  return locked(async () => {
    const root = join(stateHome(), 'claude-integration');
    const marker = join(root, '.lms-managed');
    if (existsSync(root) && (!existsSync(marker) || await readFile(marker, 'utf8') !== 'lms-cli\n')) {
      throw new LmsError('INSTALL_CONFLICT', 'The Claude integration directory is not managed by lms-cli; nothing was overwritten.');
    }
    const source = resolveBundledClaudePluginDir();
    const stage = await mkdtemp(join(stateHome(), 'claude-stage-'));
    let staged = true;
    try {
      const pluginDir = join(stage, 'plugins', 'lms-cli-claude');
      await cp(source, pluginDir, { recursive: true });
      await atomicWrite(join(pluginDir, '.mcp.json'), `${JSON.stringify(mcpConfig(), null, 2)}\n`);
      await atomicWrite(join(stage, '.lms-managed'), 'lms-cli\n');
      const backup = `${root}.previous-${randomUUID()}`;
      if (existsSync(root)) await rename(root, backup);
      try {
        await rename(stage, root);
        staged = false;
      } catch (err) {
        if (existsSync(backup)) await rename(backup, root);
        throw err;
      }
      return join(root, 'plugins', 'lms-cli-claude');
    } finally {
      if (staged) await rm(stage, { recursive: true, force: true });
    }
  });
}

export async function connectClaude(options: { desktop?: boolean; configPath?: string; replacePlugin?: boolean } = {}) {
  const targetPath = options.configPath
    ? resolve(options.configPath)
    : options.desktop
      ? defaultClaudeDesktopConfigPath()
      : defaultClaudeCodeConfigPath();
  const pluginDir = options.desktop ? undefined : await stageClaudePlugin();
  const result = await upsertMcpJsonConfig(targetPath, { replace: options.replacePlugin });
  return {
    ok: true,
    client: options.desktop ? 'claude-desktop' as const : 'claude' as const,
    ...result,
    ...(pluginDir ? { pluginDir } : {}),
    note: options.desktop
      ? 'Updated Claude Desktop MCP config. Restart Claude Desktop to use lms tools; other MCP servers were preserved.'
      : 'Updated Claude Code MCP config and staged the local plugin directory. Start a new Claude Code session to use lms tools; other MCP servers were preserved.',
  };
}

export async function connectCursor(options: { configPath?: string; replacePlugin?: boolean } = {}) {
  const targetPath = options.configPath ? resolve(options.configPath) : defaultCursorConfigPath();
  const result = await upsertMcpJsonConfig(targetPath, { replace: options.replacePlugin });
  return {
    ok: true,
    client: 'cursor' as const,
    ...result,
    note: 'Updated Cursor MCP config. Refresh MCP servers in Cursor Settings or reopen Cursor to use lms tools; other MCP servers were preserved.',
  };
}

export async function connectGenericMcp(options: { out?: string; replacePlugin?: boolean } = {}) {
  if (options.out) {
    const result = await upsertMcpJsonConfig(resolve(options.out), { replace: options.replacePlugin });
    return {
      ok: true,
      client: 'mcp' as const,
      ...result,
      note: 'Merged standard MCP configuration into the target file; existing fields and servers were preserved.',
    };
  }
  return {
    ok: true,
    client: 'mcp' as const,
    config: mcpConfig(),
    note: 'Paste into Windsurf, Zed, OpenCode, VS Code, or any standard MCP host, or pass --out <path> to merge safely into a JSON file.',
  };
}

export async function connectClient(
  client: ClientTarget,
  options: { replacePlugin?: boolean; configPath?: string; runner?: CodexRunner } = {},
) {
  if (client === 'codex') return connectCodex({ replacePlugin: options.replacePlugin, runner: options.runner });
  if (client === 'claude') return connectClaude({ desktop: false, configPath: options.configPath, replacePlugin: options.replacePlugin });
  if (client === 'claude-desktop') return connectClaude({ desktop: true, configPath: options.configPath, replacePlugin: options.replacePlugin });
  if (client === 'cursor') return connectCursor({ configPath: options.configPath, replacePlugin: options.replacePlugin });
  return connectGenericMcp({ out: options.configPath, replacePlugin: options.replacePlugin });
}
