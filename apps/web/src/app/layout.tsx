import type { Metadata, Viewport } from "next";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { getCardsRootAttributes } from "@cards/react/ssr";
import { LOCALE_COOKIE_NAME, parseLocale } from "@/lib/i18n";
import { LocaleProvider } from "@/lib/i18n/locale-context";
import { parseTheme, THEME_COOKIE_NAME } from "@/lib/theme";
import { APP_NAME } from "@/lib/version";
import "@cards/css";
import "./globals.css";

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#000000" },
    { media: "(prefers-color-scheme: light)", color: "#F6F4EE" }
  ],
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover"
};

export const metadata: Metadata = {
  title: {
    default: APP_NAME,
    template: `%s | ${APP_NAME}`
  },
  description:
    "Personal deterministic departure alert system for TransMilenio and SITP in Bogota, Colombia.",
  applicationName: APP_NAME,
  manifest: "/manifest.webmanifest",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: APP_NAME
  },
  icons: {
    icon: [
      { url: "/icons/icon.svg", type: "image/svg+xml" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }
    ],
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180", type: "image/png" }]
  }
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const cookieStore = await cookies();
  const theme = parseTheme(cookieStore.get(THEME_COOKIE_NAME)?.value);
  const locale = parseLocale(cookieStore.get(LOCALE_COOKIE_NAME)?.value);

  const cardsRootAttributes = getCardsRootAttributes({
    theme,
    accent: "transit",
    density: "comfortable",
    canvas: "fluid",
    locale,
    allowedLocales: ["es", "en"],
    defaults: {
      theme: "dark",
      accent: "transit",
      density: "comfortable",
      canvas: "fluid",
      locale: "es"
    }
  });

  return (
    <html {...cardsRootAttributes} data-theme={theme}>
      <body className="min-h-screen bg-canvas text-ink antialiased">
        <LocaleProvider initialLocale={locale}>{children}</LocaleProvider>
      </body>
    </html>
  );
}
