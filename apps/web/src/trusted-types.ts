/**
 * The app's pages are served with `require-trusted-types-for 'script'`, so a
 * string passed to any script-loading or HTML sink throws. The app has one such
 * call, registering its own service worker, and this policy allows exactly
 * that URL. Browsers without Trusted Types get the plain string.
 */
interface ScriptUrlPolicy { createScriptURL(value: string): unknown }
interface TrustedTypesFactory { createPolicy(name: string, rules: { createScriptURL(value: string): string }): ScriptUrlPolicy }

const workerUrl = "/sw.js";
let policy: ScriptUrlPolicy | null | undefined;

export function serviceWorkerUrl(): string {
  if (policy === undefined) {
    const factory = (globalThis as { trustedTypes?: TrustedTypesFactory }).trustedTypes;
    try {
      policy = factory?.createPolicy("keep-safe-sw", {
        createScriptURL: value => {
          if (value !== workerUrl) throw new TypeError("Only Keep Safe's own service worker may be loaded.");
          return value;
        },
      }) ?? null;
    } catch { policy = null; }
  }
  // The browser accepts the trusted value wherever it accepts the string.
  return (policy ? policy.createScriptURL(workerUrl) : workerUrl) as string;
}
