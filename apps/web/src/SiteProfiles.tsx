import { useCallback, useEffect, useState } from "react";
import { Clock3, Globe, LoaderCircle, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import type { SiteProfile } from "../../../packages/shared/src/protocol";
import type { Workspace } from "./workspace";

function hostOf(origin: string) {
  try { return new URL(origin).host; } catch { return origin; }
}

function expiryLabel(expiresAt: string) {
  return new Date(expiresAt).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function SiteProfilesSettings({
  workspace,
  notify,
}: {
  workspace: Workspace;
  notify: (message: string) => void;
}) {
  const [profiles, setProfiles] = useState<SiteProfile[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const enabled = Boolean(workspace.connection && workspace.info?.siteProfilesAvailable);

  const load = useCallback(async () => {
    if (!enabled) { setProfiles([]); return; }
    setLoading(true);
    setError("");
    try {
      const result = await workspace.api<{ profiles: SiteProfile[] }>("/api/profiles");
      setProfiles(result.profiles ?? []);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to load saved site sessions.");
    } finally {
      setLoading(false);
    }
  }, [enabled, workspace.api]);

  useEffect(() => {
    if (workspace.status === "connected" && enabled) void load();
  }, [workspace.status, enabled, load]);

  if (!enabled) return null;

  const toggleAutoApprove = async (profile: SiteProfile) => {
    setBusyId(profile.id);
    setError("");
    try {
      const result = await workspace.api<{ profile: SiteProfile }>(`/api/profiles/${encodeURIComponent(profile.id)}/policy`, {
        method: "POST",
        body: JSON.stringify({ autoApprove: !profile.autoApprove }),
      });
      setProfiles(previous => previous.map(item => item.id === profile.id ? result.profile : item));
      notify(result.profile.autoApprove
        ? `Auto-approve enabled for ${hostOf(profile.origin)} until ${expiryLabel(profile.expiresAt)}.`
        : `Manual approval restored for ${hostOf(profile.origin)}.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not update policy.");
    } finally {
      setBusyId(null);
    }
  };

  const wipe = async (profile: SiteProfile) => {
    setBusyId(profile.id);
    setError("");
    try {
      await workspace.api(`/api/profiles/${encodeURIComponent(profile.id)}/revoke`, {
        method: "POST",
        body: "{}",
      });
      setProfiles(previous => previous.filter(item => item.id !== profile.id));
      notify(`Signed out & wiped saved session for ${hostOf(profile.origin)}.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not wipe saved session.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="content-card settings-card" aria-labelledby="saved-sessions-title">
      <div className="section-title">
        <div className="settings-card-head">
          <span className="settings-section-icon"><Globe size={20} aria-hidden="true" /></span>
          <h2 id="saved-sessions-title">Saved site sessions</h2>
        </div>
        <button className="icon-button" aria-label="Refresh saved site sessions" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={15} className={loading ? "spin" : ""} />
        </button>
      </div>
      <p>
        Sites you opted to keep signed in on your computer. Only isolated browser session profiles are kept — zero passwords are stored.
      </p>
      {error ? <p className="device-list-error" role="alert">{error}</p> : null}
      {loading && !profiles.length ? (
        <p className="device-list-message"><LoaderCircle className="spin" size={14} /> Loading saved sessions…</p>
      ) : profiles.length ? (
        <div className="paired-device-list">
          {profiles.map(profile => (
            <div className="paired-device-row site-profile-row" key={profile.id}>
              <div>
                <strong>{hostOf(profile.origin)}</strong>
                <p>
                  <Clock3 size={11} aria-hidden="true" />
                  Expires {expiryLabel(profile.expiresAt)}
                  {profile.highRisk ? " · Manual approval only" : profile.autoApprove ? " · Auto-approve on" : ""}
                </p>
                {!profile.highRisk ? (
                  <label className="checkbox-label site-profile-auto">
                    <input
                      type="checkbox"
                      checked={profile.autoApprove}
                      disabled={busyId === profile.id}
                      onChange={() => { void toggleAutoApprove(profile); }}
                    />
                    Auto-approve future reuse
                  </label>
                ) : (
                  <small className="site-profile-risk"><ShieldAlert size={12} aria-hidden="true" /> High-risk site stays manual-approve.</small>
                )}
              </div>
              <button
                type="button"
                className="button button-light button-small"
                disabled={busyId === profile.id}
                onClick={() => { void wipe(profile); }}
              >
                <Trash2 size={13} aria-hidden="true" /> Sign out &amp; wipe
              </button>
            </div>
          ))}
        </div>
      ) : (
        <p className="device-list-message">
          No saved site sessions. Choose “Keep signed in” when handing back a sign-in to skip logging in again for 24 hours or 7 days.
        </p>
      )}
    </section>
  );
}
