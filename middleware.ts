// FDY-591 (ADM-1.7i) — the Faraday beta access gate runs HERE, before any /signal-room route renders.
// Next 14 middleware runs on the Edge runtime; the decision is lib/faradayGateProxy.ts (fetch only).
//
// - Pass (mode "open", a grant, or a probe error with FARADAY_GATE_ENFORCE unset): the request goes
//   on unchanged, minus any client-sent copy of the proxy's own headers.
// - Refusal: REWRITE (status 200, address bar unchanged) to the internal gate route, with the view
//   and email in request headers. The feed page's server component never runs, so nothing of it
//   streams to a refused visitor. app/signal-room/layout.tsx keeps its own gate as defense in depth.
//
// Scope: /signal-room only. /api/faraday-gate/*, /api/signal-room/*, _next/* and static files are
// never matched (the API routes keep their own checks; see docs/access-gate/FDY-591-*.md).
import { NextResponse, type NextRequest } from "next/server";
import { decideGate } from "@/lib/faradayGateProxy";
import { appEmailFromCookies } from "@/lib/faraday-gate-app-email-core";

export async function middleware(request: NextRequest) {
  const decision = await decideGate(
    { pathname: request.nextUrl.pathname, headers: request.headers },
    { appEmail: () => appEmailFromCookies(() => request.cookies.getAll()) },
  );
  if (decision.kind === "rewrite") {
    const res = NextResponse.rewrite(new URL(decision.to, request.url), { request: { headers: decision.headers } });
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }
  return NextResponse.next({ request: { headers: decision.headers } });
}

export const config = {
  matcher: ["/signal-room", "/signal-room/:path*"],
};
