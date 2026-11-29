// 確定語の列を、意味のまとまり（画面 2〜3 行）ごとの区間に区切る。
// src/RealtimeTranslator.Web/Engines/StreamingSegmenter.cs をそのまま移したもの（区切り方を変えるときは両方直す）。
// 区切る優先順: 文末記号 → 無音（語間のすき間・発話終了の通知）→ 目安の長さに達したら直近の節境界 → 上限で語境界。

const SENTENCE_ENDS = ["。", "．", "！", "？", "!", "?", "."];
const CLAUSE_ENDS = ["、", "，", ",", ";", ":", "；", "："];
const EN_CONJ = new Set([
  "and",
  "but",
  "so",
  "because",
  "which",
  "that",
  "where",
  "when",
  "while",
  "although",
  "however",
  "then",
  "or",
  "if",
]);
const JA_CLAUSE_TAILS = [
  "が",
  "けど",
  "けれど",
  "けれども",
  "ので",
  "から",
  "して",
  "ても",
  "ながら",
  "し",
  "て",
  "で",
  "ため",
];
const ABBREV = new Set([
  "Dr",
  "Mr",
  "Mrs",
  "Ms",
  "Prof",
  "vs",
  "etc",
  "St",
  "No",
]);

const endsWithAny = (s, tails) => tails.some((t) => s.endsWith(t));
const trimPunct = (s) => s.replace(/^[,.!?;:"']+|[,.!?;:"']+$/g, "");

export function isJapaneseChar(c) {
  const x = c.charCodeAt(0);
  return (
    (x >= 0x3040 && x <= 0x30ff) ||
    (x >= 0x4e00 && x <= 0x9fff) ||
    (x >= 0xff66 && x <= 0xff9f) ||
    x === 0x30fc ||
    (x >= 0x3400 && x <= 0x4dbf)
  );
}
export function containsJapanese(s) {
  for (const c of s) if (isJapaneseChar(c)) return true;
  return false;
}
const isJaPunct = (c) => "。、，．！？「」（）".includes(c);

function needsSpace(prev, next) {
  const a = prev[prev.length - 1],
    b = next[0];
  if (isJapaneseChar(a) || isJaPunct(a) || isJapaneseChar(b) || isJaPunct(b))
    return false;
  if (",.!?;:)]}%".includes(b)) return false;
  if ("([{".includes(a)) return false;
  return true;
}

/** 語をつなげて表示用の文字列にする。日本語どうしは詰め、英数字の語の間には空白を入れる。 */
export function join(words) {
  let out = "",
    prev = null;
  for (const w of words) {
    const t = (w.text || "").trim();
    if (!t) continue;
    if (prev !== null && needsSpace(prev, t)) out += " ";
    out += t;
    prev = t;
  }
  return out;
}

export function languageOf(words, fallback = "ja") {
  let ja = 0,
    en = 0;
  for (const w of words) {
    const lang = w.lang || (containsJapanese(w.text) ? "ja" : "en");
    if (lang.startsWith("ja")) ja += w.text.length * 2;
    else if (lang.startsWith("en")) en += w.text.length;
  }
  if (ja === 0 && en === 0) return fallback;
  return ja >= en ? "ja" : "en";
}

function isDecimalOrAbbrev(w) {
  if (!w.endsWith(".")) return false;
  const core = w.replace(/\.+$/, "");
  if (!core) return false;
  if (core.includes(".")) return true;
  return ABBREV.has(core);
}

export class Segmenter {
  constructor(opts = {}) {
    this.opts = {
      cplJa: 24,
      cplEn: 56,
      targetLines: 2.5,
      hardFactor: 1.6,
      pauseSeconds: 0.6,
      ...opts,
    };
    this.pending = [];
  }
  targetChars(lang) {
    const o = this.opts;
    return lang === "en"
      ? Math.min(260, Math.max(60, Math.floor(o.cplEn * o.targetLines)))
      : Math.min(120, Math.max(30, Math.floor(o.cplJa * o.targetLines)));
  }
  get pendingText() {
    return join(this.pending);
  }

  /** 確定語を足し、区切れた区間を返す。 */
  addFinalWords(words) {
    const out = [];
    for (const w of words) {
      if (!w.text || !w.text.trim()) continue;
      const last = this.pending[this.pending.length - 1];
      if (last && w.start - last.end >= this.opts.pauseSeconds)
        this.emit(this.pending.length, "pause", out);
      this.pending.push(w);
      if (endsWithAny(w.text, SENTENCE_ENDS) && !isDecimalOrAbbrev(w.text)) {
        this.emit(this.pending.length, "sentence", out);
        continue;
      }
      const lang = languageOf(this.pending);
      const target = this.targetChars(lang);
      const len = join(this.pending).length;
      if (len < target) continue;
      const cut = this.findClauseBoundary(lang, target);
      if (cut > 0) this.emit(cut, "clause", out);
      else if (len >= target * this.opts.hardFactor)
        this.emit(this.pending.length, "length", out);
    }
    return out;
  }

  flush(reason) {
    const out = [];
    if (this.pending.length) this.emit(this.pending.length, reason, out);
    return out;
  }

  emit(count, reason, out) {
    if (count <= 0) return;
    const words = this.pending.splice(0, count);
    out.push({
      words,
      text: join(words),
      lang: languageOf(words),
      start: words[0].start,
      end: words[words.length - 1].end,
      reason,
    });
  }

  findClauseBoundary(lang, target) {
    const minLen = Math.floor(target * 0.4);
    for (let i = this.pending.length - 1; i >= 1; i--) {
      const prev = this.pending[i - 1].text,
        next = this.pending[i].text;
      const boundary =
        endsWithAny(prev, CLAUSE_ENDS) ||
        (lang === "en" && EN_CONJ.has(trimPunct(next).toLowerCase())) ||
        (lang === "ja" &&
          endsWithAny(prev, JA_CLAUSE_TAILS) &&
          prev.length >= 2);
      if (!boundary) continue;
      if (join(this.pending.slice(0, i)).length >= minLen) return i;
    }
    return 0;
  }
}
