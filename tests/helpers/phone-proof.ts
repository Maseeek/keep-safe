import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { formatRequestProof, requestProofMessage } from '../../packages/shared/src/request-proof';

/** A stored pairing, as the phone keeps it. */
export interface StoredPhone { token: string; device?: { id: string }; proofs?: boolean }

/** The Authorization header a paired phone sends to a current bridge: a
 * signed request. An owner or agent key is sent as it is. */
export function phoneAuthorization(phone: StoredPhone | string, method: string, path: string, body = '', time = Date.now()): string {
  if (typeof phone === 'string' || !phone.device) return `Bearer ${typeof phone === 'string' ? phone : phone.token}`;
  const nonce = randomBytes(16).toString('base64url');
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const key = createHash('sha256').update(phone.token).digest();
  const signature = createHmac('sha256', key).update(requestProofMessage(method, path, time, nonce, bodyHash)).digest('hex');
  return formatRequestProof({ deviceId: phone.device.id, time, nonce, signature });
}

/** What a phone that signs its requests keeps in place of its device key. */
export const tokenInStore = 'in-key-store';

/** Device keys the computer issued to a page, read off the answers it got. A
 * phone that signs its requests keeps no copy of its key, only a signing key
 * no script can read, so a test that acts as that phone takes the key from
 * here. The list fills as answers arrive. */
export function issuedDeviceKeys(page: Page): string[] {
  const keys: string[] = [];
  page.on('response', response => {
    if (response.request().method() !== 'POST' || !/^\/api\/(devices|pair)$/.test(new URL(response.url()).pathname)) return;
    void response.json().then((body: { token?: unknown }) => { if (typeof body?.token === 'string') keys.push(body.token); }).catch(() => {});
  });
  return keys;
}

/** A fresh file for a test bridge to keep its paired phones in, so the test
 * can read the digest it keeps of each phone's key. */
export async function devicesFile(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'keep-safe-devices-')), 'devices.json');
}

/** Whether a phone's device key appears anywhere in the text. The phone no
 * longer keeps its key, so it is recognised by the digest the computer keeps. */
export async function containsDeviceKey(text: string, file: string): Promise<boolean> {
  const { devices } = JSON.parse(await readFile(file, 'utf8')) as { devices: Array<{ digest: string }> };
  const digests = new Set(devices.map(device => device.digest));
  if (!digests.size) throw new Error('No phone is paired.');
  for (const run of text.match(/[a-f0-9]{64,}/g) ?? [])
    for (let start = 0; start + 64 <= run.length; start++)
      if (digests.has(createHash('sha256').update(run.slice(start, start + 64)).digest('hex'))) return true;
  return false;
}
