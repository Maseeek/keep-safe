import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Eye, EyeOff, Fingerprint, KeyRound, LoaderCircle, LockKeyhole, Plus, Trash2, X } from "lucide-react";
import type { ClientMessage, EditableKind, SsoProvider } from "../../../packages/shared/src/protocol";
import {
  browserAuthenticator,
  canonicalSaveOrigin,
  createVault,
  deleteLogin,
  forgetVault,
  hasVault,
  listLogins,
  loginsFor,
  originMatchesLogin,
  providerForOrigin,
  providerLogins,
  readLogin,
  saveLogin,
  SSO_PROVIDER_LIST,
  SSO_PROVIDERS,
  unlockVault,
  vaultSupport,
  VaultError,
  type UnlockedVault,
  type VaultEntrySummary,
} from "./vault";

const authenticator = browserAuthenticator();

/** An unlocked vault lasts while the Passwords panel is open, and at most this long. */
const unlockedFor = 120_000;
const host = (origin: string) => { try { return new URL(origin).host; } catch { return origin; } };
const message = (error: unknown) => error instanceof VaultError ? error.message : "Saved logins are unavailable in this browser.";

/** Compact provider emblem used in Settings and the guided SSO sign-in prompt. */
export function ProviderIcon({ provider, size = 16 }: { provider: SsoProvider; size?: number }) {
  if (provider === "google") {
    return (
      <svg className="provider-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <path fill="currentColor" d="M21.35 11.1h-9.18v2.98h5.27c-.23 1.38-1.56 4.05-5.27 4.05-3.17 0-5.76-2.63-5.76-5.88s2.59-5.88 5.76-5.88c1.81 0 3.02.77 3.71 1.43l2.53-2.44C16.79 3.85 14.68 3 12.17 3 7.1 3 3 7.11 3 12.25s4.1 9.25 9.17 9.25c5.29 0 8.8-3.72 8.8-8.96 0-.6-.07-1.06-.15-1.44h.53z" />
      </svg>
    );
  }
  if (provider === "github") {
    return (
      <svg className="provider-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <path fill="currentColor" d="M12 2C6.48 2 2 6.58 2 12.22c0 4.52 2.87 8.35 6.84 9.7.5.1.68-.22.68-.49 0-.24-.01-1.05-.01-1.9-2.78.62-3.37-1.2-3.37-1.2-.45-1.18-1.11-1.5-1.11-1.5-.91-.64.07-.62.07-.62 1 .07 1.53 1.05 1.53 1.05.9 1.56 2.35 1.11 2.92.85.09-.66.35-1.11.63-1.37-2.22-.26-4.56-1.14-4.56-5.06 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.27 2.75 1.05a9.35 9.35 0 0 1 5 0c1.91-1.32 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.93-2.34 4.8-4.57 5.05.36.32.68.94.68 1.9 0 1.37-.01 2.48-.01 2.82 0 .27.18.59.69.49A10.22 10.22 0 0 0 22 12.22C22 6.58 17.52 2 12 2z" />
      </svg>
    );
  }
  return (
    <svg className="provider-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path fill="currentColor" d="M16.37 12.63c-.02-2.03 1.66-3.01 1.73-3.06-.95-1.39-2.42-1.57-2.94-1.6-1.24-.13-2.44.74-3.08.74-.64 0-1.62-.72-2.66-.7-1.36.02-2.63.8-3.33 2.02-1.43 2.48-.37 6.15 1.02 8.16.68.99 1.49 2.1 2.55 2.06 1.03-.04 1.42-.66 2.66-.66 1.24 0 1.59.66 2.67.64 1.11-.02 1.81-1 2.48-1.99.79-1.15 1.11-2.26 1.13-2.32-.03-.01-2.21-.85-2.23-3.29zM14.34 6.55c.56-.69.94-1.64.84-2.59-.81.03-1.8.55-2.38 1.23-.52.6-.98 1.57-.86 2.5.91.07 1.84-.46 2.4-1.14z" />
    </svg>
  );
}

interface Props {
  /** The site the live page is on, or the request's site when the address is only in the picture. */
  origin: string | null;
  addressInView: boolean;
  /** What the owner last tapped on this page: null when nothing editable, or the tap is older than the page. */
  field: EditableKind | null;
  canSend: boolean;
  /** Sends to the live page. Returns false when nothing was sent. */
  send: (message: ClientMessage) => boolean;
  /** What a password manager put in the two boxes, for saving. */
  boxes: () => { username: string; password: string };
  onNotice: (text: string) => void;
  /** The password manager boxes, shown between filling and saving. */
  children: ReactNode;
}

/**
 * Logins saved on this phone, inside the Passwords panel. Each opening of the
 * panel needs one passkey approval; closing it, leaving the sign-in or hiding
 * the app forgets the key. A password is decrypted only to be typed, and only
 * into a field the page reports as a password field.
 */
export function SavedLogins({ origin, addressInView, field, canSend, send, boxes, onNotice, children }: Props) {
  const [support, setSupport] = useState<"yes" | "no" | "maybe" | null>(null);
  const [entries, setEntries] = useState<VaultEntrySummary[]>(() => loginsFor(origin));
  const [unlocked, setUnlocked] = useState<UnlockedVault | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const live = useRef(true);
  useEffect(() => { live.current = true; void vaultSupport().then(value => { if (live.current) setSupport(value); }); return () => { live.current = false; }; }, []);
  const refresh = useCallback(() => setEntries(loginsFor(origin)), [origin]);
  // A different site, or a different page on it, is a new decision.
  useEffect(() => { refresh(); setUnlocked(null); setNames({}); }, [origin, refresh]);
  useEffect(() => {
    if (!unlocked) return;
    const timer = setTimeout(() => { setUnlocked(null); setNames({}); }, unlockedFor);
    return () => clearTimeout(timer);
  }, [unlocked]);

  const unlock = async (): Promise<UnlockedVault> => {
    if (unlocked) return unlocked;
    const vault = hasVault() ? await unlockVault(authenticator) : await createVault(authenticator);
    const shown: Record<string, string> = {};
    for (const entry of loginsFor(origin)) shown[entry.id] = (await readLogin(vault, entry.id).catch(() => null))?.username ?? "";
    if (live.current) { setUnlocked(vault); setNames(shown); }
    return vault;
  };
  const run = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError("");
    try { await task(); } catch (reason) { if (live.current) setError(message(reason)); }
    finally { if (live.current) setBusy(false); }
  };

  const fill = (entry: VaultEntrySummary) => run(async () => {
    const vault = await unlock();
    if (!field || !canSend) { onNotice("Tap the field on the page first."); return; }
    const login = await readLogin(vault, entry.id);
    // The origin is part of what decrypts the entry; check it is still this page's.
    if (!originMatchesLogin(login.origin, origin)) throw new VaultError("This login is for another website.", "damaged");
    const wantsPassword = field === "password";
    const value = wantsPassword ? login.password : login.username;
    if (!value) { onNotice(wantsPassword ? "This saved login has no password." : "This saved login has no username. Tap the password field."); return; }
    // Replace what the field holds, as a password manager does.
    if (send({ type: "key", key: "ControlOrMeta+A" }) && send({ type: "text", text: value.slice(0, 4096) })) onNotice(wantsPassword ? `Password for ${host(entry.origin)} filled.` : "Username filled. Tap the password field next.");
  });
  const saveBoxes = () => run(async () => {
    const { username, password } = boxes();
    if (!origin) throw new VaultError("This page has no website address to save a login for.", "damaged");
    if (!password) { onNotice("Put the password in the Password box first."); return; }
    const vault = await unlock();
    const saveOrigin = canonicalSaveOrigin(origin);
    await saveLogin(vault, saveOrigin, { username, password });
    refresh();
    if (live.current) setNames(previous => ({ ...previous, ...Object.fromEntries(loginsFor(origin).map(entry => [entry.id, previous[entry.id] ?? username])) }));
    onNotice(`Saved on this phone for ${host(saveOrigin)}.`);
  });

  const site = origin ? host(origin) : "this page";
  const fieldHint = !field ? "Tap a field on the page, then fill it." : field === "password" ? "Fills the password field you tapped." : "Fills the field you tapped with the username.";
  const unavailable = support === "no";
  return (
    <>
      {unavailable ? null : (
        <div className="saved-logins" aria-busy={busy}>
          <div className="saved-logins-head">
            <LockKeyhole size={15} aria-hidden="true" />
            <strong>Saved on this phone for {site}</strong>
          </div>
          {addressInView && entries.length ? <p className="saved-logins-note">Check that Chrome’s address bar in the picture shows {site} before filling.</p> : null}
          {entries.length === 0 ? <p className="saved-logins-note">Nothing saved yet. Fill the boxes below, then save them.</p> : !unlocked ? (
            <button className="button button-dark button-small" type="button" disabled={busy} onClick={() => { void run(async () => { await unlock(); }); }}>
              {busy ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : <Fingerprint size={16} aria-hidden="true" />}
              Unlock with passkey
            </button>
          ) : (
            <>
              <p className="saved-logins-note">{fieldHint}</p>
              <ul className="saved-login-list">
                {entries.map(entry => (
                  <li key={entry.id}>
                    <span>{names[entry.id] || "No username"}</span>
                    <button className="button button-dark button-small" type="button" disabled={busy || !canSend || !field}
                      aria-label={`Fill ${field === "password" ? "password" : "username"} for ${names[entry.id] || site}`} onClick={() => { void fill(entry); }}>
                      <KeyRound size={14} aria-hidden="true" /> Fill
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {error ? <p className="saved-logins-error" role="alert">{error}</p> : null}
        </div>
      )}
      {children}
      {unavailable ? <small>Saving logins needs a phone passkey, which this browser does not offer.</small> : (
        <>
          <button className="button button-light button-small" type="button" disabled={busy || !origin} onClick={() => { void saveBoxes(); }}>
            Save to this phone
          </button>
          <small>Saved logins are encrypted on this phone and open with your passkey. Keep Safe’s computer and website never store them, and your agent never receives them.</small>
        </>
      )}
    </>
  );
}

/** The Settings card: save Google, GitHub, and Apple accounts plus manage saved site logins. */
export function SavedLoginsSettings() {
  const [support, setSupport] = useState<"yes" | "no" | "maybe" | null>(null);
  const [entries, setEntries] = useState<VaultEntrySummary[]>(() => { try { return listLogins(); } catch { return []; } });
  const [present, setPresent] = useState(() => hasVault());
  const [confirming, setConfirming] = useState(false);
  const [addingProvider, setAddingProvider] = useState<SsoProvider | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const userInput = useRef<HTMLInputElement>(null);
  const passInput = useRef<HTMLInputElement>(null);
  const live = useRef(true);

  const clearFormInputs = useCallback(() => {
    if (userInput.current) userInput.current.value = "";
    if (passInput.current) passInput.current.value = "";
    setShowPassword(false);
  }, []);

  const reload = useCallback(() => {
    try { setEntries(listLogins()); } catch { setEntries([]); }
    setPresent(hasVault());
  }, []);

  useEffect(() => {
    live.current = true;
    void vaultSupport().then(value => { if (live.current) setSupport(value); });
    const changed = (event: StorageEvent) => { if (!event.key || event.key.startsWith("keep-safe.vault")) reload(); };
    const onHide = () => { clearFormInputs(); setAddingProvider(null); };
    const onVisibility = () => { if (document.visibilityState === "hidden") onHide(); };
    window.addEventListener("storage", changed);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onHide);
    return () => {
      live.current = false;
      clearFormInputs();
      window.removeEventListener("storage", changed);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onHide);
    };
  }, [reload, clearFormInputs]);

  const openProviderForm = (provider: SsoProvider) => {
    clearFormInputs();
    setError("");
    setNotice("");
    setAddingProvider(current => current === provider ? null : provider);
  };

  const submitProvider = async (event: React.FormEvent, provider: SsoProvider) => {
    event.preventDefault();
    if (busy) return;
    const username = userInput.current?.value.trim() ?? "";
    const password = passInput.current?.value ?? "";
    if (!username || !password) {
      setError(`Enter your ${SSO_PROVIDERS[provider].name} account and password.`);
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    clearFormInputs();
    try {
      const vault = hasVault() ? await unlockVault(authenticator) : await createVault(authenticator);
      await saveLogin(vault, SSO_PROVIDERS[provider].origin, { username, password });
      if (live.current) {
        reload();
        setAddingProvider(null);
        setNotice(`Saved ${SSO_PROVIDERS[provider].name} login on this phone. It will pop up only on pages that offer ${SSO_PROVIDERS[provider].name} sign-in.`);
      }
    } catch (reason) {
      if (live.current) setError(message(reason));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const otherEntries = entries.filter(entry => providerForOrigin(entry.origin) === null);
  const unavailable = support === "no";

  return (
    <section className="content-card settings-card">
      <div className="settings-card-head"><span className="settings-section-icon"><LockKeyhole size={20} aria-hidden="true" /></span><h2>Saved logins</h2></div>
      <p>Logins saved on this phone are encrypted under your passkey. You approve every use, and credentials are only typed on the exact matching website.</p>

      <div className="sso-settings-group">
        <h3>Google, GitHub &amp; Apple sign-in</h3>
        <p className="settings-note">Save these once to get a 1-tap prompt whenever a login page offers Sign in with Google, GitHub, or Apple.</p>
        <ul className="sso-provider-list">
          {SSO_PROVIDER_LIST.map(provider => {
            const meta = SSO_PROVIDERS[provider];
            const saved = providerLogins(provider);
            const open = addingProvider === provider;
            return (
              <li key={provider} className="sso-provider-item">
                <div className="sso-provider-row">
                  <div className="sso-provider-info">
                    <span className="sso-provider-badge"><ProviderIcon provider={provider} size={16} /></span>
                    <div>
                      <strong>{meta.name}</strong>
                      <small>{saved.length ? `${saved.length} saved on this phone` : "Not saved"}</small>
                    </div>
                  </div>
                  <div className="sso-provider-actions">
                    {!unavailable ? (
                      <button
                        type="button"
                        className={`button button-small ${open ? "button-dark" : "button-light"}`}
                        disabled={busy}
                        aria-expanded={open}
                        onClick={() => openProviderForm(provider)}
                      >
                        {open ? <X size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
                        {open ? "Cancel" : saved.length ? "Add / update" : `Save ${meta.name}`}
                      </button>
                    ) : null}
                    {saved.map((entry, idx) => (
                      <button
                        key={entry.id}
                        className="icon-button"
                        type="button"
                        aria-label={`Delete saved ${meta.name} login${saved.length > 1 ? ` ${idx + 1}` : ""}`}
                        onClick={() => { deleteLogin(entry.id); reload(); setNotice(""); }}
                      >
                        <Trash2 size={16} aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                </div>
                {open ? (
                  <form
                    className="sso-add-form"
                    method="post"
                    action={`#save-${provider}`}
                    autoComplete="on"
                    onSubmit={event => { void submitProvider(event, provider); }}
                  >
                    <div className="guided-field">
                      <label htmlFor={`sso-user-${provider}`}>{meta.usernameLabel}</label>
                      <input
                        ref={userInput}
                        id={`sso-user-${provider}`}
                        name="username"
                        type={meta.usernameInputType}
                        inputMode={meta.usernameInputType === "email" ? "email" : "text"}
                        autoComplete="username"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        placeholder={meta.usernamePlaceholder}
                        required
                      />
                    </div>
                    <div className="guided-field">
                      <label htmlFor={`sso-pass-${provider}`}>{meta.name} password</label>
                      <div className="input-with-button">
                        <input
                          ref={passInput}
                          id={`sso-pass-${provider}`}
                          name="password"
                          type={showPassword ? "text" : "password"}
                          autoComplete="current-password"
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          placeholder="Password"
                          required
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
                    <button type="submit" className="button button-dark button-small" disabled={busy}>
                      {busy ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <Fingerprint size={15} aria-hidden="true" />}
                      {busy ? "Saving…" : `Save ${meta.name} login with passkey`}
                    </button>
                  </form>
                ) : null}
              </li>
            );
          })}
        </ul>
        {unavailable ? <p className="settings-note">Saving logins needs a phone passkey with PRF support, which this browser does not offer.</p> : null}
        {error ? <p className="saved-logins-error" role="alert">{error}</p> : null}
        {notice ? <p className="settings-note" role="status">{notice}</p> : null}
      </div>

      {otherEntries.length ? (
        <div className="sso-settings-group">
          <h3>Other websites</h3>
          <ul className="saved-login-list">
            {otherEntries.map(entry => (
              <li key={entry.id}>
                <span>{host(entry.origin)}</span>
                <button className="icon-button" type="button" aria-label={`Delete saved login for ${host(entry.origin)}`} onClick={() => { deleteLogin(entry.id); reload(); }}><Trash2 size={16} aria-hidden="true" /></button>
              </li>
            ))}
          </ul>
        </div>
      ) : !entries.length ? (
        <p className="settings-note">{present ? "No logins saved yet." : "You can also save any website login during a sign-in."}</p>
      ) : null}

      {present ? (
        <div className="notification-actions">
          {confirming ? <>
            <button className="button button-dark" onClick={() => { forgetVault(); setConfirming(false); setAddingProvider(null); reload(); }}>Forget all saved logins</button>
            <button className="button button-light" onClick={() => setConfirming(false)}>Keep them</button>
          </> : <button className="button button-light" onClick={() => setConfirming(true)}>Forget saved logins…</button>}
        </div>
      ) : null}
      <p className="settings-note">Saved logins stay on this phone in this app. Clearing the browser’s site data removes them. The passkey stays in your phone’s passkey list as “Keep Safe saved logins”; you can delete it there after forgetting.</p>
    </section>
  );
}
