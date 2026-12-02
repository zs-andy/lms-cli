import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, attachProfilePlatformsUnlocked, ensureHome, getProfile, locked, planAttachProfilePlatforms, stateHome, type Platform, type Profile } from './config.js';
import { LmsError } from './errors.js';
import { platformIds } from './platforms/registry.js';
import type { StoredCredential } from './platforms/types.js';

export type Secret = StoredCredential;
export interface KeyProvider { get(): Promise<Buffer | null>; set(key: Buffer): Promise<void>; }
class SystemKey implements KeyProvider {
  private async entry() {
    const { Entry } = await import('@napi-rs/keyring');
    return new Entry('org.lmscli.vault', createHash('sha256').update(stateHome()).digest('hex').slice(0, 32), { linux: { store: 'secret-service' } });
  }
  async get() { const s = (await this.entry()).getPassword(); return s ? Buffer.from(s, 'base64') : null; }
  async set(key: Buffer) { (await this.entry()).setPassword(key.toString('base64')); }
}
type Envelope = { version: 1; generation: string; iv: string; tag: string; data: string };

/** AES-GCM payloads; only the random encryption key lives in the OS credential manager. No file-key fallback. */
export class Vault {
  private key?: Buffer;
  constructor(private provider: KeyProvider = new SystemKey()) {}
  private async resolveKey(create: boolean) {
    if (this.key) return this.key;
    try {
      let key = await this.provider.get();
      if (!key && create) { key = randomBytes(32); await this.provider.set(key); }
      if (!key || key.length !== 32) throw new Error();
      this.key = key; return key;
    } catch { throw new LmsError('KEYCHAIN_UNAVAILABLE', 'System credential storage is unavailable or locked.', 'Unlock Keychain / Windows Credential Manager / Linux Secret Service. No plaintext fallback is used.'); }
  }
  private name(p: Profile, slot: string) {
    // Preserve the exact v0.2/v0.3 key for existing profiles, even after registering new platforms.
    const legacy = `${p.id}\0${slot}\0${p.canvas ?? ''}\0${p.blackboard ?? ''}`;
    const additional = platformIds.filter(id => id !== 'canvas' && id !== 'blackboard' && p[id]).sort().map(id => [id, p[id]]);
    return createHash('sha256').update(legacy + (additional.length ? `\0${JSON.stringify(additional)}` : '')).digest('hex');
  }
  private path(p: Profile, slot: string) { return join(stateHome(), `${this.name(p, slot)}.vault`); }
  async generation(p: Profile, slot: string): Promise<string | null> {
    try { return (JSON.parse(await readFile(this.path(p, slot), 'utf8')) as Envelope).generation; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new LmsError('VAULT_INVALID', 'Encrypted state is unreadable; it was not overwritten.'); }
  }
  async read<T>(p: Profile, slot: string): Promise<{ generation: string; value: T } | null> {
    let raw: string;
    try { raw = await readFile(this.path(p, slot), 'utf8'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
    const key = await this.resolveKey(false);
    try {
      const e = JSON.parse(raw) as Envelope;
      if (e.version !== 1) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(e.iv, 'base64'));
      decipher.setAAD(Buffer.from(`${this.name(p, slot)}\0${e.generation}`)); decipher.setAuthTag(Buffer.from(e.tag, 'base64'));
      const clear = Buffer.concat([decipher.update(Buffer.from(e.data, 'base64')), decipher.final()]);
      return { generation: e.generation, value: JSON.parse(clear.toString('utf8')) as T };
    } catch { throw new LmsError('VAULT_INVALID', 'Encrypted state failed verification.', 'Sign in again to replace credentials. Do not copy encrypted files between machines.'); }
  }
  async write<T>(
    p: Profile,
    slot: string,
    value: T,
    expected?: string,
    options?: { rotateGeneration?: boolean },
  ): Promise<string | null> {
    return locked(() => this.writeUnlocked(p, slot, value, expected, options));
  }
  async update<T>(p: Profile, slot: string, change: (previous: T | null) => T) {
    return locked(async () => {
      const old = await this.read<T>(p, slot);
      const value = change(old?.value ?? null);
      await this.writeUnlocked(p, slot, value); return value;
    });
  }
  private async writeUnlocked<T>(
    p: Profile,
    slot: string,
    value: T,
    expected?: string,
    options?: { rotateGeneration?: boolean },
  ): Promise<string | null> {
      const previous = await this.generation(p, slot);
      // Stale upstream workers cannot overwrite a newly authorized or logged-out session.
      if (expected !== undefined && previous !== expected) return null;
      const generation = options?.rotateGeneration ? randomUUID() : (expected ?? randomUUID());
      const key = await this.resolveKey(true);
      const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(`${this.name(p, slot)}\0${generation}`));
      const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      const e: Envelope = { version: 1, generation, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
      await ensureHome(); await atomicWrite(this.path(p, slot), JSON.stringify(e)); return generation;
  }
  async remove(p: Profile, slot: string) {
    await locked(async () => {
      // Logging out also revokes consent to saved-password / automatic login.
      if (platformIds.includes(slot as Platform)) {
        await rm(this.path(p, `login:${slot}`), { force: true });
        await rm(this.path(p, `totp:${slot}`), { force: true });
      }
      await rm(this.path(p, slot), { force: true });
    });
  }
  /** Remove every encrypted slot owned by a profile (sessions, saved logins, TOTP seeds, and local items). */
  async removeProfile(p: Profile) {
    await locked(async () => {
      for (const pl of platformIds) {
        if (!p[pl]) continue;
        await rm(this.path(p, `login:${pl}`), { force: true });
        await rm(this.path(p, `totp:${pl}`), { force: true });
        await rm(this.path(p, pl), { force: true });
      }
      await rm(this.path(p, 'items'), { force: true });
    });
  }
  /**
   * Phase 1 (before updating profiles.json): re-encrypt unchanged platform slots and local `items`
   * under the new profile's vault key hash/AAD without deleting old files yet.
   * Never touches the OS keychain when no encrypted files exist, and NEVER copies credentials
   * for any platform whose URL changed (`--replace`).
   */
  async prepareProfileMigrationUnlocked(before: Profile, after: Profile): Promise<{ migrated: string[] }> {
    const slotsToPreserve: string[] = ['items'];
    for (const pl of platformIds) {
      if (before[pl] && after[pl] === before[pl]) {
        slotsToPreserve.push(pl, `login:${pl}`, `totp:${pl}`);
      }
    }
    const migrated: string[] = [];
    for (const slot of slotsToPreserve) {
      if (this.name(before, slot) === this.name(after, slot)) continue;
      if ((await this.generation(before, slot)) === null) continue;
      const saved = await this.read<unknown>(before, slot);
      if (!saved) continue;
      await this.writeUnlocked(after, slot, saved.value);
      migrated.push(slot);
    }
    return { migrated };
  }
  async prepareProfileMigration(before: Profile, after: Profile): Promise<{ migrated: string[] }> {
    return locked(() => this.prepareProfileMigrationUnlocked(before, after));
  }
  /**
   * Phase 2 (after profiles.json has been committed): remove superseded old vault files,
   * including any credentials bound to a replaced platform URL.
   */
  async cleanupOldProfileSlotsUnlocked(before: Profile, after: Profile): Promise<{ purged: string[] }> {
    const slotsToRemove: string[] = [];
    if (this.name(before, 'items') !== this.name(after, 'items')) slotsToRemove.push('items');
    for (const pl of platformIds) {
      if (!before[pl]) continue;
      for (const slot of [pl, `login:${pl}`, `totp:${pl}`]) {
        if (after[pl] !== before[pl] || this.name(before, slot) !== this.name(after, slot)) {
          slotsToRemove.push(slot);
        }
      }
    }
    const purged: string[] = [];
    for (const slot of slotsToRemove) {
      if ((await this.generation(before, slot)) !== null) purged.push(slot);
      await rm(this.path(before, slot), { force: true });
    }
    return { purged };
  }
  async cleanupOldProfileSlots(before: Profile, after: Profile): Promise<{ purged: string[] }> {
    return locked(() => this.cleanupOldProfileSlotsUnlocked(before, after));
  }
}
export const vault = new Vault();

/**
 * Attach/replace platform URLs on a profile while safely migrating encrypted sessions,
 * saved logins, TOTP seeds, and local items for UNCHANGED platforms (never copying
 * credentials across a replaced platform URL).
 *
 * All three phases execute inside a single state-home lock so concurrent sign-ins
 * cannot land in an orphaned slot between preparation and cleanup.
 */
export async function attachProfileWithVault(
  id: string | undefined,
  additions: Partial<Record<Platform, string>>,
  options: { replace?: boolean } = {},
  store: Vault = vault,
) {
  return locked(async () => {
    const before = await getProfile(id);
    const planned = planAttachProfilePlatforms(before, additions, options);
    const { migrated } = await store.prepareProfileMigrationUnlocked(before, planned);
    const saved = await attachProfilePlatformsUnlocked(before.id, additions, options);
    await store.cleanupOldProfileSlotsUnlocked(before, saved.profile);
    return { ...saved, preservedEncryptedSlots: migrated };
  });
}
