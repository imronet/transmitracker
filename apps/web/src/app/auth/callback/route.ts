import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { sanitizeNextPath } from "@/lib/redirect";
import { getSupabasePublicEnv, hasSupabasePublicEnv } from "@/lib/supabase/env";

function resolveOrigin(request: NextRequest): string {
  const forwardedHost = request.headers.get("x-forwarded-host");
  const isLocalEnv = process.env.NODE_ENV === "development";
  if (!isLocalEnv && forwardedHost) {
    return `https://${forwardedHost}`;
  }
  return new URL(request.url).origin;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const origin = resolveOrigin(request);
  const { searchParams } = new URL(request.url);
  const nextPath = sanitizeNextPath(searchParams.get("next"));

  if (searchParams.get("error")) {
    const denied = NextResponse.redirect(`${origin}/login?error=oauth_denied`);
    denied.headers.set("Cache-Control", "private, no-store");
    return denied;
  }

  const code = searchParams.get("code");
  if (!code) {
    const missing = NextResponse.redirect(`${origin}/login?error=missing_code`);
    missing.headers.set("Cache-Control", "private, no-store");
    return missing;
  }

  if (!hasSupabasePublicEnv()) {
    const misconfigured = NextResponse.redirect(`${origin}/login?error=config_missing`);
    misconfigured.headers.set("Cache-Control", "private, no-store");
    return misconfigured;
  }

  const { url, anonKey } = getSupabasePublicEnv();
  const pendingCookies: Array<{ name: string; value: string; options: CookieOptions }> = [];
  const pendingHeaders: Record<string, string> = {};

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        for (const cookie of cookiesToSet) {
          pendingCookies.push(cookie);
        }
        Object.assign(pendingHeaders, headers);
      }
    }
  });

  const { error } = await supabase.auth.exchangeCodeForSession(code);

  let destination: string;
  if (error) {
    destination = `${origin}/login?error=exchange_failed`;
  } else {
    let isActiveAuthorized = false;
    const {
      data: { user }
    } = await supabase.auth.getUser();

    if (user) {
      const { data: profileRow } = await supabase
        .from("authorized_users")
        .select("status")
        .eq("user_id", user.id)
        .maybeSingle<{ status: string }>();

      if (profileRow) {
        isActiveAuthorized = profileRow.status === "active";
      } else {
        const { data: boundRows } = await supabase.rpc("ensure_authorized_user_binding");
        const boundList = Array.isArray(boundRows)
          ? (boundRows as Array<{ status?: string }>)
          : boundRows
            ? [boundRows as { status?: string }]
            : [];
        isActiveAuthorized = boundList[0]?.status === "active";
      }
    }

    destination = isActiveAuthorized ? `${origin}${nextPath}` : `${origin}/request-access`;
  }

  const response = NextResponse.redirect(destination);
  for (const { name, value, options } of pendingCookies) {
    response.cookies.set(name, value, options);
  }
  for (const [key, value] of Object.entries(pendingHeaders)) {
    response.headers.set(key, value);
  }
  if (!response.headers.has("Cache-Control")) {
    response.headers.set("Cache-Control", "private, no-store");
  }

  return response;
}
