# Agent integrations

Keep Safe supplies a common MCP server and an HTTP API. It does not intercept an IDE's private browser or automatically gain access to every agent's existing session. The agent must call the integration and pause its browser input during the handoff.

## MCP server

The quickest way is `keep-safe setup`, which registers the server with the Claude Code and Codex CLIs when they are installed. To add it by hand:

```bash
claude mcp add --scope user keep-safe -- npx -y github:Maseeek/keep-safe mcp
codex mcp add keep-safe -- npx -y github:Maseeek/keep-safe mcp
```

Other MCP clients use the same command in their own configuration format:

```json
{
  "mcpServers": {
    "keep-safe": { "command": "npx", "args": ["-y", "github:Maseeek/keep-safe", "mcp"] }
  }
}
```

With a global install (`npm install -g github:Maseeek/keep-safe`) the command is `keep-safe mcp`, which starts faster because nothing is fetched. `keep-safe setup` prints the right command for how it was run.

The server reads the agent key from `~/.keep-safe` and never receives the owner key. It finds the background bridge through `daemon.json`, and starts the bridge when a tool call finds none. Set `KEEP_SAFE_CONFIG_DIR` when keys live elsewhere. Set `KEEP_SAFE_BRIDGE_URL` and `KEEP_SAFE_AGENT_TOKEN` to use a specific bridge instead.

`request_login` adds a `setup` note to its result when no phone is paired, or when a phone is paired without notifications. Agents should pass that note on to the user.

### From a checkout

To run the `keep-safe` command from a checkout, point the agent at its launcher. It behaves like the `npx` form above: it uses `~/.keep-safe` and starts the background bridge when needed.

```json
{
  "mcpServers": {
    "keep-safe": { "command": "node", "args": ["/absolute/path/to/keep-safe/bin/keep-safe.mjs", "mcp"] }
  }
}
```

The older form below runs the MCP adapter on its own with a foreground `npm run bridge` that keeps its keys in the checkout's `.keep-safe`:

```json
{
  "mcpServers": {
    "keep-safe": {
      "command": "node",
      "args": [
        "--import",
        "/absolute/path/to/keep-safe/node_modules/tsx/dist/loader.mjs",
        "/absolute/path/to/keep-safe/packages/mcp/src/index.ts"
      ],
      "env": {
        "KEEP_SAFE_CONFIG_DIR": "/absolute/path/to/keep-safe/.keep-safe",
        "KEEP_SAFE_BRIDGE_URL": "http://127.0.0.1:4318"
      }
    }
  }
}
```

This form does not start the bridge. Run `npm run bridge` first. Do not use it with the `keep-safe` command: that bridge keeps its keys in `~/.keep-safe` and also listens on port 4318, so it refuses the checkout's agent key. `request_login` then fails with "refused this MCP server's agent key". Replace the entry with one of the `keep-safe mcp` forms above and restart the agent. Check every place the agent reads MCP servers from. A project `.mcp.json` overrides a user-level `claude mcp add` entry with the same name.

## Generate the configuration for your checkout

Run one of these commands from the repository. They print a snippet with the correct absolute paths and do not edit client configuration or read tokens:

```bash
npm run --silent agent:config -- codex
npm run --silent agent:config -- claude
npm run --silent agent:config -- antigravity
```

Start the bridge first. The MCP process reads its separate agent token from the local configuration directory, so the snippet contains no credential.

If the bridge uses a different port or key directory, give the generator the same settings:

```bash
npm run --silent agent:config -- codex \
  --port 4319 \
  --config-dir ./private-keys
```

The output includes an explicit loopback `KEEP_SAFE_BRIDGE_URL` and an absolute `KEEP_SAFE_CONFIG_DIR`. `KEEP_SAFE_PORT` and `KEEP_SAFE_CONFIG_DIR` supply defaults when set; explicit flags take precedence. A selected relative directory resolves from the terminal's current working directory, just as it does for the bridge CLI. Without a directory flag or environment setting, the generator uses this checkout's `.keep-safe` directory even when invoked from elsewhere. The default port is 4318.

Choose your actual running bridge's settings rather than starting another bridge. After changing the MCP configuration, restart the client's MCP server process so it loads the generated URL and key-directory settings. `npm run --silent agent:config -- --help` shows the options. Generation does not read keys, create directories, or change client configuration.

After replacing an agent key with the offline `rotate-keys --agent` or `--all` command, restart the bridge. A `keep-safe mcp` server reads the new key on its next call. Restart MCP servers started from `packages/mcp/src/index.ts`, which keep the old one. See [key replacement and lock recovery](cli.md#replace-keys).

### Codex

Use the generated TOML in the Codex configuration for the account/environment running the agent. It includes a 150-second tool timeout so an explicitly bounded login wait can finish. Confirm `keep_safe` is available in the client's MCP list. See [official OpenAI MCP documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

### Claude Code

Merge the generated JSON into the project's `.mcp.json` or use Claude's stdio registration mechanism with the generated command, arguments and environment. Do not replace unrelated server entries. See [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp).

### Antigravity

Merge the generated JSON into the active `mcp_config.json`, using its MCP manager or raw configuration view. The documented global location is `~/.gemini/config/mcp_config.json` and workspace location is `.agents/mcp_config.json`. See [Antigravity MCP documentation](https://antigravity.google/docs/mcp).

### T3 Code

T3 Code runs a selected provider on an environment. Configure Keep Safe in that provider's supported MCP configuration, then verify the tools appear in a fresh agent session. T3-managed runtime behavior can differ from the standalone IDE or CLI; do not assume a config file is loaded until the tool list proves it. See T3's [Codex provider](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-codex.md) and [Antigravity provider](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md) guides.

T3's own environment MCP URL is a different service. Do not point Keep Safe at it as a browser debugging endpoint. Keep Safe's local bridge exposes REST and owner WebSockets, while its current agent MCP transport is stdio.

### Tools

- `request_login`: create a time-limited request with `agent`, `title`, `url`, optional `reason`, `fields`, `cdp_url`, and `ttl_seconds`. `fields` lists up to six names of what the sign-in asks for, such as `["Email", "Password", "2FA code"]`; the phone shows them as "Have ready". Names only: the bridge refuses entries that look like values, such as text with `@`, `=` or five or more digits in a row.
- `get_login_request`: inspect status using `request_id`.
- `wait_for_login`: wait up to 120 seconds for a terminal status; wait again if it is still pending or active. It long polls the bridge, so a completed handoff is reported as soon as it happens. Against an older bridge it falls back to checking every 1.5 seconds.

After a `completed` result, resume in the same browser context. A `denied` or `expired` result means stop. A `denied` request may carry `declineNote`, text the owner wrote to say what to do instead: stop this sign-in, follow the note, and create a new request only if it asks for one. Most declines have none. Keep Safe does not prove that a third-party login succeeded merely because the owner returned control; the agent must verify the destination site's authenticated state.

## Existing agent browser

For a Chromium browser with an explicitly enabled loopback CDP endpoint, pass `cdp_url`, such as `http://127.0.0.1:9222`, with the already open login page's URL. Keep Safe attaches to the matching page. Chromium debugging must remain on loopback and must not be exposed through the phone tunnel. Chrome 136 and later require a non-default `--user-data-dir` when using remote debugging switches; do not attach your everyday personal profile. See the [Chrome security change](https://developer.chrome.com/blog/remote-debugging-port).

If an agent's built-in browser does not expose a supported endpoint, it cannot be attached by guessing its port or stealing another tool's session. Configure a shared external browser or use the managed browser flow.

## Managed browser

Without `cdp_url`, Keep Safe opens an isolated browser when the owner opens an approved request: the owner's installed Google Chrome as a window with a temporary profile where that is supported, and a hidden Chromium otherwise. [The browser](cli.md#the-browser) explains the choice. Agent-authenticated request details include `browser.cdpUrl` once the owner completes the handoff. The agent can connect to that local endpoint after completion and use the authenticated context.

Cookies remain on the developer's computer: in memory in the hidden browser, and in a temporary owner-only profile folder for Chrome, deleted when that browser closes. The managed browser is closed at the request's original expiry time, including after completion. Agents must resume before that deadline. Existing externally owned browsers are disconnected rather than terminated by Keep Safe cleanup.

## HTTP API

All API requests except `/api/health`, `/api/pair` and `/api/pair/status` require `Authorization: Bearer <token>`, or, from a paired phone, a `KeepSafe-Proof` signature (see [Signed requests](architecture.md#signed-requests)). Tokens must not be put in URL queries. A paired phone can use owner routes, but cannot create agent requests or pair another phone. Once a phone signs its requests, its key is refused as a bearer token with 426.

- Pairing: the owner token calls `POST /api/pairing` for `{code, expiresAt}`. A phone calls `POST /api/pair` with `{code, name}` and receives `{device, token, info}` once. `POST /api/pair/status` with `{code}` returns `{state}` as `waiting`, `claimed` or `expired`. See [architecture](architecture.md#pairing).
- Agent or owner token: `GET /api/status` returns `{phones, notifications, browserAvailable}` counts, and `busy` while a sign-in is open or an agent still has the browser of one.

- Agent token: `POST /api/requests` with JSON matching `CreateRequestInput`; `GET /api/requests/:id` to check the result. With the agent token only, a denied request includes `declineNote` when the owner left one.
- Long polling: `GET /api/requests/:id?wait=<1–30>` holds the response until the request's `updatedAt` changes, it reaches `completed`/`denied`/`expired`, or the wait ends, then returns the same body as a plain `GET`. Pass `&since=<updatedAt>` from your previous response so a change between calls returns at once. An unchanged request returns after the wait with no change in its fields. Terminal requests return immediately. Held responses are also released when the bridge stops; at most 32 are held at once and further calls answer immediately. Invalid `wait`, or `since` without `wait`, returns 400. Allow at least `wait` + 15 seconds in your HTTP client timeout. Owner tokens can use it too.
- Owner token: `GET /api/info`, `GET /api/requests`, `POST /api/requests/:id/approve`, `/deny`, or `/complete`.
- Declining with a note: when `BridgeInfo.declineNotesAvailable` is true, send `{"type":"decline","requestId","declineId","note"}` on the owner WebSocket. `declineId` is 16 to 64 letters, digits, `-` or `_`, chosen by the phone; `note` is 1 to 500 characters. The reply is `{"type":"declined","requestId","declineId","ok","message"}`, and `ok: false` means nothing was declined. The request need not be watched. `POST /deny` takes no note: an HTTP body can be read where a tunnel ends TLS.
- Owner history cleanup: `POST /api/history/clear` with JSON `{"confirm":true}`. Returns `{removed, protected, requests}` and broadcasts the latest list. A paired owner key can use this route; agent keys cannot. Only terminal records past their original expiry with no pending browser work can be removed. `BridgeInfo.historyRetentionHours` advertises support (currently 24).
- Paired phone management: `GET /api/devices`, `POST /api/devices/:id/revoke`; bootstrap owner token only: `POST /api/devices` with a device name, which returns a new device key once. Keys expire 30 days after their last use.
- Owner push subscription: `POST /api/push/subscribe`.
- Owner live control: WebSocket `/ws`, first message `{"type":"auth","token":"<owner token>"}` (a paired phone sends `{"type":"auth","device":"<id>","proof":"<hmac>","e2ee":{...}}` instead), followed by `watch` and bounded input messages.
- Live view size: `watch` accepts an optional `viewport` of `{width, height, scale, touch}` in CSS pixels, clamped by the bridge, and `{"type":"resize","width":412,"height":700}` resizes a managed browser. After a click, Tab, Enter or focus the bridge may send `{"type":"editable","requestId","editable","kind"}`, which describes the focused field's type and never its value. `BridgeInfo.liveViewAvailable` advertises both.
- Live stream: when `BridgeInfo.streamAvailable` is true, add `"stream": true` to `watch`. Frames then arrive as binary messages: a four-byte big-endian length, that many bytes of JSON (`{"type":"frame","requestId","width","height","url","frameEpoch","navigationAvailable","gestures"}`), then the JPEG. They are pushed when the page repaints and not otherwise. Without `stream`, frames stay JSON with a base64 `data` field.
- Raw gestures: when the current frame has `gestures: true`, send one finger as `{"type":"touch","phase":"start","x":120,"y":300}`, then `move` messages, then `end` (or `cancel`). Send a mouse as `{"type":"mouse","phase":"move"|"down"|"up"|"cancel","x","y"}`. Coordinates are in the last frame's bounds. Add `"tap": true` to an `end` or `up` that was a plain tap: the bridge then replies with `editable`. Touch messages may carry `"t"`, the event's time in milliseconds on the client's own clock (for example `event.timeStamp`); momentum then follows the finger's real speed. No other fields are accepted. The bridge may drop a `move` once a newer one has arrived. Up to 240 messages a second are accepted on the socket, where it was 60. `click` and `scroll` keep working.
- Windows: when `BridgeInfo.tabsAvailable` is true, the bridge sends `{"type":"tabs","requestId","tabs":[{"id","title","origin","active"}]}` on watch and on change, at most 12. Send `{"type":"tab","tabId"}` to show one and `{"type":"close-tab","tabId"}` to close one. The last window cannot be closed.
- Selection: when `BridgeInfo.selectionAvailable` is true, send `{"type":"copy-selection","copyId":"<UUID>"}`. The reply is `{"type":"selection","requestId","copyId","text"}` with the page's selected text, at most 4096 characters, empty when nothing is selected. Form field contents are never included.
- Scroll input: `{"type":"scroll","deltaX":0,"deltaY":160}` keeps the controller's last mouse position. Updated bridges also accept paired optional `x`/`y` coordinates in the last streamed frame's bounds. Both must be finite numbers; partial or invalid positions are rejected before browser input. The browser moves there without clicking, then scrolls within the same input/handback barrier. Distances remain limited to ±3000. Older bridges ignore the positions, so update the bridge before relying on nested-area targeting.
- Optional owner page controls: while watching an active request, send `{"type":"inspect-controls","inspectionId":"<UUID>"}`. A supported bridge replies with `controls`, the request/inspection IDs and a bounded `snapshot`. Send `{"type":"focus","snapshotId":"<UUID>","controlId":"<UUID>"}` to focus one current target, then wait for the matching `focused` acknowledgement. `BridgeInfo.pageControlsAvailable` advertises the protocol. Agents cannot inspect or focus through this owner socket.
- Optional owner website navigation: require both `BridgeInfo.navigationAvailable` and the current frame's `navigationAvailable` to be true. Send `{"type":"navigate","direction":"back","navigationId":"<UUID>"}`; directions are `back`, `forward` and `reload`. Stop input, control inspection, focus and completion locally. Wait for a matching `navigated` result with the request/navigation IDs, `ok`, optional safe `message` and a new `frameEpoch`, followed by a frame with that exact epoch. Ignore earlier images and results. A failure result still requires its fresh frame before input, and renewed field confirmation remains necessary. On an unconfirmed result, pause and require explicit resume without repeating the action. The server retains in-flight work through disconnect and handback. This capability is available only for managed browser sessions; no history entries or form bodies are returned.

Public message types are in [protocol.ts](../packages/shared/src/protocol.ts). The executable MCP adapter is in [packages/mcp](../packages/mcp/src/index.ts).

Push payloads now carry `{body, notificationIntent:{version:1, requestId, sourceKey}}`; `sourceKey` is the existing public VAPID key. They carry no top-level legacy request ID, destination URL, pairing token or private key. The worker validates the UUID/key and opens only its own root route. Existing windows receive `notification-request` with the version/request/source fields; fresh windows receive `#notificationRequest=...&notificationSource=...`. Invalid or legacy alerts receive `notification-inbox` or `#notificationInbox=1`, without a targeted request. The dashboard checks fresh authenticated metadata and the exact unexpired request before selecting it; this never approves or pairs a request. Source keys identify notification configuration, not a cryptographic machine identity. Update the bridge, close all Keep Safe tabs/app windows after finishing active handoffs, then reopen so the waiting worker can activate. Untouched older app/worker pairs retain their older behavior.

Agent outcomes stay available until original expiry. Eligible metadata is removed after another 24 hours, confirmed owner cleanup, bridge restart, or earlier capacity eviction. Poll promptly: a removed request returns 404. When all 100 records are protected, creation returns 429 until space becomes safe to reclaim. Cleanup does not provide session cookie export or persistent browser retention.

The MCP `ttl_seconds` option accepts 60–1800 seconds. The HTTP `ttlSeconds` field accepts 1–1800 seconds, including short verification lifetimes. Both default to 600 seconds.

Page-control snapshots contain names, roles and limited state, never field values or link addresses. Native controls in nested open roots and supported HTTP(S) frames are included within scan limits. Updated dashboards explicitly send `includeFrames: true` on `inspect-controls`; omitted, false or non-boolean values keep a main-only list for legacy clients. Embedded controls add `embedded: true` and their own `frameOrigin`, while the snapshot origin stays top-level. Full frame URLs are never exported. Frames with `sandbox`/`srcdoc` attributes, opaque origins, closed contents and unsupported widgets remain outside this navigator. Labels resolve within the control's root. Refresh after page changes; stale, moved, hidden, disabled or renamed targets and changed frame chains are rejected. Snapshot and focus acknowledgements must match the current request, socket and pending action. Website focus handlers can still cause navigation or other page behavior. Inspection/focus timeouts invalidate targets but do not mean renderer cancellation: the operation remains in the handback barrier until Chromium actually settles.

Frame support preserves the browser's cookie and authentication policies. Automated cross-origin login tests use different loopback ports on the same site. Separate tests exercise out-of-process frame focus and navigation. These do not prove every cross-site provider's cookie behavior or bypass third-party cookie restrictions.

## Compatibility scope

T3 Code, Codex, Claude, Antigravity, and other clients are targets through their configurable MCP and browser interfaces. Each product's private native browser integration requires separate verification. The initial tests cover Keep Safe's MCP protocol and browser bridge, not every version of every IDE.

The MCP adapter uses the official [TypeScript MCP SDK](https://ts.sdk.modelcontextprotocol.io/server), with stdio transport. Chromium supports external browser control through the [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/).
