# Working on Keep Safe

Keep Safe is a mobile web interface, local browser bridge, CLI, and MCP server that lets developers complete website logins for coding agents from their phone.

## Security boundaries to preserve

- **No server-side credential storage:** Never store passwords on the computer, bridge, or hosted app, and never log browser input, export cookies to the hosted app, or save recordings/traces containing login data. The only exception is the phone's opt-in saved logins, which are encrypted on-device under a WebAuthn PRF passkey-derived key, approved per use, filled only into a matching field on the exact saved origin, and never sent to the agent.
- **Live vs. demo separation:** Label demo interactions clearly and never request real credentials in demo mode.
- **Role separation:** Keep owner, paired-phone, and agent credentials strictly separate. Paired phones receive revocable, expiring device keys; never persist the master owner token in `localStorage`.
- **Single-use pairing:** Phones pair with single-use codes created only by the owner key. Never let an agent key or paired phone create a pairing code, and never put a key in a pairing link, QR code, or log.
- **Pinned destination & E2EE:** Never send a device key to an address taken from a QR code, link, or notification unless it matches the computer the phone paired with. Keep post-auth WebSocket control traffic, typed input, and frames end-to-end encrypted (`P-256 ECDH` + `AES-256-GCM`).
- **Explicit handback:** Expose managed browser debugging endpoints to agents only after explicit owner handback. Drain in-flight owner input and verify remaining password fields are cleared before releasing browser access.
- **Network & process isolation:** Keep Chromium debugging endpoints on loopback, preserve the managed browser's private-IP/DNS network boundary, and never expose local files through static hosting or desktop sign-in Chrome policies.

## Verification

- `npm run typecheck` checks TypeScript across all packages.
- `npm test` builds `apps/web` and runs the full Vitest + real Chromium test suite. Run `npx playwright install chromium` if the bundled browser is missing.
- `npm run keep-safe -- <command>` runs the CLI from this checkout. Tests invoking the CLI should set `KEEP_SAFE_ROUTE=local` and a temporary `--config-dir` (or mock `KEEP_SAFE_CLOUDFLARED` with `KEEP_SAFE_TUNNEL_CHECK=off`) so they never touch `~/.keep-safe`, Tailscale, or real tunnels.
- Bump the version in `package.json` when background bridge behavior changes (the CLI replaces a running bridge whose recorded release differs).
- To test real installed Google Chrome instead of bundled Chromium on Linux: `KEEP_SAFE_BROWSER=chrome npx vitest run <files> --maxWorkers=2`. Add `KEEP_SAFE_SIGN_IN=debugging` to force CDP sign-in instead of the Xvfb/Xephyr desktop sign-in path.
- Keep `README.md`, `CHANGELOG.md`, and `docs/` accurate when behavior, flags, or protocols change. Fix product defects directly rather than weakening assertions.
