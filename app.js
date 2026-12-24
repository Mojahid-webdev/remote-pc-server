(() => {
'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

/* ================= storage / settings ================= */
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const cfg = Object.assign(
  { sens: 2.4, scroll: 1.0, natural: true, tap: true, mode: 'rel', mac: '', loupe: false, lz: 3, lr: 68, live: true, qual: 1, handZoom: true, jcServerVoice: true, theme: 'dark', accent: '#c8ff3e' },
  LS.get('cfg', {})
);
const saveCfg = () => LS.set('cfg', cfg);
if (!cfg.m4) { cfg.loupe = false; cfg.z = 1; cfg.m4 = true; saveCfg(); }
cfg.loupe = false;
if (!cfg.m2) { cfg.sens = Math.max(cfg.sens, 2.4); cfg.lr = Math.max(cfg.lr, 90); cfg.m2 = true; saveCfg(); }
let token = LS.get('token', '');

const ZL = [1, 1.5, 2, 3, 4, 6];
const QUAL = [{ w: 720, q: 45, fps: 8 }, { w: 1024, q: 58, fps: 12 }, { w: 1440, q: 70, fps: 15 }];

function applyTheme() {
  const r = document.documentElement, a = /^#[0-9a-f]{6}$/i.test(cfg.accent) ? cfg.accent : '#c8ff3e';
  r.dataset.theme = cfg.theme === 'light' ? 'light' : 'dark';
  const n = parseInt(a.slice(1), 16), R = n >> 16, G = (n >> 8) & 255, B = n & 255;
  const lum = (0.299 * R + 0.587 * G + 0.114 * B) / 255;
  r.style.setProperty('--accent', a);
  r.style.setProperty('--accent-dim', `color-mix(in srgb, ${a} 55%, ${cfg.theme === 'light' ? '#fff' : '#000'})`);
  r.style.setProperty('--on', lum > 0.55 ? '#0a0c0b' : '#ffffff');
  const m = document.querySelector('meta[name=theme-color]');
  if (m) m.content = cfg.theme === 'light' ? '#f1f3ef' : '#0a0c0b';
  dirty = true;
}
const buzz = (ms) => { try { navigator.vibrate && navigator.vibrate(ms); } catch {} };
let toastTimer = 0;
function toast(msg, ms = 2400) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

/* ================= connection ================= */
let ws = null, authed = false, retry = 1000, pingTimer = 0, sid = '', lastRx = 0;
const state = { agent: false, agentName: '', helpers: [], info: null };

function showLogin(msg) {
  $('#app').hidden = true;
  $('#login').hidden = false;
  if (msg) $('#loginMsg').textContent = msg;
}
function showApp() { $('#login').hidden = true; $('#app').hidden = false; }

/* back from another app: Android has usually cut the line meanwhile. Join again at once and keep the last picture; say CONNECTING only if that takes long */
let quietTill = 0;
const isQuiet = () => document.visibilityState !== 'visible' || Date.now() < quietTill;
function lineLost() {
  authed = false; lvReset(); clearInterval(pingTimer);
  if (!isQuiet()) { state.agent = false; clearScreen(); }
  renderStatus();
}
function cameBack() {
  quietTill = Date.now() + 6000;
  setTimeout(() => { if (!isQuiet() && !authed) { state.agent = false; clearScreen(); renderStatus(); } }, 6100);
  if (!token) return;
  if (!ws || ws.readyState !== 1 || !authed) { retry = 1000; return connect(); }
  const t = performance.now(), mine = ws;
  lastRx = Math.max(lastRx, t - 6000);
  tx({ t: 'ping', ts: t });
  setTimeout(() => { if (ws === mine && lastRx < t && document.visibilityState === 'visible') { lineLost(); retry = 1000; connect(); } }, 1500); // open but dead
}

function connect() {
  if (!token) return showLogin();
  showApp();
  clearTimeout(connect.t);
  try { ws && ws.close(); } catch {}
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  sid = Math.random().toString(36).slice(2, 10);
  lastRx = performance.now();
  wasViewing = false;
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  const mine = ws;
  ws.onopen = () => mine.send(JSON.stringify({ t: 'auth', token, role: 'phone', name: 'phone' }));
  ws.onmessage = (e) => {
    if (mine !== ws) return;
    lastRx = performance.now();
    if (typeof e.data !== 'string') return onFrame(e.data);
    let m; try { m = JSON.parse(e.data); } catch { return; }
    onMsg(m);
  };
  ws.onclose = (ev) => {
    if (mine !== ws) return;
    lineLost();
    if (ev.code === 4003) { token = ''; LS.set('token', ''); return showLogin('Wrong token. Try again.'); }
    if (ev.code === 4029) toast('Too many wrong tries. Wait 15 min.', 4000);
    connect.t = setTimeout(connect, retry);
    retry = Math.min(retry * 1.7, 10000);
  };
  ws.onerror = () => {};
}
/* the net can die without a word (power cut, wifi gone): no answer for 11 s = connect again, never show an old "PC on" */
setInterval(() => {
  if (!token || !ws || ws.readyState > 1 || document.visibilityState !== 'visible') return;
  if (performance.now() - lastRx < (authed ? 11000 : 12000)) return;
  lineLost();
  retry = 1000; connect();
}, 1000);
addEventListener('online', () => { if (token && !authed) { retry = 1000; connect(); } });
function tx(o) { if (ws && ws.readyState === 1 && authed) ws.send(JSON.stringify(o)); }

let lat = null;
function onMsg(m) {
  switch (m.t) {
    case 'auth':
      if (m.ok) {
        authed = true; retry = 1000;
        clearInterval(pingTimer);
        pingTimer = setInterval(() => tx({ t: 'ping', ts: performance.now() }), 3000);
        tx({ t: 'ping', ts: performance.now() });
        renderStatus(); sendView();
      }
      break;
    case 'pong': lat = Math.round(performance.now() - m.ts); renderStatus(); break;
    case 'presence': {
      const was = state.agent;
      state.agent = m.agent; state.agentName = m.agentName || '';
      state.helpers = m.helpers || []; state.info = m.info;
      if (!state.agent) clearScreen();
      if (state.info && typeof state.info.priv === 'boolean' && cfg.jcPrivate !== state.info.priv) { cfg.jcPrivate = state.info.priv; saveCfg(); hfSetDot(true); }
      lvSync();
      autoMac(); renderStatus(); renderAdapters(); sendView();
      if (!was && state.agent) { pwUp(); renderStatus(); }
      if (pw.on && !state.agent && pw.helpers === 0 && state.helpers.length) pwSend();
      break;
    }
    case 'cur': moveCur(m.x, m.y); break;
    case 'toast': toast(m.text); break;
    case 'jcr': jcReply(m); break;
    case 'lv': lvMsg(m.m || {}); break;
    case 'clip': onClip(m.text); break;
    case 'wake_sent':
      if (!pw.on) break;
      if (!m.helpers && pw.helpers !== 0) jcAdd('jc', 'হেল্পার এখনও অনলাইনে নেই। এলেই নিজে থেকে সিগন্যাল পাঠাব।');
      pw.helpers = m.helpers; if (!m.helpers) pw.ack = false; renderStatus();
      break;
    case 'wake_ack':
      if (m.ok && pw.on) { pw.ack = true; renderStatus(); }
      if (!m.ok) toast(`${m.name}: ${m.error || 'wake failed'}`, 3500);
      break;
  }
}
function autoMac() {
  const list = (state.info && state.info.adapters) || [];
  if (!list.length) return;
  const best = list.find((a) => /ethernet|lan/i.test(a.name) && normMac(a.mac)) || list.find((a) => normMac(a.mac));
  if (best && normMac(best.mac) !== normMac(cfg.mac) && !cfg.macManual) {
    cfg.mac = normMac(best.mac); saveCfg();
  }
}
function renderStatus() {
  $('#pcDot').classList.toggle('on', state.agent);
  $('#pcDot').classList.toggle('wait', pw.on && !state.agent);
  $('#pcLabel').textContent = !authed && !isQuiet() ? 'CHECKING…' : pw.on && !state.agent ? `STARTING ${Math.round((Date.now() - pw.t0) / 1000)}s` : state.agent ? ('PC ' + (state.agentName || 'ONLINE')).toUpperCase().slice(0, 14) : 'PC OFF';
  $('#pcLabel').parentElement.classList.toggle('ok', state.agent);
  const h = state.helpers.length;
  $('#hlpLabel').textContent = `${h} HLP`;
  $('#hlpLabel').classList.toggle('ok', h > 0);
  $('#lat').textContent = authed ? `${lat == null ? '--' : lat + 'ms'}` : 'OFF';
  $('#lat').classList.toggle('ok', authed);
  updateEmpty();
}

/* ===== PC on: signal -> starting (seconds) -> on. Sent again every 20 s until the PC is there, also when the helper comes online late ===== */
const pw = { on: false, t0: 0, sent: 0, helpers: -1, ack: false, asked: 0, up: 0, say: null, timer: 0 };
function pwSend() { pw.sent = Date.now(); tx({ t: 'wake', mac: normMac(cfg.mac), id: String(pw.sent) }); }
function pcOn(say) {
  if (state.agent) { tx({ t: 'wake', mac: normMac(cfg.mac), id: String(Date.now()) }); return toast('PC is already on ✓', 3000); }
  Object.assign(pw, { on: true, t0: Date.now(), helpers: -1, ack: false, asked: Date.now(), up: 0, say });
  pwSend(); clearInterval(pw.timer); pw.timer = setInterval(pwTick, 1000); renderStatus();
}
function pwTick() {
  if (!pw.on) return clearInterval(pw.timer);
  const now = Date.now();
  if (now - pw.t0 > 180000) {
    pw.on = false; clearInterval(pw.timer); renderStatus(); buzz([200, 100, 200]);
    const no = pw.helpers > 0 ? 'সিগন্যাল গেছে, কিন্তু পিসি চালু হয়নি। কারেন্ট আর ল্যান ক্যাবল দেখো।' : 'হেল্পার অনলাইনে আসেনি, তাই পিসি চালু করা গেল না। বাসার ওয়াইফাই আর হেল্পার দেখো।';
    toast('PC did not start', 5000); return (pw.say || ((t) => jcAdd('jc', t)))(no);
  }
  if (now - pw.sent > (pw.helpers > 0 ? 20000 : 5000)) pwSend();
  renderStatus();
}
function pwText() {
  const sec = Math.round((Date.now() - pw.t0) / 1000), usual = LS.get('bootSec') | 0;
  if (pw.helpers === 0) return `WAITING FOR HELPER… ${sec}s`;
  if (!pw.ack) return `SENDING SIGNAL… ${sec}s`;
  return `SIGNAL SENT ✓ PC STARTING… ${sec}s` + (usual ? ` (usually ${usual}s)` : '');
}
function pwUp() { // the PC is on, long before its monitor shows a picture
  const now = Date.now();
  if (!pw.asked || now - pw.asked > 900000) return;
  if (pw.on) LS.set('bootSec', String(Math.round((now - pw.t0) / 1000)));
  pw.on = false; pw.asked = 0; pw.up = now; clearInterval(pw.timer);
  toast('PC IS ON ✓', 6000); buzz([80, 60, 80, 60, 200]); chime();
  jcAdd('jc', 'পিসি চালু হয়ে গেছে।'); setTimeout(renderStatus, 12100);
}
function chime() { // two soft notes
  try {
    const c = new (window.AudioContext || window.webkitAudioContext)();
    [660, 990].forEach((f, i) => {
      const o = c.createOscillator(), g = c.createGain(), t = c.currentTime + i * 0.18;
      o.frequency.value = f; g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.18, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
      o.connect(g).connect(c.destination); o.start(t); o.stop(t + 0.4);
    });
    setTimeout(() => c.close().catch(() => {}), 1200);
  } catch {}
}

/* ================= live PC screen ================= */
const cv = $('#scr');
const cx2 = cv.getContext ? cv.getContext('2d') : null;
let frame = null, reg = null, cur = null, disp = null, dirty = true;
let vz = 1, vpx = 0, vpy = 0; // client zoom + pan (light, no extra data)
let decoding = false, latest = null, fpsCount = 0, wasViewing = false;

function viewWanted() {
  return cfg.live && authed && state.agent && document.visibilityState === 'visible';
}
function loupeCrop() {
  if (!cfg.loupe) return 0;
  const r = cv.getBoundingClientRect();
  const sw = (reg && reg.sw) || 1920, sh = (reg && reg.sh) || 1080;
  const sc = Math.min(r.width / sw, r.height / sh) || 0.2;   // css px per screen px in the fixed picture
  return Math.max(80, Math.min(600, Math.round((2 * cfg.lr) / (sc * cfg.lz))));
}
function sendView() {
  const want = viewWanted();
  if (want) {
    const q = QUAL[cfg.qual] || QUAL[1];
    const mv = !!(document.fullscreenElement || document.webkitFullscreenElement);
    tx({ t: 'view', on: true, z: 1, auto: false, w: mv ? Math.max(q.w, 1280) : q.w, q: mv ? Math.max(q.q, 62) : q.q, fps: mv ? 20 : q.fps, lc: loupeCrop(), d: detailRegion(), sid });
  } else if (wasViewing) {
    tx({ t: 'view', on: false });
  }
  wasViewing = want;
}
setInterval(sendView, 2000);
/* zoomed in: ask the PC for a sharp crop of exactly the visible part (screen px), sized to the phone's real pixels */
function detailRegion() {
  if (vz <= 1.01 || !frame || !reg) return null;
  const W = cv.width, H = cv.height;
  const s = Math.min(W / frame.width, H / frame.height);
  const dw = frame.width * s, dh = frame.height * s, ox = (W - dw) / 2, oy = (H - dh) / 2;
  const toS = (X, Y) => { const x = (X - vpx) / vz, y = (Y - vpy) / vz; return [reg.rx + ((x - ox) / dw) * reg.rw, reg.ry + ((y - oy) / dh) * reg.rh]; };
  let [x0, y0] = toS(0, 0), [x1, y1] = toS(W, H);
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
  x1 = Math.min(reg.sw, Math.ceil(x1)); y1 = Math.min(reg.sh, Math.ceil(y1));
  if (x1 - x0 < 32 || y1 - y0 < 32) return null;
  return [x0, y0, x1 - x0, y1 - y0, Math.min(1800, Math.round(W))];
}
let svT = 0;
function sendViewSoon() { if (svT) return; svT = setTimeout(() => { svT = 0; sendView(); }, 120); }

function clearScreen() {
  try { frame && frame.close && frame.close(); } catch {}
  frame = null; reg = null; cur = null; pcCur = null; disp = null; latest = null; loupeImg = null; detailImg = null; dirty = true;
  updateEmpty();
}
function updateEmpty() {
  const el = $('#scrEmpty');
  let txt = '';
  if (!authed && !isQuiet()) txt = 'CONNECTING…';
  else if (!state.agent) txt = pw.on ? pwText() : 'PC OFFLINE';
  else if (!frame && Date.now() - pw.up < 12000) txt = 'PC IS ON ✓';
  else if (!cfg.live) txt = 'SCREEN OFF';
  else if (!frame) txt = 'WAITING FOR PC SCREEN…';
  el.textContent = txt;
  el.classList.toggle('off', !txt);
}

function onFrame(buf) {
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < 24) return;
  const dv = new DataView(buf);
  if (dv.getUint8(0) === 0x4c) return onLoupe(buf); // 'L' = zoom-circle crop
  if (dv.getUint8(0) === 0x44) return onDetail(buf); // 'D' = sharp crop of the zoomed area
  if (dv.getUint8(0) !== 0x46) return; // 'F'
  const ver = dv.getUint8(1); // '1' = 18-byte header, '2' = 22-byte header with cursor at capture time
  if (ver !== 0x31 && ver !== 0x32) return;
  const seq = dv.getUint32(2, true);
  tx({ t: 'fack', s: seq }); // ack at once: the agent may send the next frame while we decode
  fpsCount++;
  const hl = ver === 0x32 ? 22 : 18;
  latest = {
    reg: { rx: dv.getUint16(6, true), ry: dv.getUint16(8, true), rw: dv.getUint16(10, true) || 1, rh: dv.getUint16(12, true) || 1,
           sw: dv.getUint16(14, true) || 1, sh: dv.getUint16(16, true) || 1 },
    fcur: ver === 0x32 ? { x: dv.getUint16(18, true), y: dv.getUint16(20, true) } : null,
    jpg: buf.slice(hl),
  };
  decode();
}
let detailImg = null, detailBusy = false, detailLatest = null;
function onDetail(buf) {
  const dv = new DataView(buf);
  detailLatest = { rx: dv.getUint16(6, true), ry: dv.getUint16(8, true), rw: dv.getUint16(10, true) || 1, rh: dv.getUint16(12, true) || 1, jpg: buf.slice(18) };
  if (detailBusy) return;
  detailBusy = true;
  (async () => {
    while (detailLatest) {
      const f = detailLatest; detailLatest = null;
      try {
        const bmp = await createImageBitmap(new Blob([f.jpg], { type: 'image/jpeg' }));
        try { detailImg && detailImg.bmp.close && detailImg.bmp.close(); } catch {}
        detailImg = vz > 1.01 ? { bmp, rx: f.rx, ry: f.ry, rw: f.rw, rh: f.rh } : null; dirty = true;
      } catch {}
    }
    detailBusy = false;
  })();
}
let loupeImg = null, loupeBusy = false, loupeLatest = null;
function onLoupe(buf) {
  const dv = new DataView(buf);
  loupeLatest = { rx: dv.getUint16(6, true), ry: dv.getUint16(8, true), rw: dv.getUint16(10, true) || 1, rh: dv.getUint16(12, true) || 1, jpg: buf.slice(18) };
  if (loupeBusy) return;
  loupeBusy = true;
  (async () => {
    while (loupeLatest) {
      const f = loupeLatest; loupeLatest = null;
      try {
        const bmp = await createImageBitmap(new Blob([f.jpg], { type: 'image/jpeg' }));
        try { loupeImg && loupeImg.bmp.close && loupeImg.bmp.close(); } catch {}
        loupeImg = { bmp, rx: f.rx, ry: f.ry, rw: f.rw, rh: f.rh }; dirty = true;
      } catch {}
    }
    loupeBusy = false;
  })();
}
async function decode() {
  if (decoding) return;
  decoding = true;
  while (latest) {
    const f = latest; latest = null;
    try {
      const bmp = await createImageBitmap(new Blob([f.jpg], { type: 'image/jpeg' }));
      try { frame && frame.close && frame.close(); } catch {}
      frame = bmp; reg = f.reg; dirty = true;
      if (f.fcur && reg.sw / reg.rw > 1.05) { cur = f.fcur; disp = { x: f.fcur.x, y: f.fcur.y }; } // zoomed: cursor locked to the picture
      updateEmpty();
    } catch {}
  }
  decoding = false;
}

function sizeCanvas() {
  const r = cv.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  cv.width = Math.max(2, Math.round(r.width * dpr));
  cv.height = Math.max(2, Math.round(r.height * dpr));
  dirty = true;
}
/* The PC sends cursor positions in steps; the phone glides between them.
   Zoomed in, the picture stays where the user put it and the cursor comes to it: pinching or panning carries the
   cursor along, and the trackpad moves it inside the visible part only. */
let pcCur = null, steerT = 0, lastT = 0;
function moveCur(x, y) { pcCur = { x, y }; }
function fit() {
  const W = cv.width, H = cv.height, s = Math.min(W / frame.width, H / frame.height);
  const dw = frame.width * s, dh = frame.height * s;
  return { W, H, dw, dh, ox: (W - dw) / 2, oy: (H - dh) / 2 };
}
const curPx = (f, p) => [f.ox + ((p.x - reg.rx) / reg.rw) * f.dw, f.oy + ((p.y - reg.ry) / reg.rh) * f.dh];
const steers = () => vz > 1.01 && !!frame && !!reg && !!cur;
const viewPt = (f, p) => { const [x, y] = curPx(f, p); return [vpx + x * vz, vpy + y * vz]; };
/* put the PC cursor under the canvas point X,Y (kept a little inside the visible picture) */
function steerTo(X, Y, now) {
  const f = fit(), m = 0.02;
  clampPan(f.W, f.H, f.dw, f.dh, f.ox, f.oy);
  X = Math.min(f.W * (1 - m), Math.max(f.W * m, X)); Y = Math.min(f.H * (1 - m), Math.max(f.H * m, Y));
  const x = Math.round(reg.rx + (((X - vpx) / vz - f.ox) / f.dw) * reg.rw), y = Math.round(reg.ry + (((Y - vpy) / vz - f.oy) / f.dh) * reg.rh);
  const nx = Math.min(reg.sw - 1, Math.max(0, x)), ny = Math.min(reg.sh - 1, Math.max(0, y));
  steerT = performance.now(); dirty = true;
  if (!cur || nx !== cur.x || ny !== cur.y) { cur = { x: nx, y: ny }; tx({ t: 'abs', x: (nx + 0.5) / (reg.sw - 1), y: (ny + 0.5) / (reg.sh - 1) }); }
  if (now) disp = { x: cur.x, y: cur.y }; // moves with the picture, no lag
}
/* trackpad while zoomed: dx,dy in PC pixels, a bit finer than at 1x */
let restX = 0, restY = 0;
function steerBy(dx, dy) {
  const f = fit(), k = 1 / Math.sqrt(vz);
  restX += dx * k; restY += dy * k;
  const ix = Math.trunc(restX), iy = Math.trunc(restY); restX -= ix; restY -= iy;
  if (ix || iy) steerTo(...viewPt(f, { x: cur.x + ix, y: cur.y + iy }));
}
function glide(dt) {
  if (pcCur && performance.now() - steerT > 500 && (!cur || cur.x !== pcCur.x || cur.y !== pcCur.y)) cur = pcCur; // the PC's own mouse, or JC, moved it
  if (!cur) return;
  if (!disp) { disp = { x: cur.x, y: cur.y }; dirty = true; }
  else if (disp.x !== cur.x || disp.y !== cur.y) {
    const k = 1 - Math.exp(-dt / 35), dx = cur.x - disp.x, dy = cur.y - disp.y;
    disp = Math.hypot(dx, dy) < 0.4 ? { x: cur.x, y: cur.y } : { x: disp.x + dx * k, y: disp.y + dy * k };
    dirty = true;
  }
}
function drawCursor(c, px, py, u) {
  const s = 0.8 * u;
  c.save();
  c.translate(px, py);
  c.beginPath();
  c.arc(0, 0, 6 * u, 0, 6.2832);
  c.strokeStyle = cfg.accent; c.lineWidth = 1.2 * u; c.stroke();
  c.beginPath();
  [[0, 0], [0, 17], [4.5, 13], [8, 21], [11, 19.5], [7.5, 12], [13, 12]].forEach(([x, y], i) => (i ? c.lineTo(x * s, y * s) : c.moveTo(x * s, y * s)));
  c.closePath();
  c.fillStyle = '#fff'; c.fill();
  c.lineWidth = 1.2 * u; c.strokeStyle = '#000'; c.lineJoin = 'round'; c.stroke();
  c.restore();
}
function render() {
  if (!cx2) return;
  const W = cv.width, H = cv.height, u = W / Math.max(1, cv.getBoundingClientRect().width || W);
  cx2.fillStyle = '#000'; cx2.fillRect(0, 0, W, H);
  if (!frame || !reg) return;
  const s = Math.min(W / frame.width, H / frame.height);
  const dw = frame.width * s, dh = frame.height * s, ox = (W - dw) / 2, oy = (H - dh) / 2;
  clampPan(W, H, dw, dh, ox, oy);
  cx2.save();
  cx2.translate(vpx, vpy); cx2.scale(vz, vz);
  cx2.imageSmoothingQuality = 'high';
  cx2.drawImage(frame, ox, oy, dw, dh);
  if (vz > 1.01 && detailImg) {
    const d = detailImg;
    cx2.drawImage(d.bmp, ox + ((d.rx - reg.rx) / reg.rw) * dw, oy + ((d.ry - reg.ry) / reg.rh) * dh, (d.rw / reg.rw) * dw, (d.rh / reg.rh) * dh);
  }
  if (disp) {
    const px = ox + ((disp.x - reg.rx) / reg.rw) * dw, py = oy + ((disp.y - reg.ry) / reg.rh) * dh;
    const qx = Math.min(Math.max(px, ox + 2), ox + dw - 2), qy = Math.min(Math.max(py, oy + 2), oy + dh - 2);
    if (cfg.loupe && loupeImg) {
      const R = cfg.lr * u, k = (dw / reg.sw) * cfg.lz;       // device px per screen px inside the circle
      cx2.save();
      cx2.beginPath(); cx2.arc(qx, qy, R, 0, 6.2832); cx2.clip();
      cx2.fillStyle = '#000'; cx2.fill();
      cx2.imageSmoothingQuality = 'high';
      cx2.drawImage(loupeImg.bmp, qx + (loupeImg.rx - disp.x) * k, qy + (loupeImg.ry - disp.y) * k, loupeImg.rw * k, loupeImg.rh * k);
      cx2.restore();
      cx2.beginPath(); cx2.arc(qx, qy, R, 0, 6.2832);
      cx2.strokeStyle = cfg.accent; cx2.lineWidth = 1 * u; cx2.stroke();
    }
  }
  cx2.restore();
  if (disp) { // drawn outside the zoom, so the pointer keeps one size at every zoom level
    const [px, py] = curPx({ ox, oy, dw, dh }, disp);
    const qx = Math.min(Math.max(px, ox + 2), ox + dw - 2), qy = Math.min(Math.max(py, oy + 2), oy + dh - 2);
    drawCursor(cx2, vpx + qx * vz, vpy + qy * vz, u);
  }
}
function clampPan(W, H, dw, dh, ox, oy) {
  if (vz <= 1.001) { vz = 1; vpx = 0; vpy = 0; return; }
  // keep the scaled picture covering the viewport (no black gaps)
  const minX = W - (ox + dw) * vz, maxX = -ox * vz;
  const minY = H - (oy + dh) * vz, maxY = -oy * vz;
  // an axis where the picture is still smaller than the view stays centred
  vpx = minX > maxX ? (minX + maxX) / 2 : Math.min(maxX, Math.max(minX, vpx));
  vpy = minY > maxY ? (minY + maxY) / 2 : Math.min(maxY, Math.max(minY, vpy));
}
function loop() {
  requestAnimationFrame(loop);
  const now = performance.now(), dt = Math.min(100, now - lastT); lastT = now;
  glide(dt);
  if (!dirty) return;
  dirty = false;
  render(); renderView();
  const key = vz > 1.01 ? Math.round(vz * 20) + ':' + Math.round(vpx / 8) + ':' + Math.round(vpy / 8) : '1';
  if (key !== loop.vk) { loop.vk = key; if (vz <= 1.01) detailImg = null; sendViewSoon(); }
}
setInterval(() => { $('#hFps').textContent = fpsCount + ' FPS'; fpsCount = 0; }, 1000);
if (window.ResizeObserver) new ResizeObserver(sizeCanvas).observe($('#scrBox'));

window.addEventListener('resize', sizeCanvas);

/* ===== touch on the live screen: tap = click there, drag = move cursor, pinch = zoom ===== */
(function screenTouch() {
  const box = $('#scrBox');
  if (!box) return;
  // undo the client zoom/pan: canvas CSS px -> screen fraction (0..1)
  function toScreen(clientX, clientY) {
    if (!reg || !frame) return null;
    const r = cv.getBoundingClientRect();
    const u = cv.width / Math.max(1, r.width);                 // device px per CSS px
    let X = (clientX - r.left) * u, Y = (clientY - r.top) * u;  // device px
    X = (X - vpx) / vz; Y = (Y - vpy) / vz;                     // undo zoom+pan
    const s = Math.min(cv.width / frame.width, cv.height / frame.height);
    const dw = frame.width * s, dh = frame.height * s;
    const ox = (cv.width - dw) / 2, oy = (cv.height - dh) / 2;
    const fx = (X - ox) / dw, fy = (Y - oy) / dh;
    if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null;
    const sx = (reg.rx + fx * reg.rw) / reg.sw, sy = (reg.ry + fy * reg.rh) / reg.sh;
    return { x: Math.min(Math.max(sx, 0), 1), y: Math.min(Math.max(sy, 0), 1) };
  }
  const tp = new Map();
  let start = null, t0 = 0, moved = false;
  let pinch0 = 0, vz0 = 1, mid0 = null, lastAbs = 0, hold = null;
  const handZoom = () => cfg.handZoom !== false;
  box.addEventListener('touchstart', (e) => {
    if (!cfg.live || !state.agent || !frame) return;
    for (const t of e.changedTouches) tp.set(t.identifier, { x: t.clientX, y: t.clientY });
    if (tp.size === 1) hold = cur && vz > 1.01 ? viewPt(fit(), cur) : null; // panning keeps the cursor at this spot of the phone screen
    if (tp.size === 1) { const t = e.touches[0]; start = { x: t.clientX, y: t.clientY, px: t.clientX, py: t.clientY }; moved = false; t0 = performance.now(); }
    else if (tp.size === 2 && handZoom()) {
      const [a, b] = [...e.touches];
      pinch0 = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); vz0 = vz;
      mid0 = { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 }; moved = true;
    }
    e.preventDefault();
  }, { passive: false });
  box.addEventListener('touchmove', (e) => {
    if (!tp.size) return;
    e.preventDefault();
    const r = cv.getBoundingClientRect(), u = cv.width / Math.max(1, r.width);
    if (e.touches.length >= 2 && pinch0 && handZoom()) {
      const [a, b] = [...e.touches];
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const mid = { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
      let nz = Math.min(4, Math.max(1, vz0 * (d / pinch0)));
      if (nz < 1.08) nz = 1;
      // zoom around the pinch midpoint, and pan with the fingers
      const mx = (mid0.x - r.left) * u, my = (mid0.y - r.top) * u;
      vpx = mx - ((mx - vpx) / vz) * nz + (mid.x - mid0.x) * u;
      vpy = my - ((my - vpy) / vz) * nz + (mid.y - mid0.y) * u;
      vz = nz; mid0 = mid; dirty = true;
      hold = [(mid.x - r.left) * u, (mid.y - r.top) * u];
      if (cur) steerTo(hold[0], hold[1], true); // the cursor comes to the place being zoomed
      return;
    }
    const t = e.touches[0];
    if (!start) return;
    if (Math.hypot(t.clientX - start.x, t.clientY - start.y) > 8) moved = true;
    if (!moved) return;
    if (vz > 1.01) {
      // zoomed: one finger pans the picture
      vpx += (t.clientX - start.px) * u; vpy += (t.clientY - start.py) * u; dirty = true;
      if (hold && cur) steerTo(hold[0], hold[1], true);
      start.px = t.clientX; start.py = t.clientY;
    } else {
      // not zoomed: one finger drags the cursor
      const nowT = performance.now();
      if (nowT - lastAbs > 30) { lastAbs = nowT; const p = toScreen(t.clientX, t.clientY); if (p) tx({ t: 'abs', x: p.x, y: p.y }); }
    }
  }, { passive: false });
  function up(e) {
    for (const t of e.changedTouches) tp.delete(t.identifier);
    if (tp.size) {
      const t = e.touches[0];
      if (t && start) { start.px = t.clientX; start.py = t.clientY; start.x = t.clientX; start.y = t.clientY; }
      pinch0 = 0; mid0 = null; moved = true;
      return;
    }
    if (!moved && start && performance.now() - t0 < 350) {
      const p = toScreen(start.x, start.y);
      if (p) { tx({ t: 'abs', x: p.x, y: p.y }); setTimeout(() => tx({ t: 'c', b: 'l', n: 1 }), 25); buzz(8); }
    }
    start = null; pinch0 = 0; mid0 = null;
  }
  box.addEventListener('touchend', up);
  box.addEventListener('touchcancel', up);
})();


/* screen zoom (client-side, light) */
function renderView() {
  const h = $('#hZoom');
  const z = Math.round(vz * 10) / 10;
  h.textContent = 'ZOOM ' + (z > 1 ? z : 1) + '×';
  h.classList.toggle('on', vz > 1.01);
}
function setLoupe(on) {
  cfg.loupe = on; saveCfg(); if (!on) loupeImg = null; dirty = true; renderView(); sendView();
  const c = $('#cLoupe'); if (c) c.checked = on;
}
/* button zoom: 1x -> 2x -> 3x -> 1x (the picture zooms around the cursor; no circle following the mouse) */
$('#hZoom').addEventListener('click', () => {
  const Z = [1, 2, 3];
  const cur = Math.max(1, Math.round(vz));
  const nz = Z[(Z.indexOf(cur) + 1) % Z.length];
  // the cursor goes to the middle; without one, zoom around the centre
  if (disp && frame && reg) {
    const [px, py] = curPx(fit(), disp);
    vpx = cv.width / 2 - px * nz; vpy = cv.height / 2 - py * nz;
  } else {
    const cxp = cv.width / 2, cyp = cv.height / 2;
    vpx = cxp - ((cxp - vpx) / vz) * nz;
    vpy = cyp - ((cyp - vpy) / vz) * nz;
  }
  vz = nz; if (vz <= 1.01) { vz = 1; vpx = vpy = 0; }
  dirty = true; renderView(); buzz(10);
});
/* movie mode: full screen, landscape, smoother picture */
$('#hFull').addEventListener('click', async () => {
  const box = $('#scrArea');
  try {
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else {
      await (box.requestFullscreen || box.webkitRequestFullscreen).call(box, { navigationUI: 'hide' });
      try { await screen.orientation.lock('landscape'); } catch {}
    }
  } catch { toast('Full screen ei browser-e hoy na'); }
});
['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => document.addEventListener(ev, () => {
  const on = !!(document.fullscreenElement || document.webkitFullscreenElement);
  $('#hFull').textContent = on ? '✕ EXIT' : '⛶ FULL';
  $('#scrArea').classList.toggle('full', on);
  (on ? $('#scrArea') : pad).appendChild($('.hud')); // full screen shows only the picture area, so the buttons go along
  if (!on) { try { screen.orientation.unlock(); } catch {} }
  sizeCanvas(); sendView();
}));

/* ================= trackpad ================= */
const pad = $('#pad');
const ptrs = new Map();
let g = null;
let selMode = false;
let accX = 0, accY = 0, scX = 0, scY = 0, raf = 0;

function flush() {
  raf = 0;
  const x = Math.trunc(accX), y = Math.trunc(accY);
  if (x || y) { if (steers()) steerBy(x, y); else tx({ t: 'm', x, y }); accX -= x; accY -= y; }
  const sx = Math.trunc(scX), sy = Math.trunc(scY);
  if (sx || sy) { tx({ t: 'sc', x: sx, y: sy }); scX -= sx; scY -= sy; }
}
const schedule = () => { if (!raf) raf = requestAnimationFrame(flush); };
pad.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.mode-chip, .hud button')) return;
  e.preventDefault();
  try { pad.setPointerCapture(e.pointerId); } catch {}
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY });
  if (ptrs.size === 1) {
    g = { t0: performance.now(), moved: false, max: 1, drag: false, lp: 0 };
    if (selMode) { g.drag = true; tx({ t: 'md', b: 'l' }); pad.classList.add('drag'); }
    else g.lp = setTimeout(() => {
      if (g && !g.moved && ptrs.size === 1) {
        g.drag = true; tx({ t: 'md', b: 'l' }); buzz(20); pad.classList.add('drag');
      }
    }, 380);
  } else if (g) {
    g.max = Math.max(g.max, ptrs.size);
    clearTimeout(g.lp);
    if (g.drag) { g.drag = false; tx({ t: 'mu', b: 'l' }); pad.classList.remove('drag'); }
  }
  pad.classList.add('touch');
});

pad.addEventListener('pointermove', (e) => {
  const p = ptrs.get(e.pointerId);
  if (!p || !g) return;
  e.preventDefault();
  const dx = e.clientX - p.x, dy = e.clientY - p.y;
  p.x = e.clientX; p.y = e.clientY;
  if (!g.moved && Math.hypot(e.clientX - p.sx, e.clientY - p.sy) > 8) { g.moved = true; clearTimeout(g.lp); }
  if (ptrs.size === 1 && g.max === 1) {
    {
      const sp = Math.hypot(dx, dy);
      const gain = cfg.sens * Math.min(1 + sp * 0.12, 4.5);
      accX += dx * gain; accY += dy * gain; schedule();
    }
  } else if (ptrs.size >= 2) {
    const k = (cfg.natural ? -1 : 1) * 3.6 * cfg.scroll / ptrs.size;
    scX += dx * k; scY += dy * k; schedule();
  }
});

function endPtr(e) {
  const p = ptrs.get(e.pointerId);
  if (!p) return;
  ptrs.delete(e.pointerId);
  try { pad.releasePointerCapture(e.pointerId); } catch {}
  if (!g || ptrs.size) return;
  clearTimeout(g.lp);
  const dt = performance.now() - g.t0;
  if (g.drag) { tx({ t: 'mu', b: 'l' }); pad.classList.remove('drag'); }
  else if (cfg.tap && !g.moved && dt < 280 && e.type === 'pointerup') {
    if (g.max === 1) { tx({ t: 'c', b: 'l', n: 1 }); buzz(6); }
    else if (g.max === 2) { tx({ t: 'c', b: 'r', n: 1 }); buzz(10); }
    else { tx({ t: 'c', b: 'm', n: 1 }); buzz(10); }
  }
  g = null;
  pad.classList.remove('touch');
}
pad.addEventListener('pointerup', endPtr);
pad.addEventListener('pointercancel', endPtr);
pad.addEventListener('lostpointercapture', endPtr);

/* ================= quick actions ================= */
function holdBtn(el, b) {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { el.setPointerCapture(e.pointerId); } catch {}
    el.classList.add('on'); tx({ t: 'md', b }); buzz(8);
  });
  const up = () => { if (el.classList.contains('on')) { el.classList.remove('on'); tx({ t: 'mu', b }); } };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
}
holdBtn($('#bL'), 'l');
holdBtn($('#bR'), 'r');

function tap(el, fn) {
  el.addEventListener('pointerdown', (e) => { e.preventDefault(); buzz(8); fn(); });
}
tap($('#bCopy'), () => tx({ t: 'copy' }));
tap($('#bPaste'), () => tx({ t: 'paste' }));
tap($('#bAll'), () => tx({ t: 'k', k: 'a', mods: ['ctrl'] }));
tap($('#bSel'), () => {
  selMode = !selMode; $('#bSel').classList.toggle('on', selMode);
  toast(selMode ? 'SELECT ON: drag on trackpad to select text' : 'SELECT OFF', 1200);
});
tap($('#bPrt'), () => tx({ t: 'k', k: 'printscreen', mods: [] }));

async function onClip(text) {
  if (!text) return toast('Copied on PC (clipboard empty or not text)');
  try { await navigator.clipboard.writeText(text); toast('Copied to phone: ' + text.replace(/\s+/g, ' ').slice(0, 40)); }
  catch { toast('Copied on PC (phone clipboard blocked)'); }
}
function setKb(show) {
  $('main').classList.toggle('nokb', !show);
  $('#kbShow').hidden = show;
}
$('#bKbToggle').addEventListener('click', () => setKb(false));
$('#kbShow').addEventListener('click', () => setKb(true));

/* ================= virtual keyboard ================= */
const kb = $('#kb');
const mods = { ctrl: false, alt: false, win: false, shift: false };
let caps = false, lastShift = 0, layer = 'abc';
const chars = (s) => s.split('');
const BOTTOM = ['ctrl', 'alt', 'win', 'space', 'enter'];
const LAYERS = {
  abc: [
    chars("`-=[];',./"),
    chars('qwertyuiop'),
    ['gap', ...chars('asdfghjkl'), 'gap'],
    ['shift', ...chars('zxcvbnm'), 'bksp'],
    BOTTOM,
  ],
  num: [
    chars('1234567890'),
    chars('-/:;()$&@"'),
    chars(".,?!'[]{}\\|"),
    chars('<>^%*+=_~#'),
    BOTTOM,
  ],
  sp: [
    ['esc', 'tab', 'caps', 'del', 'ins', 'home', 'end', 'pgup'],
    ['pgdn', 'left', 'up', 'down', 'right', 'vold', 'volu', 'mute'],
    Array.from({ length: 12 }, (_, i) => 'f' + (i + 1)),
    ['alttab', 'wind', 'tmgr', 'snip', 'cut', 'undo', 'all', 'play'],
    BOTTOM,
  ],
};
const LABEL = {
  esc: 'Esc', tab: 'Tab', caps: 'Caps', del: 'Del', ins: 'Ins', home: 'Home', end: 'End', pgup: 'PgUp', pgdn: 'PgDn',
  left: '◀', up: '▲', down: '▼', right: '▶', vold: 'Vol−', volu: 'Vol+', mute: 'Mute', play: '⏯',
  alttab: 'Alt+Tab', wind: 'Win+D', tmgr: 'TaskMgr', snip: 'Snip', cut: 'Cut', undo: 'Undo', all: 'All',
  bksp: '⌫', shift: '⇧', enter: 'Enter', space: '', ctrl: 'Ctrl', alt: 'Alt', win: 'Win',
};
const MACRO = new Set(['vold', 'volu', 'mute', 'play', 'alttab', 'wind', 'tmgr', 'snip', 'cut', 'undo', 'all']);
const WIDE = { shift: 'w15', bksp: 'w15', ctrl: 'w15', alt: 'w15', win: 'w15', enter: 'w2', space: 'w4' };
const NAMED = { bksp: 'backspace', del: 'delete', ins: 'insert', caps: 'capslock', pgup: 'pageup', pgdn: 'pagedown',
  vold: 'voldown', volu: 'volup', play: 'playpause' };
const COMBO = {
  alttab: { k: 'tab', mods: ['alt'] }, wind: { k: 'd', mods: ['win'] }, tmgr: { k: 'esc', mods: ['ctrl', 'shift'] },
  snip: { k: 's', mods: ['win', 'shift'] }, cut: { k: 'x', mods: ['ctrl'] }, undo: { k: 'z', mods: ['ctrl'] }, all: { k: 'a', mods: ['ctrl'] },
};
const REPEAT = new Set(['bksp', 'left', 'right', 'up', 'down', 'del', 'space', 'pgup', 'pgdn']);
const MODKEYS = new Set(['ctrl', 'alt', 'win']);

function buildKb() {
  kb.textContent = '';
  LAYERS[layer].forEach((row) => {
    const r = document.createElement('div'); r.className = 'kr';
    row.forEach((k) => r.appendChild(mkKey(k)));
    kb.appendChild(r);
  });
  $$('.tab[data-layer]').forEach((t) => t.classList.toggle('on', t.dataset.layer === layer));
  refreshMods();
}
function mkKey(k) {
  const b = document.createElement('button');
  b.type = 'button';
  if (k === 'gap') { b.className = 'k sp'; b.tabIndex = -1; return b; }
  b.dataset.k = k;
  b.className = 'k ' + (WIDE[k] || '');
  if (k.length === 1) { b.classList.add('ch'); b.textContent = k; }
  else {
    const isF = /^f\d+$/.test(k);
    b.textContent = isF ? k.toUpperCase() : (LABEL[k] ?? k);
    b.classList.add(isF ? 'fn' : MACRO.has(k) ? 'mc' : 'ctl');
    if (MODKEYS.has(k) || k === 'shift') { b.classList.add('mod'); b.dataset.mod = k; }
  }
  let rep = 0, hold = 0;
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    b.classList.add('down'); buzz(5);
    onKey(k);
    if (REPEAT.has(k)) hold = setTimeout(() => { rep = setInterval(() => onKey(k), 55); }, 380);
  });
  const up = () => { b.classList.remove('down'); clearTimeout(hold); clearInterval(rep); };
  b.addEventListener('pointerup', up);
  b.addEventListener('pointercancel', up);
  b.addEventListener('pointerleave', up);
  return b;
}
function refreshMods() {
  $$('#kb .k[data-mod]').forEach((el) => {
    const m = el.dataset.mod;
    el.classList.toggle('on', m === 'shift' ? (mods.shift || caps) : mods[m]);
  });
  kb.classList.toggle('up', mods.shift || caps);
}
function clearSticky() {
  ['ctrl', 'alt', 'win'].forEach((x) => { mods[x] = false; });
  if (!caps) mods.shift = false;
  refreshMods();
}
function onKey(k) {
  if (k === 'shift') {
    const now = Date.now();
    if (caps) { caps = false; mods.shift = false; }
    else if (mods.shift && now - lastShift < 450) caps = true;
    else if (mods.shift) mods.shift = false;
    else mods.shift = true;
    lastShift = now;
    return refreshMods();
  }
  if (MODKEYS.has(k)) { mods[k] = !mods[k]; return refreshMods(); }
  if (COMBO[k]) { tx({ t: 'k', k: COMBO[k].k, mods: [...COMBO[k].mods] }); return clearSticky(); }

  const m = ['ctrl', 'alt', 'win'].filter((x) => mods[x]);
  const shifted = mods.shift || caps;
  if (k.length === 1) {
    if (m.length) tx({ t: 'k', k: k.toLowerCase(), mods: shifted ? [...m, 'shift'] : m });
    else tx({ t: 'txt', s: shifted ? k.toUpperCase() : k });
  } else if (k === 'space' && !m.length && !shifted) {
    tx({ t: 'txt', s: ' ' });
  } else {
    tx({ t: 'k', k: NAMED[k] || k, mods: shifted ? [...m, 'shift'] : m });
  }
  clearSticky();
}
$$('.tab[data-layer]').forEach((t) => t.addEventListener('click', () => { layer = t.dataset.layer; buildKb(); }));

/* phone's own keyboard -> typed on the PC (any language the phone keyboard supports) */
const ghost = $('#ghost');
const SENT = '⁣⁣';
let composing = false;
const resetGhost = () => { ghost.value = SENT; try { ghost.setSelectionRange(SENT.length, SENT.length); } catch {} };
function diffGhost() {
  const v = ghost.value;
  const rem = (v.match(/⁣/g) || []).length;
  const back = Math.max(0, SENT.length - rem);
  const ins = v.replace(/⁣/g, '');
  for (let i = 0; i < back; i++) tx({ t: 'k', k: 'backspace', mods: [] });
  if (ins) tx({ t: 'txt', s: ins });
  resetGhost();
}
ghost.addEventListener('compositionstart', () => { composing = true; });
ghost.addEventListener('compositionend', () => { composing = false; diffGhost(); });
ghost.addEventListener('input', () => { if (!composing) diffGhost(); });
ghost.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); tx({ t: 'k', k: 'enter', mods: [] }); }
});
$('#bNative').addEventListener('pointerdown', (e) => {
  e.preventDefault(); resetGhost(); ghost.focus();
});

/* ================= JC assistant ================= */
const jcLog = $('#jcLog'), jcIn = $('#jcIn');
function jcAdd(kind, text) {
  const d = document.createElement('div');
  d.className = 'jc-m ' + kind; d.textContent = text;
  jcLog.appendChild(d); jcLog.scrollTop = jcLog.scrollHeight;
  while (jcLog.children.length > 40) jcLog.removeChild(jcLog.firstChild);
}
function jcLocal(say) {
  const id = 'L' + Date.now() + Math.random();
  jcMine.add(id);
  jcReply({ id, ok: true, say });
}
function jcSend(q) {
  q = (q || '').trim().slice(0, 300);
  if (!q) return;
  jcAdd('me', q);
  if (lv.mode === 'live') { if (hfSpeaking) lv.skip = lv.n; lvStopSound(); lv.jc = null; lv.typed = true; return tx({ t: 'lv', k: 'text', s: q }); }
  if (jcIsPowerOn(q)) {
    if (state.agent) return jcLocal('পিসি তো এখনই চালু আছে।');
    return jcWake();
  }
  const local = state.agent ? '' : jcOffline(q);
  if (local) return jcLocal(local);
  const id = String(Date.now());
  jcMine.add(id);
  jcTurns.set(id, { t0: performance.now(), stt: vNext });
  vNext = null;
  tx({ t: state.agent ? 'jc' : 'ask', q, id }); // PC off: the relay's AI answers
  setTimeout(() => { if (jcTurns.has(id) && hfOn && !hfSpeaking && !hfHearing) { jcLastSpoken = JC_WAIT; jcSpeak(JC_WAIT); } }, 3000); // a long job: say so instead of silence
}
const JC_WAIT = 'একটু দাঁড়াও, দেখছি।';
const jcTurns = new Map();
/* the usual short replies are fetched once in quiet moments, so they play instantly */
const JC_USUAL = [JC_WAIT, 'হ্যাঁ বলো মুজাহিদ, শুনছি।', 'ঠিক আছে, বাদ দিলাম।', 'ঠিক আছে, করে দিলাম।', 'ভলিউম বাড়িয়ে দিলাম।', 'ভলিউম কমিয়ে দিলাম।', 'মিউট বদলে দিলাম।', 'YouTube খুলেছি।', 'Chrome খুলেছি।', 'Facebook খুলেছি।', 'WhatsApp খুলেছি।', 'Gmail খুলেছি।', 'Google খুলেছি।', 'Claude অ্যাপ খুলেছি।', 'ইউটিউবে খুঁজে দিয়েছি।', 'গুগলে খুঁজে দিয়েছি।', 'নতুন ট্যাব খুলেছি।', 'ট্যাব বন্ধ করেছি।', 'ট্যাবটা বন্ধ করেছি।', '২টা ট্যাব বন্ধ করেছি।', '৩টা ট্যাব বন্ধ করেছি।', '২টা ট্যাব আছে। সবগুলো বন্ধ করব, নাকি একটা? নম্বর বলো।', '৩টা ট্যাব আছে। সবগুলো বন্ধ করব, নাকি একটা? নম্বর বলো।', 'শেষ বন্ধ করা ট্যাবটা আবার খুলেছি।', 'পরের ট্যাবে গেলাম।', 'আগের ট্যাবে গেলাম।', 'উইন্ডো বন্ধ করেছি।', 'মিনিমাইজ করেছি।', 'ডেস্কটপ দেখাচ্ছি।', 'স্ক্রল করেছি।', 'পরেরটা চালালাম।', 'আগেরটা চালালাম।', 'রিফ্রেশ করেছি।', 'পেছনে গেলাম।', 'স্ক্রিনশট নিয়েছি, পিকচার্স ফোল্ডারে আছে।', 'লিখে দিয়েছি।', 'হয়ে গেছে।', 'Downloads ফোল্ডার খুলেছি।', 'Documents ফোল্ডার খুলেছি।', 'VS Code খুলেছি।', 'Visual Studio Code খুলেছি।', 'Google Chrome খুলেছি।', 'পিসি লক করেছি।', 'পিসি বন্ধ করে দেব? হ্যাঁ বলো।', 'বুঝতে পারিনি, আরেকবার বলো।', 'এআই এখন উত্তর দিচ্ছে না, একটু পরে আবার বলো।'];
let jcWarmed = false;
async function jcWarm() {
  if (jcWarmed || cfg.jcServerVoice === false) return;
  jcWarmed = true;
  for (const t of JC_USUAL) {
    try { if (await (await caches.open(SAY_CACHE)).match(sayUrl(t))) continue; } catch {}
    await new Promise((r) => setTimeout(r, 700));
    while (hfOn && (jcTurns.size || hfSpeaking || vadBusy || hfHearing)) await new Promise((r) => setTimeout(r, 1000));
    if (!hfOn) { jcWarmed = false; return; }
    try { await sayAudio(t); } catch {}
  }
}
let vNext = null; // STT timing of the utterance that is about to be sent
const jcMine = new Set();
let jcLastSpoken = '', jcSpeakEnd = 0;
const jcWords = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
/* the mic can hear the phone's own speaker: drop a transcript that is (mostly) JC's last reply */
const YES_NO = /^\s*(হ্যাঁ|হ্যা|জি|জ্বি|জী|হ্যাঁ করো|হ্যাঁ দাও|yes|ha|haa|না|নাহ|থাক|no|na)[\s.,!।]*$/i;
let jcAskT = 0; // JC just asked "… হ্যাঁ বলো"
const jcAnswers = (t) => Date.now() - jcAskT < 60000 && YES_NO.test(t);
function jcIsEcho(t, at) { // at = when this utterance started
  if (jcAnswers(t)) return false; // "হ্যাঁ" is also in JC's own question, but this is the answer
  if ((at || Date.now()) - jcSpeakEnd > 350) return false; // the mic is closed while JC talks, only the tail can leak in
  const a = jcWords(t), b = new Set(jcWords(jcLastSpoken));
  return a.length > 0 && a.filter((w) => b.has(w)).length / a.length >= 0.7;
}
/* "pc on koro / pc open / পিসি চালু" etc. is handled here on the phone: when the PC is off there is no agent to listen */
function jcIsPowerOn(q) {
  const t = q.toLowerCase().replace(/[!?,.;]/g, ' ');
  const pc = /(\bpc\b|computer|laptop|\u09aa\u09bf\u09b8\u09bf|\u0995\u09ae\u09cd\u09aa\u09bf\u0989\u099f\u09be\u09b0)/;
  const on = /(\bon\b|\bopen\b|khulo|kholo|\bkhol\b|chalu|chalao|start|power on|boot|wake|\u0985\u09a8|\u0993\u09aa\u09c7\u09a8|\u099a\u09be\u09b2\u09c1|\u099a\u09be\u09b2\u09be\u0993)/;
  const off = /(shutdown|shut down|off|bondho|bandho|restart|sleep|lock|close|\u09ac\u09a8\u09cd\u09a7|\u0985\u09ab)/;
  return pc.test(t) && on.test(t) && !off.test(t);
}
function jcWake() {
  if (!normMac(cfg.mac)) return jcLocal('পিসির ম্যাক অ্যাড্রেস সেভ নেই। পিসি একবার চালু করে অ্যাপে ঢুকলে নিজেই সেভ হয়।');
  pcOn(jcLocal);
  jcLocal('ওকে, পিসি চালু করছি। চালু হলেই জানাব।');
}
/* light replies that work with the PC OFF (no agent, no AI needed) — wake word, greeting, time */
function jcOffline(q) {
  const t = q.toLowerCase().replace(/[!?,.।]/g, ' ').trim();
  if (/\b(hey|hi|ok|okay|ওকে|হেই)?\s*(jc|জেসি|জিসি)\b/.test(t) && t.split(/\s+/).length <= 3)
    return 'হ্যাঁ বলো মুজাহিদ, আমি শুনছি।';
  if (/^(hi|hello|hey|salam|assalamu|হাই|হ্যালো|সালাম|কি খবর|ki khobor|kemon acho|kemon achis)/.test(t))
    return 'হ্যাঁ বলো মুজাহিদ। পিসি এখন বন্ধ, চালু করতে বলো "পিসি অন করো"।';
  if (/(koyta baje|somoy|time|koy ta baje|সময়|কয়টা বাজে)/.test(t))
    return 'এখন ' + new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }).replace(/[0-9]/g, (d) => '০১২৩৪৫৬৭৮৯'[d]) + ' বাজে।';
  if (/(ke tumi|tumi ke|tomar naam|who are you|তুমি কে|তোমার নাম)/.test(t))
    return 'আমি জেসি, তোমার পিসি অ্যাসিস্ট্যান্ট। পিসি চালু থাকলে পিসির সব কাজ করতে পারি।';
  if (/(dhonnobad|thank|থ্যাঙ্ক|ধন্যবাদ)/.test(t)) return 'স্বাগতম মুজাহিদ।';
  return '';
}

function jcReply(m) {
  if (m.id && !jcMine.has(m.id)) return; // another phone/tab asked: don't log or speak it here
  if (String(m.id || '').startsWith('ai')) { const o = $('#aiOut'); if (o) o.textContent = m.say || ''; toast(m.say || '', 4000); return; }
  const say = m.say || (m.ok ? 'হয়ে গেছে।' : 'হয়নি।');
  jcAdd('jc', say); jcAskT = /হ্যাঁ বলো।?\s*$/.test(say) ? Date.now() : 0;
  const turn = jcTurns.get(m.id); jcTurns.delete(m.id);
  if (turn) { turn.ai = Math.round(performance.now() - turn.t0); turn.agentMs = m.ms || 0; }
  if (!jcIsOpen()) { toast(say, 3500); return; } // JC was closed meanwhile: show it, don't speak
  if (cfg.jcSpeak || hfOn) { jcLastSpoken = say; jcSpeak(say.includes('\n') ? say.split('\n')[0] : say, turn); return; }
  if (turn && turn.stt) vLog(turn, null);
}
let jcAudio = null;
/* the mic is deaf only while sound really plays, not while the reply is still being prepared */
function jcSpeakStart() { hfSpeaking = true; hfSpeakT = Date.now(); if (sr) srStop(); hfSetDot(); }
function jcSpeakDone() { jcSpeakEnd = Date.now() + 250; setTimeout(() => { hfSpeaking = false; micMode(); hfSetDot(); }, 250); }
function jcQuiet() {
  try { if (jcAudio && jcAudio.pause) jcAudio.pause(); } catch {} jcAudio = null;
  try { speechSynthesis.cancel(); } catch {} hfSpeaking = false;
  lvStopSound();
}
/* server voice: relay turns the reply into Bangla script and speaks it (Gemini/Sarvam/Google/Edge). Phone voice = fallback.
   Every line is cached on the phone, so common lines play instantly next time. */
const SAY_CACHE = 'jc-say-v4'; // v4: one voice only, the older recordings had several
try { for (const c of ['jc-say-v1', 'jc-say-v2', 'jc-say-v3']) caches.delete(c); } catch {}
function sayUrl(text, force) {
  text = text.normalize('NFC');
  const en = cfg.jcLang === 'en-US' && !/[\u0980-\u09FF]/.test(text);
  return '/say?text=' + encodeURIComponent(text) + (en ? '&lang=en' : '') + ((force || cfg.jcVoicePick) ? '&p=' + encodeURIComponent(force || cfg.jcVoicePick) : '');
}
async function sayAudio(text, force) {
  text = text.normalize('NFC'); // ড় / য় can be written two ways: same line, same stored voice
  const url = sayUrl(text, force);
  const t0 = performance.now();
  let c = null;
  try { c = await caches.open(SAY_CACHE); const hit = await c.match(url); if (hit) return { blob: await hit.blob(), ms: 0, prov: 'cache', bn: 0, total: Math.round(performance.now() - t0) }; } catch {}
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', signal: AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined });
  if (!r.ok) throw new Error('say ' + r.status);
  const blob = await r.blob();
  const info = { blob, ms: +r.headers.get('x-tts-ms') || 0, bn: +r.headers.get('x-bn-ms') || 0, prov: r.headers.get('x-tts-provider') || '?',
    speak: decodeURIComponent(r.headers.get('x-speak') || ''), total: Math.round(performance.now() - t0) };
  try {
    if (c && blob.size < 600000) {
      await c.put(url, new Response(blob, { headers: { 'content-type': blob.type } }));
      const ks = await c.keys(); for (let i = 0; i < ks.length - 250; i++) await c.delete(ks[i]);
    }
  } catch {}
  return info;
}
/* first sentence + the rest: a short sentence is ready about 2 s sooner, the rest is made while it is being said */
function firstPart(t) {
  const re = /[।?!]\s+/g; let m;
  while ((m = re.exec(t))) if (m.index >= 14 && t.length - re.lastIndex >= 6) return [t.slice(0, m.index + 1), t.slice(re.lastIndex)];
  return [t];
}
function jcSpeak(text, turn) {
  text = (text || '').slice(0, 480);
  if (cfg.jcServerVoice === false) { if (turn && turn.stt) vLog(turn, null); return jcSpeakPhone(text); }
  try { if (jcAudio) { jcAudio.pause(); jcAudio = null; } } catch {}
  try { speechSynthesis.cancel(); } catch {}
  const my = {}; jcAudio = my;
  const [head, rest] = firstPart(text.normalize('NFC'));
  // asked for a little later so the first sentence gets the line to itself
  const more = rest ? new Promise((r) => setTimeout(r, 700)).then(() => sayAudio(rest)).catch(() => null) : null;
  sayAudio(head).then((info) => {
    if (jcAudio !== my) return;
    const a = new Audio(URL.createObjectURL(info.blob));
    jcAudio = a;
    a.onended = async () => {
      URL.revokeObjectURL(a.src);
      const next = more && await more;
      if (jcAudio !== a) return; // stopped, or a newer answer took over
      if (!next) return jcSpeakDone();
      a.onended = () => { URL.revokeObjectURL(a.src); jcSpeakDone(); };
      a.src = URL.createObjectURL(next.blob); // same player: the phone already allowed it to make sound
      a.play().catch(() => { if (jcAudio === a) { jcAudio = null; jcSpeakDone(); } });
    };
    a.onerror = () => { jcAudio = null; jcSpeakDone(); };
    jcSpeakStart();
    a.play().catch(() => { if (jcAudio === a) { jcAudio = null; tagLast('voice blocked by the browser'); jcSpeakDone(); } });
    tagLast(info.prov + ' · ' + info.total + ' ms');
    if (turn) vLog(turn, info);
  }).catch((e) => { const st = $('#jcVStat'); if (st) st.textContent = 'Voice fail: ' + e.message; tagLast('text only · ' + e.message);
    if (jcAudio === my) jcAudio = null; // stay silent: never answer in a different voice
    if (turn && turn.stt) vLog(turn, null); });
}
/* one log line per voice turn, written by the PC agent into agent.log */
function tagLast(txt) { const el = jcLog.lastElementChild; if (el && el.classList.contains('jc')) { let t = el.querySelector('.vt'); if (!t) { t = document.createElement('small'); t.className = 'vt'; el.appendChild(t); } t.textContent = txt; } }
function vLog(turn, info) {
  const o = { t: 'vlog' };
  if (turn.stt) { o.stt = turn.stt.ms; o.sttSrv = turn.stt.srv; o.sec = turn.stt.sec; }
  if (turn.ai != null) { o.ai = turn.ai; o.agent = turn.agentMs; }
  if (info) { o.tts = info.total; o.ttsSrv = info.ms; o.bn = info.bn; o.prov = info.prov; }
  o.total = (o.stt || 0) + (o.ai || 0) + (o.tts || 0);
  if (state.agent) tx(o);
  const st = $('#jcVStat'); if (st) st.textContent = `STT ${o.stt ?? '-'} (${(turn.stt && turn.stt.model) || '-'}) · AI ${o.ai ?? '-'} · TTS ${o.tts ?? '-'} ms (${o.prov || '-'})`;
}
function jcSpeakPhone(sp) {
  if (!('speechSynthesis' in window)) { hfSpeaking = false; return; }
  try {
    speechSynthesis.cancel(); jcSpeakStart();
    const u = new SpeechSynthesisUtterance(sp);
    const isBn = /[\u0980-\u09FF]/.test(sp);
    u.lang = isBn ? 'bn-BD' : (cfg.jcLang === 'en-US' ? 'en-US' : 'en-IN');
    const v = jcPickVoice(isBn);
    if (v) { u.voice = v; u.lang = v.lang; }
    let done = false; const fin = () => { if (!done) { done = true; jcSpeakDone(); } };
    u.onend = fin; u.onerror = fin;
    setTimeout(fin, 1500 + sp.length * 110);
    speechSynthesis.speak(u);
  } catch { hfSpeaking = false; }
}
function jcVoices() { try { return speechSynthesis.getVoices() || []; } catch { return []; } }
function jcPickVoice(bn) {
  const all = jcVoices();
  const want = bn ? cfg.jcVoiceBn : cfg.jcVoiceEn;
  let v = all.find((x) => x.voiceURI === want);
  if (!v) v = all.find((x) => (bn ? /^bn/i : /^en/i).test(x.lang));
  return v || null;
}
function jcFillVoices() {
  if (!$('#jcVoiceBn')) return;
  const all = jcVoices();
  const fill = (sel, re, cur, key) => {
    const list = all.filter((v) => re.test(v.lang));
    sel.innerHTML = '<option value="">Auto</option>' + list.map((v) => `<option value="${v.voiceURI.replace(/"/g, '&quot;')}">${v.name} (${v.lang})</option>`).join('');
    sel.value = list.some((v) => v.voiceURI === cur) ? cur : '';
    sel.onchange = () => { cfg[key] = sel.value; saveCfg(); try { const u = new SpeechSynthesisUtterance(key === 'jcVoiceBn' ? 'আমি জেসি' : 'I am JC'); const v = jcPickVoice(key === 'jcVoiceBn'); if (v) { u.voice = v; u.lang = v.lang; } speechSynthesis.cancel(); speechSynthesis.speak(u); } catch {} };
  };
  fill($('#jcVoiceBn'), /^bn/i, cfg.jcVoiceBn, 'jcVoiceBn');
  fill($('#jcVoiceEn'), /^en/i, cfg.jcVoiceEn, 'jcVoiceEn');
}
try { speechSynthesis.addEventListener('voiceschanged', jcFillVoices); } catch {}
function jcTalkNext() { /* legacy no-op: hands-free engine handles continuous listening */ }
function jcRenderLang() { $('#jcLang').textContent = cfg.jcLang === 'en-US' ? 'EN' : 'BN'; }
function jcIsOpen() { return !$('#sheetJC').hidden; }
/* one button: JC button = open + listen, the wide button (or closing the panel) = off. No wake word, no falling asleep. */
function openJC() {
  if (jcIsOpen()) return;
  openSheet('JC'); jcRenderLang();
  if (!jcLog.children.length) jcAdd('jc', 'আমি জেসি। কী করতে হবে মুজাহিদ, বলো।');
  applyJcChat(); handsFree(true);
}
$('#btnJC').addEventListener('click', openJC);
$('#jcStt') && $('#jcStt').addEventListener('change', (e) => { cfg.sttEngine = e.target.value; saveCfg(); micMode(); });
$('#jcForm').addEventListener('submit', (e) => { e.preventDefault(); jcSend(jcIn.value); jcIn.value = ''; });
$('#jcChips').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) jcSend(b.dataset.q); });
$('#jcLang').addEventListener('click', () => { cfg.jcLang = cfg.jcLang === 'en-US' ? 'bn-BD' : 'en-US'; saveCfg(); jcRenderLang(); });
$('#jcServerVoice') && $('#jcServerVoice').addEventListener('change', (e) => { cfg.jcServerVoice = e.target.checked; saveCfg(); });
$('#jcVoicePick') && $('#jcVoicePick').addEventListener('change', (e) => { cfg.jcVoicePick = e.target.value; saveCfg(); });
$('#jcVoiceTest') && $('#jcVoiceTest').addEventListener('click', async () => {
  const st = $('#jcVStat'), line = 'আসসালামু আলাইকুম মুজাহিদ ভাই, আমি জেসি। আজ ৩টা কাজ বাকি আছে, কোনটা আগে করব?';
  st.textContent = 'testing…';
  try {
    const i = await sayAudio(line, cfg.jcVoicePick || '');
    st.textContent = `${i.prov} · ${i.total} ms${i.speak ? ' · ' + i.speak : ''}`;
    const a = new Audio(URL.createObjectURL(i.blob)); a.play().catch(() => {});
  } catch (e) { st.textContent = 'fail: ' + e.message + ' (Render-e key ache?)'; }
});

/* ===== hands-free voice: while JC is on, everything said is for JC ===== */
let hfSpeakT = 0, hfOn = false, hfSpeaking = false;
const NAME = '(?:(?:hey|hi|hello|ok|okay|হেই|হে|এই|ওকে)[\\s,]+)?(?:jc|j c|jesi|jeshi|jisi|জেসি|জিসি|যেসি|জেছি|জে সি)(?![\\p{L}\\p{M}\\p{N}])[\\s,.!?।]*';
const NAME_ONLY = new RegExp('^\\s*' + NAME + '$', 'iu');
const LEAD_NAME = new RegExp('^\\s*' + NAME, 'iu'); // only the whole name: never cut "Hi" out of "Hindi"
const CLOSING = /^\s*(ok |ওকে )?(thik ache|ঠিক আছে|ar kichu na|আর কিছু না|ar lagbe na|আর লাগবে না|thanks|thank you|ধন্যবাদ|থ্যাংক ইউ)[\s.,!।]*$/i;

function hfSetDot(force) {
  const b = $('#jcMic'); if (!b) return;
  const st = !hfOn ? 'off' : hfSpeaking ? 'talk' : hfHearing ? 'hear' : (vadBusy || jcTurns.size || lv.busy > Date.now()) ? 'busy' : (mic && mic.live) || sr ? 'on' : 'wait';
  if (b.dataset.st === st && force !== true) return;
  b.dataset.st = st; b.setAttribute('aria-pressed', String(hfOn));
  $('#jcState').textContent = { off: 'JC বন্ধ আছে', talk: 'JC বলছে…', hear: 'তোমার কথা শুনছি…', busy: 'কাজ করছি…', on: 'বলো, শুনছি', wait: 'একটু দাঁড়াও, মাইক খুলছে…' }[st] + (cfg.jcPrivate ? ' · গোপন মোড' : '');
  $('#jcTog').textContent = hfOn ? 'বন্ধ করো' : 'চালু করো';
}
function handsFree(on) {
  hfOn = on;
  if (on) { lv.badTill = 0; micMode(); if (!state.agent) jcWarm(); } else { lvOff(); srStop(); stopRec(); clips.length = 0; jcTurns.clear(); vNext = null; jcQuiet(); }
  hfSetDot();
}
/* ===== awake: phone's own Google Bangla recognizer (fast, live text). default: cloud recorder ===== */
const SRC = window.SpeechRecognition || window.webkitSpeechRecognition;
let sr = null, srWant = false, srT0 = 0;
if (cfg.sttV3 !== 1) { cfg.sttEngine = 'cloud'; cfg.jcSpeak = true; cfg.jcServerVoice = true; cfg.jcVoicePick = ''; cfg.sttV3 = 1; saveCfg(); } // cloud STT = no Android recognizer beep
function usePhoneSR() { return !!SRC && cfg.sttEngine === 'phone' && !cfg.jcPrivate; } // the phone's own recognizer is Google's
function micMode() {
  if (!hfOn || document.visibilityState !== 'visible') { lvOff(); srStop(); stopRec(); return; }
  lvSync();
  if (usePhoneSR() && !lv.mode) {
    stopRec();
    if (hfSpeaking) srStop(); else srStart();
  } else { srStop(); startRec(); }
}
function srStart() {
  srWant = true;
  if (sr) return;
  const r = new SRC();
  r.lang = cfg.jcLang === 'en-US' ? 'en-US' : 'bn-BD';
  r.interimResults = true; r.continuous = true; r.maxAlternatives = 1;
  const inp = $('#jcIn');
  r.onstart = () => { srT0 = performance.now(); hfSetDot(); };
  r.onresult = (e) => {
    let fin = '', mid = '', conf = 0;
    for (let i = e.resultIndex; i < e.results.length; i++) { if (e.results[i].isFinal) { fin += e.results[i][0].transcript; conf = e.results[i][0].confidence || 0; } else mid += e.results[i][0].transcript; }
    if (mid && inp) inp.value = mid;
    if (fin) {
      if (inp) inp.value = '';
      const t = fin.trim();
      if (t && !jcIsEcho(t, Date.now() - (performance.now() - srT0))) { vNext = { ms: 0, srv: 0, sec: Math.round((performance.now() - srT0) / 100) / 10, model: 'phone' }; onHeard(t, conf); }
    }
  };
  r.onerror = (e) => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { cfg.sttEngine = 'cloud'; saveCfg(); toast('Phone recognizer blocked, cloud STT use korchi', 2500); } };
  r.onend = () => { sr = null; hfSetDot(); if (srWant) setTimeout(() => { if (srWant && !sr) micMode(); }, 150); };
  sr = r;
  try { r.start(); } catch { sr = null; }
}
function srStop() { srWant = false; if (sr) { try { sr.abort(); } catch {} sr = null; } }

/* ===== cloud STT: phone records, relay -> PC (Gemini), else Whisper. Simple energy VAD with pre-roll, WAV 16 kHz ===== */
let mic = null, micOpening = false; // { stream, ctx, node, src }
let vadBusy = false, hfHearing = false;
const clips = []; // utterances waiting for text: JC keeps listening while the last one is being transcribed
async function startRec() {
  if (mic || micOpening) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { toast('এই ব্রাউজারে মাইক নেই। ক্রোম ব্যবহার করো।', 3000); return handsFree(false); }
  micOpening = true;
  const live = () => hfOn && document.visibilityState === 'visible';
  let stream = null, ctx = null;
  const drop = () => { try { stream.getTracks().forEach((t) => t.stop()); } catch {} try { ctx.close(); } catch {} };
  try {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    ctx.resume().catch(() => {});
    const mod = ctx.audioWorklet ? ctx.audioWorklet.addModule('mic.js').then(() => true, () => false) : Promise.resolve(false); // both at once: the mic is ready sooner
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    if (!live()) return drop();
    const src = ctx.createMediaStreamSource(stream), clip = listener(ctx.sampleRate), talk = lvListener(ctx.sampleRate), hear = (x) => { if (mic && !mic.live && x.some((v) => v)) micLive(); (lv.mode ? talk : clip)(x); };
    let node;
    try { // own audio thread: no lost syllables while the PC screen is being drawn
      if (!await mod) throw 0;
      node = new AudioWorkletNode(ctx, 'mic'); node.port.onmessage = (e) => hear(e.data);
    } catch { node = ctx.createScriptProcessor(4096, 1, 1); node.onaudioprocess = (e) => hear(e.inputBuffer.getChannelData(0)); }
    if (!live()) return drop();
    src.connect(node); node.connect(ctx.destination);
    mic = { stream, ctx, node, src };
    stream.getTracks()[0].onended = () => { stopRec(); setTimeout(micMode, 800); }; // a phone call took the mic
  } catch { drop(); toast('মাইকের অনুমতি দাও', 3000); handsFree(false); }
  finally { micOpening = false; hfSetDot(); if (!mic && live()) setTimeout(micMode, 0); }
}
function micLive() { // real sound arrives only now: what he says before this moment is lost, so tell him
  mic.live = true; hfSetDot(); if (hfSpeaking) return;
  buzz(25);
  try {
    const c = mic.ctx, o = c.createOscillator(), g = c.createGain(), t = c.currentTime;
    o.frequency.value = 880; g.gain.setValueAtTime(0.06, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.09); o.connect(g); g.connect(c.destination); o.start(t); o.stop(t + 0.1);
  } catch {}
}
/* returns a function that gets raw mic blocks and cuts them into utterances */
function listener(rate) {
  const step = rate / 16000, PRE = 0.8 * 16000;
  const pre = []; let preLen = 0;
  let rec = null, recLen = 0, loud = 0, quiet = 0, noise = 0.004, floor = 1, speechMs = 0, at = 0;
  const finish = (sec) => {
    const clip = rec; rec = null; loud = 0; hfHearing = false;
    if (sec > 15) noise = Math.max(noise, floor); // steady noise (fan, TV): raise the bar
    if (speechMs >= 200) sendClip(clip, sec, at);
  };
  return (x) => {
    if (!hfOn) return;
    const n = Math.floor(x.length / step), y = new Float32Array(n), ms = x.length / rate * 1000;
    let e = 0;
    for (let i = 0; i < n; i++) { // average, not skip: skipping folds hiss into the speech
      const a = Math.floor(i * step), b = Math.max(a + 1, Math.floor((i + 1) * step)); let v = 0;
      for (let k = a; k < b; k++) v += x[k];
      v /= b - a; y[i] = v; e += v * v;
    }
    const rms = Math.sqrt(e / Math.max(1, n));
    if (hfSpeaking && Date.now() - hfSpeakT > 45000) { hfSpeaking = false; setTimeout(micMode, 0); } // a lost 'ended' event must not deafen JC
    if (hfSpeaking) { if (rec) finish(recLen / 16000); pre.length = 0; preLen = 0; loud = 0; return; } // never record JC's own voice
    const thr = Math.max(0.01, noise * 3.2);
    if (!rec) {
      if (rms < thr) noise = noise * 0.97 + rms * 0.03;
      pre.push(y); preLen += y.length; while (preLen - pre[0].length > PRE) preLen -= pre.shift().length;
      loud = rms > thr ? loud + 1 : 0;
      if (loud >= 2) { rec = pre.splice(0); recLen = preLen; preLen = 0; quiet = 0; speechMs = 2 * ms; floor = 1; at = Date.now(); hfHearing = true; hfSetDot(); }
      return;
    }
    rec.push(y); recLen += y.length; floor = Math.min(floor, rms);
    if (rms > thr * 0.6) { quiet = 0; speechMs += ms; } else quiet += ms;
    const sec = recLen / 16000;
    if (quiet > 750 || sec > 15) finish(sec);
  };
}
/* ===== live JC: the PC's JC (Gemini Live) through this phone. He can break in at any moment. Falls back to the way above ===== */
const lv = { mode: '', g: 0, n: 0, skip: -1, hold: [], held: 0, src: new Set(), env: [], at: 0, ctx: null, ended: true, leave: false, busy: 0, me: null, jc: null, typed: false, t: 0, badTill: 0, open: false, quiet: 0, deaf: 0, last: {} };
function lvSync() { // on when JC is on and the page is visible. PC on: the PC's JC. PC off: the server's JC, same voice
  if (lv.pc !== !!state.agent) { lv.pc = !!state.agent; lv.badTill = 0; lvOff(); } // the PC came or went: the other one takes over
  // private mode and PC off: the older way (Groq + Microsoft voice), nothing to Google
  const want = hfOn && authed && (state.agent || !cfg.jcPrivate) && cfg.jcLive !== false && document.visibilityState === 'visible' && Date.now() > lv.badTill;
  if (!want) { if (lv.mode && !authed) lvReset(); return; }
  if (lv.mode) return;
  if (!lv.ctx) { try { lv.ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return; } }
  lv.ctx.resume().catch(() => {});
  Object.assign(lv, { mode: 'wait', g: lv.g + 1, n: 0, skip: -1, hold: [], held: 0, ended: true, leave: false, busy: 0, me: null, jc: null, typed: false });
  srStop(); tx({ t: 'lv', k: 'on', g: lv.g });
  const g = lv.g; setTimeout(() => { if (lv.g === g && lv.mode === 'wait') lvFail(); }, 15000);
}
function lvFail() { lv.badTill = Date.now() + 60000; tx({ t: 'lv', k: 'off' }); lvReset(); micMode(); }
function lvReset() { const was = lv.mode; lvStopSound(); lv.mode = ''; lv.g++; lv.busy = 0; if (was) hfHearing = false; }
function lvOff() { if (lv.mode) { tx({ t: 'lv', k: 'off' }); lvReset(); } }
function lvLine(kind, key, text) { // one growing line per turn
  if (!text) return;
  const old = lv.last[key];
  if (!lv[key] && old && old.isConnected && old.textContent && text.startsWith(old.textContent)) { old.textContent = text; return; } // the tail of a turn that was stopped
  if (!lv[key] || !lv[key].isConnected) { jcAdd(kind, text); lv[key] = lv.last[key] = jcLog.lastElementChild; } else if (lv[key].textContent !== text) { lv[key].textContent = text; jcLog.scrollTop = jcLog.scrollHeight; }
}
function lvMsg(m) {
  if (m.t === 'sleep' && m.g === 0) { lvReset(); if (jcIsOpen()) closeSheets(); return; } // another phone took over
  if (!lv.mode || m.g !== lv.g) return;
  if (m.t === 'mode') {
    if (m.m !== 'live') return lvFail();
    lv.mode = 'live'; hfSetDot();
  } else if (m.t === 'aud') {
    if (!(m.n > lv.skip)) return;
    lv.n = m.n; lv.ended = false; lv.busy = 0;
    if (lv.hold.length || (!hfSpeaking && lv.open && lv.quiet < 320)) lv.hold.push(m.b); else lvPlay(m.b);
  } else if (m.t === 'heard') { if (!lv.typed) lvLine('me', 'me', m.s); }
  else if (m.t === 'reply') { lvLine('jc', 'jc', m.s); jcLastSpoken = m.s; }
  else if (m.t === 'done') { lv.ended = true; lv.me = lv.jc = null; lv.typed = false; }
  else if (m.t === 'stop') { lv.skip = Math.max(lv.skip, m.n || 0); lv.jc = null; lvStopSound(); }
  else if (m.t === 'sleep') { lv.leave = true; lv.t = Date.now(); }
  else if (m.t === 'pcon') lvPcOn();
}
function lvPcOn() { // he asked JC to switch the PC on; JC itself says so, here only the signal
  if (!normMac(cfg.mac)) return jcAdd('jc', 'পিসির ম্যাক অ্যাড্রেস সেভ নেই। পিসি একবার চালু করে অ্যাপে ঢুকলে নিজেই সেভ হয়।');
  pcOn(null);
}
function lvPlay(b64) {
  const c = lv.ctx; if (!c) return;
  if (c.state !== 'running') c.resume().catch(() => {});
  const s = atob(b64), n = s.length >> 1; if (!n) return;
  const buf = c.createBuffer(1, n, 24000), d = buf.getChannelData(0);
  for (let i = 0; i < n; i++) { const v = s.charCodeAt(i * 2) | (s.charCodeAt(i * 2 + 1) << 8); d[i] = (v > 32767 ? v - 65536 : v) / 32768; }
  const now = c.currentTime;
  if (lv.at < now + 0.02) lv.at = now + 0.18; // a little in hand: the mobile network is not even
  for (let o = 0; o < n; o += 960) { let e = 0; const k = Math.min(960, n - o); for (let i = 0; i < k; i++) e += d[o + i] * d[o + i]; lv.env.push([lv.at + o / 24000, Math.sqrt(e / k)]); }
  while (lv.env.length && lv.env[0][0] < now - 1) lv.env.shift();
  const a = c.createBufferSource(); a.buffer = buf; a.connect(c.destination); a.onended = () => lv.src.delete(a); a.start(lv.at); lv.src.add(a);
  lv.at += n / 24000; hfSpeakT = Date.now();
  if (!hfSpeaking) { hfSpeaking = true; hfSetDot(); }
}
function lvStopSound() {
  for (const a of lv.src) { a.onended = null; try { a.stop(); } catch {} }
  lv.src.clear(); lv.env = []; lv.at = 0; lv.hold = []; lv.held = 0;
  if (lv.mode) { hfSpeaking = false; lv.ended = true; }
}
function lvLevel() { const t = lv.ctx.currentTime; let m = 0; for (const [a, v] of lv.env) if (a > t - 0.6 && a < t + 0.1 && v > m) m = v; return m; }
setInterval(() => {
  if (!lv.mode) return;
  if (hfSpeaking && !lv.src.size && (lv.ended || Date.now() - hfSpeakT > 8000)) { hfSpeaking = false; lv.deaf = Date.now() + 250; lv.t = Date.now(); hfSetDot(); }
  if (lv.leave && !hfSpeaking && !lv.hold.length && Date.now() - lv.t > 1500) closeSheets(); // he said goodbye
}, 80);
/* passes his voice on only while he speaks. While JC talks: is that he, or the loudspeaker? (the phone's own echo filter does most, the rest is learned) */
function lvListener(rate) {
  const step = rate / 16000; let pre = [], noise = 0.004, loud = 0, len = 0, floor = 1, hits = 0; const ratios = [];
  const send = (blocks, v) => {
    let n = 0; for (const y of blocks) n += y.length;
    const u = new Uint8Array(n * 2); let o = 0;
    for (const y of blocks) for (let i = 0; i < y.length; i++) { const s = Math.max(-1, Math.min(1, y[i])) * 32767 | 0; u[o++] = s & 255; u[o++] = (s >> 8) & 255; }
    let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
    tx({ t: 'lv', k: 'aud', b: btoa(s), v });
  };
  const close = (busy) => { lv.open = false; loud = 0; pre = []; hfHearing = false; tx({ t: 'lv', k: 'end' }); if (busy) lv.busy = Date.now() + 6000; hfSetDot(); };
  const start = () => { lv.open = true; lv.quiet = 0; len = 0; floor = 1; send(pre, true); pre = []; hfHearing = true; hfSetDot(); };
  lv.open = false; lv.quiet = 0;
  return (x) => {
    if (!hfOn) return;
    const n = Math.floor(x.length / step), y = new Float32Array(n), ms = x.length / rate * 1000; let e = 0;
    for (let i = 0; i < n; i++) { const a = Math.floor(i * step), b = Math.max(a + 1, Math.floor((i + 1) * step)); let v = 0; for (let k = a; k < b; k++) v += x[k]; v /= b - a; y[i] = v; e += v * v; }
    const rms = Math.sqrt(e / Math.max(1, n)), thr = Math.max(0.01, noise * 3.2);
    if (hfSpeaking) {
      if (lv.open) close(false);
      pre.push(y); if (pre.length > 12) pre.shift();
      const l = lvLevel(), r = l > 0.01 ? rms / l : 0, echo = ratios.length ? [...ratios].sort((a, b) => a - b)[Math.floor(ratios.length * 0.9)] : 0;
      if (ratios.length >= 14 && rms > Math.max(0.02, noise * 4, echo * l * 2.2 + 0.008)) {
        if (++hits >= 6) { hits = 0; lv.skip = lv.n; lvStopSound(); lv.me = lv.jc = null; lv.typed = false; start(); tx({ t: 'lv', k: 'log', s: 'he spoke while JC was talking: JC stops' }); }
      } else { hits = Math.max(0, hits - 1); if (r) { ratios.push(Math.min(r, 3)); if (ratios.length > 60) ratios.shift(); } }
      return;
    }
    hits = 0;
    if (Date.now() < lv.deaf) { pre = []; return; }
    if (!lv.open) {
      if (rms < thr) noise = noise * 0.97 + rms * 0.03;
      pre.push(y); if (pre.length > 19) pre.shift();
      loud = rms > thr ? loud + 1 : 0;
      if (loud >= 3) start();
      return;
    }
    const v = rms > thr * 0.6; lv.quiet = v ? 0 : lv.quiet + ms; send([y], v);
    len += ms; floor = Math.min(floor, rms); if (len > 15000) { if (floor > thr * 0.6) noise = Math.max(noise, floor); len = 0; floor = 1; }
    if (lv.hold.length) { // JC began to answer while he was still talking: he goes first
      if (lv.quiet < 50) lv.held++;
      if (lv.held >= 9) { lv.hold = []; lv.held = 0; lv.skip = lv.n; lv.jc = null; }
      else if (lv.quiet >= 320) { const h = lv.hold; lv.hold = []; lv.held = 0; close(false); h.forEach(lvPlay); return; }
    }
    if (lv.quiet > 1400) close(true);
  };
}
function stopRec() {
  hfHearing = false;
  if (!mic) return;
  const m = mic; mic = null;
  try { m.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); }); } catch {}
  try { m.node.disconnect(); m.src.disconnect(); } catch {}
  try { m.ctx.close(); } catch {}
  hfSetDot();
}
function toWav(chunks) {
  let len = 0; chunks.forEach((c) => (len += c.length));
  const buf = new ArrayBuffer(44 + len * 2), v = new DataView(buf);
  const w = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + len * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true); v.setUint32(28, 32000, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, len * 2, true);
  let o = 44;
  for (const c of chunks) for (let i = 0; i < c.length; i++, o += 2) { const s = Math.max(-1, Math.min(1, c[i])); v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return new Blob([buf], { type: 'audio/wav' });
}
async function sendClip(chunks, sec, at) {
  clips.push({ chunks, sec, at });
  if (vadBusy) return;
  vadBusy = true; hfSetDot();
  while (clips.length) await hearClip(clips.shift());
  vadBusy = false; hfSetDot();
}
async function hearClip({ chunks, sec, at }) {
  const t0 = performance.now();
  try {
    const r = await fetch('/stt', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'content-type': 'audio/wav' }, body: toWav(chunks), signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!hfOn) return; // closed meanwhile
    if (!r.ok) { toast('কথা বুঝতে সমস্যা হয়েছে, আবার বলো', 3000); return; }
    const t = (j.text || '').trim();
    if (!t || jcIsEcho(t, at)) return;
    vNext = { ms: Math.round(performance.now() - t0), srv: j.ms || 0, sec: Math.round(sec * 10) / 10, model: j.model || '' };
    onHeard(t);
  } catch { if (hfOn) toast('ইন্টারনেট সমস্যা, আবার বলো', 2500); }
}
function onHeard(t, conf) {
  if (!hfOn) return;
  if (jcAnswers(t)) { jcSend(t); return; } // yes/no to JC's question
  if (CLOSING.test(t)) { vNext = null; toast('ঠিক আছে', 1200); return; } // nothing to do; only the button turns JC off
  if (NAME_ONLY.test(t)) { vNext = null; jcLocal('হ্যাঁ বলো মুজাহিদ, শুনছি।'); return; } // only my name: never send it to the AI
  if (conf > 0 && conf < 0.4) { vNext = null; toast('বুঝিনি, আবার বলো', 1500); return; }
  jcSend(t.replace(LEAD_NAME, '').trim() || t);
}
setInterval(() => { if (mic && mic.ctx.state === 'suspended') mic.ctx.resume().catch(() => {}); if (jcIsOpen()) hfSetDot(); }, 400);
$('#jcMic').addEventListener('click', () => { buzz(12); if (hfOn) closeSheets(); else handsFree(true); });
$('#jcHideChat') && $('#jcHideChat').addEventListener('click', () => {
  cfg.jcHideChat = !cfg.jcHideChat; saveCfg(); applyJcChat();
});
function applyJcChat() {
  const log = $('#jcLog'), btn = $('#jcHideChat');
  if (log) log.style.display = cfg.jcHideChat ? 'none' : '';
  if (btn) btn.textContent = cfg.jcHideChat ? 'chat show' : 'chat hide';
}

/* ================= sheets ================= */
function openSheet(id) { $('#sheet' + id).hidden = false; }
function closeSheets() {
  if (jcIsOpen()) handsFree(false); // closing JC = JC off, the mic too
  try { speechSynthesis.cancel(); } catch {} $$('.sheet').forEach((s) => { s.hidden = true; }); disarm(); }
$$('.sheet [data-close]').forEach((el) => el.addEventListener('click', closeSheets));
$('#btnPower').addEventListener('click', () => openSheet('Power'));
$('#btnSet').addEventListener('click', () => { loadSettingsUI(); openSheet('Set'); });

/* power */
let armed = null, armTimer = 0;
function disarm() {
  if (armed) armed.classList.remove('armed');
  armed = null; clearTimeout(armTimer);
}
$$('[data-power]').forEach((btn) => btn.addEventListener('click', () => {
  const a = btn.dataset.power;
  const dangerous = a === 'shutdown' || a === 'restart';
  if (dangerous && armed !== btn) {
    disarm(); armed = btn; btn.classList.add('armed'); buzz(15);
    toast('Tap again to confirm');
    armTimer = setTimeout(disarm, 3000);
    return;
  }
  disarm();
  tx({ t: 'power', a });
  toast({ shutdown: 'Shutting down in 5s', restart: 'Restarting in 5s', sleep: 'Sleep sent', lock: 'Locked', abort: 'Shutdown cancel sent' }[a] || 'Sent');
  closeSheets();
}));
$('[data-wake]').addEventListener('click', () => {
  if (!normMac(cfg.mac)) { closeSheets(); return toast('MAC not saved yet. Turn the PC on once; it is detected and saved automatically.', 4500); }
  pcOn(null);
  closeSheets();
});

/* settings */
function normMac(s) {
  const hex = String(s || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
  return hex.length === 12 ? hex.match(/../g).join(':') : '';
}
function renderQual() { $$('[data-q]').forEach((b) => b.classList.toggle('on', +b.dataset.q === cfg.qual)); }
function loadSettingsUI() {
  $('#rSens').value = cfg.sens; $('#oSens').textContent = cfg.sens.toFixed(1);
  $('#rScroll').value = cfg.scroll; $('#oScroll').textContent = cfg.scroll.toFixed(1);
  $('#cNatural').checked = cfg.natural; $('#cTap').checked = cfg.tap;
  $('#cLive').checked = cfg.live;
  if ($('#cHandZoom')) $('#cHandZoom').checked = cfg.handZoom !== false;
  renderQual();
}
$('#rSens').addEventListener('input', (e) => { cfg.sens = +e.target.value; $('#oSens').textContent = cfg.sens.toFixed(1); saveCfg(); });
$('#rScroll').addEventListener('input', (e) => { cfg.scroll = +e.target.value; $('#oScroll').textContent = cfg.scroll.toFixed(1); saveCfg(); });
$('#cNatural').addEventListener('change', (e) => { cfg.natural = e.target.checked; saveCfg(); });
$('#cTap').addEventListener('change', (e) => { cfg.tap = e.target.checked; saveCfg(); });
$('#cLive').addEventListener('change', (e) => { cfg.live = e.target.checked; saveCfg(); if (!cfg.live) clearScreen(); sendView(); updateEmpty(); });
$$('[data-q]').forEach((b) => b.addEventListener('click', () => { cfg.qual = +b.dataset.q; saveCfg(); renderQual(); sendView(); }));
$('#bSave').addEventListener('click', () => { saveCfg(); toast('Saved'); closeSheets(); });
$('#cHandZoom') && $('#cHandZoom').addEventListener('change', (e) => { cfg.handZoom = e.target.checked; saveCfg(); if (!cfg.handZoom) { cfg.z = 1; renderView(); sendView(); } });
$('#bSignout').addEventListener('click', () => {
  token = ''; LS.set('token', ''); try { ws.close(); } catch {} closeSheets(); showLogin('Paste your access token to pair this phone.');
});
function renderAdapters() { /* MAC auto-detected silently via autoMac(); no UI */ }

/* ================= login ================= */
$('#loginForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('#tokenInput').value.trim();
  if (v.length < 8) return;
  token = v; LS.set('token', token); $('#tokenInput').value = '';
  retry = 1000; connect();
});

/* ================= misc ================= */
document.addEventListener('contextmenu', (e) => e.preventDefault());
let wl = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator && document.visibilityState === 'visible' && !wl) {
    wl = await navigator.wakeLock.request('screen'); wl.addEventListener('release', () => { wl = null; });
  } } catch {}
}
document.addEventListener('visibilitychange', () => {
  micMode();
  if (document.visibilityState === 'visible') {
    keepAwake();
    cameBack();
  }
  sendView();
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

applyTheme(); renderView(); buildKb(); renderStatus(); sizeCanvas(); keepAwake();
requestAnimationFrame(loop);
connect();
/* JC AI connectors: the key goes straight to the PC agent (saved there in ai_keys.json), never stored on this phone */
/* AI keys are configured on the PC now; phone AI-connector UI removed */
/* helper phone app: hand it the relay address + token through a deep link (nothing leaves this phone) */
$('#bHelperLink') && $('#bHelperLink').addEventListener('click', () => {
  if (!token) return toast('Age token diye sign in koro');
  const server = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host;
  location.href = 'jchelper://setup?server=' + encodeURIComponent(server) + '&token=' + encodeURIComponent(token) +
    '&mac=' + encodeURIComponent(normMac(cfg.mac) || '');
});
})();

