// FDY-591 (ADM-1.7i) — the gate decision made in middleware.ts before any /signal-room route renders.
// No network: every fetch is injected.
import { describe, expect, test, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  GATED_PREFIX, GATE_EMAIL_HEADER, GATE_ROUTE, GATE_VIEW_HEADER, decideGate, isGatedPath, readGateHeaders,
  stripGateHeaders,
} from "@/lib/faradayGateProxy";
import { gateConfig, isLoopbackUrl } from "@/lib/faradayGate";
import { clearGateCache, type GateServerConfig } from "@/lib/faraday-gate/server/check.ts";

const ROOT = path.resolve(__dirname, "..");
const URL_ = "https://ycadmmngkdhvpcsrcuaq.supabase.co";

function fakeFetch(handler: (url: string, body: Record<string, unknown> | null) => unknown) {
  const calls: { url: string; body: Record<string, unknown> | null }[] = [];
  const f = (async (url: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body });
    const out = handler(url, body);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const cfg = (f: typeof fetch): GateServerConfig => ({ supabaseUrl: URL_, serviceKey: "svc", anonKey: "anon", fetchImpl: f });
const req = (pathname: string, h: Record<string, string> = {}) => ({ pathname, headers: new Headers(h) });
const OPEN = { allowed: true, reason: "open", mode: "open" };
const INVITE_NO_GRANT = { allowed: false, reason: "no_grant", mode: "invite" };

describe("open mode and pass", () => {
  test("open: next(), no gate header, one probe, no identity lookup even with a session cookie", async () => {
    clearGateCache();
    const { f, calls } = fakeFetch(() => OPEN);
    let appEmailCalls = 0;
    const d = await decideGate(
      req("/signal-room", { cookie: "fgate_at=tok; sb-ycadmmngkdhvpcsrcuaq-auth-token=s" }),
      { cfg: cfg(f), enforce: true, appEmail: async () => { appEmailCalls++; return "a@b.co"; } },
    );
    expect(d.kind).toBe("next");
    expect(d.headers.get(GATE_VIEW_HEADER)).toBeNull();
    expect(calls.map((c) => c.url)).toEqual([URL_ + "/rest/v1/rpc/estate_entitled"]);
    expect(appEmailCalls).toBe(0);
  });

  test("open: a second request inside the cache window makes no network call", async () => {
    clearGateCache();
    const { f, calls } = fakeFetch(() => OPEN);
    await decideGate(req("/signal-room"), { cfg: cfg(f), enforce: false });
    await decideGate(req("/signal-room/anything"), { cfg: cfg(f), enforce: false });
    expect(calls.length).toBe(1);
  });

  test("missing config is inert: next() with zero network calls (enforce off)", async () => {
    clearGateCache();
    const spy = vi.spyOn(globalThis, "fetch");
    try {
      const empty = gateConfig({});
      const d = await decideGate(req("/signal-room"), { cfg: empty, enforce: false });
      expect(d.kind).toBe("next");
      expect(d.result?.failOpen).toBe(true);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test("invite mode with a grant (gate cookie) → next()", async () => {
    clearGateCache();
    const { f } = fakeFetch((url, body) => {
      if (url.endsWith("/auth/v1/user")) return { email: "reader@example.com" };
      return body?.p_email ? { allowed: true, reason: "grant", mode: "invite" } : INVITE_NO_GRANT;
    });
    const d = await decideGate(req("/signal-room", { cookie: "fgate_at=tok" }), { cfg: cfg(f), enforce: true });
    expect(d.kind).toBe("next");
    expect(d.headers.get(GATE_VIEW_HEADER)).toBeNull();
  });

  test("probe error passes through unless FARADAY_GATE_ENFORCE is exactly 1", async () => {
    clearGateCache();
    const { f } = fakeFetch(() => new Response("{}", { status: 500 }));
    expect((await decideGate(req("/signal-room"), { cfg: cfg(f), enforce: false })).kind).toBe("next");
    const closed = await decideGate(req("/signal-room"), { cfg: cfg(f), enforce: true });
    expect([closed.kind, closed.headers.get(GATE_VIEW_HEADER)]).toEqual(["rewrite", "unavailable"]);
  });
});

describe("each denial view rewrites to the gate route", () => {
  const cases: [string, (url: string, body: Record<string, unknown> | null) => unknown, string, string | null][] = [
    ["invite, signed out → request", () => INVITE_NO_GRANT, "", null],
    ["waitlist mode → waitlist", () => ({ allowed: false, reason: "waitlist_mode", mode: "waitlist" }), "", null],
    ["unknown_app → unavailable", () => ({ allowed: false, reason: "unknown_app", mode: null }), "", null],
    [
      "signed in, demo ended → expired (email passed on)",
      (url, body) => (url.endsWith("/auth/v1/user") ? { email: "Ann+test@Example.com" }
        : body?.p_email ? { allowed: false, reason: "expired", mode: "invite" } : INVITE_NO_GRANT),
      "fgate_at=tok",
      "ann+test@example.com",
    ],
  ];
  const views = ["request", "waitlist", "unavailable", "expired"];
  cases.forEach(([label, handler, cookie, email], i) => {
    test(label, async () => {
      clearGateCache();
      const { f } = fakeFetch(handler);
      const d = await decideGate(req("/signal-room", cookie ? { cookie } : {}), { cfg: cfg(f), enforce: false });
      expect(d.kind).toBe("rewrite");
      if (d.kind !== "rewrite") return;
      expect(d.to).toBe(GATE_ROUTE);
      expect(d.headers.get(GATE_VIEW_HEADER)).toBe(views[i]);
      expect(readGateHeaders(d.headers)).toEqual({ view: views[i], email });
      if (email) expect(d.headers.get(GATE_EMAIL_HEADER)).toBe(encodeURIComponent(email));
      else expect(d.headers.get(GATE_EMAIL_HEADER)).toBeNull();
    });
  });

  test("a guard that throws closes as unavailable (defensive; guardSignalRoom itself never throws)", async () => {
    const d = await decideGate(req("/signal-room"), { guardSignalRoom: (async () => { throw new Error("boom"); }) as never });
    expect([d.kind, d.headers.get(GATE_VIEW_HEADER)]).toEqual(["rewrite", "unavailable"]);
  });

  test("every path under the prefix is gated, including deep links", async () => {
    clearGateCache();
    const { f } = fakeFetch(() => INVITE_NO_GRANT);
    for (const p of ["/signal-room", "/signal-room/", "/signal-room/x/y"]) {
      expect((await decideGate(req(p), { cfg: cfg(f), enforce: false })).kind).toBe("rewrite");
    }
  });
});

describe("carve-outs, gate route, spoofing", () => {
  test("paths outside /signal-room never run the guard", async () => {
    let n = 0;
    const guard = (async () => { n++; return { pass: false } as never; }) as never;
    for (const p of ["/", "/api/faraday-gate/code", "/api/signal-room/health", "/_next/static/chunks/a.js", "/favicon.ico", "/signal-roomx"]) {
      const d = await decideGate(req(p), { guardSignalRoom: guard });
      expect(d.kind).toBe("next");
      expect(isGatedPath(p)).toBe(false);
    }
    expect(n).toBe(0);
  });

  test("the matcher is scoped to /signal-room only (and covers the gate route)", () => {
    const src = fs.readFileSync(path.join(ROOT, "middleware.ts"), "utf8");
    const m = src.match(/matcher:\s*(\[[^\]]*\])/);
    expect(m && JSON.parse(m[1])).toEqual(["/signal-room", "/signal-room/:path*"]);
    expect(GATE_ROUTE.startsWith(GATED_PREFIX + "/")).toBe(true);
  });

  test("the gate route visited directly while the gate passes carries no verdict (page 404s)", async () => {
    clearGateCache();
    const { f } = fakeFetch(() => OPEN);
    const d = await decideGate(req(GATE_ROUTE, { [GATE_VIEW_HEADER]: "request" }), { cfg: cfg(f), enforce: false });
    expect(d.kind).toBe("next");
    expect(readGateHeaders(d.headers)).toBeNull();
  });

  test("a client-sent copy of the proxy headers is stripped (pass) and overwritten (refusal)", async () => {
    clearGateCache();
    const spoof = { [GATE_VIEW_HEADER]: "expired", [GATE_EMAIL_HEADER]: "victim%40example.com", accept: "text/html" };
    const open = fakeFetch(() => OPEN);
    const pass = await decideGate(req("/signal-room", spoof), { cfg: cfg(open.f), enforce: false });
    expect([pass.headers.get(GATE_VIEW_HEADER), pass.headers.get(GATE_EMAIL_HEADER), pass.headers.get("accept")])
      .toEqual([null, null, "text/html"]);
    clearGateCache();
    const invite = fakeFetch(() => INVITE_NO_GRANT);
    const deny = await decideGate(req("/signal-room", spoof), { cfg: cfg(invite.f), enforce: false });
    expect(readGateHeaders(deny.headers)).toEqual({ view: "request", email: null });
    expect(stripGateHeaders(new Headers(spoof)).get(GATE_VIEW_HEADER)).toBeNull();
  });

  test("readGateHeaders accepts only denial views and survives a bad encoding", () => {
    for (const v of ["pass", "admin", "", "REQUEST"]) expect(readGateHeaders(new Headers({ [GATE_VIEW_HEADER]: v }))).toBeNull();
    expect(readGateHeaders(new Headers({ [GATE_VIEW_HEADER]: "waitlist", [GATE_EMAIL_HEADER]: "%E0%A4%A" })))
      .toEqual({ view: "waitlist", email: null });
  });
});

describe("loopback test seam (smoke only)", () => {
  test("gateConfig accepts a loopback mock URL and still refuses look-alikes", () => {
    expect(isLoopbackUrl("http://127.0.0.1:54406")).toBe(true);
    expect(isLoopbackUrl("http://localhost:1")).toBe(true);
    for (const u of ["http://127.0.0.1.evil.test", "https://localhost.example.com", "file://localhost/x", "ftp://127.0.0.1", ""]) {
      expect(isLoopbackUrl(u)).toBe(false);
      expect(gateConfig({ NEXT_PUBLIC_SUPABASE_URL: u, SUPABASE_SERVICE_ROLE_KEY: "svc" }).serviceKey).toBe("");
    }
    expect(gateConfig({ NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54406", SUPABASE_SERVICE_ROLE_KEY: "svc" }).serviceKey).toBe("svc");
  });
});
