# FDY-591 · ADM-1.7i — Signal Room gate decided before render

Follow-up to FDY-419. The gate used to live only in `app/signal-room/layout.tsx`. In the App Router the layout and
the page render in parallel, so a refused visitor still received the feed page's RSC payload. Now `middleware.ts`
(Next 14, Edge runtime) makes the same decision first and rewrites a refusal to the internal route
`/signal-room/faraday-gate`, so the feed page never runs.

## How
| Piece | Does |
|---|---|
| `middleware.ts` | matcher `/signal-room`, `/signal-room/:path*` only. Calls `decideGate()`; refusal → `NextResponse.rewrite` (200, URL unchanged, `Cache-Control: private, no-store`); pass → `next()` |
| `lib/faradayGateProxy.ts` | `decideGate()`: strips any client copy of `x-faraday-gate-view` / `x-faraday-gate-email`, runs `guardSignalRoom()` (the layout's own guard, unchanged policy), sets the two headers on refusal (email URI-encoded) |
| `lib/faraday-gate-app-email-core.ts` | the app's own verified Supabase session email from any cookie source (shared by the layout and the middleware) |
| `app/signal-room/faraday-gate/page.tsx` | rewrite target; renders nothing; 404 when visited directly while the gate passes |
| `app/signal-room/layout.tsx` | renders `<GatePage/>` from the proxy's headers (same props as before); without them it still runs its own guard (defense in depth). The headers can only close the surface |
| `lib/faradayGate.ts` | `gateConfig()` also accepts a loopback URL so the smoke can use a local mock; it cannot reach a Supabase project |

Vendored `lib/faraday-gate/` is untouched (it is fetch-only, so the Edge bundle uses it directly; no plain-JS build needed).

## Policy (unchanged)
- mode `open`: pass, no identity lookup, only the cached (60 s) mode probe the layout already made.
- config missing / not the Faraday project: no network call; pass unless `FARADAY_GATE_ENFORCE === "1"`.
- probe error: pass unless `FARADAY_GATE_ENFORCE === "1"` (then `unavailable`). Real denials always close.

## Smoke (`npm run smoke:gate`, local mock on 127.0.0.1:54406, app on 4106)
Before (layout-only gate, middleware removed), invite mode:
```
FAIL invite: GET /signal-room → gate, no page content  (HTTP 200, gate=true, view=request, leaked=2, 12878 B)
FAIL invite: RSC /signal-room → gate, no page content  (HTTP 200, gate=true, view=request, leaked=2, 3806 B)
FAIL invite: GET /signal-room/some/deep/link → gate, no page content  (HTTP 404, gate=false, view=null, leaked=0, 9603 B)
FAIL invite: RSC /signal-room/some/deep/link → gate, no page content  (HTTP 404, gate=false, view=null, leaked=0, 2563 B)
```
After:
```
ok   invite: GET /signal-room → gate, no page content  (HTTP 200, gate=true, view=request, leaked=0, 11994 B)
ok   invite: RSC /signal-room → gate, no page content  (HTTP 200, gate=true, view=request, leaked=0, 3033 B)
ok   invite: GET /signal-room/some/deep/link → gate, no page content  (HTTP 200, gate=true, view=request, leaked=0, 12021 B)
ok   invite: RSC /signal-room/some/deep/link → gate, no page content  (HTTP 200, gate=true, view=request, leaked=0, 3033 B)
ok   invite: GET /signal-room/faraday-gate → gate, no page content  (HTTP 200, gate=true, view=request, leaked=0, 12011 B)
ok   invite: RSC /signal-room/faraday-gate → gate, no page content  (HTTP 200, gate=true, view=request, leaked=0, 3033 B)
ok   invite: RSC /signal-room with bogus session cookies → gate, no page content  (HTTP 200, gate=true, view=request, leaked=0, 3033 B)
ok   invite: /api/faraday-gate/* is not intercepted  (HTTP 405)
ok   waitlist: GET /signal-room → gate, no page content  (HTTP 200, gate=true, view=waitlist, leaked=0, 11732 B)
ok   waitlist: RSC /signal-room → gate, no page content  (HTTP 200, gate=true, view=waitlist, leaked=0, 3034 B)
ok   waitlist: GET /signal-room/some/deep/link → gate, no page content  (HTTP 200, gate=true, view=waitlist, leaked=0, 11759 B)
ok   waitlist: RSC /signal-room/some/deep/link → gate, no page content  (HTTP 200, gate=true, view=waitlist, leaked=0, 3034 B)
ok   waitlist: GET /signal-room/faraday-gate → gate, no page content  (HTTP 200, gate=true, view=waitlist, leaked=0, 11749 B)
ok   waitlist: RSC /signal-room/faraday-gate → gate, no page content  (HTTP 200, gate=true, view=waitlist, leaked=0, 3034 B)
ok   waitlist: RSC /signal-room with bogus session cookies → gate, no page content  (HTTP 200, gate=true, view=waitlist, leaked=0, 3034 B)
ok   waitlist: /api/faraday-gate/* is not intercepted  (HTTP 405)
ok   error+enforce: GET /signal-room → gate, no page content  (HTTP 200, gate=true, view=unavailable, leaked=0, 11060 B)
ok   error+enforce: RSC /signal-room → gate, no page content  (HTTP 200, gate=true, view=unavailable, leaked=0, 3037 B)
ok   error+enforce: GET /signal-room/some/deep/link → gate, no page content  (HTTP 200, gate=true, view=unavailable, leaked=0, 11087 B)
ok   error+enforce: RSC /signal-room/some/deep/link → gate, no page content  (HTTP 200, gate=true, view=unavailable, leaked=0, 3037 B)
ok   error+enforce: GET /signal-room/faraday-gate → gate, no page content  (HTTP 200, gate=true, view=unavailable, leaked=0, 11077 B)
ok   error+enforce: RSC /signal-room/faraday-gate → gate, no page content  (HTTP 200, gate=true, view=unavailable, leaked=0, 3037 B)
ok   error+enforce: RSC /signal-room with bogus session cookies → gate, no page content  (HTTP 200, gate=true, view=unavailable, leaked=0, 3037 B)
ok   error+enforce: /api/faraday-gate/* is not intercepted  (HTTP 405)
ok   error: GET /signal-room renders the page, no gate  (HTTP 200, gate=false, view=null, leaked=2, 12739 B)
ok   error: RSC /signal-room carries the page, no gate  (HTTP 200, gate=false, view=null, leaked=2, 3496 B)
ok   error: spoofed gate headers are stripped (page renders, no gate)  (HTTP 200, gate=false, view=null, leaked=2, 12696 B)
ok   error: the internal gate route is a 404 when visited directly  (HTTP 404, gate=false, view=null, leaked=0, 4722 B)
ok   error: /api/faraday-gate/* is not intercepted  (HTTP 405)
ok   open: GET /signal-room renders the page, no gate  (HTTP 200, gate=false, view=null, leaked=2, 12739 B)
ok   open: RSC /signal-room carries the page, no gate  (HTTP 200, gate=false, view=null, leaked=2, 3496 B)
ok   open: spoofed gate headers are stripped (page renders, no gate)  (HTTP 200, gate=false, view=null, leaked=2, 12653 B)
ok   open: the internal gate route is a 404 when visited directly  (HTTP 404, gate=false, view=null, leaked=0, 4679 B)
ok   open: probes stay cached (no per-request network call)  (2 estate_entitled calls for 4 requests)
ok   open: /api/faraday-gate/* is not intercepted  (HTTP 405)
all checks passed
```
