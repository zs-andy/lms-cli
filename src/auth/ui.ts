import { randomBytes } from 'node:crypto';
import { platformDefinitions, platformSupportsCookieLogin } from '../platforms/registry.js';
import enLocale from './locales/en.json' with { type: 'json' };
import zhHansLocale from './locales/zh-Hans.json' with { type: 'json' };

export type AuthUiLocale = 'en' | 'zh-Hans';
export type AuthStatusKey = keyof typeof enLocale.status;
export type OAuthCallbackPageKind =
  | 'methodNotAllowed'
  | 'notFound'
  | 'invalidState'
  | 'deniedOrCancelled'
  | 'missingCode'
  | 'success';

const LOCALES = {
  en: enLocale,
  'zh-Hans': zhHansLocale,
} as const;

const ZH_LOCALE_PREFIX = /^zh(?=$|[-_.@])/i;
const EN_LOCALE_PREFIX = /^en(?=$|[-_.@])/i;

export function resolveUiLocale(raw?: string): AuthUiLocale {
  return raw && ZH_LOCALE_PREFIX.test(raw.trim()) ? 'zh-Hans' : 'en';
}

export function resolveAcceptLanguageLocale(header?: string): AuthUiLocale | undefined {
  if (!header || header.length > 1024) return undefined;
  const candidates: Array<{ locale: AuthUiLocale; q: number; index: number }> = [];
  const parts = header.split(',');
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!.trim();
    if (!part) continue;
    const [rawTag, ...params] = part.split(';');
    const tag = rawTag?.trim() ?? '';
    let q = 1;
    let validQ = true;
    for (const param of params) {
      const trimmedParam = param.trim();
      if (!/^q\s*=/i.test(trimmedParam)) continue;
      const match = /^q\s*=\s*(1(?:\.0{1,3})?|0(?:\.\d{1,3})?)$/i.exec(trimmedParam);
      if (match) { q = Number(match[1]); } else { validQ = false; }
      break;
    }
    if (!validQ || q <= 0) continue;
    if (ZH_LOCALE_PREFIX.test(tag)) candidates.push({ locale: 'zh-Hans', q, index });
    else if (EN_LOCALE_PREFIX.test(tag)) candidates.push({ locale: 'en', q, index });
  }
  if (!candidates.length) return undefined;
  candidates.sort((a, b) => (b.q - a.q) || (a.index - b.index));
  return candidates[0]!.locale;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Static, CSP-safe localized HTML for the local loopback OAuth callback tab. */
export function oauthCallbackHTML(locale: AuthUiLocale, kind: OAuthCallbackPageKind): string {
  const tr = LOCALES[locale] ?? LOCALES.en;
  const copy = tr.oauthCallback;
  const body = kind === 'success'
    ? `<h1>${escapeHtml(copy.successHeading)}</h1><p>${escapeHtml(copy.successBody)}</p>`
    : `<p>${escapeHtml(copy[kind])}</p>`;
  return `<!doctype html><html lang="${escapeHtml(tr.htmlLang)}"><head><meta charset="utf-8"><title>${escapeHtml(copy.title)}</title></head><body>${body}</body></html>`;
}

export function statusFallbackMessage(key: AuthStatusKey): string {
  return enLocale.status[key];
}

/** Local controls never share the school's DOM or scripting world. */
export function authorizationHTML(defaultLocale: AuthUiLocale = 'en') {
  const nonce = randomBytes(18).toString('base64');
  const escapeScriptJson = (value: unknown) =>
    JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
  const definitions = escapeScriptJson(
    platformDefinitions.filter(def => platformSupportsCookieLogin(def.id)).map(({ id, label }) => ({ id, label })),
  );
  const locales = escapeScriptJson(LOCALES);
  const initial = LOCALES[defaultLocale];
  return `<!doctype html><html lang="${initial.htmlLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><title>lms-cli</title><style>
*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:#fff;color:#000;font:13px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{padding:24px;max-width:500px;margin:auto}h1{font-size:18px;font-weight:600;margin:0;line-height:24px}p{margin:0}label{font-size:13px}select,button,input{font:inherit}select{width:100%;height:38px;margin:6px 0 16px;padding:0 10px;border:1px solid #000;background:#fff;color:#000}button{cursor:pointer;border:1px solid #000;background:#000;color:#fff;border-radius:5px;height:36px;padding:0 16px;font-weight:500}button:disabled{opacity:.5;cursor:default}:focus-visible{outline:2px solid #000;outline-offset:3px}.heading{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}.header-actions{display:flex;align-items:center;gap:8px;flex-shrink:0}.context{min-width:0}h1{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.experimental{font-size:11px;letter-spacing:.02em;margin-top:2px;opacity:.6}.origins{font-size:12px;opacity:.65;margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.options{display:flex;align-items:center;gap:20px;margin-top:18px}.options label{display:flex;align-items:center;gap:7px;white-space:nowrap}.options input{width:15px;height:15px;margin:0;accent-color:#000}.hint{font-size:12px;line-height:1.4;opacity:.65;margin-top:12px}.status{font-size:12px;line-height:18px;margin-top:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.selection{margin-top:24px}.actions{display:flex;align-items:center;justify-content:space-between;margin-top:20px}#cancel-login,#lang-toggle{background:#fff;color:#000;height:28px;padding:0 10px;font-size:12px;flex-shrink:0}body[data-busy] main{max-width:none;height:120px;padding:12px 20px;border-bottom:1px solid #000}body[data-busy] h1{font-size:14px;line-height:20px}body[data-busy] .options{margin-top:10px}body[data-busy] .status{margin-top:6px}body[data-busy] .hint,body[data-busy] .actions{display:none}@media(max-width:480px){main{padding:20px}.options{gap:16px}body[data-busy] main{padding:12px 14px}}
</style></head><body><main>
<div class="heading"><div class="context"><h1 id="heading">${initial.headingDefault}</h1><p id="experimental" class="experimental">${initial.experimental}</p><p id="origins" class="origins"></p></div><div class="header-actions"><button id="lang-toggle" type="button" title="${initial.toggleTitle}">${initial.toggleLabel}</button><button id="cancel-login" type="button" hidden title="${initial.cancelTitle}">${initial.cancel}</button></div></div>
<section id="selection" class="selection"><label id="school-label" for="school">${initial.schoolLabel}</label><select id="school"></select><label id="platform-label" for="platform">${initial.platformLabel}</label><select id="platform"></select></section>
<div class="options"><label id="remember-label" title="${initial.rememberTitle}"><input id="remember" type="checkbox" disabled><span id="remember-text">${initial.remember}</span></label><label id="auto-label" title="${initial.autoLoginTitle}"><input id="auto" type="checkbox" disabled><span id="auto-text">${initial.autoLogin}</span></label></div>
<p id="password-status" class="hint"></p><p id="status" class="status" role="status" aria-live="polite">${initial.status.preparing}</p>
<div class="actions"><span id="local-only-hint" class="hint">${initial.localOnlyHint}</span><button id="login" type="button" disabled>${initial.startLogin}</button></div>
<p id="setup" class="hint" hidden><span id="setup-prefix">${initial.setupPrefix}</span><code>lms setup</code><span id="setup-suffix">${initial.setupSuffix}</span></p>
</main><script nonce="${nonce}">
const $=id=>document.getElementById(id);
const school=$('school'),platform=$('platform'),origins=$('origins'),status=$('status'),login=$('login'),setup=$('setup');
const remember=$('remember'),auto=$('auto'),passwordStatus=$('password-status');
const cancel=$('cancel-login'),langToggle=$('lang-toggle'),heading=$('heading'),selection=$('selection');
const definitions=${definitions};
const locales=${locales};
const pickLocale=raw=>raw&&/^zh(?=$|[-_.@])/i.test(String(raw).trim())?'zh-Hans':'en';
let lang=${JSON.stringify(defaultLocale)},langPinned=false;
let latest={profiles:[],busy:false},saving=false,cancelling=false;
function t(){return locales[lang]||locales.en;}
function setText(id,val){const node=$(id);if(node)node.textContent=val;}
function setTitle(id,val){const node=$(id);if(node)node.title=val;}
function applyStaticLocale(){
  const tr=t();
  if(document.documentElement)document.documentElement.lang=tr.htmlLang;
  if(langToggle){langToggle.textContent=tr.toggleLabel;langToggle.title=tr.toggleTitle;}
  setText('experimental',tr.experimental);
  if(cancel){cancel.textContent=tr.cancel;cancel.title=tr.cancelTitle;}
  setText('school-label',tr.schoolLabel);
  setText('platform-label',tr.platformLabel);
  setTitle('remember-label',tr.rememberTitle);
  setText('remember-text',tr.remember);
  setTitle('auto-label',tr.autoLoginTitle);
  setText('auto-text',tr.autoLogin);
  setText('local-only-hint',tr.localOnlyHint);
  if(login)login.textContent=tr.startLogin;
  setText('setup-prefix',tr.setupPrefix);
  setText('setup-suffix',tr.setupSuffix);
}
function option(value,label){const node=document.createElement('option');node.value=value;node.textContent=label;return node;}
function resolveStatus(s,hasProfile){
  const tr=t();
  if(s.messageKey==='configReadError')return tr.status.configReadError;
  if(!hasProfile)return tr.status.noProfile;
  if(s.messageKey&&tr.status[s.messageKey])return tr.status[s.messageKey];
  return s.message||tr.status.signInPrompt;
}
function render(s){
  latest=s;
  if(!langPinned){
    const detected=s.locale||(typeof navigator!=='undefined'?navigator.language:'');
    if(detected)lang=pickLocale(detected);
  }
  applyStaticLocale();
  const tr=t();
  const selected=s.lockedProfile||(s.profiles.some(p=>p.id===school.value)?school.value:s.active)||s.profiles[0]?.id||'';
  school.replaceChildren(...s.profiles.map(p=>option(p.id,p.label)));school.value=selected;
  const p=s.profiles.find(p=>p.id===school.value),available=p?definitions.filter(d=>p[d.id]).map(d=>d.id):[];
  const label=k=>definitions.find(d=>d.id===k)?.label||k;
  const previous=platform.value;
  platform.replaceChildren(...(available.length>1?[option('all',tr.allPlatforms)]:[]),...available.map(k=>option(k,label(k))));
  platform.value=available.includes(previous)?previous:(available.length>1?'all':available[0]||'');
  const locked=s.currentPlatform||s.lockedPlatform;
  if(locked)platform.value=locked==='all'&&available.length===1?available[0]:locked;
  const chosen=platform.value==='all'?available:available.filter(k=>k===platform.value);
  origins.textContent=s.loginUrl||(p?chosen.map(k=>p[k]).join(' · '):'');origins.title=origins.textContent;
  heading.textContent=p?s.busy?p.label+' · '+chosen.map(label).join(' / '):p.label:tr.headingDefault;
  const prefs=chosen.map(k=>s.preferences?.[p?.id]?.[k]||{});
  remember.checked=prefs.length>0&&prefs.every(o=>o.rememberPassword);
  auto.checked=prefs.length>0&&prefs.every(o=>o.autoLogin);
  remember.disabled=auto.disabled=saving||!chosen.length;
  const hasPassword=prefs.length>0&&prefs.every(o=>o.hasPassword);
  const hasTotp=prefs.length>0&&prefs.every(o=>o.totpConfigured);
  passwordStatus.textContent=remember.checked&&!hasPassword?tr.passwordStatus.pendingSave:auto.checked&&hasTotp?tr.passwordStatus.autoWithTotp:auto.checked?tr.passwordStatus.auto:remember.checked?tr.passwordStatus.remember:tr.passwordStatus.off;
  school.disabled=!!s.busy||saving||!!s.lockedProfile||!p;platform.disabled=!!s.busy||saving||!!s.lockedPlatform||!p;
  selection.hidden=!!s.busy||!!s.lockedProfile;
  login.disabled=!!s.busy||saving||!chosen.length;setup.hidden=!!p;
  cancel.hidden=!s.busy;cancel.disabled=!s.busy||cancelling;
  document.body.toggleAttribute('data-busy',!!s.busy);
  status.textContent=resolveStatus(s,!!p);status.title=status.textContent;
}
if(langToggle){langToggle.onclick=()=>{lang=lang==='en'?'zh-Hans':'en';langPinned=true;render(latest);if(typeof window.lms.setLocale==='function')void window.lms.setLocale(lang).catch(()=>{});};}
school.onchange=()=>{platform.value='';render({...latest,message:'',messageKey:undefined});};
platform.onchange=()=>render({...latest,message:'',messageKey:undefined});
async function saveOptions(){
  const options={rememberPassword:remember.checked,autoLogin:auto.checked};saving=true;render(latest);
  try{latest=await window.lms.setLoginOptions(school.value,platform.value,options);}
  catch{latest={...latest,message:t().status.optionsNotSaved,messageKey:'optionsNotSaved'};}
  finally{saving=false;render(latest);}
}
remember.onchange=()=>{if(!remember.checked)auto.checked=false;return saveOptions();};
auto.onchange=()=>{if(auto.checked)remember.checked=true;return saveOptions();};
cancel.onclick=async()=>{cancelling=true;render({...latest,message:t().status.cancelling,messageKey:'cancelling'});try{latest=await window.lms.cancelLogin();}catch{latest={...latest,message:t().status.cancelFallback,messageKey:'cancelFallback'};}finally{cancelling=false;render(latest);}};
window.lms.onState(render);window.lms.state().then(render).catch(()=>{latest={...latest,message:t().status.configReadError,messageKey:'configReadError'};status.textContent=t().status.configReadError;setup.hidden=false;});
login.onclick=async()=>{try{render({...latest,busy:true,message:t().status.opening,messageKey:'opening'});await window.lms.login(school.value,platform.value);}catch{render({...latest,busy:false,message:t().status.startFailed,messageKey:'startFailed'});}};
</script></body></html>`;
}
