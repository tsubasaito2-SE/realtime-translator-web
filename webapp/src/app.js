import { AudioCapture } from "./audio.js";
import { DiagnosticLog } from "./diagnostic-log.js";
import { checkDeepgram, DeepgramStream } from "./deepgram.js";
import {
  download,
  fileStamp,
  sidesOf,
  textOf,
  toCsv,
  toTxt,
} from "./exporters.js";
import { History } from "./history.js";
import { TranslationQueue } from "./translator.js";

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const SETTINGS_KEY = "rt.settings";

const DEFAULTS = {
  lang: "auto",
  source: "mic",
  model: "gpt-6-luna",
  theme: "system",
  font: 20,
  save: true,
  showRaw: false,
  glossary: "",
  mic: "",
  noise: false,
  // iOSのvoice processingで極端に小さくなる端末があるため、echo/noiseは既定OFF。
  echo: false,
  agc: true,
  gainMode: "auto",
  gainDb: 12,
  audioDefaultsVersion: 2,
};

const diagnosticLog = new DiagnosticLog(() => Object.values(apiKeys()));

const state = {
  settings: loadSettings(),
  recording: false,
  capture: null,
  deepgram: null,
  wakeLock: null,
  liveElement: null,
  session: null,
  segments: [],
  viewing: null,
  following: true,
  metrics: {
    interim: [],
    final: [],
    translation: [],
    reconnects: 0,
    resentSamples: 0,
    inputRms: 0,
    inputPeak: 0,
    framesPerSecond: 0,
    contextRate: 0,
    contextState: "—",
    trackSettings: {},
    deepgramMessages: 0,
    recognizedChars: 0,
    lastRecognizedAt: 0,
    audibleSince: 0,
    lowSince: 0,
    noTranscriptWarned: false,
    lowWarned: false,
    openaiRequests: [],
    openaiTokens: [],
  },
};

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    const modelMigrations = {
      "gpt-4o-mini": "gpt-6-luna",
      "gpt-4o": "gpt-6.2-sol",
    };
    if (modelMigrations[saved.model]) {
      saved.model = modelMigrations[saved.model];
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(saved));
    }
    if (saved.audioDefaultsVersion !== 2) {
      Object.assign(saved, {
        // 旧版のiOS既定値も一度だけ安全な組み合わせへ移行する。
        noise: false,
        echo: false,
        agc: true,
        gainMode: "auto",
        gainDb: 12,
        audioDefaultsVersion: 2,
      });
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(saved));
    }
    return {
      ...DEFAULTS,
      ...saved,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
}

function apiKeys() {
  return {
    openai: localStorage.getItem("rt.openai") || "",
    deepgram: localStorage.getItem("rt.deepgram") || "",
  };
}

function masked(key) {
  return key ? `••••••••${key.slice(-4)}` : "";
}

function escapeHtml(text) {
  const element = document.createElement("div");
  element.textContent = text || "";
  return element.innerHTML;
}

function toast(text) {
  const element = $("#toast");
  element.textContent = text;
  element.hidden = false;
  window.setTimeout(() => {
    element.hidden = true;
  }, 1800);
}

function showBanner(text, field) {
  const banner = $("#banner");
  banner.textContent = text || "";
  banner.hidden = !text;
  banner.onclick = text ? () => openSettings(field) : null;
}

function setStatus(text) {
  $("#status").textContent = text;
  $("#status").classList.toggle("rec", state.recording);
  updateDiagnostics();
}

function applySettings() {
  const settings = state.settings;
  if (settings.theme === "system")
    document.documentElement.removeAttribute("data-theme");
  else document.documentElement.dataset.theme = settings.theme;
  document.documentElement.style.setProperty("--fs", `${settings.font}px`);
  $("#fontOut").textContent = `${settings.font}px`;
  $("#optFont").value = settings.font;
  $("#optTheme").value = settings.theme;
  $("#optSave").checked = settings.save;
  $("#optRaw").checked = settings.showRaw;
  $("#optNoise").checked = settings.noise;
  $("#optEcho").checked = settings.echo;
  $("#optAgc").checked = settings.agc;
  $("#optGainMode").value = settings.gainMode;
  $("#optGainDb").value = settings.gainDb;
  $("#gainOut").textContent = `+${settings.gainDb} dB`;
  $("#manualGainField").hidden = settings.gainMode !== "manual";
  $("#optModel").value = settings.model;
  $("#glossary").value = settings.glossary;
  $$("[data-lang]").forEach((button) => {
    button.setAttribute(
      "aria-checked",
      String(button.dataset.lang === settings.lang),
    );
  });
  $$("[data-source]").forEach((button) => {
    button.setAttribute(
      "aria-checked",
      String(button.dataset.source === settings.source),
    );
  });
  $("#dstName").textContent =
    settings.lang === "en"
      ? "日本語"
      : settings.lang === "ja"
        ? "英語"
        : "もう一方の言語";
  document.body.toggleAttribute("data-swapped", settings.lang !== "ja");
  renderAll();
}

function glossaryTerms() {
  return state.settings.glossary
    .split(/\r?\n/)
    .map((line) => line.split(",")[0].trim())
    .filter(Boolean);
}

function markWords(segment, text) {
  const words = segment.words || [];
  if (!words.some((word) => word.confidence < 0.7)) return escapeHtml(text);
  let output = escapeHtml(text);
  let marked = false;
  for (const word of words.filter((item) => item.confidence < 0.7)) {
    const safe = escapeHtml(word.text);
    if (!output.includes(safe)) continue;
    output = output.replace(
      safe,
      `<mark class="low" title="認識の確信度が低い語">${safe}</mark>`,
    );
    marked = true;
  }
  if (marked) return output;
  return `<mark class="low" title="元の認識に確信度が低い語があります">${output}</mark>`;
}

function renderSegment(segment) {
  let row = $(`[data-key="${segment.key}"]`);
  if (!row) {
    row = document.createElement("div");
    row.className = "row talk-row";
    row.dataset.key = segment.key;
    row.addEventListener("click", () => selectPair(segment.key));
    $("#rows").append(row);
  }
  const sides = sidesOf(segment);
  row.innerHTML = ["ja", "en"]
    .map((language) => {
      const value =
        sides[language] || (segment.status === "translating" ? "…" : "—");
      const original =
        state.settings.showRaw &&
        segment.text !== segment.raw &&
        language === segment.lang
          ? `<small class="raw">認識: ${escapeHtml(segment.raw)}</small>`
          : "";
      return `<div class="cell" data-col="${language}"><span class="text">${markWords(segment, value)}</span>${original}</div>`;
    })
    .join("");
}

function renderMobile() {
  for (const language of ["ja", "en"]) {
    const target = language === "ja" ? $("#paneJa") : $("#paneEn");
    target.innerHTML = state.segments
      .map((segment) => {
        const value = sidesOf(segment)[language] || "…";
        return `<div class="block" data-key="${segment.key}">${markWords(segment, value)}</div>`;
      })
      .join("");
    target.querySelectorAll(".block").forEach((block) => {
      block.onclick = () => selectPair(block.dataset.key);
    });
  }
}

function renderAll() {
  for (const segment of state.segments) renderSegment(segment);
  renderMobile();
  const hasContent = Boolean(state.segments.length || state.liveElement);
  $("#empty").hidden = hasContent;
  $("#emptyWide").hidden = hasContent;
  if (state.following) scrollToBottom();
}

function selectPair(key) {
  $$("[data-key]").forEach((element) =>
    element.classList.toggle("selected", element.dataset.key === key),
  );
}

function renderLive(text, language) {
  const started = performance.now();
  state.liveElement?.remove();
  state.liveElement = null;
  if (!text) return;
  const row = document.createElement("div");
  row.className = "row talk-row interim";
  row.innerHTML = `<div class="cell" data-col="ja">${language === "ja" ? escapeHtml(text) : "…"}</div>
    <div class="cell" data-col="en">${language === "en" ? escapeHtml(text) : "…"}</div>`;
  $("#rows").append(row);
  state.liveElement = row;
  $("#empty").hidden = true;
  $("#emptyWide").hidden = true;
  state.metrics.interim.push(performance.now() - started);
  if (state.following) scrollToBottom();
}

function addSegment(chunk) {
  renderLive("", chunk.lang);
  const segment = {
    key: crypto.randomUUID(),
    no: state.segments.length + 1,
    at: new Date().toISOString(),
    offset: chunk.start,
    raw: chunk.text,
    text: chunk.text,
    translation: "",
    confidence: 1,
    words: chunk.words,
    lang: chunk.lang,
    source: state.settings.source,
    state: "final",
    status: "translating",
  };
  state.segments.push(segment);
  renderAll();
  translationQueue.enqueue(segment);
}

function addGap(text) {
  const row = document.createElement("div");
  row.className = "gap";
  row.textContent = `— ${text} —`;
  $("#rows").append(row);
  if (state.following) scrollToBottom();
}

function scrollToBottom() {
  for (const element of [$("#rows"), $("#paneJa"), $("#paneEn")]) {
    element.scrollTop = element.scrollHeight;
  }
  $("#btnLatest").hidden = true;
  state.following = true;
}

function trackScroll(event) {
  const element = event.currentTarget;
  const bottom =
    element.scrollHeight - element.scrollTop - element.clientHeight < 60;
  state.following = bottom;
  $("#btnLatest").hidden = bottom;
}

const translationQueue = new TranslationQueue(() => ({
  key: apiKeys().openai,
  model: state.settings.model,
  glossary: state.settings.glossary,
  context: state.segments,
  onDone: finishTranslation,
  onError: (message) => showBanner(message, "#optOpenAI"),
  onMetric: handleOpenAiMetric,
  onApiError: (details) => diagnosticLog.add("OpenAI", "APIエラー", details),
}));

function handleOpenAiMetric(metric) {
  const now = Date.now();
  if (metric.type === "request") {
    state.metrics.openaiRequests.push(now);
    diagnosticLog.add("OpenAI", "送信", metric);
  } else if (metric.type === "response") {
    state.metrics.openaiTokens.push({ at: now, tokens: metric.inputTokens || 0 });
    diagnosticLog.add("OpenAI", "応答", metric);
  } else if (metric.type === "coalesced") {
    diagnosticLog.add("OpenAI", "待ち行列を一括送信", metric);
  }
  state.metrics.openaiRequests = state.metrics.openaiRequests
    .filter((at) => now - at < 60000);
  state.metrics.openaiTokens = state.metrics.openaiTokens
    .filter((item) => now - item.at < 60000);
  updateDiagnostics();
}

function finishTranslation(segment, result) {
  Object.assign(segment, result, { text: result.corrected || segment.raw });
  if (result.latency) state.metrics.translation.push(result.latency);
  renderAll();
}

async function start() {
  if (state.recording) {
    await stop();
    return;
  }
  const keys = apiKeys();
  if (!keys.deepgram) {
    showBanner("Deepgram APIキーを設定してください", "#optDeepgram");
    return;
  }
  translationQueue.resetQuotaBlock();
  state.recording = true;
  Object.assign(state.metrics, {
    deepgramMessages: 0,
    recognizedChars: 0,
    lastRecognizedAt: 0,
    audibleSince: 0,
    lowSince: 0,
    noTranscriptWarned: false,
    lowWarned: false,
  });
  state.session = {
    id: crypto.randomUUID(),
    startedAt: new Date().toISOString(),
    segments: [],
  };
  $("#btnStart").setAttribute("aria-pressed", "true");
  $("#btnStart .label").textContent = "停止";
  setStatus("準備しています…");
  if (!keys.openai)
    showBanner(
      "OpenAI APIキーがないため、文字起こしのみ行います",
      "#optOpenAI",
    );

  try {
    state.deepgram = new DeepgramStream({
      key: keys.deepgram,
      language: state.settings.lang,
      keyterms: glossaryTerms(),
      onLive: renderLive,
      onSegment: addSegment,
      onMessage: handleDeepgramMessage,
      onStatus: setStatus,
      onGap: addGap,
      onResend: (samples) => {
        state.metrics.reconnects += 1;
        state.metrics.resentSamples += samples;
      },
      onLog: (message, details) => diagnosticLog.add("Deepgram", message, details),
    });
    state.deepgram.start();
    state.capture = new AudioCapture({
      source: state.settings.source,
      deviceId: state.settings.mic,
      noiseSuppression: state.settings.noise,
      echoCancellation: state.settings.echo,
      autoGainControl: state.settings.agc,
      gainMode: state.settings.gainMode,
      gainDb: state.settings.gainDb,
      onFrame: (pcm) => state.deepgram.send(pcm),
      onLevel: (rms, peak, details) => {
        $("#level").style.width = `${Math.min(100, peak * 180)}%`;
        state.metrics.inputRms = rms;
        state.metrics.inputPeak = peak;
        monitorAudio(details || { rms, peak });
        updateLiveDiagnostics();
      },
      onInfo: updateAudioInfo,
      onTrouble: (_, message) => addGap(message),
    });
    await state.capture.start();
    if (navigator.wakeLock)
      state.wakeLock = await navigator.wakeLock
        .request("screen")
        .catch(() => null);
    setStatus("録音中");
  } catch (error) {
    toast(error.message || "開始できませんでした");
    await stop();
  }
}

async function stop() {
  if (!state.recording) return;
  state.recording = false;
  setStatus("最後の結果を待っています…");
  await state.capture?.stop();
  await state.deepgram?.stop();
  await state.wakeLock?.release?.().catch(() => {});
  state.wakeLock = null;
  $("#btnStart").setAttribute("aria-pressed", "false");
  $("#btnStart .label").textContent = "翻訳開始";
  $("#level").style.width = "0%";
  state.session.endedAt = new Date().toISOString();
  state.session.segments = structuredClone(state.segments);
  if (state.settings.save && state.segments.length)
    await History.save(state.session).catch(() => {});
  setStatus("停止しました");
}

async function saveApiKey(kind) {
  const openai = kind === "openai";
  const input = openai ? $("#optOpenAI") : $("#optDeepgram");
  const message = openai ? $("#openaiMsg") : $("#deepgramMsg");
  const key = input.value.trim();
  if (!key || input.dataset.masked) {
    message.textContent = "新しいキーを入力してください";
    return;
  }
  message.textContent = "確認中…";
  try {
    if (openai) {
      const response = await fetch("https://api.openai.com/v1/models", {
        headers: { Authorization: `Bearer ${key}` },
      });
      if (!response.ok) {
        const error = new Error("OpenAI key check failed");
        error.status = response.status;
        throw error;
      }
    } else {
      await checkDeepgram(key);
    }
    localStorage.setItem(`rt.${kind}`, key);
    if (openai) translationQueue.resetQuotaBlock();
    input.value = masked(key);
    input.dataset.masked = "true";
    message.textContent = `保存しました（末尾 ${key.slice(-4)}）`;
    showBanner("");
  } catch (error) {
    message.textContent =
      openai && error?.status === 401
        ? "OpenAI APIキーが正しくありません"
        : openai
          ? "OpenAIのキーを確認できませんでした"
          : "Deepgram がキーを受け付けませんでした";
  }
}

function deleteApiKey(kind) {
  localStorage.removeItem(`rt.${kind}`);
  const input = kind === "openai" ? $("#optOpenAI") : $("#optDeepgram");
  input.value = "";
  delete input.dataset.masked;
  toast("削除しました");
}

async function openSettings(field) {
  const dialog = $("#dlgSettings");
  if (!dialog.open) {
    dialog.showModal();
  }

  if (field) {
    const input = $(field);
    input.focus({ preventScroll: true });
    input.scrollIntoView({ block: "center", inline: "nearest" });
  }

  updateDiagnostics();
  await fillMicrophones();
  updateDiagnostics();
}

async function fillMicrophones() {
  const select = $("#optMic");
  const devices = await AudioCapture.listInputs().catch(() => []);
  select.innerHTML = '<option value="">既定のマイク</option>';
  devices.forEach((device, index) => {
    const option = document.createElement("option");
    option.value = device.deviceId;
    option.textContent = device.label || `マイク ${index + 1}`;
    select.append(option);
  });
  select.value = state.settings.mic;
}

function updateDiagnostics() {
  const average = (values) =>
    values.length
      ? `${Math.round(values.reduce((sum, value) => sum + value, 0) / values.length)} ms`
      : "—";
  const now = Date.now();
  const requests = state.metrics.openaiRequests.filter((at) => now - at < 60000);
  const tokens = state.metrics.openaiTokens.filter((item) => now - item.at < 60000);
  $("#diag").textContent = [
    `状態: ${state.recording ? "録音中" : "停止"}`,
    `区間: ${state.segments.length}`,
    `中間表示: ${average(state.metrics.interim)}`,
    `翻訳: ${average(state.metrics.translation)}`,
    `再接続: ${state.metrics.reconnects}`,
    `再送: ${state.metrics.resentSamples} samples`,
    `入力: RMS ${state.metrics.inputRms.toFixed(4)}, peak ${state.metrics.inputPeak.toFixed(4)}`,
    `送信: ${state.metrics.framesPerSecond} frames/s（正常値 10）`,
    `AudioContext: ${state.metrics.contextRate || "—"} Hz (${state.metrics.contextState})`,
    `トラック: ${formatTrackSettings(state.metrics.trackSettings)}`,
    `OpenAI: ${requests.length} requests/min, ${tokens.reduce((sum, item) => sum + item.tokens, 0)} input tokens/min`,
  ].join("\n");
  renderDiagnosticLog();
}

function updateAudioInfo(info) {
  Object.assign(state.metrics, info);
  diagnosticLog.add("マイク", "設定", {
    contextRate: info.contextRate,
    contextState: info.contextState,
    framesPerSecond: info.framesPerSecond,
    trackSettings: info.trackSettings,
  });
  updateDiagnostics();
  updateLiveDiagnostics();
}

function handleDeepgramMessage(message) {
  state.metrics.deepgramMessages += 1;
  const transcript = message.channel?.alternatives?.[0]?.transcript || "";
  if (message.type === "Results") {
    diagnosticLog.add("Deepgram", "Results", {
      final: Boolean(message.is_final),
      speechFinal: Boolean(message.speech_final),
      empty: !transcript,
      characters: transcript.length,
    });
  } else {
    diagnosticLog.add("Deepgram", message.type || "不明な応答");
  }
  if (transcript) {
    state.metrics.recognizedChars += transcript.length;
    state.metrics.lastRecognizedAt = performance.now();
    state.metrics.audibleSince = 0;
    state.metrics.noTranscriptWarned = false;
  }
  updateLiveDiagnostics();
}

function renderDiagnosticLog() {
  const element = $("#diagnosticLog");
  if (element) element.textContent = diagnosticLog.text();
}

function monitorAudio(details) {
  const now = performance.now();
  const audible = details.rms >= 0.01;
  if (audible) {
    state.metrics.audibleSince ||= now;
    const lastText = state.metrics.lastRecognizedAt || state.metrics.audibleSince;
    if (!state.metrics.noTranscriptWarned && now - lastText >= 10000) {
      state.metrics.noTranscriptWarned = true;
      showBanner(
        "音は届いていますが文字になっていません。話す言葉の設定（英語/日本語/自動）を確認してください",
      );
    }
  } else {
    state.metrics.audibleSince = 0;
  }
  if (details.maxGain && details.rms < 0.003) {
    state.metrics.lowSince ||= now;
    if (!state.metrics.lowWarned && now - state.metrics.lowSince >= 5000) {
      state.metrics.lowWarned = true;
      showBanner("マイクの音が小さすぎます。iPhone を口に近づけてください");
    }
  } else {
    state.metrics.lowSince = 0;
    state.metrics.lowWarned = false;
  }
}

function updateLiveDiagnostics() {
  const rms = Math.max(state.metrics.inputRms, 1e-8);
  const dbfs = Math.max(-96, 20 * Math.log10(rms));
  $("#liveDiag").textContent =
    `入力 ${dbfs.toFixed(1)} dBFS・送信 ${state.metrics.framesPerSecond} fps・`
    + `応答 ${state.metrics.deepgramMessages}・文字 ${state.metrics.recognizedChars}`;
}

function formatTrackSettings(settings = {}) {
  const rate = settings.sampleRate ? `${settings.sampleRate} Hz` : "rate不明";
  const channels = settings.channelCount ? `${settings.channelCount} ch` : "ch不明";
  return `${rate}, ${channels}, AGC ${settings.autoGainControl ?? "不明"}`;
}

function pcmWave(chunks) {
  const samples = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const buffer = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buffer);
  const text = (offset, value) => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples * 2, true);
  let offset = 44;
  for (const chunk of chunks) {
    for (const sample of chunk) {
      view.setInt16(offset, sample, true);
      offset += 2;
    }
  }
  return new Blob([buffer], { type: "audio/wav" });
}

async function runMicTest() {
  if (state.recording) {
    toast("録音中はマイクテストを開始できません");
    return;
  }
  const button = $("#btnMicTest");
  const status = $("#micTestStatus");
  const meter = $("#micTestLevel");
  const playback = $("#micTestPlayback");
  const chunks = [];
  let info = {};
  button.disabled = true;
  status.textContent = "録音しています… 5秒間話してください";
  const capture = new AudioCapture({
    source: "mic",
    deviceId: state.settings.mic,
    noiseSuppression: state.settings.noise,
    echoCancellation: state.settings.echo,
    autoGainControl: state.settings.agc,
    gainMode: state.settings.gainMode,
    gainDb: state.settings.gainDb,
    onFrame: (pcm) => chunks.push(new Int16Array(pcm)),
    onLevel: (rms, peak) => {
      meter.value = peak;
      info = { ...info, rms, peak };
    },
    onInfo: (value) => {
      info = { ...info, ...value };
    },
    onTrouble: (_, message) => {
      status.textContent = message;
    },
  });
  try {
    await capture.start();
    await new Promise((resolve) => window.setTimeout(resolve, 5000));
    await capture.stop();
    if (playback.src) {
      URL.revokeObjectURL(playback.src);
    }
    playback.src = URL.createObjectURL(pcmWave(chunks));
    playback.hidden = false;
    playback.onplay = () => {
      try {
        if (navigator.audioSession && "type" in navigator.audioSession) {
          navigator.audioSession.type = "playback";
        }
      } catch {
        // AudioSession未対応環境では通常のaudio要素へ任せる。
      }
    };
    const track = formatTrackSettings(info.trackSettings);
    status.textContent =
      `完了: peak ${(info.peak || 0).toFixed(4)}, RMS ${(info.rms || 0).toFixed(4)}, `
      + `Context ${info.contextRate || "不明"} Hz, ${track}`;
  } catch (error) {
    await capture.stop();
    status.textContent = error.message || "マイクテストを開始できませんでした";
  } finally {
    button.disabled = false;
  }
}

async function openHistory() {
  const sessions = await History.list().catch(() => []);
  $("#historyEmpty").hidden = Boolean(sessions.length);
  $("#historyList").innerHTML = sessions
    .map((session) => {
      const date = new Date(session.startedAt).toLocaleString("ja-JP");
      return `<li><button data-session="${session.id}">${date}（${session.segments.length}区間）</button></li>`;
    })
    .join("");
  $("#historyList")
    .querySelectorAll("[data-session]")
    .forEach((button) => {
      button.onclick = () => openViewer(button.dataset.session);
    });
  if (!$("#dlgHistory").open) $("#dlgHistory").showModal();
}

async function openViewer(id) {
  state.viewing = await History.get(id);
  $("#viewerTitle").textContent = new Date(
    state.viewing.startedAt,
  ).toLocaleString("ja-JP");
  $("#viewerBody").innerHTML = state.viewing.segments
    .map((segment) => {
      const sides = sidesOf(segment);
      return `<div class="row"><div class="cell">${escapeHtml(sides.ja)}</div>
      <div class="cell">${escapeHtml(sides.en)}</div></div>`;
    })
    .join("");
  $("#dlgViewer").showModal();
}

function copyText(text) {
  navigator.clipboard.writeText(text).then(() => toast("コピーしました"));
}

function exportViewing(format) {
  if (!state.viewing) return;
  const stamp = fileStamp(state.viewing.startedAt);
  if (format === "txt") {
    download(
      `conversation_${stamp}.txt`,
      toTxt(state.viewing),
      "text/plain;charset=utf-8",
    );
  } else {
    download(
      `conversation_${stamp}.csv`,
      toCsv(state.viewing),
      "text/csv;charset=utf-8",
    );
  }
}

function bindControls() {
  $("#btnStart").onclick = start;
  $("#btnSettings").onclick = () => openSettings();
  $("#btnHistory").onclick = openHistory;
  $("#btnLatest").onclick = scrollToBottom;
  $("#btnSwap").onclick = () => {
    state.settings.lang = state.settings.lang === "en" ? "ja" : "en";
    saveSettings();
    applySettings();
  };
  $$("[data-lang]").forEach((button) => {
    button.onclick = () => {
      state.settings.lang = button.dataset.lang;
      saveSettings();
      applySettings();
    };
  });
  $$("[data-source]").forEach((button) => {
    button.onclick = () => {
      state.settings.source = button.dataset.source;
      saveSettings();
      applySettings();
    };
  });
  $("#saveOpenAI").onclick = () => saveApiKey("openai");
  $("#saveDeepgram").onclick = () => saveApiKey("deepgram");
  $("#deleteOpenAI").onclick = () => deleteApiKey("openai");
  $("#deleteDeepgram").onclick = () => deleteApiKey("deepgram");
  for (const id of ["optOpenAI", "optDeepgram"]) {
    $(`#${id}`).onfocus = (event) => {
      if (!event.target.dataset.masked) return;
      event.target.value = "";
      delete event.target.dataset.masked;
    };
  }
  $("#optModel").onchange = (event) =>
    updateSetting("model", event.target.value);
  $("#optTheme").onchange = (event) =>
    updateSetting("theme", event.target.value);
  $("#optFont").oninput = (event) =>
    updateSetting("font", Number(event.target.value));
  $("#optSave").onchange = (event) =>
    updateSetting("save", event.target.checked);
  $("#optRaw").onchange = (event) =>
    updateSetting("showRaw", event.target.checked);
  $("#optNoise").onchange = (event) =>
    updateSetting("noise", event.target.checked);
  $("#optEcho").onchange = (event) =>
    updateSetting("echo", event.target.checked);
  $("#optAgc").onchange = (event) => updateSetting("agc", event.target.checked);
  $("#optGainMode").onchange = (event) =>
    updateSetting("gainMode", event.target.value);
  $("#optGainDb").oninput = (event) =>
    updateSetting("gainDb", Number(event.target.value));
  $("#optMic").onchange = (event) => updateSetting("mic", event.target.value);
  $("#btnMicTest").onclick = runMicTest;
  $("#copyDiagnosticLog").onclick = () => copyText(diagnosticLog.text());
  $("#saveGlossary").onclick = () => {
    state.settings.glossary = $("#glossary").value;
    saveSettings();
    toast("用語集を保存しました");
  };
  $$("[data-copy]").forEach((button) => {
    button.onclick = () =>
      copyText(textOf(state.segments, button.dataset.copy));
  });
  $$("[data-copy-view]").forEach((button) => {
    button.onclick = () =>
      state.viewing &&
      copyText(textOf(state.viewing.segments, button.dataset.copyView));
  });
  $$("[data-export]").forEach((button) => {
    button.onclick = () => exportViewing(button.dataset.export);
  });
  $$("[data-close]").forEach((button) => {
    button.onclick = () => button.closest("dialog").close();
  });
  $("[data-delete-view]").onclick = async () => {
    if (!state.viewing || !confirm("この会話を削除します。よろしいですか？"))
      return;
    await History.remove(state.viewing.id);
    $("#dlgViewer").close();
    await openHistory();
  };
  $("#deleteAll").onclick = async () => {
    if (!confirm("保存された会話をすべて削除します。よろしいですか？")) return;
    await History.clear();
    await openHistory();
  };
  for (const scroller of [$("#rows"), $("#paneJa"), $("#paneEn")]) {
    scroller.addEventListener("scroll", trackScroll);
  }
}

function updateSetting(name, value) {
  state.settings[name] = value;
  saveSettings();
  applySettings();
}

function init() {
  diagnosticLog.onChange = renderDiagnosticLog;
  bindControls();
  const keys = apiKeys();
  $("#optOpenAI").value = masked(keys.openai);
  $("#optDeepgram").value = masked(keys.deepgram);
  if (keys.openai) $("#optOpenAI").dataset.masked = "true";
  if (keys.deepgram) $("#optDeepgram").dataset.masked = "true";
  if (!AudioCapture.canShareAudio()) {
    $$('[data-source="pc"], [data-source="both"]').forEach((button) => {
      button.hidden = true;
    });
  }
  applySettings();
  syncViewportHeight();
  setStatus("待機中");
  document.addEventListener("keydown", (event) => {
    if (
      event.code !== "Space" ||
      event.target.closest("input, textarea, select, button, dialog")
    )
      return;
    event.preventDefault();
    start();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.recording) state.capture?.resume();
  });
  window.visualViewport?.addEventListener("resize", syncViewportHeight);
  window.visualViewport?.addEventListener("scroll", syncViewportHeight);
  window.addEventListener("resize", syncViewportHeight);
  window.addEventListener("beforeunload", (event) => {
    if (!state.recording) return;
    event.preventDefault();
    event.returnValue = "";
  });
  if ("serviceWorker" in navigator && window.isSecureContext) {
    // 新しい版が公開されたら、録音中でなければ 1 回だけ読み直して新しい画面にする
    // （以前の版はキャッシュ優先で、古い画面を出し続けていた）
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || reloaded || state.recording) return;
      reloaded = true;
      location.reload();
    });
    navigator.serviceWorker
      .register("./sw.js", { updateViaCache: "none" })
      .then((reg) => reg.update())
      .catch(() => {});
  }
}

function syncViewportHeight() {
  const height = window.visualViewport?.height || window.innerHeight;
  document.documentElement.style.setProperty("--visual-height", `${height}px`);
}

window.__alt = {
  state,
  get segs() {
    return new Map(state.segments.map((segment) => [segment.key, segment]));
  },
  injectForTest: (text, lang = "en", words = []) =>
    addSegment({ text, lang, start: 0, words }),
  resetQuotaForTest: () => translationQueue.resetQuotaBlock(),
  audibleWithoutTextForTest: () => {
    state.metrics.audibleSince = performance.now() - 10001;
    monitorAudio({ rms: 0.05, peak: 0.1, maxGain: false });
  },
};

init();
