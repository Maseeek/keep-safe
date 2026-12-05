import type { LoginRequest } from "../../../packages/shared/src/protocol";

/** Puts request deadlines on this phone's clock. The computer's clock can be
 * minutes off, after sleep in a VM say, and its deadlines are the ones that count.
 * A bridge before 0.14.2 sends no time, and its deadlines are kept as they are. */
export function onPhoneClock(requests: LoginRequest[], computerNow: string | undefined, phoneNow = Date.now()): LoginRequest[] {
  const reported = computerNow === undefined ? NaN : Date.parse(computerNow);
  const offset = Number.isFinite(reported) ? phoneNow - reported : 0;
  if (Math.abs(offset) < 2000) return requests;
  return requests.map(request => Number.isFinite(Date.parse(request.expiresAt))
    ? { ...request, expiresAt: new Date(Date.parse(request.expiresAt) + offset).toISOString() }
    : request);
}
