import { randomUUID } from 'node:crypto';
import type { CDPSession, ElementHandle, Frame, JSHandle, Page } from 'playwright';
import type { PageControl, PageControlsSnapshot } from '../../shared/src/protocol';

type Descriptor = Omit<PageControl, 'id' | 'frameOrigin' | 'embedded'>;
type DomArgs = { operation: 'inspect' | 'focus' | 'verify' | 'frame-bind' | 'frame-check' | 'frame-active'; element?: Element; expected?: Descriptor; deadline: number; limit?: number };
type DomRunner = (args: DomArgs) => unknown;
interface InspectedFrame {
  frame: Frame;
  url: string;
  origin: string;
  runner: JSHandle<DomRunner>;
  navigation: NavigationGuard;
  parent?: InspectedFrame;
  element?: ElementHandle<Element>;
}
interface Snapshot {
  id: string;
  page: Page;
  url: string;
  origin: string;
  frames: InspectedFrame[];
  guards: NavigationGuard[];
  targets: Map<string, { element: ElementHandle<Element>; descriptor: Descriptor; owner: InspectedFrame }>;
  inFlight: number;
  retired: boolean;
  disposal?: Promise<void>;
}

interface NavigationGuard { session: CDPSession; frame: Frame; release(): Promise<void> }
interface SecurityFrameTree { frame: { id: string; url: string; securityOrigin: string }; childFrames?: SecurityFrameTree[] }

async function watchNavigation(target: Page | Frame, page: Page, invalidate: () => void, sharedSession?: CDPSession): Promise<NavigationGuard> {
  const ownedSession = !sharedSession;
  const session = sharedSession ?? await page.context().newCDPSession(target);
  // A page session also carries navigation intents for its in-process children.
  // Separate out-of-process frames receive their own guard below.
  const navigation = () => invalidate();
  const popup = () => invalidate();
  session.on('Page.frameRequestedNavigation', navigation);
  session.on('Page.frameScheduledNavigation', navigation);
  session.on('Page.windowOpen', popup);
  if (target === page) {
    page.on('framenavigated', navigation); page.on('framedetached', navigation);
    page.on('frameattached', navigation); page.on('popup', popup); page.on('close', popup);
  }
  const release = async () => {
    session.off('Page.frameRequestedNavigation', navigation);
    session.off('Page.frameScheduledNavigation', navigation);
    session.off('Page.windowOpen', popup);
    if (target === page) {
      page.off('framenavigated', navigation); page.off('framedetached', navigation);
      page.off('frameattached', navigation); page.off('popup', popup); page.off('close', popup);
    }
    if (ownedSession) await session.detach().catch(() => {});
  };
  try {
    if (ownedSession) await session.send('Page.enable');
    return { session, frame: target === page ? page.mainFrame() : target as Frame, release };
  } catch (error) { await release(); throw error; }
}

/** Deliberate plain-JavaScript source: tsx/esbuild rewrites nested function names
 * with module helpers that do not exist in Chromium. CDP evaluates this source
 * directly; no page eval()/Function constructor or injected global is needed.
 * Do not add field values, full AX snapshots, or link address reads.
 */
const inspectDOMSource = String.raw`(() => {
 const paths = new WeakMap();
 return (args) => {
  if (Date.now() > args.deadline) return false;
  const supported = ['textbox', 'button', 'checkbox', 'radio', 'combobox', 'link'];
  const selector = 'input,textarea,select,button,a[href],[role~="textbox"],[role~="button"],[role~="checkbox"],[role~="radio"],[role~="combobox"],[role~="link"]';
  const valueContent = 'input,textarea,select,option,[contenteditable]:not([contenteditable="false"]),[role~="textbox"],[role~="combobox"]';
  const ignoredText = valueContent + ',script,style,noscript,template';
  const normalized = (value) => (value ?? '').slice(0, 640).replace(/[\u0000-\u0020\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  let work = 0; let exhausted = false; let textLimited = false;
  const seenRoots = new WeakSet(); let rootCount = 0;
  function budget() {
    if (++work > 50000 || Date.now() > args.deadline) { exhausted = true; return false; }
    return true;
  }
  function parent(node) {
    if ((node instanceof Element || node instanceof Text) && node.assignedSlot) return node.assignedSlot;
    if (node instanceof ShadowRoot) return node.mode === 'open' ? node.host : null;
    return node.parentNode;
  }
  function ancestors(element, test) {
    let current = element; let depth = 0;
    while (current && depth++ < 128) {
      if (!budget() || (current instanceof ShadowRoot && current.mode !== 'open')) return true;
      if (current instanceof Element && test(current)) return true;
      current = parent(current);
    }
    if (current) { exhausted = true; return true; }
    return false;
  }
  function path(element) {
    const nodes = [element.getRootNode()]; let node = element; let depth = 0;
    while (node && depth++ < 128) {
      if (!budget() || (node instanceof ShadowRoot && node.mode !== 'open')) return;
      nodes.push(node); node = parent(node);
    }
    if (node) { exhausted = true; return; }
    return nodes;
  }
  function samePath(element) {
    const previous = paths.get(element); const current = path(element);
    return !!previous && !!current && previous.length === current.length && previous.every((node, index) => node === current[index]);
  }
  function hidden(element) {
    return ancestors(element, current => {
      if (current.matches('[hidden],[inert],[aria-hidden="true"]')) return true;
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return true;
      return false;
    });
  }
  function openRoot(element) {
    const root = element.shadowRoot;
    if (root?.mode !== 'open') return null;
    if (!seenRoots.has(root)) {
      if (++rootCount > 100) { exhausted = true; return null; }
      seenRoots.add(root);
    }
    return root;
  }
  function labelText(element) {
    if (!budget() || element.matches(ignoredText) || ancestors(element, current => current.matches(valueContent)) || hidden(element)) return '';
    let text = ''; let examined = 0;
    function visit() {
      if (examined++ >= 200) { textLimited = true; return false; }
      return budget();
    }
    function children(owner, depth, shadows) {
      if (depth > 64 || shadows > 24) { textLimited = true; return; }
      if (owner instanceof HTMLSlotElement) {
        const root = owner.getRootNode();
        if (root instanceof ShadowRoot && root.mode === 'open') {
          // assignedNodes() allocates the whole assignment list. Scan only the
          // host's direct children, under the same label/work budgets instead.
          let child = root.host.firstChild;
          while (child) {
            if (!visit()) return;
            if (child.assignedSlot === owner) return { next: child, slot: owner, depth, shadows };
            child = child.nextSibling;
          }
        }
      }
      const root = openRoot(owner);
      if (root && shadows >= 24) { textLimited = true; return; }
      return { next: root ? root.firstChild : owner.firstChild, depth, shadows: shadows + (root ? 1 : 0) };
    }
    const lineage = path(element);
    if (!lineage) return '';
    const shadowAncestors = new Set(); let depth = -1;
    for (const node of lineage) {
      if (node instanceof ShadowRoot) shadowAncestors.add(node);
      else if (node instanceof Element) depth++;
    }
    const initial = children(element, depth, shadowAncestors.size); const stack = initial ? [initial] : [];
    while (stack.length && text.length < 640 && !exhausted) {
      const frame = stack[stack.length - 1]; const node = frame.next;
      if (!node) { stack.pop(); continue; }
      if (!visit()) break;
      frame.next = node.nextSibling;
      if (frame.slot && node.assignedSlot !== frame.slot) continue;
      if (node instanceof Text) {
        if (ancestors(node, current => current.matches(valueContent)) || hidden(node)) continue;
        // This also excludes unassigned light text under a closed host without
        // reading its closed root. Bound the range before any text is read.
        const length = Math.min(node.length, 640 - text.length);
        if (!length) continue;
        const range = document.createRange(); range.setStart(node, 0); range.setEnd(node, length);
        const box = range.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) text += node.data.slice(0, length) + ' ';
      } else if (node instanceof Element && !node.matches(ignoredText) && !ancestors(node, current => current.matches(valueContent)) && !hidden(node)) {
        const next = children(node, frame.depth + 1, frame.shadows);
        if (next) stack.push(next);
      }
    }
    return normalized(text);
  }
  function visible(element) {
    if (!element.isConnected || hidden(element)) return false;
    const box = element.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0 || !element.getClientRects().length) return false;
    return true;
  }
  function describe(element) {
    if (!budget() || !(element instanceof HTMLElement) || !visible(element)) return;
    const explicit = element.getAttribute('role')?.slice(0, 128).split(/\s+/).find(role => supported.includes(role));
    let role = explicit;
    if (!role) {
      if (element instanceof HTMLInputElement) {
        if (['text', 'password', 'email', 'search', 'url', 'tel', 'number'].includes(element.type)) role = 'textbox';
        else if (element.type === 'checkbox') role = 'checkbox';
        else if (element.type === 'radio') role = 'radio';
        else if (['button', 'submit', 'reset', 'image'].includes(element.type)) role = 'button';
      } else if (element instanceof HTMLTextAreaElement) role = 'textbox';
      else if (element instanceof HTMLSelectElement && !element.multiple) role = 'combobox';
      else if (element instanceof HTMLButtonElement) role = 'button';
      else if (element instanceof HTMLAnchorElement && element.hasAttribute('href')) role = 'link';
    }
    if (!role) return;
    let name = '';
    const labelledBy = element.getAttribute('aria-labelledby')?.slice(0, 1280).split(/\s+/).slice(0, 8) ?? [];
    const root = element.getRootNode();
    if (labelledBy.length && (root instanceof Document || (root instanceof ShadowRoot && root.mode === 'open'))) name = normalized(labelledBy.map(id => { const label = root.getElementById(id); return label ? labelText(label) : ''; }).join(' '));
    name ||= normalized(element.getAttribute('aria-label'));
    if (!name && 'labels' in element) {
      const labels = element.labels;
      if (labels) { const texts = []; for (let index = 0; index < Math.min(labels.length, 8); index++) texts.push(labelText(labels[index])); name = normalized(texts.join(' ')); }
    }
    if (!name && ['button', 'link', 'checkbox', 'radio'].includes(role)) name = labelText(element);
    name ||= normalized(element.getAttribute('title'));
    name ||= normalized(element.getAttribute('placeholder'));
    const disabled = ancestors(element, current => current.matches(':disabled,[disabled],[aria-disabled="true"],[inert]'));
    const result = { role, name, protected: element instanceof HTMLInputElement && element.type === 'password', disabled };
    if (role === 'checkbox' || role === 'radio') {
      if (element instanceof HTMLInputElement) result.checked = element.checked;
      else { const checked = element.getAttribute('aria-checked'); if (checked === 'true' || checked === 'false') result.checked = checked === 'true'; }
    }
    return exhausted ? undefined : result;
  }
  const sameTarget = (actual, expected) => actual && expected && !actual.disabled && !expected.disabled && actual.role === expected.role && actual.name === expected.name && actual.protected === expected.protected;
  function activeTarget() {
    let element = document.activeElement; let depth = 0;
    while (element?.shadowRoot?.mode === 'open' && element.shadowRoot.activeElement && depth++ < 24) {
      if (!budget()) return;
      element = element.shadowRoot.activeElement;
    }
    if (element?.shadowRoot?.activeElement) return;
    return element;
  }
  if (['frame-bind', 'frame-check', 'frame-active'].includes(args.operation)) {
    const target = args.element;
    if (!(target instanceof HTMLIFrameElement || target instanceof HTMLFrameElement) ||
        target.hasAttribute('sandbox') || target.hasAttribute('srcdoc') || !visible(target) ||
        ancestors(target, current => current.matches(':disabled,[disabled],[aria-disabled="true"],[inert]'))) return false;
    if (args.operation === 'frame-bind') {
      const lineage = path(target);
      if (!lineage || exhausted) return false;
      paths.set(target, lineage);
    } else if (!samePath(target)) return false;
    return !exhausted && Date.now() <= args.deadline && (args.operation !== 'frame-active' || activeTarget() === target);
  }
  if (args.operation === 'focus' || args.operation === 'verify') {
    const target = args.element;
    if (!(target instanceof HTMLElement) || !samePath(target) || !sameTarget(describe(target), args.expected)) return false;
    // Native focus only. Website focus handlers can still navigate or change DOM.
    if (Date.now() > args.deadline) return false;
    if (args.operation === 'focus') HTMLElement.prototype.focus.call(target);
    return Date.now() <= args.deadline && activeTarget() === target && samePath(target) && !!sameTarget(describe(target), args.expected);
  }
  const metadata = []; const elements = [];
  // Incremental DFS retains only the bounded ancestor frames, never an entire
  // document-wide NodeList or all children of a wide container.
  const stack = [{ next: document.documentElement, depth: 0, shadows: 0 }];
  let truncated = false; let visited = 0; let candidates = 0;
  while (stack.length) {
    if (!budget() || visited >= 3000) { truncated = true; break; }
    const frame = stack[stack.length - 1]; const node = frame.next;
    if (!node) { stack.pop(); continue; }
    frame.next = node.nextSibling; visited++;
    if (!(node instanceof Element)) continue;
    if (node.matches(selector)) {
      if (candidates++ >= 200) { truncated = true; break; }
      const descriptor = describe(node);
      if (exhausted) { truncated = true; break; }
      if (descriptor) {
        if (metadata.length >= Math.min(args.limit ?? 50, 50)) { truncated = true; break; }
        const lineage = path(node);
        if (exhausted) { truncated = true; break; }
        if (lineage) { paths.set(node, lineage); metadata.push(descriptor); elements.push(node); }
      }
    }
    const shadow = openRoot(node);
    if (exhausted) { truncated = true; break; }
    if ((node.firstChild || shadow?.firstChild) && frame.depth >= 64) { truncated = true; continue; }
    if (node.firstChild) stack.push({ next: node.firstChild, depth: frame.depth + 1, shadows: frame.shadows });
    if (shadow?.mode === 'open') {
      if (frame.shadows >= 24) { truncated = true; continue; }
      if (shadow.firstChild) stack.push({ next: shadow.firstChild, depth: frame.depth + 1, shadows: frame.shadows + 1 });
    }
  }
  return { metadata, elements, truncated: truncated || exhausted || textLimited };
 };
})()`;

async function bounded<T>(operation: Promise<T>, onTimeout: () => void): Promise<T> {
  let expired = false;
  const timer = setTimeout(() => { expired = true; onTimeout(); }, 2000);
  // Invalidation is bounded; the operation remains in the server's input barrier
  // until Chromium actually settles. A timeout is not cancellation of page JS.
  try { const result = await operation; if (expired) throw new Error('Page controls timed out. Refresh the controls and try again.'); return result; }
  finally { clearTimeout(timer); }
}

export function createPageControls(activePage: () => Page, getPageSession?: (page: Page) => CDPSession | undefined) {
  let current: Snapshot | undefined;
  let generation = 0;
  function dispose(snapshot: Snapshot): Promise<void> {
    snapshot.disposal ??= Promise.allSettled([
      ...[...snapshot.targets.values()].map(target => target.element.dispose()),
      ...snapshot.frames.flatMap(frame => [frame.runner.dispose(), ...(frame.element ? [frame.element.dispose()] : [])]),
      ...snapshot.guards.map(guard => guard.release()),
    ]).then(() => {});
    return snapshot.disposal;
  }
  function clear(): Promise<void> {
    generation++;
    const previous = current; current = undefined;
    if (!previous) return Promise.resolve();
    previous.retired = true;
    // Invalidate immediately, but do not detach a channel with queued renderer
    // work. Its caller retains the input barrier until that work really settles.
    // Returning here also lets expiry close Chromium and abort a busy renderer.
    return previous.inFlight ? Promise.resolve() : dispose(previous);
  }
  function samePage(snapshot: Snapshot) {
    return current === snapshot && activePage() === snapshot.page && !snapshot.page.isClosed() && snapshot.page.url() === snapshot.url;
  }
  async function barrier(guards: NavigationGuard[]) {
    for (const guard of guards) await guard.session.send('Runtime.evaluate', { expression: 'void 0', returnByValue: true });
  }
  async function frameChain(owner: InspectedFrame, page: Page, url: string, deadline: number, active = false): Promise<boolean> {
    const trees = new Map<NavigationGuard, { frameTree: SecurityFrameTree }>();
    async function securityOrigin(frame: InspectedFrame): Promise<boolean> {
      // Frame has no public CDP identifier for an in-process child. Browser
      // metadata identifies candidates. Every matching private URL must agree; a duplicate
      // opaque/mismatched entry makes this conservative mapping fail closed.
      let tree = trees.get(frame.navigation);
      if (!tree) { tree = await frame.navigation.session.send('Page.getFrameTree'); trees.set(frame.navigation, tree); }
      const expected = new URL(frame.url); expected.hash = '';
      async function nonOpaque(candidate: SecurityFrameTree['frame']): Promise<boolean> {
        try {
          // Page.Frame.securityOrigin is URL-derived in Chromium. The browser
          // storage-key query rejects the actual opaque security origin, even
          // for response CSP sandboxing or a spoofed Window.origin. Discard the
          // key immediately; no storage contents/cookies are read or exported.
          await frame.navigation.session.send('Storage.getStorageKeyForFrame', { frameId: candidate.id });
          return true;
        } catch { return false; }
      }
      if (frame.navigation.frame === frame.frame) {
        const actual = new URL(tree.frameTree.frame.url); actual.hash = '';
        return actual.href === expected.href && tree.frameTree.frame.securityOrigin === frame.origin && await nonOpaque(tree.frameTree.frame);
      }
      const pending = [tree.frameTree]; let examined = 0; let matched = false;
      while (pending.length) {
        if (++examined > 256 || Date.now() > deadline) return false;
        const node = pending.pop()!;
        try {
          const candidate = new URL(node.frame.url); candidate.hash = '';
          if (candidate.href === expected.href) {
            matched = true;
            if (node.frame.securityOrigin !== frame.origin || !await nonOpaque(node.frame)) return false;
          }
        } catch { /* Non-URL entries cannot identify this HTTP(S) frame. */ }
        const children = node.childFrames ?? [];
        if (examined + pending.length + children.length > 256) return false;
        pending.push(...children);
      }
      return matched;
    }
    let child = owner;
    for (let depth = 0; depth <= 4; depth++) {
      if (Date.now() > deadline || child.frame.isDetached() || child.frame.url() !== child.url) return false;
      if (!child.parent) return await securityOrigin(child) && child.frame === page.mainFrame() && child.url === url && !child.frame.parentFrame();
      const parent = child.parent; const element = child.element;
      if (child.frame.parentFrame() !== parent.frame || !element) return false;
      // Independent questions, asked together. Every answer still has to hold.
      const [secure, content, attached] = await Promise.all([
        securityOrigin(child), element.contentFrame(),
        parent.runner.evaluate((run, args) => run(args), { operation: active ? 'frame-active' as const : 'frame-check' as const, element, deadline }),
      ]);
      if (!secure || content !== child.frame || attached !== true) return false;
      child = parent;
    }
    return false;
  }
  return {
    clear,
    async inspect(options: { includeFrames?: boolean } = {}): Promise<PageControlsSnapshot> {
      const deadline = Date.now() + 2000;
      const disposing = clear();
      const version = generation;
      await disposing;
      if (generation !== version || Date.now() > deadline) throw new Error('The page changed. Refresh the controls.');
      const page = activePage(); const url = page.url(); const origin = new URL(url).origin;
      if (page.isClosed() || !['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Open a website page before inspecting controls.');
      const temporary: JSHandle[] = [];
      const frames: InspectedFrame[] = []; const guards: NavigationGuard[] = [];
      const retained: Snapshot['targets'] = new Map(); let installed = false;
      const valid = () => generation === version && activePage() === page && page.url() === url && !page.isClosed();
      const work = (async () => {
        try {
          const controls: PageControl[] = [];
          let truncated = false;
          const invalidate = () => { if (generation === version) void clear(); };
          const navigation = await watchNavigation(page, page, invalidate, getPageSession?.(page)); guards.push(navigation);
          const pending: Array<{ frame: Frame; parent?: InspectedFrame; depth: number }> = [{ frame: page.mainFrame(), depth: 0 }];
          let examined = 0;
          while (pending.length) {
            if (!valid() || Date.now() > deadline) throw new Error('The page changed.');
            if (examined++ >= 12 || controls.length >= 50) { truncated = true; break; }
            const item = pending.shift()!; const frame = item.frame; const frameUrl = frame.url();
            let frameOrigin: string;
            try { const parsed = new URL(frameUrl); if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(); frameOrigin = parsed.origin; }
            catch { truncated = true; continue; }
            if (frame.isDetached()) { truncated = true; continue; }
            let frameElement: ElementHandle<Element> | undefined; let guard = item.parent?.navigation ?? navigation;
            if (item.parent) {
              frameElement = await frame.frameElement() as ElementHandle<Element>; temporary.push(frameElement);
              if (await item.parent.runner.evaluate((run, args) => run(args), { operation: 'frame-bind' as const, element: frameElement, deadline }) !== true) { truncated = true; continue; }
              try { guard = await watchNavigation(frame, page, invalidate); guards.push(guard); }
              catch (error) {
                // This specific supported Playwright result means the nearest
                // ancestor channel already carries this frame's early events.
                if (!(error instanceof Error) || !error.message.includes("This frame does not have a separate CDP session, it is a part of the parent frame's session")) { truncated = true; continue; }
              }
            }
            const remaining = 50 - controls.length;
            const owner: InspectedFrame = { frame, url: frameUrl, origin: frameOrigin, runner: undefined as unknown as JSHandle<DomRunner>, navigation: guard, parent: item.parent, element: frameElement };
            // Create the runner and execute the initial DOM inspect in a single renderer round trip,
            // returning flat properties so runner + elements + meta + post-chain check finish in one next RTT.
            const [chainOk, combined] = await Promise.all([
              frameChain(owner, page, url, deadline),
              frame.evaluateHandle(
                `((args) => { const runner = ${inspectDOMSource}; const r = runner(args); const out = { runner, meta: { metadata: r.metadata, truncated: r.truncated } }; for (let i = 0; i < r.elements.length; i++) out['e' + i] = r.elements[i]; return out; })(${JSON.stringify({ operation: 'inspect', deadline, limit: remaining })})`,
              ),
            ]);
            temporary.push(combined);
            if (!chainOk) { truncated = true; continue; }
            const [meta, properties, postChainOk] = await Promise.all([
              combined.evaluate((c: { meta: { metadata: Descriptor[]; truncated: boolean } }) => c.meta),
              combined.getProperties(),
              frameChain(owner, page, url, deadline),
            ]);
            temporary.push(...properties.values());
            const runnerHandle = properties.get('runner') as JSHandle<DomRunner> | undefined;
            if (!runnerHandle || !postChainOk) throw new Error('The embedded page changed.');
            owner.runner = runnerHandle;
            frames.push(owner);
            const descriptors = meta.metadata;
            truncated ||= meta.truncated;
            for (let index = 0; index < Math.min(descriptors.length, remaining); index++) {
              const element = properties.get(`e${index}`)?.asElement() as ElementHandle<Element> | null | undefined;
              if (!element) continue;
              const id = randomUUID(); retained.set(id, { element, descriptor: descriptors[index], owner });
              controls.push({ id, ...descriptors[index], ...(item.parent ? { frameOrigin, embedded: true } : {}) });
            }
            // Frame APIs enumerate browser metadata, not document contents. The
            // retained queue and all DOM/guard work stay within the total cap.
            const children = options.includeFrames === true ? frame.childFrames() : [];
            for (const child of children) {
              if (item.depth >= 4 || examined + pending.length >= 12) { truncated = true; break; }
              pending.push({ frame: child, parent: owner, depth: item.depth + 1 });
            }
          }
          if (frames.length > 1 && !(await Promise.all(frames.map(owner => frameChain(owner, page, url, deadline)))).every(Boolean)) throw new Error('The embedded page changed.');
          await barrier(guards);
          if (!valid() || Date.now() > deadline) throw new Error('The page changed. Refresh the controls.');
          const snapshot: Snapshot = { id: randomUUID(), page, url, origin, frames, guards, targets: retained, inFlight: 0, retired: false };
          current = snapshot; installed = true;
          return { snapshotId: snapshot.id, origin, controls, truncated };
        } finally {
          const kept = new Set<JSHandle>();
          if (installed) {
            for (const target of retained.values()) kept.add(target.element);
            for (const frame of frames) { kept.add(frame.runner); if (frame.element) kept.add(frame.element); }
          }
          const cleanupPromise = Promise.allSettled([
            ...temporary.filter(handle => !kept.has(handle)).map(handle => handle.dispose()),
            ...(!installed ? guards.map(guard => guard.release()) : []),
          ]);
          if (!installed) await cleanupPromise;
        }
      })();
      try { return await bounded(work, () => { if (generation === version) void clear(); }); }
      catch { if (generation === version) await clear(); throw new Error('Unable to inspect this page. Refresh the controls and try again.'); }
    },
    async focus(snapshotId: string, controlId: string): Promise<void> {
      const snapshot = current;
      const target = snapshot?.targets.get(controlId);
      if (!snapshot || snapshot.id !== snapshotId || !target || !samePage(snapshot)) throw new Error('These controls are stale. Refresh the controls and try again.');
      const deadline = Date.now() + 2000;
      snapshot.inFlight++;
      try {
        const work = (async () => {
          try {
            // Each distinct renderer channel orders its navigation intents
            // before acknowledgement, including out-of-process children.
            await barrier(snapshot.guards);
            if (!samePage(snapshot) || !await frameChain(target.owner, snapshot.page, snapshot.url, deadline)) return false;
            if (!samePage(snapshot)) return false;
            const focused = await target.owner.runner.evaluate((run, args) => run(args), { operation: 'focus' as const, element: target.element, expected: target.descriptor, deadline });
            if (focused !== true || !samePage(snapshot)) return false;
            const verified = await target.owner.runner.evaluate((run, args) => run(args), { operation: 'verify' as const, element: target.element, expected: target.descriptor, deadline });
            if (verified !== true || !samePage(snapshot)) return false;
            if (!await frameChain(target.owner, snapshot.page, snapshot.url, deadline, true)) return false;
            await barrier(snapshot.guards);
            return samePage(snapshot);
          } finally {
            snapshot.inFlight--;
            if (snapshot.retired && snapshot.inFlight === 0) await dispose(snapshot);
          }
        })();
        const focused = await bounded(work, () => { if (current === snapshot) void clear(); });
        // Cross-process navigation/popup events and the current URL must still
        // agree after focus handlers finish, before a focus acknowledgement.
        if (focused !== true || !samePage(snapshot)) throw new Error('The selected control changed.');
      } catch { if (current === snapshot) await clear(); throw new Error('The control is no longer available. Refresh the controls and try again.'); }
    },
  };
}
