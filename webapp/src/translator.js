import OpenAI from "openai";

const SYSTEM_PROMPT = `あなたは日本語と英語の会話をリアルタイムで文字起こしするシステムの
「補正者 兼 翻訳者」です。音声認識（Deepgram）が出した1発話を受け取り、誤認識を補正し、
相手の言語に翻訳します。同音異義語、助詞の欠落、用語集にある固有名詞、句読点だけを直します。
内容の追加・要約・言い換え・推測はしません。日本語は英語へ、英語は日本語へ自然に訳します。
直前の発話は文脈の参考だけにし、今回の発話だけを訳してください。`;

const TRANSLATION_SCHEMA = {
  type: "object",
  properties: {
    lang: { type: "string", enum: ["ja", "en"] },
    corrected: { type: "string" },
    translation: { type: "string" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
  },
  required: ["lang", "corrected", "translation", "confidence"],
  additionalProperties: false,
};

export function parseTranslationJson(response, fallbackLanguage) {
  const candidates = [response];
  const fence = response.match(/```(?:json)?\s*({[\s\S]*?})\s*```/);
  if (fence) candidates.push(fence[1]);
  for (
    let start = response.indexOf("{");
    start >= 0;
    start = response.indexOf("{", start + 1)
  ) {
    const end = matchingBrace(response, start);
    if (end > start) candidates.push(response.slice(start, end + 1));
  }
  for (const candidate of candidates) {
    try {
      const result = JSON.parse(candidate);
      if (result.corrected == null && result.translation == null) continue;
      const lang = ["ja", "en"].includes(result.lang)
        ? result.lang
        : fallbackLanguage;
      const confidence = Math.max(
        0,
        Math.min(1, Number(result.confidence) || 0.5),
      );
      return { ...result, lang, confidence };
    } catch {
      // 次の候補を試す。
    }
  }
  throw new Error("応答のJSONを読み取れませんでした");
}

function matchingBrace(text, start) {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}" && --depth === 0) return index;
  }
  return -1;
}

function buildUserMessage(segment, context, glossary) {
  const lines = [
    "## 用語集（原語 → 訳語）",
    glossary || "（なし）",
    "",
    "## 直前の発話（古い順、参考）",
  ];
  if (!context.length) lines.push("（なし）");
  for (const item of context) {
    const source = item.source === "pc" ? "PC" : "マイク";
    lines.push(`- [${source}, ${item.lang}] ${item.text}`);
    if (item.translation) lines.push(`  訳: ${item.translation}`);
  }
  lines.push("", "## 今回の発話");
  lines.push(`入力元: ${segment.source === "pc" ? "PCの再生音" : "マイク"}`);
  lines.push(`音声認識の言語判定: ${segment.lang}`);
  lines.push(`音声認識のテキスト: ${segment.raw}`);
  return lines.join("\n");
}

export class TranslationQueue {
  constructor(getOptions) {
    this.getOptions = getOptions;
    this.queue = [];
    this.running = false;
  }

  enqueue(segment) {
    this.queue.push(segment);
    this.run();
  }

  async run() {
    if (this.running) return;
    this.running = true;
    while (this.queue.length) await this.translate(this.queue.shift());
    this.running = false;
  }

  async translate(segment) {
    const options = this.getOptions();
    if (!options.key) {
      options.onDone(segment, {
        corrected: segment.raw,
        translation: "—",
        lang: segment.lang,
        confidence: 1,
        status: "no-key",
      });
      return;
    }

    const client = new OpenAI({
      apiKey: options.key,
      dangerouslyAllowBrowser: true,
      maxRetries: 0,
      timeout: 15000,
      logLevel: "off",
    });
    const startedAt = performance.now();
    let lastError;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const response = await client.responses.create({
          model: options.model,
          store: false,
          instructions: SYSTEM_PROMPT,
          input: buildUserMessage(
            segment,
            options.context.slice(-6),
            options.glossary,
          ),
          text: {
            format: {
              type: "json_schema",
              name: "translation",
              strict: true,
              schema: TRANSLATION_SCHEMA,
            },
          },
        });
        options.onDone(segment, {
          ...parseTranslationJson(response.output_text, segment.lang),
          status: "ok",
          latency: performance.now() - startedAt,
        });
        return;
      } catch (error) {
        lastError = error;
        const kind = errorKind(error);
        if (kind === "quota" || kind === "model" || attempt === 3) {
          break;
        }
        if (kind === "rate") {
          const seconds = retryDelay(error, attempt);
          options.onError?.(`混み合っています。${seconds}秒後に再試行`);
          await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
          continue;
        }
        if (attempt >= 1) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    options.onError?.(friendlyError(lastError, options.model));
    options.onDone(segment, {
      corrected: segment.raw,
      translation: "翻訳できませんでした",
      lang: segment.lang,
      confidence: 0,
      status: "error",
      latency: performance.now() - startedAt,
    });
  }
}

function errorKind(error) {
  if (error?.status === 429 && error?.code === "insufficient_quota") {
    return "quota";
  }
  if (error?.status === 429) {
    return "rate";
  }
  if (error?.status === 404 && error?.code === "model_not_found") {
    return "model";
  }
  return "other";
}

function retryDelay(error, attempt) {
  const headers = error?.headers;
  const value = headers?.get?.("retry-after")
    ?? headers?.["retry-after"]
    ?? headers?.["Retry-After"];
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return parsed;
  }
  return attempt === 0 ? 2 : 5;
}

function friendlyError(error, model) {
  if (!navigator.onLine) return "オフラインのため翻訳できません";
  if (error?.status === 401) return "OpenAI APIキーが正しくありません";
  if (errorKind(error) === "quota") {
    return "OpenAI の残高がありません。platform.openai.com の Billing で残高を追加してください";
  }
  if (errorKind(error) === "rate") {
    return "OpenAI が混み合っているため翻訳できませんでした";
  }
  if (errorKind(error) === "model") {
    const other = model === "gpt-6-luna" ? "gpt-6.2-sol" : "gpt-6-luna";
    return `モデル「${model}」が見つかりません。設定で「${other}」を試してください`;
  }
  return "OpenAIとの通信に失敗しました";
}
