"use client";

import { use, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Book, PageData, Photo } from "@/lib/api";
import { buildSpreads, PageRenderer, SPREAD_INSET_STYLE, SpreadFrame, SpreadPages } from "@/components/book/BookSpreads";

// Read-only view of a book exactly as the customer sees it on the preview, opened from the admin
// panel. It draws every spread with the same components as the preview, in reading order, so the
// team can check which pages face each other before a book goes to print.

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

function spreadLabel(spread: PageData[], idx: number): string {
  if (idx === 0) return "Cover";
  if (spread.length === 2) return `Pages ${spread[0].pageNumber}–${spread[1].pageNumber}`;
  return `Page ${spread[0].pageNumber}`;
}

export default function InternalBookPage({ params }: { params: Promise<{ bookId: string }> }) {
  const { bookId } = use(params);
  const [data, setData] = useState<BookPreview | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const key = readAdminKey();
      if (!key) throw new Error("Open this page from the admin panel.");
      const res = await fetch(`${API}/books/${bookId}`, { headers: { "X-Admin-Key": key } });
      if (res.status === 401) throw new Error("Your admin session has expired. Open this page from the admin panel again.");
      if (res.status === 404) throw new Error("Book not found.");
      if (!res.ok) throw new Error("Couldn't load this book.");
      setData(await res.json());
    })().catch((e: unknown) => setError(e instanceof Error ? e.message : "Couldn't load this book."));
  }, [bookId]);

  // Same lookups the customer preview builds: full-size image URLs and original dimensions by photo.
  const { photoUrls, photoDims } = useMemo(() => {
    const urls: Record<string, string> = {};
    const dims: Record<string, { width: number; height: number }> = {};
    for (const p of data?.photos ?? []) {
      if (p.imageUrl) urls[p.id] = p.imageUrl;
      if (p.metadata?.width && p.metadata?.height) dims[p.id] = p.metadata;
    }
    return { photoUrls: urls, photoDims: dims };
  }, [data]);

  const spreads = useMemo(() => buildSpreads(data?.book.pages ?? []), [data]);

  if (error || !data) {
    return (
      <div style={{ minHeight: "100vh", background: "var(--sb-bg)", color: "var(--sb-muted)", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "var(--font-dm-sans)", padding: 24, textAlign: "center" }}>
        {error ?? "Loading book…"}
      </div>
    );
  }

  const { book } = data;
  const tripId = book.tripId;

  return (
    <div style={{ minHeight: "100vh", background: "var(--sb-bg)", color: "var(--sb-cream)", fontFamily: "var(--font-dm-sans)", padding: "28px 16px 80px" }}>
      <div style={{ maxWidth: 960, margin: "0 auto" }}>
        <div style={{ marginBottom: 28 }}>
          <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: "0.25em", fontWeight: 700, color: "var(--sb-gold)", marginBottom: 8 }}>
            Internal · book preview
          </div>
          <h1 style={{ fontSize: 30, fontWeight: 800, letterSpacing: "-0.03em", lineHeight: 1.1, marginBottom: 8 }}>
            {book.title}
            <span style={{ color: "var(--sb-muted)", fontWeight: 700 }}>, {book.pages?.length ?? 0} pages</span>
          </h1>
          <div style={{ fontSize: 13, color: "var(--sb-muted)", lineHeight: 1.7 }}>
            {[data.ownerName, data.ownerEmail].filter(Boolean).join(" · ") || "Guest (no account)"}
            {" · "}v{book.version} · {book.status}
            {data.orderNumber != null && <> · ordered as <strong style={{ color: "var(--sb-cream)" }}>ATL-{data.orderNumber}</strong></>}
          </div>
          {!data.latest && (
            <div style={{ marginTop: 10, fontSize: 13, color: "var(--sb-gold)" }}>
              This is an older version. The customer sees the newest version of this trip&apos;s book.
            </div>
          )}
          <div style={{ marginTop: 10, fontSize: 12, color: "var(--sb-muted-2)" }}>
            Read-only. Spreads are shown as they face each other in the printed book: page 1 opens on the right.
          </div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 36 }}>
          {spreads.map((sp, idx) => (
            <div key={idx}>
              <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--sb-muted)", marginBottom: 10 }}>
                {spreadLabel(sp, idx)}
                {sp.map((p) => (
                  <span key={p.id} style={{ marginLeft: 10, fontWeight: 600, letterSpacing: 0, textTransform: "none", color: "var(--sb-muted-2)" }}>
                    p{p.pageNumber}: {p.layout}
                  </span>
                ))}
              </div>
              <SpreadFrame gutter={idx !== 0}>
                <NearViewport>
                  <div style={SPREAD_INSET_STYLE}>
                    <SpreadPages
                      spread={sp}
                      isCover={idx === 0}
                      isFirstInterior={idx === 1}
                      book={book}
                      renderPage={(p) => <PageRenderer page={p} tripId={tripId} photoUrls={photoUrls} photoDims={photoDims} readOnly />}
                    />
                  </div>
                </NearViewport>
              </SpreadFrame>
            </div>
          ))}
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

/** Renders children once they come within a screen or two of the viewport, so a 50-page book
 *  doesn't fetch every full-size photo up front. Stays mounted afterwards. */
function NearViewport({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || near) return;
    const io = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) setNear(true); }, { rootMargin: "1200px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  return <div ref={ref} style={{ position: "absolute", inset: 0 }}>{near ? children : null}</div>;
}
