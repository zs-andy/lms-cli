import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Ajv, type ValidateFunction } from 'ajv';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { effectiveMaxUploadBytes, effectiveWriteMode, getProfile, platforms, type Platform, type Profile } from './config.js';
import { vault } from './vault.js';
import { assertWritePermitted, isAllowed, platformFor, tierPermitted, writeToolFor } from './policy.js';
import { LmsError, publicError } from './errors.js';
import { VERSION } from './version.js';
import { getPlatform, getWriteTool, isLocalFileTool, isPlatformEnvironment, isWriteTool, platformAuthModes, toolPlatform } from './platforms/registry.js';
import { planOverview } from './platforms/overview.js';
import type { ReadCall, WriteCategory, WriteMode, WriteTier } from './platforms/types.js';
import { extractSafeTarget, inspectLocalUploadFiles, recordAudit, type AuditedFile } from './audit.js';
import { tryRefreshStoredOAuth } from './auth/oauth.js';

export interface Connection {
  tools: Tool[];
  writeTools?: Tool[];
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
}
export type Connect = (p: Profile, platform: Platform) => Promise<Connection>;
const validate = new Ajv({ allErrors: true, strict: false, validateFormats: false });
const compiledValidators = new WeakMap<object, ValidateFunction>();
function validatorFor(schema: object): ValidateFunction {
  let checker = compiledValidators.get(schema);
  if (!checker) {
    checker = validate.compile({ ...schema, additionalProperties: false });
    compiledValidators.set(schema, checker);
  }
  return checker;
}
const workerPath = fileURLToPath(new URL('./worker.js', import.meta.url));

export const connectUpstream: Connect = async (p, platform) => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !isPlatformEnvironment(key)) env[key] = value;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  const transport = new StdioClientTransport({ command: process.execPath, args: [workerPath, platform, p.id], env, stderr: 'pipe' });
  const client = new Client({ name: 'lms-cli', version: VERSION });
  transport.stderr?.on('data', () => {}); // Upstream diagnostic bodies are intentionally not logged.
  try {
    await client.connect(transport, { timeout: 15_000 });
    const { tools } = await client.listTools();
    return {
      tools: tools.filter(t => isAllowed(t.name, platform)),
      writeTools: tools.filter(t => getWriteTool(t.name)?.platform === platform),
      call: (name, args) => client.callTool(
        { name, arguments: args },
        undefined,
        { timeout: isLocalFileTool(name) || isWriteTool(name) ? 360_000 : 45_000 },
      ) as Promise<CallToolResult>,
      close: () => client.close(),
    };
  } catch { await client.close().catch(() => {}); throw new LmsError('CONNECTOR_UNAVAILABLE', `${platform} connector did not start.`, 'Run lms doctor. Reinstall the package if its built files are missing.'); }
};

type Entry = { generation: string | null; connection: Promise<Connection> };
export interface ReadResult {
  ok: boolean; profile: string; platform: Platform | null; tool: string; origin: string; timezone: string;
  fetchedAt: string; cached: boolean; elapsedMs: number; coverage: string; data?: CallToolResult;
  error?: ReturnType<typeof publicError>;
}

export interface WriteResult {
  ok: boolean;
  dryRun: boolean;
  profile: string;
  platform: Platform | null;
  tool: string;
  tier?: WriteTier;
  category?: WriteCategory;
  reversible?: boolean;
  requiresConfirm?: boolean;
  writeMode?: WriteMode;
  origin: string;
  timezone: string;
  executedAt: string;
  elapsedMs: number;
  authorized?: boolean;
  auditId?: string;
  target?: Record<string, string | number | boolean>;
  files?: AuditedFile[];
  data?: CallToolResult;
  note?: string;
  error?: ReturnType<typeof publicError>;
}

function classifyDiagnosticError(platform: Platform, profileId: string, diagnostic: string): LmsError {
  if (/SESSION_EXPIRED|NOT_AUTHENTICATED|expired|redirected|credentials|AUTH_REQUIRED|\b401\b/i.test(diagnostic)) {
    return new LmsError('AUTH_REQUIRED', `${platform} requires authorization.`, `Run lms auth login --profile ${profileId} --platform ${platform}.`);
  }
  if (/WRITES_DISABLED/i.test(diagnostic)) {
    return new LmsError('WRITES_DISABLED', `Remote writes are disabled in the ${platform} worker.`, `Run lms profiles writes ${profileId} --mode draft --yes (or --mode standard --yes).`);
  }
  if (/ALREADY_SUBMITTED|already has a submission/i.test(diagnostic)) {
    return new LmsError('ALREADY_SUBMITTED', 'This assignment already has a submission; pass allow_resubmit: true (or --allow-resubmit) to overwrite.');
  }
  if (/CONFIRMATION_REQUIRED|confirm was not true/i.test(diagnostic)) {
    return new LmsError('CONFIRMATION_REQUIRED', 'Explicit confirmation is required before performing this write operation.');
  }
  if (/FORBIDDEN|\b403\b/i.test(diagnostic)) return new LmsError('FORBIDDEN', 'The platform denied access to this resource.');
  if (/NOT_FOUND|\b404\b/i.test(diagnostic)) return new LmsError('NOT_FOUND', 'The platform could not find this resource.');
  const downloadCode = diagnostic.match(/\b(DOWNLOAD_(?:INPUT|FILENAME|LIMIT|INVALID|INCOMPLETE|EXISTS))\b/)?.[1];
  if (downloadCode) {
    const messages: Record<string, string> = {
      DOWNLOAD_INPUT: 'Provide valid platform file identifiers and an absolute local directory.',
      DOWNLOAD_FILENAME: 'Use a shorter filename without directory separators.',
      DOWNLOAD_LIMIT: 'The file exceeds the configured download byte limit.',
      DOWNLOAD_INVALID: 'The response is not the requested file. No final file was saved.',
      DOWNLOAD_INCOMPLETE: 'The download was incomplete. No final file was saved; retry the request.',
      DOWNLOAD_EXISTS: 'A file with that name already exists. Existing files were preserved.',
    };
    return new LmsError(downloadCode, messages[downloadCode]!);
  }
  const uploadCode = diagnostic.match(/\b(UPLOAD_(?:INPUT|NOT_FOUND|LIMIT|FAILED|UNSUPPORTED))\b/)?.[1];
  if (uploadCode) {
    const messages: Record<string, string> = {
      UPLOAD_INPUT: 'Provide a valid absolute path to a non-empty regular local file.',
      UPLOAD_NOT_FOUND: 'The requested local file does not exist or could not be read.',
      UPLOAD_LIMIT: 'The file exceeds the configured upload byte limit.',
      UPLOAD_FAILED: 'The platform rejected or did not complete the file upload.',
      UPLOAD_UNSUPPORTED: 'This platform or credential mode does not support this upload operation.',
    };
    return new LmsError(uploadCode, messages[uploadCode]!);
  }
  return new LmsError('UPSTREAM_FAILED', 'The platform request failed. This is not an empty result.', 'Check scope and IDs; try a smaller request or reauthorize.');
}

export type OAuthRefresher = (p: Profile, platform: Platform, options?: { force?: boolean }) => Promise<boolean>;

export class Backend {
  private connections = new Map<string, Entry>();
  private cache = new Map<string, ReadResult>();
  private inFlight = new Map<string, Promise<ReadResult>>();
  private inFlightRefresh = new Map<string, Promise<boolean>>();
  private recentlyRefreshed = new Map<string, number>();
  constructor(
    private connect: Connect = connectUpstream,
    private generation: (p: Profile, s: Platform) => Promise<string | null> = (p, s) => vault.generation(p, s),
    private refreshOAuth: OAuthRefresher = (p, s, opts) => tryRefreshStoredOAuth(p, s, opts).then(r => r.refreshed),
  ) {}
  private async dedupRefreshOAuth(p: Profile, platform: Platform, generation: string, force: boolean): Promise<boolean> {
    const key = JSON.stringify([p.id, platform, generation]);
    const recent = this.recentlyRefreshed.get(key);
    if (recent && Date.now() - recent < 30_000) return true;
    const active = this.inFlightRefresh.get(key);
    if (active) return active;
    const task = (async () => {
      try {
        const ok = await this.refreshOAuth(p, platform, { force });
        if (ok) {
          this.recentlyRefreshed.set(key, Date.now());
          for (const [k, ts] of this.recentlyRefreshed) {
            if (Date.now() - ts >= 30_000) this.recentlyRefreshed.delete(k);
          }
        }
        return ok;
      } catch {
        return false;
      } finally {
        this.inFlightRefresh.delete(key);
      }
    })();
    this.inFlightRefresh.set(key, task);
    return task;
  }
  private async connection(p: Profile, platform: Platform) {
    if (!p[platform]) throw new LmsError('NOT_CONFIGURED', `${platform} is not configured in profile ${p.id}.`);
    const key = JSON.stringify([p.id, platform, p[platform], effectiveWriteMode(p, platform), effectiveMaxUploadBytes(p)]);
    const generation = await this.generation(p, platform);
    const old = this.connections.get(key);
    if (old?.generation === generation) return old.connection;
    // Publish the replacement promise before awaiting old-process shutdown. Concurrent
    // reads after a login must share one replacement, not race to start orphan workers.
    const connection = (async () => {
      if (old) await old.connection.then(c => c.close()).catch(() => {});
      return this.connect(p, platform);
    })();
    const entry = { generation, connection };
    this.connections.set(key, entry);
    connection.catch(() => { if (this.connections.get(key) === entry) this.connections.delete(key); });
    return connection;
  }
  async catalog(p: Profile, options: { platform?: Platform; query?: string; name?: string; includeWrites?: boolean } = {}) {
    if (options.name && isWriteTool(options.name)) {
      const { platform, tool: spec } = writeToolFor(options.name);
      const conn = await this.connection(p, platform);
      const pool = conn.writeTools ?? conn.tools;
      const upstream = pool.find(t => t.name === options.name);
      if (!upstream) throw new LmsError('TOOL_NOT_FOUND', 'Write tool unavailable in this connector version.');
      const mode = effectiveWriteMode(p, platform);
      return [{
        platform,
        name: upstream.name,
        description: upstream.description ?? spec.description,
        access: 'write' as const,
        tier: spec.tier,
        category: spec.category,
        reversible: spec.reversible,
        requiresConfirm: spec.requiresConfirm,
        permitted: tierPermitted(mode, spec.tier),
        profileWriteMode: mode,
        inputSchema: upstream.inputSchema,
      }];
    }
    const selected = options.name ? [platformFor(options.name)] : options.platform ? [options.platform] : platforms(p);
    const results = await Promise.all(selected.map(async s => {
      const conn = await this.connection(p, s);
      const read = conn.tools.filter(tool => isAllowed(tool.name, s));
      const write = options.includeWrites
        ? (conn.writeTools ?? conn.tools).filter(tool => getWriteTool(tool.name)?.platform === s)
        : [];
      return { platform: s, read, write };
    }));
    const readEntries = results.flatMap(({ platform, read }) =>
      read
        .filter(t => (!options.name || t.name === options.name) && (!options.query || `${t.name} ${t.description}`.toLowerCase().includes(options.query.toLowerCase())))
        .map(t => ({ platform, name: t.name, description: t.description, ...(options.name ? { inputSchema: t.inputSchema } : {}) })),
    );
    const writeEntries = options.includeWrites && !options.name
      ? results.flatMap(({ platform, write }) => {
        const mode = effectiveWriteMode(p, platform);
        return write
          .filter(t => !options.query || `${t.name} ${t.description}`.toLowerCase().includes(options.query.toLowerCase()))
          .map(t => {
            const spec = getWriteTool(t.name)!.tool;
            return {
              platform,
              name: t.name,
              description: t.description ?? spec.description,
              access: 'write' as const,
              tier: spec.tier,
              category: spec.category,
              reversible: spec.reversible,
              requiresConfirm: spec.requiresConfirm,
              permitted: tierPermitted(mode, spec.tier),
              profileWriteMode: mode,
            };
          });
      })
      : [];
    const found = [...readEntries, ...writeEntries];
    if (options.name && !found.length) throw new LmsError('TOOL_NOT_FOUND', 'Tool unavailable in this connector version.');
    return found;
  }
  async call(p: Profile, name: string, args: Record<string, unknown> = {}, options: { fresh?: boolean } = {}): Promise<ReadResult> {
    return this.executeCall(p, name, args, options, true);
  }
  private async executeCall(
    p: Profile,
    name: string,
    args: Record<string, unknown>,
    options: { fresh?: boolean },
    allowOAuthRefresh: boolean,
  ): Promise<ReadResult> {
    const platform = platformFor(name); const started = Date.now();
    const origin = p[platform] ?? '';
    const base = { ok: false, profile: p.id, platform, tool: name, origin, timezone: p.timezone, fetchedAt: new Date().toISOString(), cached: false, elapsedMs: 0, coverage: 'Bounded upstream response, not a complete account export. Check pagination, truncation and per-course failures in data.' };
    try {
      const client = await this.connection(p, platform); const tool = client.tools.find(t => t.name === name);
      if (!tool) throw new LmsError('TOOL_NOT_FOUND', 'Tool unavailable.');
      const checker = validatorFor(tool.inputSchema);
      if (!checker(args)) throw new LmsError('BAD_INPUT', checker.errors?.map(e => `${e.instancePath || '/'} ${e.message}`).join('; ') ?? 'Invalid arguments', `Use lms tools --name ${name} for its schema.`);
      const generation = await this.generation(p, platform);
      if (!generation) throw new LmsError('AUTH_REQUIRED', `Sign in to ${platform}.`, `Run lms auth login --profile ${p.id} --platform ${platform}.`);
      const key = createHash('sha256').update(JSON.stringify([p, generation, name, args])).digest('hex');
      const cacheable = !isLocalFileTool(name);
      const cached = cacheable ? this.cache.get(key) : undefined;
      if (!options.fresh && cached && Date.now() - Date.parse(cached.fetchedAt) < 60_000) return { ...cached, cached: true, elapsedMs: Date.now() - started };
      const running = cacheable ? this.inFlight.get(key) : undefined; if (running) return running;
      const read = (async () => {
        let data: CallToolResult;
        try { data = await client.call(name, args); }
        catch { throw new LmsError('UPSTREAM_TIMEOUT_OR_PROTOCOL', 'The connector timed out or returned an invalid response.', 'Retry a narrower query. No empty-success result or stale fallback was substituted.'); }
        if (data.isError) {
          const diagnostic = data.content.filter(c => c.type === 'text').map(c => c.text).join(' ');
          const classified = classifyDiagnosticError(platform, p.id, diagnostic);
          if (classified.code === 'AUTH_REQUIRED' && allowOAuthRefresh && platformAuthModes(platform).includes('oauth')) {
            const refreshed = await this.dedupRefreshOAuth(p, platform, generation, true);
            if (refreshed) return this.executeCall(p, name, args, { fresh: true }, false);
          }
          throw classified;
        }
        if (await this.generation(p, platform) !== generation) throw new LmsError('SESSION_CHANGED', 'Authorization changed during the request; retry with the new session.');
        const result: ReadResult = { ...base, ok: true, fetchedAt: new Date().toISOString(), elapsedMs: Date.now() - started, data };
        // Memory-only response caching; never persist raw course data or auth errors in logs.
        if (cacheable && Buffer.byteLength(JSON.stringify(data)) <= 1_000_000) {
          this.cache.set(key, result); if (this.cache.size > 80) this.cache.delete(this.cache.keys().next().value!);
        }
        return result;
      })();
      if (cacheable) this.inFlight.set(key, read);
      try { return await read; } finally { if (cacheable) this.inFlight.delete(key); }
    } catch (e) { return { ...base, elapsedMs: Date.now() - started, error: publicError(e) }; }
  }

  /** Execute or dry-run a reviewed remote write tool under profile policy, confirmation, and audit controls. */
  async write(
    p: Profile,
    name: string,
    args: Record<string, unknown> = {},
    options: { dryRun?: boolean; confirm?: boolean } = {},
  ): Promise<WriteResult> {
    const started = Date.now();
    const dryRun = Boolean(options.dryRun);
    const confirmed = options.confirm === true || args.confirm === true;
    const registered = getWriteTool(name);
    const base: WriteResult = {
      ok: false,
      dryRun,
      profile: p.id,
      platform: registered?.platform ?? null,
      tool: name,
      ...(registered ? {
        tier: registered.tool.tier,
        category: registered.tool.category,
        reversible: registered.tool.reversible,
        requiresConfirm: registered.tool.requiresConfirm,
      } : {}),
      origin: registered ? (p[registered.platform] ?? '') : '',
      timezone: p.timezone,
      executedAt: new Date().toISOString(),
      elapsedMs: 0,
    };

    let files: AuditedFile[] = [];
    const target = extractSafeTarget(args);

    try {
      const { platform, tool: spec, mode } = assertWritePermitted(p, name);
      base.writeMode = mode;
      let client = await this.connection(p, platform);
      const upstreamTool = (client.writeTools ?? client.tools).find(t => t.name === name);
      if (!upstreamTool) throw new LmsError('TOOL_NOT_FOUND', 'Write tool unavailable in this connector version.');

      const properties = (upstreamTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      const normalizedArgs: Record<string, unknown> = { ...args };
      if ('confirm' in properties && normalizedArgs.confirm === undefined) {
        normalizedArgs.confirm = dryRun ? true : confirmed;
      }

      const checker = validatorFor(upstreamTool.inputSchema);
      if (!checker(normalizedArgs)) {
        throw new LmsError(
          'BAD_INPUT',
          checker.errors?.map(e => `${e.instancePath || '/'} ${e.message}`).join('; ') ?? 'Invalid arguments',
          `Use lms tools --name ${name} for its schema.`,
        );
      }

      files = await inspectLocalUploadFiles(normalizedArgs, effectiveMaxUploadBytes(p));
      let generation = await this.generation(p, platform);

      if (dryRun) {
        const audit = await recordAudit({
          profile: p.id,
          platform,
          tool: name,
          tier: spec.tier,
          category: spec.category,
          origin: base.origin,
          dryRun: true,
          confirmed,
          ok: true,
          elapsedMs: Date.now() - started,
          target,
          ...(files.length ? { files } : {}),
        });
        return {
          ...base,
          ok: true,
          executedAt: new Date().toISOString(),
          elapsedMs: Date.now() - started,
          authorized: Boolean(generation),
          auditId: audit.id,
          target,
          ...(files.length ? { files } : {}),
          note: spec.requiresConfirm
            ? 'Dry-run validated locally. No remote changes were made. Pass --confirm (CLI) or confirm: true (MCP) after explicit user confirmation to execute.'
            : 'Dry-run validated locally. No remote changes were made.',
        };
      }

      if (spec.requiresConfirm && !confirmed) {
        await recordAudit({
          profile: p.id,
          platform,
          tool: name,
          tier: spec.tier,
          category: spec.category,
          origin: base.origin,
          dryRun: false,
          confirmed: false,
          ok: false,
          elapsedMs: Date.now() - started,
          target,
          ...(files.length ? { files } : {}),
          errorCode: 'CONFIRMATION_REQUIRED',
        });
        throw new LmsError(
          'CONFIRMATION_REQUIRED',
          `Write tool "${name}" (${spec.tier}) requires explicit confirmation.`,
          'Run with dry_run first to review the target and file SHA-256, then pass --confirm (CLI) or confirm: true (MCP) only after explicit user confirmation.',
        );
      }

      if (!generation) {
        throw new LmsError('AUTH_REQUIRED', `Sign in to ${platform}.`, `Run lms auth login --profile ${p.id} --platform ${platform}.`);
      }

      // Proactively refresh near-expiry OAuth tokens before live mutations so we never
      // need to replay a non-idempotent write after a 401.
      if (platformAuthModes(platform).includes('oauth')) {
        const refreshed = await this.dedupRefreshOAuth(p, platform, generation, false);
        if (refreshed) {
          client = await this.connection(p, platform);
          generation = await this.generation(p, platform);
          if (!generation) {
            throw new LmsError('AUTH_REQUIRED', `Sign in to ${platform}.`, `Run lms auth login --profile ${p.id} --platform ${platform}.`);
          }
        }
      }

      let data: CallToolResult;
      try {
        data = await client.call(name, normalizedArgs);
      } catch {
        throw new LmsError('UPSTREAM_TIMEOUT_OR_PROTOCOL', 'The connector timed out or returned an invalid response during the write operation.', 'Verify remote state on the LMS before retrying to avoid duplicate submissions.');
      }

      if (await this.generation(p, platform) !== generation) {
        throw new LmsError('SESSION_CHANGED', 'Authorization changed during the write request; verify remote state before retrying.');
      }
      if (data.isError) {
        const diagnostic = data.content.filter(c => c.type === 'text').map(c => c.text).join(' ');
        throw classifyDiagnosticError(platform, p.id, diagnostic);
      }

      const audit = await recordAudit({
        profile: p.id,
        platform,
        tool: name,
        tier: spec.tier,
        category: spec.category,
        origin: base.origin,
        dryRun: false,
        confirmed,
        ok: true,
        elapsedMs: Date.now() - started,
        target,
        ...(files.length ? { files } : {}),
      });
      // Invalidate read cache for this profile/platform after a successful write.
      this.cache.clear();
      return {
        ...base,
        ok: true,
        executedAt: new Date().toISOString(),
        elapsedMs: Date.now() - started,
        authorized: true,
        auditId: audit.id,
        target,
        ...(files.length ? { files } : {}),
        data,
      };
    } catch (e) {
      const err = publicError(e);
      if (registered && err.code !== 'CONFIRMATION_REQUIRED') {
        await recordAudit({
          profile: p.id,
          platform: registered.platform,
          tool: name,
          tier: registered.tool.tier,
          category: registered.tool.category,
          origin: base.origin,
          dryRun,
          confirmed,
          ok: false,
          elapsedMs: Date.now() - started,
          target,
          ...(files.length ? { files } : {}),
          errorCode: err.code,
        }).catch(() => {});
      }
      return {
        ...base,
        elapsedMs: Date.now() - started,
        target,
        ...(files.length ? { files } : {}),
        error: err,
      };
    }
  }

  async batch(p: Profile, calls: ReadCall[], fresh = false) {
    if (!calls.length || calls.length > 8) throw new LmsError('BAD_INPUT', 'Batch must contain 1–8 calls.');
    return this.readMany(p, calls, fresh);
  }
  private async readMany(p: Profile, calls: ReadCall[], fresh: boolean) {
    const results: ReadResult[] = new Array(calls.length); let index = 0;
    await Promise.all(Array.from({ length: Math.min(3, calls.length) }, async () => {
      while (index < calls.length) { const i = index++; const c = calls[i]!;
        try { results[i] = await this.call(p, c.tool, c.args ?? {}, { fresh }); }
        catch (e) { results[i] = { ok: false, profile: p.id, platform: toolPlatform(c.tool) ?? null, tool: c.tool, origin: '', timezone: p.timezone, fetchedAt: new Date().toISOString(), cached: false, elapsedMs: 0, coverage: 'Not read', error: publicError(e) }; }
      }
    }));
    return { ok: results.every(r => r.ok), partial: results.some(r => !r.ok), results };
  }
  async overview(p: Profile, days = 14, fresh = false) {
    if (!Number.isInteger(days) || days < 1 || days > 90) throw new LmsError('BAD_INPUT', 'days must be between 1 and 90.');
    const plan = planOverview(platforms(p).map(getPlatform), days);
    const result = await this.readMany(p, plan.calls, fresh);
    return { ...result, ok: result.ok && !plan.unsupportedPlatforms.length, partial: result.partial || !!plan.unsupportedPlatforms.length, scope: plan.scope, unsupportedPlatforms: plan.unsupportedPlatforms, note: 'Fast evidence collection, not a generated timetable. Announcements can override API due dates. Follow relevant links, verify applicability, and report coverage gaps.' };
  }
  async check(p: Profile, platform?: Platform) {
    const selected = platform ? [platform] : platforms(p);
    if (selected.some(s => !p[s])) throw new LmsError('NOT_CONFIGURED', 'That platform is not configured for this profile.');
    const checks = selected.flatMap(s => { const { probes } = getPlatform(s); return [probes.identity, probes.courses]; });
    const result = await this.readMany(p, checks, true);
    return { ok: result.ok, partial: result.partial, profile: p.id, label: p.label, timezone: p.timezone,
      checks: result.results.map(({ tool, origin, ok, fetchedAt, error }) => ({ platform: platformFor(tool), tool, origin, ok, fetchedAt, ...(error ? { error } : {}) })),
      limitations: Object.fromEntries(selected.map(s => [s, getPlatform(s).limitations])),
      note: 'Live identity and course-list probes only; no private response bodies are included. Success does not verify announcements, assignments, grades, files, all courses or other schools. See platform limitations.' };
  }
  async close() { await Promise.all([...this.connections.values()].map(e => e.connection.then(c => c.close()).catch(() => {}))); this.connections.clear(); this.cache.clear(); }
}
export async function withBackend<T>(id: string | undefined, fn: (backend: Backend, profile: Profile) => Promise<T>) {
  const b = new Backend(); try { return await fn(b, await getProfile(id)); } finally { await b.close(); }
}
