import type { PlatformDefinition } from '../types.js';

/** Copy this directory and replace every example value. Never register the template itself. */
export const example = {
  id: 'example' as const,
  label: 'Example LMS',
  authModes: ['cookie'] as const,
  // Optional: include 'oauth' in authModes and declare `oauth` for RFC 7636 PKCE + 127.0.0.1 loopback login.
  // oauth: {
  //   resolveEndpoints: origin => ({
  //     authorizationEndpoint: `${origin}/oauth/authorize`,
  //     tokenEndpoint: `${origin}/oauth/token`,
  //   }),
  //   defaultScopes: ['read:profile', 'read:courses'],
  //   writeScopes: ['write:submissions'],
  //   requiresClientId: true,
  // },
  supportsSubpath: false,
  environmentPrefixes: ['EXAMPLE_'],
  // Audit the implementation of each tool, including indirect side effects.
  readTools: ['example_profile', 'example_courses'],
  // Optional: reviewed local file downloads (automatically wires `lms download` and `lms_download_file` with zero core edits).
  // localFileTools: ['example_download_file'],
  // download: {
  //   tool: 'example_download_file',
  //   note: 'Pass example file ID and an absolute local directory.',
  //   buildCliArgs: input => ({ file_id: input.target, directory: input.directory, ...(input.extraArgs ?? {}) }),
  //   mcpFields: { example_file_id: z.string().optional() },
  //   matchesMcpInput: input => input.example_file_id !== undefined,
  //   buildMcpArgs: input => ({ file_id: input.example_file_id, directory: input.directory }),
  // },
  // Optional: reviewed remote writes (gated by profile write policy & explicit confirmation; never include quizzes/raw HTTP).
  // writeTools: [
  //   { name: 'example_upload_draft', tier: 'draft', category: 'upload', reversible: true, requiresConfirm: false, description: 'Upload a private draft file.' },
  //   { name: 'example_submit_assignment', tier: 'submit', category: 'submit', reversible: false, requiresConfirm: true, description: 'Submit an assignment after explicit confirmation.' },
  // ],
  // writeActions: {
  //   upload: input => ({ tool: 'example_upload_draft', args: { file_path: input.filePath } }),
  //   submit: input => ({ tool: 'example_submit_assignment', args: { assignment_id: input.assignment } }),
  // },
  discovery: {
    mode: 'preset-and-manual',
    sourceId: 'example-directory',
    note: 'Example LMS supports local presets and manual HTTPS URL configuration.',
    // For platforms with a public unauthenticated directory API, set mode: 'online-directory' and provide searchOnline(query, fetcher).
  },
  // Optional: URL heuristics and safe unauthenticated public probes (automatically wires `lms detect`, `lms setup --url`, `lms profiles attach --url`, and `lms_school_detect`).
  // detect: {
  //   matchUrl: parsed => (/^example\./.test(parsed.hostname) ? { baseUrl: parsed.origin, confidence: 'high', reason: 'Matched Example LMS hostname.' } : null),
  //   matchRootResponse: ({ cookies }) => (cookies.includes('example_session') ? { reason: 'Matched Example LMS cookie.' } : null),
  //   probes: [{ path: '/api/public/version', match: ({ ok, body }) => (ok && /"example"/.test(body) ? { reason: 'Matched Example LMS public version endpoint.' } : null) }],
  // },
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
