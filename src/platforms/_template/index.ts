import type { PlatformDefinition } from '../types.js';

/** Copy this directory and replace every example value. Never register the template itself. */
export const example = {
  id: 'example' as const,
  label: 'Example LMS',
  authModes: ['cookie'] as const,
  supportsSubpath: false,
  environmentPrefixes: ['EXAMPLE_'],
  // Audit the implementation of each tool, including indirect side effects.
  readTools: ['example_profile', 'example_courses'],
  // Optional: reviewed local file downloads (never exposed via read-only lms_call / lms_batch).
  // localFileTools: ['example_download_file'],
  // download: { tool: 'example_download_file', note: 'Pass file identifier and an absolute local directory.' },
  // Optional: reviewed remote writes (gated by profile write policy & explicit confirmation; never include quizzes/raw HTTP).
  // writeTools: [
  //   { name: 'example_upload_draft', tier: 'draft', category: 'upload', reversible: true, requiresConfirm: false, description: 'Upload a private draft file.' },
  //   { name: 'example_submit_assignment', tier: 'submit', category: 'submit', reversible: false, requiresConfirm: true, description: 'Submit an assignment after explicit confirmation.' },
  // ],
  discovery: {
    mode: 'preset-and-manual',
    sourceId: 'example-directory',
    note: 'Example LMS supports local presets and manual HTTPS URL configuration.',
  },
  aliases: { profile: 'example_profile', courses: 'example_courses' },
  courseArgument: { name: 'course_id', type: 'string' },
  login: {
    cookieNames: /^(example_session)$/,
    sessionCookieNames: ['example_session'],
    // Optional: sessionCookiePattern: /^example_session_[A-Za-z0-9_-]+$/,
    probePath: '/api/me',
  },
  probes: { identity: { tool: 'example_profile' }, courses: { tool: 'example_courses' } },
  // Optional overview({ days, now }): { calls, scope }. Only add genuinely supported reads.
  // Omission is reported as an explicit coverage gap, never an empty successful timetable.
  limitations: 'Template only. No upstream connector, login or school compatibility is implemented.',
  loadRuntime: async () => (await import('./runtime.js')).runtime,
} satisfies PlatformDefinition;
