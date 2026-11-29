"use client";
/**
 * The way between screens (docs/DESIGN.md 8): a rail on the left on a desktop, a bar along the bottom on a phone, the
 * current screen marked. Only screens that exist are listed; More joins when it is built.
 */
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { Bilingual, Lang } from "../lib/i18n";

export interface NavItem {
  readonly href: string;
  readonly name: Bilingual;
  readonly glyph: string;
}

export const SCREENS: readonly NavItem[] = [
  { href: "/chat", name: { en: "Chat", ko: "대화" }, glyph: "◎" },
  { href: "/desk", name: { en: "Desk", ko: "데스크" }, glyph: "▦" },
  { href: "/limits", name: { en: "Limits", ko: "한도" }, glyph: "◫" },
  { href: "/proof", name: { en: "Proof", ko: "증명" }, glyph: "◈" },
];

export function Nav({ lang, items = SCREENS }: { lang: Lang; items?: readonly NavItem[] }) {
  const path = usePathname();
  return (
    <nav className="nav" aria-label={lang === "en" ? "Screens" : "화면"}>
      <Link href="/" prefetch={false} className="mark" aria-label="Daruma">
        <img src="/icon.svg" alt="" width={40} height={40} />
        <span className="dm-display">Daruma</span>
      </Link>
      <ul>
        {items.map((i) => {
          const here = path.startsWith(i.href);
          return (
            <li key={i.href}>
              <Link
                href={i.href}
                // every screen reads the chain when it is served: read it when it is opened, not on sight of a link
                prefetch={false}
                aria-current={here ? "page" : undefined}
                className={here ? "here" : undefined}
              >
                <span aria-hidden="true">{i.glyph}</span>
                <span>{i.name[lang]}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
