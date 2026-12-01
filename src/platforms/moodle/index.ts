import { LmsError } from '../../errors.js';
import { extractCandidateSubpathBase } from '../../url.js';
import type { PlatformDefinition } from '../types.js';
import { MoodleDownloadShape } from './download-schema.js';

export const moodle = {
  id: 'moodle' as const,
  label: 'Moodle',
  authModes: ['cookie', 'token'] as const,
  supportsSubpath: true,
  environmentPrefixes: ['MOODLE_'],
  localFileTools: ['moodle_download_file'],
  download: {
    tool: 'moodle_download_file',
    note: 'Pass a same-site Moodle pluginfile URL (from moodle_get_course_contents) and an absolute directory.',
    matchesCliInput: input => /^https:\/\//i.test(input.target) && !input.course && !input.sourceFile,
    buildCliArgs: input => {
      if (input.course || input.sourceFile) {
        throw new LmsError('BAD_INPUT', '--course and --source-file are not valid for Moodle downloads.');
      }
      return {
        file_url: input.target,
        directory: input.directory,
        ...(input.filename ? { filename: input.filename } : {}),
        on_conflict: input.onConflict,
        ...(input.maxBytes !== undefined ? { max_bytes: input.maxBytes } : {}),
        ...(input.extraArgs ?? {}),
      };
    },
    mcpFields: {
      file_url: MoodleDownloadShape.file_url.optional(),
    },
    matchesMcpInput: input => input.file_url !== undefined,
    buildMcpArgs: input => {
      if (!input.file_url) {
        throw new LmsError('DOWNLOAD_INPUT', 'Moodle downloads require file_url.');
      }
      return {
        file_url: input.file_url,
        directory: input.directory,
        ...(input.filename ? { filename: input.filename } : {}),
        on_conflict: input.on_conflict,
        ...(input.max_bytes !== undefined ? { max_bytes: input.max_bytes } : {}),
      };
    },
  },
  writeTools: [
    {
      name: 'moodle_upload_draft_file',
      tier: 'draft',
      category: 'upload',
      reversible: true,
      requiresConfirm: false,
      description: 'Upload a local file to your private Moodle draft area (invisible to instructors).',
    },
    {
      name: 'moodle_save_assignment_draft',
      tier: 'draft',
      category: 'draft',
      reversible: true,
      requiresConfirm: false,
      description: 'Save online text and/or draft files onto a Moodle assignment via mod_assign_save_submission.',
    },
    {
      name: 'moodle_submit_assignment',
      tier: 'submit',
      category: 'submit',
      reversible: false,
      requiresConfirm: true,
      description: 'Finalize a Moodle assignment submission via mod_assign_submit_for_grading. Requires explicit confirmation.',
    },
    {
      name: 'moodle_reply_discussion',
      tier: 'communicate',
      category: 'reply',
      reversible: false,
      requiresConfirm: true,
      description: 'Post a reply to a Moodle forum discussion via mod_forum_add_discussion_post. Requires explicit confirmation.',
    },
  ],
  writeActions: {
    upload: input => ({
      tool: 'moodle_upload_draft_file',
      args: {
        file_path: input.filePath,
        ...(input.itemid !== undefined ? { itemid: Number(input.itemid) } : {}),
        ...(input.filename ? { filename: input.filename } : {}),
        ...(input.extraArgs ?? {}),
      },
    }),
    submit: input => {
      const common = {
        assignment_id: Number(input.assignment),
        ...(input.text ? { text: input.text } : {}),
        ...(input.draftItemId !== undefined ? { draft_itemid: Number(input.draftItemId) } : {}),
        ...(input.filePaths.length ? { file_paths: input.filePaths } : {}),
        ...(input.extraArgs ?? {}),
      };
      return {
        tool: input.draft ? 'moodle_save_assignment_draft' : 'moodle_submit_assignment',
        args: common,
      };
    },
    reply: input => {
      if (!input.post || !input.subject) {
        throw new LmsError('BAD_INPUT', 'Moodle reply requires --post <id> and --subject <text>.');
      }
      return {
        tool: 'moodle_reply_discussion',
        args: {
          post_id: Number(input.post),
          subject: input.subject,
          message: input.message,
          ...(input.extraArgs ?? {}),
        },
      };
    },
  },
  discovery: {
    mode: 'preset-and-manual',
    sourceId: 'moodle-directory',
    note: 'Moodle supports local preset search and manual HTTPS root or subpath URL configuration (e.g. https://school.edu/moodle); no public online directory is connected.',
  },
  detect: {
    matchUrl: parsed => {
      const host = parsed.hostname.toLowerCase();
      const path = parsed.pathname;
      const moodlePathMatch = /(?:^|\/)(?:moodle\d*|course\/view\.php|mod\/(?:assign|forum|resource|quiz)\/|login\/index\.php|webservice\/rest\/server\.php|lib\/ajax\/service\.php|my\/?$)/i.test(path);
      if (/^moodle\d*\./.test(host) || moodlePathMatch) {
        const baseUrl = extractCandidateSubpathBase(parsed);
        return {
          baseUrl,
          confidence: /^moodle\d*\./.test(host) || /(?:moodle|course\/view\.php|mod\/|login\/index\.php|webservice\/)/i.test(path) ? 'high' : 'medium',
          reason: baseUrl !== parsed.origin
            ? `Identified as Moodle from URL patterns (preserving subpath ${new URL(baseUrl).pathname}).`
            : 'Identified as Moodle from URL patterns and extracted the clean platform root.',
        };
      }
      return null;
    },
    matchRootResponse: ({ cookies, location, body, candidateBase }) => {
      if (cookies.includes('moodlesession') || /M\.cfg\s*=/.test(body) || /name=["']logintoken["']/i.test(body) || /\/login\/index\.php/i.test(location)) {
        return { reason: 'Identified as Moodle from public page markers.', baseUrl: candidateBase };
      }
      return null;
    },
    probes: [
      {
        path: '/login/index.php',
        relativeToBase: true,
        match: ({ cookies, location, body, candidateBase }) => {
          if (cookies.includes('moodlesession') || /M\.cfg\s*=/.test(body) || /name=["']logintoken["']/i.test(body) || /\/login\/index\.php/i.test(location)) {
            return { reason: 'Identified as Moodle from its public login page markers.', baseUrl: candidateBase };
          }
          return null;
        },
      },
    ],
  },
  readTools: [
    'moodle_get_profile',
    'moodle_list_courses',
    'moodle_get_course_contents',
    'moodle_list_assignments',
    'moodle_list_calendar_events',
    'moodle_list_forums',
    'moodle_list_discussions',
    'moodle_get_grades',
    'moodle_list_announcements',
  ],
  aliases: {
    profile: 'moodle_get_profile',
    courses: 'moodle_list_courses',
    contents: 'moodle_get_course_contents',
    assignments: 'moodle_list_assignments',
    calendar: 'moodle_list_calendar_events',
    forums: 'moodle_list_forums',
    discussions: 'moodle_list_discussions',
    grades: 'moodle_get_grades',
    announcements: 'moodle_list_announcements',
  },
  courseArgument: { name: 'course_id', type: 'number' },
  login: {
    cookieNames: /^(MoodleSession[A-Za-z0-9_-]*)$/,
    sessionCookieNames: ['MoodleSession'],
    sessionCookiePattern: /^MoodleSession[A-Za-z0-9_-]*$/,
    probePath: '/my/',
  },
  probes: { identity: { tool: 'moodle_get_profile' }, courses: { tool: 'moodle_list_courses' } },
  overview: ({ days }) => ({
    calls: [
      { tool: 'moodle_list_courses', args: { classification: 'inprogress', limit: 50 } },
      { tool: 'moodle_list_announcements', args: { limit: 10, max_courses: 10 } },
      { tool: 'moodle_list_assignments' },
      { tool: 'moodle_list_calendar_events', args: { days_ahead: days, days_back: 0, limit: 50 } },
    ],
    scope: { maxCourses: 10, announcementsPerCourse: 10, calendarLimit: 50, attachmentsRead: false },
  }),
  limitations: 'Moodle access depends on institution-enabled Web Service APIs (token mode) or authenticated Moodle AJAX services (cookie session mode). Supports clean HTTPS subpath deployments (e.g. /moodle) and custom MoodleSession* cookie prefixes; disabled webservice functions or custom themes hiding M.cfg may require institution-specific verification. Write tools require explicit profile opt-in (lms profiles writes).',
  loadRuntime: async () => (await import('./runtime.js')).runtime,
} satisfies PlatformDefinition;
