import { parseInvite } from "./workspace";

/** Read once at load: the page that `keep-safe pair` opens on the computer.
 * `#qr=CODE` asks the bridge for the link; `#desk=LINK` carries it. */
export function readDeskLink(): { code: string; link?: string } | null {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const link = params.get("desk");
  const invite = link ? parseInvite(link) : null;
  if (link && invite) return { code: invite.code, link };
  const code = (params.get("qr") ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return /^[A-Z0-9]{8}$/.test(code) ? { code } : null;
}
