import posthog from "posthog-js";

/**
 * Product analytics (PostHog). Off unless NEXT_PUBLIC_POSTHOG_KEY is set, so local dev, mock mode and
 * previews without the key send nothing and every call here is a cheap no-op.
 *
 * Privacy defaults:
 * - Session replays block every <img> (customers' photos never leave the browser in a recording) and
 *   mask all inputs (addresses, phone numbers, coupon codes).
 * - People are identified by internal user id only, never email; team accounts get `internal: true`
 *   so they can be filtered out of funnels.
 */

const KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY;
const HOST = process.env.NEXT_PUBLIC_POSTHOG_HOST ?? "https://eu.i.posthog.com";
const INTERNAL_EMAILS = new Set(["mkauntia@gmail.com", "sana.agg@gmail.com"]);

let started = false;

export function initAnalytics(): void {
  if (started || !KEY || typeof window === "undefined") return;
  started = true;
  posthog.init(KEY, {
    api_host: HOST,
    capture_pageview: "history_change", // App Router navigations are client-side
    capture_pageleave: true,
    person_profiles: "identified_only",
    session_recording: { maskAllInputs: true, blockSelector: "img" },
  });
}

/** Funnel events, so a typo can't silently create a new event name. */
export type AnalyticsEvent =
  | "photos_uploaded"
  | "book_generate_requested"
  | "preview_viewed"
  | "preview_tour"
  | "spread_navigated"
  | "book_edited"
  | "layout_nudge_shown"
  | "continue_to_order_clicked"
  | "order_page_viewed"
  | "checkout_viewed"
  | "coupon_applied"
  | "pay_clicked"
  | "payment_result"
  | "order_confirmed";

export type BookEdit =
  | "layout" | "replace" | "reframe" | "rotate" | "zoom" | "reset" | "swap_photos" | "reorder_pages" | "swap_pages";

// An identical event within this window is a duplicate (e.g. React re-running an effect in dev),
// not a second action, so it's dropped.
const DEDUPE_MS = 1000;
let last: { key: string; at: number } | null = null;

export function track(event: AnalyticsEvent, props?: Record<string, string | number | boolean | null | undefined>): void {
  if (!started) return;
  const key = event + JSON.stringify(props ?? {});
  const now = Date.now();
  if (last && last.key === key && now - last.at < DEDUPE_MS) return;
  last = { key, at: now };
  try { posthog.capture(event, props); } catch { /* analytics must never break the app */ }
}

/** Ties events to the signed-in account (internal id only). */
export function identifyUser(user: { id: string; email?: string | null }): void {
  if (!started) return;
  try {
    posthog.identify(user.id, { internal: !!user.email && INTERNAL_EMAILS.has(user.email.toLowerCase()) });
  } catch { /* ignore */ }
}

export function resetAnalytics(): void {
  if (!started) return;
  try { posthog.reset(); } catch { /* ignore */ }
}
