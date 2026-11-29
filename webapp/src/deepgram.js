import { Segmenter, containsJapanese, join } from "./segmenter.js";

const RATE = 16000;
const RETRY_DELAYS = [1000, 2000, 4000, 8000];
const MAX_BUFFER_SAMPLES = RATE * 120;

export function deepgramUrl(language, keyterms = []) {
  const deepgramLanguage = language === "auto" ? "multi" : language;
  const query = new URLSearchParams({
    model: "nova-3",
    language: deepgramLanguage,
    encoding: "linear16",
    sample_rate: String(RATE),
    channels: "1",
    interim_results: "true",
    smart_format: "true",
    punctuate: "true",
    endpointing: deepgramLanguage === "multi" ? "100" : "300",
    utterance_end_ms: "1000",
    vad_events: "true",
  });
  keyterms
    .filter((term) => term && !/[,;\r\n]/.test(term))
    .slice(0, 50)
    .forEach((term) => query.append("keyterm", term));
  return `wss://api.deepgram.com/v1/listen?${query}`;
}

export function checkDeepgram(key) {
  if (globalThis.__rejectedDeepgramKeys?.includes(key)) {
    return Promise.reject(new Error("Deepgram がキーを受け付けませんでした"));
  }
  return new Promise((resolve, reject) => {
    let finished = false;
    const socket = new WebSocket(deepgramUrl("ja"), ["token", key]);
    const timer = window.setTimeout(() => finish(false), 8000);

    function finish(ok) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        if (ok) socket.send(JSON.stringify({ type: "CloseStream" }));
        socket.close();
      } catch {
        // 接続前なら閉じるだけでよい。
      }
      if (ok) resolve();
      else reject(new Error("Deepgram がキーを受け付けませんでした"));
    }

    socket.onopen = () => finish(true);
    socket.onerror = () => finish(false);
  });
}

export class DeepgramStream {
  constructor(options) {
    Object.assign(this, options);
    this.segmenter = new Segmenter();
    this.frames = [];
    this.finalizedSample = 0;
    this.totalSamples = 0;
    this.connectionStart = 0;
    this.sentSamples = 0;
    this.attempt = 0;
    this.stopping = false;
    this.socket = null;
    this.keepAliveTimer = 0;
    this.lastSendAt = 0;
    this.stopResolver = null;
    this.reconnectTimer = 0;
  }

  start() {
    this.connect();
  }

  connect() {
    this.onStatus("Deepgram に接続しています…");
    const socket = new WebSocket(deepgramUrl(this.language, this.keyterms), [
      "token",
      this.key,
    ]);
    socket.binaryType = "arraybuffer";
    this.socket = socket;

    socket.onopen = () => this.opened(socket);
    socket.onmessage = (event) => this.message(event.data);
    socket.onerror = () => {};
    socket.onclose = () => this.closed(socket);
  }

  opened(socket) {
    if (socket !== this.socket) return;
    this.attempt = 0;
    this.connectionStart = this.finalizedSample;
    this.sentSamples = this.finalizedSample;
    this.onStatus("録音中");
    this.resendUnfinalized(socket);
    this.keepAliveTimer = window.setInterval(() => this.keepAlive(), 1000);
  }

  resendUnfinalized(socket) {
    for (const frame of this.frames) {
      if (frame.end <= this.finalizedSample) continue;
      if (socket.readyState !== WebSocket.OPEN) break;
      socket.send(frame.buffer);
      this.sentSamples = frame.end;
      this.lastSendAt = Date.now();
    }
    this.onResend?.(Math.max(0, this.sentSamples - this.finalizedSample));
  }

  send(pcm) {
    const buffer = pcm.buffer.slice(
      pcm.byteOffset,
      pcm.byteOffset + pcm.byteLength,
    );
    const frame = {
      start: this.totalSamples,
      end: this.totalSamples + pcm.length,
      buffer,
    };
    this.totalSamples = frame.end;
    this.frames.push(frame);
    this.trimBuffer();

    if (this.socket?.readyState !== WebSocket.OPEN) return;
    if (this.socket.bufferedAmount > 2 * 1024 * 1024) {
      this.onGap?.("通信が混雑したため一部の音声を送れませんでした");
      return;
    }
    this.socket.send(buffer);
    this.sentSamples = frame.end;
    this.lastSendAt = Date.now();
  }

  trimBuffer() {
    while (
      this.frames.length &&
      this.totalSamples - this.frames[0].start > MAX_BUFFER_SAMPLES
    ) {
      const lost = this.frames.shift();
      if (lost.end > this.finalizedSample) {
        this.finalizedSample = lost.end;
        this.onGap?.("再接続用の音声保持上限を超えたため、一部を省略しました");
      }
    }
  }

  keepAlive() {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    if (Date.now() - this.lastSendAt < 5000) return;
    this.socket.send(JSON.stringify({ type: "KeepAlive" }));
    this.lastSendAt = Date.now();
  }

  closed(socket) {
    if (socket !== this.socket) return;
    clearInterval(this.keepAliveTimer);
    if (this.stopping) {
      this.finishStop();
      return;
    }
    const delay = RETRY_DELAYS[Math.min(this.attempt, RETRY_DELAYS.length - 1)];
    this.attempt += 1;
    this.onStatus(`接続が切れました。${delay / 1000}秒後に再接続します…`);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = window.setTimeout(() => {
      if (!this.stopping) this.connect();
    }, delay);
  }

  message(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    this.onMessage?.(message);
    if (message.type === "Error") {
      this.onStatus(
        `音声認識エラー: ${message.description || message.message || "不明"}`,
      );
      return;
    }
    if (message.type === "UtteranceEnd") {
      this.emit(this.segmenter.flush("utterance-end"));
      this.onLive("", this.language);
      return;
    }
    if (message.type !== "Results") return;
    this.handleResults(message);
  }

  handleResults(message) {
    const alternative = message.channel?.alternatives?.[0] || {};
    const words = this.words(alternative);
    if (!message.is_final) {
      const live = join([...this.segmenter.pending, ...words]);
      const language =
        words.at(-1)?.lang || this.detectLanguage(alternative.transcript);
      this.onLive(live, language);
      return;
    }

    this.emit(this.segmenter.addFinalWords(words));
    if (message.speech_final) this.emit(this.segmenter.flush("speech-final"));
    const end = Math.round(
      ((Number(message.start) || 0) + (Number(message.duration) || 0)) * RATE,
    );
    this.finalizedSample = Math.max(
      this.finalizedSample,
      this.connectionStart + end,
    );
    this.frames = this.frames.filter(
      (frame) => frame.end > this.finalizedSample,
    );
    this.onLive(
      this.segmenter.pendingText,
      words.at(-1)?.lang || this.language,
    );
  }

  words(alternative) {
    return (alternative.words || []).map((word) => ({
      text: word.punctuated_word || word.word || "",
      start: Number(word.start) + this.connectionStart / RATE || 0,
      end: Number(word.end) + this.connectionStart / RATE || 0,
      confidence: Number(word.confidence) || 1,
      lang: this.normalizeLanguage(
        word.language || alternative.languages?.[0],
        word.word,
      ),
    }));
  }

  normalizeLanguage(language, text) {
    if (language?.startsWith("ja")) return "ja";
    if (language?.startsWith("en")) return "en";
    return this.detectLanguage(text);
  }

  detectLanguage(text) {
    if (containsJapanese(text || "")) return "ja";
    return this.language === "ja" ? "ja" : "en";
  }

  emit(chunks) {
    for (const chunk of chunks) this.onSegment(chunk);
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this.reconnectTimer);
    return new Promise((resolve) => {
      this.stopResolver = resolve;
      if (this.socket?.readyState === WebSocket.OPEN) {
        this.socket.send(JSON.stringify({ type: "CloseStream" }));
      } else {
        this.socket?.close();
      }
      window.setTimeout(() => {
        this.socket?.close();
        this.finishStop();
      }, 8000);
    });
  }

  finishStop() {
    if (!this.stopResolver) return;
    this.emit(this.segmenter.flush("stop"));
    const resolve = this.stopResolver;
    this.stopResolver = null;
    resolve();
  }
}
