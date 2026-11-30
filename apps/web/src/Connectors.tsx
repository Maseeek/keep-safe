import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Check, Eye, EyeOff, Fingerprint, LoaderCircle, Plus, ShieldCheck, X } from "lucide-react";
import type { SsoProvider } from "../../../packages/shared/src/protocol";
import { ProviderIcon } from "./SavedLogins";
import {
  browserAuthenticator,
  createVault,
  deleteLogin,
  hasVault,
  providerLogins,
  saveLogin,
  SSO_PROVIDERS,
  unlockVault,
  vaultSupport,
  VaultError,
} from "./vault";

const authenticator = browserAuthenticator();

/** Connectors that work from the button to the password on every kind of
 * browser come first. Apple asks for the password in a frame of another site,
 * which a Chrome window will not fill. */
const groups: ReadonlyArray<{ title: string; note?: string; providers: readonly SsoProvider[] }> = [
  { title: "Supported", providers: ["google", "github"] },
  { title: "Limited", note: "Apple’s button is pressed for you. In a Chrome window you finish the sign-in in the live browser.", providers: ["apple"] },
];

/** One place for the accounts that sign in to other websites. An account is a
 * saved login on the provider's own site, in the passkey-locked vault. */
export function Connectors({ isDemo }: { isDemo: boolean }) {
  const [support, setSupport] = useState<"yes" | "no" | "maybe" | null>(null);
  const [, setVersion] = useState(0);
  const [open, setOpen] = useState<SsoProvider | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ provider: SsoProvider; text: string } | null>(null);
  const [notice, setNotice] = useState("");
  const userInput = useRef<HTMLInputElement>(null);
  const passInput = useRef<HTMLInputElement>(null);
  const live = useRef(true);

  const clear = useCallback(() => {
    if (userInput.current) userInput.current.value = "";
    if (passInput.current) passInput.current.value = "";
    setShowPassword(false);
  }, []);
  useEffect(() => {
    live.current = true;
    void vaultSupport().then(value => { if (live.current) setSupport(value); });
    const changed = (event: StorageEvent) => { if (!event.key || event.key.startsWith("keep-safe.vault")) setVersion(value => value + 1); };
    const hide = () => { clear(); setOpen(null); setRemoving(null); };
    const visibility = () => { if (document.visibilityState === "hidden") hide(); };
    window.addEventListener("storage", changed);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", hide);
    return () => {
      live.current = false;
      clear();
      window.removeEventListener("storage", changed);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", hide);
    };
  }, [clear]);

  const toggle = (provider: SsoProvider) => {
    clear(); setError(null); setNotice(""); setRemoving(null);
    setOpen(current => current === provider ? null : provider);
  };
  const submit = async (event: FormEvent, provider: SsoProvider) => {
    event.preventDefault();
    if (busy || isDemo) return;
    const { name, origin } = SSO_PROVIDERS[provider];
    const username = userInput.current?.value.trim() ?? "";
    const password = passInput.current?.value ?? "";
    if (!username || !password) { setError({ provider, text: `Enter your ${name} account and password.` }); return; }
    setBusy(true); setError(null); setNotice("");
    clear();
    try {
      const vault = hasVault() ? await unlockVault(authenticator) : await createVault(authenticator);
      await saveLogin(vault, origin, { username, password });
      if (live.current) { setOpen(null); setNotice(`${name} connected on this phone.`); setVersion(value => value + 1); }
    } catch (reason) {
      if (live.current) setError({ provider, text: reason instanceof VaultError ? reason.message : "Saved logins are unavailable in this browser." });
    } finally { if (live.current) setBusy(false); }
  };

  const unavailable = support === "no";
  const card = (provider: SsoProvider) => {
    const meta = SSO_PROVIDERS[provider];
    const saved = providerLogins(provider);
    const editing = open === provider;
    return (
      <li key={provider} className="sso-provider-item">
        <div className="sso-provider-row">
          <div className="sso-provider-info">
            <span className="sso-provider-badge"><ProviderIcon provider={provider} size={18} /></span>
            <div>
              <strong>{meta.name}</strong>
              <small className={saved.length ? "connector-on" : undefined}>
                {saved.length ? <><Check size={13} aria-hidden="true" /> {saved.length === 1 ? "Connected" : `${saved.length} accounts connected`}</> : "Not connected"}
              </small>
            </div>
          </div>
          {unavailable || isDemo ? null : (
            <button type="button" className={`button button-small ${editing || saved.length ? "button-light" : "button-dark"}`} disabled={busy} aria-expanded={editing}
              aria-label={editing ? `Cancel connecting ${meta.name}` : saved.length ? `Add or update a ${meta.name} account` : `Connect ${meta.name}`} onClick={() => toggle(provider)}>
              {editing ? <X size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
              {editing ? "Cancel" : saved.length ? "Add or update" : "Connect"}
            </button>
          )}
        </div>
        {editing ? (
          <form className="sso-add-form" method="post" action={`#connect-${provider}`} autoComplete="on" onSubmit={event => { void submit(event, provider); }}>
            <div className="guided-field">
              <label htmlFor={`sso-user-${provider}`}>{meta.usernameLabel}</label>
              <input ref={userInput} id={`sso-user-${provider}`} name="username" type={meta.usernameInputType} inputMode={meta.usernameInputType === "email" ? "email" : "text"}
                autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder={meta.usernamePlaceholder} required />
            </div>
            <div className="guided-field">
              <label htmlFor={`sso-pass-${provider}`}>{meta.name} password</label>
              <div className="input-with-button">
                <input ref={passInput} id={`sso-pass-${provider}`} name="password" type={showPassword ? "text" : "password"}
                  autoComplete="current-password" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="Password" required />
                <button type="button" className="icon-button guided-eye" aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword} onClick={() => setShowPassword(value => !value)}>
                  {showPassword ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
                </button>
              </div>
            </div>
            {error?.provider === provider ? <p className="saved-logins-error" role="alert">{error.text}</p> : null}
            <button type="submit" className="button button-dark" disabled={busy}>
              {busy ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : <Fingerprint size={16} aria-hidden="true" />}
              {busy ? "Saving…" : `Save ${meta.name} with passkey`}
            </button>
          </form>
        ) : null}
        {saved.length && !editing ? (
          <ul className="connector-accounts">
            {saved.map((entry, index) => (
              <li key={entry.id}>
                <span>{saved.length > 1 ? `Account ${index + 1}, saved` : "Saved"} {new Date(entry.updatedAt).toLocaleDateString()}</span>
                {removing === entry.id ? <span className="connector-confirm">
                  <button type="button" className="button button-dark button-small" onClick={() => { deleteLogin(entry.id); setRemoving(null); setNotice(`${meta.name} account removed from this phone.`); setVersion(value => value + 1); }}>Remove account</button>
                  <button type="button" className="button button-light button-small" onClick={() => setRemoving(null)}>Keep</button>
                </span> : <button type="button" className="text-link" aria-label={`Remove ${meta.name} account${saved.length > 1 ? ` ${index + 1}` : ""}`} onClick={() => { setNotice(""); setRemoving(entry.id); }}>Remove</button>}
              </li>
            ))}
          </ul>
        ) : null}
      </li>
    );
  };

  return (
    <div className="page-column connectors-page">
      <div className="section-title"><h1>Connectors</h1></div>
      <p className="connectors-intro">Connect an account once. When a website offers to sign in with it, the sign-in form lets you approve with your passkey, and Keep Safe presses the button and fills in the rest.</p>
      {notice ? <p className="settings-note" role="status">{notice}</p> : null}
      {groups.map(group => (
        <section key={group.title} className="content-card settings-card">
          <h2 className="connectors-group">{group.title}</h2>
          {group.note ? <p className="settings-note">{group.note}</p> : null}
          <ul className="sso-provider-list">{group.providers.map(card)}</ul>
        </section>
      ))}
      {isDemo ? <p className="settings-note">Pair this phone with your computer before connecting an account. The demo never asks for real logins.</p> : null}
      {unavailable ? <p className="settings-note">Connecting an account needs a passkey that can protect it, which this browser does not offer.</p> : null}
      <p className="privacy-strip"><ShieldCheck size={16} aria-hidden="true" /> Accounts are encrypted on this phone and typed only on the provider’s own site. Your agent never receives them. Codes and phone prompts still come to you.</p>
    </div>
  );
}
