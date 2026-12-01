import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import { basename, extname, isAbsolute } from 'node:path';
import {
  assertCanvasWrites,
  baseUrl,
  canvasConfirmUploadRedirect,
  canvasGet,
  canvasPostForm,
  canvasPostJson,
} from './canvas.js';

const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.py': 'text/x-python',
  '.js': 'text/javascript',
  '.ts': 'text/typescript',
  '.java': 'text/x-java-source',
  '.c': 'text/x-c',
  '.cpp': 'text/x-c++',
  '.ipynb': 'application/x-ipynb+json',
};

function maxUploadBytes(): number {
  const raw = Number(process.env.CANVAS_MAX_UPLOAD_BYTES ?? '');
  if (Number.isSafeInteger(raw) && raw > 0 && raw <= 512 * 1024 * 1024) return raw;
  return DEFAULT_MAX_UPLOAD_BYTES;
}

function guessContentType(filename: string, explicit?: string): string {
  if (explicit && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(explicit.trim())) {
    return explicit.trim();
  }
  return MIME_BY_EXT[extname(filename).toLowerCase()] ?? 'application/octet-stream';
}

function isSafeUploadHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (!host || host.startsWith('[') || isIP(host) || !host.includes('.')) return false;
  if (host === 'localhost') return false;
  for (const suffix of ['.localhost', '.local', '.internal', '.invalid', '.test', '.home.arpa']) {
    if (host.endsWith(suffix)) return false;
  }
  return true;
}

function sanitizeUploadName(raw: string): string {
  const clean = raw.normalize('NFC').replace(/[\x00-\x1f\x7f/\\]/g, '_').trim();
  if (!clean || clean === '.' || clean === '..' || Buffer.byteLength(clean) > 220) {
    throw new Error('UPLOAD_INPUT: Provide a valid filename without path separators.');
  }
  return clean;
}

export interface CanvasUploadOptions {
  file_path: string;
  course_id?: number;
  assignment_id?: number;
  folder_path?: string;
  filename?: string;
  content_type?: string;
}

export interface CanvasUploadResult {
  file_id: number;
  display_name: string;
  filename: string;
  content_type: string;
  size: number;
  sha256: string;
  scope: 'user_files' | 'assignment_submission_staging';
  course_id?: number;
  assignment_id?: number;
  url: string | null;
  uploaded_at: string;
  note: string;
}

/**
 * Canvas standard 3-step file upload protocol:
 * 1. POST to Canvas API (same origin, authenticated + CSRF for cookies) -> { upload_url, upload_params }
 * 2. POST multipart/form-data to upload_url (NO Canvas cookies/tokens forwarded!)
 * 3. Confirm 3xx Location redirect on Canvas origin or parse direct 200/201 JSON file record.
 */
export async function uploadCanvasFile(options: CanvasUploadOptions): Promise<CanvasUploadResult> {
  assertCanvasWrites('draft');
  if (!options.file_path || !isAbsolute(options.file_path)) {
    throw new Error('UPLOAD_INPUT: file_path must be an absolute local file path.');
  }
  if ((options.course_id !== undefined) !== (options.assignment_id !== undefined)) {
    throw new Error('UPLOAD_INPUT: Provide both course_id and assignment_id to stage a submission file, or omit both to upload to personal files.');
  }
  if (options.filename && (options.filename === '.' || options.filename === '..' || basename(options.filename) !== options.filename || /[/\\]/.test(options.filename))) {
    throw new Error('UPLOAD_INPUT: filename must not contain directory separators.');
  }

  let handle;
  try {
    handle = await open(options.file_path, 'r');
  } catch {
    throw new Error('UPLOAD_NOT_FOUND: Local file does not exist or cannot be read.');
  }
  let bytes: Buffer<ArrayBuffer>;
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) {
      throw new Error('UPLOAD_INPUT: Only regular local files can be uploaded.');
    }
    if (fileStat.size <= 0) {
      throw new Error('UPLOAD_INPUT: Cannot upload an empty file.');
    }
    const limit = maxUploadBytes();
    if (fileStat.size > limit) {
      throw new Error(`UPLOAD_LIMIT: File size (${fileStat.size}) exceeds max upload bytes (${limit}).`);
    }

    bytes = await handle.readFile();
    if (bytes.byteLength <= 0) {
      throw new Error('UPLOAD_INPUT: Cannot upload an empty file.');
    }
    if (bytes.byteLength > limit) {
      throw new Error(`UPLOAD_LIMIT: File size (${bytes.byteLength}) exceeds max upload bytes (${limit}).`);
    }
  } finally {
    await handle.close().catch(() => {});
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const uploadName = sanitizeUploadName(options.filename ?? basename(options.file_path));
  const contentType = guessContentType(uploadName, options.content_type);

  // Step 1: Notify Canvas and obtain presigned upload_url + upload_params.
  const isAssignmentStaging = options.course_id !== undefined && options.assignment_id !== undefined;
  const initPath = isAssignmentStaging
    ? `/courses/${options.course_id}/assignments/${options.assignment_id}/submissions/self/files`
    : '/users/self/files';

  const initForm = new URLSearchParams();
  initForm.set('name', uploadName);
  initForm.set('size', String(bytes.byteLength));
  initForm.set('content_type', contentType);
  if (!isAssignmentStaging) {
    initForm.set('on_duplicate', 'rename');
    if (options.folder_path) initForm.set('parent_folder_path', options.folder_path);
  }

  const initResp = await canvasPostForm(initPath, initForm, 'draft', 30_000);
  if (!initResp || typeof initResp.upload_url !== 'string' || !initResp.upload_url) {
    throw new Error('UPLOAD_FAILED: Canvas did not return an upload_url in step 1.');
  }

  let uploadUrl: URL;
  try {
    uploadUrl = new URL(initResp.upload_url, baseUrl());
  } catch {
    throw new Error('UPLOAD_FAILED: Canvas returned an invalid upload_url.');
  }
  if (uploadUrl.protocol !== 'https:' || uploadUrl.username || uploadUrl.password || !isSafeUploadHost(uploadUrl.hostname)) {
    throw new Error('UPLOAD_FAILED: Refusing an insecure, internal, or credential-bearing upload_url.');
  }

  // Step 2: Upload bytes to upload_url with ZERO Canvas credentials attached.
  const formData = new FormData();
  const uploadParams = initResp.upload_params && typeof initResp.upload_params === 'object'
    ? (initResp.upload_params as Record<string, unknown>)
    : {};
  for (const [key, value] of Object.entries(uploadParams)) {
    if (value !== undefined && value !== null) formData.append(key, String(value));
  }
  const fileParam = typeof initResp.file_param === 'string' && initResp.file_param ? initResp.file_param : 'file';
  // Canvas/S3 requires the file field to be appended last.
  formData.append(fileParam, new Blob([bytes], { type: contentType }), uploadName);

  const step2 = await fetch(uploadUrl, {
    method: 'POST',
    body: formData,
    credentials: 'omit',
    redirect: 'manual',
    signal: AbortSignal.timeout(300_000),
  });

  // Step 3: Confirm redirect or parse direct JSON response.
  let finalized: any;
  if (step2.status >= 300 && step2.status < 400) {
    const location = step2.headers.get('location');
    await step2.body?.cancel().catch(() => {});
    if (!location) throw new Error('UPLOAD_FAILED: Upload step 2 redirected without a Location header.');
    finalized = await canvasConfirmUploadRedirect(location, 30_000);
  } else if (step2.ok) {
    const text = await step2.text();
    const clean = text.replace(/^while\(1\);/, '');
    try {
      finalized = JSON.parse(clean);
    } catch {
      throw new Error('UPLOAD_FAILED: Upload step 2 returned non-JSON response.');
    }
  } else {
    await step2.body?.cancel().catch(() => {});
    throw new Error(`UPLOAD_FAILED: Upload step 2 failed (HTTP ${step2.status} ${step2.statusText}).`.trim());
  }

  const fileId = Number(finalized?.id);
  if (!Number.isSafeInteger(fileId) || fileId <= 0) {
    throw new Error('UPLOAD_FAILED: Canvas did not return a valid file ID after upload confirmation.');
  }

  return {
    file_id: fileId,
    display_name: String(finalized.display_name ?? finalized.filename ?? uploadName),
    filename: String(finalized.filename ?? uploadName),
    content_type: String(finalized['content-type'] ?? finalized.content_type ?? contentType),
    size: Number(finalized.size ?? bytes.byteLength),
    sha256,
    scope: isAssignmentStaging ? 'assignment_submission_staging' : 'user_files',
    ...(isAssignmentStaging ? { course_id: options.course_id, assignment_id: options.assignment_id } : {}),
    url: typeof finalized.url === 'string' ? finalized.url : `${baseUrl()}/files/${fileId}`,
    uploaded_at: new Date().toISOString(),
    note: isAssignmentStaging
      ? 'File staged for this assignment submission. The assignment is NOT submitted yet; call canvas_submit_assignment with confirm: true to submit.'
      : 'File uploaded to personal Canvas files. Not attached to any assignment submission.',
  };
}

export interface CanvasSubmitOptions {
  course_id: number;
  assignment_id: number;
  submission_type: 'online_upload' | 'online_text_entry' | 'online_url';
  file_ids?: number[];
  file_paths?: string[];
  body?: string;
  url?: string;
  comment?: string;
  allow_resubmit?: boolean;
  confirm?: boolean;
}

export async function submitCanvasAssignment(options: CanvasSubmitOptions) {
  assertCanvasWrites('standard');
  if (options.confirm !== true) {
    throw new Error('CONFIRMATION_REQUIRED: Submission refused because confirm was not true.');
  }

  const assignment = await canvasGet(
    `/courses/${options.course_id}/assignments/${options.assignment_id}`,
    { 'include[]': ['submission'] },
  );
  if (!assignment || !assignment.id) {
    throw new Error('NOT_FOUND: Assignment not found.');
  }
  if (assignment.locked_for_user) {
    throw new Error('403: Assignment is locked for your account.');
  }
  if (Array.isArray(assignment.submission_types) && assignment.submission_types.length > 0 && !assignment.submission_types.includes(options.submission_type)) {
    throw new Error(`BAD_INPUT: Assignment does not accept submission_type "${options.submission_type}" (allowed: ${assignment.submission_types.join(', ')}).`);
  }

  const prior = assignment.submission;
  const alreadySubmitted = Boolean(
    prior?.submitted_at ||
    prior?.workflow_state === 'submitted' ||
    prior?.workflow_state === 'graded' ||
    prior?.workflow_state === 'pending_review',
  );
  if (alreadySubmitted && !options.allow_resubmit) {
    throw new Error(`ALREADY_SUBMITTED: Assignment "${assignment.name}" already has a submission (attempt ${prior?.attempt ?? '?'}). Pass allow_resubmit: true to overwrite.`);
  }

  const uploadedFiles: CanvasUploadResult[] = [];
  const resolvedFileIds: number[] = [...(options.file_ids ?? [])];

  if (options.submission_type === 'online_upload') {
    if (options.file_paths?.length) {
      for (const filePath of options.file_paths) {
        const uploaded = await uploadCanvasFile({
          file_path: filePath,
          course_id: options.course_id,
          assignment_id: options.assignment_id,
        });
        uploadedFiles.push(uploaded);
        resolvedFileIds.push(uploaded.file_id);
      }
    }
    if (!resolvedFileIds.length) {
      throw new Error('UPLOAD_INPUT: online_upload requires at least one file_id or file_path.');
    }
  } else if (options.submission_type === 'online_text_entry') {
    if (!options.body?.trim()) {
      throw new Error('BAD_INPUT: online_text_entry requires non-empty body text.');
    }
  } else if (options.submission_type === 'online_url') {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(options.url ?? '');
    } catch {
      throw new Error('BAD_INPUT: online_url requires a valid http(s) URL.');
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new Error('BAD_INPUT: online_url must use http:// or https://.');
    }
  }

  const form = new URLSearchParams();
  form.set('submission[submission_type]', options.submission_type);
  if (options.submission_type === 'online_upload') {
    for (const id of resolvedFileIds) form.append('submission[file_ids][]', String(id));
  } else if (options.submission_type === 'online_text_entry') {
    form.set('submission[body]', options.body!);
  } else if (options.submission_type === 'online_url') {
    form.set('submission[url]', options.url!);
  }
  if (options.comment?.trim()) {
    form.set('comment[text_comment]', options.comment.trim());
  }

  const result = await canvasPostForm(
    `/courses/${options.course_id}/assignments/${options.assignment_id}/submissions`,
    form,
    'standard',
    60_000,
  );

  return {
    submitted: true,
    course_id: options.course_id,
    assignment_id: options.assignment_id,
    assignment_name: assignment.name ?? null,
    submission_id: result?.id ?? null,
    attempt: result?.attempt ?? null,
    workflow_state: result?.workflow_state ?? null,
    submission_type: result?.submission_type ?? options.submission_type,
    submitted_at: result?.submitted_at ?? new Date().toISOString(),
    late: Boolean(result?.late),
    due_at: assignment.due_at ?? null,
    file_ids: resolvedFileIds,
    uploaded_files: uploadedFiles,
    preview_url: result?.preview_url ?? assignment.html_url ?? null,
  };
}

export interface CanvasReplyDiscussionOptions {
  course_id: number;
  topic_id: number;
  entry_id?: number;
  message: string;
  confirm?: boolean;
}

export async function replyCanvasDiscussion(options: CanvasReplyDiscussionOptions) {
  assertCanvasWrites('standard');
  if (options.confirm !== true) {
    throw new Error('CONFIRMATION_REQUIRED: Discussion reply refused because confirm was not true.');
  }
  if (!options.message?.trim()) {
    throw new Error('BAD_INPUT: Reply message must not be empty.');
  }
  const path = options.entry_id !== undefined
    ? `/courses/${options.course_id}/discussion_topics/${options.topic_id}/entries/${options.entry_id}/replies`
    : `/courses/${options.course_id}/discussion_topics/${options.topic_id}/entries`;

  const result = await canvasPostJson(path, { message: options.message }, 'standard', 30_000);
  return {
    posted: true,
    course_id: options.course_id,
    topic_id: options.topic_id,
    parent_entry_id: options.entry_id ?? null,
    entry_id: result?.id ?? null,
    created_at: result?.created_at ?? new Date().toISOString(),
  };
}
