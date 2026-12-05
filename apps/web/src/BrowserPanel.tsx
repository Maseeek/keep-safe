import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Clock3,
  Copy,
  Ellipsis,
  KeyRound,
  TextSelect,
  ExternalLink,
  Eye,
  Info,
  Keyboard,
  LoaderCircle,
  Maximize2,
  Minimize2,
  AppWindow,
  LockKeyhole,
  MessageSquarePlus,
  MousePointer2,
  Pause,
  RotateCw,
  ShieldCheck,
  TriangleAlert,
  X,
} from "lucide-react";
import { DECLINE_NOTE_LIMIT, type LoginRequest } from "../../../packages/shared/src/protocol";
import type { RequestActionOptions, Workspace } from "./workspace";
import { browserAddress } from "./browser-address";
import { ControlNavigator } from "./ControlNavigator";
import { RemoteSurface } from "./RemoteSurface";
import { LiveKeyboard, type LiveKeyboardHandle } from "./LiveKeyboard";
import { LoginFormCard } from "./LoginFormCard";
import { doubtText, siteDoubt } from "./lookalike";
import { SavedLogins } from "./SavedLogins";
import { isProviderOrigin, loginOrigin, savedOrigins } from "./vault";

import { AgentMark, domain, timeLeft } from "./request-helpers";
export { AgentMark, domain, timeLeft };

interface Props {
  request: LoginRequest;
  workspace: Workspace;
  now: number;
  busy: boolean;
  onAction: (id: string, action: "approve" | "deny" | "complete", options?: RequestActionOptions) => void;
  onBack: () => void;
}

const additionalKeys = [
  { key: "Space", label: "Space" },
  { key: "Escape", label: "Esc" },
  { key: "Shift+Tab", label: "Shift+Tab" },
  { key: "ArrowUp", label: "↑ Up" },
  { key: "ArrowDown", label: "↓ Down" },
  { key: "ArrowLeft", label: "← Left" },
  { key: "ArrowRight", label: "→ Right" },
  { key: "Home", label: "Home" },
  { key: "End", label: "End" },
  { key: "PageUp", label: "Page Up" },
  { key: "PageDown", label: "Page Down" },
  { key: "Delete", label: "Delete" },
  { key: "ControlOrMeta+A", label: "Select all" },
] as const;

export function BrowserPanel({
  request,
  workspace,
  now,
  busy,
  onAction,
  onBack,
}: Props) {
  const [text, setText] = useState("");
  const [showKeyboard, setShowKeyboard] = useState(false);
  const [showMoreKeys, setShowMoreKeys] = useState(false);
  const [showMoreTools, setShowMoreTools] = useState(false);
  const [demoStep, setDemoStep] = useState(0);
  const [denyOpen, setDenyOpen] = useState(false);
  /** The optional note to the agent. Every request starts without one, and a
   * decline that fails keeps what was written for another try. */
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");
  /** How much of the screen the phone keyboard covers while the note is open. */
  const [noteKeyboard, setNoteKeyboard] = useState<{ covered: number; room: number } | null>(null);
  const [showText, setShowText] = useState(false);
  const [showOrigin, setShowOrigin] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [fullScreen, setFullScreen] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [showCredentials, setShowCredentials] = useState(false);
  /** The sites on which the owner chose the live page over the form. The next
   * site that asks for a sign-in shows the form again. */
  const [liveSites, setLiveSites] = useState<string[]>([]);
  const [hasCredentialUser, setHasCredentialUser] = useState(false);
  const [hasCredentialPassword, setHasCredentialPassword] = useState(false);
  const [copiedCredentialSite, setCopiedCredentialSite] = useState(false);
  const [keepSignedInHours, setKeepSignedInHours] = useState<0 | 24 | 168>(0);
  const [wipingSession, setWipingSession] = useState(false);
  const [toolNotice, setToolNotice] = useState("");
  const credentialUser = useRef<HTMLInputElement>(null);
  const credentialPassword = useRef<HTMLInputElement>(null);
  const passwordsTrigger = useRef<HTMLButtonElement>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number } | null>(null);
  const measuredPanel = useRef<{ width: number; height: number } | null>(null);
  const measuredRequest = useRef<string | null>(null);
  const [typing, setTyping] = useState(false);
  const [toolTyping, setToolTyping] = useState(false);
  const toolBlurTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [taps, setTaps] = useState<{ id: number; x: number; y: number }[]>([]);
  const [lift, setLift] = useState(0);
  const [keyboardArea, setKeyboardArea] = useState<{ top: number; height: number } | null>(null);
  const [tray, setTray] = useState<HTMLDivElement | null>(null);
  /** The stage as it is right now. Open tools borrow from it, and the page scales to what is left. */
  const [stageBox, setStageBox] = useState<{ width: number; height: number } | null>(null);
  const panel = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const keyboard = useRef<LiveKeyboardHandle>(null);
  const lastTapY = useRef<number | null>(null);
  const denyTrigger = useRef<HTMLButtonElement>(null);
  const denyDialog = useRef<HTMLDialogElement>(null);
  const denyCancel = useRef<HTMLButtonElement>(null);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const noteTrigger = useRef<HTMLButtonElement>(null);
  const resumeTrigger = useRef<HTMLButtonElement>(null);
  const draftInput = useRef<HTMLInputElement>(null);
  const isDemo = !workspace.connection;
  const finished = ["completed", "denied", "expired"].includes(request.status);
  const expired = !finished && new Date(request.expiresAt).getTime() <= now;
  const active =
    !expired && (request.status === "approved" || request.status === "active");
  const liveFrame =
    workspace.frame?.requestId === request.id ? workspace.frame : null;
  const canInput =
    active && workspace.status === "connected" && !!liveFrame && !expired && !workspace.focusBusy &&
    !workspace.browserPaused && workspace.browserVisible && !workspace.navigationBusy;
  const canNavigate = active && !expired && !!liveFrame && workspace.status === "connected" &&
    !workspace.browserPaused && workspace.browserVisible && !workspace.navigationBusy;
  const keyInputBlocked = !canInput || workspace.focusBusy || workspace.focusBlocked;
  const moreKeysId = `remote-more-keys-${request.id}`;
  // A Chrome window streamed whole shows its own address bar, which is the
  // only reliable place to read the address. Nothing here would be current.
  const addressInView = !!liveFrame?.addressInView && !isDemo;
  // Where the bridge can read the address from Chrome itself, it is shown here:
  // a page cannot draw over it, as it could in the picture.
  const checkedOrigin = addressInView && workspace.formState?.requestId === request.id ? workspace.formState.state.origin : "";
  const address = addressInView ? (checkedOrigin ? browserAddress(checkedOrigin) : { label: "Address shown in page", secure: false }) : browserAddress(liveFrame?.url ?? request.url);
  const requestedAddress = browserAddress(request.url);
  const moved = (!addressInView || !!checkedOrigin) && address.label !== requestedAddress.label;
  const siteOrigin = liveFrame ? (addressInView ? checkedOrigin : loginOrigin(liveFrame.url) ?? "") : loginOrigin(request.url) ?? "";
  const doubt = useMemo(() => siteDoubt(siteOrigin, savedOrigins()), [siteOrigin]);
  const doubtNotice = doubt && !isDemo ? doubtText(doubt) : null;

  const live = active && !isDemo;
  /** The phone has lost its computer, so the main action is off. Said beside it,
   * since the banner may be scrolled away. Not while a first socket is opening. */
  const offline = !isDemo && workspace.status !== "connected" && (workspace.status !== "connecting" || !!workspace.error);
  const activeForm = live && workspace.formState?.requestId === request.id ? workspace.formState.state : null;
  const offersProvider = !!activeForm?.origin && !!activeForm?.providers?.some(option => !isProviderOrigin(option.provider, activeForm.origin));
  // A form names its site, or says it is still loading. An older bridge that
  // does neither cannot check where it types, so the live page is used.
  const hasGuidedForm = !!activeForm && (!!activeForm.origin || activeForm.canSubmit === false) && (
    activeForm.stage === "otp" ||
    activeForm.stage === "signed-in" ||
    (activeForm.stage === "credentials" && (activeForm.fields.length > 0 || offersProvider))
  );
  // Chosen before the site was known, the choice is for the site the agent asked for.
  const formSite = activeForm?.origin || loginOrigin(request.url) || "";
  const manualBrowser = liveSites.includes(formSite);
  const setManualBrowser = useCallback((manual: boolean) => setLiveSites(sites => !manual ? [] : sites.includes(formSite) ? sites : [...sites, formSite]), [formSite]);
  const canShowForm = live && !finished && !expired && !workspace.browserPaused && !workspace.navigationBusy && hasGuidedForm;
  const showingForm = live && !finished && !expired && !workspace.browserPaused && !workspace.navigationBusy && hasGuidedForm && !manualBrowser;
  const challengeHint = live && activeForm?.stage === "challenge" ? activeForm.hint : undefined;
  // Measure the space the website gets, before the browser is opened, so it
  // is laid out for this screen rather than letterboxed into it.
  useLayoutEffect(() => {
    if (measuredRequest.current !== request.id) {
      measuredRequest.current = request.id;
      measuredPanel.current = null;
    }
    const element = stage.current;
    const density = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    const touch = window.matchMedia("(pointer: coarse)").matches;
    if (!live || !element) {
      if (!live) { setStageSize(null); measuredPanel.current = null; }
      else if (!measuredPanel.current && !liveFrame) {
        // Even while the guided form or pause screen hides the stage, report the
        // phone's real density so the browser opens at native 2x/3x from frame one.
        const host = panel.current;
        const estWidth = Math.max(320, Math.floor(host?.clientWidth || window.innerWidth || 390));
        const estHeight = Math.max(320, Math.floor((host?.clientHeight || window.innerHeight || 720) - 170));
        workspace.setViewport({ width: estWidth, height: estHeight, scale: density, touch });
      }
      setStageBox(null);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const measure = (immediate: boolean) => {
      const width = Math.floor(element.clientWidth); const height = Math.floor(element.clientHeight);
      if (width > 0 && height > 0) setStageBox(previous => previous && previous.width === width && previous.height === height ? previous : { width, height });
      if (width < 200 || height < 200) return;
      const host = panel.current;
      const outer = host ? { width: Math.floor(host.clientWidth), height: Math.floor(host.clientHeight) } : { width, height };
      const apply = () => {
        // Switching between the guided form and the live browser borrows a strip
        // from the stage without changing the phone's screen size; keep the
        // browser's layout steady unless the outer panel itself resized.
        if (measuredPanel.current && measuredPanel.current.width === outer.width && measuredPanel.current.height === outer.height) return;
        measuredPanel.current = outer;
        setStageSize(previous => previous && previous.width === width && previous.height === height ? previous : { width, height });
        workspace.setViewport({ width, height, scale: Math.min(3, Math.max(1, window.devicePixelRatio || 1)), touch });
      };
      clearTimeout(timer);
      if (immediate) apply();
      // The on-screen keyboard and rotation animate through many sizes.
      // Open tool panels and the window strip borrow space from the page; that
      // is not a new screen size, and resizing would re-lay out the website.
      else timer = setTimeout(() => { if (!keyboard.current?.focused() && !panel.current?.querySelector(".tool-tray .page-control-content, .tool-tray .more-browser-keys, .tool-tray .remote-text-form, .tool-tray .credential-form, .tool-tray .more-tools-sheet, .window-tabs, .view-mode-switch")) apply(); }, 250);
    };
    measure(true);
    const observer = new ResizeObserver(() => measure(false));
    observer.observe(element);
    return () => { clearTimeout(timer); observer.disconnect(); };
  }, [live, request.id, workspace.setViewport, workspace.browserPaused, workspace.navigationBusy, fullScreen, showingForm]);
  useLayoutEffect(() => {
    workspace.watch(active && !isDemo && !expired ? request.id : null);
    return () => workspace.watch(null);
  }, [active, isDemo, request.id, workspace.watch, expired]);
  // Tapping Approve here is the explicit go-ahead, so a browser that paused while
  // the page was hidden (opening the notification, switching apps) resumes once
  // the request opens instead of asking for a second tap. Merely becoming
  // visible still never resumes, and an approval from elsewhere does not either.
  const resumeOnOpen = useRef<string | null>(null);
  useEffect(() => {
    if (resumeOnOpen.current !== request.id) { resumeOnOpen.current = null; return; }
    if (busy) return;
    resumeOnOpen.current = null;
    if (active && !isDemo && workspace.browserPaused && workspace.browserVisible) workspace.resumeBrowser(request.id);
  }, [active, busy, isDemo, request.id, workspace.browserPaused, workspace.browserVisible, workspace.resumeBrowser]);
  // Follow the browser's own full-screen state (Escape, system back).
  useEffect(() => {
    const changed = () => { if (!document.fullscreenElement) setFullScreen(false); };
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, []);
  useEffect(() => {
    if (live && !finished && !expired) return;
    setFullScreen(false);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  }, [live, finished, expired]);
  const toggleFullScreen = () => {
    const next = !fullScreen;
    setFullScreen(next);
    // Hides browser bars where the platform allows it. The layout fills the
    // screen either way, which is all an installed app needs.
    if (next) void document.documentElement.requestFullscreen?.({ navigationUI: "hide" }).catch(() => {});
    else if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  };
  // While the phone keyboard is open (either live typing or a tool form like
  // Passwords), fit the live view into the space above it.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport || (!typing && !toolTyping)) { setKeyboardArea(null); setLift(0); return; }
    const update = () => {
      const open = viewport.height < window.innerHeight - 120;
      setKeyboardArea(open ? { top: Math.round(viewport.offsetTop), height: Math.round(viewport.height) } : null);
      if (!typing) { setLift(0); return; }
      const image = stage.current?.querySelector("img");
      const room = stage.current?.clientHeight ?? 0;
      if (!open || !image || lastTapY.current === null || !room) { setLift(0); return; }
      setLift(Math.round(Math.max(0, Math.min(image.clientHeight - room, lastTapY.current - room * 0.4))));
    };
    update();
    const settle = setTimeout(update, 350);
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => { clearTimeout(settle); viewport.removeEventListener("resize", update); viewport.removeEventListener("scroll", update); };
  }, [typing, toolTyping, taps.length]);
  useEffect(() => {
    setText("");
    setDemoStep(0);
    setShowKeyboard(false);
    setShowMoreKeys(false);
    setShowMoreTools(false);
    setDenyOpen(false);
    setNoteOpen(false);
    setNote("");
    setShowOrigin(false);
    setShowText(false);
    setShowDetails(false);
    setShowCredentials(false);
    setLiveSites([]);
    setKeepSignedInHours(0);
    setToolTyping(false);
    clearTimeout(toolBlurTimer.current);
    setSelecting(false);
    setToolNotice("");
    setTaps([]);
    lastTapY.current = null;
  }, [request.id]);
  useEffect(() => () => clearTimeout(toolBlurTimer.current), []);
  useEffect(() => {
    if (!showCredentials && !showKeyboard && !showingForm) {
      clearTimeout(toolBlurTimer.current);
      setToolTyping(false);
    }
  }, [showCredentials, showKeyboard, showingForm]);
  const clearLocalInput = useCallback(() => {
    if (draftInput.current) {
      draftInput.current.value = "";
      draftInput.current.type = "password";
    }
    // What a password manager filled is held only in these two boxes.
    if (credentialUser.current) credentialUser.current.value = "";
    if (credentialPassword.current) credentialPassword.current.value = "";
    setHasCredentialUser(false);
    setHasCredentialPassword(false);
    setText("");
    setShowText(false);
  }, []);
  useLayoutEffect(clearLocalInput, [clearLocalInput, request.id, workspace.connection, liveFrame?.url, workspace.navigationBusy]);
  useEffect(() => {
    const clearDraft = () => {
      clearLocalInput();
      clearTimeout(toolBlurTimer.current);
      setToolTyping(false);
      setShowKeyboard(false);
      setShowMoreKeys(false);
      setShowMoreTools(false);
      setShowCredentials(false);
      setSelecting(false);
    };
    const visibility = () => { if (document.visibilityState === "hidden") clearDraft(); };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", clearDraft);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", clearDraft);
    };
  }, [clearLocalInput]);
  useEffect(() => {
    if (!active || isDemo || !workspace.browserPaused || !workspace.browserVisible) return;
    const timer = requestAnimationFrame(() => {
      if (document.activeElement === document.body) resumeTrigger.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(timer);
  }, [active, isDemo, workspace.browserPaused, workspace.browserVisible]);
  useEffect(() => {
    if (!active || expired || workspace.status !== "connected") setText("");
    if (!active || expired) setShowMoreKeys(false);
  }, [active, expired, workspace.status]);
  useEffect(() => { if (workspace.focusBlocked) setText(""); }, [workspace.focusBlocked]);
  useEffect(() => {
    if (!denyOpen) return;
    const dialog = denyDialog.current;
    const trigger = denyTrigger.current;
    dialog?.showModal();
    // Otherwise the first control has the focus, which is the note.
    denyCancel.current?.focus();
    return () => {
      dialog?.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [denyOpen]);
  useEffect(() => {
    if (!finished && !expired) return;
    setDenyOpen(false);
    setNoteOpen(false);
    setNote("");
  }, [finished, expired]);
  // The dialog sits at the bottom of the screen, where a phone keyboard would
  // cover it and its buttons.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport || !denyOpen || !noteOpen) { setNoteKeyboard(null); return; }
    const update = () => {
      const covered = Math.round(window.innerHeight - viewport.height - viewport.offsetTop);
      setNoteKeyboard(covered > 120 ? { covered, room: Math.round(viewport.height) } : null);
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => { viewport.removeEventListener("resize", update); viewport.removeEventListener("scroll", update); };
  }, [denyOpen, noteOpen]);
  const canLeaveNote = isDemo || !!workspace.info?.declineNotesAvailable;
  const noteText = canLeaveNote && noteOpen ? note.trim() : "";

  const tapped = useCallback((point: { clientX: number; clientY: number }) => {
    const bounds = stage.current?.getBoundingClientRect();
    if (!bounds) return;
    const image = stage.current?.querySelector("img")?.getBoundingClientRect();
    if (image) lastTapY.current = point.clientY - image.top;
    const id = performance.now();
    setTaps(previous => [...previous.slice(-3), { id, x: point.clientX - bounds.left, y: point.clientY - bounds.top }]);
    setTimeout(() => setTaps(previous => previous.filter(tap => tap.id !== id)), 450);
    // Still inside the tap: phones open the keyboard only for a page the owner
    // is touching, and the bridge says whether this was a text field later.
    if (!showCredentials && !showKeyboard) keyboard.current?.prime();
  }, [typing, showCredentials, showKeyboard]);
  const target = workspace.typingTarget?.requestId === request.id ? workspace.typingTarget : null;
  // A tap from before the page changed says nothing about the field focused now.
  const [pageSince, setPageSince] = useState(() => Date.now());
  useEffect(() => setPageSince(Date.now()), [request.id, liveFrame?.url, workspace.navigationBusy]);
  const tappedField = target && target.at >= pageSince && target.editable ? target.kind ?? "text" : null;
  const credentialSuggested = !!(target?.editable && (target.kind === "email" || target.kind === "password"));
  const siteHost = domain(addressInView ? checkedOrigin || request.url : liveFrame?.url ?? request.url);
  // A tap landed in a text field: bring up the keyboard. While Passwords is
  // open, stay there instead of pulling focus away from the password manager.
  useEffect(() => {
    if (target && !target.editable) keyboard.current?.unprime();
    if (!target?.editable || !canInput || showKeyboard) return;
    if (credentialSuggested && !showCredentials) {
      const button = passwordsTrigger.current;
      const toolbar = button?.closest<HTMLElement>(".remote-toolbar");
      if (button && toolbar) {
        const buttonBox = button.getBoundingClientRect();
        const barBox = toolbar.getBoundingClientRect();
        if (buttonBox.left < barBox.left + 8) toolbar.scrollLeft -= barBox.left + 8 - buttonBox.left;
        else if (buttonBox.right > barBox.right - 8) toolbar.scrollLeft += buttonBox.right - (barBox.right - 8);
      }
    }
    if (showCredentials) {
      const box = target.kind === "password" ? credentialPassword.current : target.kind === "email" ? credentialUser.current : null;
      if (box && !box.value) box.focus({ preventScroll: true });
      return;
    }
    keyboard.current?.focus();
  }, [target?.at]); // eslint-disable-line react-hooks/exhaustive-deps
  // With the live keyboard open the page keeps its size and slides instead.
  const fitTo = keyboardArea && typing ? stageSize : stageBox ?? stageSize;
  const displaySize = liveFrame && fitTo ? (() => {
    const scale = Math.min(fitTo.width / liveFrame.width, fitTo.height / liveFrame.height);
    return { width: Math.round(liveFrame.width * scale), height: Math.round(liveFrame.height * scale) };
  })() : undefined;
  const sendText = (event: React.FormEvent) => {
    event.preventDefault();
    if (!text || !canInput || workspace.focusBlocked || workspace.focusBusy) return;
    const value = text;
    setText("");
    workspace.send({ type: "text", text: value });
  };
  const tabs = liveFrame ? workspace.tabs : [];
  const canCopy = !!liveFrame?.gestures && workspace.info?.selectionAvailable === true;
  /** Sends the clipboard's text to the field the owner tapped. Nothing is kept. */
  const paste = async () => {
    if (keyInputBlocked) return;
    let value = "";
    try { value = await navigator.clipboard.readText(); }
    catch {
      setToolNotice("This browser did not let Keep Safe read the clipboard. Paste into Type text instead.");
      setShowKeyboard(true);
      return;
    }
    if (!value) { setToolNotice("The clipboard has no text."); return; }
    if (workspace.send({ type: "text", text: value.slice(0, 4096) })) setToolNotice(value.length > 4096 ? "Pasted the first 4096 characters." : "Pasted into the page.");
  };
  /** Copies what the owner selected on the page to this device. The clipboard
   * write is started inside the tap, because browsers refuse a later one. */
  const copy = async () => {
    const text = workspace.copySelection().then(value => {
      if (value === null) throw new Error("The page did not answer. Try again.");
      if (!value) throw new Error("Nothing is selected. Choose Select, then drag across the text.");
      return value;
    });
    const copied = (length: number) => { setToolNotice(`Copied ${length} character${length === 1 ? "" : "s"} to this device.`); setSelecting(false); };
    try {
      if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) throw new Error("No promised clipboard write here.");
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then(value => new Blob([value], { type: "text/plain" })) })]);
      copied((await text).length);
    } catch {
      const value = await text.catch((error: unknown) => { setToolNotice(error instanceof Error ? error.message : "The selection could not be read."); return null; });
      if (value === null) return;
      try { await navigator.clipboard.writeText(value); copied(value.length); }
      catch { setToolNotice("This browser did not let Keep Safe write to the clipboard."); }
    }
  };
  const sendCredential = (field: React.RefObject<HTMLInputElement | null>, name: string) => {
    const element = field.current;
    if (!element || !element.value || keyInputBlocked) return;
    const value = element.value;
    element.value = "";
    if (field === credentialUser) setHasCredentialUser(false);
    if (field === credentialPassword) setHasCredentialPassword(false);
    if (workspace.send({ type: "text", text: value.slice(0, 4096) })) {
      const waitingPassword = field === credentialUser && Boolean(credentialPassword.current?.value);
      setToolNotice(waitingPassword ? "Username sent. Tap the password field on the page, then send Password." : `${name} sent to the page.`);
    }
  };
  const toggleCredentials = () => {
    if (showCredentials) {
      clearLocalInput();
      clearTimeout(toolBlurTimer.current);
      setToolTyping(false);
      setShowCredentials(false);
      return;
    }
    // Mount synchronously inside the tap gesture so mobile browsers open the
    // keyboard and surface the phone's password manager immediately.
    flushSync(() => {
      setShowKeyboard(false);
      setShowCredentials(true);
    });
    if (!canInput) return;
    const box = target?.kind === "password" ? credentialPassword.current : credentialUser.current;
    box?.focus({ preventScroll: true });
  };
  const onToolFocus = () => {
    clearTimeout(toolBlurTimer.current);
    setToolTyping(true);
  };
  const onToolBlur = (event: React.FocusEvent<HTMLFormElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    toolBlurTimer.current = setTimeout(() => setToolTyping(false), 150);
  };
  useEffect(() => {
    if (!toolNotice) return;
    const timer = setTimeout(() => setToolNotice(""), 6000);
    return () => clearTimeout(timer);
  }, [toolNotice]);
  useEffect(() => { if (!canInput) setSelecting(false); }, [canInput]);
  const navigate = (direction: "back" | "forward" | "reload") => {
    clearLocalInput();
    workspace.navigateBrowser(direction);
  };

  const openForm = () => {
    clearLocalInput();
    setShowCredentials(false);
    setShowKeyboard(false);
    setShowMoreTools(false);
    setManualBrowser(false);
  };
  const liveNow = live && !finished && !expired;
  const toolsOpen = showKeyboard || showMoreKeys || showCredentials || showMoreTools;
  const addressButton = (
          <button
      className={`address${doubtNotice || (active && liveFrame && !isDemo && moved) ? " is-moved" : ""}`}
      title={address.label}
      aria-label={`Website origin: ${address.label}`}
      aria-expanded={showOrigin}
      aria-controls={showOrigin ? "full-browser-origin" : undefined}
      onClick={() => setShowOrigin(!showOrigin)}
    >
      {addressInView && !checkedOrigin ? (
        <AppWindow size={11} aria-hidden="true" />
      ) : address.secure ? (
        <LockKeyhole size={11} aria-label="HTTPS connection" />
      ) : (
        <TriangleAlert size={11} aria-label="Page is not using HTTPS" />
      )}
      {/* Too long, it loses its start: the end is what says whose site it is. */}
      <span className="address-label"><bdi dir="ltr">{address.label}</bdi></span>
    </button>
  );
  return (
    <section
      ref={panel}
      style={keyboardArea ? { position: "fixed", left: 0, right: 0, top: keyboardArea.top, height: keyboardArea.height } : undefined}
      className={`browser-panel${keyboardArea && typing ? " is-typing" : ""}${keyboardArea && !typing && toolTyping ? " is-tool-typing" : ""}${toolsOpen ? " has-tools" : ""}${live && !finished && !expired ? " is-live" : ""}${showingForm ? " is-guided-form" : ""}${fullScreen ? " is-full-screen" : ""}${showDetails ? " shows-details" : ""}`}
      aria-label={`Request from ${request.agent}`}
    >
      <div className="panel-topline">
        <button
          className="icon-button back-button"
          aria-label="Back to requests"
          onClick={onBack}
        >
          <ArrowLeft size={20} />
        </button>
        {liveNow ? addressButton : <span className="panel-label">Request</span>}
        <span className={`micro-status ${active && !workspace.browserPaused ? "green" : ""}`}>
          <span />
          {active && !isDemo && workspace.browserPaused
            ? "View paused"
            : active && workspace.navigationBusy
              ? "Loading website"
            : active
            ? "You\u2019re in control"
            : finished || expired
              ? "Session closed"
              : "Awaiting you"}
        </span>
        {live && !finished && !expired ? <>
          {/* The way back to the form takes the timer's place, not the website's. */}
          {canShowForm && !showingForm ? (
            <button type="button" className="panel-form-button" aria-label="Sign-in form" onClick={openForm}><LockKeyhole size={14} aria-hidden="true" /> Form</button>
          ) : <span className="panel-timer"><Clock3 size={13} aria-hidden="true" />{timeLeft(request.expiresAt, now)}</span>}
          <button className="icon-button" aria-label={showDetails ? "Hide request details" : "Show request details"} aria-pressed={showDetails} onClick={() => setShowDetails(!showDetails)}><Info size={18} /></button>
          <button className="icon-button" aria-label={fullScreen ? "Exit full screen" : "Full screen"} aria-pressed={fullScreen} onClick={toggleFullScreen}>{fullScreen ? <Minimize2 size={18} /> : <Maximize2 size={18} />}</button>
        </> : null}
      </div>
      <div className="detail-heading">
        <AgentMark name={request.agent} />
        <div>
          <h2>{request.title}</h2>
          <p>
            {request.agent} <span>is asking you to sign in</span>
          </p>
        </div>
      </div>
      <div className="reason-box">
        <p>
          {request.reason ||
            "Please sign in to this website so I can continue my task."}
        </p>
        {request.fields?.length ? (
          <p className="request-fields"><span>Have ready:</span> {request.fields.join(", ")}</p>
        ) : null}
      </div>
      <div className="session-meta">
        <span>
          <Clock3 size={13} />
          {finished
            ? "Closed"
            : expired
              ? "Expired"
              : `${timeLeft(request.expiresAt, now)} remaining`}
        </span>
      </div>
      <div className={`browser-window ${active ? "is-active" : ""}`}>
        <div className="browser-chrome">
          {liveNow ? null : addressButton}
          <span className="frame-mode">
            {isDemo ? "DEMO" : active && workspace.browserPaused ? "PAUSED" : active && workspace.navigationBusy ? "LOADING" : active ? "LIVE" : "PRIVATE"}
          </span>
        </div>
        {showOrigin ? (
          <div className="full-browser-origin" id="full-browser-origin">
            <strong>{address.label}</strong>
            <span>{addressInView && checkedOrigin ? "Keep Safe reads this address from Chrome itself and follows it. If the picture shows another one, believe this." : addressInView ? "Chrome's own address bar, at the top of the live picture, shows the real address. Check it before entering credentials." : address.secure ? "HTTPS website" : "This page is not using HTTPS."}</span>
          </div>
        ) : null}
        {showingForm ? (
          <div className="view-mode-switch" role="tablist" aria-label="Sign-in view">
            <button type="button" role="tab" aria-selected={true} className="is-active">
              Sign-in form
            </button>
            <button type="button" role="tab" aria-selected={false} onClick={() => setManualBrowser(true)}>
              Live browser
            </button>
          </div>
        ) : null}
        {doubtNotice && !showingForm && !finished && !expired ? (
          <div className="site-doubt" role="alert">
            <TriangleAlert size={18} aria-hidden="true" />
            <div><strong>{doubtNotice.title}</strong><span>{doubtNotice.text}</span></div>
          </div>
        ) : null}
        {challengeHint && !showingForm ? (
          <div className="challenge-banner" role="status">
            <ShieldCheck size={16} aria-hidden="true" />
            <span>{challengeHint}</span>
          </div>
        ) : null}
        {active && !expired && !isDemo && !workspace.browserPaused && !showingForm && tabs.length > 1 ? (
          <div className="window-tabs" role="group" aria-label="Windows this sign-in opened">
            {tabs.map((tab, index) => {
              const name = tab.title || (tab.origin ? domain(tab.origin) : `Window ${index + 1}`);
              return <span key={tab.id} className={`window-tab${tab.active ? " is-active" : ""}`}>
                <button className="window-tab-name" aria-pressed={tab.active} disabled={!canInput || tab.active}
                  aria-label={tab.active ? `${name}, showing now` : `Show ${name}`} title={tab.title} onClick={() => workspace.send({ type: "tab", tabId: tab.id })}>
                  {/* The site first: a window's title is the page's own words. */}
                  <strong>{tab.origin ? domain(tab.origin) : name}</strong>{tab.origin && tab.title ? <small>{tab.title}</small> : null}
                </button>
                <button className="window-tab-close" disabled={!canInput} aria-label={`Close ${name}`} onClick={() => workspace.send({ type: "close-tab", tabId: tab.id })}><X size={15} aria-hidden="true" /></button>
              </span>;
            })}
          </div>
        ) : null}
        {finished || expired ? (
          <div
            className={`browser-state finished ${request.status === "denied" ? "was-denied" : ""}`}
          >
            <div className="state-emblem">
              {request.status === "completed" ? (
                <CheckCheck size={28} />
              ) : request.status === "denied" ? (
                <X size={28} />
              ) : (
                <Clock3 size={28} />
              )}
            </div>
            <h3>
              {request.status === "completed"
                ? "Back in good hands."
                : request.status === "denied"
                  ? "Request declined."
                  : "This request has expired."}
            </h3>
            <p>
              {request.status === "completed"
                ? `${request.agent} can get back to work. Your control of this browser has ended.`
                : request.status === "denied"
                  ? "The agent was notified. No browser access was granted."
                  : "Ask your agent to send a fresh request when you\u2019re ready."}
            </p>
          </div>
        ) : !active ? (
          <div className="browser-state">
            <div className="state-emblem"><LockKeyhole size={26} aria-hidden="true" /></div>
            <h3>{request.savedSession ? "Saved session ready" : "Approve to open the browser"}</h3>
            <p>
              {request.savedSession
                ? "This site has a saved browser session on your computer. Approve to reuse it without typing your password again."
                : "You’ll see the real website and sign in yourself. The agent waits until you hand it back."}
            </p>
            {request.savedSession ? (
              <button
                type="button"
                className="button button-light button-small"
                disabled={busy || wipingSession}
                onClick={() => {
                  const profileId = request.savedSession?.profileId;
                  if (!profileId) return;
                  setWipingSession(true);
                  void workspace.api(`/api/profiles/${encodeURIComponent(profileId)}/revoke`, { method: "POST", body: "{}" })
                    .then(() => setToolNotice("Saved session wiped."))
                    .catch(() => setToolNotice("Could not wipe saved session."))
                    .finally(() => setWipingSession(false));
                }}
              >
                Sign out &amp; wipe session
              </button>
            ) : null}
          </div>
        ) : isDemo ? (
          <div className="browser-state demo-browser">
            <span className="demo-surface-label">
              INTERACTIVE DEMO · NO REAL WEBSITE
            </span>
            <div className="demo-step-icon">
              {demoStep ? <Check size={30} /> : <MousePointer2 size={30} />}
            </div>
            <h3>
              {demoStep ? "That\u2019s the handoff." : "Your phone. Their browser."}
            </h3>
            <p>
              {demoStep
                ? "In a live session, you would now be signed in. Hand control back to let your agent continue."
                : "In a live session, the website appears here. You can tap, scroll, and type directly into its browser."}
            </p>
            {!demoStep ? (
              <button
                className="button button-light"
                onClick={() => setDemoStep(1)}
              >
                Simulate signing in <ArrowRight size={15} />
              </button>
            ) : (
              <span className="demo-success">
                <Check size={14} />
                Demo sign-in complete
              </span>
            )}
            <small>Never enter real credentials in the demo.</small>
          </div>
        ) : workspace.browserPaused ? (
          <div className="browser-state browser-paused">
            <div className="state-emblem"><Pause size={27} aria-hidden="true" /></div>
            <h3>Browser paused</h3>
            <p>Viewing and input are paused. The website may keep running on your computer.</p>
            <p>Your request stays open, and your agent waits for handback. Resume, then choose a field again before typing.</p>
            <button ref={resumeTrigger} className="button button-dark" disabled={!workspace.browserVisible || busy}
              onClick={() => workspace.resumeBrowser(request.id)}>
              <Eye size={16} aria-hidden="true" /> Resume browser
            </button>
          </div>
        ) : workspace.navigationBusy ? (
          <div className="browser-state" role="status">
            <LoaderCircle className="spin" size={28} aria-hidden="true" />
            <h3>Loading website…</h3>
            <p>Waiting for the browser to confirm navigation and show a fresh image. Then choose a field again before typing.</p>
          </div>
        ) : (
          <>
            {showingForm && activeForm ? (
              <LoginFormCard
                formState={activeForm}
                requestUrl={request.url}
                busy={workspace.formBusy}
                disabled={!canInput || busy}
                onSubmit={async (values, expectedOrigin) => {
                  const result = await workspace.submitForm(values, expectedOrigin);
                  if (result.state && ["otp", "signed-in"].includes(result.state.stage)) setManualBrowser(false);
                  return result;
                }}
                onSso={async (provider, expectedOrigin) => {
                  const result = await workspace.startSso(provider, expectedOrigin);
                  if (result.state && ["otp", "signed-in"].includes(result.state.stage)) setManualBrowser(false);
                  return result;
                }}
                onOpenBrowser={() => setManualBrowser(true)}
                canKeepSignedIn={workspace.info?.siteProfilesAvailable === true}
                onHandBack={(keepSignedIn) => onAction(request.id, "complete", keepSignedIn ? { keepSignedIn } : undefined)}
                onFocusForm={onToolFocus}
                onBlurForm={onToolBlur}
              />
            ) : null}
            <div className="remote-screen" ref={stage} hidden={showingForm && !!activeForm}>
              {liveFrame ? <div className="remote-page" style={lift ? { transform: `translateY(${-lift}px)` } : undefined}>
                <RemoteSurface frame={liveFrame} screen={workspace.screen} enabled={!showingForm && canInput} controlIdentity={workspace.connection} display={displaySize} onTap={tapped} selecting={selecting}
                  alt={liveFrame.addressInView
                    ? "Live Chrome window, with its address bar at the top. Tap to click, or swipe inside the image to scroll the website."
                    : liveFrame.gestures
                    ? `Live browser on ${domain(liveFrame.url)}. Touch it as you would the website itself. Pinch with two fingers to zoom.`
                    : `Live browser on ${domain(liveFrame.url)}. Tap to click, or swipe inside the image to scroll the website.`}
                  send={workspace.send} />
              </div> : (
                <div className="browser-state">
                  <LoaderCircle className="spin" size={30} />
                  <h3>
                    {workspace.info?.browserAvailable === false
                      ? "Browser needs a moment."
                      : "Opening your browser\u2026"}
                  </h3>
                  <p>
                    {workspace.info?.browserAvailable === false
                      ? "Check that Chromium is installed and the bridge can reach your agent\u2019s browser."
                      : "Connecting securely to your computer. Your live session will appear here."}
                  </p>
                </div>
              )}
              {taps.map(tap => <span key={tap.id} className="tap-ripple" style={{ left: tap.x, top: tap.y }} aria-hidden="true" />)}
              {/* Floats over the page: a notice must never resize the website. */}
              <p className="tool-notice" role="status" aria-live="polite">{toolNotice}</p>
              {liveFrame && workspace.status !== "connected" ? (
                <div className="reconnect-cover">
                  <LoaderCircle className="spin" size={24} />
                  <span>Reconnecting to your browser…</span>
                </div>
              ) : null}
            </div>
          </>
        )}
        {active &&
        liveFrame &&
        !isDemo &&
        // The form says it itself, and tells a provider's own page apart.
        !showingForm &&
        moved ? (
          <div className="redirect-note">
            <ExternalLink size={14} />
            <span>
              This page moved to <strong>{address.label}</strong>. Check
              the address before entering credentials.
            </span>
          </div>
        ) : null}
      </div>
      {active && !isDemo && workspace.navigationError ? <p className="website-navigation-error" role="alert">{workspace.navigationError}</p> : null}
      {active && !isDemo && workspace.navigationUncertain ? <p className="website-navigation-hint" role="status">Resume and check the website before handing back.</p> : null}
      {active && !isDemo && !expired && !workspace.browserPaused && !showingForm ? (
        <div className="remote-controls">
          {!workspace.navigationBusy && liveFrame && (!workspace.info?.navigationAvailable || !workspace.navigationAvailable) ? (
            <p className="website-navigation-hint">{workspace.info?.navigationAvailable
              ? "Use the website’s own links and buttons in this browser."
              : "Update the bridge on your computer for website Back, Forward and Reload."}</p>
          ) : null}
          <div className="tool-tray">
            <div className="tool-slot" ref={setTray} />
            {showMoreTools ? (
              <div className="more-tools-sheet" id={`more-tools-${request.id}`} role="group" aria-label="More browser tools">
                <div className="more-tools-row">
                  <button className="button button-light button-small" disabled={keyInputBlocked} onClick={() => { void paste(); }}
                    aria-label="Paste this device's clipboard into the page">
                    <ClipboardPaste size={16} aria-hidden="true" /> Paste
                  </button>
                  <button
                    className={`button button-light button-small ${showKeyboard ? "selected" : ""}`}
                    onClick={() => { if (!showKeyboard && showCredentials) { clearLocalInput(); setShowCredentials(false); } setShowKeyboard(!showKeyboard); }}
                    aria-expanded={showKeyboard}
                    aria-controls={showKeyboard ? "remote-text-form" : undefined}
                  >
                    <Keyboard size={16} />
                    Type text
                  </button>
                  {canCopy ? <>
                    <button className={`button button-light button-small ${selecting ? "selected" : ""}`} aria-pressed={selecting} disabled={!canInput}
                      aria-label={selecting ? "Stop selecting text" : "Select text on the page by dragging"} onClick={() => { setSelecting(!selecting); setToolNotice(selecting ? "" : "Drag across text on the page to select it, then choose Copy."); }}>
                      <TextSelect size={16} aria-hidden="true" /> Select
                    </button>
                    <button className="button button-light button-small" disabled={!canInput} onClick={() => { void copy(); }} aria-label="Copy the selected text to this device">
                      <Copy size={16} aria-hidden="true" /> Copy
                    </button>
                  </> : null}
                  <button
                    className={`button button-light button-small ${showMoreKeys ? "selected" : ""}`}
                    aria-expanded={showMoreKeys}
                    aria-controls={showMoreKeys ? moreKeysId : undefined}
                    onClick={() => setShowMoreKeys(!showMoreKeys)}
                  >
                    More keys <ChevronDown size={15} aria-hidden="true" className={showMoreKeys ? "more-keys-chevron expanded" : "more-keys-chevron"} />
                  </button>
                  {workspace.info?.pageControlsAvailable ? <ControlNavigator key={request.id} workspace={workspace} requestId={request.id} enabled={canInput && !workspace.focusBusy} onFocusRequested={() => setText("")} tray={tray} /> : null}
                </div>
                {workspace.info?.siteProfilesAvailable ? (
                  <div className="keep-signed-in-picker" role="group" aria-label="Keep signed in on this computer">
                    <span>Keep signed in:</span>
                    <button type="button" className={`button button-small ${keepSignedInHours === 0 ? "button-dark" : "button-light"}`} aria-pressed={keepSignedInHours === 0} onClick={() => setKeepSignedInHours(0)}>Off</button>
                    <button type="button" className={`button button-small ${keepSignedInHours === 24 ? "button-dark" : "button-light"}`} aria-pressed={keepSignedInHours === 24} onClick={() => setKeepSignedInHours(24)}>24h</button>
                    <button type="button" className={`button button-small ${keepSignedInHours === 168 ? "button-dark" : "button-light"}`} aria-pressed={keepSignedInHours === 168} onClick={() => setKeepSignedInHours(168)}>7d</button>
                  </div>
                ) : null}
                <div className="keyboard-keys" role="group" aria-label="Common browser controls">
                  <button title="Press Tab in browser" aria-label="Press Tab in browser" onClick={() => workspace.send({ type: "key", key: "Tab" })} disabled={!canInput}>Tab</button>
                  <button title="Press Enter in browser" aria-label="Press Enter in browser" onClick={() => workspace.send({ type: "key", key: "Enter" })} disabled={keyInputBlocked}>&#x21b5;</button>
                  <button title="Press Backspace in browser" aria-label="Press Backspace in browser" onClick={() => workspace.send({ type: "key", key: "Backspace" })} disabled={keyInputBlocked}>&#x232b;</button>
                  <button title="Scroll browser up" aria-label="Scroll browser up" onClick={() => workspace.send({ type: "scroll", deltaX: 0, deltaY: -400 })} disabled={!canInput}><ArrowUp size={15} /></button>
                  <button title="Scroll browser down" aria-label="Scroll browser down" onClick={() => workspace.send({ type: "scroll", deltaX: 0, deltaY: 400 })} disabled={!canInput}><ArrowDown size={15} /></button>
                </div>
              </div>
            ) : null}
          {showMoreKeys ? (
              <div className="more-browser-keys" id={moreKeysId} role="group" aria-label="More browser keys">
                <p>Send a key to the browser’s selected control. The scroll buttons above move the page.</p>
                <div className="more-key-grid">
                  {additionalKeys.map(({ key, label }) => {
                    const name = key === "ControlOrMeta+A" ? "Select all in browser" : `Press ${key} in browser`;
                    return <button key={key} title={name} aria-label={name}
                      disabled={!canInput || (key !== "Shift+Tab" && keyInputBlocked)}
                      onClick={() => workspace.send({ type: "key", key })}>{label}</button>;
                  })}
                </div>
              </div>
            ) : null}
            {showCredentials ? (
              <form
                className="credential-form"
                id="credential-form"
                method="post"
                action="#sign-in"
                autoComplete="on"
                onFocus={onToolFocus}
                onBlur={onToolBlur}
                onSubmit={event => { event.preventDefault(); sendCredential(credentialPassword, "Password"); }}
              >
                <div className="credential-form-head">
                  <p>
                    {target?.editable && target.kind === "password"
                      ? "Password field focused. Fill with your password manager, then send Password."
                      : target?.editable && target.kind === "email"
                        ? "Email field focused. Fill with your password manager, then send Username."
                        : "Fill these with your password manager. Tap a field on the page, then send the matching one."}
                  </p>
                  <button
                    type="button"
                    className="icon-button credential-close"
                    aria-label="Close password manager boxes"
                    onClick={toggleCredentials}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </div>
                <div className="guided-pm-bar credential-pm-bar">
                  <small className="credential-site-hint">
                    Search <strong>{siteHost}</strong> in your password manager if it isn’t suggested automatically.
                  </small>
                  <button
                    type="button"
                    className="button button-light button-small"
                    onClick={() => {
                      void navigator.clipboard?.writeText(siteHost).then(() => {
                        setCopiedCredentialSite(true);
                        setTimeout(() => setCopiedCredentialSite(false), 2500);
                      }).catch(() => {
                        setToolNotice(`Search "${siteHost}" in your password manager.`);
                      });
                    }}
                  >
                    {copiedCredentialSite ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                    {copiedCredentialSite ? "Copied" : "Copy site"}
                  </button>
                </div>
                <SavedLogins origin={siteOrigin || null} doubtful={!!doubt} field={tappedField}
                  canSend={!keyInputBlocked} fill={workspace.fillField} onNotice={setToolNotice}
                  boxes={() => ({ username: credentialUser.current?.value ?? "", password: credentialPassword.current?.value ?? "" })}>
                <label htmlFor="credential-username">Username or email</label>
                <div className="input-with-button">
                  <input
                    ref={credentialUser}
                    id="credential-username"
                    name="username"
                    type="text"
                    inputMode={target?.kind === "email" ? "email" : "text"}
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="send"
                    placeholder="Username or email"
                    onInput={() => setHasCredentialUser(Boolean(credentialUser.current?.value))}
                    onChange={() => setHasCredentialUser(Boolean(credentialUser.current?.value))}
                    onKeyDown={event => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        sendCredential(credentialUser, "Username");
                      }
                    }}
                  />
                  <button
                    className={`button button-small ${hasCredentialUser ? "button-accent" : "button-dark"}`}
                    type="button"
                    disabled={keyInputBlocked}
                    aria-label="Send username"
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => sendCredential(credentialUser, "Username")}
                  >
                    Send <ArrowUp size={14} aria-hidden="true" />
                  </button>
                </div>
                <label htmlFor="credential-password">Password</label>
                <div className="input-with-button">
                  <input
                    ref={credentialPassword}
                    id="credential-password"
                    name="password"
                    type="password"
                    autoComplete="current-password"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="send"
                    placeholder="Password"
                    onInput={() => setHasCredentialPassword(Boolean(credentialPassword.current?.value))}
                    onChange={() => setHasCredentialPassword(Boolean(credentialPassword.current?.value))}
                  />
                  <button
                    className={`button button-small ${hasCredentialPassword ? "button-accent" : "button-dark"}`}
                    type="submit"
                    disabled={keyInputBlocked}
                    aria-label="Send password"
                    onMouseDown={event => event.preventDefault()}
                  >
                    Send <ArrowUp size={14} aria-hidden="true" />
                  </button>
                </div>
                <small>Each one goes straight to the page and is cleared here.</small>
                </SavedLogins>
              </form>
            ) : null}
            {showKeyboard ? (
              <form className="remote-text-form" id="remote-text-form" onFocus={onToolFocus} onBlur={onToolBlur} onSubmit={sendText}>
                <label htmlFor="remote-input">
                  Tap a field in the browser, then send text
                </label>
                <div className="input-with-button">
                  <input
                    ref={draftInput}
                    id="remote-input"
                    type={showText ? "text" : "password"}
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="Text to send to the selected field"
                    disabled={!canInput || workspace.focusBlocked}
                  />
                  <button
                    className="button button-dark button-small"
                    type="submit"
                    disabled={!canInput || !text || workspace.focusBlocked}
                  >
                    Send <ArrowUp size={14} />
                  </button>
                </div>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={showText}
                    onChange={(event) => setShowText(event.target.checked)}
                  />
                  Show text
                </label>
                <small>
                  Sent directly to the browser and cleared here. Never saved by
                  Keep Safe.
                </small>
              </form>
            ) : null}
          </div>
          <div className="remote-toolbar browser-dock">
            {workspace.info?.navigationAvailable && (workspace.navigationAvailable || (!liveFrame && !workspace.navigationBusy)) ? (
              <div className="dock-nav" role="group" aria-label="Website navigation">
                <button className="icon-button" aria-label="Back in the website" disabled={!canNavigate} onClick={() => navigate("back")}><ArrowLeft size={18} aria-hidden="true" /></button>
                <button className="icon-button" aria-label="Forward in the website" disabled={!canNavigate} onClick={() => navigate("forward")}><ArrowRight size={18} aria-hidden="true" /></button>
                <button className="icon-button" aria-label="Reload website" disabled={!canNavigate} onClick={() => navigate("reload")}><RotateCw size={16} aria-hidden="true" /></button>
              </div>
            ) : null}
            <div className="remote-toolbar-actions dock-actions">
              <LiveKeyboard ref={keyboard} enabled={canInput && !workspace.focusBlocked} wanted={!!target?.editable && !showCredentials} kind={target?.kind}
                send={workspace.send} onActive={setTyping} />
              <button ref={passwordsTrigger} className={`button button-light button-small ${showCredentials ? "selected" : credentialSuggested ? "is-suggested" : ""}`} aria-expanded={showCredentials}
                aria-controls={showCredentials ? "credential-form" : undefined}
                aria-label="Passwords"
                // Keep focus steady on press so switching from LiveKeyboard does not drop the keyboard before click.
                onMouseDown={event => event.preventDefault()}
                onClick={toggleCredentials}>
                <KeyRound size={16} aria-hidden="true" /> <span className="dock-label">Passwords</span>
              </button>
              <button
                type="button"
                className={`icon-button dock-more${showMoreTools ? " selected" : ""}`}
                aria-label="More browser tools"
                aria-expanded={showMoreTools}
                aria-controls={showMoreTools ? `more-tools-${request.id}` : undefined}
                onClick={() => setShowMoreTools(value => !value)}
              >
                <Ellipsis size={19} aria-hidden="true" />
              </button>
            </div>
          </div>
          <p className="input-hint">Tap the page to click, swipe to scroll. Tap a text field, then type.</p>
        </div>
      ) : null}
      {!finished && !expired ? (
        <>
        <div className="session-actions">
          <button
            ref={denyTrigger}
            className="button button-light"
            onClick={() => setDenyOpen(true)}
            disabled={busy}
          >
            {active ? "End session" : "Decline"}
          </button>
          <button
            className="button button-dark"
            onClick={() => {
              resumeOnOpen.current = active ? null : request.id;
              onAction(
                request.id,
                active ? "complete" : "approve",
                active && keepSignedInHours ? { keepSignedIn: { ttlHours: keepSignedInHours } } : undefined,
              );
            }}
            disabled={
              busy ||
              (active && workspace.navigationBusy) ||
              (active && workspace.navigationUncertain) ||
              (!isDemo && workspace.status !== "connected") ||
              (active && !isDemo && !liveFrame && !workspace.browserPaused)
            }
          >
            {busy ? (
              <LoaderCircle className="spin" size={16} />
            ) : active ? (
              <CheckCheck size={17} />
            ) : (
              <LockKeyhole size={16} />
            )}
            {active ? "Done, hand back" : request.savedSession ? "Approve session reuse" : "Approve & open"}
            {!busy ? <ArrowRight size={16} /> : null}
          </button>
        </div>
        {offline ? (
          <p className="session-offline" role="status">
            <span>
              {workspace.error || (workspace.status === "error"
                ? "This phone is not connected to your computer."
                : `Waiting for your computer to connect. ${active ? "Done" : "Approve"} works once it does.`)}
            </span>
            <button type="button" className="text-link" onClick={workspace.reconnect}>Try again</button>
          </p>
        ) : null}
        </>
      ) : (
        <button className="button button-light closed-back" onClick={onBack}>
          Back to inbox <ArrowRight size={15} />
        </button>
      )}
      {!live ? <p className="session-safety">
        <ShieldCheck size={13} aria-hidden="true" />
        Passwords stay with the website. Cookies stay on your computer.
      </p> : null}
      {denyOpen ? (
        <dialog
          ref={denyDialog}
          className="inline-confirm"
          role="alertdialog"
          aria-modal="true"
          aria-label="Decline this request"
          style={noteKeyboard ? { marginBottom: noteKeyboard.covered, maxHeight: noteKeyboard.room } : undefined}
          onCancel={(event) => {
            event.preventDefault();
            setDenyOpen(false);
          }}
        >
          <h3>
            {active ? "End this browser session?" : "Decline this request?"}
          </h3>
          <p>
            {active
              ? "Your agent will be told the request was denied. Only hand back if you want the agent to continue."
              : "Your agent will be told you declined. You can ask it to send another request later."}
          </p>
          {!canLeaveNote ? null : noteOpen ? (
            <div className="decline-note">
              <label htmlFor="decline-note">Note for your agent</label>
              <textarea
                id="decline-note"
                ref={noteInput}
                rows={3}
                maxLength={DECLINE_NOTE_LIMIT}
                autoComplete="off"
                placeholder="What should it do instead?"
                aria-describedby="decline-note-hint"
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
              <small id="decline-note-hint">
                {isDemo ? "Demo: no agent is sent this." : "Only your agent gets this."} Never put a password or code here.
                {note.length >= DECLINE_NOTE_LIMIT - 100 ? ` ${DECLINE_NOTE_LIMIT - note.length} characters left.` : ""}
              </small>
              <button
                type="button"
                className="text-link"
                onClick={() => {
                  flushSync(() => { setNote(""); setNoteOpen(false); });
                  noteTrigger.current?.focus();
                }}
              >
                Remove note
              </button>
            </div>
          ) : (
            <button
              ref={noteTrigger}
              type="button"
              className="text-link decline-note-add"
              onClick={() => {
                // Focused inside the tap, or a phone keeps its keyboard closed.
                flushSync(() => setNoteOpen(true));
                noteInput.current?.focus();
              }}
            >
              <MessageSquarePlus size={17} aria-hidden="true" /> Add a note for your agent
            </button>
          )}
          <div>
            <button
              ref={denyCancel}
              className="button button-light"
              onClick={() => setDenyOpen(false)}
            >
              Cancel
            </button>
            <button
              className="button button-danger"
              disabled={busy}
              onClick={() => {
                setDenyOpen(false);
                onAction(request.id, "deny", noteText ? { note: noteText } : undefined);
              }}
            >
              {noteText
                ? `${active ? "End session" : "Decline"} and send note`
                : `Yes, ${active ? "end session" : "decline"}`}
            </button>
          </div>
        </dialog>
      ) : null}
    </section>
  );
}
