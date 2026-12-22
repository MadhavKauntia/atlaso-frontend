"use client";

import React, { useEffect, useMemo, useState } from "react";
import { getCountry, stampUrl, countryArtUrl, coverColors } from "@/lib/covers/countries";
import {
  COVER_W,
  TITLE_TRACK,
  DESC_TRACK,
  TITLE_LEAD,
  DESC_ALPHA,
  layoutCover,
  canvasMeasure,
  estimateMeasure,
  type MeasureText,
} from "@/lib/covers/coverLayout";

/** Cover units → container-query width units, so the preview scales with its box. */
const cqw = (v: number) => `${(v / COVER_W) * 100}cqw`;

/**
 * Real text metrics once the cover fonts have loaded (a rough estimate until then, and
 * on the server), so the preview lays out exactly like the print export.
 */
function useCoverMeasure(): MeasureText {
  const [measure, setMeasure] = useState<MeasureText>(() => estimateMeasure);
  useEffect(() => {
    let cancelled = false;
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return;
    Promise.allSettled([
      document.fonts.load("400 100px 'Aloja'"),
      document.fonts.load("400 40px 'Gochi Hand'"),
    ]).then(() => {
      if (!cancelled) setMeasure(() => canvasMeasure(ctx));
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return measure;
}

interface CountryCoverProps {
  /** country slug stored on the book */
  country?: string | null;
  /** book title — the large text on the cover (defaults to the country name) */
  title?: string;
  /** optional description shown beneath the title */
  description?: string;
  /** background colour override (book.coverPaletteId); ink auto-contrasts */
  bg?: string | null;
  /** show the book spine on the left edge (default true) */
  spine?: boolean;
  className?: string;
  style?: React.CSSProperties;
}

const TITLE_FONT = "var(--font-cover-title)";
const DESC_FONT = "var(--font-gochi)";

/**
 * Renders a travel photobook cover as a bound book (spine + face).
 * - Countries with a text-free `stamp`: solid background + stamp + dynamic
 *   title & description.
 * - Countries with only a legacy baked-text `art` jpg: the jpg as-is.
 * - Otherwise: a solid spine-coloured face with the title.
 */
export default function CountryCover({
  country,
  title = "",
  description = "",
  bg: bgOverride,
  spine = true,
  className,
  style,
}: CountryCoverProps) {
  const def = getCountry(country);
  const stamp = stampUrl(def);
  const art = countryArtUrl(def);
  const { bg, ink, spine: spineColor } = coverColors(country, bgOverride);

  const displayTitle = (title || def?.name || "your trip").toUpperCase();
  const displayDesc = description.trim();

  const measure = useCoverMeasure();
  const [stampAspect, setStampAspect] = useState<number | undefined>();
  const L = useMemo(
    () => layoutCover({ title: displayTitle, description: displayDesc, stampAspect, measure }),
    [displayTitle, displayDesc, stampAspect, measure]
  );

  let face: React.ReactNode;

  if (stamp) {
    // Composite cover: solid bg + title + description + stamp (top to bottom),
    // matching the sample layout.
    face = (
      <div
        style={{
          position: "relative",
          flex: 1,
          minWidth: 0,
          aspectRatio: "0.707",
          background: bg,
          containerType: "inline-size",
          overflow: "hidden",
        }}
      >
        {/* Positions and sizes come from the shared layout (same maths as the print export).
            Tracking is added after every glyph, so a matching left padding keeps text centred. */}
        {L.titleLines.map((line, i) => (
          <div
            key={i}
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: cqw(L.titleTop + i * L.titlePx * TITLE_LEAD),
              paddingLeft: cqw(L.titlePx * TITLE_TRACK),
              fontFamily: TITLE_FONT,
              fontWeight: 400,
              fontSize: cqw(L.titlePx),
              lineHeight: 1,
              letterSpacing: `${TITLE_TRACK}em`,
              color: ink,
              textAlign: "center",
              whiteSpace: "nowrap",
            }}
          >
            {line}
          </div>
        ))}
        {L.desc && (
          <div
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: cqw(L.descTop),
              paddingLeft: cqw(L.descPx * DESC_TRACK),
              fontFamily: DESC_FONT,
              fontSize: cqw(L.descPx),
              lineHeight: 1,
              letterSpacing: `${DESC_TRACK}em`,
              color: ink,
              opacity: DESC_ALPHA,
              textAlign: "center",
              whiteSpace: "nowrap",
            }}
          >
            {L.desc}
          </div>
        )}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={stamp}
          alt={def ? `${def.name} stamp` : "stamp"}
          onLoad={(e) => {
            const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
            if (w && h) setStampAspect(w / h);
          }}
          style={{
            position: "absolute",
            left: cqw((COVER_W - L.stampW) / 2),
            top: cqw(L.stampTop),
            width: cqw(L.stampW),
            height: cqw(L.stampH),
            display: "block",
          }}
        />
      </div>
    );
  } else if (art) {
    // Legacy baked-text jpg — shown as-is until a stamp is provided.
    // eslint-disable-next-line @next/next/no-img-element
    face = (
      <img
        src={art}
        alt={def ? `${def.name} photobook cover` : "photobook cover"}
        style={{ display: "block", flex: 1, minWidth: 0, width: "100%", height: "auto" }}
      />
    );
  } else {
    // Solid fallback cover.
    face = (
      <div
        style={{
          flex: 1,
          minWidth: 0,
          aspectRatio: "0.707",
          background: `linear-gradient(150deg, ${spineColor}, rgba(0,0,0,0.35))`,
          containerType: "inline-size",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "flex-end",
          padding: "14% 8% 10%",
          boxSizing: "border-box",
          gap: "3.5%",
        }}
      >
        <div
          style={{
            fontFamily: TITLE_FONT,
            fontWeight: 400,
            fontSize: "15cqw",
            lineHeight: 1.02,
            color: ink,
            textAlign: "center",
            textTransform: "uppercase",
          }}
        >
          {displayTitle}
        </div>
        {displayDesc && (
          <div
            style={{
              fontFamily: DESC_FONT,
              fontSize: "4cqw",
              lineHeight: 1.2,
              color: ink,
              opacity: 0.95,
              textAlign: "center",
            }}
          >
            {displayDesc}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={className}
      style={{
        display: "flex",
        boxShadow: "10px 14px 0 rgba(38,34,32,0.18)",
        borderRadius: "2px 6px 6px 2px",
        overflow: "hidden",
        background: spineColor,
        ...style,
      }}
    >
      {spine && (
        <div
          style={{
            flex: "none",
            width: "5.5%",
            minWidth: 6,
            background: spineColor,
            borderRight: "1px solid rgba(0,0,0,0.18)",
          }}
        />
      )}
      {face}
    </div>
  );
}
