import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MoodleClient, MoodleError } from './client.js';

export interface MoodleDownloadOptions {
  file_url: string;
  directory: string;
  filename?: string;
  on_conflict?: 'rename' | 'error';
  max_bytes?: number;
}

export function safeMoodleFilename(value: string): string {
  let cleaned = value.normalize('NFC').replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_');
  while (cleaned.endsWith('.') || cleaned.endsWith(' ')) cleaned = cleaned.slice(0, -1);
  if (cleaned.startsWith('.')) {
    let i = 0;
    while (i < cleaned.length && cleaned[i] === '.') i++;
    cleaned = `_${cleaned.slice(i)}`;
  }
  const name = cleaned || 'download';
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name) ? `_${name}` : name;
  if (Buffer.byteLength(reserved) > 220) throw new MoodleError('BAD_INPUT', 'DOWNLOAD_FILENAME: Choose a shorter filename.');
  return reserved;
}

function filenameFromResponse(fileUrl: string, contentDisposition: string | null): string {
  if (contentDisposition) {
    const utf8 = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(contentDisposition);
    if (utf8?.[1]) {
      try { return decodeURIComponent(utf8[1].trim()); } catch { /* fallback */ }
    }
    const quoted = /filename\s*=\s*"([^"\r\n]+)"/i.exec(contentDisposition) ?? /filename\s*=\s*([^;\r\n]+)/i.exec(contentDisposition);
    if (quoted?.[1]) return quoted[1].trim();
  }
  const pathname = new URL(fileUrl).pathname;
  const tail = pathname.split('/').filter(Boolean).pop() ?? 'moodle-file';
  try { return decodeURIComponent(tail); } catch { return tail; }
}

/** Stream a Moodle pluginfile into a private temp directory, verify bytes/hash, and publish without overwriting existing files. */
export async function saveMoodleFile(client: MoodleClient, options: MoodleDownloadOptions) {
  if (!options.file_url || !isAbsolute(options.directory)) {
    throw new Error('DOWNLOAD_INPUT: A valid Moodle file_url and absolute directory are required.');
  }
  if (options.filename && (options.filename === '.' || options.filename === '..' || basename(options.filename) !== options.filename || /[/\\]/.test(options.filename))) {
    throw new Error('DOWNLOAD_FILENAME: Filename must not contain a directory.');
  }
  const maxBytes = options.max_bytes ?? 512 * 1024 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024 * 1024) {
    throw new Error('DOWNLOAD_INPUT: Invalid byte limit.');
  }

  const signal = AbortSignal.timeout(300_000);
  const response = await client.downloadFileResponse(options.file_url, signal);
  const declaredLength = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('DOWNLOAD_LIMIT: File exceeds the configured byte limit.');
  }

  const rawName = options.filename ?? filenameFromResponse(options.file_url, response.headers.get('content-disposition'));
  const filename = safeMoodleFilename(rawName);
  const directory = resolve(options.directory);
  let staging: string | undefined;

  try {
    if (!response.body) throw new Error('DOWNLOAD_INVALID: Download has no body.');
    await mkdir(directory, { recursive: true });
    staging = await mkdtemp(join(directory, '.lms-download-'));
    const temporary = join(staging, 'content.part');
    let bytes = 0;
    let prefix = Buffer.alloc(0);
    const hash = createHash('sha256');
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          done(new Error('DOWNLOAD_LIMIT: Download exceeds the configured byte limit.'));
          return;
        }
        hash.update(chunk);
        if (prefix.length < 1024) prefix = Buffer.concat([prefix, chunk.subarray(0, 1024 - prefix.length)]);
        done(null, chunk);
      },
    });

    await pipeline(
      Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>),
      meter,
      createWriteStream(temporary, { flags: 'wx', mode: 0o600 }),
      { signal },
    );

    const actualType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '';
    const prefixText = prefix.toString('utf8');
    const looksHtml = /^\s*(?:<!doctype\s+html|<html\b)/i.test(prefixText);
    if ((actualType === 'text/html' || looksHtml) && !/\.html?$/i.test(filename)) {
      if (/login|sign[ -]?in|password|logintoken|saml|adfs/i.test(prefixText)) {
        throw new Error('AUTH_REQUIRED: Download returned a school sign-in page.');
      }
      throw new Error('DOWNLOAD_INVALID: HTML was returned instead of the requested file.');
    }
    if ((actualType === 'application/pdf' || /\.pdf$/i.test(filename)) && !prefix.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
      throw new Error('DOWNLOAD_INVALID: Download is not a PDF.');
    }
    if (Number.isSafeInteger(declaredLength) && declaredLength > 0 && bytes !== declaredLength) {
      throw new Error('DOWNLOAD_INCOMPLETE: Downloaded size does not match Content-Length.');
    }

    const extension = extname(filename);
    const stem = filename.slice(0, filename.length - extension.length);
    for (let attempt = 0; attempt < 1000; attempt++) {
      const name = attempt ? `${stem} (${attempt})${extension}` : filename;
      const targetPath = join(directory, name);
      try {
        await link(temporary, targetPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (options.on_conflict === 'error') throw new Error('DOWNLOAD_EXISTS: A file with that name already exists.');
        continue;
      }
      const cleanUrl = new URL(options.file_url);
      cleanUrl.searchParams.delete('token');
      return {
        path: targetPath,
        filename: name,
        content_type: actualType || 'application/octet-stream',
        bytes,
        sha256: hash.digest('hex'),
        source_url: cleanUrl.toString(),
        downloaded_at: new Date().toISOString(),
      };
    }
    throw new Error('DOWNLOAD_EXISTS: Too many files with the same name.');
  } finally {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}
