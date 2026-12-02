import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, ensureHome, locked, stateHome } from '../config.js';
import type { AuthUiLocale } from './ui.js';

function prefsPath() {
  return join(stateHome(), 'ui-prefs.json');
}

/** Read the user's persisted sign-in window locale without touching the OS keychain. Fails softly. */
export async function readSavedUiLocale(): Promise<AuthUiLocale | undefined> {
  try {
    const parsed = JSON.parse(await readFile(prefsPath(), 'utf8')) as { locale?: unknown };
    if (parsed?.locale === 'en' || parsed?.locale === 'zh-Hans') return parsed.locale;
    return undefined;
  } catch {
    return undefined;
  }
}

/** Persist the user's chosen sign-in window locale atomically in $LMS_HOME/ui-prefs.json. */
export async function saveUiLocale(locale: AuthUiLocale): Promise<void> {
  await locked(async () => {
    await ensureHome();
    await atomicWrite(prefsPath(), `${JSON.stringify({ locale }, null, 2)}\n`);
  });
}
