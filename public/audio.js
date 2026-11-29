// Pure audio helpers (from qvac-dashboard) shared by the browser and the node tests:
// resampling to 16 kHz, 16-bit packing, the WAV container, and the sentence
// splitter that feeds the speaker while a reply streams. No DOM, no Web
// Audio objects here, so `node --test` can import this file as it is.

export const TARGET_RATE = 16_000;

/**
 * Resample mono float samples from `fromRate` to `toRate`. Downsampling
 * averages the input samples that fall into each output slot (a box filter,
 * enough anti-aliasing for speech going to Whisper); upsampling and equal
 * rates interpolate linearly.
 */
export function resample(input, fromRate, toRate) {
  if (!(input instanceof Float32Array)) input = Float32Array.from(input);
  if (fromRate === toRate || !input.length) return input;
  const ratio = fromRate / toRate;
  const outLen = Math.max(0, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  if (ratio > 1) {
    for (let i = 0; i < outLen; i++) {
      const start = i * ratio;
      const end = Math.min(input.length, start + ratio);
      let sum = 0;
      let n = 0;
      for (let j = Math.floor(start); j < end; j++) {
        sum += input[j];
        n++;
      }
      out[i] = n ? sum / n : 0;
    }
    return out;
  }
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const j = Math.floor(pos);
    const frac = pos - j;
    const a = input[j];
    const b = j + 1 < input.length ? input[j + 1] : a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** Float samples in [-1, 1] -> signed 16-bit little-endian PCM (clipped). */
export function packPcm16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

/** The 44-byte canonical header for 16-bit PCM mono. */
export function wavHeader(dataBytes, sampleRate, channels = 1) {
  const h = new ArrayBuffer(44);
  const v = new DataView(h);
  const str = (off, s) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  const blockAlign = channels * 2;
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataBytes, true);
  return new Uint8Array(h);
}

/** Int16 PCM -> a complete WAV file as a Uint8Array. */
export function encodeWav(pcm16, sampleRate) {
  const data = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  // samples must be little-endian on the wire whatever the host order
  const le = new Uint8Array(data.length);
  const v = new DataView(le.buffer);
  for (let i = 0; i < pcm16.length; i++) v.setInt16(i * 2, pcm16[i], true);
  const header = wavHeader(le.length, sampleRate);
  const out = new Uint8Array(header.length + le.length);
  out.set(header, 0);
  out.set(le, header.length);
  return out;
}

/** Join Float32Array chunks into one array. */
export function concatFloat32(chunks) {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Float32Array(n);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/** Root mean square of a block, in [0, 1]; what the level meter shows. */
export function rms(samples) {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

/**
 * Sentence splitter for read-aloud while a reply is still streaming.
 * Returns the complete sentences found in `text`, the unfinished tail and
 * `consumed`, the number of characters of `text` the sentences cover (the
 * caller feeds `text.slice(consumed)` next time). A sentence ends at `.`,
 * `!`, `?`, `…` (with optional closing quotes or brackets) followed by
 * whitespace, or at a paragraph break. Fenced code is never spoken: closed
 * fences are blanked out, and text after an unclosed fence stays in the
 * tail until the fence closes. With `final` set, the tail becomes the last
 * sentence.
 */
export function splitSentences(text, { final = false, minChars = 2 } = {}) {
  const src = String(text ?? '');
  // blank closed fences with spaces of the same length so indexes still map to `src`
  let s = src.replace(/```[^\n]*\n[\s\S]*?```/g, (m) => ' '.repeat(m.length));
  const open = s.indexOf('```');
  if (open >= 0) s = s.slice(0, open);
  const sentences = [];
  const re = /[.!?…]+["'”’)\]]*(?:\s+|$)|\n{2,}/g;
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    const end = m.index + m[0].length;
    const before = s.slice(last, m.index + 1);
    const after = s.slice(end);
    // "3.5" is a number, "1. " at the start of a line is a list marker
    if (/\d[.]$/.test(before) && /^\d/.test(after) && !/\s/.test(m[0])) continue;
    if (/^\s*(?:\d{1,3}|[a-z])[.)]$/i.test(before) && !/\n{2,}/.test(m[0])) continue;
    // a sentence end at the very end of the text with nothing after it may still grow ("3." then "5")
    if (end === s.length && !final && !/\s$/.test(m[0])) break;
    const piece = s.slice(last, end).replace(/\s+/g, ' ').trim();
    if (piece.length >= minChars) sentences.push(piece);
    last = end;
  }
  if (final) {
    const rest = s.slice(last).replace(/\s+/g, ' ').trim();
    if (rest.length >= minChars) sentences.push(rest);
    last = src.length;
  }
  return { sentences, tail: src.slice(last), consumed: last };
}

/** Elapsed seconds as `0:07` for the recording indicator. */
export function fmtClock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
