"use client";

import { use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  getBook, getBookByTripId, getPhotoImageUrl, getPhotos, isTransientError, reorderPages, swapSlots, updatePageLayout, updateSlotPhoto,
  type Book, type PageData, type Photo, type PhotoSlot,
} from "@/lib/api";
import { useRequireAuth } from "@/hooks/useRequireAuth";
import { getPreviewCache, setPreviewBook, setPreviewPhotos } from "@/lib/previewCache";
import FullPageLoader from "@/components/FullPageLoader";
import FlowTopbar from "@/components/layout/FlowTopbar";
import CountryCover from "@/components/covers/CountryCover";
import PreviewOnboarding from "./PreviewOnboarding";
import { track, type BookEdit } from "@/lib/analytics";
import { buildSpreads, PageRenderer, SpreadFrame, SpreadNav, SpreadPages, SpreadThumbContent, spreadThumbStyle, ThumbHalf, useCanHover, type PersistEdit } from "@/components/book/BookSpreads";
import { usePhotoUpload } from "@/lib/upload/usePhotoUpload";
import { PendingTile } from "@/components/upload/UploadTiles";
import type { PendingCard } from "@/lib/upload/pipeline";
import { isPhoneBrowser } from "@/lib/device";

const ONBOARDING_KEY = "atlaso_preview_onboarded";
// Set once the idle "change the layout" nudge has been shown, so it never repeats.
const LAYOUT_NUDGE_KEY = "atlaso_preview_layout_nudged";
const LAYOUT_NUDGE_AFTER_MS = 20_000;
const LAYOUT_NUDGE_FOR_MS = 12_000;
// Set when someone dismisses the "easier on a computer" note on a phone/tablet.
const DESKTOP_HINT_KEY = "atlaso_preview_desktop_hint_dismissed";
const noopSubscribe = () => () => {};
const readDesktopHintDismissed = () => { try { return !!localStorage.getItem(DESKTOP_HINT_KEY); } catch { return false; } };


const EDIT_SAVE_ATTEMPTS = 3;

/** Same order the server returns photos in: capture time, falling back to upload time. */
function byTimeline(a: Photo, b: Photo): number {
  const t = (p: Photo) => Date.parse(p.metadata?.takenAt ?? p.uploadedAt) || 0;
  return t(a) - t(b);
}

/** Spread the tour opens on: index 2 is the first two-page spread whenever there are 4+ pages. */
function tourSpreadIndex(pageCount: number): number {
  return pageCount >= 4 ? 2 : 1;
}

/** Index range of the two-page spreads (the only ones that can be dragged), or null if none. */
function pairRange(spreads: PageData[][]): { start: number; end: number } | null {
  const start = spreads.findIndex((sp) => sp.length === 2);
  if (start < 0) return null;
  let end = start;
  while (end + 1 < spreads.length && spreads[end + 1].length === 2) end++;
  return { start, end };
}

/** Rail drag state: the spread being dragged and where it would land (null = nowhere useful). */
interface RailDrag {
  from: number;
  /** Insert before this spread index; null when the drop would be a no-op or is outside the rail. */
  gap: number | null;
  /** Insertion line position, in the rail's scroll coordinates. */
  lineTop: number;
  /** Where the drag started (viewport), for the ghost's first frame, and the ghost's size. */
  startX: number;
  startY: number;
  width: number;
}

export default function PreviewPage({ params }: { params: Promise<{ tripId: string }> }) {
  const ready = useRequireAuth();
  const { tripId } = use(params);
  const searchParams = useSearchParams();
  const bookId = searchParams.get("bookId") ?? "";
  const router = useRouter();

  const cacheKey = bookId || tripId;
  const [book, setBook] = useState<Book | null>(null);
  const [loading, setLoading] = useState(true);
  const [currentSpread, setCurrentSpread] = useState(0);
  // How the reader last turned the page, for analytics. Only user turns set it (arrows, rail,
  // keyboard); the tour jumping to its spread or a reorder following a moved page doesn't count.
  const navSource = useRef<"arrows" | "rail" | "keyboard" | null>(null);
  // Which spreads have had their images mounted. We only load images for the
  // current spread + its immediate neighbours (and keep anything already
  // visited mounted, so back/forward stays cached). This stops all ~26 spreads
  // fetching full-res S3 images on first paint.
  const [mounted, setMounted] = useState<Set<number>>(() => new Set([0]));
  const [error, setError] = useState<string | null>(null);
  const [photos, setPhotos] = useState<Photo[]>([]);
  // Photos can still be added on the preview (until the book is ordered). They join the pool the
  // Replace picker draws from; the book itself doesn't change until the user places them.
  const upload = usePhotoUpload({
    tripId,
    concurrency: typeof navigator !== "undefined" && isPhoneBrowser() ? 3 : undefined,
    fetchEnabled: ready,
  });
  const uploadedPhotos = upload.photos;
  // Leaving mid-upload would cut it off, so ask first (same as the upload step).
  useEffect(() => {
    if (!upload.uploading) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [upload.uploading]);
  useEffect(() => {
    if (!uploadedPhotos.length) return;
    setPhotos((prev) => {
      const known = new Set(prev.map((p) => p.id));
      const added = uploadedPhotos.filter((p) => !known.has(p.id));
      return added.length ? [...prev, ...added].sort(byTimeline) : prev;
    });
  }, [uploadedPhotos]);
  // Regenerating builds a new book version and drops every manual edit, so it asks first.
  const [confirmRegen, setConfirmRegen] = useState(false);
  // Which slot the photo picker is currently open for (null = closed).
  const [picker, setPicker] = useState<{ pageId: string; slotIndex: number; currentPhotoId: string } | null>(null);
  // The page whose layout is currently being switched (awaiting the server), so we can dim it and
  // block a second click. Null when idle.
  const [layoutBusy, setLayoutBusy] = useState<string | null>(null);
  // Transient error toast (e.g. layout switch rejected). Auto-clears.
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Edits are optimistic and saved in the background (see persistEdit). If one can't be saved we
  // reload the book once the in-flight saves settle, and bump this so slots remount from the
  // server's state instead of keeping their local, unsaved framing.
  const [resyncVersion, setResyncVersion] = useState(0);
  const editsInFlight = useRef(0);
  const needsResync = useRef(false);
  const editSeq = useRef(new Map<string, number>());
  // Per-key queue so saves of the same thing reach the server in order (newest always wins).
  const editChains = useRef(new Map<string, Promise<void>>());
  // Drag-to-swap: the slot being dragged (null = idle) and the slot currently under the cursor.
  // Cursor position drives the ghost via a ref (no re-render per pixel); only target changes hit state.
  const [swapFrom, setSwapFrom] = useState<{ pageId: string; index: number; photoId: string } | null>(null);
  const [swapTarget, setSwapTarget] = useState<{ pageId: string; index: number } | null>(null);
  const swapTargetRef = useRef<{ pageId: string; index: number } | null>(null);
  const swapStartPos = useRef({ x: 0, y: 0 });
  const ghostRef = useRef<HTMLDivElement>(null);
  // The left thumbnail rail is sized to match the preview box exactly, so it
  // scrolls within the same height rather than running the full viewport.
  const boxRef = useRef<HTMLDivElement>(null);
  const [railHeight, setRailHeight] = useState<number>();
  // Soft-fade the rail's scrolling edges so clipped thumbnails don't cut off hard.
  const railRef = useRef<HTMLDivElement>(null);
  const [railFade, setRailFade] = useState({ top: false, bottom: false });
  // First-visit spotlight tour highlighting the editing controls (Layout, Replace, reframe, swap).
  const [showOnboarding, setShowOnboarding] = useState(false);
  const updateRailFade = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    const top = el.scrollTop > 2;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    setRailFade((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
  }, []);

  // Paint instantly from the cached state (client-only, so no hydration
  // mismatch), then the fetches below refresh it in the background.
  useEffect(() => {
    const cached = getPreviewCache(cacheKey);
    if (cached?.book) { setBook(cached.book); setLoading(false); }
    if (cached?.photos?.length) setPhotos(cached.photos);
  }, [cacheKey]);

  useEffect(() => {
    // Wait for the auth check — firing these authenticated calls while logged out returns 401,
    // which hard-redirects to /login and loses the intended return URL (sending the user to a
    // fresh trip + upload instead of back here).
    if (!ready) return;
    const fetch = bookId ? getBook(bookId) : getBookByTripId(tripId);
    fetch
      .then(setBook)
      .catch(() => setError("Could not load book"))
      .finally(() => setLoading(false));
  }, [ready, bookId, tripId]);

  useEffect(() => {
    if (!ready) return;
    getPhotos(tripId).then(setPhotos).catch(() => {});
  }, [ready, tripId]);

  // A full image failed (network blip, or its 1h presigned URL expired in a long session): refetch the
  // photos for fresh URLs. Throttled, since every slot on a stale spread reports at once.
  const lastPhotoRefresh = useRef(0);
  const refreshPhotoUrls = useCallback(() => {
    if (Date.now() - lastPhotoRefresh.current < 30_000) return;
    lastPhotoRefresh.current = Date.now();
    getPhotos(tripId).then(setPhotos).catch(() => {});
  }, [tripId]);

  // Grow the mounted window around the current spread (preload prev + next).
  useEffect(() => {
    setMounted((prev) => {
      const next = new Set(prev);
      next.add(currentSpread);
      next.add(currentSpread + 1);
      if (currentSpread > 0) next.add(currentSpread - 1);
      return next;
    });
  }, [currentSpread]);

  // On first visit (and only once), run the spotlight tour. It needs an editable
  // interior page on screen, so jump off the cover: to the first two-page spread
  // when there is one (the swap-pages tip needs facing pages), else the first page.
  useEffect(() => {
    if (loading || !book) return;
    if (typeof window === "undefined") return;
    if (localStorage.getItem(ONBOARDING_KEY)) return;
    if ((book.pages?.length ?? 0) < 1) return;
    setCurrentSpread(tourSpreadIndex(book.pages.length));
    setShowOnboarding(true);
  }, [loading, book]);

  const closeOnboarding = useCallback(() => {
    setShowOnboarding(false);
    try { localStorage.setItem(ONBOARDING_KEY, "1"); } catch {}
  }, []);

  const tourPageCount = book?.pages?.length ?? 0;
  const startOnboarding = useCallback(() => {
    setCurrentSpread(tourSpreadIndex(tourPageCount));
    setShowOnboarding(true);
  }, [tourPageCount]);

  // Keep the cache warm with the latest book (incl. local crop/replace edits) and photos.
  useEffect(() => { if (book) setPreviewBook(cacheKey, book); }, [book, cacheKey]);
  useEffect(() => { if (photos.length) setPreviewPhotos(cacheKey, photos); }, [photos, cacheKey]);

  // Track the preview box's rendered height and mirror it onto the left rail.
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setRailHeight(el.offsetHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loading, book?.id]);

  // Recompute the rail fade when its height or the number of thumbnails changes.
  useEffect(() => { updateRailFade(); }, [railHeight, book?.pages?.length, updateRailFade]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!book || showOnboarding) return; // the tour owns the arrow keys while it's open
      if (e.key === "ArrowLeft") { navSource.current = "keyboard"; setCurrentSpread((s) => Math.max(0, s - 1)); }
      if (e.key === "ArrowRight") { navSource.current = "keyboard"; setCurrentSpread((s) => Math.min(spreads.length - 1, s + 1)); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const showNotice = useCallback((message: string, ms = 4000) => {
    setNotice(message);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), ms);
  }, []);

  const reloadBook = useCallback(() => {
    (bookId ? getBook(bookId) : getBookByTripId(tripId))
      .then((fresh) => { setBook(fresh); setResyncVersion((v) => v + 1); })
      .catch(() => showNotice("We couldn't reload your book. Please refresh the page.", 8000));
  }, [bookId, tripId, showNotice]);

  const persistEdit: PersistEdit = useCallback((key, save) => {
    const seq = key ? (editSeq.current.get(key) ?? 0) + 1 : 0;
    if (key) editSeq.current.set(key, seq);
    // A newer edit to the same thing has been sent since; it owns the outcome now.
    const superseded = () => key !== null && editSeq.current.get(key) !== seq;
    editsInFlight.current += 1;
    const previous = key ? editChains.current.get(key) ?? Promise.resolve() : Promise.resolve();
    const run = previous.then(async () => {
      // Every keyed save writes an absolute value, so if a newer one is queued it alone matters.
      if (superseded()) return;
      for (let attempt = 1; ; attempt++) {
        try {
          await save();
          return;
        } catch (err) {
          if (superseded()) return;
          if (isTransientError(err) && attempt < EDIT_SAVE_ATTEMPTS) {
            await new Promise((r) => setTimeout(r, 800 * 2 ** (attempt - 1) + Math.random() * 300));
            if (superseded()) return;
            continue;
          }
          console.error(`[preview] couldn't save edit ${key ?? ""}`, err);
          needsResync.current = true;
          return;
        }
      }
    });
    if (key) {
      editChains.current.set(key, run);
      // Drop the queue entry once this was the last save for the key, so the map doesn't grow.
      run.finally(() => { if (editChains.current.get(key) === run) editChains.current.delete(key); });
    }
    run.finally(() => {
      editsInFlight.current -= 1;
      if (editsInFlight.current === 0 && needsResync.current) {
        needsResync.current = false;
        showNotice("We couldn't save one of your changes, so we've reloaded your book to show exactly what will print.", 7000);
        reloadBook();
      }
    });
  }, [showNotice, reloadBook]);

  // Spreads are derived here (not after the loading returns) so the rail drag handlers can use them.
  const spreads = useMemo(() => buildSpreads(book?.pages ?? []), [book?.pages]);
  const pairs = useMemo(() => pairRange(spreads), [spreads]);

  // Touch devices edit one selected photo at a time from a toolbar below the book (per-photo buttons
  // don't fit small grid photos). The selection only counts while its page is on screen, so turning
  // the page quietly drops it.
  const canHover = useCanHover();
  const [selectedSlot, setSelectedSlot] = useState<{ pageId: string; index: number } | null>(null);
  const [toolbarEl, setToolbarEl] = useState<HTMLDivElement | null>(null);
  const activeSelection = selectedSlot && spreads[currentSpread]?.some((p) => p.id === selectedSlot.pageId) ? selectedSlot : null;
  // Phones/tablets can edit, but a computer is roomier (bigger pages, drag-and-drop): say so once.
  const storedHintDismissed = useSyncExternalStore(noopSubscribe, readDesktopHintDismissed, () => true);
  const [hintDismissedNow, setHintDismissedNow] = useState(false);
  const showDesktopHint = !canHover && !storedHintDismissed && !hintDismissedNow;
  const dismissDesktopHint = () => {
    setHintDismissedNow(true);
    try { localStorage.setItem(DESKTOP_HINT_KEY, "1"); } catch {}
  };

  // Idle nudge: someone who hasn't touched a photo or a Layout button 20s into a spread (after the
  // tour) probably hasn't realised the book is editable, so pulse that spread's Layout button once.
  // Any press on a slot or Layout button counts as found-it and cancels/hides the nudge for good.
  const interacted = useRef(false);
  const [nudgePageId, setNudgePageId] = useState<string | null>(null);
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t?.closest?.('[data-slot], [data-onboard="layout"]')) {
        interacted.current = true;
        setNudgePageId(null);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, []);
  useEffect(() => {
    if (!book || showOnboarding || interacted.current) return;
    try { if (localStorage.getItem(LAYOUT_NUDGE_KEY)) return; } catch { return; }
    const target = spreads[currentSpread]?.find((p) => p.slots.length > 0);
    if (!target) return; // the cover spread has nothing to nudge
    const show = setTimeout(() => {
      if (interacted.current) return;
      setNudgePageId(target.id);
      track("layout_nudge_shown");
      try { localStorage.setItem(LAYOUT_NUDGE_KEY, "1"); } catch {}
    }, LAYOUT_NUDGE_AFTER_MS);
    return () => clearTimeout(show);
  }, [book, showOnboarding, spreads, currentSpread]);
  // Analytics: one preview_viewed per loaded book, and every page turn after the first spread.
  const viewedBookId = book?.id;
  useEffect(() => {
    if (!viewedBookId) return;
    track("preview_viewed", { book_id: viewedBookId, pages: book?.pages?.length ?? 0, touch: !canHover });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per book, not per edit
  }, [viewedBookId]);
  useEffect(() => {
    const method = navSource.current;
    navSource.current = null;
    if (!method) return;
    track("spread_navigated", { spread: currentSpread, of: spreads.length, method });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- count turns only
  }, [currentSpread]);
  useEffect(() => {
    if (!nudgePageId) return;
    const hide = setTimeout(() => setNudgePageId(null), LAYOUT_NUDGE_FOR_MS);
    return () => clearTimeout(hide);
  }, [nudgePageId]);
  const loadedBookId = book?.id;

  // Apply a new full page order optimistically, then save it. Every page-order change (rail drag
  // and the swap button) goes through here with the same key, so saves queue in order and a retry
  // can never resurrect an older order.
  const applyPageOrder = useCallback((orderedIds: string[], kind: BookEdit = "reorder_pages") => {
    if (!loadedBookId) return;
    track("book_edited", { type: kind, book_id: loadedBookId });
    setBook((prev) => {
      if (!prev) return prev;
      const position = new Map(orderedIds.map((id, i) => [id, i + 1]));
      if (position.size !== prev.pages.length || prev.pages.some((p) => !position.has(p.id))) return prev;
      const renumbered = prev.pages.map((p) => ({ ...p, pageNumber: position.get(p.id)! }));
      return { ...prev, pages: renumbered.sort((a, b) => a.pageNumber - b.pageNumber) };
    });
    persistEdit(`${loadedBookId}:page-order`, () => reorderPages(loadedBookId, orderedIds));
  }, [loadedBookId, persistEdit]);

  // ---- Rail drag-to-rearrange (two-page spreads only, mouse and pen) ----
  const [railDrag, setRailDrag] = useState<RailDrag | null>(null);
  const railDragRef = useRef<RailDrag | null>(null);
  const railPending = useRef<{ idx: number; x: number; y: number; width: number } | null>(null);
  const railPointer = useRef({ x: 0, y: 0 });
  const railGhostRef = useRef<HTMLDivElement>(null);
  const thumbRefs = useRef<(HTMLDivElement | null)[]>([]);
  const suppressRailClick = useRef(false);
  const railLatest = useRef({ spreads, pairs, applyPageOrder });
  useLayoutEffect(() => { railLatest.current = { spreads, pairs, applyPageOrder }; });

  const updateRailDrag = useCallback((next: RailDrag | null) => {
    railDragRef.current = next;
    setRailDrag(next);
  }, []);

  /** Where a drop at viewport point (x, y) would insert, plus the insertion line's position. */
  const railGapAt = useCallback((x: number, y: number, from: number): { gap: number | null; lineTop: number } => {
    const rail = railRef.current;
    const range = railLatest.current.pairs;
    const none = { gap: null, lineTop: 0 };
    if (!rail || !range) return none;
    const r = rail.getBoundingClientRect();
    // Generous horizontal slack so a slightly wide drag still counts; far away cancels.
    if (x < r.left - 80 || x > r.right + 160) return none;
    let gap = range.end + 1;
    for (let i = range.start; i <= range.end; i++) {
      const el = thumbRefs.current[i];
      if (!el) continue;
      const tr = el.getBoundingClientRect();
      if (y < tr.top + tr.height / 2) { gap = i; break; }
    }
    if (gap === from || gap === from + 1) return none; // would land where it already is
    const before = thumbRefs.current[gap];
    const after = thumbRefs.current[gap - 1];
    // Centre the line in the 8px gap between thumbnails (offsetTop is in the rail's scroll space).
    const lineTop = gap <= range.end && before ? before.offsetTop - 5.5 : after ? after.offsetTop + after.offsetHeight + 2.5 : 0;
    return { gap, lineTop };
  }, []);

  useEffect(() => {
    let raf = 0;
    const endDrag = () => {
      railPending.current = null;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      if (railDragRef.current) updateRailDrag(null);
    };
    // Scroll the rail while the pointer is held near its top or bottom edge.
    const autoScroll = () => {
      const drag = railDragRef.current;
      const rail = railRef.current;
      if (!drag || !rail) { raf = 0; return; }
      const r = rail.getBoundingClientRect();
      const { x, y } = railPointer.current;
      const edge = 48;
      let delta = 0;
      if (y < r.top + edge) delta = -Math.ceil(((r.top + edge - y) / edge) * 14);
      else if (y > r.bottom - edge) delta = Math.ceil(((y - (r.bottom - edge)) / edge) * 14);
      if (delta) {
        const before = rail.scrollTop;
        rail.scrollTop += Math.max(-18, Math.min(18, delta));
        if (rail.scrollTop !== before) {
          const next = railGapAt(x, y, drag.from);
          if (next.gap !== drag.gap || next.lineTop !== drag.lineTop) updateRailDrag({ ...drag, ...next });
        }
      }
      raf = requestAnimationFrame(autoScroll);
    };
    const onMove = (e: PointerEvent) => {
      const pending = railPending.current;
      const drag = railDragRef.current;
      if (!pending && !drag) return;
      railPointer.current = { x: e.clientX, y: e.clientY };
      if (!drag && pending) {
        // A small threshold keeps plain clicks (select a spread) working.
        if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) < 5) return;
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
        const { gap, lineTop } = railGapAt(e.clientX, e.clientY, pending.idx);
        updateRailDrag({ from: pending.idx, gap, lineTop, startX: e.clientX, startY: e.clientY, width: pending.width });
        if (!raf) raf = requestAnimationFrame(autoScroll);
        return;
      }
      if (!drag) return;
      const ghost = railGhostRef.current;
      if (ghost) ghost.style.transform = `translate(${e.clientX - drag.startX}px, ${e.clientY - drag.startY}px) rotate(-2deg)`;
      const next = railGapAt(e.clientX, e.clientY, drag.from);
      if (next.gap !== drag.gap || next.lineTop !== drag.lineTop) updateRailDrag({ ...drag, ...next });
    };
    const onUp = () => {
      const drag = railDragRef.current;
      if (drag) {
        // The click that follows a drag must not also select the spread under the pointer.
        suppressRailClick.current = true;
        setTimeout(() => { suppressRailClick.current = false; }, 0);
        if (drag.gap !== null) {
          const { spreads: sp, applyPageOrder: apply } = railLatest.current;
          const next = sp.slice();
          const [moved] = next.splice(drag.from, 1);
          const insertAt = drag.gap > drag.from ? drag.gap - 1 : drag.gap;
          next.splice(insertAt, 0, moved);
          apply(next.slice(1).flat().map((p) => p.id)); // index 0 is the cover (no pages)
          setCurrentSpread(insertAt);
        }
      }
      endDrag();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && (railDragRef.current || railPending.current)) endDrag(); };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", endDrag);
    window.addEventListener("blur", endDrag);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", endDrag);
      window.removeEventListener("blur", endDrag);
      window.removeEventListener("keydown", onKey);
      endDrag();
    };
  }, [railGapAt, updateRailDrag]);

  // Optimistically exchange two slots' photo content (photoId + rotation + caption, recentred),
  // then persist. Works within one page or across the two pages of the visible spread.
  const performSwap = useCallback((from: { pageId: string; index: number }, to: { pageId: string; index: number }) => {
    setBook((prev) => {
      if (!prev) return prev;
      const a = prev.pages.find((p) => p.id === from.pageId)?.slots[from.index];
      const b = prev.pages.find((p) => p.id === to.pageId)?.slots[to.index];
      if (!a || !b) return prev;
      const withPhotoOf = (sl: PhotoSlot, src: PhotoSlot): PhotoSlot =>
        ({ ...sl, photoId: src.photoId, rotation: src.rotation, caption: src.caption, offsetX: 0.5, offsetY: 0.5, zoomScale: 1 });
      return {
        ...prev,
        pages: prev.pages.map((p) => {
          if (p.id !== from.pageId && p.id !== to.pageId) return p;
          return {
            ...p,
            slots: p.slots.map((sl, i) => {
              if (p.id === from.pageId && i === from.index) return withPhotoOf(sl, b);
              if (p.id === to.pageId && i === to.index) return withPhotoOf(sl, a);
              return sl;
            }),
          };
        }),
      };
    });
    track("book_edited", { type: "swap_photos" });
    persistEdit(null, () => swapSlots(from.pageId, from.index, to.pageId, to.index));
  }, [persistEdit]);

  // While a swap drag is active, move the ghost with the cursor (via ref, no re-render) and resolve
  // the drop target under the pointer. Only the visible spread's slots are hit-testable, so the
  // swap is naturally scoped to the two pages on screen.
  useEffect(() => {
    if (!swapFrom) return;
    const moveGhost = (x: number, y: number) => {
      if (ghostRef.current) ghostRef.current.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) rotate(-4deg)`;
    };
    moveGhost(swapStartPos.current.x, swapStartPos.current.y);
    const onMove = (e: MouseEvent) => {
      moveGhost(e.clientX, e.clientY);
      const slotEl = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest("[data-slot]") as HTMLElement | null;
      let t: { pageId: string; index: number } | null = null;
      const raw = slotEl?.dataset.slot;
      if (raw) {
        const [pid, idx] = raw.split(":");
        const cand = { pageId: pid, index: Number(idx) };
        if (!(cand.pageId === swapFrom.pageId && cand.index === swapFrom.index)) t = cand;
      }
      const prev = swapTargetRef.current;
      if (prev?.pageId !== t?.pageId || prev?.index !== t?.index) {
        swapTargetRef.current = t;
        setSwapTarget(t);
      }
    };
    const onUp = () => {
      const t = swapTargetRef.current;
      if (t) performSwap(swapFrom, t);
      swapTargetRef.current = null;
      setSwapTarget(null);
      setSwapFrom(null);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = "grabbing";
    return () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
    };
  }, [swapFrom, performSwap]);

  if (!ready) return <FullPageLoader />;

  if (loading) {
    return (
      <div style={{ minHeight: "100vh", background: "var(--sb-bg)", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div style={{ width: 36, height: 36, border: "2px solid rgba(243,234,216,0.15)", borderTopColor: "var(--sb-gold)", borderRadius: "50%", animation: "spin 1s linear infinite" }} />
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  if (!book) {
    return (
      <div style={{ minHeight: "100vh", background: "var(--sb-bg)", display: "flex", alignItems: "center", justifyContent: "center", flexDirection: "column", gap: 16 }}>
        <p style={{ color: "var(--sb-muted)", fontFamily: "var(--font-dm-sans)" }}>{error ?? "Book not found"}</p>
        <button onClick={() => router.push(`/trips/${tripId}/upload`)} style={{ padding: "10px 22px", background: "var(--sb-red)", color: "var(--sb-cream)", border: "none", borderRadius: 999, cursor: "pointer", fontFamily: "var(--font-bricolage)", fontWeight: 800 }}>← Back</button>
      </div>
    );
  }

  const pages = book.pages ?? [];

  // Fade only the edge(s) that have more content to scroll toward.
  const railTopStop = railFade.top ? "transparent 0, black 16px" : "black 0";
  const railBottomStop = railFade.bottom ? "black calc(100% - 16px), transparent 100%" : "black 100%";
  const railMask = `linear-gradient(to bottom, ${railTopStop}, ${railBottomStop})`;

  // Direct image URLs by photo id, so slots load straight from storage (no backend redirect).
  // photoUrls = full-res (main spread); thumbUrls = small display variant (rail + picker).
  const photoUrls: Record<string, string> = {};
  const thumbUrls: Record<string, string> = {};
  // Original pixel dimensions per photo — used to render rotation (rotate-then-cover-fit, matching the
  // PDF) and to warn when a photo is too low-res for its printed slot size.
  const photoDims: Record<string, { width: number; height: number }> = {};
  for (const p of photos) {
    if (p.imageUrl) photoUrls[p.id] = p.imageUrl;
    const t = p.thumbnailUrl ?? p.imageUrl;
    if (t) thumbUrls[p.id] = t;
    if (p.metadata?.width && p.metadata?.height) photoDims[p.id] = p.metadata;
  }



  const handleOffsetSaved = (pageId: string, slotIndex: number, offsetX: number, offsetY: number) => {
    setBook((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        pages: prev.pages.map((p) =>
          p.id !== pageId ? p : {
            ...p,
            slots: p.slots.map((sl, i) => i !== slotIndex ? sl : { ...sl, offsetX, offsetY }),
          }
        ),
      };
    });
  };

  const handleZoomSaved = (pageId: string, slotIndex: number, zoomScale: number) => {
    setBook((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        pages: prev.pages.map((p) =>
          p.id !== pageId ? p : {
            ...p,
            slots: p.slots.map((sl, i) => i !== slotIndex ? sl : { ...sl, zoomScale }),
          }
        ),
      };
    });
  };

  const handleRotationSaved = (pageId: string, slotIndex: number, rotation: number) => {
    setBook((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        pages: prev.pages.map((p) =>
          p.id !== pageId ? p : {
            ...p,
            slots: p.slots.map((sl, i) => i !== slotIndex ? sl : { ...sl, rotation }),
          }
        ),
      };
    });
  };

  const openPicker = (pageId: string, slotIndex: number, currentPhotoId: string) =>
    setPicker({ pageId, slotIndex, currentPhotoId });

  const handleSwapStart = (from: { pageId: string; index: number; photoId: string }, x: number, y: number) => {
    swapStartPos.current = { x, y };
    swapTargetRef.current = null;
    setSwapTarget(null);
    setSwapFrom(from);
  };

  const handlePhotoReplaced = (pageId: string, slotIndex: number, photoId: string) => {
    track("book_edited", { type: "replace", surface: canHover ? "desktop" : "touch" });
    // Optimistic: swap the photo and reset framing to match the backend.
    setBook((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        pages: prev.pages.map((p) =>
          p.id !== pageId ? p : {
            ...p,
            slots: p.slots.map((sl, i) =>
              i !== slotIndex ? sl : { ...sl, photoId, offsetX: 0.5, offsetY: 0.5, zoomScale: 1, rotation: 0 }
            ),
          }
        ),
      };
    });
    persistEdit(`${pageId}:${slotIndex}:photo`, () => updateSlotPhoto(pageId, slotIndex, photoId));
    setPicker(null);
  };

  // Photos already placed somewhere in the book — surfaced as a hint in the picker.
  const usedPhotoIds = new Set((book.pages ?? []).flatMap((p) => p.slots.map((sl) => sl.photoId)));
  // Spare photos not placed anywhere in the book — how many a page can grow into a bigger layout.
  const unusedCount = Math.max(0, photos.length - usedPhotoIds.size);

  // Swap the two facing pages of a spread. Optimistic: exchange their page numbers and re-sort, so
  // the spread immediately shows them flipped; on failure, reload the server's order.
  // Flip the two facing pages of a spread, saved as a full page order like the rail drag.
  const handleSwapPages = (left: PageData, right: PageData) => {
    applyPageOrder(pages.map((p) => (p.id === left.id ? right.id : p.id === right.id ? left.id : p.id)), "swap_pages");
  };

  const handleChangeLayout = async (pageId: string, layout: string) => {
    if (layoutBusy) return;
    track("book_edited", { type: "layout", layout, surface: canHover ? "desktop" : "touch" });
    setLayoutBusy(pageId);
    try {
      // The server recomputes slots (and fills new ones from the pool), so we replace with its
      // authoritative book rather than guessing the geometry locally.
      const updated = await updatePageLayout(pageId, layout);
      // A layout change never moves pages, so keep the local order (a page reorder may still be
      // saving) and take everything else from the server.
      setBook((prev) => {
        if (!prev) return updated;
        const local = new Map(prev.pages.map((p) => [p.id, p.pageNumber]));
        const merged = updated.pages.map((p) => ({ ...p, pageNumber: local.get(p.id) ?? p.pageNumber }));
        return { ...updated, pages: merged.sort((a, b) => a.pageNumber - b.pageNumber) };
      });
    } catch (e) {
      showNotice(e instanceof Error ? e.message : "Couldn't change the layout.");
    } finally {
      setLayoutBusy(null);
    }
  };

  return (
    // Touch screens: extra bottom room so the photo toolbar and spread nav can scroll clear of the
    // fixed "Continue to order" button.
    <div style={{ minHeight: "100vh", background: "var(--sb-bg)", paddingBottom: canHover ? 60 : 130, position: "relative" }}>
      <FlowTopbar currentStep={3} />

      {/* Hero strip */}
      {/* Sizes live in globals.css (.preview-hero*) so they can shrink on phones. */}
      <div className="preview-hero" style={{ textAlign: "center" }}>
        <div className="preview-hero-eyebrow" style={{ textTransform: "uppercase", fontWeight: 700, color: "var(--sb-gold)", fontFamily: "var(--font-dm-sans)" }}>
          Your photobook is ready
        </div>
        <h1 className="preview-hero-title" style={{ fontFamily: "var(--font-dm-sans)", fontWeight: 800, color: "var(--sb-cream)" }}>
          {book.title}
          {pages.length > 0 && <span style={{ color: "var(--sb-muted)", fontWeight: 700 }}>, {pages.length} pages.</span>}
        </h1>
        <p className="preview-hero-desc" style={{ color: "var(--sb-cream)", fontFamily: "var(--font-dm-sans)", fontWeight: 600, marginLeft: "auto", marginRight: "auto" }}>
          Everything here is editable: change any page&apos;s{" "}
          <strong style={{ color: "var(--sb-gold)", fontWeight: 800, whiteSpace: "nowrap" }}>▦ Layout</strong>,{" "}
          <strong style={{ color: "var(--sb-gold)", fontWeight: 800, whiteSpace: "nowrap" }}>⇄ Replace</strong> a photo, or reframe any shot.
        </p>
        <button
          onClick={startOnboarding}
          className="preview-hero-howto"
          style={{
            display: "inline-flex", alignItems: "center", gap: 8,
            background: "var(--sb-gold)", border: "none",
            borderRadius: 999, cursor: "pointer", fontWeight: 800,
            color: "var(--sb-bg-deep)", fontFamily: "var(--font-bricolage)",
            boxShadow: "0 6px 18px rgba(0,0,0,0.3)", transition: "transform 0.15s",
          }}
          onMouseEnter={(e) => { e.currentTarget.style.transform = "translateY(-1px)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.transform = "none"; }}
        >
          ✎ Show me how to edit
        </button>
        {showDesktopHint && (
          <div style={{ marginTop: 12 }}>
            <span role="note" style={{
              display: "inline-flex", alignItems: "center", gap: 8,
              padding: "5px 6px 5px 12px", borderRadius: 999, border: "1px solid #3d3732",
              fontSize: 12, color: "var(--sb-muted)", fontFamily: "var(--font-dm-sans)", lineHeight: 1.3,
            }}>
              Tip: editing is easier on a computer
              <button onClick={dismissDesktopHint} aria-label="Dismiss tip" style={{
                width: 20, height: 20, display: "inline-flex", alignItems: "center", justifyContent: "center",
                background: "rgba(243,234,216,0.08)", border: "none", borderRadius: "50%",
                color: "var(--sb-muted)", fontSize: 13, lineHeight: 1, cursor: "pointer", padding: 0,
              }}>×</button>
            </span>
          </div>
        )}
      </div>

      {/* 3-column layout */}
      <div className="flow-preview-grid">

        {/* Left rail: spread thumbnails */}
        <div ref={railRef} onScroll={updateRailFade} className="flow-preview-thumbs" style={{ position: "sticky", top: 100, alignSelf: "start", flexDirection: "column", gap: 8, height: railHeight, maxHeight: railHeight ?? "calc(100vh - 210px)", overflowY: "auto", padding: 4, maskImage: railMask, WebkitMaskImage: railMask }}>
          {/* Insertion line while dragging a spread (absolute, so it never shifts the thumbnails). */}
          {railDrag && railDrag.gap !== null && (
            <div aria-hidden style={{
              position: "absolute", left: 2, right: 2, top: railDrag.lineTop, height: 3, borderRadius: 2,
              background: "var(--sb-gold)", boxShadow: "0 0 0 1px rgba(20,17,15,0.4)", zIndex: 3, pointerEvents: "none",
            }} />
          )}
          {spreads.map((sp, idx) => {
            const isCover = idx === 0;
            const firstInterior = idx === 1;
            const draggable = !!pairs && idx >= pairs.start && idx <= pairs.end && (pairs.end > pairs.start);
            const isDragSource = railDrag?.from === idx;

            return (
              <div
                key={idx}
                ref={(el) => { thumbRefs.current[idx] = el; }}
                onClick={() => { if (suppressRailClick.current) return; navSource.current = "rail"; setCurrentSpread(idx); }}
                onPointerDown={draggable ? (e) => {
                  // Mouse and pen only: on touch the rail scrolls, and the swap button still works.
                  if (e.pointerType === "touch" || e.button !== 0) return;
                  e.preventDefault(); // no native image drag or text selection
                  railPending.current = { idx, x: e.clientX, y: e.clientY, width: e.currentTarget.offsetWidth };
                } : undefined}
                title={draggable ? "Drag to move these pages" : undefined}
                data-onboard={draggable && idx === pairs?.start ? "rearrange" : undefined}
                style={{
                  ...spreadThumbStyle(currentSpread === idx),
                  cursor: draggable ? (railDrag ? "grabbing" : "grab") : "pointer",
                  opacity: isDragSource ? 0.35 : 1,
                  touchAction: "pan-y",
                }}
              >
                <SpreadThumbContent spread={sp} isCover={isCover} isFirstInterior={firstInterior} book={book} tripId={tripId} photoUrls={thumbUrls} />
              </div>
            );
          })}
        </div>

        {/* Drag ghost: a copy of the dragged spread that follows the pointer (moved via ref). */}
        {railDrag && spreads[railDrag.from]?.length === 2 && (
          <div ref={railGhostRef} aria-hidden style={{
            position: "fixed", zIndex: 500, pointerEvents: "none",
            left: railDrag.startX - railDrag.width / 2, top: railDrag.startY - (railDrag.width * 705.6 / 993.6) / 2,
            width: railDrag.width, aspectRatio: "993.6 / 705.6", display: "flex",
            borderRadius: 6, overflow: "hidden", border: "2px solid var(--sb-gold)", background: "var(--sb-cream)",
            boxShadow: "0 12px 28px rgba(0,0,0,0.5)", transform: "rotate(-2deg)", opacity: 0.95,
          }}>
            <ThumbHalf page={spreads[railDrag.from][0]} tripId={tripId} photoUrls={thumbUrls} />
            <ThumbHalf page={spreads[railDrag.from][1]} tripId={tripId} photoUrls={thumbUrls} />
          </div>
        )}

        {/* Center: book spread — all spreads rendered, CSS-toggled to preserve image cache */}
        <div>
          <div className="preview-book" style={{ display: "flex", justifyContent: "center", position: "relative" }}>
            <SpreadFrame frameRef={boxRef} gutter={currentSpread !== 0}>
              {spreads.map((sp, idx) => {
                const visible = idx === currentSpread;
                const isCoverSpread = idx === 0;
                const isFirstInterior = idx === 1;
                // Outside the mounted window: render an empty shell (no <img>) so
                // its full-res photos aren't fetched until we navigate near it.
                if (!mounted.has(idx)) {
                  return (
                    <div key={idx} style={{
                      position: "absolute", inset: 10, background: "var(--sb-cream)",
                      opacity: visible ? 1 : 0, pointerEvents: "none",
                    }} />
                  );
                }
                return (
                  <div key={idx} data-spread-visible={visible ? "true" : undefined} style={{
                    position: "absolute", inset: 10, display: "flex",
                    borderRadius: 3, overflow: "hidden",
                    opacity: visible ? 1 : 0,
                    pointerEvents: visible ? "auto" : "none",
                    transition: "opacity 0.15s",
                  }}>
                    <SpreadPages
                      spread={sp}
                      isCover={isCoverSpread}
                      isFirstInterior={isFirstInterior}
                      book={book}
                      renderPage={(p) => <PageRenderer page={p} tripId={tripId} photoUrls={photoUrls} thumbUrls={thumbUrls} onImageError={refreshPhotoUrls} onOffsetSaved={handleOffsetSaved} onZoomSaved={handleZoomSaved} onRotationSaved={handleRotationSaved} onReplace={openPicker} photoDims={photoDims} nudgeLayout={nudgePageId === p.id} onChangeLayout={handleChangeLayout} unusedCount={unusedCount} busy={layoutBusy === p.id} onSwapStart={handleSwapStart} swapFrom={swapFrom} swapTarget={swapTarget} persistEdit={persistEdit} resyncVersion={resyncVersion} selectedSlot={activeSelection} onSelectSlot={setSelectedSlot} toolbarEl={toolbarEl} />}
                    />
                  </div>
                );
              })}
            </SpreadFrame>
            {/* Swap the two facing pages. Centred on the gutter (vertical middle of the book). Fades
                in while the book is hovered (always shown on touch screens) and hides during a photo
                drag. Rendered above the spread (zIndex 8) so it stays clickable over slot controls. */}
            {spreads[currentSpread]?.length === 2 && !swapFrom && (
              <button
                className="spread-swap-btn"
                data-onboard="swap-pages"
                onClick={() => { const [l, r] = spreads[currentSpread]; handleSwapPages(l, r); }}
                title="Swap these two pages"
                aria-label="Swap these two pages"
                style={{
                  position: "absolute", top: "50%", left: "50%", transform: "translate(-50%, -50%)", zIndex: 8,
                  width: 34, height: 34, padding: 0, borderRadius: "50%", border: "1px solid #5a5249",
                  display: "inline-flex", alignItems: "center", justifyContent: "center",
                  background: "var(--sb-panel)", color: "var(--sb-cream)",
                  fontSize: 16, lineHeight: 1, cursor: "pointer", boxShadow: "0 4px 12px rgba(0,0,0,0.4)",
                }}
              >
                ⇄
              </button>
            )}
          </div>

          {/* Touch: the selected photo's toolbar renders into this box (via a portal from its slot);
              with nothing selected it says how to start. */}
          {!canHover && currentSpread !== 0 && (
            <div style={{ marginTop: 14 }}>
              {!activeSelection && (
                <div style={{ padding: "14px 16px", borderRadius: 14, border: "1px dashed #5a5249", color: "var(--sb-cream)", fontSize: 14, fontWeight: 600, textAlign: "center", fontFamily: "var(--font-dm-sans)" }}>
                  Tap any photo to edit it
                </div>
              )}
              <div ref={setToolbarEl} />
            </div>
          )}

          {/* Nav under book */}
          <SpreadNav current={currentSpread} total={spreads.length} onPrev={() => { navSource.current = "arrows"; setCurrentSpread((c) => Math.max(0, c - 1)); }} onNext={() => { navSource.current = "arrows"; setCurrentSpread((c) => Math.min(spreads.length - 1, c + 1)); }} />
        </div>

        {/* Right: panel — hidden on mobile */}
        <div className="flow-preview-panel" style={{ position: "sticky", top: 100, background: "var(--sb-panel)", borderRadius: 18, border: "1px solid #46403a", padding: 20 }}>
          <button
            onClick={() => setConfirmRegen(true)}
            style={{
              display: "flex", alignItems: "center", gap: 10,
              width: "100%", padding: "12px 14px", marginBottom: 16,
              background: "var(--sb-panel-2)", border: "none",
              borderRadius: 12, cursor: "pointer", textAlign: "left",
              fontSize: 13, color: "var(--sb-cream)", fontFamily: "var(--font-dm-sans)",
              transition: "background 0.15s",
            }}
            onMouseEnter={(e) => (e.currentTarget.style.background = "#524b44")}
            onMouseLeave={(e) => (e.currentTarget.style.background = "var(--sb-panel-2)")}
          >
            <div style={{ width: 28, height: 28, borderRadius: 8, background: "rgba(232,179,44,0.16)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 14, color: "var(--sb-gold)", flexShrink: 0 }}>
              ↻
            </div>
            <div>
              <div style={{ fontWeight: 700 }}>Regenerate layout</div>
            </div>
          </button>

          <div style={{ height: 1, background: "#46403a", marginBottom: 16 }} />

          {/* Cover mini */}
          <div
            onClick={() => router.push(`/trips/${tripId}/cover?bookId=${book.id}`)}
            style={{ display: "flex", gap: 10, alignItems: "center", padding: 8, borderRadius: 10, cursor: "pointer" }}
            onMouseEnter={(e) => (e.currentTarget.style.background = "var(--sb-panel-2)")}
            onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
          >
            <div style={{ width: 42, flexShrink: 0 }}>
              <CountryCover country={book.coverCountry} title={book.title} description={book.subtitle ?? ""} bg={book.coverPaletteId ?? null} style={{ width: 42 }} />
            </div>
            <div style={{ flex: 1, fontSize: 12 }}>
              <div style={{ color: "var(--sb-muted)", fontSize: 10, marginBottom: 2, textTransform: "uppercase", letterSpacing: "0.1em", fontFamily: "var(--font-dm-sans)" }}>Cover</div>
              <div style={{ fontFamily: "var(--font-bricolage)", fontWeight: 800, color: "var(--sb-gold)" }}>Edit →</div>
            </div>
          </div>
        </div>
      </div>

      {/* Sticky continue button (no bar) */}
      <button
        onClick={() => { track("continue_to_order_clicked", { book_id: book.id, spread: currentSpread }); router.push(`/trips/${tripId}/order?bookId=${book.id}`); }}
        style={{
          position: "fixed", bottom: 18, right: 48, zIndex: 10,
          display: "inline-flex", alignItems: "center", gap: 10,
          padding: "14px 26px", background: "var(--sb-red)", color: "var(--sb-cream)",
          borderRadius: 999, fontWeight: 800, fontSize: 14, border: "none", cursor: "pointer",
          fontFamily: "var(--font-bricolage)",
          boxShadow: "0 10px 30px rgba(0,0,0,0.4)",
        }}
      >
        Continue to order
        <span style={{
          width: 24, height: 24, background: "var(--sb-cream)", color: "var(--sb-red)",
          borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12,
        }}>→</span>
      </button>

      {confirmRegen && (
        <ConfirmRegenerateModal
          onCancel={() => setConfirmRegen(false)}
          onConfirm={() => router.push(`/trips/${tripId}/generating?regenerateFrom=${book.id}`)}
        />
      )}

      {picker && (
        <PhotoPickerModal
          tripId={tripId}
          photos={photos}
          usedPhotoIds={usedPhotoIds}
          currentPhotoId={picker.currentPhotoId}
          upload={upload}
          onClose={() => setPicker(null)}
          onSelect={(photoId) => handlePhotoReplaced(picker.pageId, picker.slotIndex, photoId)}
        />
      )}

      {/* Floating ghost that follows the cursor during a swap drag (positioned via ref). */}
      {swapFrom && (
        <div
          ref={ghostRef}
          style={{
            position: "fixed", left: 0, top: 0, zIndex: 400, pointerEvents: "none",
            width: 132, height: 92, borderRadius: 8, overflow: "hidden",
            border: "2px solid var(--sb-cream)", boxShadow: "0 14px 34px rgba(0,0,0,0.5)", opacity: 0.92,
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={thumbUrls[swapFrom.photoId] ?? photoUrls[swapFrom.photoId] ?? getPhotoImageUrl(tripId, swapFrom.photoId)}
            alt=""
            style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
          />
        </div>
      )}

      {notice && (
        <div style={{
          position: "fixed", bottom: 84, left: "50%", transform: "translateX(-50%)", zIndex: 300,
          background: "var(--sb-panel)", color: "var(--sb-cream)", border: "1px solid #46403a",
          borderRadius: 12, padding: "12px 18px", maxWidth: 420, textAlign: "center",
          fontFamily: "var(--font-dm-sans)", fontSize: 13, boxShadow: "0 10px 30px rgba(0,0,0,0.4)",
        }}>
          {notice}
        </div>
      )}

      {showOnboarding && (
        <PreviewOnboarding
          onClose={closeOnboarding}
          includeSwapPages={spreads[tourSpreadIndex(pages.length)]?.length === 2}
          includeRearrange={!!pairs && pairs.end > pairs.start}
        />
      )}

      <style>{`
        @keyframes shimmer { 0% { opacity: 1; } 50% { opacity: 0.5; } 100% { opacity: 1; } }
        .shimmer { animation: shimmer 1.4s ease-in-out infinite; }
        .spread-swap-btn { opacity: 0; pointer-events: none; transition: opacity 0.15s, background 0.15s; }
        .preview-book:hover .spread-swap-btn, .spread-swap-btn:focus-visible { opacity: 1; pointer-events: auto; }
        .spread-swap-btn:hover { background: var(--sb-panel-2) !important; border-color: var(--sb-gold) !important; }
        @media (hover: none) { .spread-swap-btn { opacity: 1; pointer-events: auto; } }
        @keyframes spin { to { transform: rotate(360deg); } }
      `}</style>
    </div>
  );
}

function PhotoPickerModal({ tripId, photos, usedPhotoIds, currentPhotoId, upload, onClose, onSelect }: {
  tripId: string;
  photos: Photo[];
  usedPhotoIds: Set<string>;
  currentPhotoId: string;
  upload: Pick<ReturnType<typeof usePhotoUpload>, "handleFiles" | "pendingCards" | "uploading" | "uploadPct" | "error" | "dismissPending" | "thumbUrls">;
  onClose: () => void;
  onSelect: (photoId: string) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const onPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    if (files.length) {
      // Show the new photos where they land: the full timeline, not a single day.
      setDayFilter("all");
      // Scroll to the first of this batch once it arrives (see the effect below).
      knownIdsAtPick.current = new Set(photos.map((p) => p.id));
      upload.handleFiles(files);
    }
    e.target.value = ""; // so picking the same file again re-fires change
  };
  // Photos added in this visit (they have a local thumbnail), badged "New" so they're easy to spot.
  const isNew = (id: string) => upload.thumbUrls.current.has(id);
  // New photos slot into the timeline by capture date (undated ones go last), often far from where
  // the picker is scrolled. After a pick, bring the first photo of that batch into view once it's
  // uploaded; later arrivals in the same batch don't move the scroll again.
  const tileEls = useRef(new Map<string, HTMLButtonElement>());
  const knownIdsAtPick = useRef<Set<string> | null>(null);
  useEffect(() => {
    const known = knownIdsAtPick.current;
    if (!known) return;
    const first = photos.find((p) => !known.has(p.id) && isNew(p.id));
    if (!first) return;
    knownIdsAtPick.current = null;
    // Wait a frame so the tile is laid out in its column before scrolling to it.
    requestAnimationFrame(() => tileEls.current.get(first.id)?.scrollIntoView({ behavior: "smooth", block: "center" }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isNew reads a ref; photos is the trigger
  }, [photos]);
  const COL_W = 160;
  const GAP = 10;
  // CSS columns fill top-to-bottom (column-major), which scrambles the chronological order when read
  // left-to-right. So we distribute photos into N explicit columns round-robin (photo i -> column
  // i % N): the top row then reads 0,1,2,3, the next 4,5,6,7, etc. — masonry that reads horizontally.
  const scrollRef = useRef<HTMLDivElement>(null);
  const currentTileRef = useRef<HTMLButtonElement>(null);
  const [colCount, setColCount] = useState(4);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setColCount(Math.max(1, Math.floor((el.clientWidth + GAP) / (COL_W + GAP))));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // On open, position the picker so the currently-used photo sits in the middle, letting the user pick
  // photos taken around the same time instead of starting at the top. useLayoutEffect sets scrollTop
  // before paint so the modal simply appears already scrolled — no visible jump. Keyed on colCount so
  // it re-centers once the columns have been measured.
  useLayoutEffect(() => {
    const container = scrollRef.current;
    const tile = currentTileRef.current;
    if (!container || !tile) return;
    const offsetWithin = tile.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    container.scrollTop = offsetWithin - container.clientHeight / 2 + tile.clientHeight / 2;
  }, [colCount]);

  // Day filter: group photos by the calendar day they were taken. Day 1 is the earliest photo's day
  // and numbering follows the calendar, so a day with no photos leaves a gap (Day 1, Day 3).
  const { dayOf, dayChips, hasUndated } = useMemo(() => buildDayIndex(photos), [photos]);
  const [dayFilter, setDayFilter] = useState<DayFilter>("all");
  const showDayFilter = dayChips.length > 1 || (dayChips.length === 1 && hasUndated);
  const visiblePhotos = dayFilter === "all" ? photos : photos.filter((p) => dayOf.get(p.id) === dayFilter);
  const selectDay = (f: DayFilter) => {
    setDayFilter(f);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  const columns: Photo[][] = Array.from({ length: colCount }, () => []);
  visiblePhotos.forEach((photo, i) => columns[i % colCount].push(photo));

  const renderTile = (photo: Photo) => {
    const isCurrent = photo.id === currentPhotoId;
    const isUsed = usedPhotoIds.has(photo.id) && !isCurrent;
    const w = photo.metadata?.width || 0;
    const h = photo.metadata?.height || 0;
    const aspectRatio = w > 0 && h > 0 ? `${w} / ${h}` : "1 / 1";
    return (
      <button
        key={photo.id}
        ref={(el) => {
          if (isCurrent) currentTileRef.current = el;
          if (el) tileEls.current.set(photo.id, el);
          else tileEls.current.delete(photo.id);
        }}
        onClick={() => !isCurrent && onSelect(photo.id)}
        disabled={isCurrent}
        style={{
          position: "relative", display: "block", width: "100%",
          padding: 0, overflow: "hidden",
          borderRadius: 8, cursor: isCurrent ? "default" : "pointer",
          border: `2px solid ${isCurrent ? "var(--sb-gold)" : "#46403a"}`,
          background: "var(--sb-panel-2)",
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={upload.thumbUrls.current.get(photo.id) ?? photo.thumbnailUrl ?? photo.imageUrl ?? getPhotoImageUrl(tripId, photo.id)}
          alt={photo.originalFilename ?? ""}
          loading="lazy"
          style={{ width: "100%", aspectRatio, height: "auto", display: "block", objectFit: "contain", opacity: isCurrent ? 0.55 : 1 }}
        />
        {isCurrent && (
          <div style={{ position: "absolute", top: 6, left: 6, background: "var(--sb-gold)", color: "var(--sb-bg-deep)", fontSize: 10, fontWeight: 700, padding: "2px 6px", borderRadius: 100, fontFamily: "var(--font-dm-sans)" }}>
            In this frame
          </div>
        )}
        {isUsed && (
          <div style={{ position: "absolute", top: 6, left: 6, background: "rgba(20,17,15,0.8)", color: "var(--sb-cream)", fontSize: 10, fontWeight: 700, padding: "2px 6px", borderRadius: 100, fontFamily: "var(--font-dm-sans)" }}>
            In book
          </div>
        )}
        {!isCurrent && !isUsed && isNew(photo.id) && (
          <div style={{ position: "absolute", top: 6, left: 6, background: "var(--sb-gold)", color: "var(--sb-bg-deep)", fontSize: 10, fontWeight: 700, padding: "2px 6px", borderRadius: 100, fontFamily: "var(--font-dm-sans)" }}>
            New
          </div>
        )}
      </button>
    );
  };

  return (
    <div
      onClick={onClose}
      style={{
        position: "fixed", inset: 0, zIndex: 200,
        background: "rgba(20,17,15,0.7)", backdropFilter: "blur(2px)",
        display: "flex", alignItems: "center", justifyContent: "center", padding: 24,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "var(--sb-panel)", width: "100%", maxWidth: 900,
          maxHeight: "85vh", borderRadius: 16, padding: 24,
          display: "flex", flexDirection: "column",
          boxShadow: "0 24px 60px rgba(0,0,0,0.5)",
          border: "1px solid #46403a",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 16 }}>
          <div>
            <div style={{ fontFamily: "var(--font-dm-sans)", fontSize: 20, fontWeight: 800, letterSpacing: "-0.03em", color: "var(--sb-cream)" }}>Replace photo</div>
            <div style={{ fontSize: 13, color: "var(--sb-muted)", marginTop: 2, fontFamily: "var(--font-dm-sans)" }}>Pick any photo from this trip, or add more.</div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
          {/* `image/*` rather than a MIME list: a narrow list greys out HEIC photos in the iOS picker.
              The upload pipeline validates types and converts HEIC after selection. */}
          <input ref={fileInput} type="file" accept="image/*" multiple onChange={onPick} style={{ display: "none" }} />
          <button
            onClick={() => fileInput.current?.click()}
            style={{
              padding: "8px 14px", borderRadius: 999, border: "1px solid var(--sb-gold)", background: "transparent",
              cursor: "pointer", fontSize: 13, fontWeight: 700, color: "var(--sb-gold)", fontFamily: "var(--font-dm-sans)", whiteSpace: "nowrap",
            }}
          >
            + Add photos
          </button>
          <button
            onClick={onClose}
            style={{ width: 32, height: 32, borderRadius: "50%", border: "1px solid #5a5249", background: "transparent", cursor: "pointer", fontSize: 16, color: "var(--sb-gold)" }}
          >
            ✕
          </button>
          </div>
        </div>

        {(upload.uploading || upload.error || upload.pendingCards.length > 0) && (
          <AddPhotosStatus pendingCards={upload.pendingCards} uploading={upload.uploading} uploadPct={upload.uploadPct} error={upload.error} onDismiss={upload.dismissPending} />
        )}

        {showDayFilter && (
          <div role="tablist" aria-label="Filter by day" style={{ display: "flex", gap: 8, overflowX: "auto", paddingBottom: 12, marginBottom: 4, flexShrink: 0 }}>
            <DayChip label="All" active={dayFilter === "all"} onClick={() => selectDay("all")} />
            {dayChips.map((d) => (
              <DayChip key={d.day} label={`Day ${d.day}`} sub={d.dateLabel} active={dayFilter === d.day} onClick={() => selectDay(d.day)} />
            ))}
            {hasUndated && <DayChip label="No date" active={dayFilter === "undated"} onClick={() => selectDay("undated")} />}
          </div>
        )}

        <div ref={scrollRef} style={{ overflowY: "auto" }}>
          {photos.length === 0 ? (
            <div style={{ textAlign: "center", color: "var(--sb-muted)", fontSize: 13, padding: 40, fontFamily: "var(--font-dm-sans)" }}>
              No photos found for this trip.
            </div>
          ) : (
            // Explicit columns, filled round-robin, so photos read left-to-right in chronological
            // order while keeping each tile's true aspect ratio (no crop).
            <div style={{ display: "flex", gap: GAP, alignItems: "flex-start" }}>
              {columns.map((column, ci) => (
                <div key={ci} style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: GAP }}>
                  {column.map(renderTile)}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Asks before regenerating: a new version is built from scratch, so the user's edits don't carry over. */
function ConfirmRegenerateModal({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onCancel(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
  return (
    <div
      onClick={onCancel}
      style={{
        position: "fixed", inset: 0, zIndex: 300, background: "rgba(20,17,15,0.7)", backdropFilter: "blur(2px)",
        display: "flex", alignItems: "center", justifyContent: "center", padding: 24,
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="regen-title"
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "var(--sb-panel)", borderRadius: 18, padding: "32px 32px 26px", maxWidth: 420, width: "100%",
          border: "1px solid #46403a", boxShadow: "0 24px 60px rgba(0,0,0,0.5)", fontFamily: "var(--font-dm-sans)",
        }}
      >
        <h2 id="regen-title" style={{ fontSize: 22, fontWeight: 800, letterSpacing: "-0.03em", color: "var(--sb-cream)", marginBottom: 10, lineHeight: 1.15 }}>
          Rebuild your book?
        </h2>
        <p style={{ fontSize: 14, color: "var(--sb-muted)", lineHeight: 1.6, marginBottom: 24 }}>
          We&apos;ll pick the best shots again from all your photos, including any you&apos;ve added, and lay out a
          fresh book. <strong style={{ color: "var(--sb-cream)", fontWeight: 700 }}>Your edits won&apos;t carry over.</strong>
        </p>
        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", flexWrap: "wrap" }}>
          <button
            onClick={onCancel}
            autoFocus
            style={{
              padding: "11px 18px", borderRadius: 999, border: "1px solid #5a5249", background: "transparent",
              color: "var(--sb-cream)", fontSize: 14, fontWeight: 700, cursor: "pointer", fontFamily: "var(--font-dm-sans)",
            }}
          >
            Keep my edits
          </button>
          <button
            onClick={onConfirm}
            style={{
              padding: "11px 18px", borderRadius: 999, border: "none", background: "var(--sb-red)",
              color: "var(--sb-cream)", fontSize: 14, fontWeight: 800, cursor: "pointer", fontFamily: "var(--font-bricolage)",
            }}
          >
            Rebuild book
          </button>
        </div>
      </div>
    </div>
  );
}

/** Progress and in-flight tiles for photos being added from the Replace picker. */
function AddPhotosStatus({ pendingCards, uploading, uploadPct, error, onDismiss }: {
  pendingCards: PendingCard[];
  uploading: boolean;
  uploadPct: number;
  error: string | null;
  onDismiss: (id: string) => void;
}) {
  const failed = pendingCards.filter((c) => c.error).length;
  const inFlight = pendingCards.length - failed;
  return (
    <div style={{ marginBottom: 14, flexShrink: 0, fontFamily: "var(--font-dm-sans)" }}>
      {uploading && (
        <>
          <div style={{ height: 6, background: "var(--sb-panel-2)", borderRadius: 999, overflow: "hidden" }}>
            <div style={{ height: "100%", width: `${uploadPct}%`, background: "var(--sb-gold)", transition: "width 0.2s" }} />
          </div>
          <div style={{ fontSize: 12, color: "var(--sb-muted)", marginTop: 6 }}>
            Adding {inFlight} photo{inFlight === 1 ? "" : "s"}… {uploadPct}%. They&apos;ll appear below as they finish.
          </div>
        </>
      )}
      {failed > 0 && (
        <div style={{ fontSize: 12, color: "var(--sb-red)", marginTop: 6 }}>
          {failed} photo{failed === 1 ? "" : "s"} couldn&apos;t be added.
        </div>
      )}
      {error && <div style={{ fontSize: 12, color: "var(--sb-red)", marginTop: 6 }}>{error}</div>}
      {pendingCards.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(72px, 1fr))", gap: 8, marginTop: 10, maxHeight: 168, overflowY: "auto" }}>
          {pendingCards.map((card) => <PendingTile key={card.tempId} card={card} onDismiss={onDismiss} />)}
        </div>
      )}
    </div>
  );
}

type DayFilter = "all" | "undated" | number;

/** Local calendar-day key (days since epoch). EXIF capture times carry no zone and are read as the
 *  uploader's local time, so formatting back in local time recovers the wall-clock day. */
function localDayKey(d: Date): number {
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
}

function buildDayIndex(photos: Photo[]) {
  const dayOf = new Map<string, number | "undated">();
  const dated: { id: string; key: number; date: Date }[] = [];
  for (const p of photos) {
    const raw = p.metadata?.takenAt;
    const date = raw ? new Date(raw) : null;
    if (date && !Number.isNaN(date.getTime())) dated.push({ id: p.id, key: localDayKey(date), date });
    else dayOf.set(p.id, "undated");
  }
  const firstKey = dated.length ? Math.min(...dated.map((d) => d.key)) : 0;
  const chips = new Map<number, string>();
  for (const d of dated) {
    const day = d.key - firstKey + 1;
    dayOf.set(d.id, day);
    if (!chips.has(day)) chips.set(day, d.date.toLocaleDateString(undefined, { month: "short", day: "numeric" }));
  }
  const dayChips = [...chips.entries()].sort((a, b) => a[0] - b[0]).map(([day, dateLabel]) => ({ day, dateLabel }));
  return { dayOf, dayChips, hasUndated: dated.length < photos.length };
}

function DayChip({ label, sub, active, onClick }: { label: string; sub?: string; active: boolean; onClick: () => void }) {
  return (
    <button
      role="tab"
      aria-selected={active}
      onClick={onClick}
      style={{
        flexShrink: 0, padding: "6px 12px", borderRadius: 100, cursor: "pointer",
        fontFamily: "var(--font-dm-sans)", fontSize: 13, fontWeight: 700, whiteSpace: "nowrap",
        border: `1px solid ${active ? "var(--sb-gold)" : "#5a5249"}`,
        background: active ? "var(--sb-gold)" : "transparent",
        color: active ? "var(--sb-bg-deep)" : "var(--sb-cream)",
      }}
    >
      {label}
      {sub && <span style={{ fontWeight: 500, opacity: 0.7, marginLeft: 6 }}>{sub}</span>}
    </button>
  );
}

/** The intentionally-empty opening/closing page — labelled so it doesn't read as a bug. */
