/**
 * Single source of truth for the stamp cover's typography and spacing, shared by the
 * on-screen preview (`CountryCover.tsx`) and the print export (`renderCountryCover.ts`)
 * so the two can never drift apart.
 *
 * Everything is computed in cover units: a COVER_W x COVER_H face (0.707 portrait).
 * The preview converts to `cqw` (1cqw = COVER_W / 100), the export draws at 1:1.
 */

export const COVER_W = 1414;
export const COVER_H = 2000;

export const TITLE_FAMILY = "'Aloja', 'Roboto Serif', Georgia, serif";
export const DESC_FAMILY = "'Gochi Hand', 'Comic Sans MS', cursive";

/** Tracking, as a fraction of the font size. */
export const TITLE_TRACK = 0.04;
export const DESC_TRACK = 0.02;
/** Line height for a title that wraps onto two lines. */
export const TITLE_LEAD = 1.12;
/** Description opacity: a touch softer than the title so the title clearly leads. */
export const DESC_ALPHA = 0.85;
/** Stamp width as a fraction of the cover width. */
export const STAMP_W_FRAC = 0.38;
/** Width of the stamp art / stamp height for the stock stamps; used until the real image loads. */
export const DEFAULT_STAMP_ASPECT = 0.809;

const TITLE_MAX_W = COVER_W * 0.82;
const DESC_MAX_W = COVER_W * 0.72;
const TITLE_MIN_PX = Math.round(COVER_H * 0.03);
/** Below this, a one-line title reads like the description, so wrap it onto two lines. */
const TITLE_WRAP_BELOW_PX = Math.round(COVER_H * 0.05);
const DESC_PX = Math.round(COVER_H * 0.021);
const DESC_MIN_PX = Math.round(COVER_H * 0.016);
const GAP_TITLE_DESC = COVER_H * 0.026;
const GAP_DESC_STAMP = COVER_H * 0.062;
const GAP_TITLE_STAMP = COVER_H * 0.078;
/** The group is centred, then nudged up so it reads as optically centred. */
const OPTICAL_LIFT = COVER_H * 0.02;

/** Width of `text` set in `family` at `px`, with `trackPx` added after each character. */
export type MeasureText = (text: string, family: string, px: number, trackPx: number) => number;

export interface CoverLayout {
  titleLines: string[];
  titlePx: number;
  titleTop: number;
  desc: string;
  descPx: number;
  descTop: number;
  stampW: number;
  stampH: number;
  stampTop: number;
}

/** Largest size <= `px` (floored at `minPx`) at which `text` fits `maxW`. Never squishes. */
function fitPx(
  measure: MeasureText,
  text: string,
  family: string,
  px: number,
  track: number,
  maxW: number,
  minPx: number
): number {
  for (let i = 0; i < 8; i++) {
    const w = measure(text, family, px, px * track);
    if (w <= maxW || px <= minPx) return px;
    px = Math.max(minPx, Math.floor((px * maxW) / w));
  }
  return px;
}

/** Splits at the word break that makes the longer of the two lines as short as possible. */
function balanceTwoLines(measure: MeasureText, text: string): string[] {
  const words = text.split(" ").filter(Boolean);
  let best: { w: number; lines: string[] } | null = null;
  for (let i = 1; i < words.length; i++) {
    const lines = [words.slice(0, i).join(" "), words.slice(i).join(" ")];
    const w = Math.max(...lines.map((l) => measure(l, TITLE_FAMILY, 100, 100 * TITLE_TRACK)));
    if (!best || w < best.w) best = { w, lines };
  }
  return best ? best.lines : [text];
}

export function layoutCover(opts: {
  title: string;
  description?: string;
  /** stamp image width / height */
  stampAspect?: number;
  measure: MeasureText;
}): CoverLayout {
  const { measure } = opts;
  const title = opts.title.toUpperCase();
  const desc = (opts.description ?? "").trim();
  const aspect = opts.stampAspect && opts.stampAspect > 0 ? opts.stampAspect : DEFAULT_STAMP_ASPECT;

  // Title: a starting size by length, then shrunk until it fits on one line.
  const tl = title.length;
  const base = tl <= 6 ? 0.105 : tl <= 9 ? 0.085 : tl <= 12 ? 0.07 : 0.058;
  let titleLines = [title];
  let titlePx = fitPx(measure, title, TITLE_FAMILY, Math.round(COVER_H * base), TITLE_TRACK, TITLE_MAX_W, TITLE_MIN_PX);

  // Too long to stay readable on one line: two balanced lines instead.
  if (titlePx < TITLE_WRAP_BELOW_PX && title.includes(" ")) {
    titleLines = balanceTwoLines(measure, title);
    const longer = titleLines.reduce((a, b) =>
      measure(a, TITLE_FAMILY, 100, 100 * TITLE_TRACK) >= measure(b, TITLE_FAMILY, 100, 100 * TITLE_TRACK) ? a : b
    );
    titlePx = fitPx(measure, longer, TITLE_FAMILY, Math.round(COVER_H * 0.058), TITLE_TRACK, TITLE_MAX_W, TITLE_MIN_PX);
  }
  const titleH = titlePx + (titleLines.length - 1) * titlePx * TITLE_LEAD;

  const descPx = desc ? fitPx(measure, desc, DESC_FAMILY, DESC_PX, DESC_TRACK, DESC_MAX_W, DESC_MIN_PX) : 0;

  const stampW = COVER_W * STAMP_W_FRAC;
  const stampH = stampW / aspect;

  const descBlock = desc ? GAP_TITLE_DESC + descPx : 0;
  const gapToStamp = desc ? GAP_DESC_STAMP : GAP_TITLE_STAMP;
  const block = titleH + descBlock + gapToStamp + stampH;

  const titleTop = (COVER_H - block) / 2 - OPTICAL_LIFT;
  const descTop = titleTop + titleH + GAP_TITLE_DESC;
  const stampTop = titleTop + titleH + descBlock + gapToStamp;

  return { titleLines, titlePx, titleTop, desc, descPx, descTop, stampW, stampH, stampTop };
}

/** A `MeasureText` backed by a 2D canvas context (browser only). */
export function canvasMeasure(ctx: CanvasRenderingContext2D): MeasureText {
  return (text, family, px, trackPx) => {
    ctx.font = `400 ${px}px ${family}`;
    // Measure without canvas letterSpacing (not in every browser) and add tracking by hand.
    ctx.letterSpacing = "0px";
    return ctx.measureText(text).width + trackPx * text.length;
  };
}

/**
 * Rough width estimate for when no canvas or font is available yet (server render, first
 * paint). Close enough that the preview doesn't visibly jump once real metrics arrive.
 */
export const estimateMeasure: MeasureText = (text, family, px, trackPx) => {
  const perChar = family === TITLE_FAMILY ? 0.62 : 0.47;
  return text.length * (px * perChar + trackPx);
};
