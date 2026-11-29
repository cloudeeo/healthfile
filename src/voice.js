// Voice for Ask (M2): the question spoken into the phone, the answer read
// aloud, both through qvac serve's OpenAI-style audio endpoints:
//
//   POST /v1/audio/transcriptions  multipart: file (speech.wav, audio/wav), model, response_format=json -> { text }
//   POST /v1/audio/speech          JSON { model, input, voice, response_format: "wav" } -> audio/wav
//
// The browser records and sends a 16 kHz mono 16-bit WAV. Nothing audio is
// written to disk or logged; the API key is read from its file per request.

import { randomBytes } from 'node:crypto';

export const WAV_RATE = 16_000;
export const WAV_MAX_SECONDS = 30;
export const WAV_MAX_BYTES = 2 * WAV_RATE * WAV_MAX_SECONDS + 4096;
export const SPEAK_MAX_CHARS = 1200;

/**
 * The models for a language among those qvac serve has ready: speech
 * recognition is STT_MODEL when set, else TranscribePsy when served (one
 * model for it/fr/en), else whisper-<lang>; speech is tts-<lang>.
 */
export function voiceModels(config, served, lang) {
  const ready = new Set((served ?? []).filter((m) => m.state == null || m.state === 'ready' || m.state === 'loaded').map((m) => m.id));
  const sttWanted = config.qvac.sttModel ? [config.qvac.sttModel] : ['transcribepsy', config.qvac.stt[lang]];
  return {
    stt: sttWanted.find((id) => id && ready.has(id)) ?? null,
    tts: ready.has(config.qvac.tts[lang]) ? config.qvac.tts[lang] : null,
  };
}

/** A RIFF/WAVE buffer the recorder made: PCM, 16-bit, mono, 16 kHz, 0.3 to 30 s. */
export function checkWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return { ok: false, error: 'not a WAV file' };
  if (buf.length > WAV_MAX_BYTES) return { ok: false, error: `longer than ${WAV_MAX_SECONDS} s` };
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return { ok: false, error: 'not a WAV file' };
  let off = 12;
  let fmt = null;
  let bytes = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ' && off + 24 <= buf.length) fmt = { format: buf.readUInt16LE(off + 8), channels: buf.readUInt16LE(off + 10), rate: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) };
    if (id === 'data') {
      bytes = Math.min(size, buf.length - off - 8);
      break;
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || bytes == null) return { ok: false, error: 'not a WAV file' };
  if (fmt.format !== 1 || fmt.bits !== 16 || fmt.channels !== 1 || fmt.rate !== WAV_RATE) return { ok: false, error: 'expected 16 kHz mono 16-bit PCM' };
  const seconds = bytes / (2 * WAV_RATE);
  if (seconds < 0.3) return { ok: false, error: 'too short' };
  return { ok: true, seconds: Math.round(seconds * 10) / 10 };
}

/** Plain text for the speech model: no citation marks, no markup. */
export function forSpeech(text) {
  return String(text ?? '')
    .replace(/\[\d+\]/g, '')
    .replace(/[*_`#>]+/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SPEAK_MAX_CHARS);
}

async function auth(qvac, deps) {
  if (!qvac.keyFile) return {};
  const key = String(await deps.readFile(qvac.keyFile, 'utf8')).trim();
  return key ? { Authorization: `Bearer ${key}` } : {};
}

const endpoint = (qvac, path) => new URL(path, qvac.baseUrl.replace(/\/?$/, '/')).toString();

async function failure(res, what) {
  const body = (await res.text().catch(() => '')).slice(0, 2000);
  let detail = '';
  try {
    const j = JSON.parse(body);
    detail = j?.error?.message || j?.message || (typeof j?.error === 'string' ? j.error : '');
  } catch {
    detail = body.replace(/\s+/g, ' ').trim();
  }
  return `${what} failed (HTTP ${res.status})${detail ? `: ${String(detail).slice(0, 200)}` : ''}`;
}

/** @returns {Promise<{ ok: true, text, ms } | { ok: false, error }>} */
export async function transcribe({ config, deps, model, wav, signal }) {
  const boundary = `----healthfile${randomBytes(10).toString('hex')}`;
  const fields = { model, response_format: 'json' };
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n`), wav, Buffer.from(`\r\n--${boundary}--\r\n`));
  const t0 = deps.now();
  let res;
  try {
    res = await deps.fetch(endpoint(config.qvac, 'audio/transcriptions'), {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, Accept: 'application/json', ...(await auth(config.qvac, deps)) },
      body: Buffer.concat(parts),
      signal: signal ?? AbortSignal.timeout(60_000),
    });
  } catch (e) {
    return { ok: false, error: e?.cause?.code === 'ECONNREFUSED' ? 'qvac serve is not running' : 'qvac serve not reachable' };
  }
  if (res.status !== 200) return { ok: false, error: await failure(res, 'transcription') };
  const j = await res.json().catch(() => null);
  if (typeof j?.text !== 'string') return { ok: false, error: 'transcription gave no text' };
  return { ok: true, text: j.text.trim(), ms: deps.now() - t0 };
}

/** @returns {Promise<{ ok: true, audio: Buffer, ms } | { ok: false, error }>} */
export async function speak({ config, deps, model, lang, text, signal }) {
  const t0 = deps.now();
  let res;
  try {
    res = await deps.fetch(endpoint(config.qvac, 'audio/speech'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'audio/wav', ...(await auth(config.qvac, deps)) },
      body: JSON.stringify({ model, input: text, voice: lang, response_format: 'wav' }),
      signal: signal ?? AbortSignal.timeout(60_000),
    });
  } catch (e) {
    return { ok: false, error: e?.cause?.code === 'ECONNREFUSED' ? 'qvac serve is not running' : 'qvac serve not reachable' };
  }
  if (res.status !== 200) return { ok: false, error: await failure(res, 'speech') };
  return { ok: true, audio: Buffer.from(await res.arrayBuffer()), ms: deps.now() - t0 };
}
