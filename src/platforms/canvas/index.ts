import { LmsError } from '../../errors.js';
import type { PlatformDefinition } from '../types.js';
import { CanvasDownloadShape } from './download-schema.js';
import { searchCanvasDirectory } from './discovery.js';

function isCanvasRedirectLocation(location: string): boolean {
  if (!location) return false;
  try {
    const parsed = new URL(location, 'https://placeholder.invalid');
    const host = parsed.hostname.toLowerCase();
    return parsed.pathname.includes('/login/canvas')
      || host === 'instructure.com'
      || host.endsWith('.instructure.com');
  } catch {
    return false;
  }
}

export const canvas = {
  id: 'canvas' as const,
  label: 'Canvas',
  authModes: ['cookie', 'token', 'oauth'] as const,
  oauth: {
    resolveEndpoints: (origin: string) => ({
      authorizationEndpoint: `${origin.replace(/\/+$/, '')}/login/oauth2/auth`,
      tokenEndpoint: `${origin.replace(/\/+$/, '')}/login/oauth2/token`,
      revocationEndpoint: `${origin.replace(/\/+$/, '')}/login/oauth2/token`,
    }),
    defaultScopes: [
      'url:GET|/api/v1/users/self/profile',
      'url:GET|/api/v1/courses',
      'url:GET|/api/v1/announcements',
      'url:GET|/api/v1/planner/items',
      'url:GET|/api/v1/calendar_events',
    ],
    writeScopes: [
      'url:POST|/api/v1/users/:user_id/files',
      'url:POST|/api/v1/courses/:course_id/assignments/:assignment_id/submissions/:user_id/files',
      'url:POST|/api/v1/courses/:course_id/assignments/:assignment_id/submissions',
      'url:POST|/api/v1/courses/:course_id/discussion_topics/:topic_id/entries',
    ],
    requiresClientId: true,
    callbackPath: '/oauth/callback',
  },
  supportsSubpath: false,
  environmentPrefixes: ['CANVAS_'],
  localFileTools: ['canvas_download_file'],
  download: {
    tool: 'canvas_download_file',
    note: 'Pass numeric file_id (from canvas_list_files / modules / pages) and an absolute directory.',
    matchesCliInput: input => !input.course && !input.sourceFile && /^[1-9]\d*$/.test(input.target),
    buildCliArgs: input => {
      if (input.course || input.sourceFile) {
        throw new LmsError('BAD_INPUT', '--course and --source-file are not valid for Canvas downloads.');
      }
      const numericId = Number(input.target);
      if (!Number.isSafeInteger(numericId) || numericId <= 0) {
        throw new LmsError('BAD_INPUT', 'Canvas downloads require a positive numeric file ID.');
      }
      return {
        file_id: numericId,
        directory: input.directory,
        ...(input.filename ? { filename: input.filename } : {}),
        on_conflict: input.onConflict,
        ...(input.maxBytes !== undefined ? { max_bytes: input.maxBytes } : {}),
        ...(input.extraArgs ?? {}),
      };
    },
    mcpFields: {
      file_id: CanvasDownloadShape.file_id.optional(),
    },
    matchesMcpInput: input => input.file_id !== undefined,
    buildMcpArgs: input => {
      if (input.file_id === undefined) {
        throw new LmsError('DOWNLOAD_INPUT', 'Canvas downloads require file_id.');
      }
      return {
        file_id: input.file_id,
        directory: input.directory,
        ...(input.filename ? { filename: input.filename } : {}),
        on_conflict: input.on_conflict,
        ...(input.max_bytes !== undefined ? { max_bytes: input.max_bytes } : {}),
      };
    },
  },
  writeTools: [
    {
      name: 'canvas_upload_file',
      tier: 'draft',
      category: 'upload',
      reversible: true,
      requiresConfirm: false,
      description: 'Upload a local file to Canvas personal files or stage it for an assignment submission (does not submit yet).',
    },
    {
      name: 'canvas_submit_assignment',
      tier: 'submit',
      category: 'submit',
      reversible: false,
      requiresConfirm: true,
      description: 'Submit an assignment on Canvas (online_upload, online_text_entry, or online_url). Requires explicit confirmation.',
    },
    {
      name: 'canvas_reply_discussion',
      tier: 'communicate',
      category: 'reply',
      reversible: false,
      requiresConfirm: true,
      description: 'Post a reply to a Canvas course discussion topic. Requires explicit confirmation.',
    },
  ],
  writeActions: {
    upload: input => ({
      tool: 'canvas_upload_file',
      args: {
        file_path: input.filePath,
        ...(input.course !== undefined ? { course_id: Number(input.course) } : {}),
        ...(input.assignment !== undefined ? { assignment_id: Number(input.assignment) } : {}),
        ...(input.folder ? { folder_path: input.folder } : {}),
        ...(input.filename ? { filename: input.filename } : {}),
        ...(input.extraArgs ?? {}),
      },
    }),
    submit: input => {
      if (!input.course) throw new LmsError('BAD_INPUT', 'Canvas submit requires --course <courseId>.');
      if (input.draft) {
        if (input.filePaths.length !== 1) {
          throw new LmsError('BAD_INPUT', 'Canvas --draft staging accepts exactly one --file <path> to stage into the assignment submission slot.');
        }
        return {
          tool: 'canvas_upload_file',
          args: {
            file_path: input.filePaths[0],
            course_id: Number(input.course),
            assignment_id: Number(input.assignment),
            ...(input.extraArgs ?? {}),
          },
        };
      }
      const hasUpload = input.filePaths.length > 0 || input.fileIds.length > 0;
      const hasText = Boolean(input.text?.trim());
      const hasUrl = Boolean(input.url);
      if ([hasUpload, hasText, hasUrl].filter(Boolean).length !== 1) {
        throw new LmsError('BAD_INPUT', 'Canvas submit requires exactly one submission payload: --file/--file-id, --text/--text-file, or --url.');
      }
      const submissionType = hasUpload ? 'online_upload' : hasUrl ? 'online_url' : 'online_text_entry';
      return {
        tool: 'canvas_submit_assignment',
        args: {
          course_id: Number(input.course),
          assignment_id: Number(input.assignment),
          submission_type: submissionType,
          ...(input.fileIds.length ? { file_ids: input.fileIds } : {}),
          ...(input.filePaths.length ? { file_paths: input.filePaths } : {}),
          ...(input.text ? { body: input.text } : {}),
          ...(input.url ? { url: input.url } : {}),
          ...(input.comment ? { comment: input.comment } : {}),
          ...(input.allowResubmit ? { allow_resubmit: true } : {}),
          ...(input.extraArgs ?? {}),
        },
      };
    },
    reply: input => {
      if (!input.course || !input.topic) {
        throw new LmsError('BAD_INPUT', 'Canvas reply requires --course <id> and --topic <id>.');
      }
      return {
        tool: 'canvas_reply_discussion',
        args: {
          course_id: Number(input.course),
          topic_id: Number(input.topic),
          ...(input.entry !== undefined ? { entry_id: Number(input.entry) } : {}),
          message: input.message,
          ...(input.extraArgs ?? {}),
        },
      };
    },
  },
  discovery: {
    mode: 'online-directory',
    sourceId: 'canvas-directory',
    note: 'Canvas official school directory; results are bounded by the directory, so narrow the query or search by domain if needed.',
    unavailableMessage: 'Canvas online directory is temporarily unavailable; retry, use a local preset, or enter the school URL manually.',
    searchOnline: searchCanvasDirectory,
  },
  detect: {
    matchUrl: parsed => {
      const host = parsed.hostname.toLowerCase();
      const path = parsed.pathname;
      if (host.endsWith('.instructure.com') || /^canvas\./.test(host) || /\/login\/canvas(?:\/|$)/i.test(path) || /\/courses\/\d+(?:\/|$)/.test(path) || /^\/api\/v1\//.test(path)) {
        return {
          baseUrl: parsed.origin,
          confidence: host.endsWith('.instructure.com') || /^canvas\./.test(host) || /\/courses\/\d+/.test(path) ? 'high' : 'medium',
          reason: 'Identified as Canvas from URL patterns and extracted the clean platform root.',
        };
      }
      return null;
    },
    matchRootResponse: ({ headers, cookies, location }) => {
      const canvasHeader = headers.get('x-canvas-meta') || headers.get('x-canvas-user-id');
      if (canvasHeader || cookies.includes('canvas_session') || cookies.includes('_normandy_session') || isCanvasRedirectLocation(location)) {
        return { reason: 'Identified as Canvas from public response headers or login redirect.' };
      }
      return null;
    },
    probes: [
      {
        path: '/api/v1/users/self/profile',
        match: ({ status, body, headers, cookies, location }) => {
          const canvasHeader = headers.get('x-canvas-meta') || headers.get('x-canvas-user-id');
          if (canvasHeader || cookies.includes('canvas_session') || isCanvasRedirectLocation(location) || (status === 401 && /user authori[sz]ation required|unauthenticated/i.test(body))) {
            return { reason: 'Identified as Canvas from its public REST endpoint response.' };
          }
          return null;
        },
      },
    ],
  },
  readTools: [
    'canvas_get_profile',
    'canvas_list_courses',
    'canvas_get_course',
    'canvas_list_assignments',
    'canvas_get_assignment',
    'canvas_get_grades',
    'canvas_list_announcements',
    'canvas_list_modules',
    'canvas_list_pages',
    'canvas_get_page',
    'canvas_list_files',
    'canvas_get_file_link',
    'canvas_list_discussions',
    'canvas_get_discussion',
    'canvas_list_quizzes',
    'canvas_list_todo',
    'canvas_list_upcoming',
    'canvas_list_calendar_events',
    'canvas_list_inbox',
    'canvas_get_conversation',
    'canvas_get_feedback',
    'canvas_grade_breakdown',
    'canvas_list_planner',
    'canvas_read_file',
    'canvas_read_syllabus',
    'canvas_list_groups',
    'canvas_get_module_progress',
    'canvas_list_peer_reviews',
    'canvas_export_course',
  ],
  aliases: {
    courses: 'canvas_list_courses',
    announcements: 'canvas_list_announcements',
    assignments: 'canvas_list_assignments',
    calendar: 'canvas_list_calendar_events',
    todo: 'canvas_list_todo',
    grades: 'canvas_get_grades',
    files: 'canvas_list_files',
    pages: 'canvas_list_pages',
    modules: 'canvas_list_modules',
    inbox: 'canvas_list_inbox',
    profile: 'canvas_get_profile',
  },
  courseArgument: { name: 'course_id', type: 'number' },
  login: {
    cookieNames: /^(canvas_session|_csrf_token|_normandy_session|log_session_id)$/,
    sessionCookieNames: ['canvas_session'],
    probePath: '/api/v1/users/self/profile',
  },
  probes: { identity: { tool: 'canvas_get_profile' }, courses: { tool: 'canvas_list_courses' } },
  overview: ({ days, now }) => {
    const date = (offset: number) => new Date(now.getTime() + offset * 86400_000).toISOString().slice(0, 10);
    return {
      calls: [
        { tool: 'canvas_list_courses' },
        { tool: 'canvas_list_announcements', args: { start_date: date(-90), max_chars: 20000 } },
        { tool: 'canvas_list_planner', args: { days_ahead: days, days_back: 0 } },
        { tool: 'canvas_list_calendar_events', args: { start_date: date(0), end_date: date(days) } },
      ],
      scope: { announcementLookbackDays: 90, announcementMaxChars: 20000, attachmentsRead: false },
      legacyScope: { canvasAnnouncementLookbackDays: 90 },
    };
  },
  limitations: 'Canvas REST access depends on the institution and account permissions; identity/course checks do not verify all tools. Write tools require explicit profile opt-in (lms profiles writes). OAuth2 PKCE requires an institution-registered Canvas Developer Key.',
  loadRuntime: async () => (await import('./runtime.js')).runtime,
} satisfies PlatformDefinition;
