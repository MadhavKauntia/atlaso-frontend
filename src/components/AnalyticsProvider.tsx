"use client";

import { useEffect } from "react";
import { identifyUser, initAnalytics } from "@/lib/analytics";
import { getCachedUser } from "@/lib/auth";

/** Starts product analytics once on the client (a no-op without NEXT_PUBLIC_POSTHOG_KEY). */
export default function AnalyticsProvider() {
  useEffect(() => {
    initAnalytics();
    // Returning visitors are already signed in, so tie this session to their account too.
    const user = getCachedUser();
    if (user) identifyUser(user);
  }, []);
  return null;
}
