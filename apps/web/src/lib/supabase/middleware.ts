import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { getSupabasePublicEnv, hasSupabasePublicEnv } from "./env";

const PUBLIC_EXACT_PATHS = new Set([
  "/login",
  "/privacy",
  "/auth/callback",
  "/auth/signout",
  "/api/health",
  "/manifest.webmanifest",
  "/favicon.ico"
]);

export function isPublicPath(pathname: string): boolean {
  if (PUBLIC_EXACT_PATHS.has(pathname)) {
    return true;
  }
  if (pathname.startsWith("/icons/")) {
    return true;
  }
  return false;
}

export async function updateSession(request: NextRequest): Promise<NextResponse> {
  const { pathname, search } = request.nextUrl;

  if (!hasSupabasePublicEnv()) {
    return NextResponse.next({ request });
  }

  const { url, anonKey } = getSupabasePublicEnv();
  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }
        supabaseResponse = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) {
          supabaseResponse.cookies.set(name, value, options);
        }
        for (const [key, value] of Object.entries(headers)) {
          supabaseResponse.headers.set(key, value);
        }
      }
    }
  });

  // Always validate the session against Supabase Auth on the server.
  const {
    data: { user }
  } = await supabase.auth.getUser();

  if (!user && !isPublicPath(pathname)) {
    if (pathname.startsWith("/api/")) {
      const unauthorizedResponse = NextResponse.json(
        { error: "Authentication required." },
        { status: 401 }
      );
      for (const cookie of supabaseResponse.cookies.getAll()) {
        unauthorizedResponse.cookies.set(cookie);
      }
      unauthorizedResponse.headers.set("Cache-Control", "private, no-store");
      return unauthorizedResponse;
    }

    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = "/login";
    loginUrl.search = "";
    const intended = `${pathname}${search}`;
    if (intended && intended !== "/") {
      loginUrl.searchParams.set("next", intended);
    }

    const redirectResponse = NextResponse.redirect(loginUrl);
    for (const cookie of supabaseResponse.cookies.getAll()) {
      redirectResponse.cookies.set(cookie);
    }
    redirectResponse.headers.set("Cache-Control", "private, no-store");
    return redirectResponse;
  }

  return supabaseResponse;
}
