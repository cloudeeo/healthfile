// Voice for Ask: model choice, the WAV check, the text read aloud, and the
// two routes in mock mode.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { voiceModels, checkWav, forSpeech } from '../src/voice.js';
import { encodeWav, splitSentences } from '../public/audio.js';
import { loadConfig } from '../src/config.js';
import { startServer } from '../src/server.js';

const wavOf = (seconds, rate = 16000) => Buffer.from(encodeWav(new Int16Array(Math.round(seconds * rate)), rate));

test('models: STT_MODEL, then TranscribePsy, then whisper-<lang>; tts-<lang> for speech', () => {
  const served = (ids) => ids.map((id) => ({ id, state: 'ready' }));
  const config = loadConfig({});
  assert.deepEqual(voiceModels(config, served(['whisper-it', 'tts-it']), 'it'), { stt: 'whisper-it', tts: 'tts-it' });
  assert.deepEqual(voiceModels(config, served(['transcribepsy', 'whisper-fr', 'tts-it']), 'fr'), { stt: 'transcribepsy', tts: null });
  assert.deepEqual(voiceModels(loadConfig({ STT_MODEL: 'parakeet' }), served(['parakeet', 'whisper-it']), 'it').stt, 'parakeet');
  assert.deepEqual(voiceModels(loadConfig({ STT_MODEL: 'parakeet' }), served(['whisper-it']), 'it').stt, null);
  assert.deepEqual(voiceModels(config, [{ id: 'whisper-it', state: 'loading' }], 'it').stt, null);
});

test('the recording: 16 kHz mono 16-bit, between 0.3 and 30 s', () => {
  assert.equal(checkWav(wavOf(2)).ok, true);
  assert.equal(checkWav(wavOf(2)).seconds, 2);
  assert.equal(checkWav(wavOf(0.1)).ok, false);
  assert.equal(checkWav(wavOf(2, 44100)).ok, false);
  assert.equal(checkWav(Buffer.from('not audio at all, really not')).ok, false);
});

test('what is read aloud: no citation marks, and sentences split for reading', () => {
  assert.equal(forSpeech('LDL 145 mg/dL il 1 settembre 2026 [1]. Prima 147 [2][3].'), 'LDL 145 mg/dL il 1 settembre 2026. Prima 147.');
  const { sentences } = splitSentences('L’ultimo TSH è 3,0 mU/L. Era 3.2 nel 2024.', { final: true });
  assert.deepEqual(sentences, ['L’ultimo TSH è 3,0 mU/L.', 'Era 3.2 nel 2024.']);
});

let srv;
let base;
let dir;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'healthfile-voice-'));
  srv = await startServer({ MOCK: '1', PORT: '0', DATA_DIR: dir, MOCK_READER_MS: '5' }, { log: () => {} });
  base = `http://127.0.0.1:${srv.port}`;
});
after(async () => {
  await srv.close();
  await rm(dir, { recursive: true, force: true });
});

test('API: status lists the voice models, transcribe and speak answer', async () => {
  const st = await (await fetch(`${base}/api/status`)).json();
  assert.deepEqual(st.voice.it, { stt: 'whisper-it', tts: 'tts-it' });
  const tr = await fetch(`${base}/api/voice/transcribe?lang=it`, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wavOf(1.5) });
  assert.equal(tr.status, 200);
  const j = await tr.json();
  assert.match(j.text, /TSH/);
  assert.equal(j.model, 'whisper-it');
  assert.equal((await fetch(`${base}/api/voice/transcribe?lang=it`, { method: 'POST', body: Buffer.from('nope') })).status, 400);
  const sp = await fetch(`${base}/api/voice/speak`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'TSH 3,0 [1].', lang: 'it' }) });
  assert.equal(sp.status, 200);
  assert.equal(sp.headers.get('content-type'), 'audio/wav');
  assert.equal(Buffer.from(await sp.arrayBuffer()).toString('latin1', 0, 4), 'RIFF');
  assert.equal((await fetch(`${base}/api/voice/speak`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: ' [1] ' }) })).status, 400);
  // the answer says which language it is in, for reading it aloud
  const ask = await (await fetch(`${base}/api/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'What is the latest TSH?', lang: 'it' }) })).json();
  assert.equal(ask.lang, 'en');
});
