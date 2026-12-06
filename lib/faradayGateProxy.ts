// FDY-591 (ADM-1.7i) — the Faraday beta access gate decided BEFORE any /signal-room route renders.
//
// Why: in the App Router a layout and its page render in parallel, so a gate that only lives in
// app/signal-room/layout.tsx still lets the page's server component run and stream its RSC payload
// to a refused visitor. middleware.ts (Next 14: Edge runtime) calls the decision below first. On a
// refusal it REWRITES (status 200, URL unchanged) to the internal gate route GATE_ROUTE, passing
// the view and email in request headers that only this proxy sets. The feed page never runs.
//
// Policy is the layout's, unchanged: the decision is guardSignalRoom() from lib/faradayGate.ts.
// Mode "open" passes with no identity lookup (just the cached mode probe the layout already made).
// Missing or non-Faraday config makes no network call; a probe error passes through unless
// FARADAY_GATE_ENFORCE === "1". Real denials always close.
//
// Edge-safe: fetch only. No next/* or node:* imports, so vitest drives it directly.

import type { GateView } from "./faraday-gate/core.ts";
import { guardSignalRoom, type GuardDeps, type SignalRoomGuardResult } from "./faradayGate.ts";

/** The gated route prefix. The middleware matcher covers exactly this (and nothing else). */
export const GATED_PREFIX = "/signal-room";
/** Internal rewrite target. Lives under the gated prefix, so its own requests also get the header strip. */
export const GATE_ROUTE = "/signal-room/faraday-gate";
/** Request headers set ONLY by the proxy. Any incoming copy is deleted before the request goes on. */
export const GATE_VIEW_HEADER = "x-faraday-gate-view";
export const GATE_EMAIL_HEADER = "x-faraday-gate-email";
const GATE_HEADERS = [GATE_VIEW_HEADER, GATE_EMAIL_HEADER] as const;

export type DenialView = Exclude<GateView, "pass">;
const DENIAL_VIEWS: readonly DenialView[] = ["request", "expired", "waitlist", "unavailable"];

export function isDenialView(v: unknown): v is DenialView {
  return typeof v === "string" && (DENIAL_VIEWS as readonly string[]).includes(v);
}

/** True for /signal-room and anything under it at a "/" boundary. */
export function isGatedPath(pathname: string): boolean {
  return pathname === GATED_PREFIX || pathname.startsWith(GATED_PREFIX + "/");
}

/** A copy of the request headers with every proxy-only header removed (anti-spoofing). */
export function stripGateHeaders(incoming: Headers): Headers {
  const h = new Headers(incoming);
  for (const name of GATE_HEADERS) h.delete(name);
  return h;
}

export type ProxyDecision =
  | { kind: "next"; headers: Headers; result: SignalRoomGuardResult | null }
  | { kind: "rewrite"; to: string; headers: Headers; result: SignalRoomGuardResult };

export interface ProxyDeps extends GuardDeps {
  /** Resolves the app's own verified sign-in email from the request (only called when not open). */
  appEmail?: (() => Promise<string | null>) | null;
  /** Injectable for tests; defaults to guardSignalRoom. */
  guardSignalRoom?: typeof guardSignalRoom;
}

/**
 * Decide one request. Never throws (guardSignalRoom never throws; anything else is defensive).
 * - Outside the gated prefix: pass, untouched apart from the header strip (the matcher keeps us
 *   off those paths anyway).
 * - Inside: run the layout's own guard. Pass → next() with stripped headers. Refusal → rewrite to
 *   GATE_ROUTE with the view (and the URI-encoded email when known) set by us.
 */
export async function decideGate(
  req: { pathname: string; headers: Headers },
  deps: ProxyDeps = {},
): Promise<ProxyDecision> {
  const headers = stripGateHeaders(req.headers);
  if (!isGatedPath(req.pathname)) return { kind: "next", headers, result: null };
  const { appEmail = null, guardSignalRoom: guard = guardSignalRoom, ...guardDeps } = deps;
  let result: SignalRoomGuardResult;
  try {
    result = await guard({ cookieHeader: req.headers.get("cookie"), appEmail }, guardDeps);
  } catch {
    // guardSignalRoom never throws; if a replacement does, fail closed like an enforced error.
    result = {
      pass: false, view: "unavailable", email: null, identitySource: "none", failOpen: false,
      entitlement: { allowed: false, reason: "error", mode: null, role: null, grant_kind: null, expires_at: null },
    };
  }
  if (result.pass) return { kind: "next", headers, result };
  // A refusal with no known view (cannot happen today) still closes, as "unavailable".
  if (!isDenialView(result.view)) result = { ...result, view: "unavailable" };
  headers.set(GATE_VIEW_HEADER, result.view);
  if (result.email) headers.set(GATE_EMAIL_HEADER, encodeURIComponent(result.email));
  return { kind: "rewrite", to: GATE_ROUTE, headers, result };
}

/** Read the proxy's verdict back on the server (layout / gate route). Null when the proxy passed. */
export function readGateHeaders(h: { get(name: string): string | null }): { view: DenialView; email: string | null } | null {
  const view = h.get(GATE_VIEW_HEADER);
  if (!isDenialView(view)) return null;
  const raw = h.get(GATE_EMAIL_HEADER);
  let email: string | null = null;
  if (raw) {
    try { email = decodeURIComponent(raw) || null; } catch { email = null; }
  }
  return { view, email };
}
