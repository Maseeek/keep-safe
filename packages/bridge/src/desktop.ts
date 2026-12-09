import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { delimiter, join } from 'node:path';
import type { Readable } from 'node:stream';
import { createProfile, launchSignInChrome, recordOwner, removeProfile } from './chrome';
import { connectX11, keysyms, xauthority, type X11Input } from './x11';
import { findAccessibilityTools, startFocusWatch, type AccessibilityTools, type FocusTarget, type FocusWatch } from './atspi';
import type { BrowserFrame, BrowserSession, FocusState, StreamOptions } from './browser';
import { findH264Encoder, spawnX11H264Capture, type H264EncodedFrame, type X11H264Capture } from './h264';
import { isSignInPage } from '../../shared/src/sign-in-pages';
import type { FormState, FormSubmitValue, NavigationDirection, SsoProvider, ViewportRequest } from '../../shared/src/protocol';

/** The programs a desktop sign-in needs. Xvfb keeps the display hidden;
 * Xephyr shows it as a window on the computer's own screen. */
export interface DesktopTools {
  server: { kind: 'xvfb' | 'xephyr'; path: string }; ffmpeg: string;
  /** Lets the phone raise its keyboard when a text field takes focus. Optional. */
  accessibility?: AccessibilityTools;
}

const runnable = async (path: string) => { try { await access(path, constants.X_OK); return true; } catch { return false; } };
async function which(name: string, env: NodeJS.ProcessEnv) {
  for (const directory of (env.PATH ?? '').split(delimiter).filter(Boolean)) if (await runnable(join(directory, name))) return join(directory, name);
  return undefined;
}

/** Desktop sign-in runs where it has been verified: Linux, with the tools
 * installed. `KEEP_SAFE_SIGN_IN=debugging` turns it off. Xephyr needs the
 * computer's own display to put its window on. */
export async function findDesktopTools(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<DesktopTools | undefined> {
  if (platform !== 'linux' || env.KEEP_SAFE_SIGN_IN === 'debugging') return undefined;
  const ffmpeg = await which('ffmpeg', env);
  if (!ffmpeg) return undefined;
  const accessibility = await findAccessibilityTools(env);
  const extra = accessibility ? { accessibility } : {};
  const xvfb = await which('Xvfb', env);
  if (xvfb) return { server: { kind: 'xvfb', path: xvfb }, ffmpeg, ...extra };
  const xephyr = env.DISPLAY ? await which('Xephyr', env) : undefined;
  return xephyr ? { server: { kind: 'xephyr', path: xephyr }, ffmpeg, ...extra } : undefined;
}

/** Chrome's tabbed window is never narrower than this many pixels. */
const minimumWidth = 500;

interface PrivateDisplay { number: number; cookie: Buffer; env: NodeJS.ProcessEnv; process: ChildProcess; stop(): Promise<void> }

async function startDisplay(tools: DesktopTools, profile: string, width: number, height: number): Promise<PrivateDisplay> {
  const cookie = randomBytes(16);
  const authority = join(profile, 'keep-safe-display-auth');
  await writeFile(authority, xauthority(cookie), { mode: 0o600 });
  const screen = `${width}x${height}`;
  // Only this bridge, holding the cookie, can connect. No network listener.
  const common = ['-displayfd', '3', '-auth', authority, '-nolisten', 'tcp', '-noreset'];
  const args = tools.server.kind === 'xvfb'
    ? [...common, '-screen', '0', `${screen}x24`]
    : [...common, '-screen', screen, '-title', 'Keep Safe sign-in', '-no-host-grab'];
  const child = spawn(tools.server.path, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe'], detached: true });
  let exited = false;
  const gone = new Promise<void>(resolve => { child.once('exit', () => { exited = true; resolve(); }); child.once('error', () => { exited = true; resolve(); }); });
  const stop = async () => {
    if (!exited) { try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* Already gone. */ } }
    await Promise.race([gone, new Promise<void>(resolve => { setTimeout(resolve, 2000).unref(); })]);
    if (!exited) { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* Already gone. */ } }
  };
  try {
    await recordOwner(profile, { display: child.pid });
    const number = await new Promise<number>((resolve, reject) => {
      let text = '';
      const timer = setTimeout(() => reject(new Error('The private display did not start.')), 10_000);
      (child.stdio[3] as Readable).on('data', (chunk: Buffer) => {
        text += chunk.toString();
        const match = /^(\d+)\n/.exec(text);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
      void gone.then(() => { clearTimeout(timer); reject(new Error('The private display did not start.')); });
    });
    const env: NodeJS.ProcessEnv = { ...process.env, DISPLAY: `:${number}`, XAUTHORITY: authority };
    delete env.WAYLAND_DISPLAY;
    return { number, cookie, env, process: child, stop };
  } catch (error) { await stop(); throw error; }
}

/** Splits ffmpeg's MJPEG output into whole JPEG images without O(N²) copying
 * across chunks. Buffers chunks in a list until an end marker arrives, checking
 * 1-byte boundaries for markers straddling two chunks. */
export function jpegFrames(stream: Readable, onFrame: (image: Buffer) => void) {
  const start = Buffer.from([0xff, 0xd8]); const end = Buffer.from([0xff, 0xd9]);
  let collecting = false;
  let parts: Buffer[] = [];
  let tailByte = -1;
  stream.on('data', (chunk: Buffer) => {
    if (!chunk.length) return;
    let offset = 0;
    while (offset < chunk.length) {
      if (!collecting) {
        if (tailByte === 0xff && chunk[offset] === 0xd8) {
          collecting = true;
          parts = [Buffer.from([0xff])];
          tailByte = -1;
          // Current byte 0xd8 is consumed as part of SOI inside the search below.
          offset++;
          parts.push(Buffer.from([0xd8]));
          continue;
        }
        const begin = chunk.indexOf(start, offset);
        if (begin < 0) {
          tailByte = chunk[chunk.length - 1];
          return;
        }
        collecting = true;
        parts = [Buffer.from([0xff, 0xd8])];
        tailByte = -1;
        offset = begin + 2;
        continue;
      }
      // Check if 0xff 0xd9 straddled the boundary between the previous chunk and this offset.
      if (tailByte === 0xff && chunk[offset] === 0xd9) {
        parts.push(Buffer.from([0xd9]));
        onFrame(Buffer.concat(parts));
        collecting = false;
        parts = [];
        tailByte = -1;
        offset++;
        continue;
      }
      const stop = chunk.indexOf(end, offset);
      if (stop < 0) {
        parts.push(offset === 0 ? chunk : chunk.subarray(offset));
        tailByte = chunk[chunk.length - 1];
        return;
      }
      parts.push(chunk.subarray(offset, stop + 2));
      onFrame(Buffer.concat(parts));
      collecting = false;
      parts = [];
      tailByte = -1;
      offset = stop + 2;
    }
  });
}

export interface DesktopHandoff {
  /** Starts Chrome again on the same profile with debugging on, and returns the
   * ordinary managed session for it, with password fields already cleared. */
  (input: { env: NodeJS.ProcessEnv; profile: string; size: { width: number; height: number; scale: number }; /** Opens the website itself, instead of the pages the owner had. */ fresh?: boolean }): Promise<BrowserSession>;
}

/** The owner's sign-in runs in a Chrome that has no remote debugging, so
 * websites see an ordinary browser and nothing reports automation. The phone
 * sees it through screen capture of a private display and controls it with
 * real keyboard and mouse input from that display. Handing back closes this
 * Chrome, which writes its cookies to the profile, and opens the same profile
 * again with debugging on for the agent. */
export async function openDesktopSession(input: {
  url: string; viewport?: ViewportRequest; executable: string; proxyUrl: string; tools: DesktopTools; handoff: DesktopHandoff; profileDir?: string; unattended?: boolean;
}): Promise<BrowserSession> {
  // Hidden Xvfb supports native phone density up to 3x; a visible Xephyr
  // window stays capped at 2x so it fits on a standard desktop display.
  const maxScale = input.tools.server.kind === 'xvfb' ? 3 : 2;
  const scale = Math.min(maxScale, Math.max(1, input.viewport?.scale ?? 1));
  const width = Math.max(minimumWidth, input.viewport?.width ?? 390);
  const height = input.viewport?.height ?? 720;
  const pixels = { width: Math.round(width * scale), height: Math.round(height * scale) };
  const persistent = Boolean(input.profileDir);
  const profile = input.profileDir ?? await createProfile();
  let display: PrivateDisplay | undefined;
  let chrome: Awaited<ReturnType<typeof launchSignInChrome>> | undefined;
  let x11: X11Input | undefined;
  let capture: ChildProcess | undefined;
  let h264Control: { restart(quality: 'high' | 'compact'): void; stop(): void } | undefined;
  let streamQuality: 'high' | 'compact' = 'high';
  let focus: FocusWatch | undefined;
  /** Opened to check a saved session, with nobody to sign in. */
  let unattended = input.unattended === true;
  /** Set once the browser has been handed back. */
  let managed: BrowserSession | undefined;
  let closing: Promise<void> | undefined;
  let latest: Buffer | undefined;
  let latestAt = 0;
  let webpStillOk = true;
  const watchers = new Set<(image: Buffer) => void>();
  const videoWaiters = new Set<() => void>();
  const startMjpegCapture = () => {
    if (capture || closing || managed || !display) return;
    const screen = display;
    capture = spawn(input.tools.ffmpeg, [
      // Native phone-width resolution up to 1200px wide (q=6) keeps moving frames
      // crisp without wasting bandwidth past 3x phone width; `still()` delivers a
      // full-resolution WebP (or q=3 JPEG) once motion settles.
      '-loglevel', 'error', '-nostdin', '-fflags', 'nobuffer', '-f', 'x11grab', '-draw_mouse', '0', '-framerate', '30', '-video_size', `${pixels.width}x${pixels.height}`, '-i', screen.env.DISPLAY!,
      '-vf', "scale='min(1200,iw)':-2",
      '-f', 'image2pipe', '-flush_packets', '1', '-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', '-q:v', '6', '-',
    ], { stdio: ['ignore', 'pipe', 'ignore'], env: screen.env });
    jpegFrames(capture.stdout!, image => {
      // The screen did not change: nothing new to send.
      if (latest?.equals(image)) return;
      latest = image; latestAt = Date.now();
      for (const watcher of watchers) watcher(image);
    });
  };
  const stopMjpegCapture = () => {
    capture?.kill('SIGKILL');
    capture = undefined;
  };
  const stopSignIn = async () => {
    h264Control?.stop(); h264Control = undefined;
    stopMjpegCapture();
    // Close its windows as a person would, with Ctrl+Shift+W, so Chrome exits
    // normally and writes every cookie and the open pages to the profile.
    // A website cannot catch this shortcut. A page that asks before leaving
    // keeps its window open, and Chrome is then stopped below.
    for (let attempt = 0; attempt < 6 && x11 && chrome && !chrome.exited(); attempt++) {
      try { await x11.key(keysyms.w, [keysyms.ControlL, keysyms.ShiftL]); } catch { break; }
      await chrome.waitForExit(1500);
    }
    x11?.close(); x11 = undefined;
    await chrome?.stop(); chrome = undefined;
  };
  const close = () => closing ??= (async () => {
    await stopSignIn();
    await focus?.close(); focus = undefined;
    await managed?.close();
    await display?.stop();
    if (!persistent) await removeProfile(profile);
  })();
  const watchFocus = async () => {
    // Without it the sign-in still works; the phone shows its Keyboard button instead.
    if (!input.tools.accessibility || focus) return;
    focus = await startFocusWatch(input.tools.accessibility, join(profile, 'keep-safe-a11y'), display!.env);
    if (focus) await recordOwner(profile, { bus: focus.pid, registry: focus.registryPid });
  };
  const startSignIn = async (restore: boolean) => {
    const screen = display!;
    chrome = await launchSignInChrome({ executable: input.executable, proxyUrl: input.proxyUrl, scale, width, height, profile, env: screen.env, url: input.url, restore, accessibilityBus: focus?.address });
    x11 = await connectX11(screen.number, screen.cookie);
    startMjpegCapture();
  };
  try {
    display = await startDisplay(input.tools, profile, pixels.width, pixels.height);
    // With nobody to sign in, the agent's browser is opened at once. Only that one
    // can tell whether the website still knows the session: the sign-in browser
    // cannot be read, and while it loads every page looks like a login page.
    if (input.unattended) managed = await input.handoff({ env: display.env, profile, size: { width, height, scale }, fresh: true });
    else { await watchFocus(); await startSignIn(false); }
  } catch (error) { await close(); throw error; }

  const frameOf = (image: Buffer, mime?: 'image/jpeg' | 'image/webp'): BrowserFrame => {
    let encoded: string | undefined;
    return {
      get data() { return encoded ??= image.toString('base64'); },
      bytes: image,
      ...(mime && mime !== 'image/jpeg' ? { mime } : {}),
      width, height, url: input.url, addressInView: true, navigationAvailable: true,
    };
  };
  const videoFrameOf = (encoded: H264EncodedFrame): BrowserFrame => {
    let b64: string | undefined;
    return {
      get data() { return b64 ??= encoded.data.toString('base64'); },
      bytes: encoded.data,
      mime: 'video/h264',
      ...(encoded.key ? { key: true } : {}),
      ...(encoded.avcC ? { avcC: encoded.avcC } : {}),
      codedWidth: encoded.codedWidth,
      codedHeight: encoded.codedHeight,
      width, height, url: input.url, addressInView: true, navigationAvailable: true,
    };
  };
  const captureStill = (webp: boolean) => new Promise<Buffer | undefined>(resolve => {
    if (closing || !display) { resolve(undefined); return; }
    const chunks: Buffer[] = [];
    const encodeArgs = webp
      ? ['-c:v', 'libwebp', '-quality', '86', '-compression_level', '1']
      : ['-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', '-q:v', '3'];
    const shot = spawn(input.tools.ffmpeg, [
      '-loglevel', 'error', '-nostdin', '-f', 'x11grab', '-draw_mouse', '0',
      '-video_size', `${pixels.width}x${pixels.height}`, '-i', display.env.DISPLAY!,
      '-frames:v', '1', '-f', 'image2pipe', ...encodeArgs, '-',
    ], { stdio: ['ignore', 'pipe', 'ignore'], env: display.env });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; shot.kill('SIGKILL'); resolve(undefined); }, 1500);
    timer.unref();
    shot.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    shot.once('error', () => { clearTimeout(timer); resolve(undefined); });
    shot.once('close', code => {
      clearTimeout(timer);
      if (webp && !timedOut && code !== null && code !== 0 && !closing && !managed) webpStillOk = false;
      const buf = code === 0 ? Buffer.concat(chunks) : undefined;
      const valid = !!buf && (webp
        ? buf.length > 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
        : buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8);
      resolve(valid ? buf : undefined);
    });
  });
  const nextImage = (timeoutMs: number) => new Promise<Buffer>((resolve, reject) => {
    if (h264Control && !capture) {
      const timer = setTimeout(() => { videoWaiters.delete(onVideo); void captureStill(false).then(buf => buf ? resolve(buf) : reject(new Error('The browser did not produce an image.'))); }, timeoutMs);
      const onVideo = () => { clearTimeout(timer); videoWaiters.delete(onVideo); void captureStill(false).then(buf => buf ? resolve(buf) : reject(new Error('The browser did not produce an image.'))); };
      videoWaiters.add(onVideo);
      return;
    }
    const timer = setTimeout(() => { watchers.delete(take); if (latest) resolve(latest); else reject(new Error('The browser did not produce an image.')); }, timeoutMs);
    const take = (image: Buffer) => { clearTimeout(timer); watchers.delete(take); resolve(image); };
    watchers.add(take);
  });
  const signIn = () => { if (closing || managed || !x11) throw new Error('This browser page is closed.'); return x11; };
  let held = false;
  const release = async () => { if (held && x11) { held = false; await x11.button(1, false); await x11.sync(); } };
  // One wheel step scrolls Chrome 157 on X by 120 CSS pixels, at any window
  // size or density. Measured on the private display.
  const wheelStep = 120;
  /** Scrolling the phone asked for that has not yet made a whole wheel step.
   * Kept between messages, so a slow swipe scrolls as far as the finger
   * moved instead of a full step for every few pixels. */
  const carry = { x: 0, y: 0, at: 0, direction: { x: 0, y: 0 }, moved: { x: false, y: false } };
  const restart = () => { carry.x = carry.y = 0; carry.moved.x = carry.moved.y = false; };
  /** Set once the owner submits credentials in guided form mode. */
  let formSubmitted = false;
  /** A provider's button is being pressed. The pages in between are not for the phone. */
  let pressing = false;
  /** Asks again which form step the page is on, for whoever follows it. */
  const recheck = new Set<() => void>();
  const pageMayChange = () => { for (const check of recheck) check(); };
  /** Clicks and keys that can move focus report it, so the phone raises its keyboard for a text field. */
  const focusAfter = async (action: () => Promise<void>, settleMs?: number): Promise<FocusState | undefined> => {
    try {
      if (!focus) { await action(); return undefined; }
      return await focus.after(action, settleMs);
    } finally { pageMayChange(); }
  };
  /** Until Chrome has loaded the page, the form waits instead of giving way to the live browser. */
  let loadingUntil = Date.now() + 15_000;
  const bothFields = (account: 'email' | 'username' = 'username'): FormState['fields'] => [{ kind: account, label: account === 'email' ? 'Email' : 'Email or username' }, { kind: 'password', label: 'Password' }];
  const liveBrowser = (origin = ''): FormState => ({ stage: 'browser', origin, fields: [] });
  const unknownSite = (): FormState => formSubmitted || Date.now() > loadingUntil ? liveBrowser()
    : { stage: 'credentials', origin: '', fields: bothFields(), canSubmit: false, hint: 'Waiting for the website to load.' };
  /** The step a page is on. Its site is the one Chrome reports, never the one
   * the agent asked for, and without a site nothing can be submitted. */
  const formFrom = async (target: FocusTarget | undefined): Promise<FormState> => {
    if (!target?.origin) return unknownSite();
    const { state, origin } = target;
    // A provider's other pages, such as one that lets a device in, are the owner's to look at.
    if (!isSignInPage(target.url)) return liveBrowser(origin);
    if (state.editable && state.kind === 'password') return { stage: 'credentials', origin, fields: [{ kind: 'password', label: 'Password' }], canSubmit: true };
    if (state.editable && (state.kind === 'numeric' || target.code)) return { stage: 'otp', origin, fields: [{ kind: 'otp', label: 'Verification code' }], hint: 'Enter the verification code sent to you.', canSubmit: true };
    const typing = state.editable && (state.kind === 'email' || state.kind === 'text');
    const page = await target.page();
    const providers = page?.providers.length ? { providers: page.providers } : {};
    // Once something was submitted, an email box alone may be a newsletter's.
    if (typing || page?.password || (page?.account && !formSubmitted)) return { stage: 'credentials', origin, fields: bothFields(typing ? (state.kind === 'email' ? 'email' : 'username') : page?.account), ...providers, canSubmit: true };
    if (page?.providers.length) return { stage: 'credentials', origin, fields: [], ...providers, canSubmit: false };
    // A page still loading, or one that cannot be read, is taken for a sign-in
    // until something was submitted. A page that asks for nothing is not.
    if (!formSubmitted && (!page || Date.now() <= loadingUntil)) return { stage: 'credentials', origin, fields: bothFields(), canSubmit: true };
    return liveBrowser(origin);
  };
  const wait = (milliseconds: number) => new Promise<void>(resolve => { setTimeout(resolve, milliseconds); });
  /** A page that has just changed takes a moment to report its address. */
  const settledTarget = async (watch: FocusWatch, attempts: number) => {
    let target = await watch.target();
    for (let attempt = 1; attempt < attempts && !target?.origin && !closing && !managed; attempt++) { await wait(250); target = await watch.target(); }
    return target;
  };

  /** The site is not the one the owner saw, or cannot be told. */
  class Refused extends Error {}
  const refuse = (message: string): never => { throw new Refused(message); };
  const changed = 'The website address changed, so nothing more was typed. Check the address and try again.';
  /** Types on one site only: the site, the field and the page are asked for
   * again before every value and every character. */
  const typist = (display: X11Input, watch: FocusWatch, expectedOrigin: string | undefined) => {
    /** The focused field, once it is certain to be on the site the owner saw. */
    const onSite = async (): Promise<FocusTarget> => {
      const target = await settledTarget(watch, 4);
      if (closing || managed) refuse('The browser is no longer open for sign-in.');
      if (!target?.origin) return refuse('Keep Safe could not confirm which website this is, so nothing was typed. Switch to the live browser to sign in.');
      if (!expectedOrigin || target.origin !== expectedOrigin) return refuse(changed);
      if (!isSignInPage(target.url)) return refuse('This is not the site’s sign-in page, so nothing was typed. Check the live browser.');
      return target;
    };
    const field = async (secret: boolean): Promise<FocusTarget> => {
      const target = await onSite();
      // A password goes only into a password field, and nothing goes where no field has focus.
      if (!target.state.editable || (secret && target.state.kind !== 'password')) return refuse('The field changed before typing finished. Check the live browser.');
      return target;
    };
    const lengthBecomes = async (target: FocusTarget, accept: (length: number) => boolean) => {
      for (const deadline = Date.now() + 1200; Date.now() < deadline;) {
        const length = await target.length();
        if (length === undefined) return undefined;
        if (accept(length)) return true;
        await wait(30);
      }
      return false;
    };
    /** Proves that the keyboard reaches the field before anything is typed.
     * Chrome can report a page's field as focused while a popup of its own,
     * such as the address bar's, takes the keys. A digit, which every kind of
     * box takes, is typed and removed again, and only the field's length is read. */
    const reaches = async (target: FocusTarget, secret: boolean) => {
      const lost = 'Typing does not reach that field, so nothing was typed. Tap the field in the live browser and try again.';
      const empty = await lengthBecomes(target, length => length === 0);
      // A box whose length cannot be read gets no secret. One that keeps text of its own is compared below.
      if (empty === undefined) { if (secret) refuse(lost); return; }
      const before = await target.length() ?? 0;
      await display.type('0');
      const arrived = await lengthBecomes(target, length => length > before);
      await display.key(keysyms.BackSpace);
      await display.sync();
      if (!arrived || !await lengthBecomes(target, length => length <= before)) refuse(lost);
    };
    const typeValue = async (value: string, secret: boolean, code = false) => {
      let target = await field(secret);
      await display.key(keysyms.a, [keysyms.ControlL]);
      await display.key(keysyms.BackSpace);
      await display.sync();
      // A code's boxes may move on after one digit, so they are not tried first.
      if (!code) await reaches(target, secret);
      // Checked before every character, because a page can leave for
      // another site while a value is being typed.
      const pace = Math.min(24, Math.max(4, Math.floor(600 / value.length)));
      for (const character of value) {
        if (!await target.holds()) target = await field(secret);
        await display.type(character);
        await wait(Math.floor(pace * (0.45 + Math.random() * 0.55)));
      }
    };
    return { onSite, typeValue };
  };

  const session: BrowserSession = {
    get cdpUrl() { return managed?.cdpUrl; },
    get pageUrl() { return managed?.pageUrl; },
    async frame() {
      if (managed) return managed.frame();
      signIn();
      if (!capture) {
        const image = await captureStill(false);
        if (image) { latest = image; latestAt = Date.now(); return frameOf(image); }
        if (latest) return frameOf(latest);
        throw new Error('The browser did not produce an image.');
      }
      // A still screen yields no new image, so a recent one is current.
      const image = latest && Date.now() - latestAt < 5000 ? latest : await nextImage(5000);
      return frameOf(image);
    },
    async still(options) {
      if (managed) return managed.still?.(options);
      if (closing || !display) return undefined;
      // Single crisp full-resolution WebP (falling back to q=3 JPEG if ffmpeg lacks libwebp).
      if (options?.webp && webpStillOk) {
        const webp = await captureStill(true);
        if (webp) return frameOf(webp, 'image/webp');
        if (closing || managed || !display) return undefined;
      }
      const jpeg = await captureStill(false);
      return jpeg ? frameOf(jpeg, 'image/jpeg') : undefined;
    },
    setStreamQuality(mode) {
      if (managed?.setStreamQuality) { managed.setStreamQuality(mode); return; }
      if (streamQuality === mode) return;
      streamQuality = mode;
      h264Control?.restart(mode);
    },
    requestKeyframe() {
      if (managed?.requestKeyframe) { managed.requestKeyframe(); return; }
      h264Control?.restart(streamQuality);
    },
    async stream(listener, streamOptions?: StreamOptions) {
      if (managed?.stream) return managed.stream(listener, streamOptions);
      signIn();
      if (streamOptions?.video === 'h264' && display && await findH264Encoder({ ...process.env, KEEP_SAFE_FFMPEG: input.tools.ffmpeg })) {
        if (closing || managed || !display) throw new Error('This browser page is closed.');
        stopMjpegCapture();
        let stopped = false;
        let activeCapture: X11H264Capture | undefined;
        const queue: H264EncodedFrame[] = [];
        let draining = false;
        const drain = () => {
          if (draining) return;
          draining = true;
          void (async () => {
            try {
              while (!stopped && queue.length) {
                const next = queue.shift()!;
                await Promise.resolve(listener(videoFrameOf(next))).catch(() => {});
              }
            } finally {
              draining = false;
              if (!stopped) activeCapture?.resume();
            }
          })();
        };
        const startVideo = (quality: 'high' | 'compact') => {
          activeCapture?.close();
          queue.length = 0;
          if (stopped || closing || managed || !display) return;
          activeCapture = spawnX11H264Capture({
            ffmpeg: input.tools.ffmpeg,
            display: display.env.DISPLAY!,
            env: display.env,
            pixels,
            quality,
            onFrame(encoded) {
              if (stopped) return;
              for (const waiter of [...videoWaiters]) waiter();
              queue.push(encoded);
              if (queue.length >= 2) activeCapture?.pause();
              drain();
            },
          });
        };
        const control = {
          restart(quality: 'high' | 'compact') { if (!stopped) startVideo(quality); },
          stop() { stopped = true; queue.length = 0; activeCapture?.close(); activeCapture = undefined; },
        };
        h264Control = control;
        startVideo(streamQuality);
        return async () => {
          control.stop();
          if (h264Control === control) h264Control = undefined;
        };
      }
      if (!capture) startMjpegCapture();
      let busy = false; let waiting: Buffer | undefined; let stopped = false;
      const deliver = async (image: Buffer) => {
        if (busy) { waiting = image; return; }
        busy = true;
        try {
          let next: Buffer | undefined = image;
          while (next && !stopped) { waiting = undefined; await Promise.resolve(listener(frameOf(next))).catch(() => {}); next = waiting; }
        } finally { busy = false; }
      };
      const watcher = (image: Buffer) => { void deliver(image); };
      watchers.add(watcher);
      if (latest) void deliver(latest);
      return async () => { stopped = true; watchers.delete(watcher); };
    },
    async input(message) {
      if (managed) return managed.input(message);
      const display = signIn();
      const point = () => [Math.max(0, Math.min(pixels.width - 1, (message.x as number) * scale)), Math.max(0, Math.min(pixels.height - 1, (message.y as number) * scale))] as const;
      if (message.type === 'click') {
        restart();
        return focusAfter(async () => {
          await release();
          await display.move(...point());
          await display.button(1, true); await display.button(1, false);
          await display.sync();
        });
      } else if (message.type === 'scroll') {
        if (typeof message.x === 'number' && typeof message.y === 'number') await display.move(...point());
        // A pause between swipes, or a change of direction, starts afresh.
        const now = Date.now();
        if (now - carry.at > 400) restart();
        carry.at = now;
        // Wheel buttons: 4 up, 5 down, 6 left, 7 right. The first step of a
        // swipe goes once the finger has moved a quarter of a step, so the
        // page answers at once; after that, half a step or more rounds to a
        // whole one. The carry keeps the total as far as the finger moved.
        const steps = (axis: 'x' | 'y', delta: number, less: number, more: number) => {
          const direction = Math.sign(delta);
          if (direction && direction !== carry.direction[axis]) { carry[axis] = 0; carry.moved[axis] = false; carry.direction[axis] = direction; }
          carry[axis] += delta;
          const lead = carry.moved[axis] ? wheelStep / 2 : wheelStep / 4;
          const count = Math.min(40, Math.floor((Math.abs(carry[axis]) + wheelStep - lead) / wheelStep));
          if (count) carry.moved[axis] = true;
          const button = carry[axis] < 0 ? less : more;
          carry[axis] -= Math.sign(carry[axis]) * count * wheelStep;
          // Past the cap, the rest is dropped: a fling never keeps scrolling after the finger stops.
          if (Math.abs(carry[axis]) > wheelStep) carry[axis] = Math.sign(carry[axis]) * wheelStep;
          return Array.from({ length: count }, () => button);
        };
        for (const button of [...steps('y', message.deltaY as number, 4, 5), ...steps('x', message.deltaX as number, 6, 7)]) { await display.button(button, true); await display.button(button, false); }
        await display.sync();
      } else if (message.type === 'text') {
        await display.type(message.text as string);
      } else if (message.type === 'key') {
        const named: Record<string, [number, number[]?]> = {
          Enter: [keysyms.Return], Tab: [keysyms.Tab], 'Shift+Tab': [keysyms.Tab, [keysyms.ShiftL]], Backspace: [keysyms.BackSpace],
          Delete: [keysyms.Delete], Escape: [keysyms.Escape], ArrowUp: [keysyms.Up], ArrowDown: [keysyms.Down], ArrowLeft: [keysyms.Left],
          ArrowRight: [keysyms.Right], Home: [keysyms.Home], End: [keysyms.End], PageUp: [keysyms.PageUp], PageDown: [keysyms.PageDown],
          Space: [keysyms.space], 'ControlOrMeta+A': [keysyms.a, [keysyms.ControlL]],
        };
        const key = named[message.key as string];
        if (!key) throw new Error('Unsupported key.');
        if (['Tab', 'Shift+Tab', 'Enter'].includes(message.key as string)) return focusAfter(() => display.key(key[0], key[1]));
        await display.key(key[0], key[1]);
      } else if (message.type === 'mouse') {
        const [px, py] = point();
        await display.move(px, py);
        if (message.phase === 'down') { held = true; await display.button(1, true); }
        else if (message.phase === 'up' || message.phase === 'cancel') {
          if (message.phase === 'up' && message.tap === true) {
            return focusAfter(async () => { await release(); });
          }
          await release();
        }
        await display.sync();
      } else if (message.type === 'touch') {
        const [px, py] = point();
        if (message.phase === 'start') {
          await release();
          await display.move(px, py);
          held = true;
          await display.button(1, true);
          await display.sync();
        } else if (message.phase === 'move') {
          await display.move(px, py);
          await display.sync();
        } else if (message.phase === 'end' && message.tap === true) {
          await display.move(px, py);
          return focusAfter(async () => { await release(); });
        } else {
          if (message.phase === 'end') await display.move(px, py);
          await release();
        }
      } else throw new Error('This browser takes taps, scrolling, drags and typing.');
    },
    releasePointers() { if (managed) return managed.releasePointers?.(); return release(); },
    async clickSso(provider: SsoProvider, expectedOrigin?: string) {
      if (managed?.clickSso) return managed.clickSso(provider, expectedOrigin);
      const display = signIn();
      const watch = focus;
      if (!watch) return { ok: false, message: 'Switch to the live browser to use that sign-in button here.', state: liveBrowser() };
      const refuse = async (message: string, target?: FocusTarget) => ({ ok: false, message, state: closing || managed ? liveBrowser() : await formFrom(target ?? await watch.target()) });
      await release();
      pressing = true;
      try {
        const target = await settledTarget(watch, 4);
        if (closing || managed || !target?.origin) return await refuse('Keep Safe could not confirm which website this is. Switch to the live browser to continue.', target);
        if (!expectedOrigin || target.origin !== expectedOrigin) return await refuse('The website address changed before continuing. Check the address and try again.', target);
        const point = await (await target.page())?.locate(provider);
        if (!point || !await target.holds()) return await refuse('That sign-in button could not be reached. Something on the page may cover it. Use the live browser to continue.');
        formSubmitted = true;
        await display.move(Math.max(0, Math.min(pixels.width - 1, point.x)), Math.max(0, Math.min(pixels.height - 1, point.y)));
        await display.button(1, true); await display.button(1, false);
        await display.sync();
        // The provider may open here or in a window of its own, redirect
        // through other pages, or already know the owner and come straight back.
        let state = liveBrowser(expectedOrigin); let arrived = 0;
        for (const deadline = Date.now() + 8000; Date.now() < deadline && !closing && !managed;) {
          await wait(250);
          const next = await watch.target();
          if (!next?.origin) continue;
          const moved = next.origin !== expectedOrigin;
          state = await formFrom(next);
          if (moved) arrived ||= Date.now();
          if (moved && (state.stage === 'otp' || (state.stage === 'credentials' && state.fields.length > 0))) break;
          if (arrived && Date.now() - arrived > 3000) break;
        }
        if (closing || managed) return { ok: false, message: 'The browser is no longer open for sign-in.', state: liveBrowser() };
        if (state.origin === expectedOrigin && state.providers?.some(option => option.provider === provider)) {
          return { ok: false, message: 'The sign-in page did not open. Switch to the live browser to continue.', state };
        }
        return { ok: true, state };
      } finally { pressing = false; }
    },
    async inspectForm() {
      if (managed?.inspectForm) return managed.inspectForm();
      signIn();
      // Without accessibility the site cannot be checked, so the owner signs in on the live page.
      return focus ? formFrom(await focus.target()) : liveBrowser();
    },
    onFormState(listener) {
      if (managed?.onFormState) return managed.onFormState(listener);
      const watch = focus;
      if (!watch) return () => {};
      let stopped = false; let checking = false; let again = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      /** A page that moved on by itself is read again for a while, as one just opened is. */
      let settleUntil = 0;
      const check = async () => {
        if (checking) { again = true; return; }
        checking = true;
        clearTimeout(timer);
        try {
          do {
            again = false;
            const target = await settledTarget(watch, formSubmitted ? 4 : 1);
            if (stopped || closing || managed) return;
            if (pressing) return;
            const state = await formFrom(target);
            if (stopped || closing || managed || pressing) return;
            listener(state);
            // A field that took focus before Chrome's accessibility was ready
            // sends no event, so a page still loading is asked again.
            // Its buttons and boxes can appear later than its address, and
            // one sign-in button later than another: X draws Apple's itself
            // but Google's in a frame that loads seconds after.
            if (!formSubmitted && Date.now() < Math.max(loadingUntil + 1000, settleUntil)) { timer = setTimeout(() => { void check(); }, target?.origin ? 1000 : 400); timer.unref(); }
          } while (again);
        } catch { /* The browser closed. */ } finally { checking = false; }
      };
      const unsubscribe = watch.onChange(() => { void check(); });
      // A tap can lead to a page that moves focus nowhere, so it is looked at again.
      const later = new Set<ReturnType<typeof setTimeout>>();
      const lookAgain = () => {
        for (const item of later) clearTimeout(item);
        later.clear();
        for (const delay of [700, 2500]) { const item = setTimeout(() => { later.delete(item); void check(); }, delay); item.unref(); later.add(item); }
      };
      recheck.add(lookAgain);
      void check();
      // The phone shows this address beside the picture, so a page that moves
      // on by itself, without any focus or tap, must not keep the old one.
      let seen: string | undefined; let looking = false;
      const poll = setInterval(() => {
        if (looking || checking || pressing || closing || managed) return;
        looking = true;
        void watch.target().then(target => {
          const now = target?.url ?? '';
          if (seen !== undefined && now !== seen) { settleUntil = Date.now() + 8000; void check(); }
          seen = now;
        }, () => {}).finally(() => { looking = false; });
      }, 1200);
      poll.unref();
      return () => { stopped = true; clearTimeout(timer); clearInterval(poll); for (const item of later) clearTimeout(item); recheck.delete(lookAgain); unsubscribe(); };
    },
    async submitForm(values: FormSubmitValue[], expectedOrigin?: string) {
      if (managed?.submitForm) return managed.submitForm(values, expectedOrigin);
      const display = signIn();
      const watch = focus;
      if (!watch) return { ok: false, message: 'Switch to the live browser to sign in here.', state: liveBrowser() };
      await release();
      const { onSite, typeValue } = typist(display, watch, expectedOrigin);
      const enter = async () => { await onSite(); await focusAfter(() => display.key(keysyms.Return), 350); };
      const settleAfterSubmit = async (): Promise<FormState> => {
        formSubmitted = true;
        await wait(900);
        return formFrom(await settledTarget(watch, 4));
      };
      const pick = (...kinds: FormSubmitValue['kind'][]) => values.find(item => kinds.includes(item.kind) && item.value.length > 0)?.value;
      try {
        // Give Chrome a moment to finish loading and autofocusing; if still unfocused, Tab to the first field.
        let first = await onSite();
        for (const deadline = Date.now() + 2000; !first.state.editable && Date.now() < deadline;) { await wait(200); first = await onSite(); }
        for (let step = 0; step < 6 && !first.state.editable; step++) {
          await focusAfter(() => display.key(keysyms.Tab), 250);
          // Past the last control, Tab reaches Chrome's own toolbar. Looking
          // is safe there; typing is what always confirms the site.
          first = await watch.target() ?? first;
        }
        if (!first.state.editable) {
          formSubmitted = true;
          return { ok: false, message: 'Tap the first field in the live browser, then try again or type there.', state: liveBrowser(first.origin) };
        }
        const password = pick('password');
        if (first.state.kind === 'password') {
          if (!password) return { ok: false, message: 'Enter your password first.', state: await formFrom(first) };
          await typeValue(password, true); await enter();
          return { ok: true, state: await settleAfterSubmit() };
        }
        if (first.state.kind === 'numeric' || first.code) {
          const code = pick('otp', 'text');
          if (!code) return { ok: false, message: 'Enter the verification code first.', state: await formFrom(first) };
          await typeValue(code, false, true); await enter();
          return { ok: true, state: await settleAfterSubmit() };
        }
        const user = pick('email', 'username', 'text');
        if (!user) return { ok: false, message: 'Enter your email or username first.', state: await formFrom(first) };
        // Handle both single-step (Username + Tab -> Password, e.g. GitHub) and
        // two-step (Email + Enter -> wait for Password, e.g. Google) sign-ins.
        await typeValue(user, false);
        if (password) {
          await focusAfter(() => display.key(keysyms.Tab));
          const next = await watch.target();
          if (next?.state.editable && next.state.kind === 'password') {
            await typeValue(password, true); await enter();
            return { ok: true, state: await settleAfterSubmit() };
          }
          // Not a password field on Tab: step back to the username field and submit Step 1.
          await focusAfter(() => display.key(keysyms.Tab, [keysyms.ShiftL]));
        }
        await enter();
        if (!password) return { ok: true, state: await settleAfterSubmit() };
        formSubmitted = true;
        for (const deadline = Date.now() + 3500; Date.now() < deadline;) {
          // The next page may still be loading. Another site ends it at once.
          const next = await watch.target();
          if (closing || managed) refuse('The browser is no longer open for sign-in.');
          if (next?.origin && next.origin !== expectedOrigin) refuse(changed);
          if (next?.state.editable && next.state.kind === 'password') { await typeValue(password, true); await enter(); break; }
          await wait(250);
        }
        return { ok: true, state: await settleAfterSubmit() };
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        return { ok: false, message: error.message, state: closing || managed ? liveBrowser() : await formFrom(await settledTarget(watch, 2)) };
      }
    },
    async fillField(value: string, secret: boolean, expectedOrigin: string) {
      if (managed?.fillField) return managed.fillField(value, secret, expectedOrigin);
      const display = signIn();
      if (!focus) return { ok: false, message: 'Keep Safe cannot tell which website this is here, so it does not fill saved logins. Type it instead.' };
      await release();
      try {
        await typist(display, focus, expectedOrigin).typeValue(value, secret);
        return { ok: true };
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        return { ok: false, message: error.message };
      }
    },
    async navigate(direction: NavigationDirection) {
      if (managed) {
        if (!managed.navigate) throw new Error('Navigation is unavailable.');
        return managed.navigate(direction);
      }
      const display = signIn();
      await release();
      // Chrome's own shortcuts, pressed on the private display's keyboard, so
      // the browser goes back exactly as it would for a person at the computer.
      // Chrome asks before sending a form again, in a dialog the owner sees.
      const shortcut: Record<NavigationDirection, [number, number[]]> = {
        back: [keysyms.Left, [keysyms.AltL]], forward: [keysyms.Right, [keysyms.AltL]], reload: [keysyms.F5, []],
      };
      await display.key(...shortcut[direction]);
      // The next image shows the result; a page that does not move keeps the last one.
      await nextImage(1500).catch(() => {});
    },
    async prepareHandoff() {
      if (managed) return managed.prepareHandoff?.();
      signIn();
      await release();
      // Chrome writes its cookies and open pages to the profile as it closes.
      await stopSignIn();
      if (closing) throw new Error('This browser page is closed.');
      try {
        managed = await input.handoff({ env: display!.env, profile, size: { width, height, scale } });
        if (closing) throw new Error('This browser page is closed.');
        await managed.prepareHandoff?.();
        // The sign-in is over: nothing reports focus any more.
        await focus?.close(); focus = undefined;
      } catch (error) {
        // The owner gets the sign-in browser back, on the pages it had, to try again.
        const failed = managed; managed = undefined;
        await failed?.close().catch(() => {});
        if (!closing) await startSignIn(true).catch(() => close());
        throw error;
      }
    },
    async attend() {
      if (!unattended) return;
      unattended = false;
      const checked = managed;
      managed = undefined;
      await checked?.close();
      if (closing) throw new Error('This browser page is closed.');
      try {
        await watchFocus();
        loadingUntil = Date.now() + 15_000;
        await startSignIn(false);
        // Ended while it started: what started after that is ended here.
        if (closing) { await stopSignIn(); throw new Error('This browser page is closed.'); }
      } catch (error) { await close(); throw error; }
    },
    async saveProfile(targetDir, origin, expiresAtMs) {
      if (managed?.saveProfile) return managed.saveProfile(targetDir, origin, expiresAtMs);
    },
    close,
  };
  return session;
}
