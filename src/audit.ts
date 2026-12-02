import { createHash, randomUUID } from 'node:crypto';
import { appendFile, open, readFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { atomicWrite, ensureHome, locked, stateHome, type Platform } from './config.js';
import { LmsError } from './errors.js';
import type { WriteCategory, WriteTier } from './platforms/types.js';

export interface AuditedFile {
  filename: string;
  bytes: number;
  sha256: string;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  profile: string;
  platform: Platform;
  tool: string;
  tier: WriteTier;
  category: WriteCategory;
  origin: string;
  dryRun: boolean;
  confirmed: boolean;
  ok: boolean;
  elapsedMs: number;
  target: Record<string, string | number | boolean>;
  files?: AuditedFile[];
  errorCode?: string;
}

const SAFE_TARGET_KEYS = new Set([
  'course_id', 'courseId',
  'assignment_id', 'assignmentId',
  'columnId', 'attemptId',
  'topic_id', 'entry_id', 'discussion_id', 'post_id',
  'submission_type', 'folder_path', 'draft_itemid', 'itemid',
  'allow_resubmit', 'allowResubmit', 'as_draft',
]);

/** Extract only non-sensitive target identifiers for local audit logs; never store bodies, text, or credentials. */
export function extractSafeTarget(args: Record<string, unknown>): Record<string, string | number | boolean> {
  const target: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(args)) {
    if (!SAFE_TARGET_KEYS.has(key)) continue;
    if (typeof value === 'number' || typeof value === 'boolean') {
      target[key] = value;
    } else if (typeof value === 'string' && value.length <= 200 && !/[\r\n]/.test(value)) {
      target[key] = value;
    }
  }
  if (Array.isArray(args.file_ids)) {
    const ids = args.file_ids.filter(v => typeof v === 'number' || typeof v === 'string').slice(0, 20);
    if (ids.length) target.file_ids = ids.join(',');
  }
  return target;
}

/** Validate local files referenced by upload/submit args and compute exact size + SHA-256 before sending. */
export async function inspectLocalUploadFiles(
  args: Record<string, unknown>,
  maxUploadBytes: number,
): Promise<AuditedFile[]> {
  const paths: string[] = [];
  if (typeof args.file_path === 'string' && args.file_path) paths.push(args.file_path);
  if (Array.isArray(args.file_paths)) {
    for (const item of args.file_paths) {
      if (typeof item === 'string' && item) paths.push(item);
    }
  }
  if (!paths.length) return [];

  const inspected: AuditedFile[] = [];
  let totalBytes = 0;
  for (const filePath of paths) {
    if (!isAbsolute(filePath)) {
      throw new LmsError('UPLOAD_INPUT', 'Upload file paths must be absolute local file paths.');
    }
    let handle;
    try {
      handle = await open(filePath, 'r');
    } catch {
      throw new LmsError('UPLOAD_NOT_FOUND', 'The requested local file does not exist or is unreadable.');
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new LmsError('UPLOAD_INPUT', 'Only regular local files can be uploaded.');
      }
      if (info.size <= 0) {
        throw new LmsError('UPLOAD_INPUT', 'Cannot upload an empty (0-byte) file.');
      }
      if (info.size > maxUploadBytes) {
        throw new LmsError('UPLOAD_LIMIT', `File exceeds the configured upload byte limit (${maxUploadBytes} bytes).`);
      }
      const { sha256, bytes } = await hashOpenFile(handle, maxUploadBytes - totalBytes, maxUploadBytes);
      if (bytes <= 0) {
        throw new LmsError('UPLOAD_INPUT', 'Cannot upload an empty (0-byte) file.');
      }
      totalBytes += bytes;
      inspected.push({ filename: basename(filePath), bytes, sha256 });
    } finally {
      await handle.close().catch(() => {});
    }
  }
  return inspected;
}

async function hashOpenFile(
  handle: Awaited<ReturnType<typeof open>>,
  remainingBytes: number,
  maxUploadBytes: number,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(64 * 1024);
  let total = 0;
  while (true) {
    const { bytesRead } = await handle.read(buf, 0, buf.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > remainingBytes) {
      throw new LmsError('UPLOAD_LIMIT', `Combined upload size exceeds the configured limit (${maxUploadBytes} bytes).`);
    }
    hash.update(buf.subarray(0, bytesRead));
  }
  return { sha256: hash.digest('hex'), bytes: total };
}

export const AUDIT_MAX_BYTES = 2 * 1024 * 1024;
export const AUDIT_RETAIN_ENTRIES = 1500;

function auditFilePath() {
  return join(stateHome(), 'audit.jsonl');
}

async function compactAuditUnlocked(filePath: string, maxBytes: number, retainEntries: number): Promise<void> {
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch {
    return;
  }
  let raw: string | null = null;
  try {
    const info = await handle.stat();
    if (info.size <= maxBytes) return;
    raw = await handle.readFile('utf8');
  } finally {
    await handle.close().catch(() => {});
  }
  if (!raw) return;
  const keep = raw.split('\n').filter(Boolean).slice(-retainEntries);
  await atomicWrite(filePath, keep.length ? `${keep.join('\n')}\n` : '');
}

export async function recordAudit(
  entry: Omit<AuditEntry, 'id' | 'timestamp'>,
  options: { maxBytes?: number; retainEntries?: number } = {},
): Promise<AuditEntry> {
  const full: AuditEntry = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    ...entry,
  };
  const maxBytes = options.maxBytes ?? AUDIT_MAX_BYTES;
  const retainEntries = Math.max(1, options.retainEntries ?? AUDIT_RETAIN_ENTRIES);
  await locked(async () => {
    await ensureHome();
    const path = auditFilePath();
    await appendFile(path, `${JSON.stringify(full)}\n`, { mode: 0o600, encoding: 'utf8' });
    await compactAuditUnlocked(path, maxBytes, retainEntries);
  });
  return full;
}

export async function listAudit(options: { profile?: string; platform?: Platform; limit?: number } = {}): Promise<AuditEntry[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  let raw: string;
  try {
    raw = await readFile(auditFilePath(), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new LmsError('AUDIT_UNAVAILABLE', 'Local write audit log could not be read.');
  }
  const entries: AuditEntry[] = [];
  const lines = raw.split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
    try {
      const parsed = JSON.parse(lines[i]!) as AuditEntry;
      if (options.profile && parsed.profile !== options.profile) continue;
      if (options.platform && parsed.platform !== options.platform) continue;
      entries.push(parsed);
    } catch {
      // Skip malformed line without losing valid history.
    }
  }
  return entries;
}
