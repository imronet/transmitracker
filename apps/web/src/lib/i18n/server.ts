import { cookies } from "next/headers";
import { LOCALE_COOKIE_NAME, parseLocale, type Locale } from "./index";

export async function getServerLocale(): Promise<Locale> {
  const cookieStore = await cookies();
  return parseLocale(cookieStore.get(LOCALE_COOKIE_NAME)?.value);
}
