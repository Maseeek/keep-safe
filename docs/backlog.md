# Product backlog

## First usable release

- [x] Mobile-first request queue, approval, denial, activity, connection setup.
- [x] Real interactive browser handoff, with clear origin and live status.
- [x] Authenticated local bridge, separate owner and agent credentials.
- [x] No password storage, bounded expiring control, revoked terminal sessions.
- [x] MCP and HTTP integrations with real agent resume flow.
- [ ] Phone web push delivered on a physical device (subscription API, worker and installation guidance implemented).
- [x] Meaningful explicit demo mode for visitors without a bridge.
- [x] End-to-end fixture proving login and reuse of authenticated browser state.
- [x] Security tests, mobile/desktop browser QA, CI, and live production verification. Latest results are in [progress.md](progress.md).
- [x] Verified Vercel deployment linked from GitHub.
- [x] Verified owner contact and bounded recurring continuation.

## After first release

- [x] Independent cross-provider architecture review and fixes for confirmed findings. Further release reviews remain part of iteration.
- [x] Phone pairing with separate keys, device listing, and immediate device revocation. Originally a fixed seven days, now 30 days after last use.
- [x] Compatibility examples and config generator for T3 Code, Codex, Claude and Antigravity.
- [x] Multi-hop popup recovery, touched-page password clearing, and documented unsupported authentication methods.
- [x] Full live origin display, mobile stream release on leaving a request, and scroll/rate-limit reconnect regression coverage.
- [x] Offline owner/agent key replacement, exclusive CLI configuration locking, and documented crash recovery.
- [x] Easier tunnel setup and read-only connection diagnostics, with private loopback transport and documented remote-verification limits.
- [x] Larger phone text and touch targets, full-origin inspection, named remote keys, and modal keyboard/focus recovery.
- [ ] Complete remote webpage navigation and physical assistive-technology testing. A bounded value-free navigator supports native controls in nested open roots and supported HTTP(S) frames; opaque/sandbox-attribute/srcdoc frames, closed roots and custom widgets remain limited.
- [x] Privacy-preserving memory-only history retention and owner cleanup, with pending browser work and unexpired handoffs protected. Persistent cookie/session retention remains outside this release.
- [x] Product validation plan and future hosted/team offer hypotheses, without enabling billing or spending. See [validation.md](validation.md) and [product.md](product.md); demand and prices remain unvalidated.
- [ ] Owner-approved private pilot with physical phones, real repeat-use evidence and measured relay/support economics before any hosted paid service.
- [x] Participant-safe synthetic login/resume rehearsal before a real-phone pilot, without weakening the managed browser's private-network boundary. Physical-device pilot evidence remains outstanding.
- [x] Per-computer notification enrollment checks, independent disable controls and explicit browser-key switching, with pairing preserved. Physical delivery remains a separate open requirement.
- [x] Open web-component control navigation and verified password clearing before handback, with bounded scans and value-free focus metadata. Closed roots and website-retained JavaScript data remain outside this support boundary.
- [x] Embedded native control navigation with explicit frame origins, legacy-client opt-in protection, bounded frame scans and confirmed top-to-child focus. Physical accessibility and broader widget support remain open.
- [x] Mobile keyboard panel for native checkbox/radio/select activation, Escape and navigation keys, with failed-focus protection across refresh/reconnect. Real Chromium phone-sized login and resume checks pass; physical keyboard/assistive-technology evidence remains open.
- [x] Direct mobile swipe scrolling with positioned nested-area input, tap/gesture separation and lifecycle cancellation. Chromium touch-emulated login/resume is verified; physical-device gesture and pinch behavior remain open.
- [x] Background browser pause with draft clearing, explicit resume, renewed focus and safe controller release. Controlled lifecycle signals with real sockets/Chromium pass; physical-phone suspension and app-switcher behavior remain unverified.
- [x] Managed-browser Back, Forward and Reload, with document form-resubmission blocking, draft clearing, fresh-image/focus requirements and explicit recovery after interrupted navigation. Attached browsers retain website controls; broader widgets and physical accessibility remain open.
- [x] Notification routing bound to current pairing metadata and the exact request, with neutral legacy/wrong-source startup and explicit protection for an active browser view. Physical notification display/delivery remains unverified.

- [x] One-time pairing codes with QR, link and typed entry, replacing owner-key links for normal setup. Phone keys renew on use and end after 30 idle days.
- [x] `keep-safe` command with background bridge, automatic route choice (Tailscale, Cloudflare quick tunnel, local), agent registration and on-demand start from the MCP server.
- [x] Welcome flow for phones and computers, with the agent setup prompt and a demo entry.
- [x] Phone-sized managed browser, full-screen live view, live typing with the phone keyboard, faster frame updates.
- [x] Interface rebuild with light and dark themes.
- [x] Default route that needs nothing on the phone: a supervised Cloudflare quick tunnel with a fetched, checksum-verified `cloudflared`. One scan pairs, a second scan re-links the same phone, and notifications carry a changed address.
- [x] Short QR code page link (`/#qr=CODE`) for agents to hand over, and `setup` output written for a person who cannot see the terminal.
- [x] `--html FILE` on `pair` and `setup`: the QR code as a self-contained HTML page that clients with inline HTML rendering, such as T3 Code, can show in the conversation.
- [ ] An address that survives a computer restart without notifications. Needs a small hosted directory; the owner's free Supabase organisation had no project slot on 13 November 2026.
- [ ] Show the pairing QR code on the website before setup runs. Depends on the directory above.
- [ ] Verify on physical phones: camera scanner, keyboard raise and fit on iOS and Android, Home Screen pairing on iOS, notification delivery.
- [ ] Verify the Tailscale HTTPS route end to end on a tailnet with certificates enabled.
- [x] Start the bridge at login (systemd user unit, launchd agent) from `keep-safe setup` and `keep-safe service install` (0.10.0, issue #20), so the bridge survives agent restarts and reboots outside an MCP process scope.
- [ ] Publish to npm so `npx keep-safe` works without the GitHub prefix.
- [x] Raw gestures and a live stream: real touch forwarding with momentum, drags for sliders and captcha puzzles, long press, mouse hover and drag, two-finger zoom of the view on the phone, and pushed binary frames at up to about thirty a second. Pinch zoom of the website itself was tried and rejected as unstable. Physical-device behaviour is unverified.
- [x] Open the owner's installed Google Chrome as a visible window for managed sessions, so websites see an ordinary browser. Linux with a display only; other systems opt in with `KEEP_SAFE_BROWSER=chrome`.
- [ ] Verify the Chrome window route with the screen locked and the display off, on macOS and Windows, and against a website that showed a captcha to the hidden browser.
- [x] Tab switcher, paste from the phone, text selection with copy back, and boxes a phone password manager can fill. No address bar, as agreed with the owner on 16 November 2026.
- [x] Surface **Passwords** beside **Keyboard** when an email or password field is focused, focus the matching box synchronously on tap, stop `LiveKeyboard` stealing focus while **Passwords** is open, keep the form above the phone keyboard, and use `method="post"` + `type="submit"` login-form semantics with a site-search hint.
- [ ] Verify on a physical phone that password managers offer to fill the **Passwords** boxes, and how iOS and Android prompt for clipboard access.
- [x] Sign in to Google (YouTube, Gmail) without remote debugging: Chrome on a private X display with screen capture and real input, reopened with debugging for the agent at handback. Linux with `ffmpeg` and `Xvfb` or `Xephyr`. Owner verified YouTube on 19 November 2026.
- [ ] Complete a real Google sign-in through it and confirm YouTube keeps the agent signed in after the handback. Needs the owner.
- [x] Keyboard rise for the desktop sign-in, from Chrome's accessibility focus on a private bus, and swipe scrolling that follows the finger instead of a full wheel step per batch.
- [x] Drags and long press for the desktop sign-in (0.10.0, issue #19): long-press-to-drag in `ClassicSurface` and XTEST touch/mouse drag translation in `desktop.ts`.
- [ ] Verify on the owner's phone that the keyboard rises on Google's email field and that swipe scrolling feels right.
- [x] Saved logins on the phone, encrypted under a passkey (WebAuthn PRF), approved per use and filled only into a matching field on the saved site, modelled on Instinct's 1Password approach. Agents can name the fields a sign-in needs (`fields`). Agreed with the owner on 23 November 2026.
- [ ] Verify saved logins on physical phones: passkey creation and PRF on Android Chrome and iOS Safari, and the fill in a real Google sign-in.
- [ ] One-time codes (TOTP) in saved logins, and approvals that last longer than one opening of the panel, if the owner wants them.
- [x] Form-first "Fill & Confirm" login with 2FA escalation (0.9.0, issue #16): detects login/OTP/push-challenge/signed-in stages, renders standard `method="post"` native login & OTP cards with Pixel 7 / Android Autofill semantics (`autocomplete="username"`, `current-password`, `one-time-code`, **Copy site**), 1-tap passkey vault sign-in, trusted human-paced typing (1-step & 2-step), origin binding, and a 1-tap **Live browser** switch.
- [x] The Sign-in form types only into the site it names (0.10.1): real address from Chrome's accessibility tree in desktop sign-in, `expectedOrigin` required for every browser.
- [ ] Give the **Passwords** panel over a Chrome window's live page the same site check.
- [ ] Verify Form-first + Android / Pixel 7 Gboard password manager autofill strip on a physical Pixel 7 (issue #23; Chromium/Android form semantics and Copy site hardened in both Form-First and live Passwords tray in 0.10.0, physical device verification pending).
- [x] Persistent site profiles and optional per-site auto-approve (0.10.0, issue #22): opt-in 24h/7d per-origin profiles with password saving disabled, low-risk auto-approve with login-form fallback, high-risk manual-approve enforcement, expiry pruning, and 1-tap Sign out & wipe.
- [x] Declutter live browser UI into a minimal mobile-browser shell (0.9.1, issue #17): single-row bottom dock (`Back`, `Forward`, `Reload`, `Keyboard`, `Passwords`, `⋯`), rare tools tucked into the `⋯` drawer, and non-overlapping toast placement.
- [x] End-to-end encryption (E2EE) over WebSocket (0.10.0, issue #18: pinned P-256 ECDH + ephemeral forward secrecy + AES-256-GCM JSON & binary encryption with replay/tamper/downgrade rejection) and adaptive JPEG / desktop drags / WebRTC signaling & DataChannel fallback (0.10.0, issue #19). Physical-phone smooth streaming/autofill checks remain open (#21, #23).
- [x] Saved Google, GitHub, and Apple logins with contextual 1-tap SSO prompts (0.11.0): save passkey-locked Google, GitHub, and Apple accounts in **Settings → Saved logins** (or during sign-in); when a login page actually displays a visible Google, GitHub, or Apple sign-in button, **Sign-in form** prompts to continue with the matching saved account, clicks the provider button, strictly verifies the authentic provider origin (`accounts.google.com`, `github.com`, `appleid.apple.com` / `idmsa.apple.com`) before typing any credentials, and escalates cleanly to 2FA/consent/handback. Physical-phone real-provider sign-in verification remains open.
- [x] Connectors page (Google and GitHub first, Apple with limits), provider buttons in desktop sign-in, and the form as the default on every site that asks (0.12.0).
- [ ] Complete a saved Google and a saved GitHub sign-in through Connectors on the owner's phone.
- [ ] An older release's command must not replace a newer running bridge: a stale `npx` copy does, and ends the sign-ins in progress.

Prioritize the complete live login workflow and safety over cosmetic expansion. Keep this list current from evidence.
