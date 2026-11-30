import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SiteProfile } from '../../shared/src/protocol';
import { endLeftBrowser, initializeProfileDir, removeProfile } from './chrome';
import { atomicJsonWriter } from './devices';

export const MAX_PROFILE_TTL_HOURS = 168; // 7 days
export const DEFAULT_PROFILE_TTL_HOURS = 24;
const MAX_PROFILES = 20;

const highRiskDomains = [
  'google.com', 'googleapis.com', 'gmail.com', 'youtube.com',
  'apple.com', 'icloud.com',
  'microsoft.com', 'live.com', 'microsoftonline.com', 'office.com',
  'github.com', 'gitlab.com', 'bitbucket.org',
  'amazon.com', 'aws.amazon.com',
  'cloudflare.com', 'vercel.com', 'netlify.com', 'heroku.com', 'digitalocean.com',
  'stripe.com', 'paypal.com', 'wise.com', 'revolut.com', 'monzo.com', 'starlingbank.com',
  'chase.com', 'bankofamerica.com', 'wellsfargo.com', 'citibank.com',
  'hsbc.com', 'hsbc.co.uk', 'barclays.co.uk', 'lloydsbank.com', 'natwest.com', 'santander.co.uk',
  'coinbase.com', 'binance.com', 'kraken.com',
  '1password.com', 'bitwarden.com', 'lastpass.com', 'dashlane.com', 'okta.com', 'auth0.com',
];

const highRiskHostPattern = /(^|\.)(bank|banking|pay|payments|wallet|sso|auth|accounts|signin|id)\./i;

/** Conservative classification: identity, cloud, code-host, password-manager and financial
 * origins always require manual owner approval and cannot enable auto-approve. */
export function isHighRiskOrigin(origin: string): boolean {
  let host: string;
  // A dot at the end names the same site.
  try { host = new URL(origin).hostname.toLowerCase().replace(/\.+$/, ''); } catch { return true; }
  if (highRiskDomains.some(domain => host === domain || host.endsWith(`.${domain}`))) return true;
  if (highRiskHostPattern.test(`${host}.`)) return true;
  return false;
}

interface StoredSiteProfile extends SiteProfile {
  dirName: string;
}

export interface SiteProfileRecord {
  profile: SiteProfile;
  dir: string;
}

export async function createSiteProfileStore(rootDir: string | undefined, now: () => number) {
  const profiles = new Map<string, StoredSiteProfile>();
  const metaFile = rootDir ? join(rootDir, 'site-profiles.json') : undefined;
  const writer = atomicJsonWriter(metaFile);

  if (rootDir && metaFile) {
    await mkdir(rootDir, { recursive: true, mode: 0o700 });
    try {
      const parsed = JSON.parse(await readFile(metaFile, 'utf8')) as { version?: unknown; profiles?: unknown };
      if (parsed.version === 1 && Array.isArray(parsed.profiles)) {
        for (const item of parsed.profiles.slice(0, MAX_PROFILES) as StoredSiteProfile[]) {
          if (
            !item ||
            typeof item.id !== 'string' || !/^[a-f0-9-]{36}$/.test(item.id) ||
            typeof item.origin !== 'string' ||
            typeof item.dirName !== 'string' || !/^[a-f0-9]{24}$/.test(item.dirName) ||
            ![item.createdAt, item.expiresAt, item.lastUsedAt].every(v => typeof v === 'string' && Number.isFinite(Date.parse(v)))
          ) continue;
          const highRisk = isHighRiskOrigin(item.origin);
          profiles.set(item.id, {
            id: item.id,
            origin: item.origin,
            dirName: item.dirName,
            createdAt: item.createdAt,
            expiresAt: item.expiresAt,
            lastUsedAt: item.lastUsedAt,
            autoApprove: !highRisk && item.autoApprove === true,
            highRisk,
          });
        }
      }
      await chmod(metaFile, 0o600).catch(() => {});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Site profiles could not be loaded safely.');
    }
  }

  const publicOf = (item: StoredSiteProfile): SiteProfile => ({
    id: item.id,
    origin: item.origin,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
    lastUsedAt: item.lastUsedAt,
    autoApprove: item.autoApprove,
    highRisk: item.highRisk,
  });
  const dirOf = (item: StoredSiteProfile) => rootDir ? join(rootDir, item.dirName) : '';
  const active = (item: StoredSiteProfile) => now() < Date.parse(item.expiresAt);
  const persist = () => writer.write({ version: 1, profiles: [...profiles.values()] });
  const dirNameOf = (origin: string) => [...profiles.values()].find(item => item.origin === origin)?.dirName ?? createHash('sha256').update(origin).digest('hex').slice(0, 24);
  /** Whether some saved session, still valid, is kept in this folder. */
  const holds = (dir: string) => [...profiles.values()].some(item => dirOf(item) === dir && active(item));

  if (rootDir) for (const name of (await readdir(rootDir).catch(() => [] as string[])).filter(item => /^[a-f0-9]{24}$/.test(item))) {
    const dir = join(rootDir, name);
    // A bridge that was killed leaves the browser it had open here, signed in. No
    // later browser could be told from it, and wiping the session would not end it.
    if (await endLeftBrowser(dir) === false) continue;
    // A folder without a record is what an ended session left behind.
    if (![...profiles.values()].some(item => item.dirName === name)) await removeProfile(dir);
  }

  return {
    enabled: Boolean(rootDir),
    list(): SiteProfile[] {
      return [...profiles.values()]
        .filter(active)
        .map(publicOf)
        .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
    },
    getByOrigin(origin: string): SiteProfileRecord | undefined {
      if (!rootDir) return undefined;
      for (const item of profiles.values()) {
        if (item.origin === origin && active(item)) return { profile: publicOf(item), dir: dirOf(item) };
      }
      return undefined;
    },
    getById(id: string): SiteProfileRecord | undefined {
      if (!rootDir) return undefined;
      const item = profiles.get(id);
      if (!item || !active(item)) return undefined;
      return { profile: publicOf(item), dir: dirOf(item) };
    },
    async prepare(origin: string, options: { ttlHours?: number; autoApprove?: boolean } = {}): Promise<SiteProfileRecord> {
      if (!rootDir) throw new Error('Persistent site profiles are not configured on this bridge.');
      let normalized: string;
      try { normalized = new URL(origin).origin; } catch { throw new Error('Invalid website origin.'); }
      const ttlHours = Math.max(1, Math.min(MAX_PROFILE_TTL_HOURS, Math.round(options.ttlHours ?? DEFAULT_PROFILE_TTL_HOURS)));
      const highRisk = isHighRiskOrigin(normalized);
      if (options.autoApprove === true && highRisk) {
        throw new Error('Auto-approve is not allowed for high-risk sites. Keep manual approval enabled.');
      }
      const time = now();
      let existing: StoredSiteProfile | undefined;
      for (const item of profiles.values()) {
        if (item.origin === normalized) { existing = item; break; }
      }
      if (!existing && profiles.size >= MAX_PROFILES) {
        throw new Error(`At most ${MAX_PROFILES} saved site sessions can be active at once. Wipe an older session first.`);
      }
      const dirName = dirNameOf(normalized);
      const dir = join(rootDir, dirName);
      // A folder without a record is left from an ended session and still holds
      // its sign-in. One with a record is set up already, and a browser may have it open.
      if (!existing) await removeProfile(dir);
      if (!await access(dir).then(() => true, () => false)) await initializeProfileDir(dir);
      const item: StoredSiteProfile = {
        id: existing?.id ?? randomUUID(),
        origin: normalized,
        dirName,
        createdAt: existing?.createdAt ?? new Date(time).toISOString(),
        lastUsedAt: new Date(time).toISOString(),
        expiresAt: new Date(time + ttlHours * 60 * 60 * 1000).toISOString(),
        autoApprove: highRisk ? false : (options.autoApprove ?? existing?.autoApprove ?? false),
        highRisk,
      };
      profiles.set(item.id, item);
      await persist();
      return { profile: publicOf(item), dir };
    },
    async touch(id: string): Promise<void> {
      const item = profiles.get(id);
      if (!item || !active(item)) return;
      item.lastUsedAt = new Date(now()).toISOString();
      await persist();
    },
    async setAutoApprove(id: string, autoApprove: boolean): Promise<SiteProfile> {
      const item = profiles.get(id);
      if (!item || !active(item)) throw new Error('Saved site session not found.');
      if (autoApprove && item.highRisk) {
        throw new Error('Auto-approve is not allowed for high-risk sites. Keep manual approval enabled.');
      }
      item.autoApprove = autoApprove;
      await persist();
      return publicOf(item);
    },
    async revoke(id: string): Promise<boolean> {
      const item = profiles.get(id);
      if (!item) return false;
      profiles.delete(id);
      const dir = dirOf(item);
      await persist();
      if (dir) await removeProfile(dir);
      return true;
    },
    /** Where a website's session is kept, whether or not there is one now. */
    dirFor(origin: string): string {
      return rootDir ? join(rootDir, dirNameOf(origin)) : '';
    },
    /** Deletes a folder whose session was wiped or ended while a browser had it open. */
    async discard(dir: string): Promise<void> {
      if (rootDir && !holds(dir)) await removeProfile(dir);
    },
    async revokeOrigin(origin: string): Promise<boolean> {
      for (const item of profiles.values()) {
        if (item.origin === origin) return this.revoke(item.id);
      }
      return false;
    },
    async prune(): Promise<string[]> {
      const expired: StoredSiteProfile[] = [];
      for (const item of profiles.values()) {
        if (!active(item)) expired.push(item);
      }
      if (!expired.length) return [];
      for (const item of expired) profiles.delete(item.id);
      await persist();
      for (const item of expired) {
        const dir = dirOf(item);
        if (dir) await removeProfile(dir);
      }
      return expired.map(item => item.id);
    },
    async close() {
      await writer.flush();
    },
  };
}

export type SiteProfileStore = Awaited<ReturnType<typeof createSiteProfileStore>>;
