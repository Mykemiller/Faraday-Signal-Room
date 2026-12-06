#!/usr/bin/env node
// FDY-591 (ADM-1.7i) — end-to-end smoke: the gate decides BEFORE /signal-room renders, so a refused
// visitor gets the gate and none of the feed page (HTML or RSC payload). Runs a real `next build` +
// `next start` against a local estate_entitled mock, so nothing touches Supabase and no gate mode
// changes anywhere.
//
//   npm run smoke:gate            (builds, then starts the app once per mode)
//   SMOKE_SKIP_BUILD=1 npm run smoke:gate   (reuse a build made with the same env)
//
// The gate is pointed at the mock through NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:<port>
// (gateConfig accepts loopback for exactly this). NEXT_PUBLIC_* is inlined at build time, so the
// build below uses the same env as `next start`. Ports are unusual on purpose (parallel workers).
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";

const MOCK_PORT = Number(process.env.SMOKE_MOCK_PORT || 54406);
const APP_PORT = Number(process.env.SMOKE_APP_PORT || 4106);
const BASE = `http://127.0.0.1:${APP_PORT}`;
let mode = "invite";
let probes = 0;

// estate_entitled answers by mode; every other PostgREST read (the feed, the config resolver) gets
// an empty list, so the open-mode page renders its normal (empty) feed.
const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && req.url?.startsWith("/rest/v1/rpc/estate_entitled")) {
      probes++;
      const answer = {
        open: { allowed: true, reason: "open", mode: "open" },
        invite: { allowed: false, reason: "no_grant", mode: "invite" },
        waitlist: { allowed: false, reason: "waitlist_mode", mode: "waitlist" },
      }[mode];
      if (!answer) { res.writeHead(500); return res.end("{}"); } // mode "error": probe fails
      return res.end(JSON.stringify(answer));
    }
    if (req.method === "GET" && req.url?.startsWith("/rest/v1/")) return res.end("[]");
    res.writeHead(404);
    res.end("{}");
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = (extra = {}) => ({
  ...process.env,
  PORT: String(APP_PORT),
  NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
  SUPABASE_SERVICE_ROLE_KEY: "smoke-test-not-a-key",
  NEXT_PUBLIC_SIGNAL_ROOM_LIVE: "false",
  NEXT_TELEMETRY_DISABLED: "1",
  // the mock is local: keep any outbound proxy away from it
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
  ...extra,
});

async function startApp(extraEnv) {
  try {
    await fetch(`${BASE}/`);
    throw new Error(`port ${APP_PORT} is already in use; stop that server first`);
  } catch (e) {
    if (String(e?.message).includes("already in use")) throw e;
  }
  // Own process group, so stop() takes down next-server too (killing only the launcher leaves it running).
  const child = spawn("node_modules/.bin/next", ["start", "-p", String(APP_PORT)], { env: env(extraEnv), stdio: "ignore", detached: true });
  const stop = () => { try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ } };
  for (let i = 0; i < 80; i++) {
    try { await fetch(`${BASE}/api/faraday-gate/code`); return { stop }; } catch { await sleep(500); }
  }
  stop();
  throw new Error("next start did not come up");
}

// Only the feed page renders these strings (app/signal-room/page.tsx).
const PAGE_MARKERS = ["Every Signal Faraday has fired, newest first", "Filter by Theater, Sector and"];
// The gate: its <main id="fg-main"> in HTML; in an RSC payload, the GatePage props the layout passes.
const GATE_HTML = /id="fg-main"/;
const GATE_RSC = /"app":"signalroom"[\s\S]*"view":"(request|expired|waitlist|unavailable)"|"view":"(request|expired|waitlist|unavailable)"[\s\S]*"app":"signalroom"/;

async function probe(path, { rsc = false, headers = {} } = {}) {
  const h = { Accept: rsc ? "text/x-component" : "text/html", ...headers };
  if (rsc) h.RSC = "1";
  const r = await fetch(`${BASE}${path}`, { redirect: "manual", headers: h });
  const text = await r.text();
  // The view prop, read from the RSC payload (in an HTML response it sits in an escaped JS string).
  const view = (text.match(/\\?"view\\?":\\?"(request|expired|waitlist|unavailable)\\?"/) || [])[1] || null;
  return {
    status: r.status,
    gated: rsc ? GATE_RSC.test(text) : GATE_HTML.test(text),
    leaked: PAGE_MARKERS.filter((m) => text.includes(m)),
    view,
    bytes: text.length,
  };
}

let failures = 0;
function expect(label, cond, detail) {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail ? `  (${detail})` : ""}`);
  if (!cond) failures++;
}
const d = (p) => `HTTP ${p.status}, gate=${p.gated}, view=${p.view}, leaked=${p.leaked.length}, ${p.bytes} B`;

// Every gated route: /signal-room is the only page under the gate; a deep link and the internal gate
// route itself are checked too.
const GATED = ["/signal-room", "/signal-room/some/deep/link", "/signal-room/faraday-gate"];

await new Promise((r) => mock.listen(MOCK_PORT, "127.0.0.1", r));
try {
  if (process.env.SMOKE_SKIP_BUILD !== "1") {
    console.log("building (next build) …");
    const b = spawnSync("node_modules/.bin/next", ["build"], { env: env(), stdio: "inherit" });
    if (b.status !== 0) throw new Error("next build failed");
  }
  // A fresh server per scenario: the gate caches each answer for 60 s.
  const scenarios = [
    { m: "invite", envx: {} },
    { m: "waitlist", envx: {} },
    { m: "error", envx: { FARADAY_GATE_ENFORCE: "1" } },
    { m: "error", envx: {} },
    { m: "open", envx: {} },
  ];
  for (const { m, envx } of scenarios) {
    mode = m;
    probes = 0;
    const tag = `${m}${envx.FARADAY_GATE_ENFORCE ? "+enforce" : ""}`;
    const app = await startApp(envx);
    try {
      const closed = m === "invite" || m === "waitlist" || (m === "error" && envx.FARADAY_GATE_ENFORCE === "1");
      const wantView = { invite: "request", waitlist: "waitlist", error: "unavailable" }[m];
      if (closed) {
        for (const path of GATED) {
          for (const rsc of [false, true]) {
            const p = await probe(path, { rsc });
            expect(`${tag}: ${rsc ? "RSC " : "GET "}${path} → gate, no page content`,
              p.status === 200 && p.gated && p.leaked.length === 0 && p.view === wantView, d(p));
          }
        }
        // A visitor carrying (bogus) session cookies: the identity lookups run and fail, the gate still closes.
        const withCookies = await probe("/signal-room", { rsc: true, headers: { Cookie: "sb-ycadmmngkdhvpcsrcuaq-auth-token=x; fgate_at=bogus" } });
        expect(`${tag}: RSC /signal-room with bogus session cookies → gate, no page content`,
          withCookies.status === 200 && withCookies.gated && withCookies.leaked.length === 0, d(withCookies));
      } else {
        const page = await probe("/signal-room");
        expect(`${tag}: GET /signal-room renders the page, no gate`, page.status === 200 && !page.gated && page.leaked.length === PAGE_MARKERS.length, d(page));
        const rsc = await probe("/signal-room", { rsc: true });
        expect(`${tag}: RSC /signal-room carries the page, no gate`, rsc.status === 200 && !rsc.gated && rsc.leaked.length > 0, d(rsc));
        const spoof = await probe("/signal-room", { headers: { "x-faraday-gate-view": "expired", "x-faraday-gate-email": "victim%40example.com" } });
        expect(`${tag}: spoofed gate headers are stripped (page renders, no gate)`, spoof.status === 200 && !spoof.gated && spoof.leaked.length > 0, d(spoof));
        const direct = await probe("/signal-room/faraday-gate", { headers: { "x-faraday-gate-view": "request" } });
        expect(`${tag}: the internal gate route is a 404 when visited directly`, direct.status === 404 && !direct.gated, d(direct));
        if (m === "open") expect("open: probes stay cached (no per-request network call)", probes <= 2, `${probes} estate_entitled calls for 4 requests`);
      }
      const api = await fetch(`${BASE}/api/faraday-gate/code`);
      expect(`${tag}: /api/faraday-gate/* is not intercepted`, api.status === 405, `HTTP ${api.status}`);
    } finally {
      app.stop();
      await sleep(1500);
    }
  }
} finally {
  mock.close();
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
