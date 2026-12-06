// FDY-419 / FDY-591 — Signal Room's OWN verified sign-in email for the Faraday gate, from any cookie
// source. No next/headers import, so the Edge middleware (request.cookies) and the server layout
// (cookies() from next/headers, see lib/faraday-gate-app-email.ts) share one implementation.
//
// getUser() verifies the token with Supabase Auth (not just a cookie decode). Read-only: cookies are
// never written from here. Any failure, missing env, a URL that is not the Faraday project, or an
// unconfirmed email → null.
import { createServerClient } from "@supabase/ssr";
import { isFaradayProjectUrl } from "./faradayGate.ts";

type Env = Record<string, string | undefined>;
export type CookieList = { name: string; value: string }[];

export async function appEmailFromCookies(getAll: () => CookieList, env: Env = process.env): Promise<string | null> {
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey || !isFaradayProjectUrl(url)) return null;
  try {
    const supabase = createServerClient(url, anonKey, {
      cookies: {
        getAll,
        setAll() {
          // read-only: the gate never refreshes or writes this app's session cookies
        },
      },
    });
    const { data, error } = await supabase.auth.getUser();
    const user = data?.user;
    if (error || !user?.email || !user.email_confirmed_at) return null;
    return user.email;
  } catch {
    return null;
  }
}
