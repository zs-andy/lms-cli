import { LmsError } from '../../errors.js';
import type { PlatformDefinition } from '../types.js';
import { BlackboardDownloadShape } from './download-schema.js';

export const blackboard = {
  id: 'blackboard' as const,
  label: 'Blackboard',
  authModes: ['cookie'] as const,
  supportsSubpath: false,
  environmentPrefixes: ['BLACKBOARD_'],
  localFileTools: ['bb_download_file'],
  download: {
    tool: 'bb_download_file',
    note: 'Pass Blackboard courseId, contentId (optional source_file substring), and an absolute directory.',
    matchesCliInput: input => Boolean(input.course || input.sourceFile),
    buildCliArgs: input => {
      if (!input.course) {
        throw new LmsError('BAD_INPUT', 'Blackboard downloads require --course <courseId>.');
      }
      return {
        courseId: input.course,
        contentId: input.target,
        directory: input.directory,
        ...(input.sourceFile ? { source_file: input.sourceFile } : {}),
        ...(input.filename ? { filename: input.filename } : {}),
        on_conflict: input.onConflict,
        ...(input.maxBytes !== undefined ? { max_bytes: input.maxBytes } : {}),
        ...(input.extraArgs ?? {}),
      };
    },
    mcpFields: {
      courseId: BlackboardDownloadShape.courseId.optional(),
      contentId: BlackboardDownloadShape.contentId.optional(),
      source_file: BlackboardDownloadShape.source_file,
    },
    matchesMcpInput: input => input.courseId !== undefined || input.contentId !== undefined || input.source_file !== undefined,
    buildMcpArgs: input => {
      if (!input.courseId || !input.contentId) {
        throw new LmsError('DOWNLOAD_INPUT', 'Blackboard downloads require courseId and contentId.');
      }
      return {
        courseId: input.courseId,
        contentId: input.contentId,
        directory: input.directory,
        ...(input.source_file ? { source_file: input.source_file } : {}),
        ...(input.filename ? { filename: input.filename } : {}),
        on_conflict: input.on_conflict,
        ...(input.max_bytes !== undefined ? { max_bytes: input.max_bytes } : {}),
      };
    },
  },
  writeTools: [
    {
      name: 'bb_save_draft',
      tier: 'draft',
      category: 'draft',
      reversible: true,
      requiresConfirm: false,
      description: 'Save text onto a Blackboard assignment as a private draft (invisible to instructors).',
    },
    {
      name: 'bb_submit_assignment',
      tier: 'submit',
      category: 'submit',
      reversible: false,
      requiresConfirm: true,
      description: 'Submit text to a Blackboard assignment for grading (text only; file attachment upload awaits HAR verification). Requires explicit confirmation.',
    },
  ],
  writeActions: {
    upload: () => {
      throw new LmsError(
        'UPLOAD_UNSUPPORTED',
        'Blackboard binary file upload awaits live HAR verification (see src/platforms/blackboard/upload-contract.ts). Text drafts/submissions are supported via `lms submit --platform blackboard`.',
      );
    },
    submit: input => {
      if (!input.course) throw new LmsError('BAD_INPUT', 'Blackboard submit requires --course <courseId>.');
      if (input.filePaths.length) {
        throw new LmsError('UPLOAD_UNSUPPORTED', 'Blackboard file attachment upload is not yet supported; use --text or --text-file.');
      }
      if (!input.text?.trim()) {
        throw new LmsError('BAD_INPUT', 'Blackboard submit requires --text or --text-file.');
      }
      if (input.draft) {
        return {
          tool: 'bb_save_draft',
          args: { courseId: input.course, columnId: input.assignment, text: input.text, ...(input.extraArgs ?? {}) },
        };
      }
      return {
        tool: 'bb_submit_assignment',
        args: {
          courseId: input.course,
          columnId: input.assignment,
          text: input.text,
          ...(input.allowResubmit ? { allowResubmit: true } : {}),
          ...(input.extraArgs ?? {}),
        },
      };
    },
  },
  discovery: {
    mode: 'preset-and-manual',
    sourceId: 'blackboard-directory',
    note: 'Blackboard currently supports local preset search and manual HTTPS URL configuration; no public online directory is connected.',
  },
  detect: {
    matchUrl: parsed => {
      const host = parsed.hostname.toLowerCase();
      const path = parsed.pathname;
      if (/^(?:blackboard|bb|bbl)\./.test(host) || /\/ultra(?:\/|$)/i.test(path) || /\/webapps(?:\/|$)/i.test(path) || /\/learn\/api\//i.test(path)) {
        return {
          baseUrl: parsed.origin,
          confidence: 'high',
          reason: 'Identified as Blackboard Learn from URL patterns and extracted the clean platform root.',
        };
      }
      return null;
    },
    matchRootResponse: ({ cookies, location, body }) => {
      if (cookies.includes('bbrouter') || cookies.includes('bbauth') || location.includes('/webapps/login') || location.includes('/ultra') || /"learn"\s*:\s*\{/.test(body)) {
        return { reason: 'Identified as Blackboard Learn from public response headers or redirect.' };
      }
      return null;
    },
    probes: [
      {
        path: '/learn/api/v1/system/version',
        match: ({ ok, body, cookies, location }) => {
          if (cookies.includes('bbrouter') || location.includes('/webapps/login') || (ok && /"learn"\s*:/.test(body))) {
            return { reason: 'Identified as Blackboard Learn from its public version endpoint.' };
          }
          return null;
        },
      },
    ],
  },
  readTools: [
    'bb_whoami',
    'bb_session_status',
    'bb_list_courses',
    'bb_get_course',
    'bb_list_terms',
    'bb_list_roster',
    'bb_browse_course',
    'bb_list_content',
    'bb_get_content',
    'bb_search_content',
    'bb_list_grades',
    'bb_get_grade_detail',
    'bb_grade_summary',
    'bb_review_quiz_attempt',
    'bb_submission_status',
    'bb_list_files',
    'bb_read_file',
    'bb_todo',
    'bb_calendar',
    'bb_course_schedule',
    'bb_announcements',
    'bb_activity_stream',
    'bb_list_conversations',
    'bb_list_discussions',
    'bb_attendance',
    'bb_unread_counts',
  ],
  aliases: {
    courses: 'bb_list_courses',
    announcements: 'bb_announcements',
    calendar: 'bb_calendar',
    todo: 'bb_todo',
    grades: 'bb_list_grades',
    files: 'bb_list_files',
    content: 'bb_list_content',
    inbox: 'bb_list_conversations',
    profile: 'bb_whoami',
    activity: 'bb_activity_stream',
  },
  courseArgument: { name: 'courseId', type: 'string' },
  login: {
    cookieNames: /^(BbRouter|JSESSIONID|xsrf|AWSELB[A-Za-z0-9_-]*|BbAuth[A-Za-z0-9_-]*|s_session_id|session_id)$/,
    sessionCookieNames: ['BbRouter', 'JSESSIONID'],
    probePath: '/learn/api/v1/users/me',
  },
  probes: { identity: { tool: 'bb_whoami' }, courses: { tool: 'bb_list_courses' } },
  overview: ({ days }) => ({
    calls: [
      { tool: 'bb_list_courses' },
      { tool: 'bb_announcements', args: { limit: 20, fullText: true, maxCourses: 15 } },
      { tool: 'bb_todo', args: { days } },
      { tool: 'bb_calendar', args: { days } },
    ],
    scope: { announcementsPerCourse: 20, maxCourses: 15, attachmentsRead: false },
    legacyScope: { blackboardAnnouncementsPerCourse: 20, blackboardMaxCourses: 15 },
  }),
  limitations: 'Blackboard depends on Learn Ultra internal APIs, which may vary or change between institutions and versions. Reviewed writes currently cover text drafts/submissions only (quizzes and raw HTTP remain disabled; binary attachment upload awaits live HAR verification).',
  loadRuntime: async () => (await import('./runtime.js')).runtime,
} satisfies PlatformDefinition;
