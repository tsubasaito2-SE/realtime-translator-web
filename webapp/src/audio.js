// マイク・共有音声を取得し、AudioWorklet で PCM16 へ変換する。
export class AudioCapture {
  constructor(options) {
    this.options = options;
    this.streams = [];
    this.context = null;
    this.node = null;
    this.watchdog = 0;
    this.lastFrameAt = 0;
    this.framesThisSecond = 0;
    this.silentSince = 0;
    this.silenceWarned = false;
  }

  static canShareAudio() {
    return Boolean(navigator.mediaDevices?.getDisplayMedia);
  }

  static async listInputs() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter(
      (device) => device.kind === "audioinput" && device.deviceId,
    );
  }

  async start() {
    // iPhone Safari のため、開始クリックから直接 AudioContext を作る。
    try {
      if (navigator.audioSession && "type" in navigator.audioSession) {
        navigator.audioSession.type = "play-and-record";
      }
    } catch {
      // 古いSafariではAudio Sessionの変更が拒否されることがある。
    }
    this.context = new AudioContext({ latencyHint: "interactive" });
    await this.context.resume();
    this.context.addEventListener("statechange", () => {
      this.options.onInfo?.({ contextState: this.context?.state });
      if (this.context?.state === "interrupted") {
        this.options.onTrouble?.(
          "warn",
          "iPhoneの音声入力が中断されました。画面を開いたまま再開してください",
        );
      }
    });
    if (this.options.source === "mic" || this.options.source === "both") {
      this.streams.push(await this.openMicrophone());
    }
    if (this.options.source === "pc" || this.options.source === "both") {
      this.streams.push(await this.openSharedAudio());
    }

    await this.context.audioWorklet.addModule("./worklet.js");
    this.node = new AudioWorkletNode(this.context, "pcm16k", {
      processorOptions: { inputRate: this.context.sampleRate },
    });
    this.node.port.onmessage = (event) => {
      this.lastFrameAt = performance.now();
      this.framesThisSecond += 1;
      this.options.onFrame(event.data.pcm);
      this.options.onLevel?.(event.data.rms, event.data.peak);
      this.watchSilence(event.data.rms);
    };

    const mute = this.context.createGain();
    mute.gain.value = 0;
    this.node.connect(mute);
    mute.connect(this.context.destination);
    for (const stream of this.streams) this.connectStream(stream);

    const trackSettings =
      this.streams[0]?.getAudioTracks()[0]?.getSettings?.() || {};
    this.options.onInfo?.({
      contextRate: this.context.sampleRate,
      contextState: this.context.state,
      trackSettings,
    });

    this.lastFrameAt = performance.now();
    this.watchdog = window.setInterval(() => {
      if (performance.now() - this.lastFrameAt <= 2500) return;
      this.options.onTrouble?.(
        "warn",
        "音声が届いていません。画面ロックや入力機器を確認してください",
      );
      this.lastFrameAt = performance.now();
    }, 1000);
    this.frameTimer = window.setInterval(() => {
      this.options.onInfo?.({ framesPerSecond: this.framesThisSecond });
      this.framesThisSecond = 0;
    }, 1000);
    return this.streams;
  }

  watchSilence(rms) {
    const now = performance.now();
    if (rms >= 0.003) {
      this.silentSince = 0;
      this.silenceWarned = false;
      return;
    }
    this.silentSince ||= now;
    if (!this.silenceWarned && now - this.silentSince >= 5000) {
      this.silenceWarned = true;
      this.options.onTrouble?.(
        "warn",
        "マイク音量がほぼ無音です。マイク設定と話す言葉を確認してください",
      );
    }
  }

  async openMicrophone() {
    const audio = {
      channelCount: { ideal: 1 },
      sampleRate: { ideal: 48000 },
      noiseSuppression: this.options.noiseSuppression,
      echoCancellation: this.options.echoCancellation,
      autoGainControl: this.options.autoGainControl,
    };
    if (this.options.deviceId)
      audio.deviceId = { exact: this.options.deviceId };
    try {
      return await navigator.mediaDevices.getUserMedia({ audio });
    } catch (error) {
      const missing =
        error.name === "OverconstrainedError" || error.name === "NotFoundError";
      if (!this.options.deviceId || !missing) throw error;
      delete audio.deviceId;
      this.options.onTrouble?.(
        "warn",
        "選択したマイクがないため、既定のマイクを使います",
      );
      return navigator.mediaDevices.getUserMedia({ audio });
    }
  }

  async openSharedAudio() {
    if (/Firefox/i.test(navigator.userAgent)) {
      throw new Error("PCの音はChromeまたはEdgeで利用してください。");
    }
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: true,
    });
    if (stream.getAudioTracks().length) return stream;
    stream.getTracks().forEach((track) => track.stop());
    throw new Error(
      "タブまたは画面を選び、「音声を共有」を有効にしてください。",
    );
  }

  connectStream(stream) {
    let source;
    try {
      source = this.context.createMediaStreamSource(stream);
    } catch (error) {
      const rate = stream.getAudioTracks()[0]?.getSettings?.().sampleRate;
      this.options.onTrouble?.(
        "error",
        `音声入力を接続できませんでした（${rate || "不明"} Hz）`,
      );
      throw error;
    }
    source.connect(this.node);
    for (const track of stream.getAudioTracks()) {
      track.addEventListener("ended", () =>
        this.options.onTrouble?.("error", "音声入力が終了しました"),
      );
    }
  }

  async resume() {
    if (["suspended", "interrupted"].includes(this.context?.state)) {
      await this.context.resume();
    }
  }

  async stop() {
    clearInterval(this.watchdog);
    clearInterval(this.frameTimer);
    try {
      this.node?.port.close();
      this.node?.disconnect();
    } catch {
      // 既に閉じている。
    }
    this.streams
      .flatMap((stream) => stream.getTracks())
      .forEach((track) => track.stop());
    await this.context?.close().catch(() => {});
    this.streams = [];
    this.context = null;
    this.node = null;
  }
}
