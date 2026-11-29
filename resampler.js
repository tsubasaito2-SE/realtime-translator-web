// AudioWorklet とテストで共有する 16 kHz ストリーミング変換器。
class Biquad {
  constructor(rate, cutoff) {
    const angle = (2 * Math.PI * cutoff) / rate;
    const alpha = Math.sin(angle) / (2 * Math.SQRT1_2);
    const cosine = Math.cos(angle);
    const a0 = 1 + alpha;
    this.b0 = (1 - cosine) / 2 / a0;
    this.b1 = (1 - cosine) / a0;
    this.b2 = this.b0;
    this.a1 = (-2 * cosine) / a0;
    this.a2 = (1 - alpha) / a0;
    this.x1 = 0;
    this.x2 = 0;
    this.y1 = 0;
    this.y2 = 0;
  }

  process(value) {
    const output = this.b0 * value + this.b1 * this.x1 + this.b2 * this.x2
      - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = value;
    this.y2 = this.y1;
    this.y1 = output;
    return output;
  }
}

export class StreamingResampler {
  constructor(inputRate, outputRate = 16000) {
    this.inputRate = inputRate;
    this.outputRate = outputRate;
    this.step = inputRate / outputRate;
    this.position = 0;
    this.inputIndex = 0;
    this.previous = 0;
    this.started = false;
    this.filters = this.step > 1.01
      ? [new Biquad(inputRate, 7000), new Biquad(inputRate, 7000)]
      : [];
  }

  process(samples) {
    const output = [];
    for (let index = 0; index < samples.length; index += 1) {
      let current = samples[index];
      for (const filter of this.filters) {
        current = filter.process(current);
      }
      if (!this.started) {
        this.previous = current;
        this.started = true;
      }
      const absolute = this.inputIndex + index;
      while (this.position <= absolute) {
        const fraction = Math.max(0, this.position - (absolute - 1));
        output.push(this.previous + (current - this.previous) * fraction);
        this.position += this.step;
      }
      this.previous = current;
    }
    this.inputIndex += samples.length;
    return output;
  }
}

export class SpeechGainProcessor {
  constructor(options = {}) {
    this.mode = options.mode || "auto";
    this.manualGain = 10 ** ((options.gainDb || 0) / 20);
    this.maxGain = 10 ** (30 / 20);
    // 音節内のピーク追従を考慮し、長時間RMSが約-20 dBFSになる値。
    this.targetRms = 10 ** (-16.5 / 20);
    this.gateThreshold = 10 ** (-58 / 20);
    this.envelope = 0;
    this.gain = this.mode === "auto" ? 1 : this.manualGain;
    this.rawSquares = 0;
    this.outputSquares = 0;
    this.peak = 0;
    this.count = 0;
  }

  process(value) {
    const square = value * value;
    const envelopeRate = square > this.envelope ? 0.003 : 0.00015;
    this.envelope += (square - this.envelope) * envelopeRate;
    const rms = Math.sqrt(Math.max(0, this.envelope));
    const gated = rms < this.gateThreshold;
    let wanted = this.manualGain;
    if (this.mode === "auto") {
      wanted = gated
        ? (rms > 1e-7 ? this.maxGain : 1)
        : Math.min(this.maxGain, this.targetRms / Math.max(rms, 1e-6));
    }
    const gainRate = wanted < this.gain ? 0.0025 : 0.00025;
    this.gain += (wanted - this.gain) * gainRate;
    const amplified = gated ? 0 : value * this.gain;
    const output = this.limit(amplified);
    this.rawSquares += square;
    this.outputSquares += output * output;
    this.peak = Math.max(this.peak, Math.abs(output));
    this.count += 1;
    return output;
  }

  limit(value) {
    const magnitude = Math.abs(value);
    if (magnitude <= 0.8) {
      return value;
    }
    const limited = 0.8 + 0.2 * Math.tanh((magnitude - 0.8) / 0.2);
    return Math.sign(value) * Math.min(1, limited);
  }

  takeStats() {
    const divisor = Math.max(1, this.count);
    const stats = {
      rawRms: Math.sqrt(this.rawSquares / divisor),
      rms: Math.sqrt(this.outputSquares / divisor),
      peak: this.peak,
      gainDb: 20 * Math.log10(Math.max(this.gain, 1e-6)),
      maxGain: this.mode === "auto" && this.gain >= this.maxGain * 0.95,
    };
    this.rawSquares = 0;
    this.outputSquares = 0;
    this.peak = 0;
    this.count = 0;
    return stats;
  }
}
