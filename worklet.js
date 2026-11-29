import { SpeechGainProcessor, StreamingResampler } from "./resampler.js";

// 端末レートの音声を 16 kHz / mono / PCM16 LE の100 msフレームへ変換する。
class Pcm16kProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.inputRate = options.processorOptions?.inputRate || sampleRate;
    this.resampler = new StreamingResampler(this.inputRate);
    this.gainProcessor = new SpeechGainProcessor({
      mode: options.processorOptions?.gainMode,
      gainDb: options.processorOptions?.gainDb,
    });
    this.frame = new Int16Array(1600);
    this.fill = 0;
    this.sumSquares = 0;
    this.peak = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels?.[0]) {
      return true;
    }
    const mono = new Float32Array(channels[0].length);
    for (let index = 0; index < mono.length; index += 1) {
      mono[index] = channels.length > 1
        ? (channels[0][index] + channels[1][index]) * 0.5
        : channels[0][index];
    }
    for (const sample of this.resampler.process(mono)) {
      this.push(this.gainProcessor.process(sample));
    }
    return true;
  }

  push(value) {
    const sample = Math.max(-1, Math.min(1, value));
    this.sumSquares += sample * sample;
    this.peak = Math.max(this.peak, Math.abs(sample));
    this.frame[this.fill] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    this.fill += 1;
    if (this.fill !== 1600) {
      return;
    }
    const stats = this.gainProcessor.takeStats();
    const rms = Math.sqrt(this.sumSquares / this.frame.length);
    this.port.postMessage({ pcm: this.frame, ...stats, rms, peak: this.peak }, [this.frame.buffer]);
    this.frame = new Int16Array(1600);
    this.fill = 0;
    this.sumSquares = 0;
    this.peak = 0;
  }
}

registerProcessor("pcm16k", Pcm16kProcessor);
