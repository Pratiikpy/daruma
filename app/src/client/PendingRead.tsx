"use client";
/**
 * A screen's first reading still on its way (PRODUCT 9, loading): said plainly, never as a failure, and the page asked
 * again every few seconds until the reading lands. Each refresh is one request to this site; the chain is read once,
 * by the server's shared read.
 */
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import type { Bilingual, Lang } from "../lib/i18n";

const AGAIN_MS = 4_000;

export function PendingRead({ what, lang }: { what: Bilingual; lang: Lang }) {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => router.refresh(), AGAIN_MS);
    return () => clearInterval(id);
  }, [router]);
  return (
    <p className="banner pending" role="status" aria-live="polite" data-testid="pending-read">
      <span className="spinner" aria-hidden="true" />{" "}
      {lang === "en"
        ? `Still reading ${what.en} from HSK Chain: it is answering slowly. This page shows it as soon as it arrives.`
        : `HSK Chain에서 ${what.ko}을(를) 아직 읽는 중입니다. 응답이 느립니다. 도착하는 대로 이 페이지에 보여 드립니다.`}
    </p>
  );
}
