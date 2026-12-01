import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { join, posix, resolve, parse } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import lockfile from 'proper-lockfile';
import * as tar from 'tar';
import { atomicWrite, stateHome } from './config.js';
import { LmsError } from './errors.js';
import { installManager, managedRoot, PACKAGE_MANAGER_UPGRADE_COMMANDS, upgradeGuidance } from './runtime.js';
import { parseVersion, RELEASES_URL, TRUSTED_RELEASE_HOSTS, type UpdateInfo } from './updates.js';

export const INSTALL_MARKER = 'lms-cli-managed-v1\n';
export function safeTag(value: string) { return /^v\d+\.\d+\.\d+$/.test(value) && Boolean(parseVersion(value)); }

export async function installationRoot(root = managedRoot()) {
  const manager = installManager();
  if (manager) {
    throw new LmsError('PACKAGE_MANAGER_INSTALL', upgradeGuidance(manager), PACKAGE_MANAGER_UPGRADE_COMMANDS[manager]);
  }
  if (!root || resolve(root) === parse(resolve(root)).root || resolve(root) === homedir()) throw new LmsError('UNMANAGED_INSTALL', 'This installation is not a managed standalone CLI and cannot be auto-overwritten safely.', `Install the standalone CLI via README instructions or download from ${RELEASES_URL}; school data is preserved.`);
  try { if (await readFile(join(root, '.lms-install'), 'utf8') !== INSTALL_MARKER) throw new Error(); }
  catch { throw new LmsError('INSTALL_CONFLICT', 'Installation directory marker is missing or mismatched; no files were overwritten.'); }
  return root;
}

export function expectedChecksum(text: string, filename: string) {
  const found = text.split(/\r?\n/).flatMap(line => {
    const m = /^([a-fA-F0-9]{64}) [ *](.+)$/.exec(line);
    return m && m[2] === filename ? [m[1]!.toLowerCase()] : [];
  });
  if (found.length !== 1) throw new LmsError('CHECKSUM_INVALID', 'Release checksum is missing or duplicated; upgrade aborted.');
  return found[0]!;
}

export function safeArchiveEntry(path: string, type: string, linkpath = '') {
  const safe = (value: string) => !/[\\:\x00-\x1f]/.test(value) && !value.startsWith('/') && !value.split('/').includes('..');
  if (!safe(path) || !['app', 'runtime', 'launchers', 'bundle.json'].includes(path.split('/')[0]!)) return false;
  if (['File', 'Directory', 'OldFile', 'ContiguousFile'].includes(type)) return true;
  if (type !== 'SymbolicLink' && type !== 'Link') return false;
  if (!linkpath || linkpath.startsWith('/') || linkpath.includes('\\') || /^[A-Za-z]:/.test(linkpath)) return false;
  const target = posix.normalize(type === 'SymbolicLink' ? posix.join(posix.dirname(path), linkpath) : linkpath);
  return safe(target) && ['app', 'runtime', 'launchers'].includes(target.split('/')[0]!);
}

/**
 * Downloads are resumable. An attempt fails when no bytes arrive for stallMs or when the shared totalMs budget runs out
 * (a fixed 180 s used to abort every large archive on slow links). A network reset, a stall or a 5xx answer is retried up
 * to `attempts` times, continuing from the bytes already on disk with a Range request; if the server ignores or rejects
 * the range the file is restarted from scratch. The SHA-256 of the complete file is still returned for verification.
 */
export const DOWNLOAD_LIMITS: { stallMs: number; totalMs: number; attempts?: number; retryDelayMs?: number } = { stallMs: 60_000, totalMs: 30 * 60_000, attempts: 5, retryDelayMs: 3000 };
const MANUAL_DOWNLOAD_HINT = `You can also download the archive manually from the release page, verify SHA256SUMS.txt, and install offline: ${RELEASES_URL}`;

/** A failure worth another attempt: network reset, stall, server error or a short body. Everything else is final. */
class RetryableDownload extends Error { constructor(readonly kind: 'stalled' | 'network', message: string) { super(message); } }

async function hashExisting(file: string, hash: ReturnType<typeof createHash>) {
  await pipeline(createReadStream(file), async function* (chunks: AsyncIterable<Buffer>) { for await (const chunk of chunks) hash.update(chunk); });
}

function tooLong(limits: typeof DOWNLOAD_LIMITS) {
  return new LmsError('UPDATE_DOWNLOAD_FAILED', `Update download exceeded ${Math.round(limits.totalMs / 60_000)} minutes without finishing. Current version remains unchanged; retry on a faster connection.`, MANUAL_DOWNLOAD_HINT);
}

async function attemptDownload(start: URL, file: string, maxBytes: number, limits: typeof DOWNLOAD_LIMITS, budgetMs: number, first: boolean): Promise<string> {
  // The first attempt must create the file; later attempts continue whatever the previous attempt left behind.
  let existing = first ? undefined : (await stat(file).catch(() => undefined))?.size;
  const controller = new AbortController();
  let reason: 'stalled' | 'too-long' | undefined;
  const total = setTimeout(() => { reason ??= 'too-long'; controller.abort(); }, budgetMs);
  let stall: NodeJS.Timeout | undefined;
  const progress = () => { clearTimeout(stall); stall = setTimeout(() => { reason ??= 'stalled'; controller.abort(); }, limits.stallMs); };
  progress();
  try {
    let hash = createHash('sha256');
    if (existing) await hashExisting(file, hash);
    let target = start;
    for (let n = 0; n < 5; n++) {
      if (target.protocol !== 'https:' || target.username || target.password || target.port || !TRUSTED_RELEASE_HOSTS.includes(target.hostname)) throw new LmsError('UPDATE_URL_INVALID', 'Download redirect points outside trusted GitHub release hosts.');
      const headers: Record<string, string> = { 'User-Agent': 'lms-cli-updater' };
      if (existing) headers.Range = `bytes=${existing}-`;
      const res = await fetch(target, { redirect: 'manual', signal: controller.signal, headers });
      progress();
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get('location'); await res.body?.cancel();
        if (!location) throw new Error('Missing redirect'); target = new URL(location, target); continue;
      }
      let flags = first ? 'wx' : existing === undefined ? 'wx' : 'a';
      let expected: number | undefined;
      if (res.status === 206 && existing) {
        const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(res.headers.get('content-range') ?? '');
        if (!range || Number(range[1]) !== existing) { await res.body?.cancel(); await rm(file, { force: true }); throw new RetryableDownload('network', 'Unexpected Content-Range'); }
        expected = range[3] === '*' ? undefined : Number(range[3]);
        if (expected !== undefined && expected > maxBytes) { await res.body?.cancel(); throw new LmsError('UPDATE_DOWNLOAD_FAILED', 'Update download failed or exceeded size limit; current version remains unchanged.'); }
      } else if (res.status === 416 && existing) {
        await res.body?.cancel(); await rm(file, { force: true }); throw new RetryableDownload('network', 'Range not satisfiable');
      } else if (res.status === 200) {
        // A fresh download, or the server ignored the Range header: start the file over.
        if (existing) { flags = 'w'; existing = 0; hash = createHash('sha256'); }
        const length = Number(res.headers.get('content-length'));
        expected = Number.isFinite(length) && res.headers.has('content-length') ? length : undefined;
        if ((expected ?? 0) > maxBytes) { await res.body?.cancel(); throw new LmsError('UPDATE_DOWNLOAD_FAILED', 'Update download failed or exceeded size limit; current version remains unchanged.'); }
        // Content-Length counts encoded bytes; with a content-encoding the decoded size cannot be compared.
        if (res.headers.get('content-encoding')) expected = undefined;
      } else if (res.status >= 500 || res.status === 408 || res.status === 429) {
        await res.body?.cancel(); throw new RetryableDownload('network', `HTTP ${res.status}`);
      }
      // Only a full 200 or a 206 answering our own Range request is a usable body; anything else (404, 204, an unrequested 206) is final.
      if (!(res.status === 200 || (res.status === 206 && existing)) || !res.body) { await res.body?.cancel(); throw new LmsError('UPDATE_DOWNLOAD_FAILED', 'Update download failed or exceeded size limit; current version remains unchanged.'); }
      let size = existing ?? 0;
      const limit = new Transform({ transform(chunk, _encoding, cb) { progress(); size += chunk.length; if (size > maxBytes) cb(new Error('Download too large')); else { hash.update(chunk); cb(null, chunk); } } });
      await pipeline(Readable.fromWeb(res.body as any), limit, createWriteStream(file, { flags, mode: 0o600 }), { signal: controller.signal });
      if (expected !== undefined && size !== expected) throw new RetryableDownload('network', 'Short response body');
      return hash.digest('hex');
    }
    throw new LmsError('UPDATE_DOWNLOAD_FAILED', 'Too many update download redirects; current version remains unchanged.');
  } catch (error) {
    if (error instanceof LmsError || error instanceof RetryableDownload) throw error;
    // Never continue onto a file this download did not create itself.
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new LmsError('UPDATE_DOWNLOAD_FAILED', 'Download destination file already exists; refused to overwrite. Current version remains unchanged.');
    if (error instanceof Error && error.message === 'Download too large') throw new LmsError('UPDATE_DOWNLOAD_FAILED', 'Update archive exceeded maximum size limit; rejected. Current version remains unchanged.');
    if (reason === 'too-long') throw tooLong(limits);
    // Never pass a raw network/stream exception on: it would be reported as INTERNAL with no hint of what happened.
    throw new RetryableDownload(reason === 'stalled' ? 'stalled' : 'network', error instanceof Error ? error.message : 'Download failed');
  } finally { clearTimeout(total); clearTimeout(stall); }
}

export async function download(url: string, file: string, maxBytes: number, limits = DOWNLOAD_LIMITS): Promise<string> {
  const start = new URL(url);
  if (start.origin !== 'https://github.com' || !start.pathname.startsWith('/zs-andy/lms-cli/releases/download/')) throw new LmsError('UPDATE_URL_INVALID', 'Update download URL does not belong to this repository; rejected.');
  const attempts = limits.attempts ?? 5, delay = limits.retryDelayMs ?? 3000, deadline = Date.now() + limits.totalMs;
  let failure: RetryableDownload | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw tooLong(limits);
    try { return await attemptDownload(start, file, maxBytes, limits, remaining, attempt === 1); }
    catch (error) {
      if (!(error instanceof RetryableDownload)) throw error;
      failure = error;
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))));
    }
  }
  const tries = ` after ${attempts} attempts`;
  if (failure?.kind === 'stalled') throw new LmsError('UPDATE_DOWNLOAD_FAILED', `Update download stalled: no data received for ${Math.round(limits.stallMs / 1000)}s${tries}. Current version remains unchanged; re-run \`lms update\` once the connection recovers.`, MANUAL_DOWNLOAD_HINT);
  throw new LmsError('UPDATE_DOWNLOAD_FAILED', `Update download failed due to network interruption${tries}. Current version remains unchanged; re-run \`lms update\` later.`, MANUAL_DOWNLOAD_HINT);
}

async function verifyBundle(directory: string, tag: string) {
  const bundle = JSON.parse(await readFile(join(directory, 'bundle.json'), 'utf8'));
  if (bundle.schema !== 1 || bundle.version !== tag.slice(1) || bundle.platform !== process.platform || bundle.arch !== process.arch) throw new LmsError('UPDATE_INCOMPATIBLE', 'Archive version, OS, or architecture mismatch; not activated.');
  await access(join(directory, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node'));
  await access(join(directory, 'app', 'bin', 'lms.js'));
}

async function runBundle(directory: string, args: string[], env: NodeJS.ProcessEnv, expectedVersion?: string) {
  return new Promise<void>((accept, reject) => {
    const child = spawn(join(directory, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node'), [join(directory, 'app', 'bin', 'lms.js'), ...args], { env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; const timer = setTimeout(() => child.kill(), 35_000);
    child.stdout.on('data', b => { out += b.toString(); if (out.length > 1024 * 1024) child.kill(); }); child.stderr.on('data', () => {});
    child.once('error', () => { clearTimeout(timer); reject(new LmsError('UPDATE_VERIFY_FAILED', 'New version could not be executed; keeping current version.')); });
    child.once('close', code => {
      clearTimeout(timer);
      try { const result = JSON.parse(out); if (code !== 0 || result.ok === false || (args[0] === 'doctor' && (!result.nativeKeyringModuleLoads || !result.authorizationRuntimeInstalled || result.version !== expectedVersion))) throw new Error(); accept(); }
      catch { reject(new LmsError('UPDATE_VERIFY_FAILED', 'New version runtime self-check failed.')); }
    });
  });
}

async function activate(root: string, tag: string) {
  if (!safeTag(tag)) throw new LmsError('UPDATE_VERSION_INVALID', 'Invalid release version tag.');
  const directory = join(root, 'versions', tag);
  await verifyBundle(directory, tag);
  const checkHome = await mkdtemp(join(tmpdir(), 'lms-upgrade-check-'));
  try { await runBundle(directory, ['doctor'], { ...process.env, LMS_HOME: checkHome, LMS_UPDATE_CHECK: '0' }, tag.slice(1)); }
  finally { await rm(checkHome, { recursive: true, force: true }); }
  const previous = (await readFile(join(root, 'current'), 'utf8')).trim();
  if (!safeTag(previous)) throw new LmsError('INSTALL_CONFLICT', 'Current installation pointer is invalid; nothing was modified.');
  if (previous !== tag) {
    await atomicWrite(join(root, 'previous'), `${previous}\n`);
    await atomicWrite(join(root, 'current'), `${tag}\n`);
  }
  let integration: 'not-configured' | 'refreshed' | 'retry-needed' = 'not-configured';
  try {
    await access(join(stateHome(), 'codex-integration', '.lms-managed'));
    try { await runBundle(directory, ['connect', 'codex', '--yes'], { ...process.env, LMS_INSTALL_ROOT: root, LMS_UPDATE_CHECK: '0' }); integration = 'refreshed'; }
    catch { integration = 'retry-needed'; }
  } catch {}
  return { ok: true, version: tag.slice(1), previous: previous.slice(1), integration, note: integration === 'retry-needed' ? 'CLI upgraded and school data preserved. Codex plugin refresh failed; run `lms connect codex` then start a new task.' : 'Version switched; school profiles, credentials, and local items were preserved. Restart running CLI/MCP sessions to use the new version.', rollback: 'lms update --rollback' };
}

export async function upgrade(info: UpdateInfo) {
  const root = await installationRoot();
  if (info.status !== 'available' || !info.latest || !info.asset || !info.checksumUrl || !safeTag(`v${info.latest}`)) throw new LmsError('UPDATE_NOT_INSTALLABLE', 'No matching auto-installable release is available; see the release page.', info.releaseUrl);
  const tag = `v${info.latest}`;
  // Reconstruct, never execute or follow arbitrary URLs supplied in release notes/tool content.
  const base = `${RELEASES_URL}/download/${tag}/`;
  if (info.asset.url !== `${base}${info.asset.name}` || info.checksumUrl !== `${base}SHA256SUMS.txt` || !/^[a-zA-Z0-9.-]+$/.test(info.asset.name)) throw new LmsError('UPDATE_URL_INVALID', 'Update URL validation failed.');
  const release = await lockfile.lock(root, { stale: 300_000, retries: 0 }).catch(() => { throw new LmsError('UPDATE_BUSY', 'Another install or upgrade is already in progress; try again shortly.'); });
  let stage: string | undefined;
  try {
    stage = await mkdtemp(join(root, '.update-'));
    const sums = join(stage, 'SHA256SUMS.txt');
    await download(info.checksumUrl, sums, 1024 * 1024);
    const expected = expectedChecksum(await readFile(sums, 'utf8'), info.asset.name);
    const archive = join(stage, 'package.tar.gz');
    const actual = await download(info.asset.url, archive, 768 * 1024 * 1024);
    if (actual !== expected) throw new LmsError('CHECKSUM_MISMATCH', 'Update archive SHA-256 mismatch; current version remains unchanged.');
    let invalid = false, unpacked = 0, count = 0;
    await tar.t({ file: archive, strict: true, onReadEntry: entry => {
      count++; unpacked += entry.size;
      if (!safeArchiveEntry(entry.path, entry.type, entry.linkpath) || unpacked > 3 * 1024 ** 3 || count > 100000) invalid = true;
    } });
    if (invalid) throw new LmsError('UPDATE_ARCHIVE_INVALID', 'Archive contains unsafe paths or exceeds extraction limits; not activated.');
    const unpack = join(stage, 'unpack'); await mkdir(unpack);
    await tar.x({ file: archive, cwd: unpack, strict: true, preservePaths: false });
    await verifyBundle(unpack, tag);
    await mkdir(join(root, 'versions'), { recursive: true });
    const destination = join(root, 'versions', tag);
    try { await access(destination); await verifyBundle(destination, tag); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await rename(unpack, destination);
    }
    return await activate(root, tag);
  } finally { if (stage) await rm(stage, { recursive: true, force: true }); await release(); }
}

export async function rollback() {
  const root = await installationRoot();
  const release = await lockfile.lock(root, { stale: 300_000, retries: 0 }).catch(() => { throw new LmsError('UPDATE_BUSY', 'Another install or upgrade is already in progress; try again shortly.'); });
  try {
    let tag: string;
    try { tag = (await readFile(join(root, 'previous'), 'utf8')).trim(); }
    catch { throw new LmsError('NO_PREVIOUS_VERSION', 'No previous version is available for rollback.'); }
    return await activate(root, tag);
  } finally { await release(); }
}
