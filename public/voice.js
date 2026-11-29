// Voice for Ask: the microphone recorder (getUserMedia + AudioContext + an
// AudioWorklet, ScriptProcessorNode as the fallback) that makes a 16 kHz mono
// 16-bit WAV, and a player that reads an answer sentence by sentence through
// /api/voice/speak, the next sentence fetched while the current one plays.

import { resample, packPcm16, encodeWav, concatFloat32, rms, splitSentences, TARGET_RATE } from './audio.js';

const AC = globalThis.AudioContext || globalThis.webkitAudioContext;

/** The microphone needs a secure page (https or localhost) and Web Audio. */
export function micSupported() {
  return typeof AC === 'function' && globalThis.isSecureContext !== false && !!navigator.mediaDevices?.getUserMedia;
}

export class Recorder {
  constructor({ onLevel, maxSeconds = 30, onMax } = {}) {
    this.onLevel = onLevel;
    this.maxSeconds = maxSeconds;
    this.onMax = onMax;
    this.active = false;
  }

  async start() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    const ctx = new AC();
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    const source = ctx.createMediaStreamSource(stream);
    const sink = ctx.createGain();
    sink.gain.value = 0; // the capture node must reach the destination to run; silent
    sink.connect(ctx.destination);
    this.chunks = [];
    let node;
    try {
      if (!ctx.audioWorklet) throw new Error('no worklet');
      await ctx.audioWorklet.addModule('pcm-worklet.js');
      node = new AudioWorkletNode(ctx, 'pcm-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
      node.port.onmessage = (ev) => this.push(ev.data);
    } catch {
      node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = (ev) => this.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
    }
    source.connect(node);
    node.connect(sink);
    Object.assign(this, { stream, ctx, source, node, sink, startedAt: performance.now(), active: true });
    this.cap = setTimeout(() => this.active && this.onMax?.(), this.maxSeconds * 1000);
  }

  push(block) {
    if (!this.active) return;
    this.chunks.push(block);
    this.onLevel?.(Math.min(1, rms(block) * 4), (performance.now() - this.startedAt) / 1000);
  }

  /** Stop and return { wav: Uint8Array, seconds }. */
  stop() {
    if (!this.active) return null;
    this.active = false;
    clearTimeout(this.cap);
    const rate = this.ctx.sampleRate;
    const seconds = (performance.now() - this.startedAt) / 1000;
    const pcm = packPcm16(resample(concatFloat32(this.chunks), rate, TARGET_RATE));
    this.teardown();
    return { wav: encodeWav(pcm, TARGET_RATE), seconds };
  }

  cancel() {
    this.active = false;
    clearTimeout(this.cap);
    this.teardown();
  }

  teardown() {
    try {
      this.node?.disconnect();
      this.source?.disconnect();
      this.sink?.disconnect();
    } catch {
      /* already gone */
    }
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.ctx?.close().catch(() => {});
    this.chunks = [];
  }
}

/** Reads a text aloud, one sentence per request, the next fetched while one plays. */
export class Reader {
  constructor({ fetchAudio, onState }) {
    this.fetchAudio = fetchAudio;
    this.onState = onState;
    this.run = 0;
  }

  /** Create or resume the audio context inside the tap that asked for it (autoplay rules). */
  unlock() {
    if (!this.ctx) this.ctx = new AC();
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
  }

  async read(text) {
    this.stop();
    this.unlock();
    const run = ++this.run;
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    const { sentences } = splitSentences(text, { final: true });
    this.onState?.('loading');
    const load = (s) =>
      this.fetchAudio(s, ctrl.signal)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((b) => this.ctx.decodeAudioData(b));
    try {
      let next = sentences.length ? load(sentences[0]) : null;
      for (let i = 0; i < sentences.length; i++) {
        const buffer = await next;
        if (run !== this.run) return;
        next = i + 1 < sentences.length ? load(sentences[i + 1]) : null;
        next?.catch(() => {});
        this.onState?.('playing');
        await new Promise((resolve) => {
          const src = this.ctx.createBufferSource();
          src.buffer = buffer;
          src.connect(this.ctx.destination);
          src.onended = resolve;
          this.source = src;
          src.start();
        });
        if (run !== this.run) return;
      }
      this.onState?.('idle');
    } catch (e) {
      if (run === this.run) this.onState?.('error', e.message);
    }
  }

  stop() {
    this.run++;
    this.ctrl?.abort();
    try {
      if (this.source) this.source.onended = null;
      this.source?.stop();
    } catch {
      /* not started */
    }
    this.source = null;
    this.onState?.('idle');
  }
}
