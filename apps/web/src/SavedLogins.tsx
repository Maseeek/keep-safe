import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Fingerprint, KeyRound, LoaderCircle, LockKeyhole, Trash2 } from "lucide-react";
import type { EditableKind, SsoProvider } from "../../../packages/shared/src/protocol";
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
  readLogin,
  saveLogin,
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
  /** The site the live page is on, as the bridge reports it. Null when it cannot tell. */
  origin: string | null;
  /** This site is doubtful, so nothing is filled into it or saved for it. */
  doubtful: boolean;
  /** What the owner last tapped on this page: null when nothing editable, or the tap is older than the page. */
  field: EditableKind | null;
  canSend: boolean;
  /** Has the bridge type a value into the focused field, only on that site. */
  fill: (value: string, secret: boolean, expectedOrigin: string) => Promise<{ ok: boolean; message?: string }>;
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
export function SavedLogins({ origin, doubtful, field, canSend, fill: fillField, boxes, onNotice, children }: Props) {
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
    if (!origin || doubtful) throw new VaultError("Keep Safe could not confirm this website, so nothing was filled.", "damaged");
    const value = wantsPassword ? login.password : login.username;
    if (!value) { onNotice(wantsPassword ? "This saved login has no password." : "This saved login has no username. Tap the password field."); return; }
    // Replaces what the field holds, as a password manager does. The page may
    // have moved on since the tap, so the bridge checks the site as it types.
    const result = await fillField(value.slice(0, 4096), wantsPassword, origin);
    if (!result.ok) throw new VaultError(result.message || "Nothing was filled. Check the page and try again.", "locked");
    onNotice(wantsPassword ? `Password for ${host(entry.origin)} filled.` : "Username filled. Tap the password field next.");
  });
  const saveBoxes = () => run(async () => {
    const { username, password } = boxes();
    if (doubtful) throw new VaultError("This website is doubtful, so no login is saved for it.", "damaged");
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
          <button className="button button-light button-small" type="button" disabled={busy || !origin || doubtful} onClick={() => { void saveBoxes(); }}>
            Save to this phone
          </button>
          <small>Saved logins are encrypted on this phone and open with your passkey. Keep Safe’s computer and website never store them, and your agent never receives them.</small>
        </>
      )}
    </>
  );
}

/** The Settings card: the websites with a saved login. Google, GitHub and Apple have their own page, Connectors. */
export function SavedLoginsSettings({ onConnectors }: { onConnectors: () => void }) {
  const [entries, setEntries] = useState<VaultEntrySummary[]>(() => { try { return listLogins(); } catch { return []; } });
  const [present, setPresent] = useState(() => hasVault());
  const [confirming, setConfirming] = useState(false);
  const reload = useCallback(() => {
    try { setEntries(listLogins()); } catch { setEntries([]); }
    setPresent(hasVault());
  }, []);
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (!event.key || event.key.startsWith("keep-safe.vault")) reload(); };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [reload]);
  const sites = entries.filter(entry => providerForOrigin(entry.origin) === null);
  return (
    <section className="content-card settings-card">
      <div className="settings-card-head"><span className="settings-section-icon"><LockKeyhole size={20} aria-hidden="true" /></span><h2>Saved logins</h2></div>
      <p>Logins saved on this phone are encrypted under your passkey. You approve every use, and credentials are only typed on the exact matching website.</p>
      {sites.length ? (
        <ul className="saved-login-list">
          {sites.map(entry => (
            <li key={entry.id}>
              <span>{host(entry.origin)}</span>
              <button className="icon-button" type="button" aria-label={`Delete saved login for ${host(entry.origin)}`} onClick={() => { deleteLogin(entry.id); reload(); }}><Trash2 size={16} aria-hidden="true" /></button>
            </li>
          ))}
        </ul>
      ) : <p className="settings-note">No website logins saved. You can save one during a sign-in.</p>}
      <div className="notification-actions">
        <button className="button button-light" onClick={onConnectors}>Google, GitHub and Apple</button>
        {!present ? null : confirming ? <>
          <button className="button button-dark" onClick={() => { forgetVault(); setConfirming(false); reload(); }}>Forget all saved logins</button>
          <button className="button button-light" onClick={() => setConfirming(false)}>Keep them</button>
        </> : <button className="button button-light" onClick={() => setConfirming(true)}>Forget saved logins…</button>}
      </div>
      <p className="settings-note">{confirming ? "This also removes the accounts under Connectors. " : ""}Saved logins stay on this phone in this app. Clearing the browser’s site data removes them. The passkey stays in your phone’s passkey list as “Keep Safe saved logins”; you can delete it there after forgetting.</p>
    </section>
  );
}
