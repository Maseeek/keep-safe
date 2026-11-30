/** Where a provider really asks for a login. Its origin holds much more than
 * that: github.com serves pages other people write, and both GitHub and Google
 * have a page where typing a code lets someone else's device in. A saved
 * login or a code is for the sign-in pages only. */
const signInPages: Record<string, RegExp> = {
  'https://github.com': /^\/(?:login|session|sessions(?:\/[a-z0-9/_-]*)?)\/?$/i,
  'https://accounts.google.com': /^\/(?!o\/oauth2\/(?:v\d\/)?device|device\b)/i,
  'https://appleid.apple.com': /^\/(?:auth|sign-in|signin)(?:\/|$)/i,
  'https://idmsa.apple.com': /^\//,
};

/** Whether an address may ask for a login here. Every site may, except a
 * provider outside its own sign-in pages. */
export function isSignInPage(address: string): boolean {
  try {
    const url = new URL(address);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    // A dot at the end of the name reaches the same site, so it is held to the same pages.
    url.hostname = url.hostname.replace(/\.+$/, '');
    const pages = signInPages[url.origin];
    return !pages || pages.test(url.pathname);
  } catch { return false; }
}

/** Characters that change how text reads without being seen: direction marks
 * and overrides, zero-width and invisible characters, and line breaks. */
export const visibleText = (text: string) => text
  .replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0e\ufeff\uffa0\ufff9-\ufffb]/g, '')
  .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
