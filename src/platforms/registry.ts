import { canvas } from './canvas/index.js';
import { blackboard } from './blackboard/index.js';
import { moodle } from './moodle/index.js';
import type { AuthMode, PlatformDefinition, WriteToolDefinition } from './types.js';
import { LmsError } from '../errors.js';

// The single registration point. Import metadata only; runtimes are lazy worker imports.
export const platformDefinitions = [canvas, blackboard, moodle] as const;
export type PlatformId = typeof platformDefinitions[number]['id'];
export const platformIds = platformDefinitions.map(p => p.id) as [PlatformId, ...PlatformId[]];

export interface RegisteredWriteTool {
  platform: PlatformDefinition;
  tool: WriteToolDefinition;
}

const RESERVED_DOWNLOAD_FIELDS = new Set(['profile', 'platform', 'directory', 'filename', 'on_conflict', 'max_bytes', 'args']);

/** Fail closed on mistakes in a contribution instead of silently routing to the wrong MCP. */
export function createRegistry(definitions: readonly PlatformDefinition[]) {
  const byId = new Map<string, PlatformDefinition>();
  const byTool = new Map<string, PlatformDefinition>();
  const byWriteTool = new Map<string, RegisteredWriteTool>();
  const seenDownloadFields = new Map<string, string>();
  const reserved = new Set([
    'all', 'id', 'label', 'timezone', 'preset', 'profile', 'json', 'compact', 'help', 'version',
    'init', 'presets', 'profiles', 'auth', 'tools', 'download', 'call', 'batch', 'query', 'overview',
    'courses', 'announcements', 'assignments', 'grades', 'calendar', 'todo', 'files',
    'check', 'status', 'guide', 'capabilities', 'ask', 'mcp', 'mcp-config', 'items', 'doctor',
    'setup', 'connect', 'update', 'schools', 'school', 'platform', 'offline', 'manual',
    'writes', 'write', 'upload', 'submit', 'reply', 'audit', 'oauth', 'detect',
    'constructor', 'prototype', '__proto__',
  ]);
  for (const definition of definitions) {
    const fail = (reason: string): never => { throw new Error(`Invalid platform ${definition.id}: ${reason}`); };
    if (!/^[a-z][a-z0-9]*$/.test(definition.id) || reserved.has(definition.id) || byId.has(definition.id)) fail('invalid, reserved or duplicate ID');
    if (!definition.label.trim() || !definition.limitations.trim()) fail('label and limitations are required');
    if (!definition.environmentPrefixes.length || definition.environmentPrefixes.some(prefix => !/^[A-Z][A-Z0-9_]*_$/.test(prefix) || /^(LMS_|NODE_|ELECTRON_)/.test(prefix))) fail('declare only upstream environment namespaces');
    if (definition.authModes !== undefined) {
      if (!definition.authModes.length || new Set(definition.authModes).size !== definition.authModes.length || definition.authModes.some(m => m !== 'cookie' && m !== 'token' && m !== 'oauth')) {
        fail('authModes must contain unique supported modes ("cookie", "token", or "oauth")');
      }
    }
    const effectiveModes: readonly AuthMode[] = definition.authModes ?? ['cookie'];
    const supportsCookie = effectiveModes.includes('cookie');
    const supportsOAuth = effectiveModes.includes('oauth');
    if (supportsOAuth && !definition.oauth) fail('authModes includes "oauth" but oauth capability is missing');
    if (definition.oauth) {
      if (!supportsOAuth) fail('oauth capability declared without "oauth" in authModes');
      if (!definition.oauth.defaultScopes.length || definition.oauth.defaultScopes.some(s => !s.trim())) {
        fail('oauth.defaultScopes must contain at least one non-empty scope');
      }
      if (definition.oauth.callbackPath && (!definition.oauth.callbackPath.startsWith('/') || definition.oauth.callbackPath.startsWith('//'))) {
        fail('oauth.callbackPath must be a clean relative path');
      }
      const sample = (() => {
        try { return definition.oauth.resolveEndpoints('https://example.edu'); }
        catch { return fail('oauth.resolveEndpoints threw for a sample origin'); }
      })();
      for (const endpoint of [sample.authorizationEndpoint, sample.tokenEndpoint, ...(sample.revocationEndpoint ? [sample.revocationEndpoint] : [])]) {
        try {
          const u = new URL(endpoint);
          if (u.protocol !== 'https:' || u.username || u.password) throw new Error();
        } catch { fail(`oauth endpoint must be an HTTPS URL without credentials: ${endpoint}`); }
      }
    }
    if (supportsCookie && !definition.login) fail('authModes includes "cookie" but login cookie policy is missing');
    if (definition.login) {
      if (definition.login.cookieNames.global || definition.login.cookieNames.sticky || !definition.login.sessionCookieNames.length || definition.login.sessionCookieNames.some(name => !definition.login!.cookieNames.test(name))) fail('invalid cookie policy');
      if (definition.login.sessionCookiePattern) {
        if (definition.login.sessionCookiePattern.global || definition.login.sessionCookiePattern.sticky || definition.login.sessionCookieNames.some(name => !definition.login!.sessionCookiePattern!.test(name))) {
          fail('invalid sessionCookiePattern');
        }
      }
      if (!definition.login.probePath.startsWith('/') || definition.login.probePath.startsWith('//')) fail('probePath must be a relative API path');
    }
    if (!definition.readTools.length) fail('at least one reviewed read tool is required');
    for (const name of [...definition.readTools, ...(definition.localFileTools ?? [])]) {
      if (!/^[a-z][a-z0-9_]*$/.test(name) || byTool.has(name) || byWriteTool.has(name)) fail(`invalid or duplicate tool ${name}`);
      byTool.set(name, definition);
    }
    if (definition.download) {
      if (!definition.localFileTools?.includes(definition.download.tool) || !definition.download.note.trim()) {
        fail(`download capability must reference a declared localFileTool: ${definition.download.tool}`);
      }
      if (typeof definition.download.buildCliArgs !== 'function' || typeof definition.download.buildMcpArgs !== 'function') {
        fail('download capability must provide buildCliArgs and buildMcpArgs');
      }
      for (const field of Object.keys(definition.download.mcpFields ?? {})) {
        if (RESERVED_DOWNLOAD_FIELDS.has(field) || seenDownloadFields.has(field)) {
          fail(`download mcpFields key "${field}" is reserved or already claimed by ${seenDownloadFields.get(field)}`);
        }
        seenDownloadFields.set(field, definition.id);
      }
    }
    for (const write of definition.writeTools ?? []) {
      if (!/^[a-z][a-z0-9_]*$/.test(write.name) || byTool.has(write.name) || byWriteTool.has(write.name)) {
        fail(`invalid or duplicate write tool ${write.name}`);
      }
      if (!write.description.trim()) fail(`write tool ${write.name} requires a description`);
      if ((write.tier === 'submit' || write.tier === 'communicate') && !write.requiresConfirm) {
        fail(`write tool ${write.name} (${write.tier}) must set requiresConfirm: true`);
      }
      byWriteTool.set(write.name, { platform: definition, tool: write });
    }
    if (definition.writeActions && !(definition.writeTools?.length)) {
      fail('writeActions requires at least one declared writeTool');
    }
    if (definition.discovery?.mode === 'online-directory' && typeof definition.discovery.searchOnline !== 'function') {
      fail('online-directory discovery requires a searchOnline function');
    }
    for (const probe of definition.detect?.probes ?? []) {
      if (!probe.path.startsWith('/') || probe.path.startsWith('//') || typeof probe.match !== 'function') {
        fail(`invalid detect probe path: ${probe.path}`);
      }
    }
    for (const name of [...Object.values(definition.aliases), definition.probes.identity.tool, definition.probes.courses.tool]) {
      if (!definition.readTools.includes(name)) fail(`alias/probe references an unreviewed tool: ${name}`);
    }
    byId.set(definition.id, definition);
  }
  return { byId, byTool, byWriteTool };
}

const registry = createRegistry(platformDefinitions);

export function getPlatform(id: string): PlatformDefinition {
  const definition = registry.byId.get(id);
  if (!definition) throw new LmsError('UNSUPPORTED_PLATFORM', 'Unknown platform. Only built-in reviewed integrations are available.');
  return definition;
}

/** Exact owner of a reviewed read or local-file tool. Never returns an owner for write tools. */
export function toolPlatform(name: string): PlatformId | undefined {
  return registry.byTool.get(name)?.id as PlatformId | undefined;
}

export function isLocalFileTool(name: string): boolean {
  return registry.byTool.get(name)?.localFileTools?.includes(name) ?? false;
}

/** Exact registration for a reviewed remote write tool. */
export function getWriteTool(name: string): { platform: PlatformId; tool: WriteToolDefinition } | undefined {
  const entry = registry.byWriteTool.get(name);
  if (!entry) return undefined;
  return { platform: entry.platform.id as PlatformId, tool: entry.tool };
}

export function isWriteTool(name: string): boolean {
  return registry.byWriteTool.has(name);
}

export function platformAuthModes(id: string): readonly AuthMode[] {
  return getPlatform(id).authModes ?? ['cookie'];
}

export function platformSupportsCookieLogin(id: string): boolean {
  const def = getPlatform(id);
  return platformAuthModes(id).includes('cookie') && Boolean(def.login);
}

export function platformSupportsSubpath(id: string): boolean {
  return Boolean(getPlatform(id).supportsSubpath);
}

export function platformDownloadTool(id: string): string | undefined {
  const def = getPlatform(id);
  return def.download?.tool ?? def.localFileTools?.[0];
}

export function isPlatformEnvironment(key: string): boolean {
  return platformDefinitions.some(p => p.environmentPrefixes.some(prefix => key.startsWith(prefix)));
}
