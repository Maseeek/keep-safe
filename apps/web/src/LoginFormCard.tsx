import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  CheckCheck,
  ClipboardPaste,
  Copy,
  Eye,
  EyeOff,
  Fingerprint,
  Globe,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import type { FormState, FormSubmitValue, SsoProvider } from "../../../packages/shared/src/protocol";
import { ProviderIcon } from "./SavedLogins";
import { doubtText, siteDoubt } from "./lookalike";
import {
  browserAuthenticator,
  canonicalSaveOrigin,
  createVault,
  hasVault,
  isProviderOrigin,
  loginOrigin,
  loginsFor,
  originMatchesLogin,
  protectedOrigin,
  providerForOrigin,
  providerLogins,
  readLogin,
  savedOrigins,
  saveLogin,
  SSO_PROVIDERS,
  unlockVault,
  vaultSupport,
  VaultError,
  type UnlockedVault,
  type VaultEntrySummary,
} from "./vault";

const authenticator = browserAuthenticator();
const unlockedForMs = 120_000;
const hostOf = (origin: string) => {
  try { return new URL(origin).host; } catch { return origin; }
};

interface Props {
  formState: FormState;
  requestUrl: string;
  busy: boolean;
  disabled: boolean;
  onSubmit: (values: FormSubmitValue[], expectedOrigin?: string) => Promise<{ ok: boolean; message?: string; state?: FormState }>;
  onSso?: (provider: SsoProvider, expectedOrigin?: string) => Promise<{ ok: boolean; message?: string; state?: FormState }>;
  onOpenBrowser: () => void;
  onHandBack: (keepSignedIn?: { ttlHours: number }) => void;
  canKeepSignedIn?: boolean;
  onFocusForm?: () => void;
  onBlurForm?: (event: React.FocusEvent<HTMLFormElement>) => void;
}

/**
 * Form-first sign-in card. Renders standard visible HTML login/OTP forms so
 * mobile password managers (including Android / Pixel 7 Gboard autofill and
 * iOS AutoFill) surface reliably, pairs them with 1-tap passkey vault fill, and
 * prompts for saved Google, GitHub, or Apple sign-in only when the current page
 * offers that option. Secret values stay strictly in uncontrolled DOM inputs
 * and are wiped on submit, navigation, hide, or unmount.
 */
export function LoginFormCard({
  formState,
  requestUrl,
  busy,
  disabled,
  onSubmit,
  onSso,
  onOpenBrowser,
  onHandBack,
  canKeepSignedIn = false,
  onFocusForm,
  onBlurForm,
}: Props) {
  const origin = formState.origin || loginOrigin(requestUrl) || "";
  const siteHost = origin ? hostOf(origin) : requestUrl;
  // The site the bridge read from the browser. The bridge types nothing if the
  // page is anywhere else by then. Until it is known, nothing can be sent.
  const expectedOrigin = formState.origin || undefined;
  const waiting = !expectedOrigin || (formState.fields.length > 0 && formState.canSubmit === false);
  const requestedOrigin = loginOrigin(requestUrl);
  const otherSite = !!expectedOrigin && !!requestedOrigin && expectedOrigin !== requestedOrigin;
  const ownProvider = providerForOrigin(origin);
  // A site made to look like one the owner knows gets no boxes and no buttons
  // until they have read its real name and chosen it.
  const doubt = useMemo(() => siteDoubt(origin, savedOrigins()), [origin]);
  const [acceptedSite, setAcceptedSite] = useState("");
  const doubted = !!doubt && acceptedSite !== origin;

  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const otpRef = useRef<HTMLInputElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  /** The site now, for work that waited on a passkey while the page moved on. */
  const originNow = useRef(origin);
  originNow.current = origin;
  // The tick is for the site it was put beside.
  useEffect(() => setSaveToVault(false), [origin]);

  const [showPassword, setShowPassword] = useState(false);
  const [saveToVault, setSaveToVault] = useState(false);
  const [keepSignedInHours, setKeepSignedInHours] = useState<0 | 24 | 168>(0);
  const [copiedSite, setCopiedSite] = useState(false);
  // An error belongs to the page it is about. A refused sign-in reports the
  // page it found, so its reason shows there and goes when that page does.
  // It shows by the button that caused it, so a saved login's is not below the form.
  const [problem, setProblem] = useState<{ text: string; page: string; saved: boolean } | null>(null);
  const pageOf = (state: FormState) => `${state.origin || loginOrigin(requestUrl) || ""} ${state.stage}`;
  const error = problem?.page === pageOf(formState) ? problem.text : "";
  const setError = (text: string, state = formState) => setProblem(text ? { text, page: pageOf(state), saved: false } : null);
  const setSavedError = (text: string, state = formState) => setProblem(text ? { text, page: pageOf(state), saved: true } : null);
  const [notice, setNotice] = useState("");

  const [support, setSupport] = useState<"yes" | "no" | "maybe" | null>(null);
  const [entries, setEntries] = useState<VaultEntrySummary[]>(() => loginsFor(origin || null));
  const [unlocked, setUnlocked] = useState<UnlockedVault | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [vaultBusy, setVaultBusy] = useState(false);
  /** The site whose saved login is in the boxes. It goes to no other. */
  const [filledFor, setFilledFor] = useState<string | null>(null);
  const [ssoBusy, setSsoBusy] = useState<SsoProvider | null>(null);
  const [ssoDismissed, setSsoDismissed] = useState(false);
  const [ssoPicker, setSsoPicker] = useState<{ provider: SsoProvider; entries: VaultEntrySummary[]; names: Record<string, string> } | null>(null);
  const [vaultVersion, setVaultVersion] = useState(0);
  const live = useRef(true);

  const clearInputs = useCallback(() => {
    if (usernameRef.current) usernameRef.current.value = "";
    if (passwordRef.current) passwordRef.current.value = "";
    if (otpRef.current) otpRef.current.value = "";
    setShowPassword(false);
    setFilledFor(null);
  }, []);

  useEffect(() => {
    live.current = true;
    void vaultSupport().then(value => { if (live.current) setSupport(value); });
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key.startsWith("keep-safe.vault")) setVaultVersion(version => version + 1);
    };
    window.addEventListener("storage", onStorage);
    return () => {
      live.current = false;
      window.removeEventListener("storage", onStorage);
      clearInputs();
    };
  }, [clearInputs]);

  useEffect(() => {
    setEntries(loginsFor(origin || null));
    setUnlocked(null);
    setNames({});
    setSsoDismissed(false);
    setSsoPicker(null);
    setNotice("");
    clearInputs();
  }, [origin, formState.stage, vaultVersion, clearInputs]);

  useEffect(() => {
    if (!unlocked) return;
    const timer = setTimeout(() => { setUnlocked(null); setNames({}); setSsoPicker(null); }, unlockedForMs);
    return () => clearTimeout(timer);
  }, [unlocked]);

  useEffect(() => {
    if (!filledFor) return;
    // Here, so the notice above the button is already on the page.
    submitRef.current?.scrollIntoView({ block: "nearest" });
    const timer = setTimeout(() => { clearInputs(); setNotice(""); }, unlockedForMs);
    return () => clearTimeout(timer);
  }, [filledFor, clearInputs]);

  useEffect(() => {
    const clearOnHide = () => {
      clearInputs();
      setNotice("");
      setUnlocked(null);
      setNames({});
      setSsoPicker(null);
    };
    const onVisibility = () => { if (document.visibilityState === "hidden") clearOnHide(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", clearOnHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", clearOnHide);
    };
  }, [clearInputs]);

  const copySiteHost = async () => {
    try {
      await navigator.clipboard.writeText(siteHost);
      setCopiedSite(true);
      setTimeout(() => { if (live.current) setCopiedSite(false); }, 2500);
    } catch {
      setNotice(`Search "${siteHost}" in your password manager.`);
    }
  };

  const pasteOtp = async () => {
    try {
      const value = (await navigator.clipboard.readText()).trim();
      if (!value) { setNotice("Clipboard is empty."); return; }
      if (otpRef.current) {
        otpRef.current.value = value.slice(0, 32);
        otpRef.current.focus({ preventScroll: true });
      }
      setError("");
    } catch {
      setNotice("Tap the code box and paste from your keyboard.");
      otpRef.current?.focus({ preventScroll: true });
    }
  };

  /** Opens a saved login of this site with the passkey, and signs in with it
   * or only fills the boxes for the owner to check and send. */
  const openSavedLogin = async (then: "sign-in" | "fill", entryId?: string) => {
    if (doubted || busy || vaultBusy || ssoBusy || disabled || waiting) return;
    setVaultBusy(true);
    setError("");
    setNotice("");
    try {
      const vault = unlocked ?? await unlockVault(authenticator);
      const matching = loginsFor(origin || null);
      if (matching.length === 0) throw new VaultError("No saved login for this site.", "missing");
      if (!entryId && matching.length > 1) {
        const loaded: Record<string, string> = {};
        for (const item of matching) loaded[item.id] = (await readLogin(vault, item.id).catch(() => null))?.username ?? "";
        if (live.current) { setUnlocked(vault); setNames(loaded); }
        return;
      }
      const chosen = entryId ?? matching[0].id;
      const login = await readLogin(vault, chosen);
      if (!originMatchesLogin(login.origin, origin)) throw new VaultError("This login belongs to another website.", "damaged");
      if (then === "fill") {
        // The page may have moved on while the passkey was asked for.
        if (originNow.current !== origin) throw new VaultError("The page changed, so nothing was filled. Check the address and try again.", "damaged");
        if (!passwordRef.current) return;
        if (usernameRef.current) usernameRef.current.value = login.username;
        passwordRef.current.value = login.password;
        setFilledFor(origin);
        setNotice("Filled from your saved login. Check it, then tap Sign in.");
        return;
      }
      const values: FormSubmitValue[] = [];
      if (login.username) values.push({ kind: login.username.includes("@") ? "email" : "username", value: login.username });
      if (login.password) values.push({ kind: "password", value: login.password });
      if (values.length === 0) throw new VaultError("This saved login has no values.", "damaged");
      const result = await onSubmit(values, expectedOrigin);
      if (live.current && !result.ok && result.message) setSavedError(result.message, result.state);
    } catch (reason) {
      if (live.current) setSavedError(reason instanceof VaultError ? reason.message : "Could not unlock saved login.");
    } finally {
      if (live.current) setVaultBusy(false);
    }
  };

  const runSsoSignIn = async (provider: SsoProvider, entryId?: string) => {
    if (doubted || busy || vaultBusy || ssoBusy || disabled || !onSso || !expectedOrigin) return;
    const meta = SSO_PROVIDERS[provider];
    setSsoBusy(provider);
    setError("");
    setNotice("");
    try {
      const matching = providerLogins(provider);
      if (matching.length === 0) throw new VaultError(`No saved ${meta.name} login on this phone.`, "missing");
      const vault = unlocked ?? await unlockVault(authenticator);
      if (!entryId && matching.length > 1) {
        const loaded: Record<string, string> = {};
        for (const item of matching) loaded[item.id] = (await readLogin(vault, item.id).catch(() => null))?.username ?? "";
        if (live.current) {
          setUnlocked(vault);
          const own: Record<string, string> = {};
          for (const item of loginsFor(origin || null)) own[item.id] = (await readLogin(vault, item.id).catch(() => null))?.username ?? "";
          setNames(own);
          setSsoPicker({ provider, entries: matching, names: loaded });
        }
        return;
      }
      const chosen = entryId ?? matching[0].id;
      const login = await readLogin(vault, chosen);
      if (!isProviderOrigin(provider, login.origin)) {
        throw new VaultError(`This saved login does not belong to ${meta.name}.`, "damaged");
      }
      const values: FormSubmitValue[] = [];
      if (login.username) values.push({ kind: provider === "github" ? "username" : "email", value: login.username });
      if (login.password) values.push({ kind: "password", value: login.password });
      if (values.length === 0) throw new VaultError(`This saved ${meta.name} login has no values.`, "damaged");

      // Phase 1: click the detected provider sign-in button on this site and wait for the destination page.
      const clickResult = await onSso(provider, expectedOrigin);
      if (!clickResult.ok || !clickResult.state) {
        if (live.current) {
          setSavedError(clickResult.message || `Could not open ${meta.name} sign-in. Switch to the live browser to continue.`, clickResult.state);
        }
        return;
      }

      const next = clickResult.state;
      if (next.stage !== "credentials" || next.fields.length === 0) {
        // Already signed in, escalated to OTP/challenge, or waiting on an OAuth consent/account picker.
        return;
      }

      // Phase 2: strictly verify the browser actually landed on the authentic provider origin before sending credentials.
      if (!isProviderOrigin(provider, next.origin)) {
        if (live.current) {
          const actual = next.origin ? hostOf(next.origin) : "another website";
          setSavedError(`This page moved to ${actual} instead of ${meta.name}. Your saved ${meta.name} login was not sent.`, next);
        }
        return;
      }

      const submitResult = await onSubmit(values, next.origin);
      if (live.current && !submitResult.ok && submitResult.message) {
        setSavedError(submitResult.message, submitResult.state);
      }
    } catch (reason) {
      if (live.current) {
        setSavedError(reason instanceof VaultError ? reason.message : `Could not sign in with saved ${meta.name}.`);
      }
    } finally {
      if (live.current) setSsoBusy(null);
    }
  };

  /** Presses the page's own button. The provider's login page then gets this form. */
  const continueWith = async (provider: SsoProvider) => {
    if (working || disabled || !onSso || !expectedOrigin) return;
    setSsoBusy(provider);
    setError("");
    setNotice("");
    try {
      const result = await onSso(provider, expectedOrigin);
      if (live.current && !result.ok) setSavedError(result.message || `Could not open ${SSO_PROVIDERS[provider].name} sign-in. Switch to the live browser to continue.`, result.state);
    } finally {
      if (live.current) setSsoBusy(null);
    }
  };

  /** Whether a login typed here can be kept, and so whether the owner is asked. */
  const canSave = support !== "no" && entries.length === 0 && !!expectedOrigin && !doubt && protectedOrigin(origin);
  const submitCredentials = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || vaultBusy || ssoBusy || disabled || waiting) return;
    if (filledFor && filledFor !== expectedOrigin) {
      clearInputs();
      setError("The page changed, so your saved login was not sent. Check the address and try again.");
      return;
    }
    const username = usernameRef.current?.value.trim() ?? "";
    const password = passwordRef.current?.value ?? "";
    const values: FormSubmitValue[] = [];
    if (username) values.push({ kind: wantsEmail ? "email" : "username", value: username });
    if (password) values.push({ kind: "password", value: password });
    if (values.length === 0) {
      setError("Enter your sign-in details or use your password manager.");
      return;
    }
    setError("");
    setNotice("");
    clearInputs();
    if (saveToVault && canSave && password) {
      try {
        const vault = unlocked ?? (hasVault() ? await unlockVault(authenticator) : await createVault(authenticator));
        await saveLogin(vault, canonicalSaveOrigin(origin), { username, password });
        if (live.current) setEntries(loginsFor(origin));
      } catch {
        // Saving to vault is optional; still proceed with sign-in.
      }
    }
    const result = await onSubmit(values, expectedOrigin);
    if (live.current && !result.ok && result.message) setError(result.message, result.state);
  };

  const submitOtp = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || disabled || waiting) return;
    const code = otpRef.current?.value.trim() ?? "";
    if (!code) { setError("Enter the verification code."); return; }
    setError("");
    setNotice("");
    clearInputs();
    const result = await onSubmit([{ kind: "otp", value: code }], expectedOrigin);
    if (live.current && !result.ok && result.message) setError(result.message, result.state);
  };

  const hasFields = formState.fields.length > 0;
  const wantsEmail = formState.fields.some(field => field.kind === "email");
  const passwordOnlyStep = formState.fields.length === 1 && formState.fields[0].kind === "password";
  const userLabel = formState.fields.find(field => field.kind === "email" || field.kind === "username")?.label || "Username or email";
  const passLabel = formState.fields.find(field => field.kind === "password")?.label || "Password";
  const otpLabel = formState.fields.find(field => field.kind === "otp")?.label || "Verification code";

  // Contextual SSO prompt: only shown when the page itself has a visible Google/GitHub/Apple button
  // AND the user has saved that provider on this phone (and we aren't already on that provider's own site).
  const matchedSso = support === "no" || !onSso || ssoDismissed
    ? []
    : (formState.providers ?? [])
        .filter(option => !isProviderOrigin(option.provider, origin))
        .map(option => ({ ...option, meta: SSO_PROVIDERS[option.provider], saved: providerLogins(option.provider) }))
        .filter(item => item.saved.length > 0);
  const singleSso = matchedSso.length === 1 ? matchedSso[0] : null;
  /** The page's other sign-in buttons, for accounts this phone has not saved. */
  const otherSso = !onSso ? [] : (formState.providers ?? []).filter(option =>
    !isProviderOrigin(option.provider, origin) && !matchedSso.some(item => item.provider === option.provider));
  const working = busy || vaultBusy || ssoBusy !== null;
  /** A login saved for the very site on screen comes before signing in through another one. */
  const ownSaved = support !== "no" && entries.length > 0 && hasFields;
  const ownName = ownProvider ? SSO_PROVIDERS[ownProvider].name : "";

  if (formState.stage === "signed-in") {
    return (
      <div className="guided-card guided-signed-in" aria-live="polite">
        <div className="state-emblem guided-success-emblem"><CheckCheck size={28} aria-hidden="true" /></div>
        <h3>Looks like you’re signed in</h3>
        <p>{formState.hint || "You can check the live browser first, or hand control back to your agent."}</p>
        {otherSite ? <p>The browser is now on <strong>{siteHost}</strong>.</p> : null}
        {canKeepSignedIn ? (
          <div className="keep-signed-in-picker" role="group" aria-label="Keep signed in on this computer">
            <span>Keep signed in on computer:</span>
            <button type="button" className={`button button-small ${keepSignedInHours === 0 ? "button-dark" : "button-light"}`} aria-pressed={keepSignedInHours === 0} onClick={() => setKeepSignedInHours(0)}>Off</button>
            <button type="button" className={`button button-small ${keepSignedInHours === 24 ? "button-dark" : "button-light"}`} aria-pressed={keepSignedInHours === 24} onClick={() => setKeepSignedInHours(24)}>24h</button>
            <button type="button" className={`button button-small ${keepSignedInHours === 168 ? "button-dark" : "button-light"}`} aria-pressed={keepSignedInHours === 168} onClick={() => setKeepSignedInHours(168)}>7d</button>
          </div>
        ) : null}
        <div className="guided-card-actions">
          <button type="button" className="button button-accent button-large" disabled={disabled || busy} onClick={() => onHandBack(keepSignedInHours ? { ttlHours: keepSignedInHours } : undefined)}>
            <CheckCheck size={18} aria-hidden="true" /> Done, hand back
          </button>
          <button type="button" className="button button-light" onClick={onOpenBrowser}>
            <Globe size={16} aria-hidden="true" /> Check live browser
          </button>
        </div>
      </div>
    );
  }

  if (doubt && doubted) {
    const { title, text } = doubtText(doubt);
    return (
      <div className="guided-card">
        <div className="guided-doubt" role="alert">
          <TriangleAlert size={24} aria-hidden="true" />
          <h3>{title}</h3>
          <p>{text}</p>
          <p>Your agent asked for <strong>{hostOf(requestedOrigin ?? requestUrl)}</strong>. If you did not expect this website, end the session.</p>
        </div>
        <button type="button" className="button button-light" onClick={() => setAcceptedSite(origin)}>I know this website, show the form</button>
        <button type="button" className="button button-quiet guided-switch-link" onClick={onOpenBrowser}>
          <Globe size={15} aria-hidden="true" /> Look at it in the live browser
        </button>
      </div>
    );
  }

  /** Where this page stands to the one the agent asked for. */
  const siteNote = !otherSite ? null : ownProvider
    ? <p className="guided-note-site">This is <strong>{SSO_PROVIDERS[ownProvider].name}’s own sign-in page</strong>. Your agent asked for <strong>{hostOf(requestedOrigin ?? "")}</strong>, so continue only if you chose to sign in there with {SSO_PROVIDERS[ownProvider].name}.</p>
    : <p className="guided-warn" role="alert">Your agent asked for <strong>{requestedOrigin}</strong>, but this page is <strong>{expectedOrigin}</strong>. {formState.stage === "otp" ? "Enter a code only if you expect that." : "Sign in only if you expect that."}</p>;

  if (formState.stage === "otp") {
    return (
      <div className="guided-card">
        <div className="guided-card-head">
          <span className="guided-site-pill"><ShieldCheck size={14} aria-hidden="true" /> {siteHost}</span>
          <h3>Two-factor verification</h3>
          {siteNote}
          <p>Enter a code you asked for on <strong>{siteHost}</strong>, from your SMS, email or authenticator app. Never one that somebody sent you or told you to enter.</p>
        </div>
        <form className="guided-login-form" method="post" action="#verify" autoComplete="on" onFocus={onFocusForm} onBlur={onBlurForm} onSubmit={event => { void submitOtp(event); }}>
          <label htmlFor="guided-otp">{otpLabel}</label>
          <div className="input-with-button">
            <input
              ref={otpRef}
              id="guided-otp"
              name="one-time-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9A-Za-z -]*"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="done"
              placeholder="123456"
              aria-busy={busy}
            />
            <button type="button" className="button button-light button-small" disabled={busy || disabled} onClick={() => { void pasteOtp(); }}>
              <ClipboardPaste size={15} aria-hidden="true" /> Paste
            </button>
          </div>
          {error ? <p className="guided-error" role="alert">{error}</p> : null}
          {notice ? <p className="guided-note" role="status">{notice}</p> : null}
          <button type="submit" className="button button-dark button-large" disabled={busy || disabled}>
            {busy ? <LoaderCircle size={17} className="spin" aria-hidden="true" /> : <ArrowRight size={17} aria-hidden="true" />}
            {busy ? "Verifying…" : "Verify"}
          </button>
        </form>
        <button type="button" className="button button-quiet guided-switch-link" onClick={onOpenBrowser}>
          <Globe size={15} aria-hidden="true" /> Switch to live browser (push approval or resend)
        </button>
      </div>
    );
  }

  return (
    <div className="guided-card">
      <div className="guided-card-head">
        <span className="guided-site-pill">
          <LockKeyhole size={13} aria-hidden="true" />
          {siteHost}
        </span>
        <h3>Sign in to {siteHost}</h3>
        {waiting ? (
          <p role="status">{formState.hint || "Waiting for the website to load."}</p>
        ) : siteNote ? siteNote : (
          <p>Typed directly into the browser on your computer. Your agent never sees your password.</p>
        )}
      </div>

      {error && problem?.saved ? <p className="guided-error" role="alert">{error}</p> : null}

      {ownSaved ? (
        <div className="guided-vault-box" role="region" aria-label="Saved on this phone for this site">
          <strong>{entries.length === 1 ? "Login" : `${entries.length} logins`} saved on this phone for {siteHost}</strong>
          {!unlocked || entries.length === 1 ? (
            <>
              <button type="button" className="button button-accent button-large" disabled={working || disabled || waiting} onClick={() => { void openSavedLogin("sign-in"); }}>
                {vaultBusy || busy ? <LoaderCircle size={17} className="spin" aria-hidden="true" /> : ownProvider ? <ProviderIcon provider={ownProvider} size={17} /> : <Fingerprint size={18} aria-hidden="true" />}
                {entries.length > 1 ? `Choose saved ${ownName || "login"} (${entries.length})` : ownProvider ? `Sign in with saved ${ownName}` : "Unlock with passkey & sign in"}
              </button>
              {entries.length === 1 ? (
                <button type="button" className="button button-light" disabled={working || disabled || waiting} onClick={() => { void openSavedLogin("fill"); }}>
                  <KeyRound size={15} aria-hidden="true" /> Only fill the boxes below
                </button>
              ) : null}
            </>
          ) : (
            <ul className="saved-login-list">
              {entries.map(entry => (
                <li key={entry.id}>
                  <span>{names[entry.id] || siteHost}</span>
                  <button type="button" className="button button-light button-small" aria-label={`Fill the boxes with ${names[entry.id] || siteHost}`} disabled={working || disabled || waiting} onClick={() => { void openSavedLogin("fill", entry.id); }}>
                    Fill
                  </button>
                  <button type="button" className="button button-accent button-small" aria-label={`Sign in with ${names[entry.id] || siteHost}`} disabled={working || disabled || waiting} onClick={() => { void openSavedLogin("sign-in", entry.id); }}>
                    <KeyRound size={14} aria-hidden="true" /> Sign in
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {matchedSso.length > 0 ? (
        <div className={ownSaved ? "guided-sso-prompt is-secondary" : "guided-sso-prompt"} role="region" aria-label="Saved sign-in option detected on this page">
          <div className="guided-sso-head">
            <div>
              <strong>
                {singleSso
                  ? `Sign in with your saved ${singleSso.meta.name}?`
                  : "Sign in with a saved account?"}
              </strong>
              <p>
                {singleSso
                  ? `This page has a ${singleSso.meta.name} sign-in button. Approve with your passkey to continue automatically.`
                  : "This page offers these sign-in options saved on your phone."}
              </p>
            </div>
            {hasFields ? (
              <button type="button" className="button button-quiet button-small" disabled={working} onClick={() => setSsoDismissed(true)}>
                Not now
              </button>
            ) : null}
          </div>

          {ssoPicker ? (
            <ul className="saved-login-list">
              {ssoPicker.entries.map(entry => (
                <li key={entry.id}>
                  <span>{ssoPicker.names[entry.id] || SSO_PROVIDERS[ssoPicker.provider].name}</span>
                  <button
                    type="button"
                    className="button button-accent button-small"
                    disabled={working || disabled || !expectedOrigin}
                    onClick={() => { void runSsoSignIn(ssoPicker.provider, entry.id); }}
                  >
                    <ProviderIcon provider={ssoPicker.provider} size={14} /> Sign in
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="guided-sso-actions">
              {matchedSso.map(item => (
                <button
                  key={item.provider}
                  type="button"
                  className={`button button-large guided-sso-button ${ownSaved ? "button-light" : "button-accent"}`}
                  disabled={working || disabled || !expectedOrigin}
                  onClick={() => { void runSsoSignIn(item.provider); }}
                >
                  {ssoBusy === item.provider
                    ? <LoaderCircle size={17} className="spin" aria-hidden="true" />
                    : <ProviderIcon provider={item.provider} size={17} />}
                  {ssoBusy === item.provider
                    ? `Signing in with ${item.meta.name}…`
                    : item.saved.length > 1
                      ? `Choose saved ${item.meta.name} (${item.saved.length})`
                      : `Sign in with saved ${item.meta.name}`}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {otherSso.length > 0 ? (
        <div className="guided-sso-others" role="group" aria-label="Other ways to sign in on this page">
          {otherSso.map(option => (
            <button key={option.provider} type="button" className="button button-light guided-sso-button" disabled={working || disabled || !expectedOrigin} onClick={() => { void continueWith(option.provider); }}>
              {ssoBusy === option.provider ? <LoaderCircle size={17} className="spin" aria-hidden="true" /> : <ProviderIcon provider={option.provider} size={17} />}
              {ssoBusy === option.provider ? `Opening ${SSO_PROVIDERS[option.provider].name}…` : `Continue with ${SSO_PROVIDERS[option.provider].name}`}
            </button>
          ))}
          {hasFields ? <p className="guided-sso-divider">or sign in with a password</p> : null}
        </div>
      ) : null}

      {hasFields ? (
        <>
          <div className="guided-pm-bar">
            <span>Use your phone’s password manager above the keyboard — search <strong>{siteHost}</strong></span>
            <button type="button" className="button button-light button-small" onClick={() => { void copySiteHost(); }}>
              {copiedSite ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              {copiedSite ? "Copied" : "Copy site"}
            </button>
          </div>

          {/* Standard login form semantics (method="post", both username + current-password
              mounted and visible) so Android / Pixel 7 Gboard and iOS AutoFill always
              surface the password manager strip on focus. */}
          <form
            className="guided-login-form"
            method="post"
            action="#sign-in"
            autoComplete="on"
            noValidate
            onFocus={onFocusForm}
            onBlur={onBlurForm}
            onSubmit={event => { void submitCredentials(event); }}
          >
            <div className={passwordOnlyStep ? "guided-field is-secondary" : "guided-field"}>
              <label htmlFor="guided-username">{passwordOnlyStep ? `${userLabel} (optional)` : userLabel}</label>
              {/* Always text: whether a username is an email address is for the website
                  to say, and an email box would refuse one that is not. */}
              <input
                ref={usernameRef}
                id="guided-username"
                name="username"
                type="text"
                inputMode={wantsEmail ? "email" : "text"}
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="next"
                placeholder={wantsEmail ? "you@example.com" : "Username or email"}
                aria-busy={working}
                onKeyDown={event => {
                  if (event.key === "Enter" && passwordRef.current && !passwordRef.current.value) {
                    event.preventDefault();
                    passwordRef.current.focus({ preventScroll: true });
                  }
                }}
              />
            </div>

            <div className="guided-field">
              <label htmlFor="guided-password">{passLabel}</label>
              <div className="input-with-button">
                <input
                  ref={passwordRef}
                  id="guided-password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint="go"
                  placeholder="Password"
                  aria-busy={working}
                />
                <button
                  type="button"
                  className="icon-button guided-eye"
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  aria-pressed={showPassword}
                  onClick={() => setShowPassword(value => !value)}
                >
                  {showPassword ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
                </button>
              </div>
            </div>

            {canSave ? (
              <label className="checkbox-label guided-save-check">
                <input type="checkbox" checked={saveToVault} onChange={event => setSaveToVault(event.target.checked)} disabled={working || disabled || waiting} />
                {ownProvider
                  ? `Save ${SSO_PROVIDERS[ownProvider].name} login on this phone (passkey-locked)`
                  : "Save login on this phone (passkey-locked)"}
              </label>
            ) : null}

            {error && !problem?.saved ? <p className="guided-error" role="alert">{error}</p> : null}
            {notice ? <p className="guided-note" role="status">{notice}</p> : null}

            <button ref={submitRef} type="submit" className="button button-dark button-large" disabled={working || disabled || waiting}>
              {busy ? <LoaderCircle size={17} className="spin" aria-hidden="true" /> : <LockKeyhole size={16} aria-hidden="true" />}
              {busy ? "Signing in…" : waiting ? "Waiting for the website…" : "Sign in"}
            </button>
          </form>
        </>
      ) : (
        <>
          {error && !problem?.saved ? <p className="guided-error" role="alert">{error}</p> : null}
          {notice ? <p className="guided-note" role="status">{notice}</p> : null}
        </>
      )}

      <button type="button" className="button button-quiet guided-switch-link" onClick={onOpenBrowser}>
        <Globe size={15} aria-hidden="true" /> Switch to live browser
      </button>
    </div>
  );
}
