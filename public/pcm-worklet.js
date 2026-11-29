// AudioWorklet processor for the microphone: forwards the raw mono float
// samples of every render quantum to the main thread, which resamples and
// packs them (public/audio.js). Nothing is processed here beyond a copy, so
// the audio thread stays idle. Served from the same origin, as the CSP
// requires.

class PcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel && channel.length) {
      // the input buffer is reused by the engine: send a copy
      this.port.postMessage(new Float32Array(channel));
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCaptureProcessor);
