// Voice for Ask: model choice, the WAV check, the text read aloud, and the
// two routes in mock mode.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { voiceModels, checkWav } from '../src/voice.js';
import { speakable, numberWords } from '../src/speech.js';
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
  // what Supertonic reads well: words, not digits, units and dates
  assert.equal(speakable('LDL 145 mg/dL il 2026-09-01 [1]. Prima 147 [2][3].', 'it'), 'LDL centoquarantacinque milligrammi per decilitro il primo settembre duemilaventisei. Prima centoquarantasette.');
  assert.equal(speakable('15,7 g/dL il 03.09.2024 [1](#/doc/x)', 'it'), 'quindici virgola sette grammi per decilitro il tre settembre duemilaventiquattro');
  assert.equal(speakable('97 µg/dL, 130/83 mmHg, 5,8%', 'it'), 'novantasette microgrammi per decilitro, centotrenta su ottantatré millimetri di mercurio, cinque virgola otto per cento');
  assert.equal(speakable('TSH 3,2 mU/L le 01.11.2025', 'fr'), 'TSH trois virgule deux milli-unités par litre le premier novembre deux mille vingt-cinq');
  assert.equal(speakable('HbA1c 5.6% (range 4.0 - 5.6)', 'en'), 'HbA1c five point six percent (range four point zero to five point six)');
  assert.deepEqual([21, 23, 28, 180, 2788].map((n) => numberWords(n, 'it')), ['ventuno', 'ventitré', 'ventotto', 'centottanta', 'duemilasettecentottantotto']);
  assert.deepEqual([21, 71, 80, 81, 91].map((n) => numberWords(n, 'fr')), ['vingt-et-un', 'soixante-et-onze', 'quatre-vingts', 'quatre-vingt-un', 'quatre-vingt-onze']);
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
