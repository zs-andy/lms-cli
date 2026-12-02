import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Platform } from '../config.js';
import { withBackend } from '../backend.js';
import { LmsError } from '../errors.js';
import { getPlatform, platformIds } from '../platforms/registry.js';
import { listAudit } from '../audit.js';
import { collect, parseJsonObject, pickTargetPlatform, type CliContext } from './shared.js';

export function registerWriteCommands(ctx: CliContext) {
  const { program, profileId, out } = ctx;

  program.command('write <tool>')
    .description('Call an exact, reviewed remote write tool (requires profile opt-in via `lms profiles writes`)')
    .option('--args <json>', 'Arguments matching the write tool schema', '{}')
    .option('--dry-run', 'Validate schema, write policy, and local file SHA-256 without modifying the LMS')
    .option('--confirm', 'Explicitly confirm irreversible submission or discussion reply')
    .action(async (tool, o) => out(await withBackend(profileId(), (b, p) => b.write(p, tool, parseJsonObject(o.args), {
      dryRun: Boolean(o.dryRun),
      confirm: Boolean(o.confirm),
    }))));

  program.command('upload <file>')
    .description('Upload a local file via the target platform\'s declared upload action')
    .option('--platform <name>', `${platformIds.join(' / ')}`)
    .option('--course <id>', 'Course ID (when staging for a submission)')
    .option('--assignment <id>', 'Assignment ID (when staging for a submission)')
    .option('--folder <path>', 'Personal folder path when supported')
    .option('--itemid <id>', 'Existing draft area item ID when supported')
    .option('--filename <name>', 'Optional remote filename override')
    .option('--args <json>', 'Optional platform-specific extra upload arguments', '{}')
    .option('--dry-run', 'Validate file size, SHA-256, and policy without uploading')
    .action(async (file, o) => {
      const filePath = resolve(file);
      out(await withBackend(profileId(), async (b, p) => {
        const target = pickTargetPlatform(p, o.platform);
        const handler = getPlatform(target).writeActions?.upload;
        if (!handler) throw new LmsError('UPLOAD_UNSUPPORTED', `File upload shortcut is not available for ${target}.`);
        const resolved = handler({
          filePath,
          course: o.course,
          assignment: o.assignment,
          folder: o.folder,
          itemid: o.itemid,
          filename: o.filename,
          extraArgs: parseJsonObject(o.args),
        });
        return b.write(p, resolved.tool, resolved.args, { dryRun: Boolean(o.dryRun) });
      }));
    });

  program.command('submit')
    .description('Stage a draft or submit an assignment via the target platform\'s declared submit action')
    .option('--platform <name>', `${platformIds.join(' / ')}`)
    .option('--course <id>', 'Course ID (when required by the platform)')
    .requiredOption('--assignment <id>', 'Assignment / grade column ID')
    .option('--file <path>', 'Local file path to upload and attach (repeatable)', collect, [])
    .option('--file-id <id>', 'Pre-uploaded file ID (repeatable)', collect, [])
    .option('--draft-itemid <id>', 'Pre-uploaded draft area item ID')
    .option('--text <text>', 'Text/HTML submission content')
    .option('--text-file <path>', 'Read submission text from a local UTF-8 file')
    .option('--url <url>', 'Submission URL')
    .option('--comment <text>', 'Optional submission comment')
    .option('--draft', 'Save as draft / stage without final submission')
    .option('--allow-resubmit', 'Allow overwriting an existing submission')
    .option('--args <json>', 'Optional platform-specific extra submit arguments', '{}')
    .option('--dry-run', 'Preview and validate without modifying the LMS')
    .option('--confirm', 'Explicitly confirm final submission')
    .action(async o => {
      const bodyText = o.textFile ? await readFile(resolve(o.textFile), 'utf8') : o.text;
      const filePaths = (o.file as string[]).map(f => resolve(f));
      const fileIds = (o.fileId as string[]).map(Number);
      out(await withBackend(profileId(), async (b, p) => {
        const target = pickTargetPlatform(p, o.platform);
        const handler = getPlatform(target).writeActions?.submit;
        if (!handler) throw new LmsError('UNSUPPORTED_PLATFORM', `Submit shortcut is not configured for ${target}; use \`lms write <tool>\`.`);
        const resolved = handler({
          course: o.course,
          assignment: o.assignment,
          filePaths,
          fileIds,
          draftItemId: o.draftItemid,
          text: bodyText,
          url: o.url,
          comment: o.comment,
          draft: Boolean(o.draft),
          allowResubmit: Boolean(o.allowResubmit),
          extraArgs: parseJsonObject(o.args),
        });
        return b.write(p, resolved.tool, resolved.args, { dryRun: Boolean(o.dryRun), confirm: Boolean(o.confirm) });
      }));
    });

  program.command('reply')
    .description('Post a reply to a course discussion via the target platform\'s declared reply action (requires --confirm)')
    .option('--platform <name>', `${platformIds.join(' / ')}`)
    .option('--course <id>', 'Course ID (when required by the platform)')
    .option('--topic <id>', 'Discussion topic ID')
    .option('--entry <id>', 'Optional parent entry ID for nested reply')
    .option('--post <id>', 'Parent forum post ID')
    .option('--subject <text>', 'Reply subject')
    .requiredOption('--message <text>', 'Reply message content')
    .option('--args <json>', 'Optional platform-specific extra reply arguments', '{}')
    .option('--dry-run', 'Validate without posting')
    .option('--confirm', 'Explicitly confirm posting this public course reply')
    .action(async o => {
      out(await withBackend(profileId(), async (b, p) => {
        const target = pickTargetPlatform(p, o.platform);
        const handler = getPlatform(target).writeActions?.reply;
        if (!handler) throw new LmsError('UNSUPPORTED_PLATFORM', `Discussion replies are not supported for ${target}.`);
        const resolved = handler({
          course: o.course,
          topic: o.topic,
          entry: o.entry,
          post: o.post,
          subject: o.subject,
          message: o.message,
          extraArgs: parseJsonObject(o.args),
        });
        return b.write(p, resolved.tool, resolved.args, { dryRun: Boolean(o.dryRun), confirm: Boolean(o.confirm) });
      }));
    });

  program.command('audit')
    .description('Inspect sanitized local write receipts (never stores credentials or message bodies)')
    .command('list')
    .option('--platform <name>', `${platformIds.join(' / ')}`)
    .option('--limit <n>', 'Max entries (1-200)', '50')
    .action(async o => out({
      ok: true,
      entries: await listAudit({
        profile: profileId(),
        platform: o.platform ? Platform.parse(o.platform) : undefined,
        limit: Number(o.limit),
      }),
    }));
}
