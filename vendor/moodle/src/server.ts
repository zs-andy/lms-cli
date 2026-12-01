import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { MoodleClient, MoodleError } from './client.js';
import { saveMoodleFile } from './download.js';
import { MoodleDownloadShape } from '../../../src/platforms/moodle/download-schema.js';

export const SERVER_NAME = 'moodle-mcp';
export const SERVER_VERSION = '0.2.0';

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

function jsonResult(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function guard<A>(fn: (client: MoodleClient, args: A) => Promise<unknown>, clientFactory: () => MoodleClient) {
  return async (args: A): Promise<ToolResult> => {
    try {
      return jsonResult(await fn(clientFactory(), args));
    } catch (err) {
      const message = err instanceof MoodleError ? err.message : err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
    }
  };
}

/**
 * Builds the strictly read-only Moodle MCP server without touching the network
 * or credentials so offline `tools/list` handshakes work before sign-in.
 */
export function createServer(clientFactory: () => MoodleClient = () => MoodleClient.fromEnvironment()): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    'moodle_get_profile',
    {
      title: 'Get authenticated Moodle user and site info',
      description: 'Read basic identity and site metadata for the signed-in Moodle account. Read-only.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    guard((client) => client.getSiteInfo(), clientFactory),
  );

  server.registerTool(
    'moodle_list_courses',
    {
      title: 'List enrolled Moodle courses',
      description: 'List Moodle courses for the signed-in user with optional timeline classification and cap.',
      inputSchema: {
        classification: z.enum(['all', 'inprogress', 'future', 'past']).optional().describe('Course timeline filter (default: all).'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum number of courses to return (default: 50, max: 100).'),
      },
      annotations: READ_ONLY,
    },
    guard((client, args: { classification?: 'all' | 'inprogress' | 'future' | 'past'; limit?: number }) =>
      client.listCourses(args), clientFactory),
  );

  server.registerTool(
    'moodle_get_course_contents',
    {
      title: 'Get Moodle course sections and resources',
      description: 'Read sections, activities, links, and file metadata in one Moodle course.',
      inputSchema: {
        course_id: z.number().int().positive().describe('Numeric Moodle course ID from moodle_list_courses.'),
      },
      annotations: READ_ONLY,
    },
    guard((client, args: { course_id: number }) => client.getCourseContents(args.course_id), clientFactory),
  );

  server.registerTool(
    'moodle_list_assignments',
    {
      title: 'List Moodle assignments',
      description: 'List assignments with ISO-8601 UTC due dates across enrolled courses or one specific course.',
      inputSchema: {
        course_id: z.number().int().positive().optional().describe('Optional numeric Moodle course ID to filter by.'),
      },
      annotations: READ_ONLY,
    },
    guard((client, args: { course_id?: number }) => client.listAssignments(args.course_id), clientFactory),
  );

  server.registerTool(
    'moodle_list_calendar_events',
    {
      title: 'List Moodle calendar events',
      description: 'List bounded upcoming or recent Moodle calendar events with explicit UTC timestamps.',
      inputSchema: {
        days_ahead: z.number().int().min(1).max(90).optional().describe('Days ahead to query (default: 14, max: 90).'),
        days_back: z.number().int().min(0).max(30).optional().describe('Days back to include (default: 0, max: 30).'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum number of events (default: 50, max: 50).'),
      },
      annotations: READ_ONLY,
    },
    guard((client, args: { days_ahead?: number; days_back?: number; limit?: number }) =>
      client.listCalendarEvents({ daysAhead: args.days_ahead, daysBack: args.days_back, limit: args.limit }), clientFactory),
  );

  server.registerTool(
    'moodle_list_forums',
    {
      title: 'List Moodle forums and announcement boards',
      description: 'List course forums (including type="news" announcement forums) for enrolled courses or one course.',
      inputSchema: {
        course_id: z.number().int().positive().optional().describe('Optional numeric Moodle course ID to filter by.'),
      },
      annotations: READ_ONLY,
    },
    guard((client, args: { course_id?: number }) => client.listForums(args.course_id), clientFactory),
  );

  server.registerTool(
    'moodle_list_discussions',
    {
      title: 'List discussions in a Moodle forum',
      description: 'Read bounded discussion topics and excerpts from one Moodle forum (strictly read-only).',
      inputSchema: {
        forum_id: z.number().int().positive().describe('Numeric Moodle forum ID from moodle_list_forums.'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum discussions to return (default: 20, max: 50).'),
      },
      annotations: READ_ONLY,
    },
    guard((client, args: { forum_id: number; limit?: number }) => client.listDiscussions(args.forum_id, args.limit), clientFactory),
  );

  server.registerTool(
    'moodle_get_grades',
    {
      title: 'Get Moodle grade items for a course',
      description: 'Read grade items, scores, percentages, and instructor feedback for the signed-in student in one course.',
      inputSchema: {
        course_id: z.number().int().positive().describe('Numeric Moodle course ID from moodle_list_courses.'),
      },
      annotations: READ_ONLY,
    },
    guard((client, args: { course_id: number }) => client.getGrades(args.course_id), clientFactory),
  );

  server.registerTool(
    'moodle_list_announcements',
    {
      title: 'List Moodle course announcements',
      description: 'Read recent posts from course announcement (type="news") forums with bounded limits and explicit coverage notes.',
      inputSchema: {
        course_id: z.number().int().positive().optional().describe('Optional numeric Moodle course ID.'),
        limit: z.number().int().min(1).max(25).optional().describe('Maximum announcements per course (default: 10, max: 25).'),
        max_courses: z.number().int().min(1).max(10).optional().describe('Maximum courses to scan (default: 10, max: 10).'),
      },
      annotations: READ_ONLY,
    },
    guard((client, args: { course_id?: number; limit?: number; max_courses?: number }) =>
      client.listAnnouncements({ courseId: args.course_id, limit: args.limit, maxCourses: args.max_courses }), clientFactory),
  );

  server.registerTool(
    'moodle_download_file',
    {
      title: 'Save an original Moodle course file locally',
      description: 'Download one authorized Moodle pluginfile to an absolute local directory. Streams original bytes, validates PDF/HTML and size, preserves existing files, and returns path, bytes, and SHA-256. No remote changes.',
      inputSchema: MoodleDownloadShape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    guard((client, args: { file_url: string; directory: string; filename?: string; on_conflict?: 'rename' | 'error'; max_bytes?: number }) =>
      saveMoodleFile(client, args), clientFactory),
  );

  server.registerTool(
    'moodle_upload_draft_file',
    {
      title: 'Upload a local file to your private Moodle draft area',
      description: 'Upload a local file into the signed-in user\'s private Moodle draft area (invisible to instructors). Returns a draft itemid usable with moodle_save_assignment_draft or moodle_submit_assignment. Requires profile write mode "draft" or "standard".',
      inputSchema: {
        file_path: z.string().min(1).describe('Absolute path to the local file to upload.'),
        itemid: z.number().int().min(0).optional().describe('Optional existing draft itemid to append multiple files to the same draft area.'),
        filename: z.string().min(1).max(220).optional().describe('Optional remote filename override (no directory separators).'),
        repo_id: z.number().int().positive().optional().describe('Optional upload repository ID for cookie session mode (defaults to 4).'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    guard((client, args: { file_path: string; itemid?: number; filename?: string; repo_id?: number }) =>
      client.uploadDraftFile(args), clientFactory),
  );

  server.registerTool(
    'moodle_save_assignment_draft',
    {
      title: 'Save text and/or draft files onto a Moodle assignment',
      description: 'Save online text and/or draft files (by draft_itemid or local file_paths) to a Moodle assignment via mod_assign_save_submission. Requires profile write mode "draft" or "standard".',
      inputSchema: {
        assignment_id: z.number().int().positive().describe('Numeric Moodle assignment ID from moodle_list_assignments.'),
        text: z.string().min(1).optional().describe('Optional online text submission content (HTML or plain text).'),
        text_format: z.number().int().min(0).max(4).optional().describe('Moodle text format (1=HTML default, 0=Moodle, 2=Plain, 4=Markdown).'),
        draft_itemid: z.number().int().positive().optional().describe('Optional pre-uploaded draft area itemid from moodle_upload_draft_file.'),
        file_paths: z.array(z.string().min(1)).max(10).optional().describe('Optional absolute local file paths to upload into a draft area and attach.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    guard((client, args: { assignment_id: number; text?: string; text_format?: number; draft_itemid?: number; file_paths?: string[] }) =>
      client.saveAssignmentDraft(args), clientFactory),
  );

  server.registerTool(
    'moodle_submit_assignment',
    {
      title: 'Submit a Moodle assignment for grading',
      description: 'Finalize a Moodle assignment submission via mod_assign_submit_for_grading (optionally saving text/files first). Visible to instructors immediately. Requires profile write mode "standard" and confirm: true.',
      inputSchema: {
        assignment_id: z.number().int().positive().describe('Numeric Moodle assignment ID from moodle_list_assignments.'),
        text: z.string().min(1).optional().describe('Optional online text to save before submitting.'),
        text_format: z.number().int().min(0).max(4).optional().describe('Optional Moodle text format (default 1=HTML).'),
        draft_itemid: z.number().int().positive().optional().describe('Optional draft area itemid to attach before submitting.'),
        file_paths: z.array(z.string().min(1)).max(10).optional().describe('Optional absolute local file paths to upload and attach before submitting.'),
        accept_submission_statement: z.boolean().optional().describe('Accept the course submission statement (default true).'),
        confirm: z.boolean().optional().describe('Must be true after explicit user confirmation.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    guard((client, args: { assignment_id: number; text?: string; text_format?: number; draft_itemid?: number; file_paths?: string[]; accept_submission_statement?: boolean; confirm?: boolean }) =>
      client.submitAssignment(args), clientFactory),
  );

  server.registerTool(
    'moodle_reply_discussion',
    {
      title: 'Post a reply to a Moodle forum discussion',
      description: 'Reply to an existing Moodle forum post via mod_forum_add_discussion_post. Visible to course participants immediately. Requires profile write mode "standard" and confirm: true.',
      inputSchema: {
        post_id: z.number().int().positive().describe('Numeric parent Moodle forum post ID to reply to.'),
        subject: z.string().min(1).max(255).describe('Reply subject line.'),
        message: z.string().min(1).max(20000).describe('Reply message text or simple HTML.'),
        confirm: z.boolean().optional().describe('Must be true after explicit user confirmation.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    guard((client, args: { post_id: number; subject: string; message: string; confirm?: boolean }) =>
      client.replyDiscussion(args), clientFactory),
  );

  return server;
}
