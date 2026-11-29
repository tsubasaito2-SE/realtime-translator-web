// 書き出し（TXT / CSV）とコピー用の文字列。区間ごとに日本語と英語を対応付ける。

/** 区間 1 件の日本語・英語。原文の言語側に補正後の原文、反対側に訳文を置く。 */
export function sidesOf(seg) {
  const src = seg.text || seg.raw || "";
  const tr = seg.translation || "";
  return seg.lang === "en" ? { ja: tr, en: src } : { ja: src, en: tr };
}

export function usable(segments) {
  return segments.filter(
    (s) =>
      s.state !== "interim" && s.status !== "discarded" && (s.text || s.raw),
  );
}

function clock(iso) {
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleTimeString("ja-JP", { hour12: false });
}

export function toTxt(session) {
  const lines = [];
  lines.push(`AI Live Translator 会話記録`);
  lines.push(`開始: ${new Date(session.startedAt).toLocaleString("ja-JP")}`);
  if (session.endedAt)
    lines.push(`終了: ${new Date(session.endedAt).toLocaleString("ja-JP")}`);
  lines.push("");
  for (const s of usable(session.segments)) {
    const { ja, en } = sidesOf(s);
    lines.push(
      `[${clock(s.at)}] #${s.no}${s.lang === "en" ? "（英語の発言）" : "（日本語の発言）"}`,
    );
    lines.push(`日本語: ${ja || "（未翻訳）"}`);
    lines.push(`English: ${en || "(not translated)"}`);
    lines.push("");
  }
  return lines.join("\r\n");
}

export function csvCell(v) {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@]/.test(s)) s = "'" + s; // 表計算ソフトで式として実行されないように
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_HEADER = [
  "segment_id",
  "timestamp",
  "offset_sec",
  "source_lang",
  "source_text",
  "target_lang",
  "target_text",
  "japanese",
  "english",
  "asr_raw_text",
  "status",
];

export function toCsv(session) {
  const rows = [CSV_HEADER];
  for (const s of usable(session.segments)) {
    const { ja, en } = sidesOf(s);
    const srcLang = s.lang === "en" ? "en" : "ja";
    rows.push([
      s.key,
      s.at,
      s.offset != null ? s.offset.toFixed(2) : "",
      srcLang,
      s.text || s.raw || "",
      srcLang === "ja" ? "en" : "ja",
      s.translation || "",
      ja,
      en,
      s.raw || "",
      s.status || "",
    ]);
  }
  // Excel で文字化けしないよう BOM を付ける
  return "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export function textOf(segments, lang) {
  return usable(segments)
    .map((s) => sidesOf(s)[lang])
    .filter(Boolean)
    .join("\n");
}

export function download(name, text, type) {
  const blob = new Blob([text], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 1000);
}

export function fileStamp(iso) {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}
