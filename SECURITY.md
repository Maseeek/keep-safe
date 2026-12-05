# Security policy

Keep Safe handles website authentication flows on behalf of local coding agents. Security boundaries are a core part of the design and are tested in CI.

## Core security model

- **No server-side credential storage:** Passwords are never stored on the computer, bridge, or hosted web app. Typed input is relayed transiently and never logged; no screen recordings or Playwright traces are saved.
- **On-device encrypted vault:** Opt-in saved logins stay on the phone in browser storage, encrypted with AES-256-GCM under a key wrapped via WebAuthn PRF passkey derivation. Filling requires per-use approval, verifies the exact origin, and writes passwords only into password fields.
- **Role separation:** Owner bootstrap tokens, revocable paired-phone device keys (stored as SHA-256 digests with 30-day rolling expiry), and agent keys are separate. Agent keys and paired phones cannot create pairing codes.
- **Keys that stay put:** Pairing links and QR codes carry a fingerprint of the computer's encryption key, so a phone pins that key and no other. A new phone's key is sealed to it in the pairing answer, and afterwards the phone signs each request and socket handshake instead of sending its key, so a tunnel never carries a reusable phone credential. The phone keeps its private encryption key, and the signing key in place of its device key, as non-extractable keys in IndexedDB, which page script can use but not read out.
- **End-to-end encryption:** Post-auth WebSocket control traffic, typed input, and binary screen frames are encrypted end-to-end between the paired phone and local bridge using pinned P-256 ECDH keys, ephemeral forward secrecy, HKDF-SHA-256, and AES-256-GCM.
- **Explicit handback:** Agents receive a managed browser's loopback CDP address only after explicit owner handback, once in-flight owner input is drained and remaining password fields are verified empty.
- **Network isolation:** Chromium debugging endpoints remain on loopback. Managed browsers route outbound traffic through a local proxy that validates resolved DNS addresses and blocks private, loopback, link-local, and reserved IP ranges.

See [docs/architecture.md](docs/architecture.md) for the full threat model and explicit non-goals.

## Reporting a vulnerability

Please do not open a public GitHub issue for security vulnerabilities.

Report issues privately through [GitHub Security Advisories](https://github.com/Maseeek/keep-safe/security/advisories/new). Include reproduction steps, affected files or versions, and any security boundary bypassed.
