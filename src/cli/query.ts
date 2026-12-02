import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { getProfile, Platform, platforms, type Profile } from '../config.js';
import { withBackend } from '../backend.js';
import { LmsError } from '../errors.js';
import { platformFor } from '../policy.js';
import { authRemediationHint, authStatus, startLogin } from '../auth/launch.js';
import { ask } from '../ask.js';
import { mcpConfig } from '../runtime.js';
import {
  getPlatform,
  platformDefinitions,
  platformDownloadTool,
  platformIds,
  platformSupportsCookieLogin,
} from '../platforms/registry.js';
import type { CliDownloadRequest, ReadCall } from '../platforms/types.js';
import { UNIVERSAL_QUERY_RESOURCES } from '../guide.js';
import {
  parseCourseArg,
  parseJsonObject,
  readStdinBounded,
  runWithOptionalAutoLogin,
  type CliContext,
} from './shared.js';

function resolveDownloadPlatform(p: Profile, request: CliDownloadRequest, explicit?: string): Platform {
  if (explicit) return Platform.parse(explicit);
  const configuredDownloaders = platforms(p).map(id => getPlatform(id)).filter(def => Boolean(def.download));
  const configuredMatches = configuredDownloaders.filter(def => def.download!.matchesCliInput?.(request));
  if (configuredMatches.length === 1) return configuredMatches[0]!.id as Platform;
  if (configuredMatches.length === 0 && configuredDownloaders.length === 1) return configuredDownloaders[0]!.id as Platform;
  const globalMatches = platformDefinitions.filter(def => def.download?.matchesCliInput?.(request));
  if (globalMatches.length === 1) return globalMatches[0]!.id as Platform;
  throw new LmsError('BAD_INPUT', `Cannot uniquely infer platform for download; pass --platform <${platformIds.join('|')}>.`);
}

export function registerQueryCommands(ctx: CliContext) {
  const { program, profileId, out } = ctx;

  program.command('tools')
    .description('Discover tools; pass --name to inspect its exact JSON schema')
    .option('--platform <name>')
    .option('--query <text>')
    .option('--name <tool>')
    .option('--include-writes', 'Include reviewed write tools and profile write policy status')
    .action(async o => out(await withBackend(profileId(), (b, p) => b.catalog(p, {
      platform: o.platform ? Platform.parse(o.platform) : undefined,
      query: o.query,
      name: o.name,
      includeWrites: Boolean(o.includeWrites),
    }))));

  const downloadPlatforms = platformDefinitions.filter(def => Boolean(platformDownloadTool(def.id))).map(def => def.id);
  program.command('download <idOrUrl>')
    .description(`Save one original file locally without replacing existing files (${downloadPlatforms.join(', ')})`)
    .option('--platform <name>', `${downloadPlatforms.join(' / ')}`)
    .option('--course <courseId>', 'Course ID (when required by the target platform)')
    .option('--source-file <name>', 'Pick one file by filename substring when a content item has several')
    .requiredOption('--directory <path>', 'Destination directory (relative paths are resolved against cwd on CLI)')
    .option('--filename <name>', 'Optional destination filename (no directory separators)')
    .option('--on-conflict <mode>', 'rename or error', 'rename')
    .option('--max-bytes <n>', 'Maximum download bytes (default 536870912, max 1073741824)')
    .option('--args <json>', 'Optional platform-specific extra download arguments', '{}')
    .action(async (idOrUrl, options) => {
      const p = await getProfile(profileId());
      const maxBytes = options.maxBytes !== undefined ? Number(options.maxBytes) : undefined;
      if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024 * 1024)) {
        throw new LmsError('BAD_INPUT', '--max-bytes must be an integer between 1 and 1073741824.');
      }
      const request: CliDownloadRequest = {
        target: idOrUrl,
        directory: resolve(options.directory),
        course: options.course,
        sourceFile: options.sourceFile,
        filename: options.filename,
        onConflict: options.onConflict,
        maxBytes,
        extraArgs: parseJsonObject(options.args),
      };
      const target = resolveDownloadPlatform(p, request, options.platform);
      const definition = getPlatform(target);
      if (!definition.download) {
        throw new LmsError('UNSUPPORTED_PLATFORM', `Original file downloads are not supported for ${target}.`);
      }
      if (!p[target]) throw new LmsError('NOT_CONFIGURED', `${target} is not configured in this profile.`);
      const args = definition.download.buildCliArgs(request);
      const status = await authStatus(p);
      const targetAuth = status.platforms.find(s => s.platform === target);
      if (!targetAuth?.authorized) {
        if (!platformSupportsCookieLogin(target)) {
          return out({ ok: false, error: { code: 'AUTH_REQUIRED', message: `Sign in to ${target} before downloading.`, hint: authRemediationHint(p.id, target) } });
        }
        return out({ ok: false, error: { code: 'AUTH_REQUIRED', message: 'Complete school login, then retry this download.' }, authorization: startLogin(p, target) });
      }
      const result = await withBackend(p.id, b => b.call(p, definition.download!.tool, args));
      if (result.error?.code === 'AUTH_REQUIRED') {
        if (!platformSupportsCookieLogin(target) || targetAuth.authKind === 'oauth') {
          return out({ ...result, hint: authRemediationHint(p.id, target) });
        }
        return out({ ...result, authorization: startLogin(p, target) });
      }
      out(result);
    });

  program.command('call <tool>')
    .description('Call an exact, reviewed upstream read tool')
    .option('--args <json>', 'Arguments matching the tool schema', '{}')
    .option('--fresh', 'Bypass the 60-second in-memory cache')
    .option('--auto-login', 'Open the sign-in window and retry automatically on AUTH_REQUIRED')
    .action(async (tool, o) => {
      const parsedArgs = parseJsonObject(o.args);
      const required = [platformFor(tool)];
      out(await withBackend(profileId(), (b, p) => runWithOptionalAutoLogin(
        p,
        Boolean(o.autoLogin),
        required,
        () => b.call(p, tool, parsedArgs, { fresh: Boolean(o.fresh) }),
        r => (r.error?.code === 'AUTH_REQUIRED' && r.platform ? [r.platform] : []),
      )));
    });

  program.command('batch')
    .description('Run 1-8 independent reviewed read calls in a single process (up to 3 concurrently)')
    .option('--calls <json>', 'JSON array of { "tool": "...", "args": {} } calls')
    .option('--file <path>', 'Read JSON array of calls from a local file')
    .option('--stdin', 'Read JSON array of calls from stdin')
    .option('--fresh', 'Bypass the 60-second in-memory cache')
    .option('--auto-login', 'Open the sign-in window and retry automatically on AUTH_REQUIRED')
    .action(async o => {
      const sources = [Boolean(o.calls), Boolean(o.file), Boolean(o.stdin)].filter(Boolean).length;
      if (sources !== 1) throw new LmsError('BAD_INPUT', 'Provide exactly one of --calls <json>, --file <path>, or --stdin.');
      const raw = o.calls ? String(o.calls) : o.file ? await readFile(resolve(o.file), 'utf8') : await readStdinBounded(256 * 1024, 'batch calls');
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { throw new LmsError('BAD_INPUT', 'Expected a JSON array of calls.'); }
      if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 8) {
        throw new LmsError('BAD_INPUT', 'Batch requires a JSON array of 1 to 8 calls.');
      }
      const calls: ReadCall[] = parsed.map(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item) || typeof (item as Record<string, unknown>).tool !== 'string') {
          throw new LmsError('BAD_INPUT', 'Each batch call must be an object with a string "tool" field.');
        }
        const entry = item as { tool: string; args?: unknown };
        if (entry.args !== undefined && (!entry.args || typeof entry.args !== 'object' || Array.isArray(entry.args))) {
          throw new LmsError('BAD_INPUT', 'Call "args" must be a JSON object when provided.');
        }
        return { tool: entry.tool, ...(entry.args ? { args: entry.args as Record<string, unknown> } : {}) };
      });
      out(await withBackend(profileId(), (b, p) => runWithOptionalAutoLogin(
        p,
        Boolean(o.autoLogin),
        platforms(p),
        () => b.batch(p, calls, Boolean(o.fresh)),
        res => [...new Set(res.results.filter(r => r.error?.code === 'AUTH_REQUIRED' && r.platform).map(r => r.platform!))],
      )));
    });

  async function runUniversalQuery(
    resource: string,
    o: { platform?: string; course?: string; args: string; fresh?: boolean; autoLogin?: boolean },
  ) {
    const extraArgs = parseJsonObject(o.args);
    out(await withBackend(profileId(), async (b, p) => {
      const targetPlatforms = o.platform ? [Platform.parse(o.platform)] : platforms(p);
      for (const pl of targetPlatforms) {
        if (!p[pl]) throw new LmsError('NOT_CONFIGURED', `${pl} is not configured in profile ${p.id}.`);
      }
      const calls: Array<{ platform: Platform; call: ReadCall }> = [];
      const unsupported: Array<{ platform: Platform; reason: string }> = [];
      for (const pl of targetPlatforms) {
        const def = getPlatform(pl);
        const tool = Object.hasOwn(def.aliases, resource) ? def.aliases[resource]! : undefined;
        if (!tool) {
          unsupported.push({ platform: pl, reason: `Platform "${pl}" does not declare alias "${resource}" (available: ${Object.keys(def.aliases).join(', ')}).` });
          continue;
        }
        const args = { ...extraArgs };
        if (o.course !== undefined) {
          args[def.courseArgument.name] = parseCourseArg(o.course, def.courseArgument.type, pl);
        }
        calls.push({ platform: pl, call: { tool, args } });
      }
      if (!calls.length) {
        return { ok: false, profile: p.id, resource, results: [], unsupported, error: { code: 'UNSUPPORTED_RESOURCE', message: `None of the selected platforms (${targetPlatforms.join(', ')}) support alias "${resource}".` } };
      }
      const executed = await runWithOptionalAutoLogin(
        p,
        Boolean(o.autoLogin),
        calls.map(c => c.platform),
        () => b.batch(p, calls.map(c => c.call), Boolean(o.fresh)),
        res => [...new Set(res.results.filter(r => r.error?.code === 'AUTH_REQUIRED' && r.platform).map(r => r.platform!))],
      );
      return {
        ok: executed.ok && unsupported.length === 0,
        partial: executed.partial || unsupported.length > 0,
        profile: p.id,
        resource,
        results: executed.results,
        ...(unsupported.length ? { unsupported } : {}),
      };
    }));
  }

  program.command('query <resource>')
    .description(`Cross-platform read across configured platforms (shortcuts: ${UNIVERSAL_QUERY_RESOURCES.join(', ')})`)
    .option('--platform <name>', `Limit to one platform (${platformIds.join(' / ')})`)
    .option('--course <id>', 'Optional course ID mapped automatically to each platform\'s course argument')
    .option('--args <json>', 'Additional upstream parameters', '{}')
    .option('--fresh', 'Bypass the 60-second in-memory cache')
    .option('--auto-login', 'Open the sign-in window and retry automatically on AUTH_REQUIRED')
    .action(async (resource, o) => runUniversalQuery(resource, o));

  for (const resource of UNIVERSAL_QUERY_RESOURCES) {
    program.command(resource, { hidden: true })
      .description(`Read ${resource} across all configured platforms supporting the "${resource}" alias`)
      .option('--platform <name>', `Limit to one platform (${platformIds.join(' / ')})`)
      .option('--course <id>', 'Optional course ID')
      .option('--args <json>', 'Additional upstream parameters', '{}')
      .option('--fresh', 'Bypass the 60-second in-memory cache')
      .option('--auto-login', 'Open the sign-in window and retry automatically on AUTH_REQUIRED')
      .action(async o => runUniversalQuery(resource, o));
  }

  for (const platform of platformIds) {
    const { aliases, courseArgument: course } = getPlatform(platform);
    program.command(`${platform} <resource>`)
      .description(`Read ${platform} resources. Aliases: ${Object.keys(aliases).join(', ')}`)
      .option('--course <id>')
      .option('--args <json>', 'Additional exact upstream parameters', '{}')
      .option('--fresh', 'Bypass the 60-second in-memory cache')
      .option('--auto-login', 'Open the sign-in window and retry automatically on AUTH_REQUIRED')
      .action(async (resource, o) => {
        const tool = Object.hasOwn(aliases, resource) ? aliases[resource]! : resource;
        if (platformFor(tool) !== platform) throw new LmsError('BAD_INPUT', 'Tool does not belong to this platform.');
        const args = parseJsonObject(o.args);
        if (o.course) args[course.name] = parseCourseArg(o.course, course.type, platform);
        out(await withBackend(profileId(), (b, p) => runWithOptionalAutoLogin(
          p,
          Boolean(o.autoLogin),
          [platform],
          () => b.call(p, tool, args, { fresh: Boolean(o.fresh) }),
          r => (r.error?.code === 'AUTH_REQUIRED' && r.platform ? [r.platform] : []),
        )));
      });
  }

  program.command('overview')
    .description('Bounded evidence for schedules/changes; includes announcements, not only API deadlines')
    .option('--days <n>', 'Look-ahead days', '14')
    .option('--fresh', 'Bypass the 60-second in-memory cache')
    .option('--auto-login', 'Open the sign-in window and retry automatically on AUTH_REQUIRED')
    .action(async o => out(await withBackend(profileId(), (b, p) => runWithOptionalAutoLogin(
      p,
      Boolean(o.autoLogin),
      platforms(p),
      () => b.overview(p, Number(o.days), Boolean(o.fresh)),
      res => [...new Set(res.results.filter(r => r.error?.code === 'AUTH_REQUIRED' && r.platform).map(r => r.platform!))],
    ))));

  program.command('check')
    .description('Live read-only identity/course-list checks; does not certify all features or open login windows')
    .option('--platform <name>', `${platformIds.join(' or ')}; defaults to configured platforms`)
    .action(async o => out(await withBackend(profileId(), (b, p) => b.check(p, o.platform ? Platform.parse(o.platform) : undefined))));

  program.command('ask <question>')
    .description('General natural-language query using your signed-in Codex CLI and the LMS MCP server')
    .option('--model <name>', 'Optional Codex model override')
    .action(async (question, o) => { process.stdout.write(await ask(await getProfile(profileId()), question, o.model)); });

  program.command('mcp')
    .description('Serve the general LMS capabilities over MCP stdio')
    .action(async () => { const { serve } = await import('../mcp.js'); await serve(); });

  program.command('mcp-config')
    .description('Print portable-install MCP configuration; does not modify any client settings')
    .action(() => out(mcpConfig()));
}
