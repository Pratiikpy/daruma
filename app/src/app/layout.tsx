import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "@daruma/brand/brand.css";
import "./app.css";

export const metadata: Metadata = {
  title: "Daruma",
  description: "An AI agent that trades HSKSwap inside limits you set, and lets anyone check what it did.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

const FONTS =
  "https://fonts.googleapis.com/css2?family=Shippori+Mincho:wght@600;800&family=Zen+Kaku+Gothic+New:wght@400;500;700&family=DM+Mono:wght@400;500&family=Noto+Sans+KR:wght@400;500;700&family=Noto+Serif+KR:wght@600&display=swap";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" data-theme="charm">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link rel="stylesheet" href={FONTS} />
      </head>
      <body className="dm-texture">{children}</body>
    </html>
  );
}
