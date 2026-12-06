// FDY-419 — Signal Room's OWN verified sign-in email, for the Faraday gate (server only).
//
// Signal Room has no sign-in page today, but its configurator APIs read a Supabase Auth session
// from this app's cookies (lib/supabase/server.ts). When such a session exists, the gate prefers
// its email over the gate's own one-time-code cookie. The lookup itself is shared with the Edge
// middleware (FDY-591) in lib/faraday-gate-app-email-core.ts; this wrapper feeds it next/headers.
import { cookies } from "next/headers";
import { appEmailFromCookies } from "@/lib/faraday-gate-app-email-core";

export async function signalRoomAppEmail(): Promise<string | null> {
  try {
    const cookieStore = cookies();
    return await appEmailFromCookies(() => cookieStore.getAll());
  } catch {
    return null;
  }
}
