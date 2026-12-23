'use strict';
/* Server-side TTS for JC — all free, never paid.
 * Provider order (auto-shift when one runs out / fails):
 *   1. Google Cloud TTS (male bn-IN, best)  — only while this month's chars stay under a safe cap, so Google never bills
 *   2. Sarvam AI (male Bengali)              — SARVAM_KEY
 *   3. Deepgram Aura                         — DEEPGRAM_KEY
 *   4. Microsoft Edge Neural (male, no key)
 *   5. Google Translate TTS (female, no key, unlimited) — last resort so voice never stops
 * Keys come from env vars (set on Render); never sent to the phone. In-memory LRU cache. */
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let edge = null; try { edge = require('./edge-tts'); } catch {}

const env = (k) => (process.env[k] || '').trim();
function fileKey(name) { try { return fs.readFileSync(path.join(__dirname, name), 'utf8').trim(); } catch { return ''; } }
const googleKey = () => env('GOOGLE_TTS_KEY') || fileKey('tts_key.txt');
const sarvamKey = () => env('SARVAM_KEY') || fileKey('sarvam_key.txt');
const deepgramKey = () => env('DEEPGRAM_KEY') || fileKey('deepgram_key.txt');
const geminiKey = () => env('GEMINI_KEY');

/* ---- Google monthly character meter: keep usage safely under the 1,000,000 free Chirp3/WaveNet chars ---- */
const GOOGLE_FREE_CAP = parseInt(env('GOOGLE_TTS_CAP') || '900000', 10); // stop well before the paid tier
const METER_FILE = path.join(__dirname, 'tts_meter.json');
function loadMeter() {
  try { const m = JSON.parse(fs.readFileSync(METER_FILE, 'utf8')); if (m && m.month === curMonth()) return m; } catch {}
  return { month: curMonth(), google: 0 };
}
function saveMeter(m) { try { fs.writeFileSync(METER_FILE, JSON.stringify(m)); } catch {} }
function curMonth() { const d = new Date(); return d.getUTCFullYear() + '-' + (d.getUTCMonth() + 1); }
let meter = loadMeter();
function googleRoom(n) { if (meter.month !== curMonth()) meter = { month: curMonth(), google: 0 }; return meter.google + n <= GOOGLE_FREE_CAP; }
function googleUsed(n) { meter.google += n; saveMeter(meter); }

const cache = new Map();
const MAX = 400;
function cacheGet(k) { const v = cache.get(k); if (v) { cache.delete(k); cache.set(k, v); } return v; }
function cacheSet(k, v) { cache.set(k, v); if (cache.size > MAX) cache.delete(cache.keys().next().value); }

function post(url, body, headers) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const u = new URL(url);
    const req = https.request({ method: 'POST', hostname: u.hostname, path: u.pathname + u.search,
      headers: { 'content-length': data.length, ...(headers || {}) } }, (r) => {
      const ch = []; r.on('data', (d) => ch.push(d));
      r.on('end', () => { const s = Buffer.concat(ch); if (r.statusCode !== 200) return reject(new Error('http ' + r.statusCode + ' ' + s.toString('utf8').slice(0, 120))); resolve(s); });
    });
    req.on('error', reject); req.write(data); req.end();
  });
}

/* ---- providers ---- */
async function googleTTS(text, voice) {
  const key = googleKey(); if (!key) throw new Error('no key');
  if (!googleRoom(text.length)) throw new Error('monthly free cap reached');
  const name = voice && /^bn-IN/.test(voice) ? voice : 'bn-IN-Chirp3-HD-Enceladus';
  const out = await post('https://texttospeech.googleapis.com/v1/text:synthesize?key=' + encodeURIComponent(key),
    { input: { text }, voice: { languageCode: 'bn-IN', name }, audioConfig: { audioEncoding: 'MP3' } },
    { 'content-type': 'application/json' });
  const j = JSON.parse(out.toString('utf8')); if (!j.audioContent) throw new Error('no audio');
  googleUsed(text.length);
  return Buffer.from(j.audioContent, 'base64');
}
async function sarvamTTS(text) {
  const key = sarvamKey(); if (!key) throw new Error('no key');
  const base = { text, language_code: 'bn-IN', target_language_code: 'bn-IN', model: env('SARVAM_MODEL') || 'bulbul:v3',
    speaker: env('SARVAM_SPEAKER') || 'shubh', pace: parseFloat(env('SARVAM_PACE') || '0.95'), enable_preprocessing: true };
  const H = { 'content-type': 'application/json', 'api-subscription-key': key };
  let out, type = 'audio/mpeg';
  try { out = await post('https://api.sarvam.ai/text-to-speech', { ...base, output_audio_codec: 'mp3' }, H); }
  catch (e) {
    if (!/http (400|422)/.test(e.message)) throw e;
    try { out = await post('https://api.sarvam.ai/text-to-speech', base, H); type = 'audio/wav'; } // plain default (wav)
    catch (e2) { throw new Error('sarvam ' + String(e2.message).slice(0, 110)); }
  }
  const j = JSON.parse(out.toString('utf8')); const b64 = j.audios && j.audios[0]; if (!b64) throw new Error('no audio');
  return { buf: Buffer.from(b64, 'base64'), type };
}
async function deepgramTTS(text) {
  const key = deepgramKey(); if (!key) throw new Error('no key');
  // Deepgram Aura is English-first; used only as a backup voice.
  return await post('https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=mp3',
    { text }, { 'content-type': 'application/json', Authorization: 'Token ' + key });
}
function gtransTTS(text) {
  return new Promise((resolve, reject) => {
    const q = encodeURIComponent(text.slice(0, 190));
    https.get('https://translate.google.com/translate_tts?ie=UTF-8&tl=bn&client=tw-ob&q=' + q,
      { headers: { 'User-Agent': 'Mozilla/5.0' } }, (r) => {
        if (r.statusCode !== 200) { r.resume(); return reject(new Error('gtrans ' + r.statusCode)); }
        const ch = []; r.on('data', (d) => ch.push(d)); r.on('end', () => resolve(Buffer.concat(ch)));
      }).on('error', reject);
  });
}

const DEFAULT_VOICE = 'bn-IN-Chirp3-HD-Enceladus';

async function getAudio(text, voice) {
  text = String(text || '').trim().slice(0, 500);
  if (!text) throw new Error('empty');
  const ck = crypto.createHash('sha1').update((voice || '') + '|' + text).digest('hex');
  const hit = cacheGet(ck); if (hit) return hit;
  const errs = [];
  const chain = [
    ['google', () => googleTTS(text, voice)],
    ['sarvam', async () => (await sarvamTTS(text)).buf],
    ['deepgram', () => deepgramTTS(text)],
    ['edge', () => edge && edge.synthesize(text, { voice: 'bn-BD-PradeepNeural', rate: '-8%' })],
    ['gtrans', () => gtransTTS(text)],
  ];
  for (const [name, fn] of chain) {
    try { const buf = await fn(); if (buf && buf.length) { cacheSet(ck, buf); return buf; } }
    catch (e) { errs.push(name + ':' + (e.message || 'err')); }
  }
  throw new Error('all tts failed: ' + errs.join('; '));
}

/* ---- Gemini TTS (style prompt). Returns 24 kHz mono PCM -> wrapped as WAV ---- */
function wav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
async function geminiTTS(text) {
  const key = geminiKey(); if (!key) throw new Error('no key');
  const voice = env('GEMINI_VOICE') || 'Charon';
  const style = env('GEMINI_STYLE') || 'Read this in natural Bangladeshi Bangla, like a calm friendly young man talking to a friend, normal pace, no drama:';
  const models = (env('GEMINI_TTS_MODEL') || 'gemini-3.1-flash-tts-preview,gemini-2.5-flash-preview-tts').split(',');
  let last;
  for (const m of models) {
    try {
      const out = await postT('https://generativelanguage.googleapis.com/v1beta/models/' + m.trim() + ':generateContent',
        { contents: [{ parts: [{ text: style + '\n' + text }] }],
          generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } } },
        { 'content-type': 'application/json', 'x-goog-api-key': key }, 9000);
      const j = JSON.parse(out.toString('utf8'));
      const part = (((j.candidates || [])[0] || {}).content || {}).parts || [];
      const d = part.find((p) => p.inlineData && p.inlineData.data);
      if (!d) throw new Error('no audio');
      const rate = +((d.inlineData.mimeType || '').match(/rate=(\d+)/) || [0, 24000])[1];
      return { buf: wav(Buffer.from(d.inlineData.data, 'base64'), rate), type: 'audio/wav' };
    } catch (e) { last = e; if (/http 4(01|03)/.test(e.message)) break; }
  }
  throw last || new Error('gemini fail');
}
function postT(url, body, headers, timeout) {
  return Promise.race([post(url, body, headers), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeout))]);
}

/* ---- /say chain: order from TTS_ORDER (default gemini,sarvam,google,edge); a provider that fails rests 10 min ---- */
// edge = Microsoft bn-BD (Bangladeshi accent, no key); the others speak Indian Bangla
const DEF_ORDER = 'edge';
const rest = new Map();
const tErrs = [];
const PROV = {
  gemini: (t) => geminiTTS(t),
  sarvam: (t) => sarvamTTS(t),
  google: async (t) => ({ buf: await googleTTS(t, DEFAULT_VOICE), type: 'audio/mpeg' }),
  edge: async (t) => ({ buf: await edge.synthesize(t, { voice: 'bn-BD-PradeepNeural', rate: '-8%', timeout: 7000 }), type: 'audio/mpeg' }),
  'edge-en': async (t) => ({ buf: await edge.synthesize(t, { voice: 'en-US-AndrewNeural', rate: '-4%' }), type: 'audio/mpeg' }),
};
const hasKey = { gemini: () => !!geminiKey(), sarvam: () => !!sarvamKey(), google: () => !!googleKey(), edge: () => !!edge, 'edge-en': () => !!edge };
const sayCache = new Map();
/* JC has ONE voice everywhere: Microsoft bn-BD Pradeep (Bangladeshi male). It is sometimes cut off, so the same voice is
   asked again (overlapping tries, first complete one wins) instead of changing to another speaker. */
const note = (name, e) => { tErrs.push(new Date().toISOString().slice(11, 19) + ' ' + name + ': ' + String((e && e.message) || 'err').slice(0, 140)); if (tErrs.length > 8) tErrs.shift(); };
const TRIES = [0, 0, 0, 1500, 3000]; // three at once: Microsoft cuts off about 4 of 10, the quickest one plays
function steady(text) {
  return new Promise((resolve, reject) => {
    let left = TRIES.length, done = false; const t0 = Date.now(), timers = [];
    const stop = (f, v) => { if (!done) { done = true; timers.forEach(clearTimeout); f(v); } };
    TRIES.forEach((d) => timers.push(setTimeout(() => {
      PROV.edge(text).then((r) => { if (!r.buf || !r.buf.length) throw new Error('empty audio'); stop(resolve, { ...r, ms: Date.now() - t0 }); })
        .catch((e) => { note('edge', e); if (!--left) stop(reject, e); });
    }, d)));
  });
}
const flying = new Map(); // the relay starts a reply's voice before the phone asks for it; both get the same audio
function say(text, force) {
  text = String(text || '').trim().slice(0, 500);
  const k = (force || '') + '|' + text;
  if (!flying.has(k)) flying.set(k, sayNow(text, force).finally(() => flying.delete(k)));
  return flying.get(k);
}
async function sayNow(text, force) {
  if (!text) throw new Error('empty');
  const order = PROV[force] ? [force] : ['edge-en']; // another voice only when it is asked for by name (voice test, English)
  const errs = [];
  if (!force || force === 'edge') {
    const hit = sayCache.get('edge|' + text);
    if (hit) return { ...hit, provider: 'edge', ms: 0, cached: true };
    if (!hasKey.edge()) throw new Error('edge voice missing');
    const { ms, ...r } = await steady(text);
    sayCache.set('edge|' + text, r); if (sayCache.size > 300) sayCache.delete(sayCache.keys().next().value);
    return { ...r, provider: 'edge', ms };
  }
  for (const name of order) {
    if (!hasKey[name]()) { errs.push(name + ':no key'); continue; }
    if (!force && (rest.get(name) || 0) > Date.now()) { errs.push(name + ':resting'); continue; }
    const ck = name + '|' + text;
    const hit = sayCache.get(ck);
    if (hit) return { ...hit, provider: name, ms: 0, cached: true };
    const t0 = Date.now();
    try {
      const r = await PROV[name](text);
      if (!r.buf || !r.buf.length) throw new Error('empty audio');
      sayCache.set(ck, r); if (sayCache.size > 300) sayCache.delete(sayCache.keys().next().value);
      return { ...r, provider: name, ms: Date.now() - t0 };
    } catch (e) {
      errs.push(name + ':' + (e.message || 'err').slice(0, 60));
      tErrs.push(new Date().toISOString().slice(11, 19) + ' ' + name + ': ' + String(e.message || 'err').slice(0, 140)); if (tErrs.length > 8) tErrs.shift();
      if (!force && name !== 'edge') rest.set(name, Date.now() + 600000);
    }
  }
  throw new Error('all tts failed: ' + errs.join('; '));
}

module.exports = {
  getAudio, say, DEFAULT_VOICE, warm: () => { try { if (edge && edge.warm) edge.warm(3); } catch {} },
  status: () => ({ month: meter.month, googleChars: meter.google, googleCap: GOOGLE_FREE_CAP,
    order: DEF_ORDER, errors: tErrs.slice(),
    resting: [...rest].filter(([, t]) => t > Date.now()).map(([n]) => n),
    keys: { gemini: !!geminiKey(), google: !!googleKey(), sarvam: !!sarvamKey(), deepgram: !!deepgramKey() } }),
};
