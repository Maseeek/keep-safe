/** Public messages contain request metadata, never browser cookies or credentials. */
export type RequestStatus = 'pending' | 'approved' | 'active' | 'completed' | 'denied' | 'expired';

export interface LoginRequest {
  id: string;
  agent: string;
  title: string;
  url: string;
  origin: string;
  reason: string;
  /** What the sign-in will ask for, as the agent described it: names such as
   * "Email", "Password" or "2FA code". Never values. */
  fields?: string[];
  /** Present when an unexpired saved site profile exists for this request's origin. */
  savedSession?: { profileId: string; expiresAt: string; autoApproved?: boolean };
  status: RequestStatus;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
}

export interface CreateRequestInput {
  agent: string;
  title: string;
  url: string;
  reason?: string;
  /** Up to six field names, 40 characters each. Names only, never values. */
  fields?: string[];
  cdpUrl?: string;
  ttlSeconds?: number;
}

export interface BridgeInfo {
  name: string;
  version: string;
  browserAvailable: boolean;
  pushEnabled: boolean;
  pushManagementAvailable?: boolean;
  vapidPublicKey?: string;
  historyRetentionHours?: number;
  pageControlsAvailable?: boolean;
  navigationAvailable?: boolean;
  /** One-time pairing codes replace owner-token links for phone setup. */
  pairingCodesAvailable?: boolean;
  /** The browser view can match the phone and report typing targets. */
  liveViewAvailable?: boolean;
  /** Frames can arrive as binary messages, pushed as the page changes. */
  streamAvailable?: boolean;
  /** The bridge paces a stream by the phone's `frame-ack` messages, so a slow
   * link or a busy phone holds frames back instead of queuing them in a tunnel. */
  frameAcks?: boolean;
  /** Settled still frames can be sent as WebP when the phone asks with `watch.webp`. */
  webpAvailable?: boolean;
  /** Moving frames can be sent as hardware-decodable H.264 video when the phone asks with `watch.h264`. */
  h264Available?: boolean;
  /** The owner can see and switch between the windows a sign-in opened. */
  tabsAvailable?: boolean;
  /** The owner can copy text they selected on the page to their own device. */
  selectionAvailable?: boolean;
  /** The bridge can detect login/2FA steps and fill them with trusted input. */
  formFillAvailable?: boolean;
  /** The bridge checks the site before it fills a saved login in the live view. */
  checkedFillAvailable?: boolean;
  /** The owner can decline a request with a note that tells the agent what to do instead. */
  declineNotesAvailable?: boolean;
  /** Since 0.15.3: a paired phone signs each request (`KeepSafe-Proof`) and
   * opens its socket with a proof, instead of sending its device key. */
  requestProofsAvailable?: boolean;
  /** The bridge supports opt-in persistent per-site browser profiles (zero passwords stored). */
  siteProfilesAvailable?: boolean;
  /** The bridge supports WebRTC signaling/DataChannel transport with WebSocket fallback. */
  webrtcAvailable?: boolean;
  /** The bridge's pinned P-256 ECDH public key for WebSocket end-to-end encryption. */
  e2eePublicKey?: string;
  /** Shown to the owner so several computers are easy to tell apart. */
  computerName?: string;
  deviceLifetimeDays?: number;
}

export type FormStage = 'credentials' | 'otp' | 'challenge' | 'signed-in' | 'browser';
export type FormFieldKind = 'email' | 'username' | 'password' | 'otp' | 'text';
export type SsoProvider = 'google' | 'github' | 'apple';

export interface FormField {
  kind: FormFieldKind;
  label: string;
  required?: boolean;
}

export interface FormSsoOption {
  provider: SsoProvider;
  /** Short visible button label from the page, bounded and value-free. */
  label: string;
}

/** Value-free description of the login step currently visible in the browser. */
export interface FormState {
  stage: FormStage;
  /** Exact web origin (scheme + host + port), or empty while the bridge cannot tell. */
  origin: string;
  /** Fillable fields visible on this step (never includes values). */
  fields: FormField[];
  /** Visible social sign-in buttons detected on this step (Google, GitHub, Apple), only when actually present. */
  providers?: FormSsoOption[];
  /** Generic guidance for the current step (never raw page secrets). */
  hint?: string;
  /** False while the site is not known yet: nothing can be submitted. */
  canSubmit?: boolean;
}

export interface FormSubmitValue {
  kind: FormFieldKind;
  value: string;
}

/** The phone's usable screen area in CSS pixels. The bridge clamps every value. */
export interface ViewportRequest {
  width: number;
  height: number;
  scale?: number;
  touch?: boolean;
}

/** What the last tap or key left focused. Never includes a field value. */
export type EditableKind = 'text' | 'password' | 'email' | 'numeric' | 'tel' | 'url' | 'search';

export interface PairingCode {
  /** Eight characters, shown grouped as XXXX-XXXX. Single use. */
  code: string;
  expiresAt: string;
  /** What the phone opens or scans. Carries the code and this computer's address, never a key. */
  link?: string;
}

export type PairingState = 'waiting' | 'claimed' | 'expired';

export type NavigationDirection = 'back' | 'forward' | 'reload';

export interface PageControl {
  id: string;
  role: 'textbox' | 'button' | 'checkbox' | 'radio' | 'combobox' | 'link';
  name: string;
  protected: boolean;
  disabled: boolean;
  checked?: boolean;
  /** Present for a control inside an embedded HTTP(S) page; no path or query. */
  frameOrigin?: string;
  embedded?: boolean;
}

export interface PageControlsSnapshot {
  snapshotId: string;
  origin: string;
  controls: PageControl[];
  truncated: boolean;
}

export interface HistoryCleanupResult {
  removed: number;
  protected: number;
  requests: LoginRequest[];
}

export interface PairedDevice {
  id: string;
  name: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
  current?: boolean;
  /** Pinned P-256 ECDH public key for WebSocket E2EE when paired with an E2EE-capable client. */
  e2eePublicKey?: string;
}

/** Opt-in persistent browser profile scoped to one website origin (cookies/session only, never passwords). */
export interface SiteProfile {
  id: string;
  origin: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string;
  autoApprove: boolean;
  highRisk: boolean;
}

export interface DevicePairResult {
  device: PairedDevice;
  /** Returned once; only the digest is retained by the bridge. */
  token: string;
}

/** One finger on the page. The website decides what a drag means, as it would
 * in a phone browser. `tap` marks a release the phone saw as a plain tap. */
export type TouchMessage = {
  type: 'touch'; phase: 'start' | 'move' | 'end' | 'cancel'; x: number; y: number; tap?: boolean;
  /** When the finger was there, in milliseconds on the phone's own clock. The
   * browser reads the finger's speed from these, so a flick keeps its
   * momentum even when the moves arrive bunched over a slow link. */
  t?: number;
};
/** A mouse or pen: hover, press, drag and release with the main button. */
export type MouseMessage = { type: 'mouse'; phase: 'down' | 'move' | 'up' | 'cancel'; x: number; y: number; tap?: boolean };

/** One window of the browser session. No path, query or page content. */
export interface BrowserTab {
  id: string;
  /** The page's own title, shortened. */
  title: string;
  /** Scheme and host only. Empty for a page that has no web address yet. */
  origin: string;
  active: boolean;
}

/** What every frame says about itself. Binary frames carry it as a header. */
export interface FrameHeader {
  type: 'frame';
  requestId: string;
  width: number;
  height: number;
  url: string;
  frameEpoch?: string;
  navigationAvailable?: boolean;
  /** This browser accepts `touch` and `mouse` messages. */
  gestures?: boolean;
  /** The image shows the browser's own address bar, which is the place to
   * check the address. `url` then stays the address the session started on. */
  addressInView?: boolean;
  /** Present when the phone asked for acknowledgements. Count up per stream. */
  seq?: number;
  /** Payload format when not JPEG. Omitted for JPEG so older phones and frames stay minimal. */
  mime?: 'image/jpeg' | 'image/webp' | 'video/h264';
  /** For `video/h264`: true on IDR keyframes, omitted on delta P-frames. */
  key?: boolean;
  /** For `video/h264` keyframes/config changes: base64 AVCDecoderConfigurationRecord (`avcC`). */
  avcC?: string;
  /** For `video/h264`: unpadded display pixel dimensions when different from CSS `width`/`height`. */
  codedWidth?: number;
  codedHeight?: number;
}

export type ClientMessage =
  | { type: 'auth'; token: string; e2ee?: { version: 1; publicKey: string; ephemeralPublicKey: string; nonce: string } }
  | { type: 'enc'; v: 1; seq: number; ct: string }
  | { type: 'watch'; requestId: string; viewport?: ViewportRequest; stream?: boolean; acks?: boolean; webp?: boolean; h264?: boolean }
  /** Every frame up to and including `seq` is on screen or was skipped for a newer one. */
  | { type: 'frame-ack'; seq: number }
  /** Asks the bridge for a fresh H.264 keyframe (or to fall back to JPEG when `fallback` is true) after a client decoder reset. */
  | { type: 'video-reset'; fallback?: boolean }
  | TouchMessage
  | MouseMessage
  | { type: 'tab'; tabId: string }
  | { type: 'close-tab'; tabId: string }
  | { type: 'copy-selection'; copyId: string }
  | { type: 'resize'; width: number; height: number; scale?: number }
  | { type: 'unwatch' }
  | { type: 'inspect-controls'; inspectionId: string; includeFrames?: boolean }
  | { type: 'inspect-form' }
  | { type: 'form-submit'; submitId: string; values: FormSubmitValue[]; expectedOrigin?: string }
  | { type: 'form-sso'; submitId: string; provider: SsoProvider; expectedOrigin?: string }
  /** Fills a saved login's value into the focused field, on that site only. */
  | { type: 'fill'; fillId: string; value: string; secret: boolean; expectedOrigin: string }
  /** Declines a request and leaves its agent a note. Declining without one is the HTTP route. */
  | { type: 'decline'; requestId: string; declineId: string; note: string }
  | { type: 'focus'; snapshotId: string; controlId: string }
  | { type: 'navigate'; direction: NavigationDirection; navigationId: string }
  | { type: 'click'; x: number; y: number }
  | { type: 'scroll'; deltaX: number; deltaY: number; x?: number; y?: number }
  | { type: 'text'; text: string }
  | { type: 'key'; key: string }
  | { type: 'rtc-offer'; requestId: string; sdp: string }
  | { type: 'rtc-ice'; requestId: string; candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }
  | { type: 'rtc-close'; requestId: string };

export type ServerMessage =
  | { type: 'e2ee-ready'; version: 1; ephemeralPublicKey: string; nonce: string }
  | { type: 'enc'; v: 1; seq: number; ct: string }
  /** `now` is the computer's clock when sent (0.14.2 and later), so a phone whose clock differs can tell how long a request has. */
  | { type: 'ready'; info: BridgeInfo; requests: LoginRequest[]; now?: string }
  | { type: 'requests'; requests: LoginRequest[]; now?: string }
  | (FrameHeader & { data: string })
  | { type: 'navigated'; requestId: string; navigationId: string; frameEpoch: string; ok: boolean; message?: string }
  | { type: 'controls'; requestId: string; inspectionId: string; snapshot: PageControlsSnapshot }
  | { type: 'form-state'; requestId: string; state: FormState }
  | { type: 'form-result'; requestId: string; submitId: string; ok: boolean; message?: string; state: FormState }
  | { type: 'fill-result'; requestId: string; fillId: string; ok: boolean; message?: string }
  | { type: 'declined'; requestId: string; declineId: string; ok: boolean; message?: string }
  | { type: 'focused'; requestId: string; snapshotId: string; controlId: string }
  | { type: 'editable'; requestId: string; editable: boolean; kind?: EditableKind }
  | { type: 'tabs'; requestId: string; tabs: BrowserTab[] }
  /** Text the owner selected on the page and asked for. Never a field's value. */
  | { type: 'selection'; requestId: string; copyId: string; text: string }
  | { type: 'rtc-answer'; requestId: string; sdp: string }
  | { type: 'rtc-ice'; requestId: string; candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }
  | { type: 'rtc-unavailable'; requestId: string; reason: string }
  | { type: 'error'; message: string };

/** A binary frame is a four-byte big-endian header length, the JSON
 * `FrameHeader`, then the JPEG. Sent only to clients that asked with
 * `watch.stream`. */
export const FRAME_HEADER_LIMIT = 4096;

/** The longest note an owner can leave the agent when declining. */
export const DECLINE_NOTE_LIMIT = 500;

/** REST: Authorization: Bearer <ownerToken> or <agentToken>. Tokens are separate. */
export const API = {
  health: '/api/health',
  info: '/api/info',
  requests: '/api/requests',
  subscribe: '/api/push/subscribe',
  pushStatus: '/api/push/status',
  unsubscribe: '/api/push/unsubscribe',
  socket: '/ws',
  pairing: '/api/pairing',
  pair: '/api/pair',
  pairStatus: '/api/pair/status',
  profiles: '/api/profiles',
} as const;
