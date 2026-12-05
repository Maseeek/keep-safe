/**
 * The security headers for the phone app's pages, wherever they are served
 * from: the hosted app (`vercel.json`) and the bridge's own copy. One list, so
 * the two cannot drift apart; a test compares `vercel.json` with it.
 *
 * - `require-trusted-types-for 'script'`: the app writes no HTML and loads no
 *   script by URL, so every DOM XSS sink (`innerHTML`, `document.write`,
 *   `script.src` and so on) throws. The one exception is the app's own service
 *   worker, through the `keep-safe-sw` policy, which allows `/sw.js` only.
 * - `style-src 'self'`: the app's CSS is one file, and React sets styles
 *   through the DOM, which the policy does not cover. A `<style>` element or a
 *   `style` attribute put into the page is ignored, so injected CSS cannot
 *   read the page through attribute selectors.
 * - `object-src 'none'`, explicit `worker-src` and `manifest-src`.
 * - `Cross-Origin-Opener-Policy: same-origin`: a page this app opens, or one
 *   that opens it, gets no handle on its window.
 * - `Cross-Origin-Resource-Policy: same-origin`: no other site can embed the
 *   app's files.
 * - `Permissions-Policy`: the camera for the QR scanner, nothing else that the
 *   app does not use.
 */
const connectSources = "'self' https: wss: http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*";

export function pageContentSecurityPolicy(extraConnect = ''): string {
  return [
    "default-src 'self'",
    "img-src 'self' data: blob:",
    "style-src 'self'",
    "script-src 'self'",
    `connect-src ${connectSources}${extraConnect}`,
    "object-src 'none'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "require-trusted-types-for 'script'",
    'trusted-types keep-safe-sw',
  ].join('; ');
}

export const pagePermissionsPolicy = 'camera=(self), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), midi=(), display-capture=(), accelerometer=(), gyroscope=(), magnetometer=(), browsing-topics=()';

/** Headers for every page and file of the app. */
export function pageSecurityHeaders(extraConnect = ''): Record<string, string> {
  return {
    'Content-Security-Policy': pageContentSecurityPolicy(extraConnect),
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': pagePermissionsPolicy,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  };
}
