import type { Metadata } from "next";
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/inter/latin-700.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "Loro Sync Hub",
  icons: { icon: { url: "/sync-hub-mark.svg", type: "image/svg+xml" } },
  description: "Self-hosted sync and web editing for Obsidian vaults",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
