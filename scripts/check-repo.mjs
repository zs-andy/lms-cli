#!/usr/bin/env node
// Fast, zero-dependency repository hygiene check:
// 1. Verifies synchronized versions across package.json, package-lock.json, src/version.ts,
//    Codex plugin manifest, and Claude Code plugin manifest.
// 2. Validates marketplace JSON files and referenced plugin paths.
// 3. Verifies every relative Markdown link resolves to an existing file in the repository.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const errors = [];
const fail = msg => errors.push(msg);

const readJson = rel => {
  const full = join(root, rel);
  try {
    return JSON.parse(readFileSync(full, 'utf8'));
  } catch (err) {
    fail(`Invalid JSON in ${rel}: ${err.message}`);
    return null;
  }
};

// 1. Version synchronization
const pkg = readJson('package.json');
const lock = readJson('package-lock.json');
const codexPlugin = readJson('plugins/lms-cli/.codex-plugin/plugin.json');
const claudePlugin = readJson('plugins/lms-cli-claude/.claude-plugin/plugin.json');
const versionTs = readFileSync(join(root, 'src/version.ts'), 'utf8');
const versionMatch = versionTs.match(/VERSION\s*=\s*['"]([^'"]+)['"]/);

if (!pkg?.version) fail('package.json missing version');
const expected = pkg?.version;
if (expected) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(expected)) fail(`package.json version is not valid SemVer: ${expected}`);
  if (lock?.version !== expected) fail(`package-lock.json version (${lock?.version}) != package.json (${expected})`);
  if (lock?.packages?.['']?.version !== expected) fail(`package-lock.json packages[""].version (${lock?.packages?.['']?.version}) != package.json (${expected})`);
  if (versionMatch?.[1] !== expected) fail(`src/version.ts VERSION (${versionMatch?.[1]}) != package.json (${expected})`);
  if (codexPlugin?.version !== expected) fail(`plugins/lms-cli/.codex-plugin/plugin.json version (${codexPlugin?.version}) != package.json (${expected})`);
  if (claudePlugin?.version !== expected) fail(`plugins/lms-cli-claude/.claude-plugin/plugin.json version (${claudePlugin?.version}) != package.json (${expected})`);
}

// 2. Marketplace manifests
for (const rel of ['.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json']) {
  const manifest = readJson(rel);
  if (!manifest || !Array.isArray(manifest.plugins) || manifest.plugins.length === 0) {
    fail(`${rel}: missing or empty plugins array`);
    continue;
  }
  for (const entry of manifest.plugins) {
    const src = typeof entry.source === 'string' ? entry.source : entry.source?.path;
    if (!src) {
      fail(`${rel}: plugin entry ${entry.name ?? '(unnamed)'} missing source path`);
      continue;
    }
    const target = resolve(root, src);
    if (!existsSync(target)) fail(`${rel}: referenced plugin path does not exist: ${src}`);
  }
}

// 2a. Plugin SKILL.md structural & safety parity (Codex vs Claude Code)
{
  const codexSkill = readFileSync(join(root, 'plugins/lms-cli/skills/lms-query/SKILL.md'), 'utf8');
  const claudeSkill = readFileSync(join(root, 'plugins/lms-cli-claude/skills/lms-query/SKILL.md'), 'utf8');
  const headings = text => text.split(/\r?\n/).filter(l => l.startsWith('## ')).map(l => l.trim());
  const codexH = headings(codexSkill);
  const claudeH = headings(claudeSkill);
  if (JSON.stringify(codexH) !== JSON.stringify(claudeH)) {
    fail(`Plugin SKILL.md headings diverged between Codex (${codexH.join(' | ')}) and Claude Code (${claudeH.join(' | ')})`);
  }
  const requiredTokens = [
    'lms_school_detect',
    'lms_profile_attach',
    'lms_download_file',
    'lms_write',
    'lms_audit_list',
    'lms_overview',
    'lms_batch',
    'lms_auth_wait',
    'dry_run',
    'confirm',
  ];
  for (const [label, content] of [['Codex SKILL.md', codexSkill], ['Claude Code SKILL.md', claudeSkill]]) {
    for (const token of requiredTokens) {
      if (!content.includes(token)) fail(`${label} is missing required tool/safety token "${token}"`);
    }
  }
}

// 2b. Bundled school catalog schema check (src/data/schools.json)
const registryTs = readFileSync(join(root, 'src/platforms/registry.ts'), 'utf8');
const regMatch = registryTs.match(/export\s+const\s+platformDefinitions\s*=\s*\[([^\]]+)\]/);
const registeredPlatforms = new Set(
  (regMatch?.[1] ?? '').split(',').map(s => s.trim()).filter(Boolean),
);
const subpathPlatforms = new Set();
for (const pid of registeredPlatforms) {
  const metaPath = join(root, 'src/platforms', pid, 'index.ts');
  if (existsSync(metaPath) && /supportsSubpath\s*:\s*true\b/.test(readFileSync(metaPath, 'utf8'))) {
    subpathPlatforms.add(pid);
  }
}
const RESERVED_SUBPATH_SEGMENTS = new Set([
  'login', 'logout', 'auth', 'sso', 'saml', 'adfs', 'oidc', 'oauth',
  'my', 'course', 'courses', 'mod', 'admin', 'webservice', 'lib', 'api',
  'learn', 'webapps', 'ultra', 'files', 'user', 'users', 'calendar', 'grade', 'grades',
  'blocks', 'local', 'theme', 'enrol', 'message', 'report', 'pluginfile.php', 'draftfile.php',
]);

const schoolCatalog = readJson('src/data/schools.json');
if (!schoolCatalog || schoolCatalog.version !== 1 || !Array.isArray(schoolCatalog.schools) || schoolCatalog.schools.length === 0) {
  fail('src/data/schools.json: expected { version: 1, schools: [...] } with at least one school entry');
} else {
  const seenSchoolIds = new Set();
  for (const entry of schoolCatalog.schools) {
    if (!entry || typeof entry !== 'object') {
      fail('src/data/schools.json: invalid school entry');
      continue;
    }
    if (typeof entry.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(entry.id) || seenSchoolIds.has(entry.id)) {
      fail(`src/data/schools.json: invalid or duplicate school id "${entry.id}"`);
    } else {
      seenSchoolIds.add(entry.id);
    }
    if (typeof entry.label !== 'string' || !entry.label.trim()) {
      fail(`src/data/schools.json (${entry.id}): label is required`);
    }
    if (entry.aliases !== undefined && (!Array.isArray(entry.aliases) || entry.aliases.some(a => typeof a !== 'string' || !a.trim()))) {
      fail(`src/data/schools.json (${entry.id}): aliases must be an array of non-empty strings`);
    }
    if (entry.region !== undefined && (typeof entry.region !== 'string' || !/^[A-Z]{2}$/.test(entry.region))) {
      fail(`src/data/schools.json (${entry.id}): region must be a 2-letter uppercase country/region code (e.g. HK, GB, CN)`);
    }
    if (entry.reference !== undefined) {
      try {
        const refUrl = new URL(entry.reference);
        if (refUrl.protocol !== 'https:' || refUrl.username || refUrl.password) throw new Error();
      } catch {
        fail(`src/data/schools.json (${entry.id}): reference must be a valid HTTPS URL without credentials`);
      }
    }
    try {
      new Intl.DateTimeFormat('en', { timeZone: entry.timezone });
    } catch {
      fail(`src/data/schools.json (${entry.id}): invalid IANA timezone "${entry.timezone}"`);
    }
    const platformEntries = entry.platforms && typeof entry.platforms === 'object' ? Object.entries(entry.platforms) : [];
    if (!platformEntries.length) {
      fail(`src/data/schools.json (${entry.id}): at least one platform URL is required`);
    }
    for (const [platform, rawUrl] of platformEntries) {
      if (registeredPlatforms.size > 0 && !registeredPlatforms.has(platform)) {
        fail(`src/data/schools.json (${entry.id}.${platform}): unknown platform "${platform}" (registered: ${[...registeredPlatforms].join(', ')})`);
        continue;
      }
      if (typeof rawUrl !== 'string' || !rawUrl.startsWith('https://')) {
        fail(`src/data/schools.json (${entry.id}.${platform}): URL must use https://`);
        continue;
      }
      try {
        const u = new URL(rawUrl);
        if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) {
          fail(`src/data/schools.json (${entry.id}.${platform}): URL must not contain credentials, query string, or fragment`);
        } else if (!subpathPlatforms.has(platform) && u.pathname !== '/') {
          fail(`src/data/schools.json (${entry.id}.${platform}): ${platform} URL must be a root HTTPS origin with no path`);
        } else if (subpathPlatforms.has(platform) && u.pathname !== '/') {
          const segs = u.pathname.replace(/\/+$/, '').slice(1).split('/');
          if (segs.length > 3 || segs.some(seg => RESERVED_SUBPATH_SEGMENTS.has(seg.toLowerCase()) || /\.(?:php|html?|aspx?|jsp)$/i.test(seg))) {
            fail(`src/data/schools.json (${entry.id}.${platform}): subpath must be a clean 1-3 segment base path (not a login/course path)`);
          }
        }
      } catch {
        fail(`src/data/schools.json (${entry.id}.${platform}): invalid URL "${rawUrl}"`);
      }
    }
  }
}

// 3. Relative Markdown links
function collectMarkdown(dir, results = []) {
  for (const name of readdirSync(dir)) {
    if (['.git', 'node_modules', 'dist', 'release', 'release-cli', 'vendor'].includes(name)) continue;
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) collectMarkdown(full, results);
    else if (name.endsWith('.md')) results.push(full);
  }
  return results;
}

const mdFiles = collectMarkdown(root);
let checkedLinks = 0;

for (const file of mdFiles) {
  const relFile = relative(root, file);
  const raw = readFileSync(file, 'utf8');
  // Strip fenced code blocks and inline code spans before scanning links
  const stripped = raw
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '');
  const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of stripped.matchAll(linkRe)) {
    const href = match[1];
    if (!href || /^(?:https?:|mailto:|tel:|data:|#)/i.test(href)) continue;
    const clean = decodeURIComponent(href.split('#')[0].split('?')[0]);
    if (!clean) continue;
    checkedLinks++;
    const resolvedTarget = clean.startsWith('/') ? join(root, clean.slice(1)) : resolve(dirname(file), clean);
    if (!existsSync(resolvedTarget)) {
      fail(`${relFile}: broken relative link -> ${href}`);
    }
  }
}

if (errors.length > 0) {
  console.error(`Repository hygiene check failed (${errors.length} issue${errors.length === 1 ? '' : 's'}):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`Repository hygiene passed: version ${expected} synced across 6 files; ${checkedLinks} relative links verified across ${mdFiles.length} Markdown files.`);
