import { createHash, createHmac, randomBytes } from 'node:crypto';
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
