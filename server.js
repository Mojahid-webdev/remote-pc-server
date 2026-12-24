'use strict';
/**
 * Relay server
 *  - serves the phone web app (./public)
 *  - WebSocket hub at /ws with three roles:
 *      phone  -> controller UI
 *      agent  -> Windows PC agent (executes mouse/keyboard/power)
 *      helper -> always-on Android phone(s) that send Wake-on-LAN packets
 *  - auth: shared TOKEN (env var), sent as first WS message (never in URL)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
let tts = null; try { tts = require('./tts'); } catch (e) { console.error('tts load failed', e.message); }
let live = null; try { live = require('./live'); live.check(); } catch (e) { console.error('live load failed', e.message); }
let voice = null; try { voice = require('./voice'); } catch (e) { console.error('voice load failed', e.message); }

const PORT = parseInt(process.env.PORT || '3000', 10);
const TOKEN = process.env.TOKEN || '';
if (TOKEN.length < 16) {
  console.error('FATAL: set the TOKEN environment variable (min 16 characters).');
  process.exit(1);
}
const TOKEN_HASH = crypto.createHash('sha256').update(TOKEN).digest();

function tokenOk(t) {
  if (typeof t !== 'string' || t.length > 256) return false;
  const h = crypto.createHash('sha256').update(t).digest();
  return crypto.timingSafeEqual(h, TOKEN_HASH);
}

/* ---------- static files ---------- */
// Static files live in ./public, or (flat deploy, e.g. web-uploaded repo) right next to server.js.
const FLAT = !fs.existsSync(path.join(__dirname, 'public'));
const PUBLIC = FLAT ? __dirname : path.join(__dirname, 'public');
const SERVE_EXT = new Set(['.html', '.js', '.css', '.webmanifest', '.png', '.svg', '.ico']);
const DENY = new Set(['server.js', 'tts.js', 'edge-tts.js', 'edge-gec.js', 'voice.js', 'live.js', 'tts_key.txt', 'sarvam_key.txt', 'deepgram_key.txt', 'tts_meter.json', 'package.json', 'package-lock.json', 'render.yaml']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; media-src 'self' blob: data:; connect-src 'self' ws: wss:; manifest-src 'self'; frame-ancestors 'none'",
};

const server = http.createServer((req, res) => {
  let p;
  try {
    p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400);
    return res.end('bad request');
  }
  if (p === '/tts') {
    const u = new URL(req.url, 'http://x');
    const text = (u.searchParams.get('text') || '').slice(0, 500);
    const voice = (u.searchParams.get('voice') || (tts && tts.DEFAULT_VOICE) || '').slice(0, 60);
    if (!tts || !text) { res.writeHead(400, { 'cache-control': 'no-store' }); return res.end('bad'); }
    tts.getAudio(text, voice || tts.DEFAULT_VOICE)
      .then((buf) => {
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'public, max-age=86400', ...SEC_HEADERS });
        res.end(buf);
      })
      .catch((e) => { res.writeHead(502, { 'cache-control': 'no-store' }); res.end('tts fail: ' + (e.message || 'err')); });
    return;
  }
  if (p === '/stt' || p === '/say') return voiceRoute(p, req, res);
  if (p === '/tts-status') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(tts ? { ...tts.status(), voice: voice ? voice.status() : null, live: live ? live.state : null } : { error: 'tts not loaded' }));
  }
  if (p === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    return res.end('ok');
  }
  if (p === '/') p = '/index.html';
  const file = path.join(PUBLIC, path.normalize(p));
  if (!file.startsWith(PUBLIC + path.sep)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  const base = path.basename(file);
  if (!SERVE_EXT.has(path.extname(file)) || (FLAT && (DENY.has(base) || path.dirname(file) !== PUBLIC))) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('not found');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found');
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      ...SEC_HEADERS,
    });
    res.end(data);
  });
});

/* PC agent transcribes with Gemini (allowed from Bangladesh); answer comes back as 'sttr' */
const sttWait = new Map();
function sttViaAgent(buf, mime) {
  return new Promise((resolve, reject) => {
    if (!agentLive()) return reject(new Error('pc offline'));
    const id = crypto.randomBytes(6).toString('hex');
    const t = setTimeout(() => { sttWait.delete(id); reject(new Error('pc timeout')); }, 6500);
    sttWait.set(id, (m) => { clearTimeout(t); sttWait.delete(id); m.ok ? resolve({ text: str(m.text, 300), model: 'pc:' + str(m.model, 40) }) : reject(new Error('pc: ' + str(m.err, 80))); });
    sendJSON(agent, { t: 'stt', id, mime, b64: buf.toString('base64') });
  });
}

/* ---------- voice: /stt (POST audio) and /say (GET text -> Bangla speech). Token in the Authorization header only ---------- */
const vRate = { n: 0, t: 0 };
/* first sentence + the rest: a short sentence is ready about 2 s sooner, the rest is made while it is being said */
function firstPart(t) {
  const re = /[।?!]\s+/g; let m;
  while ((m = re.exec(t))) if (m.index >= 14 && t.length - re.lastIndex >= 6) return [t.slice(0, m.index + 1), t.slice(re.lastIndex)];
  return [t];
}
function voiceRoute(p, req, res) {
  const noStore = { 'cache-control': 'no-store', ...SEC_HEADERS };
  const ip = clientIp(req);
  if (isBlocked(ip)) { res.writeHead(429, noStore); return res.end('blocked'); }
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!tokenOk(auth)) { recordFail(ip); res.writeHead(401, noStore); return res.end('auth'); }
  const now = Date.now();
  if (now - vRate.t > 60000) { vRate.t = now; vRate.n = 0; }
  if (++vRate.n > 90) { res.writeHead(429, noStore); return res.end('slow down'); }
  if (!voice || !tts) { res.writeHead(503, noStore); return res.end('voice not loaded'); }
  const u = new URL(req.url, 'http://x');

  if (p === '/stt') {
    if (req.method !== 'POST') { res.writeHead(405, noStore); return res.end(); }
    tts.warm(); // he just spoke: an answer will have to be said in a moment
    const chunks = []; let size = 0, dead = false;
    req.on('data', (d) => { size += d.length; if (size > 2 * 1024 * 1024) { dead = true; req.destroy(); } else chunks.push(d); });
    req.on('end', () => {
      if (dead) return;
      voice.stt(Buffer.concat(chunks), String(req.headers['content-type'] || ''), (agentLive() && process.env.AGENT_STT !== '0') ? sttViaAgent : null)
        .then((r) => { res.writeHead(200, { 'content-type': 'application/json', ...noStore }); res.end(JSON.stringify(r)); })
        .catch((e) => { res.writeHead(502, { 'content-type': 'application/json', ...noStore }); res.end(JSON.stringify({ error: String(e.message || 'err').slice(0, 160) })); });
    });
    return;
  }
  if (u.searchParams.get('warm')) { tts.warm(); res.writeHead(204, noStore); return res.end(); } // JC on the PC heard something
  // /say?text=...&lang=bn|en&p=<provider to force, for the voice test>
  const text = (u.searchParams.get('text') || '').slice(0, 500);
  const en = u.searchParams.get('lang') === 'en';
  const force = (u.searchParams.get('p') || '').slice(0, 20);
  if (!text) { res.writeHead(400, noStore); return res.end('empty'); }
  const t0 = Date.now();
  (en ? Promise.resolve({ speak: text, ms: 0, via: 'en' }) : voice.toSpeak(text))
    .then((sp) => tts.say(sp.speak || text, en ? 'edge-en' : force).then((a) => ({ sp, a })))
    .then(({ sp, a }) => {
      res.writeHead(200, { 'content-type': a.type, ...noStore,
        'x-bn-ms': String(sp.ms), 'x-bn-via': sp.via, 'x-tts-ms': String(a.ms), 'x-tts-provider': a.provider,
        'x-total-ms': String(Date.now() - t0), 'x-speak': encodeURIComponent(sp.speak).slice(0, 1500),
        'access-control-expose-headers': 'x-bn-ms,x-bn-via,x-tts-ms,x-tts-provider,x-total-ms,x-speak' });
      res.end(a.buf);
    })
    .catch((e) => { res.writeHead(502, noStore); res.end('say fail: ' + String(e.message || 'err').slice(0, 200)); });
}

/* ---------- websocket hub ---------- */
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 * 1024 });

const phones = new Set();
const helpers = new Set();
let agent = null;
let agentInfo = null;

// brute-force protection: 8 bad tokens / 10 min -> 15 min block per IP
const fails = new Map();
function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  return (xf ? String(xf).split(',')[0].trim() : req.socket.remoteAddress) || '?';
}
function isBlocked(ip) {
  const f = fails.get(ip);
  return !!f && f.until > Date.now();
}
function recordFail(ip) {
  const now = Date.now();
  const f = fails.get(ip) || { n: 0, first: now, until: 0 };
  if (now - f.first > 600000) {
    f.n = 0;
    f.first = now;
  }
  f.n++;
  if (f.n >= 8) {
    f.until = now + 900000;
    f.n = 0;
  }
  fails.set(ip, f);
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, f] of fails) if (f.until < now && now - f.first > 600000) fails.delete(ip);
}, 600000).unref();

function sendJSON(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function agentLive() {
  return !!(agent && agent.readyState === 1 && agent.isAlive !== false);
}
function presence() {
  return {
    t: 'presence',
    agent: agentLive(),
    agentName: agent ? agent.meta.name : null,
    info: agentInfo,
    helpers: [...helpers].map((h) => h.meta.name),
  };
}
function broadcastPresence() {
  const p = presence();
  phones.forEach((ws) => sendJSON(ws, p));
}

function register(ws) {
  const { role } = ws.meta;
  sendJSON(ws, { t: 'auth', ok: true, role });
  if (role === 'phone') {
    phones.add(ws);
    sendJSON(ws, presence());
    if (agent) sendJSON(agent, { t: 'sendinfo' });
  } else if (role === 'agent') {
    if (agent && agent !== ws) agent.close(4010, 'replaced by new agent');
    agent = ws;
    agentInfo = null;
    broadcastPresence();
  } else if (role === 'helper') {
    helpers.add(ws);
    broadcastPresence();
  }
}
function anyViewer() {
  for (const p of phones) if (p.meta && p.meta.view) return true;
  return false;
}
function relayFrame(buf) {
  for (const p of phones) {
    // backpressure: a slow phone just skips frames instead of buffering them
    if (p.meta.view && p.readyState === 1 && p.bufferedAmount < 400000) p.send(buf, { binary: true });
  }
}
function unregister(ws) {
  if (!ws.meta) return;
  phones.delete(ws);
  if (ws.own) { ws.own.off(); ws.own = null; }
  if (ws.meta.role === 'phone' && ws.meta.lv) sendJSON(agent, { t: 'lv', from: ws.meta.id, k: 'off' });
  if (ws.meta.role === 'phone' && ws.meta.view && !anyViewer()) sendJSON(agent, { t: 'view', on: false });
  if (helpers.delete(ws)) broadcastPresence();
  if (agent === ws) {
    agent = null;
    agentInfo = null;
    broadcastPresence();
  }
}

const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
function cleanInfo(m) {
  const adapters = Array.isArray(m.adapters)
    ? m.adapters
        .slice(0, 8)
        .map((a) => ({ name: str(a && a.name, 60), mac: str(a && a.mac, 24) }))
        .filter((a) => a.mac)
    : [];
  const screen =
    Array.isArray(m.screen) && m.screen.length === 2 ? m.screen.map((n) => Number(n) || 0) : null;
  return { host: str(m.host, 60), screen, adapters, priv: m.priv === true };
}

// message types a phone may send to the PC agent
const TO_AGENT = new Set([
  'm', 'abs', 'c', 'md', 'mu', 'sc', 'txt', 'k',
  'copy', 'paste', 'setclip', 'power', 'getinfo', 'fack', 'jc', 'aikey', 'aiset', 'vlog',
]);

/* PC off: JC can still talk (Groq key stays here). No tools, so it can never pretend to control the PC. */
async function askOff(ws, msg) {
  const id = str(msg.id, 40), q = str(msg.q, 500).trim();
  const done = (ok, say) => sendJSON(ws, { t: 'jcr', id, ok, say });
  const now = Date.now();
  ws.asks = (ws.asks || []).filter((t) => now - t < 60000);
  if (!q || !voice || ws.asks.length >= 15) return done(false, 'একটু পরে আবার বলো।');
  ws.asks.push(now);
  ws.talk = (ws.talk || []).slice(-8);
  const sys = "You are JC, Mojahid's smart, warm personal assistant and friend (Dhaka, WordPress/Elementor developer). His PC is OFF now, so you cannot do anything on it: " +
    'if he asks for a PC job, say the PC is off and he can say "পিসি অন করো". Everything else (talk, advice, ideas, writing, coding, maths) you answer yourself, helpfully and specifically. ' +
    'You have no internet: for weather, news or prices say you cannot check now. Never invent facts. Reply in friendly standard Bangla (শুদ্ধ চলিত, no dialect) in Bangla script, calling him তুমি, ' +
    '1 to 4 short sentences, one paragraph, no markdown. Dhaka time now: ' + new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' });
  try {
    const m = await voice.llm([{ role: 'system', content: sys }, ...ws.talk, { role: 'user', content: q }], null);
    const say = String((m && m.content) || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!say) throw new Error('empty');
    ws.talk.push({ role: 'user', content: q }, { role: 'assistant', content: say });
    done(true, say);
  } catch { done(false, 'এআই এখন উত্তর দিচ্ছে না, একটু পরে আবার বলো।'); }
}

function route(ws, msg, raw) {
  const { role } = ws.meta;
  if (msg.t === 'ping') ws.hb = true;
  if (msg.t === 'ping') return sendJSON(ws, { t: 'pong', ts: msg.ts });

  if (role === 'phone') {
    if (msg.t === 'view') {
      ws.meta.view = !!msg.on;
      if (agent && agent.readyState === 1) {
        // another phone may still be watching: only switch the stream off when nobody is
        if (msg.on || !anyViewer()) agent.send(raw);
      }
      return;
    }
    if (TO_AGENT.has(msg.t)) {
      if (agent && agent.readyState === 1) agent.send(raw);
      else if (['power', 'copy', 'paste', 'setclip', 'jc'].includes(msg.t))
        sendJSON(ws, { t: 'toast', text: 'PC offline' });
      return;
    }
    if (msg.t === 'ask') return void askOff(ws, msg);
    if (msg.t === 'lv') { // live talk with JC: this phone's microphone -> PC
      const k = str(msg.k, 6);
      if (ws.own && (k === 'on' || k === 'off')) { ws.own.off(); ws.own = null; if (k === 'off') return; }
      if (k === 'on' && !agentLive()) { // PC off: the relay runs JC itself, same voice
        const g = Number(msg.g) || 1, now = Date.now();
        ws.ons = (ws.ons || []).filter((t) => now - t < 60000);
        if (!live || ws.ons.length >= 10) return sendJSON(ws, { t: 'lv', m: { t: 'mode', m: 'clip', g } });
        ws.ons.push(now); ws.meta.lv = false;
        ws.own = new live.Live((m) => sendJSON(ws, { t: 'lv', m }), () => {
          if (agentLive()) return 'the PC is already on';
          if (![...helpers].some((h) => h.readyState === 1)) return 'NOT DONE: no helper device is online at his home, so the PC cannot be switched on from here. Tell him so.';
          sendJSON(ws, { t: 'lv', m: { t: 'pcon', g } });
          return 'the signal is being sent; if it works the PC is up in one to two minutes. Do not say it is on already.';
        });
        return ws.own.on(g);
      }
      if (ws.own) {
        if (k === 'aud') ws.own.audio(str(msg.b, 90000), !!msg.v); else if (k === 'end') ws.own.quiet(); else if (k === 'text') ws.own.text(str(msg.s, 300));
        return;
      }
      if (k === 'on') ws.meta.lv = true; else if (!ws.meta.lv) return;
      if (k === 'off') ws.meta.lv = false;
      const o = { t: 'lv', from: ws.meta.id, k, g: Number(msg.g) || 0 };
      if (k === 'aud') { o.b = str(msg.b, 90000); o.v = !!msg.v; } else if (msg.s) o.s = str(msg.s, 300);
      return sendJSON(agent, o);
    }
    if (msg.t === 'wake') {
      const id = str(msg.id, 40) || crypto.randomBytes(4).toString('hex');
      const mac = str(msg.mac, 40);
      let n = 0;
      helpers.forEach((h) => {
        if (h.readyState === 1) {
          sendJSON(h, { t: 'wake', id, mac });
          n++;
        }
      });
      return sendJSON(ws, { t: 'wake_sent', id, helpers: n });
    }
  } else if (role === 'agent') {
    if (msg.t === 'info') {
      agentInfo = cleanInfo(msg);
      return broadcastPresence();
    }
    if (msg.t === 'lv') { // JC's voice and words -> only the phone that is talking
      for (const p of phones) if (p.meta.id === msg.to && p.meta.lv) return sendJSON(p, { t: 'lv', m: msg.m });
      return;
    }
    if (msg.t === 'clip') {
      const out = { t: 'clip', text: str(msg.text, 30000) };
      return phones.forEach((p) => sendJSON(p, out));
    }
    if (msg.t === 'llm') {
      const id = str(msg.id, 40);
      if (!voice || !Array.isArray(msg.msgs) || msg.msgs.length > 40) return sendJSON(ws, { t: 'llmr', id, ok: false, error: 'bad request' });
      voice.llm(msg.msgs, Array.isArray(msg.tools) ? msg.tools : null)
        .then((m) => sendJSON(ws, { t: 'llmr', id, ok: true, message: m }))
        .catch((e) => sendJSON(ws, { t: 'llmr', id, ok: false, error: String((e && e.message) || 'err').slice(0, 120) }));
      return;
    }
    if (msg.t === 'sttr') {
      const f = sttWait.get(str(msg.id, 40));
      if (f) f(msg);
      return;
    }
    if (msg.t === 'jcr') {
      const out = { t: 'jcr', id: str(msg.id, 40), ok: !!msg.ok, say: str(msg.say, 600), ms: Number(msg.ms) || 0 };
      if (voice && tts && phones.size && !out.id.startsWith('ai')) { // start the voice now, the phone asks for it a moment later
        const line = firstPart(out.say.split('\n')[0].slice(0, 480).normalize('NFC'))[0];
        if (line) voice.toSpeak(line).then((sp) => tts.say(sp.speak || line, '')).catch(() => {});
      }
      return phones.forEach((p) => sendJSON(p, out));
    }
    if (msg.t === 'cur') {
      // tiny, high-rate: forward the raw frame to viewers only
      return phones.forEach((p) => p.meta.view && p.readyState === 1 && p.send(raw));
    }
  } else if (role === 'helper') {
    if (msg.t === 'wake_ack') {
      const out = {
        t: 'wake_ack',
        id: str(msg.id, 40),
        ok: !!msg.ok,
        name: ws.meta.name,
        error: msg.error ? str(String(msg.error), 100) : undefined,
      };
      return phones.forEach((p) => sendJSON(p, out));
    }
  }
}

wss.on('connection', (ws, req) => {
  const ip = clientIp(req);
  if (isBlocked(ip)) {
    ws.close(4029, 'blocked');
    return;
  }
  ws.isAlive = true;
  ws.meta = null;
  ws.on('pong', () => (ws.isAlive = true));
  const authTimer = setTimeout(() => {
    if (!ws.meta) ws.close(4001, 'auth timeout');
  }, 5000);

  ws.seen = Date.now();
  ws.on('message', (data, isBinary) => {
    ws.seen = Date.now();
    if (isBinary) {
      // only the authenticated agent may send binary (screen frames)
      if (ws.meta && ws.meta.role === 'agent') relayFrame(data);
      return;
    }
    // size caps: tiny before auth, 100 KB for phones/helpers, agent unrestricted (up to maxPayload)
    if (!ws.meta ? data.length > 2048 : ws.meta.role !== 'agent' && data.length > 100000) {
      if (!ws.meta) ws.close(4002, 'too big');
      return;
    }
    const raw = data.toString();
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg.t !== 'string') return;

    if (!ws.meta) {
      if (msg.t !== 'auth') return;
      if (!tokenOk(msg.token)) {
        recordFail(ip);
        sendJSON(ws, { t: 'auth', ok: false });
        ws.close(4003, 'bad token');
        return;
      }
      if (!['phone', 'agent', 'helper'].includes(msg.role)) {
        ws.close(4002, 'bad role');
        return;
      }
      clearTimeout(authTimer);
      ws.meta = { role: msg.role, name: str(msg.name, 40) || msg.role, id: crypto.randomBytes(6).toString('hex') };
      register(ws);
      return;
    }
    route(ws, msg, raw);
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    unregister(ws);
  });
  ws.on('error', () => {});
});

// heartbeat: a dead PC must show as OFF fast, so ping often and drop the agent the moment it misses one
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) {
      const wasAgent = ws === agent;
      try { ws.terminate(); } catch {}
      if (wasAgent) { agent = null; agentInfo = null; broadcastPresence(); }
      return;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  });
}, 8000).unref();

// a power cut leaves the connection open, and a proxy on the way may even answer the pings above.
// So the PC and the helper say something themselves; silence = gone.
setInterval(() => {
  const now = Date.now();
  wss.clients.forEach((ws) => {
    const max = !ws.hb || !ws.meta ? 0 : ws.meta.role === 'agent' ? 16000 : ws.meta.role === 'helper' ? 60000 : 0;
    if (max && now - ws.seen > max) { unregister(ws); try { ws.terminate(); } catch {} }
  });
}, 2000).unref();

server.listen(PORT, '0.0.0.0', () => console.log(`relay listening on :${PORT}`));
