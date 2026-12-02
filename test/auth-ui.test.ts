import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorizationHTML, oauthCallbackHTML, resolveAcceptLanguageLocale, resolveUiLocale, type AuthUiLocale, type OAuthCallbackPageKind } from '../src/auth/ui.js';
import { readSavedUiLocale, saveUiLocale } from '../src/auth/ui-prefs.js';
import enLocale from '../src/auth/locales/en.json' with { type: 'json' };
import zhHansLocale from '../src/auth/locales/zh-Hans.json' with { type: 'json' };
import { runInNewContext } from 'node:vm';
import type { Profile } from '../src/config.js';

function tagBody(html: string, tag: string): string {
  const lower = html.toLowerCase();
  const start = lower.indexOf(`<${tag}`);
  assert.notEqual(start, -1, `missing <${tag}>`);
  const contentStart = html.indexOf('>', start) + 1;
  const end = lower.indexOf(`</${tag}>`, contentStart);
  assert.notEqual(end, -1, `missing </${tag}>`);
  return html.slice(contentStart, end);
}

function stripElement(html: string, tag: string): string {
  let out = html;
  for (;;) {
    const lower = out.toLowerCase();
    const start = lower.indexOf(`<${tag}`);
    if (start === -1) return out;
    const end = lower.indexOf(`</${tag}>`, start);
    out = end === -1 ? out.slice(0, start) : out.slice(0, start) + out.slice(end + tag.length + 3);
  }
}

function visibleText(html: string): string {
  const stripped = stripElement(stripElement(html, 'style'), 'script');
  let out = '';
  let i = 0;
  while (i < stripped.length) {
    const lt = stripped.indexOf('<', i);
    if (lt === -1) { out += stripped.slice(i); break; }
    const gt = stripped.indexOf('>', lt + 1);
    if (gt === -1) { out += stripped.slice(i); break; }
    out += stripped.slice(i, lt) + ' ';
    i = gt + 1;
  }
  return out;
}

test('authorization page uses monochrome lms-cli brand, bilingual toggle, and a fresh CSP nonce', () => {
  const htmlEn = authorizationHTML('en');
  const htmlZh = authorizationHTML('zh-Hans');
  const css = tagBody(htmlEn, 'style');
  const visibleEn = visibleText(htmlEn);
  const visibleZh = visibleText(htmlZh);
  assert.deepEqual([...new Set(css.match(/#[\da-f]{3,8}\b/gi))].sort(), ['#000', '#fff']);
  assert.match(visibleEn, /lms-cli/);
  assert(visibleEn.includes(enLocale.startLogin));
  assert(visibleZh.includes(zhHansLocale.startLogin));
  assert.doesNotMatch(visibleEn, /PolyU|cookie|token/i);
  assert.doesNotMatch(visibleZh, /PolyU|cookie|token/i);
  assert.equal((htmlEn.match(/<button\b/g) ?? []).length, 3);
  assert.equal((htmlEn.match(/<select\b/g) ?? []).length, 2);
  assert.match(htmlEn, /role="status"/);
  assert.match(htmlEn, /window\.lms\.login\(school\.value,platform\.value\)/);
  assert.notEqual(htmlEn, authorizationHTML('en'), 'Each page must receive a fresh script nonce');
  assert.equal(resolveUiLocale('zh-CN'), 'zh-Hans');
  assert.equal(resolveUiLocale('zh_CN'), 'zh-Hans');
  assert.equal(resolveUiLocale('zh_CN.UTF-8'), 'zh-Hans');
  assert.equal(resolveUiLocale('zh_Hans_CN'), 'zh-Hans');
  assert.equal(resolveUiLocale('zh_HK.UTF-8'), 'zh-Hans');
  assert.equal(resolveUiLocale('zh-CN@euro'), 'zh-Hans');
  assert.equal(resolveUiLocale('zh'), 'zh-Hans');
  assert.equal(resolveUiLocale('en-US'), 'en');
  assert.equal(resolveUiLocale('en_US.UTF-8'), 'en');
  assert.equal(resolveUiLocale('zhu'), 'en');
  assert.equal(resolveUiLocale(undefined), 'en');
  assert.equal(resolveAcceptLanguageLocale('zh-CN,zh;q=0.9,en;q=0.8'), 'zh-Hans');
  assert.equal(resolveAcceptLanguageLocale('en-US,en;q=0.9,zh-CN;q=0.8'), 'en');
  assert.equal(resolveAcceptLanguageLocale('en-US;q=0.5, zh-CN;q=0.9'), 'zh-Hans');
  assert.equal(resolveAcceptLanguageLocale('zh_CN;q=0.8, fr-FR;q=1.0'), 'zh-Hans');
  assert.equal(resolveAcceptLanguageLocale('zh-CN;q=0, en-US;q=0.5'), 'en');
  assert.equal(resolveAcceptLanguageLocale('fr-FR,de;q=0.8'), undefined);
  const kinds: OAuthCallbackPageKind[] = ['methodNotAllowed', 'notFound', 'invalidState', 'deniedOrCancelled', 'missingCode', 'success'];
  for (const kind of kinds) {
    const pageEn = oauthCallbackHTML('en', kind);
    const pageZh = oauthCallbackHTML('zh-Hans', kind);
    assert(pageEn.includes('<html lang="en">'));
    assert(pageZh.includes('<html lang="zh-Hans">'));
    assert(pageEn.includes(`<title>${enLocale.oauthCallback.title}</title>`));
    assert(pageZh.includes(`<title>${zhHansLocale.oauthCallback.title}</title>`));
    const expectedEn = kind === 'success' ? enLocale.oauthCallback.successHeading : enLocale.oauthCallback[kind];
    const expectedZh = kind === 'success' ? zhHansLocale.oauthCallback.successHeading : zhHansLocale.oauthCallback[kind];
    assert(pageEn.includes(expectedEn));
    assert(pageZh.includes(expectedZh));
  }
  // Enforce 100% key parity between en.json and zh-Hans.json so neither language ever lags behind
  const flattenKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
    Object.entries(obj).flatMap(([k, v]) => typeof v === 'object' && v !== null ? flattenKeys(v as Record<string, unknown>, prefix ? `${prefix}.${k}` : k) : [prefix ? `${prefix}.${k}` : k]).sort();
  assert.deepEqual(flattenKeys(enLocale), flattenKeys(zhHansLocale));
});

test('plugin, package and marketplace consistently use lms-cli with neutral icons', async () => {
  const manifest = JSON.parse(await readFile(new URL('../plugins/lms-cli/.codex-plugin/plugin.json', import.meta.url), 'utf8'));
  for (const slot of ['composerIcon', 'logo', 'logoDark']) assert.equal(manifest.interface[slot], './assets/lms-icon.png');
  assert.equal(manifest.interface.displayName, 'lms-cli');
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const market = JSON.parse(await readFile(new URL('../.agents/plugins/marketplace.json', import.meta.url), 'utf8'));
  assert.equal(pkg.name, 'lms-cli'); assert.equal(pkg.build.productName, 'lms-cli');
  assert.equal(market.name, 'lms-cli'); assert.equal(market.interface.displayName, 'lms-cli');
  assert.equal(manifest.version, pkg.version);
  const png = await readFile(new URL('../plugins/lms-cli/assets/lms-icon.png', import.meta.url));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
});

type State = {
  profiles: Profile[];
  active?: string;
  lockedProfile?: string;
  lockedPlatform?: string;
  currentPlatform?: string;
  loginUrl?: string;
  busy?: boolean;
  message?: string;
  messageKey?: string;
  locale?: string;
  preferences?: Record<string, Record<string, { rememberPassword: boolean; autoLogin: boolean; hasPassword: boolean; totpConfigured?: boolean }>>;
};
class Element {
  children: Element[] = [];
  textContent = '';
  title = '';
  disabled = false;
  hidden = false;
  checked = false;
  onclick?: () => Promise<void> | void;
  onchange?: () => void | Promise<void>;
  private current = '';
  constructor(private select = false) {}
  get value() { return this.current; }
  set value(value: string) { this.current = !this.select || this.children.some(c => c.value === value) ? value : ''; }
  replaceChildren(...children: Element[]) { this.children = children; if (this.select) this.current = children[0]?.value ?? ''; }
  set innerHTML(_value: string) { throw new Error('Profile data must never be rendered as HTML'); }
}

const ELEMENT_IDS = [
  'school', 'platform', 'origins', 'status', 'login', 'setup', 'remember', 'auto',
  'password-status', 'cancel-login', 'lang-toggle', 'heading', 'selection',
  'experimental', 'school-label', 'platform-label', 'remember-label', 'remember-text',
  'auto-label', 'auto-text', 'local-only-hint', 'setup-prefix', 'setup-suffix',
];

async function page(initial: State, failLogin = false, defaultLocale: AuthUiLocale = 'en') {
  const elements = Object.fromEntries(ELEMENT_IDS.map(id => [id, new Element(['school', 'platform'].includes(id))])) as Record<string, Element>;
  const calls: string[][] = [];
  let update!: (state: State) => void;
  const optionCalls: unknown[] = [];
  const actions: string[] = [];
  const localeCalls: string[] = [];
  const documentElement = { lang: defaultLocale };
  const html = authorizationHTML(defaultLocale);
  runInNewContext(tagBody(html, 'script'), {
    document: {
      documentElement,
      body: { toggleAttribute: () => {} },
      getElementById: (id: string) => elements[id],
      createElement: () => new Element(),
    },
    window: {
      lms: {
        state: async () => initial,
        onState: (fn: typeof update) => { update = fn; },
        login: async (...args: string[]) => { if (failLogin) throw new Error('offline'); calls.push(args); },
        cancelLogin: async () => {
          actions.push('cancel');
          if (failLogin) throw new Error('offline');
          initial = { ...initial, busy: false, message: enLocale.status.cancelled, messageKey: 'cancelled' };
          return initial;
        },
        stopAutoLogin: async () => {
          actions.push('stop-auto');
          if (failLogin) throw new Error('offline');
          initial = {
            ...initial,
            busy: true,
            message: enLocale.status.autoLoginStopped,
            messageKey: 'autoLoginStopped',
            preferences: Object.fromEntries(Object.entries(initial.preferences ?? {}).map(([id, platforms]) => [
              id,
              Object.fromEntries(Object.entries(platforms).map(([platform, settings]) => [platform, { ...settings, autoLogin: false }])),
            ])),
          };
          return initial;
        },
        setLoginOptions: async (id: string, platform: string, options: { rememberPassword: boolean; autoLogin: boolean }) => {
          if (failLogin) throw new Error('keychain locked');
          optionCalls.push(JSON.parse(JSON.stringify([id, platform, options])));
          initial = {
            ...initial,
            preferences: {
              ...initial.preferences,
              [id]: {
                ...initial.preferences?.[id],
                [platform]: { ...options, hasPassword: options.rememberPassword && !!initial.preferences?.[id]?.[platform]?.hasPassword },
              },
            },
          };
          return initial;
        },
        setLocale: async (next: string) => {
          localeCalls.push(next);
          initial = { ...initial, locale: next };
          return initial;
        },
      },
    },
  });
  await Promise.resolve();
  return { elements, calls, optionCalls, localeCalls, update, actions, documentElement };
}

const a: Profile = { id: 'alpha', label: 'Alpha', timezone: 'Europe/London', canvas: 'https://alpha.instructure.com' };
const b: Profile = { id: 'beta', label: '<img src=x onerror=alert(1)>', timezone: 'America/New_York', blackboard: 'https://learn.beta.edu' };

test('GUI auto-detects OS locale and supports live bilingual switching between English and Simplified Chinese', async () => {
  const dual = { ...a, blackboard: 'https://learn.alpha.edu' };
  const { elements: el, update, documentElement, localeCalls } = await page({
    profiles: [dual],
    active: dual.id,
    locale: 'en-US',
    messageKey: 'validating',
    message: enLocale.status.validating,
  });

  // Starts in English
  assert.equal(documentElement.lang, 'en');
  assert.equal(el.login!.textContent, enLocale.startLogin);
  assert.equal(el['school-label']!.textContent, enLocale.schoolLabel);
  assert.equal(el.platform!.children[0]!.textContent, enLocale.allPlatforms);
  assert.equal(el.status!.textContent, enLocale.status.validating);
  assert.equal(el['lang-toggle']!.textContent, enLocale.toggleLabel);

  // One click switches every label, dropdown option, and active status message to Simplified Chinese
  el['lang-toggle']!.onclick!();
  assert.equal(documentElement.lang, 'zh-Hans');
  assert.equal(el.login!.textContent, zhHansLocale.startLogin);
  assert.equal(el['school-label']!.textContent, zhHansLocale.schoolLabel);
  assert.equal(el.platform!.children[0]!.textContent, zhHansLocale.allPlatforms);
  assert.equal(el.status!.textContent, zhHansLocale.status.validating);
  assert.equal(el['lang-toggle']!.textContent, zhHansLocale.toggleLabel);

  // Subsequent state pushes preserve the user's pinned language choice
  update({ profiles: [dual], active: dual.id, locale: 'en-US', messageKey: 'success', message: enLocale.status.success });
  assert.equal(documentElement.lang, 'zh-Hans');
  assert.equal(el.status!.textContent, zhHansLocale.status.success);

  // Clicking toggle again switches smoothly back to English and persists both toggles via IPC
  el['lang-toggle']!.onclick!();
  assert.equal(documentElement.lang, 'en');
  assert.equal(el.status!.textContent, enLocale.status.success);
  assert.deepEqual(localeCalls, ['zh-Hans', 'en']);

  // Auto-detects zh-CN and POSIX zh_CN.UTF-8 locales on initial boot
  const zhBoot = await page({ profiles: [dual], active: dual.id, locale: 'zh-CN', messageKey: 'ready' });
  assert.equal(zhBoot.documentElement.lang, 'zh-Hans');
  assert.equal(zhBoot.elements.login!.textContent, zhHansLocale.startLogin);
  assert.equal(zhBoot.elements.status!.textContent, zhHansLocale.status.ready);

  const posixZhBoot = await page({ profiles: [dual], active: dual.id, locale: 'zh_CN.UTF-8', messageKey: 'ready' });
  assert.equal(posixZhBoot.documentElement.lang, 'zh-Hans');
  assert.equal(posixZhBoot.elements.login!.textContent, zhHansLocale.startLogin);
  assert.equal(posixZhBoot.elements.status!.textContent, zhHansLocale.status.ready);
});

test('saveUiLocale and readSavedUiLocale persist user locale preference cleanly and tolerate corrupt files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lms-ui-prefs-'));
  const prevHome = process.env.LMS_HOME;
  process.env.LMS_HOME = dir;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.LMS_HOME;
    else process.env.LMS_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal(await readSavedUiLocale(), undefined);
  await saveUiLocale('en');
  assert.equal(await readSavedUiLocale(), 'en');
  await saveUiLocale('zh-Hans');
  assert.equal(await readSavedUiLocale(), 'zh-Hans');

  await writeFile(join(dir, 'ui-prefs.json'), '{corrupt', 'utf8');
  assert.equal(await readSavedUiLocale(), undefined);
});

test('school switching filters platforms and sends the selected profile, not PolyU', async () => {
  const { elements: el, calls } = await page({ profiles: [a, b], active: a.id });
  assert.equal(el.school!.value, 'alpha'); assert.equal(el.platform!.value, 'canvas');
  assert.equal(el.platform!.children.length, 1);
  el.school!.value = 'beta'; el.school!.onchange!();
  assert.equal(el.platform!.value, 'blackboard'); assert.equal(el.platform!.children.length, 1);
  assert.equal(el.school!.children[1]!.textContent, b.label);
  assert.equal(el.origins!.textContent, 'https://learn.beta.edu');
  await el.login!.onclick!(); assert.deepEqual(calls, [['beta', 'blackboard']]);
  assert.equal(el.school!.disabled, true); assert.equal(el.platform!.disabled, true);
});

test('empty state, dual-platform selection and locked authorization jobs', async () => {
  const { elements: el, update } = await page({ profiles: [] });
  assert.equal(el.login!.disabled, true); assert.equal(el.setup!.hidden, false);
  const dual = { ...a, blackboard: 'https://learn.alpha.edu' };
  update({ profiles: [dual, b], active: b.id, lockedProfile: a.id });
  assert.equal(el.school!.value, a.id); assert.equal(el.school!.disabled, true);
  assert.equal(el.platform!.value, 'all'); assert.equal(el.platform!.children.length, 3);
  assert.equal(el.setup!.hidden, true); assert.equal(el.login!.disabled, false);
  update({ profiles: [dual, b], lockedProfile: 'missing' });
  assert.equal(el.login!.disabled, true);
});

test('failed launch allows retry without changing schools', async () => {
  const { elements: el } = await page({ profiles: [b], active: b.id }, true);
  await el.login!.onclick!(); assert.equal(el.login!.disabled, false); assert.equal(el.school!.value, b.id);
});

test('CLI all-platform authorization remains usable for a Blackboard-only school', async () => {
  const { elements: el, calls } = await page({ profiles: [b], lockedProfile: b.id, lockedPlatform: 'all' });
  assert.equal(el.platform!.value, 'blackboard'); assert.equal(el.platform!.disabled, true);
  assert.equal(el.login!.disabled, false); assert.equal(el.remember!.disabled, false);
  await el.login!.onclick!(); assert.deepEqual(calls, [['beta', 'blackboard']]);
});

test('an enabled option never claims a password was saved before successful capture', async () => {
  const initial: State = { profiles: [a], active: a.id, preferences: { alpha: { canvas: { rememberPassword: true, autoLogin: true, hasPassword: false } } } };
  const { elements: el, update } = await page(initial);
  assert.equal(el['password-status']!.textContent, enLocale.passwordStatus.pendingSave);
  update({ ...initial, preferences: { alpha: { canvas: { rememberPassword: true, autoLogin: true, hasPassword: true } } } });
  assert.equal(el['password-status']!.textContent, enLocale.passwordStatus.auto);
});

test('remember and automatic login are opt-in, linked, and isolated by school', async () => {
  const { elements: el, optionCalls } = await page({ profiles: [a, b], active: a.id });
  assert.equal(el.remember!.checked, false); assert.equal(el.auto!.checked, false);
  el.auto!.checked = true; await el.auto!.onchange!();
  assert.deepEqual(optionCalls[0], ['alpha', 'canvas', { rememberPassword: true, autoLogin: true }]);
  assert.equal(el.remember!.checked, true); assert.equal(el.auto!.checked, true);
  el.remember!.checked = false; await el.remember!.onchange!();
  assert.deepEqual(optionCalls[1], ['alpha', 'canvas', { rememberPassword: false, autoLogin: false }]);
  el.school!.value = 'beta'; el.school!.onchange!();
  assert.equal(el.remember!.checked, false); assert.equal(el.auto!.checked, false);
});

test('saved preferences restore, locked platform stays selected and failures revert the options', async () => {
  const { elements: el, update } = await page({
    profiles: [{ ...a, blackboard: b.blackboard }],
    lockedProfile: a.id,
    lockedPlatform: 'blackboard',
    preferences: { alpha: { blackboard: { rememberPassword: true, autoLogin: false, hasPassword: true } } },
  }, true);
  assert.equal(el.platform!.value, 'blackboard'); assert.equal(el.platform!.disabled, true);
  assert.equal(el.remember!.checked, true); assert.equal(el.auto!.checked, false);
  assert.equal(el['password-status']!.textContent, enLocale.passwordStatus.remember);
  el.remember!.checked = false; await el.remember!.onchange!();
  assert.equal(el.remember!.checked, true); assert.equal(el.status!.textContent, enLocale.status.optionsNotSaved);
  update({ profiles: [a], busy: true }); assert.equal(el.remember!.disabled, false); assert.equal(el.auto!.disabled, false);
});

test('in-progress login can stop automatic submission or cancel without being locked out', async () => {
  const { elements: el, actions, optionCalls } = await page({
    profiles: [b],
    active: b.id,
    busy: true,
    preferences: { beta: { blackboard: { rememberPassword: true, autoLogin: true, hasPassword: true } } },
  });
  assert.equal(el['cancel-login']!.hidden, false); assert.equal(el['cancel-login']!.disabled, false);
  assert.equal(el.selection!.hidden, true); assert.equal(el.auto!.disabled, false);
  assert.equal(el['password-status']!.textContent, enLocale.passwordStatus.auto);
  el.auto!.checked = false; await el.auto!.onchange!();
  assert.deepEqual(optionCalls, [['beta', 'blackboard', { rememberPassword: true, autoLogin: false }]]);
  assert.equal(el.auto!.checked, false); assert.equal(el.remember!.checked, true);
  assert.equal(el['password-status']!.textContent, enLocale.passwordStatus.remember);
  assert.equal(el['cancel-login']!.hidden, false);
  await el['cancel-login']!.onclick!(); assert.deepEqual(actions, ['cancel']);
  assert.equal(el['cancel-login']!.hidden, true); assert.equal(el.login!.disabled, false);
  assert.equal(el.auto!.checked, false); assert.equal(el.remember!.checked, true);
  assert.equal(el.status!.textContent, enLocale.status.cancelled);
});

test('failed cancellation remains retryable and idle pages hide cancel controls', async () => {
  const { elements: el, update } = await page({ profiles: [b], busy: true }, true);
  await el['cancel-login']!.onclick!(); assert.equal(el['cancel-login']!.disabled, false);
  assert.match(el.status!.textContent, /Esc/);
  update({ profiles: [b] }); assert.equal(el['cancel-login']!.hidden, true);
});

test('the active school platform controls preferences and trusted URL in the compact toolbar', async () => {
  const { elements: el, optionCalls } = await page({
    profiles: [{ ...a, blackboard: b.blackboard }],
    lockedProfile: a.id,
    lockedPlatform: 'all',
    currentPlatform: 'blackboard',
    busy: true,
    loginUrl: 'https://login.example.edu/signin',
  });
  assert.equal(el.selection!.hidden, true); assert.equal(el.platform!.value, 'blackboard');
  assert.equal(el.origins!.textContent, 'https://login.example.edu/signin');
  el.remember!.checked = true; await el.remember!.onchange!();
  assert.deepEqual(optionCalls, [['alpha', 'blackboard', { rememberPassword: true, autoLogin: false }]]);
});
