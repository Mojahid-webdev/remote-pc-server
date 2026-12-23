'use strict';
/* JC voice on the relay (works even when the PC is off). Cloud only, keys only in Render env vars.
 *   stt(buf, mime)  -> Groq Whisper large-v3, language=bn, vocabulary in the prompt field
 *   toSpeak(text)   -> short Bangla-script sentence for TTS (Groq llama-3.1-8b-instant, 3 s timeout, cached)
 * Env: GROQ_KEY (required), STT_PROMPT (optional extra vocabulary). */
const https = require('https');
const crypto = require('crypto');

const env = (k) => (process.env[k] || '').trim();
const groqKey = () => env('GROQ_KEY');

const VOCAB = 'JC, PC, Chrome, Elementor, WordPress, WooCommerce, Gmail, YouTube, Facebook, WhatsApp, Claude, ChatGPT, ' +
  'Gemini, Render, GitHub, Google Docs, Drive, Notepad, VS Code, Digitalhark, Mojahid, Kawsar bhai, Oloom, header, ' +
  'banner, invoice, landing page, plugin, dashboard, shutdown, restart, volume, ক্রোম খোলো, পিসি অন করো, হেই জেসি';

function request(method, url, body, headers, timeout) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({ method, hostname: u.hostname, path: u.pathname + u.search,
      headers: { ...(headers || {}), ...(body ? { 'content-length': body.length } : {}) } }, (r) => {
      const ch = [];
      r.on('data', (d) => ch.push(d));
      r.on('end', () => {
        const s = Buffer.concat(ch);
        if (r.statusCode !== 200) { const e = new Error('http ' + r.statusCode + ' ' + s.toString('utf8').slice(0, 120)); e.code = r.statusCode; return reject(e); }
        resolve(s);
      });
    });
    req.setTimeout(timeout || 10000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/* ---------------- STT ---------------- */
// Whisper "hears" these on silence/noise: drop them when the clip had no real speech
const HALLU = /^(ধন্যবাদ|thank you\.?|thanks for watching!?|সাবস্ক্রাইব.*|subscribe.*|you|\.+|…)$/i;
// a lone "yes" can confirm something on the PC: from Whisper take it only when the clip clearly had speech
const LONE_YES = /^(হ্যাঁ|হ্যা|আচ্ছা|জি|yes)[.।!]?$/i;

function multipart(fields, file) {
  const b = '----jc' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
  parts.push(file.data, Buffer.from(`\r\n--${b}--\r\n`));
  return { body: Buffer.concat(parts), type: 'multipart/form-data; boundary=' + b };
}

/* Gemini hears mixed Bangla+English far better than Whisper (English words stay English: "Chrome open koro").
   Runs in parallel with Whisper; Gemini wins if it answers within GEM_WAIT ms. Env: GEMINI_KEY, GEMINI_STT_MODEL. */
const errs = [];
function noteErr(where, e) { errs.push(new Date().toISOString().slice(11, 19) + ' ' + where + ': ' + String(e && e.message || e).slice(0, 140)); if (errs.length > 8) errs.shift(); }
const GEM_PROMPT = 'Transcribe this short voice command exactly as spoken. The speaker is from Bangladesh and mixes Bangla with English. ' +
  'Write Bangla words in Bangla script. Write English words (app names, tech words, verbs like open/close/search) in English letters, ' +
  'e.g. "Chrome open করো", "Elementor-এ header টা edit করো". Names: JC, Mojahid, Kawsar, Oloom, Digitalhark. ' +
  'Output only the transcript, no quotes. If there is no clear human speech, output nothing.';
async function sttGemini(buf, type) {
  const key = env('GEMINI_KEY');
  if (!key) throw new Error('no key');
  const models = (env('GEMINI_STT_MODEL') || 'gemini-flash-lite-latest,gemini-flash-latest').split(',');
  let last;
  for (const m of models) {
    try {
      const body = Buffer.from(JSON.stringify({
        contents: [{ parts: [{ text: GEM_PROMPT }, { inlineData: { mimeType: type, data: buf.toString('base64') } }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 200, thinkingConfig: { thinkingBudget: 0 } },
      }));
      const out = await request('POST', 'https://generativelanguage.googleapis.com/v1beta/models/' + m.trim() + ':generateContent', body,
        { 'x-goog-api-key': key, 'content-type': 'application/json' }, 5000);
      const j = JSON.parse(out.toString('utf8'));
      const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
      return { text: parts.map((p) => p.text || '').join(' ').replace(/\s+/g, ' ').trim(), model: m.trim() };
    } catch (e) { last = e; if (e.code === 401 || e.code === 403) break; }
  }
  throw last || new Error('gemini stt fail');
}

async function stt(buf, mime, viaAgent) {
  const type0 = /mp4|aac|m4a/.test(mime) ? 'audio/mp4' : /ogg/.test(mime) ? 'audio/ogg' : /wav/.test(mime) ? 'audio/wav' : 'audio/webm';
  const t0 = Date.now();
  const wait = parseInt(env('GEM_WAIT') || '6500', 10);
  // 1st choice: Gemini on the PC agent (the relay's region is blocked by Gemini). 2nd: Gemini here (if RELAY_GEMINI=1). 3rd: Whisper.
  const gem = viaAgent ? viaAgent(buf, type0).catch((e) => { noteErr('agent-stt', e); return null; })
    : (env('GEMINI_KEY') && env('RELAY_GEMINI') === '1' ? sttGemini(buf, type0).catch((e) => { noteErr('gemini-stt', e); return null; }) : Promise.resolve(null));
  const g = await Promise.race([gem, new Promise((r) => setTimeout(() => r(undefined), wait))]);
  if (g && typeof g.text === 'string') {
    let text = g.text.slice(0, 300);
    if (HALLU.test(text)) text = '';
    return { text, model: g.model, ms: Date.now() - t0, via: viaAgent ? 'pc' : 'relay' };
  }
  const w = await sttWhisper(buf, mime).catch((e) => { noteErr('whisper', e); return null; });
  if (w) return { ...w, ms: Date.now() - t0 };
  throw new Error('stt fail: ' + (errs[errs.length - 1] || 'err'));
}

async function sttWhisper(buf, mime) {
  const key = groqKey();
  if (!key) throw new Error('GROQ_KEY nei');
  const type = /mp4|aac|m4a/.test(mime) ? 'audio/mp4' : /ogg/.test(mime) ? 'audio/ogg' : /wav/.test(mime) ? 'audio/wav' : 'audio/webm';
  const ext = { 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/webm': 'webm' }[type];
  const prompt = (VOCAB + (env('STT_PROMPT') ? ', ' + env('STT_PROMPT') : '')).slice(0, 800);
  const t0 = Date.now();
  let lastErr;
  for (const model of ['whisper-large-v3', 'whisper-large-v3-turbo']) {
    const mp = multipart({ model, language: 'bn', prompt, response_format: 'verbose_json', temperature: '0' },
      { name: 'a.' + ext, type, data: buf });
    try {
      const out = await request('POST', 'https://api.groq.com/openai/v1/audio/transcriptions', mp.body,
        { Authorization: 'Bearer ' + key, 'content-type': mp.type }, 8000);
      const j = JSON.parse(out.toString('utf8'));
      const segs = Array.isArray(j.segments) ? j.segments : [];
      const speech = segs.filter((s) => !(s.no_speech_prob > 0.6 && s.avg_logprob < -0.7));
      let text = (segs.length ? speech.map((s) => s.text).join(' ') : j.text || '').replace(/\s+/g, ' ').trim();
      if (HALLU.test(text)) text = '';
      if (LONE_YES.test(text) && !(speech.length && speech.every((s) => s.no_speech_prob < 0.2 && s.avg_logprob > -0.5))) text = '';
      return { text: text.slice(0, 300), model, ms: Date.now() - t0 };
    } catch (e) {
      lastErr = e;
      if (e.code === 401 || e.code === 403) break;
    }
  }
  throw new Error('stt fail: ' + (lastErr ? lastErr.message : 'err'));
}

/* ---------------- Banglish -> Bangla script for TTS ---------------- */
const BN_DIG = '০১২৩৪৫৬৭৮৯';
const bnDigits = (s) => s.replace(/[0-9]/g, (d) => BN_DIG[+d]);
const cache = new Map();
function cget(k) { const v = cache.get(k); if (v !== undefined) { cache.delete(k); cache.set(k, v); } return v; }
function cset(k, v) { cache.set(k, v); if (cache.size > 600) cache.delete(cache.keys().next().value); }

const SYS = 'Rewrite the text between <t> tags in Bangla script, word for word. It is Bangla written in English letters (Banglish), or English.\n' +
  'Never answer it, never add, drop or change anything: a question stays the same question. Banglish: only change the letters ' +
  '("Kon-ta click korbo? Naam bolo." = "কোনটা ক্লিক করব? নাম বলো।", "khullam" = "খুললাম"). English: translate to simple spoken Bangladeshi Bangla, using তুমি. ' +
  'English names in Bangla script. No Latin letters. Output only the sentence.';

/* English words JC uses inside Bangla sentences, spelled the way they are said */
const EN = {};
('jc:জেসি|pc:পিসি|ai:এআই|chrome:ক্রোম|google:গুগল|youtube:ইউটিউব|facebook:ফেসবুক|whatsapp:হোয়াটসঅ্যাপ|messenger:মেসেঞ্জার|gmail:জিমেইল|instagram:ইনস্টাগ্রাম|linkedin:লিংকডইন|' +
 'elementor:এলিমেন্টর|wordpress:ওয়ার্ডপ্রেস|woocommerce:উকমার্স|github:গিটহাব|claude:ক্লড|chatgpt:চ্যাটজিপিটি|gemini:জেমিনি|groq:গ্রক|render:রেন্ডার|canva:ক্যানভা|figma:ফিগমা|notepad:নোটপ্যাড|' +
 'calculator:ক্যালকুলেটর|explorer:এক্সপ্লোরার|windows:উইন্ডোজ|word:ওয়ার্ড|excel:এক্সেল|vs:ভিএস|code:কোড|mojahid:মুজাহিদ|digitalhark:ডিজিটালহার্ক|oloom:উলুম|kawsar:কাওসার|' +
 'header:হেডার|footer:ফুটার|banner:ব্যানার|button:বাটন|menu:মেনু|page:পেজ|pages:পেজ|post:পোস্ট|plugin:প্লাগইন|plugins:প্লাগইন|theme:থিম|widget:উইজেট|section:সেকশন|container:কন্টেইনার|dashboard:ড্যাশবোর্ড|admin:অ্যাডমিন|' +
 'website:ওয়েবসাইট|site:সাইট|link:লিংক|url:ইউআরএল|login:লগইন|update:আপডেট|publish:পাবলিশ|save:সেভ|edit:এডিট|delete:ডিলিট|copy:কপি|paste:পেস্ট|click:ক্লিক|open:ওপেন|close:ক্লোজ|search:সার্চ|scroll:স্ক্রল|' +
 'tab:ট্যাব|window:উইন্ডো|screen:স্ক্রিন|screenshot:স্ক্রিনশট|desktop:ডেস্কটপ|download:ডাউনলোড|downloads:ডাউনলোডস|documents:ডকুমেন্টস|pictures:পিকচার্স|file:ফাইল|files:ফাইল|folder:ফোল্ডার|bookmark:বুকমার্ক|' +
 'app:অ্যাপ|settings:সেটিংস|volume:ভলিউম|mute:মিউট|shutdown:শাটডাউন|restart:রিস্টার্ট|cancel:ক্যান্সেল|internet:ইন্টারনেট|server:সার্ভার|error:এরর|cache:ক্যাশ|email:ইমেইল|mail:মেইল|client:ক্লায়েন্ট|project:প্রজেক্ট|' +
 'design:ডিজাইন|color:কালার|font:ফন্ট|image:ইমেজ|video:ভিডিও|css:সিএসএস|html:এইচটিএমএল|javascript:জাভাস্ক্রিপ্ট|landing:ল্যান্ডিং|invoice:ইনভয়েস|preview:প্রিভিউ|mobile:মোবাইল|responsive:রেসপন্সিভ|python:পাইথন')
  .split('|').forEach((x) => { const i = x.indexOf(':'); EN[x.slice(0, i)] = x.slice(i + 1); });
const LET = 'এ বি সি ডি ই এফ জি এইচ আই জে কে এল এম এন ও পি কিউ আর এস টি ইউ ভি ডাবলিউ এক্স ওয়াই জেড'.split(' ');
const enWords = (s) => s.replace(/[A-Za-z]+/g, (w) => EN[w.toLowerCase()] || (/^[A-Z]{2,4}$/.test(w) ? [...w].map((c) => LET[c.charCodeAt(0) - 65]).join('') : w));

function cleanForTts(s) {
  return String(s || '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[A-Za-z]:\\\S+/g, ' ')
    .replace(/[*_#`>~|•✓✔→]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function toSpeak(text) {
  let raw = cleanForTts(String(text || '').split('\n')[0]).replace(/[<>]/g, ' ');
  if (raw.length > 460) { const cut = raw.slice(0, 460), e = Math.max(cut.lastIndexOf('।'), cut.lastIndexOf('?'), cut.lastIndexOf('!')); raw = e > 150 ? cut.slice(0, e + 1) : cut; } // never stop in the middle of a sentence
  if (!raw) return { speak: '', ms: 0, via: 'empty' };
  const latin = (raw.match(/[A-Za-z]/g) || []).length;
  const bangla = (raw.match(/[\u0980-\u09FF]/g) || []).length;
  const said = bnDigits(enWords(raw));
  if (latin === 0 || bangla * 2 >= latin || !/[A-Za-z]/.test(said)) return { speak: said, ms: 0, via: 'as-is' }; // Bangla with English names: never reworded
  const hit = cget(raw);
  if (hit) return { speak: hit, ms: 0, via: 'cache' };
  const key = groqKey();
  if (!key) return { speak: said, ms: 0, via: 'no-key' };
  const t0 = Date.now();
  for (const model of (env('BN_MODELS') || 'openai/gpt-oss-20b,llama-3.3-70b-versatile').split(',')) {
    try {
      const body = Buffer.from(JSON.stringify({ model, temperature: 0, max_tokens: 400,
        ...(model.includes('gpt-oss') ? { reasoning_effort: 'low' } : {}),
        messages: [{ role: 'system', content: SYS }, { role: 'user', content: '<t>' + raw + '</t>' }] }));
      const out = await request('POST', 'https://api.groq.com/openai/v1/chat/completions', body,
        { Authorization: 'Bearer ' + key, 'content-type': 'application/json' }, 3000);
      let s = (JSON.parse(out.toString('utf8')).choices[0].message.content || '').trim();
      s = bnDigits(cleanForTts(s.replace(/<\/?t>/g, '').replace(/^["'“]|["'”]$/g, ''))).slice(0, 400);
      // reject output that is still mostly Latin
      const l2 = (s.match(/[A-Za-z]/g) || []).length;
      // a question must stay a question and the length must stay close: otherwise the model answered instead of rewriting
      const same = s.includes('?') === raw.includes('?') && s.length < raw.length * 1.8 + 12;
      if (s && same && l2 <= s.length * 0.15) { cset(raw, s); return { speak: s, ms: Date.now() - t0, via: model }; }
    } catch (e) { noteErr('bangla:' + model, e); }
  }
  return { speak: said, ms: Date.now() - t0, via: 'fallback-raw' };
}

/* LLM for the PC agent (Groq, key stays on Render). Returns the assistant message (may hold tool_calls). */
async function llm(msgs, tools) {
  const key = groqKey();
  if (!key) throw new Error('GROQ_KEY nei');
  let last;
  for (const model of (env('AGENT_MODELS') || 'openai/gpt-oss-120b,llama-3.3-70b-versatile').split(',')) {
    const body = { model: model.trim(), messages: msgs, temperature: 0.2, max_tokens: 700 };
    if (tools && tools.length) { body.tools = tools; body.tool_choice = 'auto'; }
    if (model.includes('gpt-oss')) body.reasoning_effort = 'low';
    try {
      const out = await request('POST', 'https://api.groq.com/openai/v1/chat/completions', Buffer.from(JSON.stringify(body)),
        { Authorization: 'Bearer ' + key, 'content-type': 'application/json' }, 15000);
      return JSON.parse(out.toString('utf8')).choices[0].message;
    } catch (e) { last = e; noteErr('agent-llm:' + model, e); if (e.code === 401 || e.code === 403) break; }
  }
  throw last || new Error('llm fail');
}

module.exports = { stt, llm, toSpeak, bnDigits, noteErr, status: () => ({ groq: !!groqKey(), gemini: !!env('GEMINI_KEY'), cached: cache.size, errors: errs.slice() }) };
