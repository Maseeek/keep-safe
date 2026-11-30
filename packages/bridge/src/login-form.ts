import type { ElementHandle, Frame, JSHandle, Page, Request } from 'playwright';
import { isSignInPage } from '../../shared/src/sign-in-pages';
import type { FormField, FormFieldKind, FormSsoOption, FormState, FormSubmitValue, SsoProvider } from '../../shared/src/protocol';

interface DetectedField extends FormField {
  index: number;
}

interface DetectedProvider extends FormSsoOption {
  index: number;
}

interface DetectedForm {
  fields: DetectedField[];
  providers: DetectedProvider[];
  hasSubmit: boolean;
  challenge: 'none' | 'push' | 'captcha';
}

const KNOWN_IDP_ORIGINS = new Set([
  'https://accounts.google.com',
  'https://github.com',
  'https://appleid.apple.com',
  'https://idmsa.apple.com',
]);

/**
 * Plain-JavaScript page scanner for login, social sign-in (Google/GitHub/Apple),
 * and 2FA form steps. Kept free of TypeScript/tsx helpers so CDP can evaluate it
 * cleanly even under strict CSP without unsafe-eval. Never reads input values or
 * exports raw page text.
 */
const inspectFormSource = String.raw`(() => {
  return (args) => {
    const deadline = args.deadline;
    let work = 0;
    const budget = () => ++work <= 30000 && Date.now() <= deadline;
    const norm = (value) => (value ?? '').slice(0, 240).replace(/[\u0000-\u0020\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    function parent(node) {
      if ((node instanceof Element || node instanceof Text) && node.assignedSlot) return node.assignedSlot;
      if (node instanceof ShadowRoot) return node.mode === 'open' ? node.host : null;
      return node.parentNode;
    }
    function hidden(element) {
      let current = element; let depth = 0;
      while (current && depth++ < 64) {
        if (!budget() || (current instanceof ShadowRoot && current.mode !== 'open')) return true;
        if (current instanceof Element) {
          if (current.matches('[hidden],[inert],[aria-hidden="true"]')) return true;
          const style = getComputedStyle(current);
          if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return true;
        }
        current = parent(current);
      }
      return false;
    }
    function visible(element) {
      if (!element.isConnected || hidden(element)) return false;
      const box = element.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && element.getClientRects().length > 0;
    }
    function disabled(element) {
      let current = element; let depth = 0;
      while (current && depth++ < 32) {
        if (current instanceof Element && current.matches(':disabled,[disabled],[aria-disabled="true"],[inert]')) return true;
        current = parent(current);
      }
      return false;
    }
    function inLandmark(element, selector) {
      let current = element; let depth = 0;
      while (current && depth++ < 32) {
        if (current instanceof Element && current.matches(selector)) return true;
        current = parent(current);
      }
      return false;
    }
    function labelOf(element) {
      const root = element.getRootNode();
      const ids = (element.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean).slice(0, 4);
      if (ids.length && (root instanceof Document || (root instanceof ShadowRoot && root.mode === 'open'))) {
        const joined = norm(ids.map(id => {
          const node = root.getElementById(id);
          return node && !hidden(node) ? (node.textContent || '') : '';
        }).join(' '));
        if (joined) return joined;
      }
      const aria = norm(element.getAttribute('aria-label'));
      if (aria) return aria;
      if ('labels' in element && element.labels && element.labels.length) {
        const parts = [];
        for (let i = 0; i < Math.min(element.labels.length, 4); i++) {
          const lbl = element.labels[i];
          if (!hidden(lbl)) parts.push(lbl.textContent || '');
        }
        const joined = norm(parts.join(' '));
        if (joined) return joined;
      }
      return norm(element.getAttribute('placeholder')) || norm(element.getAttribute('title')) || '';
    }
    const otpPattern = /(one[- ]?time|2fa|two[- ]?factor|totp|\botp\b|authenticator|verification code|security code|passcode|6[- ]?digit|confirmation code|\bcode\b|\bpin\b)/i;
    const emailPattern = /e-?mail/i;
    // "Username or email address" takes either, so it is not an email box.
    const eitherPattern = /\b(user\s*(name|id)|phone|mobile|member|handle)\b/i;
    const userPattern = /(user(name)?|login|account|identifier|handle|phone|mobile|member)/i;
    const submitPattern = /^(sign in|log in|login|next|continue|verify|submit|confirm|unlock|go)$/i;

    const ssoReject = /\b(privacy|terms|policy|app\s*store|play\s*store|download|source|repo|repository|star|docs|documentation|status|blog|careers|pay|support|help|follow|community|license)\b/i;
    const ssoSpecs = [
      {
        provider: 'google',
        fallback: 'Continue with Google',
        explicit: /(?:\b(?:sign\s*in|log\s*in|login|continue|sign\s*up|auth(?:enticate)?|connect|use)\s+(?:with|via|using)\s+google\b|^google\s+(?:sign\s*in|log\s*in|login|sso)$)/i,
        href: /(?:accounts\.google\.com\/(?:o\/oauth2|gsi\/)|\/(?:o?auth2?|sso|login|signin|sign-in|connect)\/[^?#]*google\b|[?&](?:provider|connection|idp)=google\b)/i,
        bare: /^(?:google(?:\s*(?:logo|icon))?\s*){1,2}$/i,
        metaName: /\bgoogle\b/i,
      },
      {
        provider: 'github',
        fallback: 'Continue with GitHub',
        explicit: /(?:\b(?:sign\s*in|log\s*in|login|continue|sign\s*up|auth(?:enticate)?|connect|use)\s+(?:with|via|using)\s+github\b|^github\s+(?:sign\s*in|log\s*in|login|sso)$)/i,
        href: /(?:github\.com\/login\/oauth|\/(?:o?auth2?|sso|login|signin|sign-in|connect)\/[^?#]*github\b|[?&](?:provider|connection|idp)=github\b)/i,
        bare: /^(?:github(?:\s*(?:logo|icon))?\s*){1,2}$/i,
        metaName: /\bgithub\b/i,
      },
      {
        provider: 'apple',
        fallback: 'Sign in with Apple',
        explicit: /(?:\b(?:sign\s*in|log\s*in|login|continue|sign\s*up|auth(?:enticate)?|connect|use)\s+(?:with|via|using)\s+apple(?:\s+(?:id|account))?\b|^apple(?:\s+(?:id|account))?\s+(?:sign\s*in|log\s*in|login|sso)$)/i,
        href: /(?:appleid\.apple\.com\/auth\/authorize|\/(?:o?auth2?|sso|login|signin|sign-in|connect)\/[^?#]*apple\b|[?&](?:provider|connection|idp)=apple\b)/i,
        bare: /^(?:apple(?:\s+(?:id|account))?(?:\s*(?:logo|icon))?\s*){1,2}$/i,
        metaName: /\bapple(?:id)?\b/i,
      },
    ];
    const authMetaPattern = /(oauth|sso|signin|sign-in|sign_in|login|log-in|social|provider|idp|appleid)/i;

    const currentOrigin = (() => {
      try { return new URL(location.href).origin; } catch { return ''; }
    })();
    const ownProvider = currentOrigin === 'https://accounts.google.com' ? 'google'
      : currentOrigin === 'https://github.com' ? 'github'
      : (currentOrigin === 'https://appleid.apple.com' || currentOrigin === 'https://idmsa.apple.com') ? 'apple'
      : null;

    const rawInputs = [];
    const submitButtons = [];
    const ssoCandidates = [];
    const stack = [{ next: document.documentElement, depth: 0, shadows: 0 }];
    let visited = 0;
    while (stack.length && visited < 4000 && budget()) {
      const frame = stack[stack.length - 1];
      const node = frame.next;
      if (!node) { stack.pop(); continue; }
      frame.next = node.nextSibling;
      visited++;
      if (!(node instanceof Element)) continue;

      const role = (node.getAttribute('role') || '').toLowerCase();
      if (node instanceof HTMLInputElement) {
        const type = (node.type || 'text').toLowerCase();
        if (['text', 'email', 'password', 'tel', 'number'].includes(type) && !node.readOnly && visible(node) && !disabled(node)) {
          rawInputs.push({ el: node, type, ac: (node.getAttribute('autocomplete') || '').toLowerCase(), im: (node.getAttribute('inputmode') || '').toLowerCase(), name: (node.name || '').toLowerCase(), id: (node.id || '').toLowerCase(), maxLength: node.maxLength, label: labelOf(node), required: node.required });
        } else if (['submit', 'button'].includes(type) && visible(node) && !disabled(node)) {
          const text = norm(node.value || node.getAttribute('aria-label'));
          if (type === 'submit' || submitPattern.test(text)) submitButtons.push({ el: node, primary: type === 'submit' || submitPattern.test(text) });
          ssoCandidates.push({ el: node, kind: 'button', text, aria: norm(node.getAttribute('aria-label') || node.getAttribute('title')), href: '' });
        }
      } else if ((node instanceof HTMLButtonElement || role === 'button') && visible(node) && !disabled(node)) {
        const type = node instanceof HTMLButtonElement ? (node.getAttribute('type') || 'submit').toLowerCase() : 'button';
        const text = norm(node.textContent || node.getAttribute('aria-label'));
        if (type === 'submit' || submitPattern.test(text)) submitButtons.push({ el: node, primary: (type === 'submit' && submitPattern.test(text)) || submitPattern.test(text) });
        ssoCandidates.push({ el: node, kind: 'button', text, aria: norm(node.getAttribute('aria-label') || node.getAttribute('title')), href: '' });
      } else if ((node instanceof HTMLAnchorElement || role === 'link') && visible(node) && !disabled(node)) {
        const href = node instanceof HTMLAnchorElement ? (node.getAttribute('href') || '') : '';
        const text = norm(node.textContent || node.getAttribute('aria-label') || node.getAttribute('title'));
        ssoCandidates.push({ el: node, kind: 'link', text, aria: norm(node.getAttribute('aria-label') || node.getAttribute('title')), href });
      } else if (node instanceof HTMLIFrameElement && visible(node)) {
        const src = node.getAttribute('src') || '';
        if (/^https:\/\/accounts\.google\.com\/gsi\/button\b/i.test(src)) {
          ssoCandidates.push({ el: node, kind: 'gsi-iframe', text: 'Continue with Google', aria: norm(node.getAttribute('title') || 'Sign in with Google'), href: src });
        }
      } else if ((node.id === 'appleid-signin' || node.hasAttribute('data-apple-signin')) && visible(node) && !disabled(node)) {
        const text = norm(node.textContent || node.getAttribute('aria-label') || 'Sign in with Apple');
        ssoCandidates.push({ el: node, kind: 'button', text, aria: norm(node.getAttribute('aria-label') || ''), href: '' });
      }

      const shadow = node.shadowRoot;
      if (frame.depth < 48) {
        if (node.firstChild) stack.push({ next: node.firstChild, depth: frame.depth + 1, shadows: frame.shadows });
        if (shadow?.mode === 'open' && frame.shadows < 16 && shadow.firstChild) stack.push({ next: shadow.firstChild, depth: frame.depth + 1, shadows: frame.shadows + 1 });
      }
    }

    // The boxes of one sign-in. A site's search box in the header and a
    // newsletter's in the footer are other forms, and typing a username into
    // one would send it there.
    const search = (item) => item.type !== 'password' && (
      /^(q|s|query|search|keywords?)$/.test(item.name) || /^(q|query|search)$/.test(item.id) ||
      /\bsearch\b/i.test(item.label) || (item.el.getAttribute('role') || '').toLowerCase() === 'searchbox' ||
      inLandmark(item.el, 'search,[role="search"]'));
    const candidates = rawInputs.filter(item => !search(item));
    const password = candidates.find(item => item.type === 'password');
    let inputs = candidates;
    if (password) {
      const beside = candidates.filter(item => item.el.form === password.el.form);
      // Web components keep a username box outside the password's form.
      inputs = beside.some(item => item.type !== 'password') ? beside
        : candidates.filter(item => item.el.form === password.el.form || !item.el.form);
    }
    const hasPassword = !!password;
    const fields = [];
    const elements = [];
    const seenKinds = new Set();

    for (const item of inputs) {
      const clue = [item.label, item.name, item.id, item.ac].join(' ');
      let kind = null;
      if (item.type === 'password') {
        kind = 'password';
      } else if (item.ac.includes('one-time-code') || ((item.im === 'numeric' || item.type === 'number' || (item.maxLength >= 4 && item.maxLength <= 8)) && otpPattern.test(clue)) || otpPattern.test(item.label)) {
        kind = 'otp';
      } else if (item.type === 'email' || (!eitherPattern.test(item.label) && (item.ac.includes('email') || emailPattern.test(clue)))) {
        kind = 'email';
      } else if (item.ac.includes('username') || userPattern.test(clue) || (hasPassword && (item.type === 'text' || item.type === 'tel'))) {
        kind = 'username';
      }
      if (!kind || seenKinds.has(kind)) continue;
      seenKinds.add(kind);
      const fallback = kind === 'email' ? 'Email' : kind === 'username' ? 'Username' : kind === 'password' ? 'Password' : 'Verification code';
      fields.push({ kind, label: item.label || fallback, required: item.required, index: elements.length });
      elements.push(item.el);
      if (fields.length >= 4) break;
    }

    // Choose the best submit button: prefer one inside the same form as the first input.
    const primaryForm = elements[0]?.form || null;
    let submitEl = null;
    if (primaryForm) {
      submitEl = submitButtons.find(b => b.el.form === primaryForm && b.primary)?.el
        || submitButtons.find(b => b.el.form === primaryForm)?.el
        || null;
    }
    if (!submitEl) submitEl = submitButtons.find(b => b.primary)?.el || submitButtons[0]?.el || null;

    // Require an actual <form>, a submit action, or an OTP box so pages with
    // standalone unsubmittable inputs stay in the live browser.
    const inForm = elements.some(el => el instanceof HTMLInputElement && !!el.form);
    const hasOtp = fields.some(f => f.kind === 'otp');
    const usable = fields.length > 0 && (inForm || !!submitEl || hasOtp);
    const effectiveFields = usable ? fields : [];
    const effectiveElements = usable ? elements : [];

    // Match visible Google, GitHub, and Apple sign-in buttons only when genuinely present.
    const bestProvider = new Map();
    if (!hasOtp) {
      for (const item of ssoCandidates) {
        const el = item.el;
        const inFooter = inLandmark(el, 'footer');
        if (inFooter) continue;
        const inNav = inLandmark(el, 'nav');
        const combinedText = [item.text, item.aria].filter(Boolean).join(' ');
        if (combinedText && ssoReject.test(combinedText)) continue;

        if (item.kind === 'gsi-iframe') {
          if (ownProvider !== 'google') {
            const existing = bestProvider.get('google');
            if (!existing || existing.score < 3) bestProvider.set('google', { provider: 'google', label: 'Continue with Google', el, score: 3 });
          }
          continue;
        }

        const meta = [
          el.id || '',
          el.getAttribute('name') || '',
          el.getAttribute('data-provider') || '',
          el.getAttribute('data-oauth') || '',
          el.getAttribute('data-testid') || '',
          el.getAttribute('data-action') || '',
        ].join(' ').toLowerCase();
        const labelCandidate = item.text || item.aria;

        for (const spec of ssoSpecs) {
          if (spec.provider === ownProvider) continue;
          let score = 0;
          if (spec.explicit.test(item.text) || spec.explicit.test(item.aria)) {
            score = 4;
          } else if (item.href && spec.href.test(item.href)) {
            score = 3;
          } else if (!inNav && authMetaPattern.test(meta) && spec.metaName.test(meta)) {
            score = 3;
          } else if (!inNav && item.kind === 'button' && effectiveFields.length > 0 && (spec.bare.test(item.text) || spec.bare.test(item.aria))) {
            score = 2;
          }
          if (score > 0) {
            const existing = bestProvider.get(spec.provider);
            if (!existing || score > existing.score) {
              const cleanLabel = labelCandidate && labelCandidate.length <= 48 ? labelCandidate : spec.fallback;
              bestProvider.set(spec.provider, { provider: spec.provider, label: cleanLabel, el, score });
            }
            break;
          }
        }
      }
    }

    const providers = [];
    const providerElements = [];
    for (const provider of ['google', 'github', 'apple']) {
      const hit = bestProvider.get(provider);
      if (!hit) continue;
      providers.push({ provider: hit.provider, label: hit.label, index: providerElements.length });
      providerElements.push(hit.el);
    }

    // Detect 2FA push approval or CAPTCHA hints without ever exporting raw page text.
    let challenge = 'none';
    if (effectiveFields.length === 0 && providers.length === 0) {
      const sample = (document.body?.innerText || '').slice(0, 4000);
      if (/(captcha|i['’]m not a robot|verify you are human|complete the puzzle)/i.test(sample)) challenge = 'captcha';
      else if (/(check your phone|approve (the )?sign[- ]?in|tap yes|authenticator app|verify it['’]s you|confirm on your device|security key|passkey|push notification|number matching)/i.test(sample)) challenge = 'push';
    }

    return { fields: effectiveFields, elements: effectiveElements, providers, providerElements, submitEl, hasSubmit: !!submitEl, challenge };
  };
})()`;

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

function originOf(url: string): string {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : '';
  } catch {
    return '';
  }
}

function pathOf(url: string): string {
  try { return new URL(url).pathname; } catch { return ''; }
}

/** A page's own words are never shown in the phone's form, where they would
 * read as Keep Safe's. Only plain names of what a sign-in asks for are kept. */
const plainName = /^(?:e-?mail|user ?name|user ?id|login(?: id)?|phone|mobile|account|customer|member(?:ship)?|student|employee)(?: (?:address|number|name|id|id number))?$/i;
export function plainLabel(kind: FormFieldKind, label: string): string {
  if (kind === 'password') return 'Password';
  if (kind === 'otp') return 'Verification code';
  const text = label.replace(/[:*]+\s*$/, '').trim();
  const parts = text.split(/\s*(?:,|\/|\bor\b)\s*/i).filter(Boolean);
  if (text.length <= 40 && parts.length > 0 && parts.length <= 3 && parts.every(part => plainName.test(part))) return text;
  return kind === 'email' ? 'Email' : 'Username';
}

/** In the page: whether an element is what the keyboard types into, on the
 * expected site. A frame of another site, another field or a page that left
 * all answer no. */
const holdsFocus = (element: Element, args: { origin: string; secret: boolean }) => {
  if (!(element instanceof HTMLInputElement) || !element.isConnected || element.disabled || element.readOnly) return false;
  if (location.origin !== args.origin || (args.secret && element.type !== 'password') || !document.hasFocus()) return false;
  let active: Element | null = document.activeElement;
  for (let depth = 0; active?.shadowRoot?.activeElement && depth < 24; depth++) active = active.shadowRoot.activeElement;
  return active === element;
};

/** In the page: the same question for a verification code. Many sites draw one
 * box per character and move the focus along as each is typed, so the focus may
 * also be in another such box beside this one: same site, same form, same kind. */
const holdsCodeFocus = (element: Element, args: { origin: string }) => {
  if (!(element instanceof HTMLInputElement) || !element.isConnected || location.origin !== args.origin || !document.hasFocus()) return false;
  let active: Element | null = document.activeElement;
  for (let depth = 0; active?.shadowRoot?.activeElement && depth < 24; depth++) active = active.shadowRoot.activeElement;
  if (!(active instanceof HTMLInputElement) || active.disabled || active.readOnly) return false;
  if (active === element) return true;
  if (active.type !== element.type || active.form !== element.form || active.getRootNode() !== element.getRootNode()) return false;
  // No function inside this one: tsx would name it with a helper that the page does not have.
  for (const box of [element, active]) if (box.maxLength !== 1 && !(box.maxLength < 0 && box.getBoundingClientRect().width <= 80)) return false;
  return true;
};

/** In the page: the middle of an element, if a press there would reach it. */
const pressPoint = (element: Element, args: { origin: string }) => {
  if (!element.isConnected || location.origin !== args.origin) return null;
  element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' as ScrollBehavior });
  const box = element.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  const x = box.left + box.width / 2; const y = box.top + box.height / 2;
  let hit = document.elementFromPoint(x, y);
  for (let depth = 0; hit?.shadowRoot && hit !== element && depth < 24; depth++) {
    const inner: Element | null = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  // Up from what was hit, through shadow roots and slots, to the element or its own label.
  const label = hit?.closest('label');
  if (label && (label as HTMLLabelElement).control === element) return { x, y };
  for (let node: Node | null = hit; node; node = node instanceof ShadowRoot ? node.host : (node as Element).assignedSlot ?? node.parentNode) if (node === element) return { x, y };
  return null;
};

/** In the page: where the middle of a frame is, if nothing covers that point of it. */
const framePoint = (frame: Element, args: { x: number; y: number }) => {
  const box = frame.getBoundingClientRect();
  const x = box.left + (frame as HTMLElement).clientLeft + args.x; const y = box.top + (frame as HTMLElement).clientTop + args.y;
  let hit = document.elementFromPoint(x, y);
  for (let depth = 0; hit?.shadowRoot && hit !== frame && depth < 24; depth++) {
    const inner: Element | null = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit === frame ? { x, y } : null;
};

/** Where to press an element so that nothing else is pressed, in every frame
 * from its own up to the page. Nothing when it is covered or gone. */
async function findPressPoint(element: ElementHandle<Element>, expectedOrigin: string): Promise<{ x: number; y: number } | null> {
  try {
    await element.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
    let frame = await element.ownerFrame();
    if (!frame || originOf(frame.url()) !== expectedOrigin) return null;
    let point: { x: number; y: number } | null = await element.evaluate(pressPoint, { origin: expectedOrigin });
    while (point && frame?.parentFrame()) {
      const holder = await frame.frameElement();
      try { point = await holder.evaluate(framePoint, point); } finally { await holder.dispose(); }
      frame = frame.parentFrame();
    }
    return point;
  } catch { return null; }
}

/** Whether the keyboard types into this element, on that site, now. */
async function keyboardOn(element: ElementHandle<Element>, expectedOrigin: string, secret: boolean, code = false): Promise<boolean> {
  try {
    const frame = await element.ownerFrame();
    if (!frame || originOf(frame.url()) !== expectedOrigin || !isSignInPage(frame.url())) return false;
    return code ? await element.evaluate(holdsCodeFocus, { origin: expectedOrigin }) : await element.evaluate(holdsFocus, { origin: expectedOrigin, secret });
  } catch { return false; } // The page or the element went away.
}

/** Human-like typing cadence with slight jitter, bounded so even long secrets finish quickly.
 * `holds` is asked before every character: a page can leave for another site,
 * or move the focus into another site's frame, while a value is being typed.
 * A page may send a `code` by itself once it is whole, so leaving after the last
 * character is not a reason to stop. */
export async function humanTypeCdp(page: Page, value: string, holds: () => Promise<boolean>, code = false): Promise<boolean> {
  const chars = [...value];
  // Cap total typing time near ~450ms for very long passwords while keeping per-key jitter.
  const maxPerChar = chars.length > 0 ? Math.min(28, Math.max(4, Math.floor(450 / chars.length))) : 15;
  const minPerChar = Math.max(2, Math.floor(maxPerChar * 0.45)) + (code ? 40 : 0);
  for (const char of chars) {
    if (char === '\n' || char === '\r') continue;
    if (!await holds()) return false;
    if ([...char].length === 1 && char.codePointAt(0)! >= 0x20 && char.codePointAt(0)! <= 0x7e) {
      await page.keyboard.type(char);
    } else {
      await page.keyboard.insertText(char);
    }
    // Boxes that move on by themselves need a moment before the next character.
    const jitter = minPerChar + Math.floor(Math.random() * Math.max(1, maxPerChar - minPerChar + 1));
    await sleep(jitter);
  }
  return code || holds();
}

interface ScanResult {
  origin: string;
  url: string;
  detected: DetectedForm;
  elements: ElementHandle<Element>[];
  providerElements: ElementHandle<Element>[];
  submitEl: ElementHandle<Element> | null;
  dispose(): Promise<void>;
}

async function scanFrame(frame: Frame, deadline: number): Promise<ScanResult | null> {
  const url = frame.url();
  const origin = originOf(url);
  if (!origin || frame.isDetached()) return null;
  const handles: JSHandle[] = [];
  let retained: ElementHandle<Element>[] = [];
  let retainedProviders: ElementHandle<Element>[] = [];
  let submitEl: ElementHandle<Element> | null = null;
  let kept = false;
  try {
    const runner = await frame.evaluateHandle(inspectFormSource); handles.push(runner);
    const result = await runner.evaluateHandle((run: (a: { deadline: number }) => unknown, args) => run(args), { deadline }); handles.push(result);
    const fieldsHandle = await result.getProperty('fields'); handles.push(fieldsHandle);
    const fields = await fieldsHandle.jsonValue() as DetectedField[];
    const providersHandle = await result.getProperty('providers'); handles.push(providersHandle);
    const providers = await providersHandle.jsonValue() as DetectedProvider[];
    const hasSubmitHandle = await result.getProperty('hasSubmit'); handles.push(hasSubmitHandle);
    const hasSubmit = await hasSubmitHandle.jsonValue() as boolean;
    const challengeHandle = await result.getProperty('challenge'); handles.push(challengeHandle);
    const challenge = await challengeHandle.jsonValue() as DetectedForm['challenge'];

    const elementsHandle = await result.getProperty('elements'); handles.push(elementsHandle);
    const props = await elementsHandle.getProperties();
    const elements: ElementHandle<Element>[] = [];
    for (let i = 0; i < fields.length; i++) {
      const el = props.get(String(i))?.asElement() as ElementHandle<Element> | null | undefined;
      if (el) elements.push(el);
    }
    for (const handle of props.values()) if (!elements.includes(handle as ElementHandle<Element>)) handles.push(handle);

    const providerElementsHandle = await result.getProperty('providerElements'); handles.push(providerElementsHandle);
    const providerProps = await providerElementsHandle.getProperties();
    const providerElements: ElementHandle<Element>[] = [];
    for (let i = 0; i < providers.length; i++) {
      const el = providerProps.get(String(i))?.asElement() as ElementHandle<Element> | null | undefined;
      if (el) providerElements.push(el);
    }
    for (const handle of providerProps.values()) if (!providerElements.includes(handle as ElementHandle<Element>)) handles.push(handle);

    const submitHandle = await result.getProperty('submitEl');
    submitEl = submitHandle.asElement() as ElementHandle<Element> | null;
    if (!submitEl) handles.push(submitHandle);
    retained = elements;
    retainedProviders = providerElements;
    kept = true;
    return {
      origin,
      url,
      detected: { fields, providers, hasSubmit, challenge },
      elements,
      providerElements,
      submitEl,
      async dispose() {
        await Promise.allSettled([
          ...retained.map(el => el.dispose()),
          ...retainedProviders.map(el => el.dispose()),
          ...(submitEl ? [submitEl.dispose()] : []),
        ]);
      },
    };
  } catch {
    return null;
  } finally {
    await Promise.allSettled([
      ...handles.map(h => h.dispose()),
      ...(!kept ? [...retained.map(el => el.dispose()), ...retainedProviders.map(el => el.dispose()), ...(submitEl ? [submitEl.dispose()] : [])] : []),
    ]);
  }
}

export interface LoginFormController {
  inspect(): Promise<FormState>;
  submit(values: FormSubmitValue[], expectedOrigin?: string): Promise<{ ok: boolean; message?: string; state: FormState }>;
  clickSso(provider: SsoProvider, expectedOrigin?: string): Promise<{ ok: boolean; message?: string; state: FormState }>;
  fill(value: string, secret: boolean, expectedOrigin: string): Promise<{ ok: boolean; message?: string }>;
}

const stoppedTyping = 'The page moved the cursor or changed while typing, so typing stopped. Check the live browser before trying again.';
/** The focused element of the page itself. A frame that has the focus is answered as that frame. */
const focusedElementSource = String.raw`(() => {
  let element = document.activeElement;
  for (let depth = 0; element && element.shadowRoot && element.shadowRoot.activeElement && depth < 24; depth++) element = element.shadowRoot.activeElement;
  return element;
})()`;

/**
 * Tracks login form stages (including Google, GitHub, and Apple SSO buttons) and
 * performs trusted, human-like form filling on a CDP-controlled browser page
 * without ever exposing values to the agent.
 */
export function createLoginFormController(activePage: () => Page, initialUrl: string): LoginFormController {
  const initialOrigin = originOf(initialUrl);
  const initialPath = pathOf(initialUrl);
  let sawLoginForm = false;
  let submittedOnce = false;
  let ssoTargetOrigin: string | null = null;
  let sawExternalIdp = false;

  const isExternalIdp = (origin: string): boolean => {
    if (!origin || origin === initialOrigin) return false;
    return KNOWN_IDP_ORIGINS.has(origin) || (ssoTargetOrigin !== null && origin === ssoTargetOrigin);
  };

  const toFormState = (scan: ScanResult | null, fallbackUrl: string): FormState => {
    const url = scan?.url ?? fallbackUrl;
    const origin = scan?.origin ?? originOf(fallbackUrl);
    if (!scan || !origin) return { stage: 'browser', origin, fields: [] };
    // A provider's other pages, such as one that lets a device in, are the owner's to look at.
    if (!isSignInPage(url)) return { stage: 'browser', origin, fields: [] };
    const { fields, providers, challenge } = scan.detected;
    const providerList: FormSsoOption[] | undefined = providers.length
      ? providers.map(({ provider, label }) => ({ provider, label }))
      : undefined;

    if (fields.some(f => f.kind === 'otp')) {
      sawLoginForm = true;
      const otpFields = fields.filter(f => f.kind === 'otp').map(({ kind, label, required }) => ({ kind, label: plainLabel(kind, label), ...(required ? { required } : {}) }));
      return { stage: 'otp', origin, fields: otpFields, hint: 'Enter the verification code sent to you.', canSubmit: true };
    }
    if (fields.length > 0 || (providerList && providerList.length > 0)) {
      sawLoginForm = true;
      return {
        stage: 'credentials',
        origin,
        fields: fields.map(({ kind, label, required }) => ({ kind, label: plainLabel(kind, label), ...(required ? { required } : {}) })),
        ...(providerList ? { providers: providerList } : {}),
        canSubmit: fields.length > 0,
      };
    }
    if (challenge === 'push') {
      return { stage: 'challenge', origin, fields: [], hint: 'Approve the sign-in prompt on your phone or authenticator app.' };
    }
    if (challenge === 'captcha') {
      return { stage: 'browser', origin, fields: [], hint: 'Complete the verification in the live browser.' };
    }
    if (isExternalIdp(origin)) {
      return { stage: 'browser', origin, fields: [], hint: 'Finish approving sign-in in the live browser.' };
    }
    if ((sawLoginForm || submittedOnce) && (pathOf(url) !== initialPath || sawExternalIdp)) {
      return { stage: 'signed-in', origin, fields: [], hint: 'Looks like you\u2019re signed in. Check or hand back to your agent.' };
    }
    return { stage: 'browser', origin, fields: [] };
  };

  async function scanActive(): Promise<{ page: Page; scan: ScanResult | null }> {
    const page = activePage();
    if (page.isClosed()) return { page, scan: null };
    const deadline = Date.now() + 2500;
    const main = await scanFrame(page.mainFrame(), deadline);
    if (main && (main.detected.fields.length > 0 || main.detected.providers.length > 0 || main.detected.challenge !== 'none')) {
      return { page, scan: main };
    }
    // Check embedded OAuth provider frames (e.g., Sign in with Apple's idmsa.apple.com iframe)
    // without hijacking arbitrary embedded iframes that rely on live-browser frame controls.
    const childFrames = page.frames().slice(1, 7).filter(child => KNOWN_IDP_ORIGINS.has(originOf(child.url())));
    for (const child of childFrames) {
      if (Date.now() >= deadline) break;
      const childScan = await scanFrame(child, deadline);
      if (childScan && (childScan.detected.fields.length > 0 || childScan.detected.challenge !== 'none')) {
        await main?.dispose();
        return { page, scan: childScan };
      }
      await childScan?.dispose();
    }
    return { page, scan: main };
  }

  async function inspect(): Promise<FormState> {
    const { page, scan } = await scanActive();
    try {
      return toFormState(scan, page.isClosed() ? '' : page.url());
    } finally {
      await scan?.dispose();
    }
  }

  /** Presses an element only where the press would reach it and nothing over it. */
  async function clickElement(page: Page, element: ElementHandle<Element>, expectedOrigin: string): Promise<boolean> {
    const point = await findPressPoint(element, expectedOrigin);
    if (!point) return false;
    try { await page.mouse.click(point.x, point.y); return true; } catch { return false; }
  }

  async function clickAndType(page: Page, element: ElementHandle<Element>, value: string, isPassword: boolean, code: boolean, expectedOrigin: string): Promise<boolean> {
    try {
      // An earlier field on this form may have taken the page or frame elsewhere.
      const frameOrigin = originOf((await element.ownerFrame().catch(() => null))?.url() ?? page.url());
      if (frameOrigin !== expectedOrigin) return false;
      // A covered box is not pressed: whatever is over it would take the press
      // and the keys. It is given the focus itself.
      if (!await clickElement(page, element, expectedOrigin)) await element.focus();
      const holds = () => keyboardOn(element, expectedOrigin, isPassword, code);
      if (!await holds()) {
        await element.focus();
        if (!await holds()) return false;
      }
      await page.keyboard.press('ControlOrMeta+A');
      if (!await holds()) return false;
      await page.keyboard.press('Backspace');
      return await humanTypeCdp(page, value, holds, code);
    } catch {
      return false;
    }
  }

  async function triggerSubmit(page: Page, submitEl: ElementHandle<Element> | null, last: ElementHandle<Element>, expectedOrigin: string, secret: boolean, code: boolean): Promise<boolean> {
    if (submitEl && await clickElement(page, submitEl, expectedOrigin)) return true;
    // Covered, or no button: Enter, where the value was typed.
    if (!await keyboardOn(last, expectedOrigin, secret, code)) return false;
    await page.keyboard.press('Enter');
    return true;
  }

  async function waitForTransition(previousPage: Page, previousUrl: string, previousKinds: string, timeoutMs: number): Promise<FormState> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await sleep(180);
      const current = activePage();
      if (previousPage.isClosed() || current !== previousPage) {
        // An OAuth popup opened or closed: let the newly active window settle briefly.
        await sleep(260);
        return inspect();
      }
      if (current.isClosed()) break;
      const next = await inspect();
      const kinds = next.fields.map(f => f.kind).join(',');
      if (current.url() !== previousUrl || kinds !== previousKinds) {
        // Let immediate post-navigation DOM settle briefly.
        await sleep(160);
        return inspect();
      }
    }
    return inspect();
  }

  async function waitForSsoTransition(previousPage: Page, previousUrl: string, previousKinds: string, timeoutMs: number): Promise<FormState> {
    const end = Date.now() + timeoutMs;
    let navigatedAt: number | null = null;
    while (Date.now() < end) {
      await sleep(180);
      const current = activePage();
      if (current.isClosed()) continue;
      const currentUrl = current.url();
      const currentOrigin = originOf(currentUrl);
      const switchedPage = current !== previousPage;
      const urlChanged = currentUrl !== previousUrl && currentOrigin !== '';

      if (switchedPage || urlChanged) {
        if (!currentOrigin) continue; // Wait for popup to move off about:blank.
        if (navigatedAt === null) {
          navigatedAt = Date.now();
          await current.waitForLoadState('domcontentloaded', { timeout: 2500 }).catch(() => {});
          await sleep(200);
        }
        const next = await inspect();
        // Wait briefly for SPA login forms (Google/Apple/GitHub) to finish rendering inputs.
        if (next.fields.length > 0 || next.stage === 'otp' || next.stage === 'challenge' || next.stage === 'signed-in' || Date.now() - navigatedAt >= 2200) {
          return next;
        }
        continue;
      }

      const next = await inspect();
      const kinds = next.fields.map(f => f.kind).join(',');
      if (kinds !== previousKinds && next.fields.length > 0) {
        await sleep(160);
        return inspect();
      }
    }
    return inspect();
  }

  async function fillStep(values: FormSubmitValue[], expectedOrigin?: string): Promise<{ filledKinds: Set<FormFieldKind>; submitted: boolean; mismatch?: boolean; stopped?: boolean; state?: FormState }> {
    const { page, scan } = await scanActive();
    if (!scan || page.isClosed()) return { filledKinds: new Set(), submitted: false };
    try {
      if (!expectedOrigin || scan.origin !== expectedOrigin) {
        return { filledKinds: new Set(), submitted: false, mismatch: true, state: toFormState(scan, page.url()) };
      }
      const filledKinds = new Set<FormFieldKind>();
      const valueFor = (kind: FormFieldKind): FormSubmitValue | undefined => {
        const direct = values.find(item => item.kind === kind && item.value.length > 0);
        if (direct) return direct;
        // Treat email and username interchangeably when the form asks for one and the user provided the other.
        if (kind === 'email') return values.find(item => item.kind === 'username' && item.value.length > 0);
        if (kind === 'username') return values.find(item => item.kind === 'email' && item.value.length > 0);
        return undefined;
      };

      if (!isSignInPage(scan.url)) return { filledKinds: new Set(), submitted: false, stopped: true, state: toFormState(scan, page.url()) };
      let last: { element: ElementHandle<Element>; secret: boolean; code: boolean } | undefined;
      const pageUrl = page.url();
      /** The page went to another by itself while a code was typed: it sends whole codes. */
      let leaving = false;
      const requested = (request: Request) => { try { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) leaving = true; } catch { /* Its frame is gone. */ } };
      for (const field of scan.detected.fields) {
        const candidate = valueFor(field.kind);
        if (!candidate) continue;
        const el = scan.elements[field.index];
        if (!el) continue;
        const secret = field.kind === 'password';
        const code = field.kind === 'otp';
        // Typing that had to stop is never carried on in the next field.
        if (code) page.on('request', requested);
        try {
          if (!await clickAndType(page, el, candidate.value, secret, code, scan.origin)) return { filledKinds, submitted: false, stopped: true };
          if (code) await sleep(150);
        } finally { page.off('request', requested); }
        last = { element: el, secret, code };
        filledKinds.add(field.kind);
        filledKinds.add(candidate.kind);
      }

      if (!last) return { filledKinds, submitted: false, state: toFormState(scan, page.url()) };
      // A page that sends a code by itself may have left already.
      const previousUrl = last.code ? pageUrl : page.url();
      const previousKinds = scan.detected.fields.map(f => f.kind).join(',');
      submittedOnce = true;
      // A code the page has sent is not sent again: it works once.
      if (!leaving && !await triggerSubmit(page, scan.submitEl, last.element, scan.origin, last.secret, last.code).catch(() => false)) {
        // Nothing took the press. A page that checks a code without leaving may still be doing so.
        const checked = last.code ? await waitForTransition(page, previousUrl, previousKinds, 3500) : undefined;
        if (!checked || checked.stage === 'otp') return { filledKinds, submitted: false, stopped: true, ...(checked ? { state: checked } : {}) };
        return { filledKinds, submitted: true, state: checked };
      }
      const nextState = await waitForTransition(page, previousUrl, previousKinds, 3500);
      return { filledKinds, submitted: true, state: nextState };
    } finally {
      await scan.dispose();
    }
  }

  async function submit(values: FormSubmitValue[], expectedOrigin?: string): Promise<{ ok: boolean; message?: string; state: FormState }> {
    const first = await fillStep(values, expectedOrigin);
    if (first.mismatch) {
      return { ok: false, message: 'The website address changed before filling. Check the address and try again.', state: first.state ?? await inspect() };
    }
    if (first.stopped) return { ok: false, message: stoppedTyping, state: first.state ?? await inspect() };
    if (!first.submitted) {
      const state = first.state ?? await inspect();
      return { ok: false, message: 'No matching field was ready on this page. Switch to the live browser to continue.', state };
    }

    // Two-step login support (e.g. Email → Next → Password):
    // If the user supplied a password that wasn't on step 1, and step 2 now shows a password field on the same origin, fill it automatically.
    const pendingPassword = values.find(item => item.kind === 'password' && item.value.length > 0);
    if (pendingPassword && !first.filledKinds.has('password')) {
      const step2State = first.state ?? await inspect();
      if (step2State.stage === 'credentials' && step2State.fields.some(f => f.kind === 'password')) {
        if (step2State.origin !== expectedOrigin) return { ok: false, message: 'The website address changed before entering your password. Check the live browser.', state: step2State };
        const second = await fillStep([pendingPassword], expectedOrigin);
        if (second.mismatch) {
          return { ok: false, message: 'The website address changed before entering your password. Check the live browser.', state: second.state ?? await inspect() };
        }
        if (second.stopped) return { ok: false, message: stoppedTyping, state: second.state ?? await inspect() };
        return { ok: second.submitted, state: second.state ?? await inspect() };
      }
    }

    return { ok: true, state: first.state ?? await inspect() };
  }

  async function clickSso(provider: SsoProvider, expectedOrigin?: string): Promise<{ ok: boolean; message?: string; state: FormState }> {
    const { page, scan } = await scanActive();
    if (!scan || page.isClosed()) {
      return { ok: false, message: 'The browser page is not ready. Switch to the live browser to continue.', state: await inspect() };
    }
    try {
      if (!expectedOrigin || scan.origin !== expectedOrigin) {
        return { ok: false, message: 'The website address changed before continuing. Check the address and try again.', state: toFormState(scan, page.url()) };
      }
      const match = scan.detected.providers.find(item => item.provider === provider);
      const el = match ? scan.providerElements[match.index] : undefined;
      if (!match || !el) {
        return { ok: false, message: 'That sign-in option is no longer visible on this page. Switch to the live browser to continue.', state: toFormState(scan, page.url()) };
      }
      const previousUrl = page.url();
      const previousKinds = scan.detected.fields.map(f => f.kind).join(',');
      const clicked = await clickElement(page, el, scan.origin);
      if (!clicked) {
        return { ok: false, message: 'That sign-in button could not be reached. Something on the page may cover it. Use the live browser to continue.', state: toFormState(scan, page.url()) };
      }
      submittedOnce = true;
      const nextState = await waitForSsoTransition(page, previousUrl, previousKinds, 7500);
      if (nextState.origin && initialOrigin && nextState.origin !== initialOrigin) {
        ssoTargetOrigin = nextState.origin;
        sawExternalIdp = true;
      }
      return { ok: true, state: nextState };
    } finally {
      await scan.dispose();
    }
  }

  /** Types a saved login's value into the field the owner put the focus in. */
  async function fill(value: string, secret: boolean, expectedOrigin: string): Promise<{ ok: boolean; message?: string }> {
    const page = activePage();
    const refused = (message: string) => ({ ok: false, message });
    if (page.isClosed()) return refused('The browser page is not ready.');
    if (originOf(page.url()) !== expectedOrigin) return refused('The website address changed, so nothing was typed. Check the address and try again.');
    const handle = await page.mainFrame().evaluateHandle(focusedElementSource).catch(() => null);
    const element = handle?.asElement() as ElementHandle<Element> | null | undefined;
    try {
      if (!element || !await keyboardOn(element, expectedOrigin, secret)) return refused(secret ? 'The focus is not in a password field of this site, so nothing was typed. Tap the password field and try again.' : 'The focus is not in a field of this site, so nothing was typed. Tap the field and try again.');
      const holds = () => keyboardOn(element, expectedOrigin, secret);
      await page.keyboard.press('ControlOrMeta+A');
      if (!await holds()) return refused(stoppedTyping);
      await page.keyboard.press('Backspace');
      return await humanTypeCdp(page, value, holds) ? { ok: true } : refused(stoppedTyping);
    } finally { await handle?.dispose(); }
  }

  return { inspect, submit, clickSso, fill };
}
