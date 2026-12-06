import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { readGateHeaders } from "@/lib/faradayGateProxy";

// FDY-591 (ADM-1.7i): the internal rewrite target for a refused /signal-room request (GATE_ROUTE in
// lib/faradayGateProxy.ts). middleware.ts rewrites here, so the real page's server component never
// runs. The gate page itself is rendered by app/signal-room/layout.tsx from the proxy's headers
// (same props as before), so this route renders nothing of its own. Visited directly while the
// gate passes, there is no verdict header (the middleware strips client copies) and it is a 404.
export const dynamic = "force-dynamic";

export default function FaradayGateRoute() {
  if (!readGateHeaders(headers())) notFound();
  return null;
}
