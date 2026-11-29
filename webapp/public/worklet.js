// AudioWorklet: マイク音声（端末のサンプルレート）を 16kHz / モノラル / PCM16 に変換し、100ms ごとに送る。
// 折り返し雑音を防ぐため、間引く前に 2 段の 2 次ローパス（Butterworth, 7kHz）を通す。
class Biquad {
  constructor(rate, cutoff) {
    const w = (2 * Math.PI * cutoff) / rate,
      q = Math.SQRT1_2;
    const a = Math.sin(w) / (2 * q),
      c = Math.cos(w),
      a0 = 1 + a;
    this.b0 = (1 - c) / 2 / a0;
    this.b1 = (1 - c) / a0;
    this.b2 = this.b0;
    this.a1 = (-2 * c) / a0;
    this.a2 = (1 - a) / a0;
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }
  run(x) {
    const y =
      this.b0 * x +
      this.b1 * this.x1 +
      this.b2 * this.x2 -
      this.a1 * this.y1 -
      this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

class Pcm16kProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.inRate =
      (options.processorOptions && options.processorOptions.inputRate) ||
      sampleRate;
    this.ratio = this.inRate / 16000;
    this.filters =
      this.ratio > 1.01
        ? [new Biquad(this.inRate, 7000), new Biquad(this.inRate, 7000)]
        : [];
    this.pos = 0; // 次に取り出す入力位置（入力サンプル単位、小数）
    this.prev = 0; // 直前の入力サンプル（線形補間用）
    this.consumed = 0; // ここまでに読んだ入力サンプル数
    this.frame = new Int16Array(1600);
    this.fill = 0;
    this.sumSq = 0;
    this.peak = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) return true;
    const ch0 = input[0],
      ch1 = input.length > 1 ? input[1] : null,
      n = ch0.length;
    for (let i = 0; i < n; i++) {
      let x = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      for (const f of this.filters) x = f.run(x);
      const idx = this.consumed + i;
      // 入力サンプル idx-1（prev）と idx（x）の間にある出力位置をすべて取り出す
      while (this.pos <= idx) {
        const t = this.pos - (idx - 1);
        const v = t >= 0 ? this.prev + (x - this.prev) * t : x;
        this.push(v);
        this.pos += this.ratio;
      }
      this.prev = x;
    }
    this.consumed += n;
    return true;
  }
  push(v) {
    const s = Math.max(-1, Math.min(1, v));
    this.sumSq += s * s;
    const a = Math.abs(s);
    if (a > this.peak) this.peak = a;
    this.frame[this.fill++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    if (this.fill === this.frame.length) {
      const rms = Math.sqrt(this.sumSq / this.frame.length);
      this.port.postMessage({ pcm: this.frame, rms, peak: this.peak }, [
        this.frame.buffer,
      ]);
      this.frame = new Int16Array(1600);
      this.fill = 0;
      this.sumSq = 0;
      this.peak = 0;
    }
  }
}
registerProcessor("pcm16k", Pcm16kProcessor);
