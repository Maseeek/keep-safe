# Change history

## Unreleased

- **Hardware-decoded H.264 live video stream (0.16.0).** Moving browser frames now stream as real-time, inter-frame H.264 video (`libx264` ultrafast/zerolatency over pure in-memory stdio pipes, decoded by the phone's WebCodecs `VideoDecoder` onto an overlay canvas) instead of independent full-screen JPEGs, while settled pages still sharpen to full native 3× WebP stills. On a 3× phone display, moving frames shrink by 20×–104× (roughly `1 KB` deltas vs. `56–129 KB` JPEGs), lifting 5 Mbps mobile scroll and animation frame rates by 3.5×–3.7× while cutting bandwidth by 13×–87×. Also routes managed Chromium screencasts over the direct loopback CDP socket (`TCP_NODELAY`), pipelines screencast acknowledgements across frame capture and encoding, replaces the fixed 2-frame cap with a byte-budgeted in-flight window (up to 8 video frames / 256 KB), uses single-allocation AES-256-GCM framing on the E2EE hot path, and streams Linux desktop Chrome sign-in straight from 60 fps `x11grab` into H.264 without intermediate MJPEG encoding. Older phones or hosts without `ffmpeg` + `libx264` (or with `KEEP_SAFE_H264=off`) fall back cleanly to JPEG/WebP.
- **Approve & open went grey without saying why.** When the phone lost its live connection to the computer, the request still showed (it also arrives over plain HTTP), but Approve was turned off and the only explanation was a banner at the top of the screen, scrolled out of view. The reason now shows under the buttons, with **Try again** to reconnect at once instead of waiting out the growing pause between automatic attempts. If the phone cannot open its own keys, it says so rather than blaming the computer.
- **The live browser showed under the sign-in form (0.15.4).** Since 0.15.2 the live picture stays loaded behind the form so switching to it is instant, but a style rule overrode `hidden`, so the website's picture was drawn below the form as well. It is hidden again until you tap **Live browser**.
- **The sign-in form missed Google on X.** In the real-Chrome sign-in, the form stopped reading the page once it found any sign-in button. X draws its Apple button first and Google's in a frame that loads about a second later, so the form offered only Apple. It now keeps reading the page while it loads, and for a few seconds after the page moves on by itself, so a late button is still picked up.
- **Approve & open asked for a second tap.** If the phone app had been in the background, for example while you opened the notification, approving a request showed "Browser paused" and you had to tap **Resume browser** too. Tapping Approve on the phone now opens the browser directly. Coming back to the app on its own still does not resume, and neither does an approval from another device.

### Ten bugs (0.15.5)

Each has a test that fails on 0.15.4.

- **Some boxes dropped characters typed on the phone.** The phone's keys reach the browser over a direct debugging connection, which sent each character without the key that made it. A box that checks the key, such as a code box that takes only digit keys, ignored the character. The sign-in form's fast path had the same gap. Each character is now a real key press, with its key code.
- **Approve showed the request as expired when the computer's clock was behind.** The answer to Approve carries the computer's deadline, and the phone used it unchanged, although it puts every request list on its own clock. Until the next list arrived, the request said Expired and the phone stopped watching the browser. The answer is now put on the phone's clock too, also when the first list came over HTTP before the socket was ready.
- **A wrong proof kept a phone paired.** The bridge renewed a phone's 30-day pairing, and its last-seen time, before it checked the proof sent with it, so anyone who had seen the phone's ID could keep it paired and make it look connected. A wrong proof now changes nothing.
- **`keep-safe service install` could leave no bridge running.** It stops the bridge, then asked systemd to start the service. systemd leaves a running service as it is: one whose bridge was still stopping did not start again, and one that was running kept its old port and route. The service is now restarted.
- **A wrong `KEEP_SAFE_PORT` reached the bridge as `NaN`.** `keep-safe` now checks it like `--port`, and names it in the error before it stops a bridge or writes a login service.
- **Phones with a 3× screen never got a browser started ahead.** The bridge keeps one browser ready, made for the last phone's screen, or a 2× screen before any phone has used it. One made for another screen was never replaced, so phones such as most iPhones waited for a cold start every time. It is now replaced, and the bridge waits for a replaced browser that was still starting to close before it stops.
- **A phone that lost its encryption key could not pair again.** Every scan failed with "Device encryption key mismatch": the phone still held its key, but sent a new encryption key, and the bridge refused it. It is now paired afresh, in place of its old entry, once its key has signed the new encryption key, so someone in between cannot swap in their own. That works with ten phones paired too, and when the computer's address has also changed the phone no longer asks whether to switch computers.
- **`npm run bridge -- setup` said to open the pairing link on the phone.** Since 0.15.3 that link carries the owner key and works only on the computer, so the phone was refused. Setup now prints the `keep-safe pair` command, whose one-time code the phone scans. That command, and the one the bridge itself prints, now pair through a bridge running in a terminal for the same folder and leave it running. They used to fail with "Another Keep Safe bridge already uses port".
- **The real-Chrome sign-in offered "Continue with Google Pay" as a Google sign-in.** It now passes over payment and careers buttons, as the hidden browser's form already did.
- **A bridge started by an agent stopped when the agent's session ended.** On Linux, `keep-safe up` and the MCP server started the bridge inside the agent's own systemd scope, so it ended with the session, together with its tunnel, and the phone needed a fresh scan. It now gets a scope of its own where `systemd-run --user` works. `KEEP_SAFE_SCOPE=off` turns this off.

## 5 December 2026

### Security hardening (0.15.3)

- **The pairing QR code now names the computer's encryption key.** Until now the phone learned the computer's key from the pairing answer, which crosses the tunnel. A tunnel that rewrote that answer could give the phone its own key and read the live view, typing and saved-login fills the phone encrypted afterwards. The link and QR code now carry a fingerprint of the key, read off your screen, and the phone keeps no other key.
- **A new phone's key is encrypted to that phone.** The pairing answer used to carry the phone's device key in the clear inside the tunnel. A phone that pairs now gets it encrypted to its own key, so whoever carries the answer cannot read or use it.
- **A phone's key no longer crosses the network after pairing.** Every request from the phone used to carry its key, which the tunnel could read and reuse, for example to turn on auto-approve for a saved site. The phone now signs each request (HMAC over the method, path, time, a one-off nonce and the body), and opens its socket with a proof bound to the encrypted handshake. Phones paired earlier move over on their next connection, and from then on the computer refuses their key on its own, so a key that travelled before is worth nothing.
- **The owner key works only on your computer.** It can pair phones, so the bridge now refuses it through a tunnel, Tailscale Serve or a tailnet address, and a copied owner link is useless elsewhere. Phones pair with one-time codes as before. The foreground bridge prints `keep-safe pair` and an owner link for this computer.
- **No unencrypted phone connections through a tunnel.** A phone paired before end-to-end encryption still connected through the tunnel in the clear, typing included. It is now asked to pair again. Such a phone still works on a plain tailnet address, which Tailscale encrypts.
- **Script injection is blocked at the browser.** The app's pages now require Trusted Types: anything that would turn text into HTML or load a script throws, and the only script URL allowed is the app's own service worker. The pages also isolate their window from other sites (`Cross-Origin-Opener-Policy`), cannot be embedded elsewhere, and turn off browser features the app does not use. The hosted app and the bridge's copy send the same headers from one definition.
- **The agent key works only on your computer, too.** The browser address it is handed back is a loopback one, so an agent elsewhere could not use it. A leaked copy of the key used to reach the bridge through the tunnel, where it could put sign-in requests on your phone; it is now refused there.
- **Injected styles are ignored.** The app's pages no longer allow inline styles. The app never used them, and a `<style>` element or `style` attribute put into the page could otherwise read it through CSS selectors.
- **The phone's keys cannot be copied out.** Its private encryption key and its device key used to sit in localStorage as plain text. Both now live in IndexedDB as keys the browser lets the app use but never read: the encryption key, and in place of the device key the signing key made from it. Neither a copy of the phone's storage nor script injected into the page can take them away. With the encryption key, whoever carries the tunnel could pose as your computer; with the device key, anyone could approve or hand back requests as your phone. Keys from an earlier version move over at the next start. A phone whose keys are lost, for example after clearing site data, says to pair again.

### Responsiveness and low-latency interaction overhaul (0.15.2)

- **Synchronous native E2EE & zero-wait handshake:** Bridge WebSocket encryption and decryption now run synchronously via Node's native `AES-256-GCM` engine with cached static P-256 keys and a single-use pre-generated ephemeral keypair pool, preserving the exact `P-256 ECDH` + `AES-256-GCM` wire format.
- **Warm standby browser pool & direct loopback CDP:** The bridge keeps at most one strictly isolated `about:blank` standby Chromium process ready for paired owners (never navigating before explicit approval and never reused across requests), paired with a direct loopback CDP WebSocket channel (`TCP_NODELAY`) for hot-path form typing and touch/text input.
- **Faster Form-First guided login:** Guided form inspection uses single-roundtrip read-only evaluation, raw CDP remote-object typing with pipelined trusted keystroke + per-character focus verification, zero-cost screencast frame suspension during automated typing, and pre-armed navigation listeners (`Page.domContentEventFired` / `domcontentloaded`).
- **Faster interactive streaming, controls, reload, and handback:** Interactive tap/type frames flush with zero artificial pacing on fast links while deferring heavy WebP still captures until interaction settles; page-control discovery collapses DOM runner setup and inspection into two round trips; and managed password handoff short-circuits the second verification pass when zero password inputs exist across any page or frame.
- **Faster cold mobile web startup:** The web app preconnects its WebSocket and P-256 ephemeral keypair at module load, serves pre-gzipped in-memory static assets with immutable caching for hashed bundles, splits secondary views and `BrowserPanel` out of the initial JS chunk (`477 kB` → `313 kB`) with post-connect idle prefetching, keeps the live `<RemoteSurface>` mounted when switching from Form-First, and resets scroll on section navigation.

### Sign-in on DNS64 networks (0.15.1)

- **Websites without IPv6 would not open on a DNS64 network.** Such a network answers a website that has only IPv4 addresses, such as x.com, with a NAT64 address as well (`64:ff9b::ac42:e3` for `172.66.0.227`). The bridge treated the whole NAT64 prefix as reserved and refused the website, and the phone showed only "The requested action was not accepted". A well-known-prefix NAT64 address is now as public as the IPv4 address it carries, so one carrying a private address is still refused.
- **The phone says why a browser did not open.** A website whose name cannot be found, or that points to a private address, is now named with the reason. Any other launch failure says to check Chromium or the agent's CDP connection instead of the generic refusal.

### Native-density live view with WebP stills and adaptive streaming (0.15.0)

- **Native phone resolution up to 3×:** The live view now renders and streams up to 3× pixel density (`devicePixelRatio` in 1/8 steps, preserving 2.625×/2.75×/3× phones) instead of capping at 2× and downscaling tall screens above 2400 px. Opening in **Sign-in form** first also reports the phone's real density immediately so switching to **Live browser** starts crisp from the first frame.
- **Sharp WebP stills on settle:** Once a page loads, navigates, takes input, or stops scrolling (180 ms stillness), the bridge replaces the moving frame with a full-resolution WebP still (`q=86`, falling back to `q=88` JPEG for older clients or `ffmpeg` builds without `libwebp`). Initial loads and taps now sharpen instead of staying on the moving-frame JPEG.
- **Faster, link-adaptive streaming:** Ack-paced streams now pipeline frames up to 60 fps (`16 ms` interval, elapsed-compensated) with zero-copy E2EE/binary framing. On slower mobile links, moving frames automatically step down to a compact JPEG tier during active scrolling and restore full native WebP resolution as soon as motion stops.
- **Sharper desktop sign-in:** Hidden `Xvfb` sign-in sessions support up to 3× density (visible `Xephyr` stays capped at 2×), stream moving frames up to 1200 px wide at `-q:v 6` without base64 round-trips, and capture full-resolution WebP stills once settled.

## 4 December 2026

### Round four (0.14.2)

Each has a test that fails on 0.14.1.

- **`keep-safe down` was undone by the next agent session.** An agent's MCP server starts Keep Safe as soon as it runs, so that it is ready after a restart. It did that after `down` too, with the tunnel, every time an agent client started. Now it waits after `down` until an agent asks for a sign-in, or you run `keep-safe up`.
- **A computer whose clock was off made every request look expired on the phone.** That can happen after sleep in a VM or WSL. The phone compared the computer's deadlines with its own clock, hid the request and would not approve it. The bridge now sends its time with each request list, and the phone works out the deadline on its own clock. A computer whose clock is ahead no longer shows more time than a request has.

### Round three (0.14.1)

Each has a test that fails on 0.14.0.

- **Ten idle connections kept the owner out.** Anyone who could reach the bridge could open ten sockets without a key and hold them, and the owner's phone then could not connect. Sockets that have not signed in now have their own limit, and a new one pushes out the oldest.
- **A slow connection could unpair a phone.** A socket that took more than five seconds to authenticate, on a poor mobile link, was closed with the same code as a refused key, and the phone forgot its pairing. It now gets its own code, 4002, and the phone reconnects. The phone also keeps its pairing when an older bridge closes it this way.
- **The phone did not say why a browser would not open.** With five browser sessions open, or the request taken on another phone, it showed "The requested action was not accepted". It now says which.
- **An agent was told to resume in a browser that had closed.** A handed-back browser closes at the request's deadline, but the MCP server still told the agent to continue in it. It now says the browser closed and to send a new request if it still needs the site.

## 3 December 2026

### A note for the agent when you decline (0.14.0)

- **Decline** and **End session** offer **Add a note for your agent**, such as which site or account to use instead. It is off unless you tap it: declining is the same two taps and sends no note. A decline that does not go through keeps what you wrote.
- The agent gets the note with the `denied` result, as `declineNote`. The MCP server tells it to stop the sign-in and follow the note, and to ask again only if the note says so. Without a note it is told what it was before.
- The note goes over the encrypted connection, never in an HTTP request, and only the agent is given it. It is not in **Activity**, in an export or on any phone, and is never written to disk.
- The dialog closes when the request ends elsewhere while it is open. It starts on **Cancel**.
- A bridge older than 0.14.0 cannot pass a note on, so the phone does not offer it there. Run `keep-safe up`.

## 30 November 2026

### Links, saved sessions and stopping for good (0.13.2)

Each has a test that fails on 0.13.1. A phone that scans a code from a bridge older than this one is paired as a new phone, because such a bridge cannot prove itself. Update the computer first to keep the entry it has.

Security:

- **A pairing link could take a paired phone's key.** Any address in a link that answered "this phone is paired with me already" was sent the key. The computer now proves it is the one the phone paired with, for the address in the link, before the phone believes it. The key goes to no other address, and passing the answer on from somewhere in between does not help.
- **A link could move a paired phone to another computer without asking.** That computer then chooses what the phone is asked to sign in to. The phone names both and asks first. This includes owner links.
- An address in a notification is followed only for the computer the notifications were set up with.
- **Wiping a saved session did not stop one that was opening.** Auto-approve still gave the signed-in browser to the agent, and a handback did too. It is closed, nobody is shown it, and what it wrote to disk meanwhile is deleted.
- **A request declined while a handback was arriving could be handed over.**
- **A bridge that was killed left a saved session's Chrome running, signed in and out of sight, for good.** The next start ends it. It also deletes session folders that no longer belong to a saved session.
- **`keep-safe down` was undone by an agent that was waiting for a sign-in**, which started it again. Asking about a request starts nothing now. Only a new request does.
- **`keep-safe down` forgot the route.** The next start, which can be an agent's, opened a public link even if you had chosen `--route local` or `--route tailscale`. The route and port you choose by name are kept in `settings.json`.
- **The tick to save a login stayed on for the next site**, even one whose form has no such box.

Running it:

- **Auto-approve never worked in desktop sign-in.** The sign-in browser cannot be read while a page loads, so every page was taken for a login page and you were asked each time. A saved session is now checked in the browser the agent gets, on the same private display. If you step in, that one closes and you get one to sign in with.
- **Pairing stopped working after about 45 seconds.** The QR page and the terminal both ask whether the code was used, and together they used up the limit the phone's scan counts against. The phone was refused, the terminal said the code had expired, and the QR page never changed again.
- **A pairing link did nothing while the app was already open**, as it is when a phone has it installed, or during the demo.
- **An agent with an older release replaced a newer bridge**, and any agent with another release ended a sign-in that was open. An older one is now replaced when no sign-in is open.
- **A saved session was not used while the browser that saved it was still open**, up to thirty minutes, so the next request asked for a sign-in again.
- **`-h` ran the command.** `keep-safe down -h` stopped Keep Safe.
- `--allow-local-urls` was ignored when a bridge was running, and lost when it was replaced. It now lasts until `keep-safe down`.
- Handing back from desktop sign-in before the page had loaded gave the agent Chrome's error page instead of the website.
- A tunnel that was still opening when the bridge stopped was left running with no record of it.
- A foreground bridge skipped its cleanup when its terminal closed, or when Ctrl+C reached it twice, as it does through `keep-safe run`.
- Websites whose first address does not answer, such as an IPv6 one on a network without it, could not be opened. The other checked addresses are tried.

On the phone:

- A pairing link that was used up or damaged left a paired phone looking unpaired until it was reloaded.
- Pairing with a second computer that has no encryption kept the first one's key, so it never connected.
- A press held for more than a third of a second did not raise the keyboard in desktop sign-in.
- A saved login that could not be filled was reported only after twelve seconds.
- Keeping a site signed in while another sign-in has its saved session open is refused with the reason, instead of writing to the folder under that browser.
- Settings and the MCP server show the release that is running. They said 0.11.0 and 0.8.1. Remembering a phone said it lasts 7 days, and it lasts 30.

### Ten bugs (0.13.1)

Each has a test that fails on 0.13.0.

- **Anyone who could reach the bridge could stop it, without a key.** A WebSocket request for `//` ended the process, and every open session with it. It is refused now.
- **The Linux login service never started.** systemd refused the unit because its `WorkingDirectory` was in quotes, and did not find the `npx` of a version manager such as nvm. Run `keep-safe service install` again to replace an installed unit.
- **The login service did not restart a bridge that was killed**, such as when memory ran out, because that was reported as a normal end.
- **After a reboot, `up`, `down` and the login service could end an unrelated program** that had been given the old bridge's process number. Only a process that is a Keep Safe bridge is stopped, and a lock that names any other program no longer keeps Keep Safe from starting.
- **Several agents starting Keep Safe at the same moment lost the running bridge.** The wrong process was recorded, so `status` and `down` said nothing was running and `up` said the port was taken. One bridge is started and shared. `down` also stops a bridge an earlier release lost.
- **Choosing Keep signed in again for a site always failed**, and the renewed time did not reach cookies that last for one session, or Chrome's profile on disk.
- **Auto-approve could take a session from the owner.** If they approved it themselves while the saved session was being checked, the bridge could hand it to the agent or close it. Once they approve it, only they hand it back, and a decline always stands.
- **Codes could not be typed into pages with one box per digit**, or into pages that send a code by themselves. The typing stopped at the first change of focus. The focus may now move along the boxes of one code, on the same site and in the same form only, and a code a page has sent is not sent again.
- **The sign-in form could type the username into the site's search box**, a newsletter or a guest checkout, send it there, and say **Looks like you're signed in**. Only the boxes that belong with the password box are used.
- **A dot at the end of a site's name got around rules made for that site.** `github.com.` was not a high-risk site for auto-approve, and its device-code page was not kept in the live browser. Names ending in a dot are refused, and the rules ignore the dot.

Also, `keep-safe doctor` checks the tunnel's current address instead of the recorded one.

### Fake pages, boxes, buttons and addresses (0.13.0)

Security fixes. Each was shown by an attack that worked before it, and that attack is now a test.

- **Typing is proven to arrive before anything is typed** (desktop sign-in). With one of Chrome's own popups open, Chrome reports the page's field as focused while the popup takes the keys, so a password could be typed into the address bar's popup. A digit is typed and removed first and only the field's length is read.
- **The site, the field and the focus are checked before every character** (remote-debugging sign-in). A page that left for another site, another site's frame over the password box or one that took the focus half way through, and a password box turned into a text box, all received what was typed after. Nothing covered is pressed.
- **A saved login filled from Passwords in the live view is checked by the bridge.** In a Chrome window it matched the site the agent asked for, so after a redirect it could be typed into another one. It is now matched with the address Chrome reports and typed only while the focused field is on it. A bridge that cannot check fills nothing.
- **No page can go full screen** in the sign-in Chrome and draw an address bar of its own, and **a wrong certificate cannot be clicked away.** Saved site sessions get the same.
- **The address beside the picture is read from Chrome itself** and follows the page. It said "Address shown in page". A long address keeps its end in view instead of its start, in the inbox too.
- **Look-alike addresses.** A website whose name can be mistaken for Google, GitHub, Apple or a site you saved a login for is called out before you approve it. Its form stays closed until you say you know it, no saved login is offered for it and none is saved. Addresses in another alphabet, and numbers instead of names, are called out too. The comparison is made on the phone.
- **A provider's login and codes are asked for only on its own sign-in pages**, not anywhere on its address. Pages where a code lets someone else's device in (`github.com/login/device`) stay in the live browser.
- The code card warns when the page is not the site the agent asked for, as the login card does. A provider's own sign-in page is told apart from any other site, so the warning keeps its meaning.
- A page's own words no longer appear as labels in the form. What an agent writes, and a window's title, cannot hold invisible or direction-changing characters. Notifications name the website first, and a window is named by its site before its title.
- No login is saved for, or filled into, a website without HTTPS.

### GitHub sign-in on Render, saved logins that fill, and usernames (0.13.0)

- A button that holds only a provider's name, such as Render's **GitHub** and **Google**, is now offered in desktop sign-in. 0.12.0 knew only wordings such as **Continue with GitHub**, so it showed none of them. A bare name counts only for a button, on a page that itself has a login box, and never in site navigation or a footer. A logo that is named too (**GitHub GitHub**) no longer hides the button, in either kind of browser.
- The form's username box takes a username. It was an email box whenever a site was in a Chrome window, and on any site whose label mentions email, such as GitHub's **Username or email address**, so the phone refused a name without an `@`. The same goes for the boxes in **Passwords** and **Connectors**.
- A login saved for the site on screen comes first and says which it is (**Sign in with saved GitHub**), above signing in through another provider. **Only fill the boxes below** puts it in the form, to check before sending. Filled values are cleared after two minutes, when the app is hidden and when the page changes, and are never sent to another site.
- When a saved login or a provider's button fails, the reason is beside it instead of below the form.
- In desktop sign-in, a plain text box for a verification code, such as GitHub's, opens the code card. It was taken for a username box. It is known by its label and id, never by its text.

### Connectors, and the sign-in form by default (0.12.0)

- **Connectors** is a page of its own for the accounts that sign in to other websites. Google and GitHub are supported; Apple is listed with its limits. It replaces the list in **Settings → Saved logins**. The demo never asks for a login there. The **Connect** tab is now **Devices**.
- Google and GitHub buttons now work in desktop sign-in (a Chrome window without remote debugging). 0.11.0 looked for them only in browsers with remote debugging, so saved accounts were never offered there. The bridge finds the buttons through Chrome's accessibility tree, on the page itself and never in another site's frame, and presses one only on the site the phone was shown and only where nothing covers it.
- The form offers **Continue with…** for a provider's button even when no account is connected.
- Choosing **Live browser** applies to that site, not to the whole request. The next site that asks for a login opens the form again. While a form is available, **Form** in the live view's top bar brings it back. It was inside `⋯`.
- A page in desktop sign-in that asks for nothing gives way to the live browser once it has had time to load.

### Saved Google, GitHub & Apple logins with contextual 1-tap SSO sign-in (0.11.0)

- **Save Google, GitHub & Apple accounts on your phone:** Added a passkey-locked **Google, GitHub & Apple sign-in** section in **Settings → Saved logins** (and canonical origin saving during direct provider sign-in) encrypted in the phone's WebAuthn PRF vault under their exact origins (`https://accounts.google.com`, `https://github.com`, `https://appleid.apple.com`).
- **Contextual SSO prompt only when present:** The bridge's login scanner now detects visible **Sign in with Google**, **Continue with GitHub**, and **Sign in with Apple** buttons (including OAuth links, Google GSI iframes, and Apple sign-in elements while ignoring unrelated footer/privacy/repo/App Store links). When a login page offers a provider you saved, **Sign-in form** pops up a 1-tap prompt (**Sign in with your saved Google?** / GitHub / Apple) and stays hidden on pages without that option.
- **Two-phase phishing-safe auto sign-in:** Approving with your passkey first clicks the provider button (`form-sso`), waits for navigation or an OAuth popup window (including embedded `idmsa.apple.com` frames), and **strictly verifies** the destination origin belongs to that provider before sending any credentials to `form-submit`. If a page redirects elsewhere, credentials are never sent and a warning is shown. OAuth consent screens on external providers stay in the live browser instead of falsely marking signed-in, and 2FA OTP / push challenges escalate as usual.

## 29 November 2026

### The Sign-in form types only into the site it names (0.10.1)

- Security fix. In a Chrome window (desktop sign-in), 0.9.0 to 0.10.0 showed the site the agent asked for and typed into whatever page was open, so a redirect, another site's frame or a popup could receive the username and password. The bridge now reads the real address from Chrome's accessibility tree, the phone shows it and sends it back, and nothing is typed unless the focused field is on that site. It is checked again before every character.
- The form warns when the page is not the site the agent asked for, and waits with **Waiting for the website…** until the site is known. If it cannot be known, the live browser is used.
- The bridge refuses a form submission that does not say which site it is for, in every kind of browser.
- A refused sign-in now shows its reason. It was cleared as soon as the page's site changed.
- A capture that met a page change (`Not attached to an active page`) no longer takes control away from the phone in the middle of a sign-in.
- Page controls inspection of many frames is about a quarter faster, with the same checks.
- Tests run two cores to a worker, so GitHub's four-core runners no longer start six browsers at once.
- Auto-approve of a saved session (0.10.0) needs to see that the page is on the requested site and is not a sign-in step. Before, a page it could not read counted as signed in and went to the agent.

### End-to-end encryption, adaptive streaming, persistent login service, site profiles, and Android autofill hardening (0.10.0)

- **WebSocket End-to-End Encryption (#18):** Paired phones now establish pinned P-256 ECDH keys during QR/device pairing and derive per-connection forward-secret AES-256-GCM keys (`c2s` and `s2c` via HKDF-SHA-256) with monotonic nonces and AAD binding. All post-auth JSON control messages, typed credentials, and binary JPEG frames are encrypted end-to-end (`KSE1` binary format / `enc` JSON envelopes), rejecting downgrades, key mismatches, tampering, and replays (`4003`).
- **Smoother live streaming & desktop drags (#19):** Moving frames now stream with adaptive JPEG compression (`q=42` in CDP screencast, `scale='min(750,iw)':-2` + `q=8` in desktop sign-in) and snap crisp on settle (`q=82` / single-frame `q=3` desktop still), plus RTT-aware ack pacing. Added long-press-to-drag and XTEST drag/hold support in desktop sign-in for sliders and drag/hold CAPTCHAs, plus pluggable WebRTC signaling/DataChannel transport with automatic WebSocket fallback.
- **Persistent login service & stable route guidance (#20):** Added `keep-safe service install | status | uninstall` and `keep-safe run` to run the bridge under `systemd --user` (Linux) or `launchd` (macOS) outside any agent's MCP scope. `keep-safe setup` installs the login service automatically (skip with `--no-service`), and `keep-safe status` surfaces Tailscale HTTPS when available for a free reboot-stable address.
- **Persistent site profiles & optional per-site auto-approve (#22):** Owners can opt in to "Keep signed in" per site origin for 24 hours or 7 days (isolated browser profiles with password saving disabled — zero passwords stored), approve session reuse in one tap, enable auto-approve for non-high-risk sites (automatically falling back to manual approval if cookies expire), and sign out & wipe any saved session immediately from **Settings → Saved site sessions** or the request card.
- **Android / Pixel 7 autofill semantics hardening (#23):** Aligned both the Form-First card and the live **Passwords** tray with Chromium/Android Autofill heuristics (`method="post"`, `action="#sign-in"`, `autocomplete="on"`, paired visible `username` + `current-password` inputs kept enabled when mounted, and 1-tap **Copy site** in both surfaces). Physical Pixel 7 verification remains pending.

## 25 November 2026

### Minimal mobile browser dock, desktop Form-First, and Android tap keyboard fix (0.9.1)

- Replaced the permanent `Website navigation` header and 13-button scrolling toolbar in the live browser with a compact single-row Safari/Chrome-style bottom dock (`Back`, `Forward`, `Reload`, `Keyboard`, `Passwords`, and `⋯` More), moving rare power-user controls (`Paste`, `Type text`, `Select`, `Copy`, `More keys`, `Page controls`, `Tab`, `Enter`, `Backspace`, scroll arrows) into the `⋯` overflow drawer (issue #17).
- Floating toasts now move to the top while a tool drawer is open so they never cover controls.
- Desktop sign-in (`desktop.ts`, Chrome without remote debugging) now opens straight into **Sign-in form** immediately on approval, pushes live AT-SPI focus updates as the page loads, and supports both single-step (`Tab`, e.g. GitHub) and two-step (`Enter`, e.g. Google) submissions.
- Prevented Android Chrome's post-tap compatibility click from blurring the primed `LiveKeyboard` input before the bridge answers.

### Form-first sign-in and 2FA escalation (0.9.0)

- When a requested page shows a login form, Keep Safe now opens **Sign-in form** first instead of dropping straight into remote-desktop controls, with a one-tap **Live browser** tab whenever you want the full page.
- Native `method="post"` form semantics with both `autocomplete="username"` and `autocomplete="current-password"` fields visible on screen (plus a **Copy site** button) so phone password managers—including Android / Pixel 7 Gboard autofill—surface reliably when inputting details.
- Supports one-tap **Unlock with passkey & sign in** for logins saved in Keep Safe's encrypted phone vault, plus opt-in saving while signing in.
- The local bridge types submitted values directly into the real browser with trusted, human-paced keystrokes (CDP keyboard events or XTEST in desktop sign-in), verifies the page origin before typing, refuses to type a password into a non-password field, and handles two-step Email → Password logins automatically.
- Escalates automatically to a native `autocomplete="one-time-code"` card for OTP verification, or straight to the live browser with a challenge banner for push-2FA prompts and CAPTCHAs, and shows a confirmation card once signed in.

## 24 November 2026

### Smoother live view and the keyboard on tap (0.8.1)

The owner found the Google sign-in unresponsive and choppy on their phone, and the keyboard did not open on Google's email field.

- The phone now acknowledges each frame it shows, and the bridge keeps at most two frames on their way. A Cloudflare tunnel accepts everything the bridge writes, so a slow phone link used to fill it with old frames and the view fell behind your finger. Frames are now paced by what the phone has shown, still at up to 30 a second. Phones and bridges from before this change keep the old pacing.
- The phone decodes each frame before it replaces the one on screen, one at a time and never cancelled, with only the newest frame waiting. On a phone slower than the stream, the view used to freeze while each new frame cancelled the decode of the one before it.
- The bridge sends one frame at a time, and a newer frame replaces one still waiting, so the phone always gets the latest picture. After a scroll or other motion, it sends one sharper image once the page stops moving, and no longer repeats identical frames.
- Desktop sign-in capture runs at 30 frames a second instead of 20, and ffmpeg writes each image out as soon as it is encoded.
- On Chrome for Android, a tap on the live picture focuses the phone's typing box during the tap itself, with the keyboard held down, and opens it with `navigator.virtualKeyboard.show()` when the bridge says the tap landed in a text field. A keyboard opened only after the bridge's answer could be refused by the phone. Phones without that API keep the **Tap to type** button.
- A swipe in the Google sign-in starts scrolling after a quarter of a wheel step instead of half, and the total still matches the finger.
- After a tap with no focus event, the bridge asks Chrome which field has focus, for at most 250 ms, instead of waiting 350 ms. Focus events are looked up one at a time, newest first, so a page cannot flood the bridge.
- A killed bridge's accessibility registry is now ended by the next bridge, like the bus and Chrome.

## 23 November 2026

### Easier phone password manager access

- **Passwords** sits right beside **Keyboard** in the tool row, so it is visible on narrow phones without swiping. It is highlighted and scrolled into view when you tap an email or password field on the page.
- Opening **Passwords** focuses the matching username or password box during the tap, so the phone's keyboard and password manager suggestions come up at once. The form stays above the soft keyboard.
- With **Passwords** open, tapping the next field on the page no longer pulls focus back to live typing, so a two-step sign-in keeps the password box ready.
- The boxes use a standard `method="post"` form with a submit button, send on Enter or Go, show when a box is ready to send, have a close button, and name the website to search for in the password manager.

Not verified: password manager prompts on a physical phone.

### Opening a request from its notification

- Tapping a notification on a phone with the app already open now opens that request. The app took the first request in the queue as already on screen, but a phone shows only the queue until one is chosen. A new request is usually first, so nothing opened and no notice appeared.
- Opening the app from a notification after the computer's address changed now opens the request. The app checked the request at the old address before moving to the one the notification gave, and showed "could not be checked". It now waits until the bridge answers, and keeps the notification when the same paired computer moves.

### Saved logins on the phone (0.8.0)

The owner asked for a way to keep login secrets, the way the Instinct assistant uses 1Password: the secret stays with the person, every use is approved, and the agent never sees it.

- Save a login from **Passwords** during a sign-in. It is encrypted on the phone with a key that only a passkey made for Keep Safe can unlock, using the WebAuthn PRF extension. Storage holds the site and ciphertext only.
- Fill a saved login into the next sign-in: unlock with your face, fingerprint or screen lock, tap a field on the page, choose **Fill**. A password goes only into a password field, and only on the exact site it was saved for. Each opening of **Passwords** needs a new approval.
- **Settings → Saved logins** lists the sites and deletes one or all.
- Agents can pass `fields` to `request_login`, such as `["Email", "Password"]`, and the phone shows them as "Have ready". The bridge refuses anything that looks like a value.
- The rule "never store passwords" now covers the computer, the bridge and the website; the phone's encrypted saved logins are the agreed exception.

## 19 November 2026

### Keyboard and scrolling in the Google sign-in (0.7.1)

The owner found scrolling far too sensitive in the Google sign-in, and tapping Google's email field did not raise the phone keyboard.

- Scroll about as far as the finger moved. Each 50 ms batch of a swipe used to send at least one mouse-wheel notch, and Chrome scrolls 120 pixels per notch, not the 53 assumed, so a slow swipe moved the page many times the finger's distance. The bridge now keeps the remainder between batches.
- Raise the phone keyboard when a tap or Tab lands in a text field, set for email, password or text. The sign-in Chrome reports focus over a private accessibility bus that only this computer user can reach and that cannot start programs. Only the focused field's role and type are read, never its text. It still has no remote debugging.
- A fast fling no longer keeps scrolling after the finger stops. Scrolling past the 40-notch limit of one batch is dropped instead of carried into the next.
- A phone remembered with the owner key stores the computer's notification key straight away. It used to be added after the first connection, so the saved pairing changed under the app, and the GitHub check on `main` failed on that timing.

## 18 November 2026

### Sign in to Google and YouTube (0.7.0)

The owner could not sign in to YouTube. Google answered "This browser or app may not be secure" because Chrome's remote debugging was on, which Google treats as automation.

- On Linux with `ffmpeg` and `Xvfb` or `Xephyr`, sign in to a Chrome that has no remote debugging, on a private display. The phone sees it through screen capture and controls it with real keyboard and mouse input. Google now asks for the password instead of refusing.
- At handback, close that Chrome normally so it writes its cookies, then reopen the same profile with remote debugging for the agent, on the same pages, with password fields cleared. Session cookies are kept.
- Show Chrome's own address bar in the picture during that sign-in, and point the owner to it instead of showing an origin Keep Safe cannot read.
- Block local files and other programs in that Chrome, whose address bar the phone can reach: no `file://` or `chrome://` pages, file picker, downloads, printing, extensions, `xdg-open` or desktop message bus.
- Back, Forward and Reload work during that sign-in. They press Chrome's own shortcuts (Alt+Left, Alt+Right, F5) on the private display. The owner asked for them after a tap on Google's passkey option left no way back.
- Allow Chrome's own interface pages (`chrome://…top-chrome`, such as the address bar's suggestion popup) and never give the agent one of them as its page. Blocking them left error pages that the agent was sometimes handed instead of the website.
- Report the sign-in mode in `keep-safe status`. `KEEP_SAFE_SIGN_IN=debugging` keeps the previous behaviour.
- Stop Chrome without losing recent cookies: SIGTERM made Chrome skip writing them, and signalling its process group killed the services that write them.

Nothing is hidden or spoofed: the sign-in Chrome has no debugging, and the agent's Chrome reports automation.

Verified on 19 November 2026: the owner signed in to Google from their phone, handed back, and the agent's Chrome was signed in to YouTube, including after a reload. Not yet verified: drags or puzzle captchas, which this mode cannot do. Xvfb was tested from an unpacked copy of Ubuntu's package, not an installed one.

## 16 November 2026

### Windows, paste, copy and password managers (0.6.0)

Last of three stages of the interaction overhaul.

- Show a strip of the windows a sign-in opens, with each title and site, to switch between them or close one. Before, Keep Safe followed the newest window and the owner could not go back.
- Add **Paste**, which sends the phone's clipboard to the field the owner tapped.
- Add **Passwords**: a username and a password box that a phone's password manager can fill. Each is sent to the page and emptied, and both are emptied when the owner leaves the app.
- Add **Select** and **Copy** to bring selected page text, such as a recovery code, to the phone's clipboard. Text inside form fields is never copied.
- Stop a notice or the window strip from resizing the website. Either one used to re-lay out the page a quarter of a second later and cancel a drag in progress.
- Release the remote mouse when a press is dropped, and let a mouse cancel go in place instead of at the corner of the page.
- Fit both bottom actions on 320 and 360 pixel phones. **Done, hand back** ran off the edge.
- Send each touch's time from the phone, so a flick keeps its momentum when a slow link delivers the moves in a burst. Without it, the page stopped where the finger did.

Not yet verified: a password manager filling the boxes, and clipboard permission prompts, on a physical phone.

### Sign in through your installed Google Chrome (0.5.0)

Second of three stages of the interaction overhaul.

- Open the owner's installed Google Chrome as an ordinary window for managed sign-ins, with a fresh temporary profile. Websites see a normal browser instead of `HeadlessChrome` with no plugins, which is what made Stripe ask for a captcha. `keep-safe up` chooses it on Linux with a display and Chrome installed, and falls back to the hidden browser otherwise or if Chrome does not start. `KEEP_SAFE_BROWSER` chooses explicitly and `keep-safe status` shows which is in use.
- Keep the Chrome window painting while it is hidden. A minimised window was held to one frame a second by the display server.
- Delete the temporary Chrome profile, cookies included, when the session's browser closes, and clean up after a bridge that was killed.
- Leave `navigator.webdriver` true. Chrome is being remote-controlled and Keep Safe does not hide it.
- Take timed captures straight from Chromium, and retry one that stalls while a page is replaced instead of ending the view.

Not yet verified: a locked screen or a display that is off, macOS, Windows, and whether Stripe now skips its captcha.

### Raw gestures and a live stream (0.4.0)

First of three stages of the interaction overhaul the owner asked for after a Stripe sign-in showed a drag captcha that Keep Safe could not operate.

- Forward the finger to the website as a real touch. The page now handles taps, swipes with momentum, drags on sliders and drag puzzles, and long presses itself, as it would in a phone browser. Before, the phone guessed between a tap and a wheel scroll, so nothing could be dragged.
- Forward a mouse or pen as hover, press, drag and release. Dragging selects text and a double click selects a word.
- Zoom and pan the view with two fingers, on the phone, up to 4×. A **Reset zoom** button shows while zoomed.
- Stream the picture. Chromium pushes a frame each time the page repaints, up to about thirty a second, and none while it is still. Frames are binary instead of base64 JSON. Before, the bridge took a screenshot ten times a second.
- Lift a held finger or mouse button when the phone stops watching, disconnects or hands back, before the agent can use the browser.
- Start the managed browser at the phone's pixel density, which the stream needs to stay sharp.
- Raise the socket limit from 60 to 240 messages a second for pointer moves. The bridge drops moves that a newer one has replaced.
- Keep older pairs working. An updated app falls back to taps and swipe scrolling with an older bridge, and an updated bridge still serves JSON frames, `click` and `scroll` to an older app.

Pinch zoom of the website itself was tried and rejected: through Chromium's debugging interface it overshoots or oscillates.

Not yet verified: any of this on a physical phone.

## 13 November 2026

### Inline QR code for agent clients

- Add `--html FILE` to `pair` and `setup`. It writes the pairing QR code as a self-contained HTML page that clients with inline HTML rendering, such as T3 Code's `html_render`, can show in the conversation. The page holds only the one-time pairing link, and the file is owner-only. Agent hand-off text and the MCP no-phone message mention the option.

### Agent key mismatch

- Explain a refused agent key correctly. The MCP tools used to say "Use the agent token, not the owner pairing token", which was wrong. The usual cause is an older checkout MCP entry, which reads `<checkout>/.keep-safe` while the `keep-safe` command's bridge on the same port uses `~/.keep-safe`. The error now says so, names the MCP entry to use instead and tells the agent never to ask for a key.
- Let a running `keep-safe mcp` server pick up an agent key replaced by `rotate-keys`. Before, it had to be restarted.
- Document the checkout launcher (`node bin/keep-safe.mjs mcp`), and warn against mixing the older checkout entry with the `keep-safe` command.

### One-scan pairing from any phone

- Open a secure public link by default, through a free Cloudflare quick tunnel. A phone pairs with one scan on any network, with nothing installed and nothing typed. `keep-safe up` fetches a pinned `cloudflared` release into `~/.keep-safe/bin` and checks its SHA-256 first. Tailscale is now chosen with `--route tailscale` and is no longer picked just because it is running.
- Keep the tunnel across Keep Safe restarts and updates, so the phone's address only changes when the computer restarts. The bridge replaces a tunnel that ended.
- Follow a changed address. Each request notification carries the computer's current address, and the app moves to it. Without notifications, scanning a new code re-links the same phone: it proves it holds its key and keeps it, so no second phone is created.
- Print a short **QR code page** link (`http://127.0.0.1:PORT/#qr=CODE`) and end `setup` and `pair` output with what an agent should hand to the person. The website prompt asks the agent for that link.
- Simplify the QR code page: the code, link and address sit behind **Cannot scan?**.
- Open a scanned or pasted pairing link for an app the computer serves itself (the Tailscale route without HTTPS) instead of rejecting it and asking for an address.
- Replace a background bridge started by an older release on the next command.
- Keep an existing pairing when a paired phone opens a new pairing link.

Fixes the first-run problems reported on 13 November: `setup` chose Tailscale because it was running on the computer, the phone was not on that tailnet, and the hosted app's scanner refused the resulting `http` link and asked for a code and an address.

Not yet verified: any of this on a physical phone, including the address update carried by a real notification.

## 12 November 2026

### Connect, onboarding and interface overhaul

- Pair phones with a one-time code instead of the owner key. `keep-safe pair` shows it as a QR code in the terminal and in a browser window. Codes are single use, last ten minutes, and ten wrong guesses cancel every unused code. The phone receives its own revocable key.
- Keep a paired phone paired while it is used. Pairing now ends after 30 days without use, replacing the fixed seven days.
- Add the `keep-safe` command: `setup`, `pair`, `up`, `down`, `status`, `mcp`, `doctor`, `rehearse`. It runs the bridge in the background, keeps keys in `~/.keep-safe`, and installs with `npx -y github:Maseeek/keep-safe` or `npm install -g github:Maseeek/keep-safe`.
- Choose the phone route automatically. Tailscale Serve with HTTPS when certificates are on, Tailscale direct otherwise, a Cloudflare quick tunnel when `cloudflared` is installed, and local-only as the last resort. The bridge can listen on a Tailscale address in addition to loopback.
- Let the MCP server start the bridge on demand, and tell the agent when no phone is paired. `setup` registers the server with the Claude Code and Codex CLIs when present.
- Replace the unpaired demo landing with a welcome flow. Phones get install, computer setup and pairing steps with a QR scanner and code entry. Computers get the setup prompt to paste into an agent. The demo is one tap away.
- Size the managed browser to the approving phone's screen at up to twice the pixel density, so websites show their mobile layout and text is sharp.
- Make the live view full screen on phones, with a full-screen toggle elsewhere. Open tools share one scrolling tray and the page scales to the space left.
- Type straight into the page with the phone's keyboard. A tap on a text field raises the keyboard, characters are forwarded as typed and never kept on the phone, and the view fits above the keyboard.
- Capture frames up to ten times a second while the page changes, skip unchanged frames, refresh immediately after input, and keep the text caret visible.
- Rebuild the interface with a single spacing scale, light and dark themes, fewer decorative elements, and shorter copy.
- Rewrite the README and connection guide. Add a phone app guide and a command reference.

Not yet verified: the Tailscale HTTPS route, the camera scanner on a physical phone, keyboard behaviour on physical iOS and Android, and notification delivery on a physical phone.

## 11 November 2026

### Agent long polling

- `GET /api/requests/:id` accepts `wait` (1–30 seconds) and optional `since` (an earlier `updatedAt`). The bridge holds the response until the request changes, ends, or the wait expires. Expiry, owner actions, history removal and bridge shutdown release held responses; at most 32 are held at once.
- The MCP `wait_for_login` tool now long polls, so the agent learns of completion immediately instead of up to 1.5 seconds later and makes far fewer requests. It keeps the 1.5-second cadence against bridges that ignore `wait`, and cancellation aborts a held request.

## 18 October 2026

### Notification request routing

- Open only the exact request verified against the current pairing's public notification-source key. Remove the fallback from an unknown request ID to the first queued request.
- Keep wrong-source, missing, expired and legacy alerts neutral. Preserve active browser drafts and require an explicit Open request action before leaving another live view.
- Keep fresh notification windows neutral until source and request checks finish, including remembered-phone startup and delayed connection changes.
- Use a nested notification payload, new worker message names and fixed same-origin fragments. Carry no pairing token, private key or private bridge address in the intent. Older app/worker pairs require reload; physical delivery remains a separate check.

### Website navigation

- Add website Back, Forward and Reload to managed browser sessions, with named mobile buttons and capability checks for older bridges and attached browsers.
- Discard local drafts and invalidate old images, controls and focus before navigation. Require a matching result, a fresh image and renewed field confirmation before input resumes.
- Clear current password fields before departure, block document form resubmission and retain actual browser work through timeout recovery and explicit handback.
- Make concurrent browser-close calls wait for the same cleanup, including navigation failure overlapping expiry.
- Keep attached external browsers on their existing website controls; no complete browser-history sanitization or physical-device evidence is claimed.

### Remote input verification

- Wait for exact click and scroll effects in the remote browser before checking their result. Keep accepted-message counters separate from completion.
- Hold the pen action in a synthetic regression to reproduce the acceptance/application gap, and drain earlier socket actions before asserting stale-source click rejection. Preserve the original counts, scroll limits and timeouts.

### Background browser pause

- Pause live viewing and input when the app receives hidden/page-leaving signals; discard unsent text and its reveal setting.
- Require an explicit Resume browser action, a fresh image and renewed field confirmation. Keep the request's original expiry and explicit handback.
- Retire old control connections and ignore their late frames/focus replies. Reconnect for queue updates without silently reclaiming paused browser control.
- Discard queued commands from closed sockets so a delayed watch cannot block the next owner. Preserve accepted browser work through password clearing and handback.
- Reject reconnects before bridge shutdown waits for browser cleanup, preventing a new socket from keeping shutdown open.

### Direct touch scrolling

- Scroll the live website with one finger inside its image, with scaled, bounded and coalesced movement. Keep taps distinct from swipes, cancelled gestures and multi-finger input.
- Discard queued input on request, connection, source, geometry and control changes; keep normal screenshot refreshes within the same gesture.
- Add validated optional scroll positions so nested panels and embedded pages receive wheel input without a click. Bind positioning and scrolling to the same browser page and abort if it changes.
- Preserve mouse/pen taps, wheel controls, browser zoom and the keyboard/scroll-button alternatives. Add synthetic Chromium touch login, cancellation and authenticated-resume coverage; physical-device verification remains open.

### Remote keyboard controls

- Add a compact More keys panel for Space, Escape, Shift+Tab, arrows, navigation, Delete and Select all, using existing bridge commands.
- Distinguish keyboard arrows from page scrolling and provide wrapping, named touch targets.
- Keep pending or failed focus blocked across ordinary keys, refresh and reconnect. Permit recovery through confirmed focus, an explicit browser tap, Tab or Shift+Tab.
- Verify native checkbox/radio/select activation, remote Escape, password clearing and authenticated resume at phone sizes. Add direct transport checks for rapid input, abandoned acknowledgements and reconnect recovery.

## 17 October 2026

### Embedded login controls

- Navigate native fields and buttons in supported embedded HTTP(S) pages, with each frame's origin shown visibly and in accessible descriptions.
- Confirm focus through exact frame and ancestor chains; reject stale frames and child navigation before acknowledging focus.
- Keep older dashboards main-only unless they explicitly request frame-aware metadata. Bound the complete scan and omit unsupported or opaque frame subtrees.
- Add synthetic same-/cross-origin mobile login and agent-resume checks, without exporting field values or full frame URLs.

### Open web-component login controls

- Include native fields and buttons in nested open roots, with root-scoped labels, composed visibility checks and confirmed deep focus.
- Reject moved targets and report actual counts when a bounded scan is incomplete.
- Clear and verify password fields inside open roots before handback without exporting their values. Withhold handback on errors, exhausted limits or immediate reinsertion.
- Monitor popup intents before owner input and block handback while a popup's first navigation is unresolved. Require a retry when clearing opens another window.
- Arm the managed browser before its first navigation and verify every tracked page/frame again after clearing, including restoration by later frames or popups.
- Add phone-sized component sign-in, hidden-password cleanup and authenticated agent-resume coverage; keep closed-root and physical accessibility limits explicit.

### Notification enrollment and control

- Check the current pairing's bridge enrollment before showing notifications as enabled; reject stale results from another connection.
- Add retryable enrollment/status/removal controls without forgetting the phone or removing other computers' subscriptions.
- Ask before replacing a different browser notification key, and document the distinction between enrollment and physical delivery.
- Persist dead endpoint removal and preserve newer enrollments when an older in-flight send fails.
- Transfer a verified tab-owner enrollment during explicit phone remembering, so the new device's revocation removes its alerts. Reject changed enrollment and roll back unpublished device creation on migration failure.
- Prevent delayed remember actions from replacing a newer connection, and revoke unused device keys returned after cancellation or supersession.

### Focus acknowledgement during navigation

- Invalidate page-control snapshots on early navigation intent, including synchronously cancelled navigation, before acknowledging remote focus.
- Include previous snapshot disposal in the inspection deadline and preserve pending browser work through handback.
- Add repeated real-browser navigation coverage and wait for background expiry persistence in its test without changing immediate revocation.

### Synthetic phone rehearsal

- Add `bridge rehearse` for an agent-only, five-minute practice handoff with a fixed public phrase and same-browser sign-in verification after reload.
- Isolate practice pages in a temporary browser with a deny proxy, bounded local routes and loopback debugging. Keep managed private-network restrictions unchanged.
- Close the practice browser on success, denial, expiry, failure and interruption; document any unfinished request's original expiry.
- Add real CLI and phone-sized success/failure, input-output privacy and network-isolation coverage. Physical-device and real-provider verification remain separate.

### Agent setup and validation plan

- Generate MCP configurations for the bridge's selected port and key directory, with explicit loopback URLs and matching environment/option precedence.
- Verify the emitted configuration through a real stdio MCP process from another working directory, without manual environment corrections.
- Add a consent-based product validation plan, measured go/no-go criteria and future hosted/team offer hypotheses. No billing, analytics, outreach or paid service is enabled.

### Remote page control navigation

- Add bounded on-demand main-page field/button labels, roles and protected-field markers without reading field values or link addresses.
- Focus stable snapshot targets and confirm the actual remote focus before enabling text sending. Reject stale targets and late acknowledgements.
- Keep inspection/focus inside owner control and handback barriers, including disconnected-controller work.
- Add value-exclusion, stale-target, authorization, lifecycle and mobile login/resume coverage. Document partial accessibility and physical-testing limits.

## 16 October 2026

### Safe history cleanup and retention

- Add confirmed owner history cleanup, shared live updates, and automatic cleanup of eligible memory-only metadata 24 hours after original expiry.
- Preserve unexpired agent outcomes, live work, pending input/handback and browser opening/closure. Track slow or failed closes until safe completion.
- Keep the 100-record cap without evicting protected outcomes; return a capacity error when necessary.
- Add mobile confirmation, focus recovery, retryable errors, demo behavior and older-bridge guidance. Prevent stale authentication failures from clearing a newer pairing.
- Clip decorative mobile artwork to prevent viewport expansion and restore reachable pairing controls. Strengthen phone overflow checks against the actual layout viewport.
- Test authorization/revocation, expiry boundaries, concurrent browser work, capacity and complete mobile cleanup flows.

### Phone connection setup and diagnostics

- Add `bridge setup` command guidance, optional temporary-tunnel instructions, safe shell quoting and structured output without reading keys or starting services.
- Add read-only `bridge doctor` checks for local authority, Chromium presence, app-origin preflight, and HTTP/WebSocket transport. Never send credentials to public probes, follow redirects, or print remote response data.
- Keep local diagnostic and default loopback MCP credentials off global/environment proxy transports. Preserve explicit custom-fetch injection and remote HTTPS integration.
- Reject non-root public/app URLs before creating local configuration, and link the connection guide from the mobile setup surface.
- Test diagnostic side effects, credential boundaries, redirects, stalled/oversized responses, rejected app origins, generated commands and real CLI output.

### Offline key replacement

- Add `rotate-keys --owner|--agent|--all` to the bridge CLI, with explicit scopes and credential-free output.
- Hold an exclusive configuration lock during bridge runtime and key replacement. Refuse stale/malformed locks until an operator verifies recovery is safe.
- Atomically replace private configuration and revoke remembered phones/notifications before committing owner-key changes. Preserve VAPID and extra configuration metadata.
- Add scope/authentication, failed persistence, configuration validation, real CLI restart, crash-lock, and output privacy tests.

### Mobile readability and keyboard access

- Increase phone text sizes and touch targets, wrap the remote-key toolbar, and keep the header visible while scrolling.
- Darken the live address and redirect warning. Add a tap/keyboard toggle that reveals the full origin without URL secrets.
- Use a native decline confirmation with focus restoration, name remote keys, and expose selected navigation/filter states.
- Move mobile session notices into the request panel so they do not cover live controls.
- Stack device confirmation actions on phones and test the complete remember/forget flow at 320px.
- Document that the remote webpage image still lacks structured screen-reader navigation.

### Live origin and mobile control

- Show the live website's scheme and port, warn on origin changes, and avoid HTTPS indicators on opaque pages.
- Stop the mobile browser stream when leaving a request and discard pending scroll input.
- Verify rapid scrolling, recovery after an input-rate limit, and keeping valid pairing credentials through reconnection.
- Extend popup password-cleanup coverage to all open session pages while preserving unrelated tabs. Reject CDP discovery that switches port or leaves the devtools path.
- Fix Unicode escape sequences that were displayed literally in browser controls.

### Remembered phones and agent setup (`133e8da`)

- Add opt-in seven-day device keys, local key-digest storage, device revocation, and notification cleanup.
- Generate credential-free MCP configuration for Codex, Claude, Antigravity, and generic clients.
- Fix proxy socket resets, IPv6 transition address filtering, popup recovery, input ordering before handback, and rate-limit recovery.
- Improve mobile request focus, background scroll locking, and keyboard navigation.

### First app implementation (`d1cd8be`)

- Added the mobile PWA, browser request queue, approval and denial, live browser controls, history, setup, and a clearly labeled demo.
- Added the local Chromium bridge, expiring owner control, separate agent credentials, Web Push support, and MCP/HTTP integrations.
- Added private-network filtering with a DNS-pinning proxy, password-field clearing before handback, completed-only agent browser endpoints, and security boundaries for local files and WebSockets.
- Added real browser login/resume tests, built-app mobile tests, and CI.
