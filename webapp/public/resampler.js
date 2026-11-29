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
