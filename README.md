<img src="apps/web/public/icon.svg" width="60" height="60" alt="Keep Safe shield">

# Keep Safe

[![CI](https://github.com/Maseeek/keep-safe/actions/workflows/checks.yml/badge.svg)](https://github.com/Maseeek/keep-safe/actions/workflows/checks.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)](tsconfig.json)
[![Node](https://img.shields.io/badge/Node-%3E%3D20.19-339933)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-183d32)](LICENSE)

Your coding agent hit a login page. Sign in from your phone and hand the browser back.

Keep Safe streams your agent's real browser to your phone over an end-to-end encrypted WebSocket. You approve the request, sign in using a native form, a passkey-locked saved login, or the live browser view, and hand control back. The agent continues in the same authenticated browser while passwords and cookies stay off the agent and off any third-party server.

**[Try the live app & demo](https://keep-safe-eight.vercel.app)** · [Architecture & security](docs/architecture.md) · [Connection guide](docs/connection.md) · [Phone app guide](docs/phone.md) · [CLI reference](docs/cli.md) · [Agent integrations](docs/integrations.md)

<p align="center">
  <img src="docs/images/phone-welcome.png" width="195" alt="Keep Safe welcome screen on a phone">
  <img src="docs/images/phone-form.png" width="195" alt="Form-first GitHub sign-in screen on a phone">
  <img src="docs/images/phone-live.png" width="195" alt="Live streamed GitHub sign-in page with minimal mobile dock">
  <img src="docs/images/desktop-pairing.png" width="260" alt="One-time pairing QR code shown on the computer">
</p>

## How it works

```mermaid
flowchart LR
  Agent["AI Agent\n(Claude Code, Codex, Cursor, T3 Code)"]
  MCP["MCP Server / HTTP API\n(agent key)"]
  Bridge["Local Node.js Bridge\n(127.0.0.1:4318)"]
  Browser["Local Chromium or\nDesktop Chrome (Xvfb/X11)"]
  Route["Cloudflare Tunnel\nor Tailscale"]
  Phone["Phone PWA\n(Vercel or local)"]

  Agent <-->|stdio / HTTP| MCP
  MCP <-->|loopback HTTP| Bridge
  Bridge <-->|CDP or XTEST + AT-SPI2| Browser
  Bridge <-->|E2EE WebSocket\nP-256 ECDH + AES-256-GCM| Route
  Route <-->|HTTPS / WSS| Phone
```

1. An agent calls `request_login` over MCP (or HTTP) and waits on `wait_for_login`.
2. Your phone receives a request in the inbox (with optional Web Push notifications).
3. You approve it and sign in through the native **Sign-in form** or the **Live browser** stream.
4. You tap **Done, hand back**. The bridge drains in-flight input, clears any leftover password fields, and returns the local debugging endpoint (`cdpUrl`) to the agent. If you decline instead, you can add a note that tells the agent what to do.

## Engineering highlights

- **End-to-end encrypted control and frame transport.** Pairing establishes pinned P-256 ECDH keys; each WebSocket session derives forward-secret AES-256-GCM keys via HKDF-SHA-256 with monotonic nonces and AAD binding across both JSON control messages and binary H.264/image frames (`packages/shared/src/e2ee.ts`).
- **Form-first sign-in, passkey vault, and origin-checked SSO.** Login pages open into a native `method="post"` form compatible with mobile password managers, backed by an optional phone-only vault encrypted under a WebAuthn PRF passkey-derived key (`apps/web/src/vault.ts`). Google and GitHub buttons trigger a two-phase flow that clicks the provider button and verifies the destination origin before typing anything. Two-factor OTP and push challenges escalate automatically.
- **Anti-detection desktop sign-in on Linux.** Sites such as Google reject sign-ins from browsers launched with `--remote-debugging-port`. When `ffmpeg` and `Xvfb`/`Xephyr` are available, the bridge launches installed Chrome without debugging flags on a private X display (`MIT-MAGIC-COOKIE-1`), streams live 60 fps H.264 video (falling back to MJPEG when unavailable), injects real keyboard/mouse input over a minimal X11/XTEST client (`packages/bridge/src/x11.ts`), reads focused field types and document origins over a private `dbus-daemon` + AT-SPI2 bus (`packages/bridge/src/atspi.ts`), and cleanly reopens the profile with CDP only at handback.
- **Low-latency H.264 + WebCodecs live view.** Streams moving browser frames as in-memory H.264 video decoded by the phone's WebCodecs `VideoDecoder` onto an overlay canvas, paired with crisp full-resolution WebP stills on settle, direct loopback CDP screencasting (`TCP_NODELAY`), byte-budgeted ack pacing, timestamped touch gesture forwarding for real flick momentum, automatic JPEG fallback, and pluggable WebRTC DataChannel transport.
- **Strict privilege and network isolation.** Owner, paired-phone (revocable, 30-day rolling expiry, stored as SHA-256 digests), and agent keys are strictly separated. Single-use pairing codes never contain keys. Managed browsers route outbound traffic through a local DNS-validating proxy that blocks private and reserved IP ranges (`packages/bridge/src/network.ts`), and CDP stays on loopback.

## Set up in two minutes

Requires Node.js 20.19 or newer on the computer running your agents, plus a phone.

### 1. On your computer

Paste this into any coding agent (Claude Code, Codex, Cursor, T3 Code, and so on):

```text
Set up Keep Safe on this computer so I can approve website logins from my phone.

1. Run: npx -y github:Maseeek/keep-safe setup
   It needs Node.js 20 or newer and takes a minute or two the first time. It starts Keep Safe in the background, adds its MCP server to the agent CLIs it finds, and opens a page with a QR code in my browser.
2. I cannot see your terminal. Give me the "QR code page" link from its output as a clickable link, and tell me to scan the QR code on that page with my phone camera. One scan pairs my phone.
3. If your own MCP settings were not updated, add the JSON it printed under "Other MCP clients".
4. From now on, when a website needs me to sign in, call the keep-safe request_login tool, wait with wait_for_login, then continue in the same browser once I hand it back. Never ask me for passwords in chat.
```

Or run it yourself:

```bash
npx -y github:Maseeek/keep-safe setup
```

`setup` installs Playwright's Chromium if missing, starts the bridge in the background with a login service (`systemd --user` or `launchd`, skip with `--no-service`), opens a secure route for your phone, registers the MCP server with supported agent CLIs, and opens a one-time pairing QR code page.

For a permanent `keep-safe` command, install globally: `npm install -g github:Maseeek/keep-safe`, then run `keep-safe setup`.

### 2. On your phone

Scan the QR code with your phone camera. Keep Safe opens, exchanges the single-use code for a revocable device key, and offers notifications.

On iPhone, open [keep-safe-eight.vercel.app](https://keep-safe-eight.vercel.app) in Safari, choose **Share -> Add to Home Screen**, open the installed app, and tap **Scan QR code**. iOS isolates Home Screen app storage from Safari, and Web Push requires Home Screen installation.

### 3. Try it

Ask your agent to sign in to a site using Keep Safe, or practise with an isolated synthetic login page that contacts no external network:

```bash
keep-safe rehearse     # or: npx -y github:Maseeek/keep-safe rehearse
```

## Connecting your phone

By default, Keep Safe opens a free Cloudflare quick tunnel using a checksum-verified `cloudflared` binary fetched into `~/.keep-safe/bin`. No account or phone app is required. Pick another route with `--route`:

| Route | Flag | Phone needs | Address persists across reboot | Notifications |
| --- | --- | --- | --- | --- |
| Cloudflare quick tunnel | Default (`--route auto`) | Nothing | Updates via push or one re-scan | Yes |
| Tailscale with HTTPS | `--route tailscale` (HTTPS enabled) | Tailscale | Yes | Yes |
| Tailscale HTTP | `--route tailscale` | Tailscale | Yes | No |
| Localhost only | `--route local` | Same machine | Yes | No |

See the [connection guide](docs/connection.md) for route details, Tailscale Serve setup, and troubleshooting.

## Commands

```text
keep-safe setup        Install browser, start bridge, add MCP server, show pairing QR code
keep-safe pair         Show a one-time QR code to pair a phone
keep-safe up           Start Keep Safe in the background
keep-safe down         Stop the background bridge and tunnel
keep-safe status       Show bridge status, phone address, and paired phones
keep-safe service      Install, check, or remove the login service (systemd / launchd)
keep-safe mcp          Run the stdio MCP server (starts the bridge on demand)
keep-safe doctor       Diagnose configuration, Chromium, CORS, and WebSocket reachability
keep-safe rehearse     Practise a handoff with an isolated synthetic page
keep-safe rotate-keys  Replace owner or agent keys offline (stop Keep Safe first)
```

Keys and state live in `~/.keep-safe` with owner-only file permissions. Full flags and environment variables are in the [CLI reference](docs/cli.md).

## Use it from your agents

`keep-safe setup` registers the MCP server automatically where possible. To add it manually:

```bash
claude mcp add --scope user keep-safe -- npx -y github:Maseeek/keep-safe mcp
codex mcp add keep-safe -- npx -y github:Maseeek/keep-safe mcp
```

For other MCP clients:

```json
{
  "mcpServers": {
    "keep-safe": {
      "command": "npx",
      "args": ["-y", "github:Maseeek/keep-safe", "mcp"]
    }
  }
}
```

The MCP server exposes `request_login`, `wait_for_login`, and `get_login_request`. Agents with their own Chromium instance can pass its loopback `cdp_url`; otherwise Keep Safe opens an isolated managed browser and returns its `cdpUrl` only after explicit handback. See [agent integrations](docs/integrations.md) for the HTTP API and WebSocket protocol.

## Architecture and workspace layout

Keep Safe is a strict TypeScript monorepo organized into five packages:

| Path | Role |
| --- | --- |
| [`apps/web`](apps/web) | React 19 + Vite PWA with form-first sign-in, Connectors, passkey-locked WebAuthn PRF vault, live gesture/stream view, Web Push service worker, and offline demo mode. |
| [`packages/bridge`](packages/bridge) | Local Node.js server owning request state, auth, rate limits, Playwright/CDP browser control, Linux Xvfb/X11/AT-SPI2 desktop sign-in, private-IP blocking proxy, and Web Push delivery. |
| [`packages/cli`](packages/cli) | The `keep-safe` CLI: setup, QR pairing, daemon lifecycle, `cloudflared` and Tailscale routing, MCP registration, and `systemd`/`launchd` service management. |
| [`packages/mcp`](packages/mcp) | Model Context Protocol stdio server and proxy-isolated loopback HTTP client. |
| [`packages/shared`](packages/shared) | Shared protocol schemas and WebSocket E2EE primitives (`P-256 ECDH`, `HKDF-SHA-256`, `AES-256-GCM`). |

## Security

- No passwords are stored on the computer, bridge, or hosted web app. Input is never logged, cookies stay on your computer, and no screen recordings or traces are written.
- Opt-in saved logins live solely in your phone's storage, encrypted under a key derived from a WebAuthn PRF passkey, unlocked per use, and origin-bound.
- Every post-auth WebSocket frame and control command is end-to-end encrypted between the phone and the local bridge.
- Managed browsers block private and loopback network targets, disable downloads, and clear remaining password fields before handing control back to the agent.

Read [SECURITY.md](SECURITY.md) for reporting vulnerabilities and [docs/architecture.md](docs/architecture.md) for the full threat model.

## Known limits

- Your computer must stay awake while Keep Safe runs. The hosted PWA serves static assets only.
- Handoffs default to 10 minutes (30 minutes maximum). Managed browsers close at the deadline even after handback.
- Requests and history live in memory and reset when the bridge restarts.
- Agents must cooperate by pausing while you control a shared external `cdp_url` browser.
- Phone passkeys, biometrics, and hardware security keys cannot cross into the remote browser.
- Desktop sign-in without remote debugging is Linux-only (requires Chrome, `ffmpeg`, and `Xvfb` or `Xephyr`). Locked-screen behavior, macOS, and Windows desktop Chrome sign-in are not yet verified.
- End-to-end physical-phone verification for Web Push delivery, Android Gboard autofill, and Tailscale HTTPS Serve is tracked in open issues ([#21](https://github.com/Maseeek/keep-safe/issues/21), [#23](https://github.com/Maseeek/keep-safe/issues/23)).

## Development and testing

```bash
git clone https://github.com/Maseeek/keep-safe.git
cd keep-safe
npm ci
npx playwright install chromium

npm run dev                     # frontend dev server on port 5173
npm run bridge                  # foreground bridge using ./.keep-safe
npm run keep-safe -- status     # run the CLI from this checkout
npm run typecheck               # strict TypeScript check across all packages
npm test                        # build apps/web, then run the full Vitest + Chromium suite
```

The test suite spans 500+ automated tests across 70 test files covering auth role boundaries, single-use pairing, WebSocket E2EE replay/downgrade rejection, private-network DNS blocking, password clearing across frames and popups, MCP wire compatibility, CLI/daemon lifecycle, and end-to-end real Chromium sign-in and agent resume flows through the built phone UI.

## Documentation

- [Architecture and security boundaries](docs/architecture.md)
- [Connection guide](docs/connection.md)
- [Phone app guide](docs/phone.md)
- [CLI reference](docs/cli.md)
- [Agent integrations and HTTP/WS protocol](docs/integrations.md)
- [Security policy](SECURITY.md)
- [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE)
