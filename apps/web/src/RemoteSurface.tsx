import { useLayoutEffect, type RefObject } from "react";
import { ClassicSurface } from "./ClassicSurface";
import { GestureSurface } from "./GestureSurface";
import type { Screen } from "./screen";
import type { BrowserFrame, Workspace } from "./workspace";

export interface SurfaceProps {
  frame: BrowserFrame;
  /** Where the page image comes from. */
  screen: Screen;
  enabled: boolean;
  controlIdentity: unknown;
  alt: string;
  send: Workspace["send"];
  /** Displayed size in CSS pixels, chosen by the stage so the image fills it. */
  display?: { width: number; height: number };
  /** A finger drags like a mouse, so it selects text instead of scrolling. */
  selecting?: boolean;
  /** Called for every accepted tap, with viewport coordinates for local feedback. */
  onTap?: (point: { clientX: number; clientY: number }) => void;
}

/** Puts each new image straight into the element and blits hardware-decoded
 * H.264 VideoFrames directly onto the overlay canvas. Both live outside React
 * state so 60fps streaming never triggers React re-renders. */
export function useScreenImage(
  image: RefObject<HTMLImageElement | null>,
  screen: Screen,
  canvas?: RefObject<HTMLCanvasElement | null>,
) {
  useLayoutEffect(() => {
    // Decoded already: painting it in the same frame is free and never blank.
    if (image.current) image.current.decoding = "sync";
    const show = (source: string | null) => {
      if (image.current && source) image.current.src = source;
      if (!source && canvas?.current) canvas.current.hidden = true;
    };
    show(screen.current());
    const offImage = screen.subscribe(show);
    let ctx: CanvasRenderingContext2D | null = null;
    let ctxCanvas: HTMLCanvasElement | null = null;
    const offVideo = canvas && typeof screen.subscribeVideo === "function"
      ? screen.subscribeVideo(paint => {
          const el = canvas.current;
          if (!el) return;
          if (!paint) { el.hidden = true; return; }
          if (el.width !== paint.cropWidth || el.height !== paint.cropHeight) {
            el.width = paint.cropWidth;
            el.height = paint.cropHeight;
          }
          if (ctxCanvas !== el) {
            ctxCanvas = el;
            ctx = el.getContext("2d", { alpha: false });
          }
          if (!ctx) return;
          ctx.drawImage(
            paint.frame,
            0, 0, paint.cropWidth, paint.cropHeight,
            0, 0, el.width, el.height,
          );
          if (el.hidden) el.hidden = false;
        })
      : () => {};
    return () => { offVideo(); offImage(); };
  }, [image, canvas, screen]);
}

/** The live page. A browser that takes raw gestures behaves like the phone's
 * own: the website sees the finger and decides what a drag means. */
export function RemoteSurface(props: SurfaceProps) {
  return props.frame.gestures ? <GestureSurface {...props} /> : <ClassicSurface {...props} />;
}
