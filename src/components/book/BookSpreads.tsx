"use client";

// The book's spreads and pages as the customer preview draws them. Shared by the customer preview
// (editable) and the read-only internal book view, so both always render a book identically.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { getPhotoImageUrl, updateSlotOffset, updateSlotRotation, updateSlotZoom, type Book, type PageData, type PhotoSlot } from "@/lib/api";
import { activeLayoutId, LAYOUT_OPTIONS, type LayoutRect } from "@/lib/layouts";
import { track } from "@/lib/analytics";
import CountryCover from "@/components/covers/CountryCover";

/**
 * Saves an edit in the background. `key` names what the edit writes (e.g. "pageId:2:zoom") so an
 * older failed save is dropped instead of retried once a newer edit to the same thing exists.
 */
export type PersistEdit = (key: string | null, save: () => Promise<unknown>) => void;

const noop = () => {};
const noPersist: PersistEdit = () => {};

/**
 * Groups pages into on-screen spreads: the cover alone (index 0, no pages), the first page alone
 * (it opens on the right), then facing pairs, then the last page alone. When the middle has an odd
 * count, one single page sits just before the last. Two-page spreads are always contiguous.
 */
export function buildSpreads(pages: PageData[]): PageData[][] {
  const spreads: PageData[][] = [[]];
  if (pages.length === 1) {
    spreads.push([pages[0]]);
  } else if (pages.length >= 2) {
    spreads.push([pages[0]]);
    let i = 1;
    while (i <= pages.length - 2) {
      if (i + 1 <= pages.length - 2) {
        spreads.push([pages[i], pages[i + 1]]);
        i += 2;
      } else {
        spreads.push([pages[i]]);
        i += 1;
      }
    }
    spreads.push([pages[pages.length - 1]]);
  }
  return spreads;
}

/**
 * The open book: two trim-size pages side by side with a dashed centre gutter. Children are spreads,
 * each positioned with [SPREAD_INSET_STYLE] inside the frame's padding.
 */
export function SpreadFrame({ frameRef, gutter, children }: { frameRef?: Ref<HTMLDivElement>; gutter: boolean; children: ReactNode }) {
  return (
    <div ref={frameRef} style={{
      position: "relative",
      // Match the print trim exactly: two 496.8×705.6pt pages side by side. content-box so
      // the 10px padding doesn't distort the inner (inset: 10) spread's aspect — otherwise
      // the on-screen crop differs from the PDF.
      boxSizing: "content-box",
      aspectRatio: "993.6 / 705.6",
      boxShadow: "0 24px 60px rgba(0,0,0,0.45), 0 2px 6px rgba(0,0,0,0.3)",
      borderRadius: 8,
      overflow: "hidden",
      background: "var(--sb-cream)",
      padding: 10,
      width: "calc(100% - 20px)",
    }}>
      {/* Dashed center gutter (hidden on the cover spread) */}
      {gutter && (
        <div style={{
          position: "absolute", top: 10, bottom: 10, left: "50%",
          width: 0, borderLeft: "1.5px dashed rgba(38,34,32,0.28)",
          transform: "translateX(-50%)", zIndex: 2, pointerEvents: "none",
        }} />
      )}
      {children}
    </div>
  );
}

/** Positions one spread inside [SpreadFrame]. */
export const SPREAD_INSET_STYLE = { position: "absolute", inset: 10, display: "flex", borderRadius: 3, overflow: "hidden" } as const;

/**
 * One spread's contents: the cover alone, the first page on the right of a blank left page, two
 * facing pages, or a single page on the left (the last page, or an odd one before it).
 * [renderPage] draws a page; the caller decides whether it's editable.
 */
export function SpreadPages({ spread, isCover, isFirstInterior, book, renderPage }: {
  spread: PageData[];
  isCover: boolean;
  isFirstInterior: boolean;
  book: Pick<Book, "coverCountry" | "title" | "subtitle" | "coverPaletteId">;
  renderPage: (page: PageData) => ReactNode;
}) {
  const sp = spread;
  const isDoubleSp = sp.length === 2;
  return (
    <>
    {isCover ? (
      <div style={{ flex: 1, position: "relative", overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--sb-cream)" }}>
        <CountryCover country={book.coverCountry} title={book.title} description={book.subtitle ?? ""} bg={book.coverPaletteId ?? null} spine={false} style={{ height: "96%", aspectRatio: "0.707" }} />
      </div>
    ) : isDoubleSp ? (
      <>
        <div style={{ flex: 1, position: "relative", overflow: "hidden", boxShadow: "inset -6px 0 12px rgba(38,34,32,0.08)" }}>
          {renderPage(sp[0])}
        </div>
        <div style={{ flex: 1, position: "relative", overflow: "hidden", boxShadow: "inset 6px 0 12px rgba(38,34,32,0.06)" }}>
          {renderPage(sp[1])}
        </div>
      </>
    ) : isFirstInterior ? (
      // Opening the book: blank left page, first photo starts on the right.
      <>
        <BlankPage />
        <div style={{ flex: 1, position: "relative", overflow: "hidden", boxShadow: "inset 6px 0 12px rgba(38,34,32,0.06)" }}>
          {renderPage(sp[0])}
        </div>
      </>
    ) : (
      <>
        <div style={{ flex: 1, position: "relative", overflow: "hidden", boxShadow: "inset -6px 0 12px rgba(38,34,32,0.08)" }}>
          {renderPage(sp[0])}
        </div>
        <BlankPage />
      </>
    )}
    </>
  );
}

/** Base look of a spread thumbnail in the left rail; [active] outlines the spread on screen. */
export function spreadThumbStyle(active: boolean): CSSProperties {
  return {
    aspectRatio: "993.6 / 705.6",
    flexShrink: 0,
    borderRadius: 6,
    overflow: "hidden",
    position: "relative",
    border: `2px solid ${active ? "var(--sb-gold)" : "transparent"}`,
    transition: "border-color 0.15s, transform 0.15s, opacity 0.15s",
    display: "flex",
    background: "var(--sb-cream)",
  };
}

/** A spread thumbnail's contents: its page label and a small picture of each half. */
export function SpreadThumbContent({ spread, isCover, isFirstInterior, book, tripId, photoUrls }: {
  spread: PageData[];
  isCover: boolean;
  isFirstInterior: boolean;
  book: Pick<Book, "coverCountry" | "title" | "subtitle" | "coverPaletteId">;
  tripId: string;
  photoUrls: Record<string, string>;
}) {
  const sp = spread;
  const firstInterior = isFirstInterior;
  const leftPage = sp[0];
  const rightPage = sp[1];
  const label = isCover ? "CV" : sp.length === 2
    ? `${sp[0].pageNumber}-${sp[1].pageNumber}`
    : `${sp[0].pageNumber}`;
  const thumbUrls = photoUrls;
  return (
    <>
            <div style={{ position: "absolute", top: 2, left: 3, fontSize: 9, color: "var(--sb-cream)", fontWeight: 700, background: "rgba(20,17,15,0.7)", padding: "1px 5px", borderRadius: 3, zIndex: 1, fontFamily: "var(--font-dm-sans)" }}>
              {label}
            </div>
            {isCover ? (
              <div style={{ flex: 1, overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--sb-cream)" }}>
                <CountryCover country={book.coverCountry} title={book.title} description={book.subtitle ?? ""} bg={book.coverPaletteId ?? null} spine={false} style={{ height: "88%", aspectRatio: "0.707" }} />
              </div>
            ) : firstInterior ? (
              // First interior page opens on the right, blank on the left.
              <>
                <ThumbHalf page={undefined} tripId={tripId} photoUrls={thumbUrls} />
                <ThumbHalf page={leftPage} tripId={tripId} photoUrls={thumbUrls} />
              </>
            ) : (
              <>
                <ThumbHalf page={leftPage} tripId={tripId} photoUrls={thumbUrls} />
                <ThumbHalf page={rightPage} tripId={tripId} photoUrls={thumbUrls} />
              </>
            )}
    </>
  );
}

/** Previous / next arrows and "Spread N of M" under the book. */
export function SpreadNav({ current, total, onPrev, onNext }: { current: number; total: number; onPrev: () => void; onNext: () => void }) {
  const currentSpread = current;
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 24, maxWidth: 680, margin: "24px auto 0" }}>
      <button
        onClick={onPrev}
        disabled={currentSpread === 0}
        style={{
          width: 42, height: 42, borderRadius: "50%",
          border: "1px solid #5a5249", background: "transparent",
          display: "flex", alignItems: "center", justifyContent: "center",
          cursor: currentSpread === 0 ? "not-allowed" : "pointer",
          opacity: currentSpread === 0 ? 0.4 : 1,
          fontSize: 16, color: "var(--sb-gold)",
          transition: "background 0.15s, transform 0.15s",
        }}
      >
        ←
      </button>
      <div style={{ fontFamily: "var(--font-dm-sans)", fontSize: 14, color: "var(--sb-muted)" }}>
        Spread <strong style={{ color: "var(--sb-cream)", fontWeight: 700 }}>{currentSpread + 1}</strong> of {total}
      </div>
      <button
        onClick={onNext}
        disabled={currentSpread === total - 1}
        style={{
          width: 42, height: 42, borderRadius: "50%",
          border: "1px solid #5a5249", background: "transparent",
          display: "flex", alignItems: "center", justifyContent: "center",
          cursor: currentSpread === total - 1 ? "not-allowed" : "pointer",
          opacity: currentSpread === total - 1 ? 0.4 : 1,
          fontSize: 16, color: "var(--sb-gold)",
          transition: "background 0.15s, transform 0.15s",
        }}
      >
        →
      </button>
    </div>
  );
}

export function ThumbHalf({ page, tripId, photoUrls }: { page: PageData | undefined; tripId: string; photoUrls: Record<string, string> }) {
  if (!page) return <div style={{ flex: 1, background: "var(--sb-panel-2)" }} />;
  const firstSlot = page.slots?.[0];
  if (!firstSlot) return <div style={{ flex: 1, background: "var(--sb-panel-2)" }} />;
  return (
    <div style={{ flex: 1, overflow: "hidden", position: "relative", background: "var(--sb-panel-2)" }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={photoUrls[firstSlot.photoId] ?? getPhotoImageUrl(tripId, firstSlot.photoId)}
        alt=""
        loading="lazy"
        decoding="async"
        style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
      />
    </div>
  );
}

export function BlankPage() {
  return (
    <div style={{ flex: 1, background: "var(--sb-cream)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <div style={{ textAlign: "center", color: "rgba(38,34,32,0.34)", fontFamily: "var(--font-dm-sans)" }}>
        <div style={{ fontSize: 11, letterSpacing: "0.28em", textTransform: "uppercase", fontWeight: 700 }}>Blank page</div>
        <div style={{ fontSize: 10.5, marginTop: 6, letterSpacing: "0.02em", lineHeight: 1.4 }}>Left empty by design so<br />your spreads sit evenly</div>
      </div>
    </div>
  );
}

export function PageRenderer({
  page, tripId, photoUrls, thumbUrls, onImageError, photoDims, readOnly = false,
  onOffsetSaved = noop, onZoomSaved = noop, onRotationSaved = noop, onReplace = noop, onChangeLayout = noop,
  unusedCount = 0, busy = false, onSwapStart = noop, swapFrom = null, swapTarget = null, persistEdit = noPersist, resyncVersion = 0,
  nudgeLayout = false, selectedSlot = null, onSelectSlot = noop, toolbarEl = null,
}: {
  page: PageData;
  tripId: string;
  photoUrls: Record<string, string>;
  /** Small variants, shown instantly while the full image downloads (and kept if it fails). */
  thumbUrls?: Record<string, string>;
  /** A full image failed to load: the owner should fetch fresh image URLs (they're presigned, 1h). */
  onImageError?: () => void;
  photoDims: Record<string, { width: number; height: number }>;
  /** Render the page exactly as the customer sees it, with every editing control and gesture off. */
  readOnly?: boolean;
  onOffsetSaved?: (pageId: string, slotIndex: number, offsetX: number, offsetY: number) => void;
  onZoomSaved?: (pageId: string, slotIndex: number, zoomScale: number) => void;
  onRotationSaved?: (pageId: string, slotIndex: number, rotation: number) => void;
  onReplace?: (pageId: string, slotIndex: number, currentPhotoId: string) => void;
  onChangeLayout?: (pageId: string, layout: string) => void;
  unusedCount?: number;
  busy?: boolean;
  onSwapStart?: (from: { pageId: string; index: number; photoId: string }, x: number, y: number) => void;
  swapFrom?: { pageId: string; index: number; photoId: string } | null;
  swapTarget?: { pageId: string; index: number } | null;
  persistEdit?: PersistEdit;
  resyncVersion?: number;
  /** Pulse this page's Layout button with a hint (idle nudge). */
  nudgeLayout?: boolean;
  /** Touch devices: the photo selected for editing (null = none) and how to change it. */
  selectedSlot?: { pageId: string; index: number } | null;
  onSelectSlot?: (slot: { pageId: string; index: number } | null) => void;
  /** Touch devices: element below the book where the selected photo renders its toolbar. */
  toolbarEl?: HTMLElement | null;
}) {
  const [hover, setHover] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  return (
    <div
      onMouseEnter={readOnly ? undefined : () => setHover(true)}
      onMouseLeave={readOnly ? undefined : () => { setHover(false); setPickerOpen(false); }}
      style={{ position: "relative", background: "var(--sb-cream)", width: "100%", height: "100%" }}
    >
      {page.slots.map((slot: PhotoSlot, i: number) => (
        <SlotRenderer
          // resyncVersion in the key remounts slots after a reload, so their local framing state
          // is rebuilt from the server rather than keeping an edit that failed to save.
          key={`${slot.photoId}:${resyncVersion}`}
          slot={slot} tripId={tripId} photoUrls={photoUrls} thumbUrls={thumbUrls} onImageError={onImageError} photoDim={photoDims[slot.photoId]} pageId={page.id} index={i}
          readOnly={readOnly}
          persistEdit={persistEdit}
          onOffsetSaved={onOffsetSaved} onZoomSaved={onZoomSaved} onRotationSaved={onRotationSaved} onReplace={onReplace}
          onSwapStart={onSwapStart}
          swapActive={!!swapFrom}
          isSwapSource={swapFrom?.pageId === page.id && swapFrom?.index === i}
          isSwapTarget={swapTarget?.pageId === page.id && swapTarget?.index === i}
          touchSelected={selectedSlot?.pageId === page.id && selectedSlot?.index === i}
          onTouchSelect={() => onSelectSlot({ pageId: page.id, index: i })}
          onTouchDeselect={() => onSelectSlot(null)}
          toolbarEl={toolbarEl}
        />
      ))}
      {!readOnly && <LayoutControl
        visible={hover || pickerOpen}
        open={pickerOpen}
        busy={busy}
        currentLayout={page.layout}
        currentCount={page.slots.length}
        unusedCount={unusedCount}
        nudge={nudgeLayout}
        onToggle={() => setPickerOpen((o) => !o)}
        onPick={(layout) => { setPickerOpen(false); onChangeLayout(page.id, layout); }}
      />}
      {busy && (
        <div style={{ position: "absolute", inset: 0, zIndex: 6, background: "rgba(243,234,216,0.55)", display: "flex", alignItems: "center", justifyContent: "center" }}>
          <div style={{ width: 26, height: 26, border: "2px solid rgba(38,34,32,0.2)", borderTopColor: "var(--sb-red)", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
        </div>
      )}
    </div>
  );
}

/** Small mini-diagram of a layout's slot arrangement, drawn from normalised rects. */
function LayoutDiagram({ rects, active }: { rects: LayoutRect[]; active: boolean }) {
  return (
    <div style={{ position: "relative", width: 34, height: 22, background: "#e7ddca", borderRadius: 3, overflow: "hidden", flexShrink: 0 }}>
      {rects.map((r, i) => (
        <div
          key={i}
          style={{
            position: "absolute",
            left: `${r.x * 100}%`, top: `${r.y * 100}%`,
            width: `${r.w * 100}%`, height: `${r.h * 100}%`,
            background: active ? "var(--sb-red)" : "#9a8f7d",
            border: "0.5px solid #e7ddca",
          }}
        />
      ))}
    </div>
  );
}

/** Hover-revealed "Layout" button + popover of layout options, anchored to a page's top-left. */
/**
 * False on touch-only devices (phones/tablets): nothing there hovers, so hover-revealed edit
 * controls would never appear. Callers show those controls at all times instead.
 */
function subscribeHover(onChange: () => void) {
  const mq = window.matchMedia("(hover: hover)");
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}
export function useCanHover(): boolean {
  return useSyncExternalStore(subscribeHover, () => window.matchMedia("(hover: hover)").matches, () => true);
}

/** Opacity for the primary edit buttons (Layout, Replace): always on screen so people know the page
 *  is editable, dimmed until hovered on desktop, full strength on touch. */
const primaryOpacity = (hovered: boolean, canHover: boolean) => (hovered || !canHover ? 1 : 0.6);

function LayoutControl({ visible, open, busy, currentLayout, currentCount, unusedCount, onToggle, onPick, nudge = false }: {
  visible: boolean;
  open: boolean;
  busy: boolean;
  currentLayout: string;
  currentCount: number;
  unusedCount: number;
  onToggle: () => void;
  onPick: (layout: string) => void;
  /** Pulse the button with a hint bubble (idle nudge for people who haven't edited yet). */
  nudge?: boolean;
}) {
  const activeId = activeLayoutId(currentLayout);
  const canHover = useCanHover();
  return (
    // Stop mousedown from reaching the slot drag layer underneath.
    <div onMouseDown={(e) => e.stopPropagation()} style={{ position: "absolute", top: 6, left: 6, zIndex: 5 }}>
      <button
        data-onboard="layout"
        onClick={(e) => { e.stopPropagation(); onToggle(); }}
        title="Change this page's layout"
        style={{
          display: "flex", alignItems: "center", gap: 4,
          padding: "4px 10px", fontSize: 11, fontWeight: 800,
          background: open ? "var(--sb-gold)" : "rgba(20,17,15,0.72)",
          color: open ? "var(--sb-bg-deep)" : "var(--sb-cream)",
          border: "none", borderRadius: 999, cursor: "pointer",
          fontFamily: "var(--font-bricolage)",
          boxShadow: "0 2px 6px rgba(0,0,0,0.35)",
          opacity: primaryOpacity(visible || nudge, canHover), transition: "opacity 0.15s",
        }}
        className={nudge ? "layout-nudge" : undefined}
      >
        ▦ Layout
      </button>
      {nudge && !open && (
        <div role="tooltip" style={{
          position: "absolute", top: "calc(100% + 8px)", left: 0, zIndex: 7, width: 190,
          padding: "8px 10px", borderRadius: 10, background: "var(--sb-gold)", color: "var(--sb-bg-deep)",
          fontSize: 12, fontWeight: 700, lineHeight: 1.35, fontFamily: "var(--font-dm-sans)",
          boxShadow: "0 10px 24px rgba(0,0,0,0.4)", pointerEvents: "none",
        }}>
          {canHover ? "Click" : "Tap"} to change this page&apos;s layout: fit more photos, or go full-page.
        </div>
      )}
      {open && (
        <div style={{
          position: "absolute", top: "calc(100% + 6px)", left: 0, zIndex: 7,
          width: 188, padding: 8,
          background: "var(--sb-panel)", border: "1px solid #46403a", borderRadius: 12,
          boxShadow: "0 16px 40px rgba(0,0,0,0.5)",
          display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6,
        }}>
          {LAYOUT_OPTIONS.map((opt) => {
            const isActive = opt.id === activeId;
            // Growing needs (opt.photos - currentCount) spare photos; shrinking/same never blocks.
            const disabled = opt.photos - currentCount > unusedCount;
            return (
              <button
                key={opt.id}
                disabled={disabled || busy}
                onClick={(e) => { e.stopPropagation(); if (!disabled && !busy) onPick(opt.id); }}
                title={disabled ? "Not enough spare photos for this layout" : opt.label}
                style={{
                  display: "flex", flexDirection: "column", alignItems: "center", gap: 5,
                  padding: "8px 4px",
                  background: isActive ? "var(--sb-panel-2)" : "transparent",
                  border: `1px solid ${isActive ? "var(--sb-gold)" : "#46403a"}`,
                  borderRadius: 8,
                  cursor: disabled || busy ? "not-allowed" : "pointer",
                  opacity: disabled ? 0.4 : 1,
                }}
              >
                <LayoutDiagram rects={opt.rects} active={isActive} />
                <span style={{ fontSize: 10, fontWeight: 700, color: "var(--sb-cream)", fontFamily: "var(--font-dm-sans)", lineHeight: 1.1, textAlign: "center" }}>
                  {opt.label}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Touch-device edit toolbar for the selected photo. Lives below the book, so its buttons are full
 *  size whatever the photo's size, instead of being squeezed (and cut off) inside small grid photos. */
function TouchPhotoToolbar({ zoom, canZoomOut, canZoomIn, canReset, onReplace, onRotate, onZoomOut, onZoomIn, onReset, onDone }: {
  zoom: number; canZoomOut: boolean; canZoomIn: boolean; canReset: boolean;
  onReplace: () => void; onRotate: () => void; onZoomOut: () => void; onZoomIn: () => void; onReset: () => void; onDone: () => void;
}) {
  const actions: { icon: string; label: string; onClick: () => void; enabled: boolean; primary?: boolean }[] = [
    { icon: "⇄", label: "Replace", onClick: onReplace, enabled: true, primary: true },
    { icon: "⟳", label: "Rotate", onClick: onRotate, enabled: true },
    { icon: "−", label: "Zoom out", onClick: onZoomOut, enabled: canZoomOut },
    { icon: "+", label: "Zoom in", onClick: onZoomIn, enabled: canZoomIn },
    { icon: "↺", label: "Reset", onClick: onReset, enabled: canReset },
  ];
  return (
    <div data-touch-toolbar style={{ background: "var(--sb-panel)", border: "1px solid #46403a", borderRadius: 16, padding: 12, fontFamily: "var(--font-dm-sans)" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
        <span style={{ fontSize: 12, fontWeight: 800, letterSpacing: "0.14em", textTransform: "uppercase", color: "var(--sb-gold)" }}>Editing photo</span>
        <button onClick={onDone} style={{ background: "transparent", border: "1px solid #5a5249", borderRadius: 999, color: "var(--sb-cream)", fontSize: 13, fontWeight: 800, padding: "6px 14px", cursor: "pointer", fontFamily: "var(--font-bricolage)" }}>
          Done
        </button>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: 6 }}>
        {actions.map((a) => (
          <button
            key={a.label}
            onClick={a.onClick}
            disabled={!a.enabled}
            style={{
              minHeight: 56, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 3,
              background: a.primary ? "var(--sb-red)" : "var(--sb-panel-2)", border: "none", borderRadius: 12,
              color: "var(--sb-cream)", cursor: a.enabled ? "pointer" : "default", opacity: a.enabled ? 1 : 0.35,
              fontFamily: "var(--font-bricolage)", padding: "6px 2px",
            }}
          >
            <span style={{ fontSize: 20, fontWeight: 800, lineHeight: 1 }}>{a.icon}</span>
            <span style={{ fontSize: 11, fontWeight: 700, lineHeight: 1.1, whiteSpace: "nowrap" }}>{a.label}</span>
          </button>
        ))}
      </div>
      <div style={{ marginTop: 10, fontSize: 12, color: "var(--sb-muted)", textAlign: "center" }}>
        Drag the photo to reframe it{zoom > 1 ? ` · zoom ${Number(zoom.toFixed(2))}×` : ""}
      </div>
    </div>
  );
}

function SlotRenderer({ slot, tripId, photoUrls, thumbUrls, onImageError, photoDim, pageId, index, readOnly, persistEdit, onOffsetSaved, onZoomSaved, onRotationSaved, onReplace, onSwapStart, swapActive, isSwapSource, isSwapTarget, touchSelected = false, onTouchSelect, onTouchDeselect, toolbarEl }: {
  slot: PhotoSlot; tripId: string; photoUrls: Record<string, string>; thumbUrls?: Record<string, string>; onImageError?: () => void; photoDim?: { width: number; height: number }; pageId: string; index: number;
  readOnly: boolean;
  persistEdit: PersistEdit;
  onOffsetSaved: (pageId: string, slotIndex: number, offsetX: number, offsetY: number) => void;
  onZoomSaved: (pageId: string, slotIndex: number, zoomScale: number) => void;
  onRotationSaved: (pageId: string, slotIndex: number, rotation: number) => void;
  onReplace: (pageId: string, slotIndex: number, currentPhotoId: string) => void;
  onSwapStart: (from: { pageId: string; index: number; photoId: string }, x: number, y: number) => void;
  swapActive: boolean;
  isSwapSource: boolean;
  isSwapTarget: boolean;
  /** Touch devices: this photo is selected for editing (its toolbar shows below the book). */
  touchSelected?: boolean;
  onTouchSelect?: () => void;
  onTouchDeselect?: () => void;
  /** Touch devices: where the selected photo renders its edit toolbar (outside the book). */
  toolbarEl?: HTMLElement | null;
}) {
  const ZOOM_MIN = 1;
  const ZOOM_MAX = 3;
  const ZOOM_STEP = 0.25;
  // Printed page size in points, mirrored from the backend PdfRenderer (6.9in x 9.8in), for the DPI check.
  const PAGE_W_PT = 496.8;
  const PAGE_H_PT = 705.6;
  const MIN_PRINT_DPI = 150;
  const containerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const dragging = useRef(false);
  const mouseMoved = useRef(false); // a click without movement must not save (or count as) a reframe
  const lastPos = useRef({ x: 0, y: 0 });
  const offsetRef = useRef({ x: slot.offsetX ?? 0.5, y: slot.offsetY ?? 0.5 });
  const [displayOffset, setDisplayOffset] = useState({ x: slot.offsetX ?? 0.5, y: slot.offsetY ?? 0.5 });
  // Zoom-in factor (1 = cover-fit). Kept in a ref too so the drag handler's overflow math and the
  // debounced save always read the live value without re-subscribing the listeners.
  const [zoom, setZoom] = useState(slot.zoomScale ?? 1);
  const zoomRef = useRef(slot.zoomScale ?? 1);
  const zoomSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Rotation in degrees (0/90/180/270). The PDF rotates the bitmap then cover-fits, so the preview
  // computes a rotate-then-cover-fit layout (below) rather than a plain CSS rotate over object-fit.
  const [rotation, setRotation] = useState(((slot.rotation % 360) + 360) % 360);
  const rotationRef = useRef(((slot.rotation % 360) + 360) % 360);
  // The slot's on-screen pixel size, needed to lay out a rotated image so it still covers the box.
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [loaded, setLoaded] = useState(false);
  const [hover, setHover] = useState(false);
  const canHover = useCanHover();
  // Touch devices get no per-photo buttons (they don't fit small grid photos): tap a photo to select
  // it, then edit from a full-size toolbar below the book, and drag the selected photo to reframe it.
  const touchMode = !canHover && !readOnly;
  const touchDrag = useRef<{ id: number; moved: boolean } | null>(null);
  // Full-size image: ~1 MB straight from S3, so it can be slow or fail (network blip, or its presigned
  // URL expired). The thumbnail shows until it arrives, and stays if it fails, instead of an endless shimmer.
  const src = photoUrls[slot.photoId] ?? getPhotoImageUrl(tripId, slot.photoId);
  const thumb = thumbUrls?.[slot.photoId];
  // Failure is tracked per URL, so a fresh URL (after the owner refetched) gets a clean attempt.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const failed = failedSrc === src;
  const askedForFreshUrls = useRef(false);
  const handleImgError = () => {
    setFailedSrc(src);
    if (!askedForFreshUrls.current) {
      askedForFreshUrls.current = true;
      onImageError?.();
    }
  };
  const showFull = loaded && !failed;

  const pw = photoDim?.width ?? 0;
  const ph = photoDim?.height ?? 0;

  // Measure the slot box before paint so a rotated image lays out correctly on first render.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragging.current = true;
    mouseMoved.current = false;
    lastPos.current = { x: e.clientX, y: e.clientY };
  }, []);

  // Apply a new zoom: clamp, update UI immediately, and debounce the persist. The offset is left
  // as-is (zoom anchors on it); the backend re-clamps to the same range.
  const applyZoom = useCallback((nextZoom: number) => {
    const z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(nextZoom * 100) / 100));
    if (z === zoomRef.current) return;
    zoomRef.current = z;
    setZoom(z);
    if (zoomSaveTimer.current) clearTimeout(zoomSaveTimer.current);
    zoomSaveTimer.current = setTimeout(() => {
      track("book_edited", { type: "zoom", zoom: z, surface: canHover ? "desktop" : "touch" });
      onZoomSaved(pageId, index, z);
      persistEdit(`${pageId}:${index}:zoom`, () => updateSlotZoom(pageId, index, z));
    }, 400);
  }, [pageId, index, onZoomSaved, persistEdit, canHover]);

  // Rotate a further 90° clockwise, matching the backend's bitmap rotation.
  const rotate90 = useCallback(() => {
    const next = (rotationRef.current + 90) % 360;
    rotationRef.current = next;
    setRotation(next);
    track("book_edited", { type: "rotate", surface: canHover ? "desktop" : "touch" });
    onRotationSaved(pageId, index, next);
    persistEdit(`${pageId}:${index}:rotation`, () => updateSlotRotation(pageId, index, next));
  }, [pageId, index, onRotationSaved, persistEdit, canHover]);

  // Restore default framing: recenter, zoom 1, no rotation.
  const resetFraming = useCallback(() => {
    track("book_edited", { type: "reset", surface: canHover ? "desktop" : "touch" });
    offsetRef.current = { x: 0.5, y: 0.5 };
    setDisplayOffset({ x: 0.5, y: 0.5 });
    zoomRef.current = 1;
    setZoom(1);
    rotationRef.current = 0;
    setRotation(0);
    onOffsetSaved(pageId, index, 0.5, 0.5);
    onZoomSaved(pageId, index, 1);
    onRotationSaved(pageId, index, 0);
    persistEdit(`${pageId}:${index}:offset`, () => updateSlotOffset(pageId, index, 0.5, 0.5));
    persistEdit(`${pageId}:${index}:zoom`, () => updateSlotZoom(pageId, index, 1));
    persistEdit(`${pageId}:${index}:rotation`, () => updateSlotRotation(pageId, index, 0));
  }, [pageId, index, onOffsetSaved, onZoomSaved, onRotationSaved, persistEdit, canHover]);

  // Pan the crop by a screen-space delta. Shared by the desktop mouse drag and the touch drag.
  const panBy = useCallback((dx: number, dy: number) => {
    if (!containerRef.current) return;
    const cW = containerRef.current.clientWidth;
    const cH = containerRef.current.clientHeight;
    const iw = photoDim?.width || imgRef.current?.naturalWidth || cW;
    const ih = photoDim?.height || imgRef.current?.naturalHeight || cH;
    // Footprint of the (possibly rotated) image within the box, matching the render below. Offset is
    // box-space (post-rotation), so screen dx/dy always map straight to offsetX/offsetY.
    const rot = rotationRef.current;
    const swap = rot === 90 || rot === 270;
    const rw = swap ? ih : iw;
    const rh = swap ? iw : ih;
    const scale = Math.max(cW / rw, cH / rh) * zoomRef.current;
    const overflowX = rw * scale - cW;
    const overflowY = rh * scale - cH;
    const next = {
      x: Math.max(0, Math.min(1, offsetRef.current.x - (overflowX > 1 ? dx / overflowX : 0))),
      y: Math.max(0, Math.min(1, offsetRef.current.y - (overflowY > 1 ? dy / overflowY : 0))),
    };
    offsetRef.current = next;
    setDisplayOffset({ ...next });
  }, [photoDim]);

  const saveOffset = useCallback(() => {
    const { x, y } = offsetRef.current;
    track("book_edited", { type: "reframe", surface: canHover ? "desktop" : "touch" });
    onOffsetSaved(pageId, index, x, y);
    persistEdit(`${pageId}:${index}:offset`, () => updateSlotOffset(pageId, index, x, y));
  }, [pageId, index, onOffsetSaved, persistEdit, canHover]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!dragging.current) return;
      const dx = e.clientX - lastPos.current.x;
      const dy = e.clientY - lastPos.current.y;
      if (dx !== 0 || dy !== 0) mouseMoved.current = true;
      lastPos.current = { x: e.clientX, y: e.clientY };
      panBy(dx, dy);
    };
    const onUp = () => {
      if (!dragging.current) return;
      dragging.current = false;
      if (mouseMoved.current) saveOffset();
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    return () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
  }, [panBy, saveOffset]);

  // Touch: a one-finger drag on the selected photo pans it (touch-action: none stops the page
  // scrolling meanwhile). Unselected photos keep normal scrolling; a tap selects them instead.
  const onTouchPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === "mouse" || !touchSelected) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    touchDrag.current = { id: e.pointerId, moved: false };
    lastPos.current = { x: e.clientX, y: e.clientY };
  };
  const onTouchPointerMove = (e: React.PointerEvent) => {
    const d = touchDrag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - lastPos.current.x;
    const dy = e.clientY - lastPos.current.y;
    if (Math.abs(dx) + Math.abs(dy) > 0) d.moved = true;
    lastPos.current = { x: e.clientX, y: e.clientY };
    panBy(dx, dy);
  };
  const onTouchPointerUp = (e: React.PointerEvent) => {
    const d = touchDrag.current;
    if (!d || d.id !== e.pointerId) return;
    touchDrag.current = null;
    if (d.moved) saveOffset();
  };

  const norm = rotation;
  const swap = norm === 90 || norm === 270;
  const haveDims = pw > 0 && ph > 0 && box.w > 0 && box.h > 0;
  let imgStyle: React.CSSProperties;
  if (norm !== 0 && haveDims) {
    // Rotate-then-cover-fit, matching the backend: size the image so its rotated footprint covers the
    // box, rotate about centre, and position that footprint by the box-space offset.
    const rw = swap ? ph : pw;
    const rh = swap ? pw : ph;
    const scale = Math.max(box.w / rw, box.h / rh) * zoom;
    const cssW = pw * scale;
    const cssH = ph * scale;
    const drawW = rw * scale;
    const drawH = rh * scale;
    const fcx = (box.w - drawW) * displayOffset.x + drawW / 2;
    const fcy = (box.h - drawH) * displayOffset.y + drawH / 2;
    imgStyle = {
      position: "absolute", display: "block", objectFit: "fill",
      // The pre-rotation box is usually wider than the slot; Tailwind's base `img { max-width: 100% }`
      // would squash it to the slot width, distorting and shifting the photo away from the PDF.
      width: cssW, height: cssH, maxWidth: "none", maxHeight: "none",
      left: fcx - cssW / 2, top: fcy - cssH / 2,
      transform: `rotate(${norm}deg)`, transformOrigin: "center center",
      pointerEvents: "none", opacity: showFull ? 1 : 0,
      // Transition size + rotation (not left/top, which would lag the pan drag).
      transition: "opacity 0.2s ease, width 0.25s ease, height 0.25s ease, transform 0.25s ease",
    };
  } else {
    // Unrotated (the common case): object-fit cover + scale(zoom) about the offset anchor — provably
    // identical to the backend's cover-fit, and keeps the smooth CSS zoom.
    imgStyle = {
      width: "100%", height: "100%", objectFit: "cover", display: "block",
      objectPosition: `${displayOffset.x * 100}% ${displayOffset.y * 100}%`,
      transform: `scale(${zoom})`,
      transformOrigin: `${displayOffset.x * 100}% ${displayOffset.y * 100}%`,
      pointerEvents: "none", opacity: showFull ? 1 : 0,
      transition: "opacity 0.2s ease, transform 0.25s ease",
    };
  }

  // Effective print DPI = 72 / points-per-source-pixel (uniform cover-fit scale). Warn below threshold.
  const printDpi = pw > 0 && ph > 0
    ? 72 / (Math.max((slot.size.width * PAGE_W_PT) / (swap ? ph : pw), (slot.size.height * PAGE_H_PT) / (swap ? pw : ph)) * zoom)
    : Infinity;
  const lowRes = printDpi < MIN_PRINT_DPI;
  const isDefaultFraming = displayOffset.x === 0.5 && displayOffset.y === 0.5 && zoom === 1 && norm === 0;
  // On narrow slots (multi-photo grid pages) drop the button labels so the bottom-left Move control and
  // the bottom-right framing controls don't collide — keeps a gap like the wider single-photo pages.
  const compactControls = box.w > 0 && box.w < 250;

  return (
    <div
      ref={containerRef}
      data-slot={`${pageId}:${index}`}
      data-onboard={!readOnly && index === 0 ? (touchMode ? "tap" : "reposition") : undefined}
      onMouseDown={readOnly || touchMode ? undefined : handleMouseDown}
      onMouseEnter={readOnly || touchMode ? undefined : () => setHover(true)}
      onMouseLeave={readOnly || touchMode ? undefined : () => setHover(false)}
      onClick={touchMode && !touchSelected ? () => onTouchSelect?.() : undefined}
      onPointerDown={touchMode ? onTouchPointerDown : undefined}
      onPointerMove={touchMode ? onTouchPointerMove : undefined}
      onPointerUp={touchMode ? onTouchPointerUp : undefined}
      onPointerCancel={touchMode ? onTouchPointerUp : undefined}
      style={{
        position: "absolute",
        left: `${slot.position.x * 100}%`,
        top: `${slot.position.y * 100}%`,
        width: `${slot.size.width * 100}%`,
        height: `${slot.size.height * 100}%`,
        overflow: "hidden",
        cursor: readOnly ? "default" : touchMode ? "pointer" : "grab",
        userSelect: "none",
        touchAction: touchMode && touchSelected ? "none" : undefined,
      }}
    >
      {!showFull && (thumb
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={thumb} alt="" aria-hidden draggable={false} style={{ ...imgStyle, opacity: 1, transition: "none" }} />
        : <div style={{ position: "absolute", inset: 0, background: "var(--sb-panel-2)" }} className="shimmer" />)}
      {/* No URL yet (photos list still loading): the thumbnail/shimmer above stands in. */}
      {src && (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        ref={imgRef}
        src={src}
        alt={slot.caption ?? `Photo ${index + 1}`}
        draggable={false}
        onLoad={() => { setLoaded(true); setFailedSrc(null); }}
        onError={handleImgError}
        style={imgStyle}
      />
      )}
      {slot.caption && (
        <div style={{
          position: "absolute", bottom: 2, left: 2, right: 2,
          background: "rgba(20,17,15,0.55)", color: "var(--sb-cream)", fontSize: 10,
          padding: "3px 6px", fontFamily: "var(--font-dm-sans)", fontStyle: "italic",
        }}>
          {slot.caption}
        </div>
      )}
      {!readOnly && !touchMode && (<>
      {/* Replace button — appears on hover, sits above the drag layer */}
      <button
        data-onboard={index === 0 ? "replace" : undefined}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); onReplace(pageId, index, slot.photoId); }}
        title="Replace this photo"
        style={{
          position: "absolute", top: 6, right: 6,
          display: "flex", alignItems: "center", gap: 4,
          padding: "4px 10px", fontSize: 11, fontWeight: 800,
          background: "var(--sb-red)", color: "var(--sb-cream)",
          border: "none", borderRadius: 999, cursor: "pointer",
          fontFamily: "var(--font-bricolage)",
          boxShadow: "0 2px 6px rgba(0,0,0,0.35)",
          opacity: swapActive ? 0 : primaryOpacity(hover, canHover), transition: "opacity 0.15s",
          pointerEvents: swapActive ? "none" : "auto",
        }}
      >
        {compactControls ? "⇄" : "⇄ Replace"}
      </button>
      {/* Drag handle — grab it to move this photo onto another slot to swap them. Mouse-drag only,
          so it isn't offered on touch devices. */}
      {canHover && <button
        data-onboard={index === 0 ? "swap" : undefined}
        onMouseDown={(e) => {
          e.preventDefault();
          e.stopPropagation(); // don't start a crop-reframe drag
          onSwapStart({ pageId, index, photoId: slot.photoId }, e.clientX, e.clientY);
        }}
        onClick={(e) => e.stopPropagation()}
        title="Drag onto another photo to swap them"
        style={{
          position: "absolute", bottom: 6, left: 6,
          display: "flex", alignItems: "center", gap: 4,
          padding: compactControls ? "4px 7px" : "4px 10px", fontSize: 11, fontWeight: 800,
          background: "rgba(20,17,15,0.72)", color: "var(--sb-cream)",
          border: "none", borderRadius: 999, cursor: "grab",
          fontFamily: "var(--font-bricolage)",
          boxShadow: "0 2px 6px rgba(0,0,0,0.35)",
          opacity: hover && !swapActive ? 1 : 0, transition: "opacity 0.15s",
          pointerEvents: hover && !swapActive ? "auto" : "none",
        }}
      >
        {compactControls ? "⠿" : "⠿ Move"}
      </button>}
      {/* Framing controls — appears on hover: rotate 90°, zoom (− / +), and reset. */}
      <div
        className="slot-controls"
        onMouseDown={(e) => e.stopPropagation()}
        style={{
          position: "absolute", bottom: 6, right: 6,
          display: "flex", alignItems: "center", gap: 2,
          background: "rgba(20,17,15,0.72)", borderRadius: 999,
          padding: "2px", boxShadow: "0 2px 6px rgba(0,0,0,0.35)",
          // Secondary controls: revealed on hover, or by tapping the photo on touch devices (mobile
          // browsers fire mouseenter on tap). Always-on would crowd small multi-photo slots.
          opacity: hover && !swapActive ? 1 : 0, transition: "opacity 0.15s",
          pointerEvents: hover && !swapActive ? "auto" : "none",
        }}
      >
        <button
          data-onboard={index === 0 ? "rotate" : undefined}
          onClick={(e) => { e.stopPropagation(); rotate90(); }}
          title="Rotate 90°"
          style={{
            width: 22, height: 22, borderRadius: "50%", border: "none",
            background: "transparent", color: "var(--sb-cream)", fontSize: 13, fontWeight: 800,
            cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", lineHeight: 1,
          }}
        >
          ⟳
        </button>
        <span style={{ width: 1, height: 15, background: "rgba(243,234,216,0.22)", margin: "0 1px" }} />
        {/* Zoom sub-group — the tour spotlights just this, not the whole pill. */}
        <span data-onboard={index === 0 ? "zoom" : undefined} style={{ display: "flex", alignItems: "center", gap: 2 }}>
          <button
            onClick={(e) => { e.stopPropagation(); applyZoom(zoom - ZOOM_STEP); }}
            disabled={zoom <= ZOOM_MIN}
            title="Zoom out"
            style={{
              width: 22, height: 22, borderRadius: "50%", border: "none",
              background: "transparent", color: "var(--sb-cream)", fontSize: 15, fontWeight: 800,
              cursor: zoom <= ZOOM_MIN ? "default" : "pointer", opacity: zoom <= ZOOM_MIN ? 0.4 : 1,
              display: "flex", alignItems: "center", justifyContent: "center", lineHeight: 1,
            }}
          >
            −
          </button>
          {!compactControls && (
            <span style={{ color: "var(--sb-cream)", fontSize: 10, fontWeight: 800, minWidth: 26, textAlign: "center", fontFamily: "var(--font-bricolage)" }}>
              {Number(zoom.toFixed(2))}×
            </span>
          )}
          <button
            onClick={(e) => { e.stopPropagation(); applyZoom(zoom + ZOOM_STEP); }}
            disabled={zoom >= ZOOM_MAX}
            title="Zoom in"
            style={{
              width: 22, height: 22, borderRadius: "50%", border: "none",
              background: "transparent", color: "var(--sb-cream)", fontSize: 15, fontWeight: 800,
              cursor: zoom >= ZOOM_MAX ? "default" : "pointer", opacity: zoom >= ZOOM_MAX ? 0.4 : 1,
              display: "flex", alignItems: "center", justifyContent: "center", lineHeight: 1,
            }}
          >
            +
          </button>
        </span>
        <span style={{ width: 1, height: 15, background: "rgba(243,234,216,0.22)", margin: "0 1px" }} />
        <button
          data-onboard={index === 0 ? "reset" : undefined}
          onClick={(e) => { e.stopPropagation(); resetFraming(); }}
          disabled={isDefaultFraming}
          title="Reset framing"
          style={{
            height: 22, padding: "0 9px", borderRadius: 999, border: "none",
            background: "transparent", color: "var(--sb-cream)", fontSize: 10, fontWeight: 800,
            letterSpacing: "0.02em", fontFamily: "var(--font-bricolage)",
            cursor: isDefaultFraming ? "default" : "pointer", opacity: isDefaultFraming ? 0.4 : 1,
            display: "flex", alignItems: "center", justifyContent: "center", lineHeight: 1, whiteSpace: "nowrap",
          }}
        >
          ↺ Reset
        </button>
      </div>
      </>)}
      {/* Low-resolution warning — this photo is too small to print sharply at its slot size. Anchored
          top-centre so it clears the page's Layout button (top-left) and the Replace button (top-right). */}
      {lowRes && (
        <div
          title={`This photo may look blurry in print (~${Math.round(printDpi)} DPI). Zoom out, or replace it with a higher-resolution shot.`}
          style={{
            position: "absolute", top: 6, left: "50%", transform: "translateX(-50%)", zIndex: 3,
            display: "flex", alignItems: "center", gap: 4, whiteSpace: "nowrap",
            padding: "3px 8px", fontSize: 10, fontWeight: 800,
            background: "rgba(178,74,20,0.92)", color: "var(--sb-cream)",
            borderRadius: 999, fontFamily: "var(--font-bricolage)",
            boxShadow: "0 2px 6px rgba(0,0,0,0.35)",
          }}
        >
          ⚠ Low-res
        </div>
      )}
      {/* Touch: the selected photo, outlined so it's clear what the toolbar below is editing. */}
      {touchMode && touchSelected && (
        <div style={{ position: "absolute", inset: 0, zIndex: 4, border: "3px solid var(--sb-gold)", pointerEvents: "none" }} />
      )}
      {touchMode && touchSelected && toolbarEl && createPortal(
        <TouchPhotoToolbar
          zoom={zoom}
          canZoomOut={zoom > ZOOM_MIN}
          canZoomIn={zoom < ZOOM_MAX}
          canReset={!isDefaultFraming}
          onReplace={() => onReplace(pageId, index, slot.photoId)}
          onRotate={rotate90}
          onZoomOut={() => applyZoom(zoom - ZOOM_STEP)}
          onZoomIn={() => applyZoom(zoom + ZOOM_STEP)}
          onReset={resetFraming}
          onDone={() => onTouchDeselect?.()}
        />,
        toolbarEl,
      )}
      {/* The photo being dragged: dim it in place. */}
      {isSwapSource && (
        <div style={{ position: "absolute", inset: 0, zIndex: 4, background: "rgba(243,234,216,0.5)", pointerEvents: "none" }} />
      )}
      {/* The slot the cursor is over: highlight it as the drop target. */}
      {isSwapTarget && (
        <div style={{ position: "absolute", inset: 0, zIndex: 4, border: "3px solid var(--sb-gold)", boxShadow: "inset 0 0 0 9999px rgba(232,179,44,0.16)", pointerEvents: "none" }} />
      )}
    </div>
  );
}
