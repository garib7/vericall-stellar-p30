"use client";

import { useEffect, useState } from "react";
import { DICT, type Lang } from "@/lib/i18n";

export default function ErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const [lang, setLang] = useState<Lang>("en");

  useEffect(() => {
    console.error("Orbit Escrow UI error:", error);
    try {
      const saved = window.localStorage.getItem("orbit-lang") as Lang | null;
      if (saved && saved in DICT) setLang(saved);
    } catch {}
  }, [error]);

  const title = lang === "tr" ? "Bir sorun oluştu" : lang === "zh" ? "发生错误" : lang === "es" ? "Algo salió mal" : lang === "ru" ? "Произошла ошибка" : lang === "ja" ? "エラーが発生しました" : "Something went wrong";
  const retry = lang === "tr" ? "Tekrar dene" : lang === "zh" ? "重试" : lang === "es" ? "Reintentar" : lang === "ru" ? "Повторить" : lang === "ja" ? "再試行" : "Try again";
  const reload = lang === "tr" ? "Sayfayı yenile" : lang === "zh" ? "刷新页面" : lang === "es" ? "Recargar página" : lang === "ru" ? "Обновить страницу" : lang === "ja" ? "ページを再読み込み" : "Reload page";

  return (
    <main className="wrap" style={{ paddingTop: 48 }}>
      <div className="panel">
        <h2>{title}</h2>
        <p className="dim mono">{error?.message || "Unexpected rendering error."}</p>
        <div className="ctrl-row" style={{ marginTop: 12 }}>
          <button onClick={() => reset()}>{retry}</button>
          <button className="ghost" onClick={() => window.location.reload()}>
            {reload}
          </button>
        </div>
      </div>
    </main>
  );
}
