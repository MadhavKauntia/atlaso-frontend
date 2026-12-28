"use client";

import { use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Book, Photo } from "@/lib/api";
import {
  buildSpreads, PageRenderer, SPREAD_INSET_STYLE, SpreadFrame, SpreadNav, SpreadPages, SpreadThumbContent, spreadThumbStyle,
} from "@/components/book/BookSpreads";

// Read-only view of a book exactly as the customer sees it on the preview, opened from the admin
// panel: the same thumbnail rail, one spread at a time, and the same prev/next navigation, all drawn
// with the preview's own components. Editing is off.

const API = `${process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8080"}/api/admin`;
const KEY_STORAGE = "atlaso_admin_key";

interface BookPreview {
  book: Book;
  photos: Photo[];
  ownerEmail: string | null;
  ownerName: string | null;
  latest: boolean;
  orderNumber: number | null;
}

/** The admin key arrives in the URL fragment (#k=…), which never reaches a server. Keep it for this
 *  tab only, and strip it from the address bar so it isn't left in history or a copied link. */
function readAdminKey(): string | null {
  if (typeof window === "undefined") return null;
  const m = window.location.hash.match(/[#&]k=([^&]+)/);
  if (m) {
    const key = decodeURIComponent(m[1]);
    try { sessionStorage.setItem(KEY_STORAGE, key); } catch { /* storage blocked: use it for this load */ }
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    return key;
  }
  try { return sessionStorage.getItem(KEY_STORAGE); } catch { return null; }
}

async function fetchPreview(bookId: string): Promise<BookPreview> {
  const key = readAdminKey();
  if (!key) throw new Error("Open this page from the admin panel.");
  const res = await fetch(`${API}/books/${bookId}`, { headers: { "X-Admin-Key": key } });
  if (res.status === 401) throw new Error("Your admin session has expired. Open this page from the admin panel again.");
  if (res.status === 404) throw new Error("Book not found.");
  if (!res.ok) throw new Error("Couldn't load this book.");
  return res.json();
}

export default function InternalBookPage({ params }: { params: Promise<{ bookId: string }> }) {
  const { bookId } = use(params);
  const [data, setData] = useState<BookPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState(0);
  // Spreads whose images have been mounted: the current one and its neighbours, kept once visited
  // (same window as the customer preview), so a 50-page book doesn't fetch every photo up front.
  const [mounted, setMounted] = useState<Set<number>>(() => new Set([0, 1]));
  const boxRef = useRef<HTMLDivElement>(null);
  const [railHeight, setRailHeight] = useState<number>();
  const thumbRefs = useRef<(HTMLDivElement | null)[]>([]);

  useEffect(() => {
    fetchPreview(bookId).then(setData).catch((e: unknown) => setError(e instanceof Error ? e.message : "Couldn't load this book."));
  }, [bookId]);

  // A full image failed (e.g. its 1h presigned URL expired): reload for fresh URLs, at most every 30s.
  const lastRefresh = useRef(0);
  const refreshUrls = useCallback(() => {
    if (Date.now() - lastRefresh.current < 30_000) return;
    lastRefresh.current = Date.now();
    fetchPreview(bookId).then(setData).catch(() => {});
  }, [bookId]);

  // Same lookups the customer preview builds: full-size URLs for the spread, small ones for the rail,
  // and original dimensions by photo.
  const { photoUrls, thumbUrls, photoDims } = useMemo(() => {
    const urls: Record<string, string> = {};
    const thumbs: Record<string, string> = {};
    const dims: Record<string, { width: number; height: number }> = {};
    for (const p of data?.photos ?? []) {
      if (p.imageUrl) urls[p.id] = p.imageUrl;
      const t = p.thumbnailUrl ?? p.imageUrl;
      if (t) thumbs[p.id] = t;
      if (p.metadata?.width && p.metadata?.height) dims[p.id] = p.metadata;
    }
    return { photoUrls: urls, thumbUrls: thumbs, photoDims: dims };
  }, [data]);

  const spreads = useMemo(() => buildSpreads(data?.book.pages ?? []), [data]);

  const go = useCallback((target: number) => {
    const n = Math.max(0, Math.min(spreads.length - 1, target));
    setCurrent(n);
    setMounted((prev) => {
      const next = new Set(prev);
      next.add(n);
      next.add(n + 1);
      if (n > 0) next.add(n - 1);
      return next;
    });
    thumbRefs.current[n]?.scrollIntoView({ block: "nearest" });
  }, [spreads.length]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") go(current - 1);
      if (e.key === "ArrowRight") go(current + 1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [go, current]);

  // Size the rail to the book, like the customer preview.
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setRailHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [data]);

  if (error || !data) {
    return (
      <div style={{ minHeight: "100vh", background: "var(--sb-bg)", color: "var(--sb-muted)", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "var(--font-dm-sans)", padding: 24, textAlign: "center" }}>
        {error ?? "Loading book…"}
      </div>
    );
  }

  const { book } = data;
  const tripId = book.tripId;
  const pages = book.pages ?? [];
  const onScreen = spreads[current] ?? [];

  return (
    <div style={{ minHeight: "100vh", background: "var(--sb-bg)", paddingBottom: 60, fontFamily: "var(--font-dm-sans)" }}>
      <div style={{ padding: "26px 48px 18px", textAlign: "center" }}>
        <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: "0.25em", fontWeight: 700, color: "var(--sb-gold)", marginBottom: 10 }}>
          Internal · read-only book preview
        </div>
        <h1 style={{ fontSize: 38, fontWeight: 800, lineHeight: 1.05, letterSpacing: "-0.03em", marginBottom: 8, color: "var(--sb-cream)" }}>
          {book.title}
          {pages.length > 0 && <span style={{ color: "var(--sb-muted)", fontWeight: 700 }}>, {pages.length} pages.</span>}
        </h1>
        <p style={{ fontSize: 14, color: "var(--sb-muted)" }}>
          Exactly what the customer sees on their preview. Use ← → or the thumbnails to move between spreads.
        </p>
      </div>

      <div className="flow-preview-grid">
        {/* Left rail: spread thumbnails */}
        <div className="flow-preview-thumbs" style={{ position: "sticky", top: 24, alignSelf: "start", flexDirection: "column", gap: 8, height: railHeight, maxHeight: railHeight ?? "calc(100vh - 210px)", overflowY: "auto", padding: 4 }}>
          {spreads.map((sp, idx) => (
            <div
              key={idx}
              ref={(el) => { thumbRefs.current[idx] = el; }}
              onClick={() => go(idx)}
              style={{ ...spreadThumbStyle(current === idx), cursor: "pointer" }}
            >
              <SpreadThumbContent spread={sp} isCover={idx === 0} isFirstInterior={idx === 1} book={book} tripId={tripId} photoUrls={thumbUrls} />
            </div>
          ))}
        </div>

        {/* Center: the book, one spread at a time — all rendered, CSS-toggled to keep loaded images */}
        <div>
          <div className="preview-book" style={{ display: "flex", justifyContent: "center", position: "relative" }}>
            <SpreadFrame frameRef={boxRef} gutter={current !== 0}>
              {spreads.map((sp, idx) => {
                const visible = idx === current;
                if (!mounted.has(idx)) {
                  return <div key={idx} style={{ position: "absolute", inset: 10, background: "var(--sb-cream)", opacity: visible ? 1 : 0, pointerEvents: "none" }} />;
                }
                return (
                  <div key={idx} data-spread-visible={visible ? "true" : undefined} style={{ ...SPREAD_INSET_STYLE, opacity: visible ? 1 : 0, pointerEvents: visible ? "auto" : "none", transition: "opacity 0.15s" }}>
                    <SpreadPages
                      spread={sp}
                      isCover={idx === 0}
                      isFirstInterior={idx === 1}
                      book={book}
                      renderPage={(p) => <PageRenderer page={p} tripId={tripId} photoUrls={photoUrls} thumbUrls={thumbUrls} onImageError={refreshUrls} photoDims={photoDims} readOnly />}
                    />
                  </div>
                );
              })}
            </SpreadFrame>
          </div>
          <SpreadNav current={current} total={spreads.length} onPrev={() => go(current - 1)} onNext={() => go(current + 1)} />
        </div>

        {/* Right: book details for the team (the customer sees their editing tools here) */}
        <div className="flow-preview-panel" style={{ position: "sticky", top: 24, background: "var(--sb-panel)", borderRadius: 18, border: "1px solid #46403a", padding: 20, color: "var(--sb-cream)", fontSize: 13, lineHeight: 1.6 }}>
          <Detail label="Customer" value={[data.ownerName, data.ownerEmail].filter(Boolean).join(" · ") || "Guest (no account)"} />
          <Detail label="Version" value={`v${book.version}${data.latest ? " (latest)" : ""}`} />
          {!data.latest && (
            <div style={{ color: "var(--sb-gold)", fontSize: 12, marginBottom: 12 }}>
              Older version. The customer sees the newest version of this trip&apos;s book.
            </div>
          )}
          <Detail label="Status" value={book.status} />
          <Detail label="Order" value={data.orderNumber != null ? `ATL-${data.orderNumber}` : "Not ordered"} />
          <div style={{ height: 1, background: "#46403a", margin: "14px 0" }} />
          <Detail
            label="On screen"
            value={current === 0 ? "Cover" : onScreen.map((p) => `p${p.pageNumber}: ${p.layout}`).join("\n")}
          />
        </div>
      </div>

      {/* Same animations the customer preview defines for its loading states. */}
      <style>{`
        @keyframes shimmer { 0% { opacity: 1; } 50% { opacity: 0.5; } 100% { opacity: 1; } }
        .shimmer { animation: shimmer 1.4s ease-in-out infinite; }
        @keyframes spin { to { transform: rotate(360deg); } }
      `}</style>
    </div>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ color: "var(--sb-muted)", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.1em", marginBottom: 2 }}>{label}</div>
      <div style={{ whiteSpace: "pre-line", wordBreak: "break-word" }}>{value}</div>
    </div>
  );
}
