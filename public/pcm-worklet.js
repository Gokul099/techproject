class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetSampleRate = 16000;
    this.chunkSize = 1024; // ~64ms at 16kHz for low-latency streaming
    this.buffer = new Int16Array(this.chunkSize);
    this.offset = 0;
    this.resampleIndex = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }

    const channelData = input[0];
    const sourceRate = sampleRate; // Global AudioWorkletGlobalScope.sampleRate

    if (sourceRate === this.targetSampleRate) {
      for (let i = 0; i < channelData.length; i++) {
        this.pushSample(channelData[i]);
      }
    } else {
      const ratio = sourceRate / this.targetSampleRate;
      while (this.resampleIndex < channelData.length) {
        const idx = Math.floor(this.resampleIndex);
        const frac = this.resampleIndex - idx;
        const s0 = channelData[idx];
        const s1 = idx + 1 < channelData.length ? channelData[idx + 1] : s0;
        const interpolated = s0 + (s1 - s0) * frac;
        this.pushSample(interpolated);
        this.resampleIndex += ratio;
      }
      this.resampleIndex -= channelData.length;
    }

    return true;
  }

  pushSample(floatSample) {
    const clamped = Math.max(-1, Math.min(1, floatSample));
    const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    this.buffer[this.offset++] = int16;

    if (this.offset >= this.chunkSize) {
      let sumSquares = 0;
      for (let i = 0; i < this.chunkSize; i++) {
        const norm = this.buffer[i] / 32768;
        sumSquares += norm * norm;
      }
      const rms = Math.min(1, Math.sqrt(sumSquares / this.chunkSize));
      const outBuffer = this.buffer.slice().buffer;
      this.port.postMessage({ pcm: outBuffer, rms }, [outBuffer]);
      this.offset = 0;
    }
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
