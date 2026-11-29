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

const BATCH_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "integer" },
          ...TRANSLATION_SCHEMA.properties,
        },
        required: ["id", ...TRANSLATION_SCHEMA.required],
        additionalProperties: false,
      },
    },
  },
  required: ["items"],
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

function buildBatchMessage(segments, context, glossary) {
  const inputs = segments.map((segment, id) => ({
    id,
    source: segment.source,
    lang: segment.lang,
    text: segment.raw,
  }));
  return [
    "次の複数発話を個別に補正・翻訳し、同じidで返してください。",
    buildUserMessage(segments[0], context, glossary).split("## 今回の発話")[0],
    "## 今回の発話（JSON）",
    JSON.stringify(inputs),
  ].join("\n");
}

export class TranslationQueue {
  constructor(getOptions) {
    this.getOptions = getOptions;
    this.queue = [];
    this.running = false;
    this.scheduled = false;
    this.quotaError = null;
  }

  enqueue(segment) {
    if (this.quotaError) {
      this.finishBlocked([segment]);
      return;
    }
    this.queue.push(segment);
    if (this.running || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.run();
    });
  }

  resetQuotaBlock() {
    this.quotaError = null;
  }

  finishBlocked(segments) {
    const options = this.getOptions();
    const details = errorDetails(this.quotaError);
    for (const segment of segments) {
      options.onDone(segment, {
        corrected: segment.raw,
        translation: `翻訳停止中（${details.code || "quota"}）`,
        lang: segment.lang,
        confidence: 0,
        status: "error",
      });
    }
  }

  async run() {
    if (this.running) return;
    this.running = true;
    while (this.queue.length) {
      const first = this.queue.shift();
      const coalesced = [first, ...this.queue.splice(0)];
      if (coalesced.length > 1) {
        this.getOptions().onMetric?.({
          type: "coalesced",
          count: coalesced.length,
        });
      }
      if (coalesced.length > 1) await this.translateBatch(coalesced);
      else await this.translate(first);
    }
    this.running = false;
  }

  async translate(segment) {
    const options = this.getOptions();
    if (this.quotaError) {
      this.finishBlocked([segment]);
      return;
    }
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
      timeout: 30000,
      logLevel: "off",
    });
    const startedAt = performance.now();
    let lastError;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        options.onMetric?.({
          type: "request",
          model: options.model,
          attempt: attempt + 1,
          characters: segment.raw.length,
        });
        const response = await client.responses.create({
          model: options.model,
          reasoning: { effort: reasoningEffort(options.model) },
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
        options.onMetric?.({
          type: "response",
          status: 200,
          inputTokens: response.usage?.input_tokens || 0,
          outputTokens: response.usage?.output_tokens || 0,
        });
        return;
      } catch (error) {
        lastError = error;
        options.onApiError?.(errorDetails(error));
        const kind = errorKind(error);
        if (kind === "quota" || kind === "model" || attempt === 3) {
          if (kind === "quota") this.quotaError = error;
          break;
        }
        if (kind === "rate") {
          const seconds = retryDelay(error, attempt);
          options.onError?.(
            `OpenAI の rate_limit_exceeded です。${seconds}秒後に再試行します`,
          );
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
    const details = errorDetails(lastError);
    const actual = [details.code, details.type, details.message]
      .filter(Boolean)
      .join(" / ");
    options.onDone(segment, {
      corrected: segment.raw,
      translation: actual
        ? `翻訳できませんでした（${actual}）`
        : "翻訳できませんでした",
      lang: segment.lang,
      confidence: 0,
      status: "error",
      latency: performance.now() - startedAt,
    });
  }

  async translateBatch(segments) {
    const options = this.getOptions();
    if (this.quotaError) {
      this.finishBlocked(segments);
      return;
    }
    if (!options.key) {
      for (const segment of segments) await this.translate(segment);
      return;
    }
    const client = new OpenAI({
      apiKey: options.key,
      dangerouslyAllowBrowser: true,
      maxRetries: 0,
      timeout: 30000,
      logLevel: "off",
    });
    const startedAt = performance.now();
    try {
      options.onMetric?.({
        type: "request",
        model: options.model,
        attempt: 1,
        characters: segments.reduce((sum, segment) => sum + segment.raw.length, 0),
        segments: segments.length,
      });
      const response = await client.responses.create({
        model: options.model,
        reasoning: { effort: reasoningEffort(options.model) },
        store: false,
        instructions: SYSTEM_PROMPT,
        input: buildBatchMessage(
          segments,
          options.context.slice(-6),
          options.glossary,
        ),
        text: {
          format: {
            type: "json_schema",
            name: "translation_batch",
            strict: true,
            schema: BATCH_SCHEMA,
          },
        },
      });
      const parsed = JSON.parse(response.output_text);
      const byId = new Map(parsed.items.map((item) => [item.id, item]));
      segments.forEach((segment, id) => {
        const item = byId.get(id);
        if (!item) throw new Error(`batch item ${id} is missing`);
        options.onDone(segment, {
          ...item,
          status: "ok",
          latency: performance.now() - startedAt,
        });
      });
      options.onMetric?.({
        type: "response",
        status: 200,
        inputTokens: response.usage?.input_tokens || 0,
        outputTokens: response.usage?.output_tokens || 0,
        segments: segments.length,
      });
    } catch (error) {
      options.onApiError?.(errorDetails(error));
      if (errorKind(error) === "quota") this.quotaError = error;
      const message = friendlyError(error, options.model);
      options.onError?.(message);
      const details = errorDetails(error);
      const actual = [details.code, details.type, details.message]
        .filter(Boolean)
        .join(" / ");
      for (const segment of segments) {
        options.onDone(segment, {
          corrected: segment.raw,
          translation: `翻訳できませんでした（${actual}）`,
          lang: segment.lang,
          confidence: 0,
          status: "error",
          latency: performance.now() - startedAt,
        });
      }
    }
  }
}

function errorKind(error) {
  const details = errorDetails(error);
  if (
    details.status === 429
    && [
      "insufficient_quota",
      "billing_hard_limit_reached",
      "credit_balance_exhausted",
    ].includes(details.code)
  ) {
    return "quota";
  }
  if (details.status === 429 && details.code === "rate_limit_exceeded") {
    return "rate";
  }
  if (details.code === "model_not_found") {
    return "model";
  }
  return "other";
}

export function errorDetails(error) {
  return {
    status: error?.status || 0,
    code: error?.code || error?.error?.code || "",
    type: error?.type || error?.error?.type || "",
    message: String(error?.message || error?.error?.message || "不明").slice(0, 500),
  };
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
    if (errorDetails(error).code === "credit_balance_exhausted") {
      return "OpenAI のクレジット残高が0です（credit_balance_exhausted）。platform.openai.com → Settings → Billing でクレジットを追加してください";
    }
    return "残高不足: platform.openai.com の Billing でクレジット追加してください";
  }
  if (errorKind(error) === "rate") {
    return "OpenAI の rate_limit_exceeded です。待って再試行してください";
  }
  if (errorKind(error) === "model") {
    const other = model === "gpt-6-luna" ? "gpt-6.2-sol" : "gpt-6-luna";
    return `モデル「${model}」が見つかりません。設定で「${other}」を試してください`;
  }
  const details = errorDetails(error);
  const actual = [details.code, details.type, details.message].filter(Boolean).join(" / ");
  return actual ? `OpenAIエラー: ${actual}` : "OpenAIとの通信に失敗しました";
}

function reasoningEffort(model) {
  return model === "gpt-6.2-sol" ? "low" : "none";
}
