import { listPresets, stateHome, type Platform } from './config.js';
import { LmsError } from './errors.js';
import { platformDefinitions, platformIds } from './platforms/registry.js';
import { loadCustomSchoolCatalog } from './school-catalog.js';
import { CANVAS_DIRECTORY, directoryOrigin } from './platforms/canvas/discovery.js';

export { CANVAS_DIRECTORY, directoryOrigin };

const unsafeText = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
export type SchoolMatch = {
  id: string; name: string; source: string;
  platforms: Partial<Record<Platform, string>>; timezone?: string; region?: string; authHint?: string;
};
export type SchoolSearchOptions = { platform?: Platform; offline?: boolean };
export type SchoolSearchResult = {
  ok: true; query: string; matches: SchoolMatch[]; partial: boolean;
  sources: Array<{ source: string; status: 'ok' | 'offline' | 'unavailable' | 'unsupported'; message: string }>;
  note: string;
};

function queryText(input: string): string {
  if (typeof input !== 'string' || unsafeText.test(input)) throw new LmsError('BAD_INPUT', '请输入学校名称或域名，不含控制字符。');
  const query = input.normalize('NFKC').trim();
  if (query.length < 2 || query.length > 120 || /[\/@?#:]/.test(query)) throw new LmsError('BAD_INPUT', '搜索词需为 2–120 个字符的学校名称或域名；平台网址请通过手动配置输入。');
  return query;
}

export async function searchSchools(input: string, options: SchoolSearchOptions = {}, fetcher: typeof fetch = fetch): Promise<SchoolSearchResult> {
  const query = queryText(input);
  if (options.platform && !platformIds.includes(options.platform)) throw new LmsError('BAD_INPUT', `学校搜索支持 ${platformIds.join('、')}。`);
  const needle = query.toLocaleLowerCase();
  const matches: SchoolMatch[] = [];
  const allPresets = await listPresets();
  for (const preset of allPresets) {
    const { label, timezone } = preset.profile;
    const origins = Object.fromEntries(
      Object.entries(preset.profile).filter(([key, value]) => typeof value === 'string' && (platformIds as readonly string[]).includes(key) && (!options.platform || key === options.platform)),
    ) as SchoolMatch['platforms'];
    const haystack = [preset.name, label, ...preset.aliases, ...(preset.region ? [preset.region] : []), ...Object.values(origins)];
    if (Object.keys(origins).length && haystack.some(value => value.toLocaleLowerCase().includes(needle))) {
      matches.push({
        id: `${preset.source === 'custom-catalog' ? 'custom' : 'preset'}:${preset.name}`,
        name: label,
        source: preset.source === 'custom-catalog' ? 'custom-catalog' : 'preset',
        platforms: origins,
        timezone,
        ...(preset.region ? { region: preset.region } : {}),
        ...(preset.authHint ? { authHint: preset.authHint } : {}),
      });
    }
  }

  const sources: SchoolSearchResult['sources'] = [{ source: 'preset', status: 'ok', message: '随 CLI 分发的数据化学校配置（src/data/schools.json）。' }];
  const customStatus = await loadCustomSchoolCatalog(stateHome());
  if (customStatus.status === 'ok') {
    sources.push({ source: 'custom-catalog', status: 'ok', message: customStatus.message });
  } else if (customStatus.status === 'invalid') {
    sources.push({ source: 'custom-catalog', status: 'unavailable', message: customStatus.message });
  }

  const targetPlatforms = options.platform
    ? platformDefinitions.filter(p => p.id === options.platform)
    : platformDefinitions;

  for (const def of targetPlatforms) {
    if (def.discovery?.mode === 'online-directory' && def.discovery.searchOnline) {
      if (options.offline) {
        sources.push({ source: def.discovery.sourceId, status: 'offline', message: '已关闭联网搜索，仅显示本地预设。' });
      } else {
        try {
          const rows = await def.discovery.searchOnline(query, fetcher);
          for (const row of rows.slice(0, 20)) {
            if (!row || !row.name || !row.url || unsafeText.test(row.name)) continue;
            matches.push({
              id: row.id,
              name: row.name,
              source: def.discovery.sourceId,
              platforms: { [def.id]: row.url } as SchoolMatch['platforms'],
              ...(row.timezone ? { timezone: row.timezone } : {}),
              ...(row.region ? { region: row.region } : {}),
              ...(row.authHint ? { authHint: row.authHint } : {}),
            });
          }
          sources.push({ source: def.discovery.sourceId, status: 'ok', message: def.discovery.note });
        } catch {
          sources.push({
            source: def.discovery.sourceId,
            status: 'unavailable',
            message: def.discovery.unavailableMessage ?? `${def.label} 在线目录暂时不可用；可重试、选择本地预设或手动输入学校网址。`,
          });
        }
      }
    } else {
      const sourceId = def.discovery?.sourceId ?? `${def.id}-directory`;
      const note = def.discovery?.note ?? `${def.label} 目前提供本地预设搜索和手动网址接入；未接入公开在线目录。`;
      sources.push({ source: sourceId, status: 'unsupported', message: note });
    }
  }

  return { ok: true, query, matches, sources, partial: sources.some(s => s.status !== 'ok'), note: '搜索结果用于发现学校网址，不代表兼容性验证。保存前请核对学校和域名；授权后运行连接检查。同一站点的登录方式由学校页面选择。' };
}
