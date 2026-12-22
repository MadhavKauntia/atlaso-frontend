import type { ReactNode } from "react";
import Link from "next/link";
import { BOOK_PRICE_INR, BOOK_LIST_PRICE_INR, LAUNCH_OFFER_ACTIVE, LAUNCH_OFFER_ENDS_LABEL, formatInr } from "@/lib/site";

// Shared by the accordion (rendered answers) and the FAQ page's JSON-LD (plain text).
export const FAQS: { q: string; a: React.ReactNode }[] = [
  {
    q: "What is Atlaso?",
    a: (
      <p>
        Atlaso turns your trip photos into a beautifully designed hardbound photobook. You upload your
        photos, our AI arranges them into a complete book in minutes, and you can preview, tweak, and
        order a printed copy delivered to your door.
      </p>
    ),
  },
  {
    q: "How does it work?",
    a: (
      <p>
        Pick a cover, upload your trip photos, and we automatically curate and lay them out across the
        pages. You then preview the book and fine-tune anything you like before ordering. See{" "}
        <Link href="/how-it-works">how it works</Link> for a step-by-step walkthrough.
      </p>
    ),
  },
  {
    q: "How many photos do I need?",
    a: (
      <p>
        You need at least <strong>50 photos</strong> to get started, and you can add up to{" "}
        <strong>1,000</strong>. There&apos;s no need to hand-pick your best shots. Just add them all and
        we&apos;ll curate the highlights for you.
      </p>
    ),
  },
  {
    q: "Can I add more photos after my book is generated?",
    a: (
      <p>
        Yes, until you place your order. On the preview, hit Replace on any photo and choose Add photos.
        New photos don&apos;t change the book by themselves: you place them where you want them. We only
        curate from what you upload before generating, so it&apos;s still best to upload your whole trip
        up front.
      </p>
    ),
  },
  {
    q: "Can I edit the book after it's made?",
    a: (
      <p>
        Absolutely. In the preview you can replace or swap any photo, drag to reframe a shot, zoom in,
        rotate it, change a page&apos;s layout, and edit your cover title. The book updates live as you go.
      </p>
    ),
  },
  {
    q: "What size is the photobook?",
    a: (
      <p>
        Each book is a <strong>6.9 &times; 9.8 inch hardcover</strong> with 50 pages of full-bleed spreads
        on premium matte photo paper.
      </p>
    ),
  },
  {
    q: "How much does it cost?",
    a: (
      <p>
        {LAUNCH_OFFER_ACTIVE ? (
          <>
            A photobook is <strong>{formatInr(BOOK_PRICE_INR)}</strong> per copy at our launch price, until{" "}
            {LAUNCH_OFFER_ENDS_LABEL} 2026 (regular price {formatInr(BOOK_LIST_PRICE_INR)}). That&apos;s all-inclusive, with
            shipping and taxes covered.
          </>
        ) : (
          <>A photobook is <strong>{formatInr(BOOK_PRICE_INR)}</strong> per copy, all-inclusive, with shipping and taxes covered.</>
        )}
        You can order multiple copies (they make great gifts), and any launch or promo codes can be
        applied at checkout.
      </p>
    ),
  },
  {
    q: "Where do you ship, and how long does it take?",
    a: (
      <p>
        We print and deliver across India. Orders are printed within about 3 business days and usually
        arrive within 7 to 10 days of ordering, depending on where you are. Shipping is included in the
        price. See{" "}
        <Link href="/shipping">shipping &amp; delivery</Link> for details.
      </p>
    ),
  },
  {
    q: "What if my book arrives damaged or misprinted?",
    a: (
      <p>
        Email a photo of the problem with your order number to{" "}
        <a href="mailto:support@myatlaso.com">support@myatlaso.com</a> within 7 days of delivery. We&apos;ll
        reprint and reship your book free of charge, and if we can&apos;t get a replacement right, we&apos;ll
        refund you in full. You also see every page before you pay, so nothing is printed until you&apos;re
        happy with it. See our <Link href="/refund">refunds &amp; cancellation</Link> policy for details.
      </p>
    ),
  },
  {
    q: "What if my destination isn't in the cover list?",
    a: (
      <p>
        Pick a theme cover for now, or ask us for one. On the cover step, search for your place and
        tap &quot;Request a cover&quot; (it&apos;s also below the designs, next to &quot;Don&apos;t see your
        destination?&quot;), or email{" "}
        <a href="mailto:support@myatlaso.com">support@myatlaso.com</a>. We add new destinations based on
        what travellers ask for.
      </p>
    ),
  },
  {
    q: "How do I pay? Is checkout secure?",
    a: (
      <p>
        Payments are handled securely by Razorpay, which supports cards, UPI, and more. Your card details
        never touch our servers.
      </p>
    ),
  },
  {
    q: "Do I need an account?",
    a: (
      <p>
        You can start building right away, and sign in with Google (one click) to save your book and place
        an order. Signing in keeps your books together in your{" "}
        <Link href="/account">account</Link>.
      </p>
    ),
  },
  {
    q: "What happens to my photos?",
    a: (
      <p>
        Your photos are used to build and print your book, and nothing else. See our{" "}
        <Link href="/privacy">privacy policy</Link> for exactly how we handle your data.
      </p>
    ),
  },
  {
    q: "Still have a question?",
    a: (
      <p>
        We&apos;re happy to help. Reach us at{" "}
        <a href="mailto:support@myatlaso.com">support@myatlaso.com</a> or via our{" "}
        <Link href="/contact">contact page</Link>.
      </p>
    ),
  },
];

/** Flattens a JSX answer into plain text for structured data. */
export function answerText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(answerText).join("");
  if (typeof node === "object" && "props" in node) {
    return answerText((node.props as { children?: ReactNode }).children);
  }
  return "";
}
