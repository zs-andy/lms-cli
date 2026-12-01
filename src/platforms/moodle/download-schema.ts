import { z } from 'zod';

export const MoodleDownloadShape = {
  file_url: z.string().url().describe('Moodle file URL on your configured school host (from moodle_get_course_contents)'),
  directory: z.string().min(1).describe('Absolute local directory in which to save the original file'),
  filename: z.string().min(1).optional().describe('Optional destination filename only, without a directory'),
  on_conflict: z.enum(['rename', 'error']).default('rename').describe('Preserve existing files; rename the new file by default'),
  max_bytes: z.number().int().min(1).max(1024 * 1024 * 1024).default(512 * 1024 * 1024).describe('Maximum download bytes; default 512 MiB, maximum 1 GiB'),
};
