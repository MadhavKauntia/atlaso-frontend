"use client";

import { use, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import FlowTopbar from "@/components/layout/FlowTopbar";
import CountryCover from "@/components/covers/CountryCover";
import { COUNTRIES, getCountry, stampUrl, PALETTE, inkFor, type CoverCategory } from "@/lib/covers/countries";
import { capitalizeFirstLetter } from "@/lib/covers/text-utils";
import { getTrip, getBook, saveCoverCountry, saveTripCover } from "@/lib/api";
import { readTripCoverPrefs, saveCoverPrefs, coverPrefsFromTrip, type CoverPrefs } from "@/lib/coverPrefs";
import { useOptionalUploadSession } from "@/components/upload/UploadSession";
import CoverRequestDialog, { coverRequestMailto, coverRequestsEnabled } from "@/components/covers/CoverRequestDialog";

/** How many designs to show per category before the "Show all" toggle. */
const GRID_CAP = 8;

/** Prefilled email asking us to design a cover for a destination we don't have yet. */
/** "Request a cover": opens our request form, or (if it isn't configured) an email to support. */
function RequestCoverLink({ place, onOpen, children }: { place: string; onOpen: (place: string) => void; children: React.ReactNode }) {
  const style: React.CSSProperties = { color: "var(--sb-gold)", fontWeight: 600 };
  if (!coverRequestsEnabled) return <a href={coverRequestMailto(place)} style={style}>{children}</a>;
  return (
    <button
      type="button"
      onClick={() => onOpen(place)}
      style={{ ...style, background: "none", border: 0, padding: 0, font: "inherit", cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 3 }}
    >
      {children}
    </button>
  );
}

/** A title is the user's own only if it isn't just the design's name (which follows the design). */
function isCustomTitle(title: string, slug: string | null): boolean {
  const t = title.trim().toLowerCase();
  return !!t && t !== (getCountry(slug)?.name ?? "").toLowerCase();
}

/** The trip's cover in the shape the server stores it. */
function serverCover(p: CoverPrefs) {
  return { title: p.title, country: p.country, subtitle: p.description, paletteId: p.bg };
}

/** Best-effort: preselect a country when we inferred a place from the photos. */
function matchCountry(...hints: (string | undefined)[]): string | null {
  const hay = hints.filter(Boolean).join(" ").toLowerCase();
  if (!hay) return null;
  const hit = COUNTRIES.find((c) => hay.includes(c.name.toLowerCase()) || hay.includes(c.slug));
  return hit?.slug ?? null;
}

export default function CoverPage({ params }: { params: Promise<{ tripId: string }> }) {
  const { tripId } = use(params);
  const searchParams = useSearchParams();
  const bookId = searchParams.get("bookId") ?? null;
  const router = useRouter();

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [country, setCountry] = useState<string | null>(null);
  const [bgColor, setBgColor] = useState<string | null>(null); // background override → book.coverPaletteId
  const [category, setCategory] = useState<CoverCategory>("destination");
  const [showAll, setShowAll] = useState(false);
  const [query, setQuery] = useState("");
  const [requestFor, setRequestFor] = useState<string | null>(null); // open "Request a cover" with this place
  const [inferred, setInferred] = useState<{ place: string; country?: string; coordStr: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedIndicator, setSavedIndicator] = useState(false);
  // Present for a new book: photos may still be uploading in the background if the
  // user came back here from the photo step.
  const uploadSession = useOptionalUploadSession();
  // Whether the user has typed their own title (preserved across country switches).
  const titleCustom = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // New book: the cover is also saved on the server (debounced) so the trip shows its name and
  // cover in the account page and can be resumed on any device. Last payload sent, and a timer.
  const lastServerCover = useRef<string | null>(null);
  const serverSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Search spans ALL designs (never capped); otherwise show the active category,
  // capped to GRID_CAP until "Show all". The selected design is floated to the
  // front so it's always visible even when collapsed.
  const q = query.trim().toLowerCase();
  const base = q
    ? COUNTRIES.filter((c) => c.name.toLowerCase().includes(q))
    : COUNTRIES.filter((c) => c.category === category);
  const collapsed = !q && !showAll && base.length > GRID_CAP;
  let visible = collapsed ? base.slice(0, GRID_CAP) : base;
  // Keep the grid in its natural order (selecting never reorders it), but if the
  // chosen design falls beyond the cap while collapsed, append it so it stays
  // visible and highlighted instead of disappearing.
  if (collapsed && country && !visible.some((c) => c.slug === country)) {
    const sel = base.find((c) => c.slug === country);
    if (sel) visible = [...visible, sel];
  }

  useEffect(() => {
    const run = async () => {
      // Set when we hand off straight to the photo step (destination-page start).
      let handedOff = false;
      try {
        const raw = sessionStorage.getItem(`atlaso_inferred_${tripId}`);
        let inf: { place: string; country?: string; coordStr: string } | null = null;
        if (raw) {
          inf = JSON.parse(raw);
          setInferred(inf);
        }

        if (bookId) {
          const [trip, book] = await Promise.all([getTrip(tripId), getBook(bookId)]);
          const pickedCountry = book.coverCountry || matchCountry(inf?.country, inf?.place);
          setCountry(pickedCountry);
          setBgColor(book.coverPaletteId || null);
          setCategory(getCountry(pickedCountry)?.category ?? "destination");
          setDescription(book.subtitle || "");
          // Never surface the "Untitled Trip" placeholder as an editable value; fall back
          // to the country name (like a fresh cover) so a blank/never-set title auto-heals.
          const real = book.title && book.title !== "Untitled Trip"
            ? book.title
            : (trip.name && trip.name !== "Untitled Trip" ? trip.name : "");
          if (real) {
            setTitle(real);
            titleCustom.current = isCustomTitle(real, pickedCountry);
          } else {
            setTitle(getCountry(pickedCountry)?.name || "");
            titleCustom.current = false;
          }
        } else {
          const trip = await getTrip(tripId);
          const tripName = trip.name && trip.name !== "Untitled Trip" ? trip.name : "";

          // Choices already made for this trip come first: the ones saved on the server (made
          // on any device), else this browser's. Then a destination chosen on a /photobook
          // page. A new book never inherits another trip's cover: it starts blank.
          const fromServer = coverPrefsFromTrip(trip);
          const saved = fromServer ?? readTripCoverPrefs(tripId);
          if (fromServer) lastServerCover.current = JSON.stringify(serverCover(fromServer));
          let landingPick: string | null = null;
          try { landingPick = getCountry(sessionStorage.getItem(`atlaso_cover_pick_${tripId}`))?.slug ?? null; } catch { /* storage blocked */ }
          const prefs = saved ?? { title: "", country: "", description: "", bg: "" };

          const pickedCountry = (saved?.country || null) ?? landingPick ?? matchCountry(inf?.country, inf?.place);
          const pickedTitle = prefs.title || tripName;

          // Started from a destination page: the cover is already decided, so save it
          // with its defaults and go straight to the photo step. The flag is one-shot,
          // so coming back here later shows the normal cover editor.
          let handOff = false;
          try {
            handOff = sessionStorage.getItem(`atlaso_cover_handoff_${tripId}`) === "1";
            sessionStorage.removeItem(`atlaso_cover_handoff_${tripId}`);
          } catch { /* storage blocked */ }
          if (handOff && pickedCountry) {
            const handed: CoverPrefs = {
              title: capitalizeFirstLetter(pickedTitle || getCountry(pickedCountry)?.name || ""),
              country: pickedCountry,
              description: prefs.description || "",
              bg: prefs.bg || "",
            };
            saveCoverPrefs(tripId, handed);
            saveTripCover(tripId, serverCover(handed)).catch(() => { /* the photo step re-saves */ });
            try { sessionStorage.removeItem(`atlaso_cover_pick_${tripId}`); } catch { /* storage blocked */ }
            handedOff = true;
            router.push(`/trips/${tripId}/upload`);
            return;
          }

          setCountry(pickedCountry);
          setBgColor(prefs.bg || null);
          setCategory(getCountry(pickedCountry)?.category ?? "destination");
          setDescription(prefs.description || "");
          // A title that's just the design's name keeps following the design; anything else
          // the user typed is kept when they switch designs.
          if (pickedTitle) {
            setTitle(pickedTitle);
            titleCustom.current = isCustomTitle(pickedTitle, pickedCountry);
          } else {
            setTitle(getCountry(pickedCountry)?.name || "");
            titleCustom.current = false;
          }
        }
      } catch {
        setError("Could not load your trip. Please try again.");
      } finally {
        // Keep the spinner up while handing off, so the editor doesn't flash.
        if (!handedOff) setLoading(false);
      }
    };
    run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tripId, bookId]);

  // Preload every stamp once so switching covers is instant (no flash/delay
  // while the newly-selected stamp downloads).
  useEffect(() => {
    COUNTRIES.forEach((c) => {
      const url = stampUrl(c);
      if (url) {
        const img = new Image();
        img.src = url;
      }
    });
  }, []);

  const selectCountry = (slug: string) => {
    setCountry(slug);
    setBgColor(null); // a new design resets to its own default background
    // Only fill the title from the country when the user hasn't typed their own.
    if (!titleCustom.current) setTitle(getCountry(slug)?.name || "");
  };

  const onTitleChange = (val: string) => {
    setTitle(val);
    // A typed title is the user's own; clearing it (or typing the design's own name)
    // lets it follow the next design pick again.
    titleCustom.current = isCustomTitle(val, country);
  };

  const showSaved = () => {
    setSavedIndicator(true);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => setSavedIndicator(false), 2000);
  };

  // Auto-save when editing an existing book.
  useEffect(() => {
    if (!bookId || loading || !country) return;
    const t = setTimeout(async () => {
      try {
        await saveCoverCountry(bookId, country, description, capitalizeFirstLetter(title), bgColor);
        showSaved();
      } catch {
        /* silent */
      }
    }, 500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, country, description, title, bgColor]);

  const persistPrefs = () => {
    saveCoverPrefs(tripId, {
      title: capitalizeFirstLetter(title),
      country: country ?? "",
      description: description.trim(),
      bg: bgColor ?? "",
    });
    // The user's own choices are saved now, so the destination-page pick has done its job.
    try { sessionStorage.removeItem(`atlaso_cover_pick_${tripId}`); } catch { /* storage blocked */ }
  };

  // New book: keep this trip's saved cover in step with the editor, so moving to the
  // photo step by any route (button, browser forward) carries the latest choices. Saved in
  // this browser right away and on the server shortly after (debounced while typing).
  const currentPrefs = (): CoverPrefs => ({
    title: capitalizeFirstLetter(title),
    country: country ?? "",
    description: description.trim(),
    bg: bgColor ?? "",
  });
  const flushServerCover = (prefs: CoverPrefs) => {
    if (serverSaveTimer.current) { clearTimeout(serverSaveTimer.current); serverSaveTimer.current = null; }
    const body = serverCover(prefs);
    const key = JSON.stringify(body);
    if (key === lastServerCover.current) return;
    lastServerCover.current = key;
    saveTripCover(tripId, body).catch(() => { lastServerCover.current = null; /* retried on the next change */ });
  };
  const flushRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (bookId || loading) return;
    const prefs = currentPrefs();
    saveCoverPrefs(tripId, prefs);
    if (serverSaveTimer.current) clearTimeout(serverSaveTimer.current);
    serverSaveTimer.current = setTimeout(() => flushServerCover(prefs), 600);
    flushRef.current = () => flushServerCover(prefs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, loading, tripId, country, description, title, bgColor]);
  // Leaving the page (any route) sends a pending change straight away.
  useEffect(() => () => { if (serverSaveTimer.current) flushRef.current(); }, []);

  // New book: the cover is step 1, photos are step 2.
  const handleContinueToPhotos = () => {
    if (!country) return;
    persistPrefs();
    flushServerCover(currentPrefs());
    router.push(`/trips/${tripId}/upload`);
  };

  const handleSaveThenPreview = async () => {
    if (!bookId) return;
    setSaving(true);
    try {
      if (country) await saveCoverCountry(bookId, country, description, capitalizeFirstLetter(title), bgColor);
      router.push(`/trips/${tripId}/preview?bookId=${bookId}`);
    } catch {
      setError("Could not save cover.");
    } finally {
      setSaving(false);
    }
  };

  const inputStyle: React.CSSProperties = {
    fontFamily: "var(--font-dm-sans), sans-serif",
    fontSize: 15,
    color: "var(--sb-cream)",
    background: "var(--sb-bg)",
    border: "1px solid var(--sb-panel-2)",
    borderRadius: 12,
    padding: "13px 16px",
    width: "100%",
    boxSizing: "border-box",
    outline: "none",
  };

  const fieldLabel: React.CSSProperties = {
    fontSize: 12,
    letterSpacing: "0.12em",
    textTransform: "uppercase",
    fontWeight: 700,
    color: "var(--sb-muted-2)",
    marginBottom: 10,
  };

  const segBtn = (active: boolean): React.CSSProperties => ({
    border: "none",
    background: active ? "var(--sb-gold)" : "transparent",
    color: active ? "var(--sb-ink)" : "var(--sb-muted)",
    fontFamily: "var(--font-dm-sans), sans-serif",
    fontWeight: 700,
    fontSize: 13,
    padding: "8px 18px",
    borderRadius: 999,
    cursor: "pointer",
    transition: "all 140ms ease",
  });

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "var(--sb-bg)",
        color: "var(--sb-cream)",
        paddingBottom: 48,
        fontFamily: "var(--font-dm-sans), sans-serif",
      }}
    >
      <FlowTopbar
        currentStep={1}
        rightSlot={
          bookId ? (
            <a
              href={`/trips/${tripId}/preview?bookId=${bookId}`}
              onClick={(e) => {
                e.preventDefault();
                router.push(`/trips/${tripId}/preview?bookId=${bookId}`);
              }}
              style={{ fontSize: 13, color: "var(--sb-muted-2)", textDecoration: "none" }}
            >
              ← back to preview
            </a>
          ) : (
            <span style={{ fontFamily: "var(--font-dm-sans), sans-serif", color: "var(--sb-muted)" }}>
              Your work is saved as you go
            </span>
          )
        }
      />

      {loading ? (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "60vh" }}>
          <div
            style={{
              width: 32,
              height: 32,
              border: "2px solid #46403a",
              borderTopColor: "var(--sb-gold)",
              borderRadius: "50%",
              animation: "spin 1s linear infinite",
            }}
          />
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        </div>
      ) : (
        <div className="flow-cover-grid">
          {/* LEFT: Controls */}
          <div>
            <div
              style={{
                fontSize: 11,
                textTransform: "uppercase",
                letterSpacing: "0.18em",
                fontWeight: 700,
                color: "var(--sb-gold)",
                marginBottom: 14,
              }}
            >
              Step 1 of 4
            </div>
            <h1
              className="flow-hero-h1"
              style={{
                fontFamily: "var(--font-dm-sans), sans-serif",
                fontWeight: 800,
                lineHeight: 1,
                letterSpacing: "-0.035em",
                marginBottom: 12,
                color: "var(--sb-cream)",
              }}
            >
              name your book
            </h1>
            <p style={{ fontSize: 15, color: "var(--sb-muted)", marginBottom: 32, lineHeight: 1.6, maxWidth: "48ch" }}>
              Pick a cover design, choose a background, then give it a title and short description.
            </p>

            {error && <p style={{ color: "#ef8b7f", fontSize: 14, marginBottom: 16 }}>{error}</p>}

            {uploadSession?.uploading && (
              <div style={{ marginBottom: 24, padding: "12px 16px", background: "var(--sb-panel)", borderRadius: 12, fontSize: 14, color: "var(--sb-cream)", lineHeight: 1.5 }}>
                Your photos are still uploading ({uploadSession.uploadPct}%). Keep this tab open; you can
                carry on with your cover while they finish.
              </div>
            )}

            {/* 1. Design picker */}
            <div style={{ marginBottom: 30 }}>
              <div style={fieldLabel}>1 · choose a design</div>
              <div style={{ display: "inline-flex", background: "var(--sb-panel)", borderRadius: 999, padding: 4, marginBottom: 14 }}>
                <button type="button" style={segBtn(category === "destination")} onClick={() => { setCategory("destination"); setShowAll(false); }}>
                  Destinations
                </button>
                <button type="button" style={segBtn(category === "theme")} onClick={() => { setCategory("theme"); setShowAll(false); }}>
                  Themes
                </button>
              </div>
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search all designs"
                aria-label="Search designs"
                style={{ ...inputStyle, marginBottom: 14 }}
              />
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 10 }}>
                {visible.map((c) => {
                  const on = country === c.slug;
                  return (
                    <button
                      key={c.slug}
                      type="button"
                      onClick={() => selectCountry(c.slug)}
                      aria-pressed={on}
                      title={c.name}
                      style={{
                        cursor: "pointer",
                        padding: 0,
                        borderRadius: 12,
                        overflow: "hidden",
                        border: `2px solid ${on ? "var(--sb-gold)" : "transparent"}`,
                        background: "var(--sb-panel)",
                        display: "flex",
                        flexDirection: "column",
                      }}
                    >
                      <span style={{ aspectRatio: "1", background: c.bg, display: "flex", alignItems: "center", justifyContent: "center" }}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={stampUrl(c) ?? ""} alt="" style={{ width: "74%", height: "auto", filter: "drop-shadow(0 3px 6px rgba(0,0,0,0.28))" }} />
                      </span>
                      <span style={{ fontSize: 11, fontWeight: 600, textAlign: "center", padding: "6px 4px 8px", color: "var(--sb-cream)", background: "rgba(0,0,0,0.14)" }}>
                        {c.name}
                      </span>
                    </button>
                  );
                })}
                {visible.length === 0 && (
                  <div style={{ gridColumn: "1 / -1", padding: "20px 16px", background: "var(--sb-panel)", borderRadius: 12, textAlign: "center" }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: "var(--sb-cream)", marginBottom: 4 }}>
                      No cover for “{query}” yet.
                    </div>
                    <div style={{ fontSize: 13, color: "var(--sb-muted)", marginBottom: 14, lineHeight: 1.5 }}>
                      Try a nearby place, or pick a theme that matches your trip’s vibe.
                    </div>
                    <button
                      type="button"
                      onClick={() => { setQuery(""); setCategory("theme"); setShowAll(false); }}
                      style={{
                        border: "none",
                        background: "var(--sb-gold)",
                        color: "var(--sb-ink)",
                        fontFamily: "var(--font-dm-sans), sans-serif",
                        fontWeight: 700,
                        fontSize: 13,
                        padding: "9px 18px",
                        borderRadius: 999,
                        cursor: "pointer",
                      }}
                    >
                      Browse themes instead →
                    </button>
                    <div style={{ marginTop: 12, fontSize: 13 }}>
                      <RequestCoverLink place={query.trim()} onOpen={setRequestFor}>
                        Request a {query.trim()} cover
                      </RequestCoverLink>
                    </div>
                  </div>
                )}
              </div>
              {visible.length > 0 && (
                <div style={{ marginTop: 12, fontSize: 13, color: "var(--sb-muted)" }}>
                  Don&apos;t see your destination?{" "}
                  <RequestCoverLink place={query.trim()} onOpen={setRequestFor}>
                    Request a cover
                  </RequestCoverLink>
                </div>
              )}
              {(collapsed || (!q && showAll && base.length > GRID_CAP)) && (
                <button
                  type="button"
                  onClick={() => setShowAll((v) => !v)}
                  style={{
                    marginTop: 12,
                    background: "none",
                    border: "1px solid var(--sb-panel-2)",
                    color: "var(--sb-cream)",
                    fontFamily: "var(--font-dm-sans), sans-serif",
                    fontSize: 13,
                    fontWeight: 600,
                    padding: "9px 16px",
                    borderRadius: 999,
                    cursor: "pointer",
                  }}
                >
                  {collapsed ? `Show all ${base.length} →` : "Show fewer"}
                </button>
              )}
            </div>

            {/* 2. Background */}
            <div style={{ marginBottom: 30 }}>
              <div style={{ ...fieldLabel, display: "flex", justifyContent: "space-between" }}>
                <span>2 · background</span>
                <span style={{ fontWeight: 400, textTransform: "none", letterSpacing: 0, opacity: 0.7 }}>
                  {country ? "tap a colour" : "pick a design first"}
                </span>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                {(() => {
                  const def = getCountry(country);
                  const swatches: { hex: string; isDefault: boolean }[] = def
                    ? [{ hex: def.bg, isDefault: true }, ...PALETTE.filter((c) => c.toLowerCase() !== def.bg.toLowerCase()).map((hex) => ({ hex, isDefault: false }))]
                    : PALETTE.map((hex) => ({ hex, isDefault: false }));
                  return swatches.map(({ hex, isDefault }) => {
                    const active = (isDefault && !bgColor) || (!!bgColor && bgColor.toLowerCase() === hex.toLowerCase());
                    return (
                      <button
                        key={hex + (isDefault ? "-d" : "")}
                        type="button"
                        disabled={!country}
                        title={isDefault ? "Default" : hex}
                        onClick={() => setBgColor(isDefault ? null : hex)}
                        style={{
                          width: 38,
                          height: 38,
                          borderRadius: 10,
                          background: hex,
                          cursor: country ? "pointer" : "not-allowed",
                          opacity: country ? 1 : 0.4,
                          border: `2px solid ${active ? "var(--sb-gold)" : "rgba(255,255,255,0.14)"}`,
                          boxShadow: active ? "0 0 0 2px rgba(232,179,44,0.35)" : "none",
                          color: inkFor(hex),
                          fontWeight: 800,
                          fontSize: 15,
                        }}
                      >
                        {active ? "✓" : ""}
                      </button>
                    );
                  });
                })()}
              </div>
            </div>

            {/* 3. Details */}
            <div style={{ marginBottom: 8 }}>
              <div style={fieldLabel}>3 · details</div>
              <div style={{ background: "var(--sb-panel)", borderRadius: 16, padding: 18 }}>
                <div style={{ marginBottom: 16 }}>
                  <div style={{ ...fieldLabel, marginBottom: 8, display: "flex", justifyContent: "space-between" }}>
                    <span>book title</span>
                    <span style={{ opacity: 0.7 }}>{title.length} / 40</span>
                  </div>
                  <input
                    value={title}
                    onChange={(e) => onTitleChange(e.target.value)}
                    onBlur={() => setTitle((t) => capitalizeFirstLetter(t))}
                    maxLength={40}
                    placeholder="Defaults to the design, edit to rename"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <div style={{ ...fieldLabel, marginBottom: 8, display: "flex", justifyContent: "space-between" }}>
                    <span>
                      description <span style={{ fontWeight: 400, textTransform: "none", letterSpacing: 0, opacity: 0.7 }}>(optional)</span>
                    </span>
                    <span style={{ opacity: 0.7 }}>{description.length} / 40</span>
                  </div>
                  <input
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    maxLength={40}
                    placeholder="e.g. group trip 2025"
                    style={inputStyle}
                  />
                  {inferred && (
                    <div style={{ marginTop: 8, fontSize: 12, color: "var(--sb-gold)", display: "flex", alignItems: "center", gap: 6 }}>
                      <span style={{ padding: "2px 8px", background: "rgba(232,179,44,0.12)", borderRadius: 100, fontSize: 11 }}>
                        detected from photos
                      </span>
                      {inferred.coordStr}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* RIGHT: Preview — cell stretches full-height; inner wrapper pins it (see globals.css) */}
          <div className="flow-cover-preview">
            <div className="flow-cover-preview-pin">
            {savedIndicator && <div style={{ marginBottom: 12, fontSize: 12, color: "var(--sb-gold)" }}>Saved</div>}
            <CountryCover
              country={country}
              title={title}
              description={description}
              bg={bgColor}
              style={{ width: "var(--cover-preview-w, 320px)", maxWidth: "100%", transform: "rotate(-2deg)" }}
            />
            <div style={{ marginTop: 24, fontSize: 13, color: "var(--sb-muted-2)", textAlign: "center" }}>
              {country ? "live preview · updates as you choose" : "pick a design to preview it"}
            </div>
            <div
              style={{
                marginTop: 20,
                display: "flex",
                gap: 24,
                padding: "14px 20px",
                background: "var(--sb-panel)",
                borderRadius: 14,
              }}
            >
              {[
                ["Size", "6.9 × 9.8 in"],
                ["Pages", "50"],
                ["Binding", "Hardbound"],
              ].map(([lbl, val]) => (
                <div key={lbl} style={{ fontSize: 12, textAlign: "center" }}>
                  <div style={{ textTransform: "uppercase", letterSpacing: "0.14em", fontSize: 10, color: "var(--sb-muted-2)", marginBottom: 4 }}>
                    {lbl}
                  </div>
                  <div style={{ fontWeight: 600, fontSize: 14, color: "var(--sb-cream)" }}>{val}</div>
                </div>
              ))}
            </div>
            </div>
          </div>
        </div>
      )}

      {/* Sticky continue button (no bar) */}
      <button
        onClick={bookId ? handleSaveThenPreview : handleContinueToPhotos}
        disabled={saving || loading || (!bookId && !country)}
        style={{
          position: "fixed", bottom: 18, right: 48, zIndex: 10,
          display: "inline-flex", alignItems: "center", gap: 10,
          padding: "14px 26px",
          background: saving || loading || (!bookId && !country) ? "var(--sb-panel-2)" : "var(--sb-red)",
          color: saving || loading || (!bookId && !country) ? "#8a7f6f" : "var(--sb-cream)",
          border: "none", borderRadius: 999,
          fontFamily: "var(--font-bricolage), sans-serif", fontWeight: 800, fontSize: 15,
          cursor: saving || loading || (!bookId && !country) ? "not-allowed" : "pointer",
          boxShadow: "0 10px 30px rgba(0,0,0,0.4)",
        }}
      >
        {bookId ? (saving ? "Saving…" : "continue →") : country ? "add photos →" : "pick a design first"}
      </button>
      <CoverRequestDialog open={requestFor !== null} initialPlace={requestFor ?? ""} onClose={() => setRequestFor(null)} />
    </div>
  );
}
