import { getCountry, stampUrl, countryArtUrl, coverColors } from "@/lib/covers/countries";
import {
  COVER_W,
  COVER_H,
  TITLE_FAMILY,
  DESC_FAMILY,
  TITLE_TRACK,
  DESC_TRACK,
  TITLE_LEAD,
  DESC_ALPHA,
  layoutCover,
  canvasMeasure,
} from "@/lib/covers/coverLayout";

const DESC_FONT = DESC_FAMILY;

/**
 * Loads a font face and resolves only once the browser confirms it's ready to
 * paint (`document.fonts.check`). Retries briefly to ride out a slow woff2 fetch,
 * then falls back to `document.fonts.ready`. Prevents the canvas from drawing with
 * a fallback font (e.g. Comic Sans standing in for Gochi Hand, which reads bold).
 */
async function ensureFont(spec: string): Promise<void> {
  try {
    await document.fonts.load(spec);
    for (let i = 0; i < 20; i++) {
      if (document.fonts.check(spec)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    await document.fonts.ready;
  } catch {
    // Best-effort: fall through and let the canvas draw with whatever is available.
  }
}

/** Resolved Fraunces family (from next/font's CSS variable) for canvas rendering. */
function frauncesFamily(): string {
  if (typeof document === "undefined") return "Georgia, serif";
  const v = getComputedStyle(document.documentElement).getPropertyValue("--font-fraunces").trim();
  return v ? `${v}, Georgia, serif` : "Georgia, serif";
}

/**
 * Renders the chosen cover to a print-ready PNG and returns the raw base64 (no
 * data-URL prefix), for POSTing to the backend export endpoint.
 * - stamp countries: solid bg + stamp + title + description (matches the UI)
 * - legacy jpg countries: the baked-text illustration as-is
 * - otherwise: a solid cover with the title
 */
export async function renderCountryCoverPng(
  country: string | null | undefined,
  title: string,
  description = "",
  bgOverride?: string | null
): Promise<string | undefined> {
  if (typeof document === "undefined") return undefined;
  const def = getCountry(country);
  const stamp = stampUrl(def);
  const art = countryArtUrl(def);
  const colors = coverColors(country, bgOverride);

  const TITLE_FONT = TITLE_FAMILY;
  // Ensure the cover fonts are actually loaded before drawing to canvas. A plain
  // `document.fonts.load` + allSettled only *waits*; it doesn't verify the face is
  // ready, so a slow/failed woff2 fetch would silently draw the description in the
  // Comic Sans fallback (looks bold). Load, then poll `check` so we only proceed
  // once the face is genuinely available.
  await Promise.all([
    ensureFont(`400 ${Math.round(COVER_H * 0.095)}px 'Aloja'`),
    ensureFont(`400 ${Math.round(COVER_H * 0.028)}px 'Gochi Hand'`),
  ]);

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;

  const displayTitle = (title || def?.name || "your trip").toUpperCase();
  const displayDesc = description.trim();

  if (stamp) {
    canvas.width = COVER_W;
    canvas.height = COVER_H;
    const bg = colors.bg;
    const ink = colors.ink;

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, COVER_W, COVER_H);

    // Typography and spacing come from the shared layout so the print matches the preview.
    const img = await loadImage(stamp);
    const L = layoutCover({
      title: displayTitle,
      description: displayDesc,
      stampAspect: img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : undefined,
      measure: canvasMeasure(ctx),
    });

    ctx.fillStyle = ink;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";

    // Tracking is added after every glyph, including the last, so shift right by half a
    // step to keep the text optically centred.
    const titleTrack = L.titlePx * TITLE_TRACK;
    ctx.font = `400 ${L.titlePx}px ${TITLE_FONT}`;
    ctx.letterSpacing = `${titleTrack}px`;
    L.titleLines.forEach((line, i) => {
      ctx.fillText(line, COVER_W / 2 + titleTrack / 2, L.titleTop + i * L.titlePx * TITLE_LEAD);
    });

    if (L.desc) {
      const descTrack = L.descPx * DESC_TRACK;
      ctx.globalAlpha = DESC_ALPHA;
      ctx.font = `400 ${L.descPx}px ${DESC_FONT}`;
      ctx.letterSpacing = `${descTrack}px`;
      ctx.fillText(L.desc, COVER_W / 2 + descTrack / 2, L.descTop);
      ctx.globalAlpha = 1;
    }
    ctx.letterSpacing = "0px";

    ctx.drawImage(img, (COVER_W - L.stampW) / 2, L.stampTop, L.stampW, L.stampH);
  } else if (art) {
    const img = await loadImage(art);
    canvas.width = img.naturalWidth || COVER_W;
    canvas.height = img.naturalHeight || COVER_H;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  } else {
    canvas.width = COVER_W;
    canvas.height = COVER_H;
    const spineColor = colors.spine;
    const ink = colors.ink;
    const grad = ctx.createLinearGradient(0, 0, COVER_W, COVER_H);
    grad.addColorStop(0, spineColor);
    grad.addColorStop(1, "rgba(0,0,0,0.5)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, COVER_W, COVER_H);

    ctx.fillStyle = ink;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.font = `400 ${Math.round(COVER_H * 0.1)}px ${TITLE_FONT}`;
    ctx.fillText(displayTitle, COVER_W / 2, COVER_H * 0.7, COVER_W * 0.82);
    if (displayDesc) {
      ctx.globalAlpha = 0.95;
      ctx.font = `400 ${Math.round(COVER_H * 0.028)}px ${DESC_FONT}`;
      ctx.fillText(displayDesc, COVER_W / 2, COVER_H * 0.77, COVER_W * 0.82);
      ctx.globalAlpha = 1;
    }
  }

  const dataUrl = canvas.toDataURL("image/png");
  return dataUrl.split(",")[1];
}

/**
 * Renders the hardcover BACK page — the cover's background colour with the atlaso
 * wordmark and URL centred in the lower third — as a print-ready PNG (base64, no
 * data-URL prefix). This becomes page 2 of the cover PDF.
 *
 * For partner (B2B) orders, [partnerName] co-brands the wordmark: "atlaso x <partner>",
 * always lowercase.
 */
export async function renderCoverBackPng(
  country: string | null | undefined,
  bgOverride?: string | null,
  partnerName?: string | null
): Promise<string | undefined> {
  if (typeof document === "undefined") return undefined;
  const { bg, ink } = coverColors(country, bgOverride);

  const font = frauncesFamily();
  await Promise.allSettled([
    document.fonts.load(`800 ${Math.round(COVER_H * 0.042)}px ${font}`),
    document.fonts.load(`400 ${Math.round(COVER_H * 0.02)}px ${font}`),
  ]);

  const canvas = document.createElement("canvas");
  canvas.width = COVER_W;
  canvas.height = COVER_H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, COVER_W, COVER_H);

  ctx.fillStyle = ink;
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";

  const partner = partnerName?.trim().toLowerCase();
  const wordmark = partner ? `atlaso x ${partner}` : "atlaso";
  // The plain wordmark is set large; a co-branded one is set smaller so the longer line
  // doesn't dominate the page, and long partner names shrink further to fit (real font
  // scaling, never canvas's horizontal squish), floored just above the URL size.
  let size = Math.round(COVER_H * (partner ? 0.03 : 0.042));
  if (partner) {
    const maxW = COVER_W * 0.66;
    ctx.font = `800 ${size}px ${font}`;
    const w = ctx.measureText(wordmark).width;
    if (w > maxW) size = Math.max(Math.round(COVER_H * 0.022), Math.floor((size * maxW) / w));
  }
  ctx.font = `800 ${size}px ${font}`;
  ctx.fillText(wordmark, COVER_W / 2, COVER_H * 0.79, COVER_W * 0.82);

  ctx.font = `400 ${Math.round(COVER_H * 0.02)}px ${font}`;
  ctx.fillText("www.myatlaso.com", COVER_W / 2, COVER_H * 0.83);

  return canvas.toDataURL("image/png").split(",")[1];
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}
