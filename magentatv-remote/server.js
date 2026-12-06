'use strict';
// MagentaTV Remote: Heimserver mit Handy-Dashboard für Samsung Tizen TVs.
// Start: node server.js   Dann am Handy http://<IP-dieses-Rechners>:8787 öffnen.

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const dgram = require('dgram');
const os = require('os');
const WebSocket = require('ws');

const PORT = Number(process.env.PORT) || 8787;
const ROOT = __dirname;
const CONFIG_FILE = path.join(ROOT, 'config.json');
const DEFAULTS_FILE = path.join(ROOT, 'channels.default.json');
const REMOTE_NAME = 'MagentaTV Dashboard';

// ---------- Konfiguration ----------
function loadConfig() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (_) { /* erste Nutzung */ }
  return Object.assign({
    tvIp: '',
    tvMac: '',
    token: '',
    appId: '',
    appName: '',
    epgUrls: ['https://www.open-epg.com/files/germany1.xml', 'https://www.open-epg.com/files/germany2.xml'],
    epgRefreshHours: 6,
    channels: JSON.parse(fs.readFileSync(DEFAULTS_FILE, 'utf8')),
  }, cfg);
}
let config = loadConfig();
function saveConfig() { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2)); }

// ---------- Samsung TV ----------
const tv = {
  ws: null,
  connected: false,
  connecting: null,
  waiters: [],
  lastError: '',

  url() {
    const name = Buffer.from(REMOTE_NAME).toString('base64');
    let u = `wss://${config.tvIp}:8002/api/v2/channels/samsung.remote.control?name=${encodeURIComponent(name)}`;
    if (config.token) u += `&token=${encodeURIComponent(config.token)}`;
    return u;
  },

  connect() {
    if (!config.tvIp) return Promise.reject(new Error('Keine TV-IP eingetragen'));
    if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url(), { rejectUnauthorized: false, handshakeTimeout: 8000 });
      // Beim ersten Kontakt zeigt der TV eine Freigabe-Abfrage. Dafür bis zu 30 s warten.
      const timer = setTimeout(() => { ws.terminate(); fail(new Error('TV antwortet nicht. Ist er an und die Freigabe am TV bestätigt?')); }, 30000);
      const fail = (err) => { clearTimeout(timer); this.connecting = null; this.connected = false; this.lastError = err.message; reject(err); };
      ws.on('message', (raw) => {
        let msg; try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
        if (msg.event === 'ms.channel.connect') {
          clearTimeout(timer);
          if (msg.data && msg.data.token && msg.data.token !== config.token) { config.token = String(msg.data.token); saveConfig(); }
          this.ws = ws; this.connected = true; this.connecting = null; this.lastError = '';
          resolve();
        } else if (msg.event === 'ms.channel.unauthorized') {
          fail(new Error('Am TV abgelehnt. In den TV-Einstellungen unter Geräteverbindungsmanager freigeben.'));
          ws.close();
        } else if (msg.event === 'ms.channel.timeOut') {
          fail(new Error('Freigabe am TV nicht rechtzeitig bestätigt'));
        }
        this.waiters = this.waiters.filter((w) => !w(msg));
      });
      ws.on('error', (e) => fail(new Error('Verbindung zum TV fehlgeschlagen: ' + e.message)));
      ws.on('close', () => { this.connected = false; if (this.ws === ws) this.ws = null; this.connecting = null; });
    });
    return this.connecting;
  },

  async send(obj) {
    await this.connect();
    this.ws.send(JSON.stringify(obj));
  },

  key(key, cmd = 'Click') {
    return this.send({ method: 'ms.remote.control', params: { Cmd: cmd, DataOfCmd: key, Option: 'false', TypeOfRemote: 'SendRemoteKey' } });
  },

  async keys(list, gap = 350) {
    for (const k of list) { await this.key(k); await sleep(gap); }
  },

  async text(str) {
    await this.send({ method: 'ms.remote.control', params: { Cmd: Buffer.from(str).toString('base64'), DataOfCmd: 'base64', TypeOfRemote: 'SendInputString' } });
    await sleep(200);
    await this.send({ method: 'ms.remote.control', params: { TypeOfRemote: 'SendInputEnd' } });
  },

  launch(appId, actionType = 'DEEP_LINK', metaTag) {
    const data = { appId, action_type: actionType };
    if (metaTag) data.metaTag = metaTag;
    return this.send({ method: 'ms.channel.emit', params: { event: 'ed.apps.launch', to: 'host', data } });
  },

  async apps() {
    await this.connect();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Keine App-Liste vom TV erhalten')), 8000);
      this.waiters.push((msg) => {
        if (msg.event !== 'ed.installedApp.get') return false;
        clearTimeout(t);
        const list = (msg.data && msg.data.data) || [];
        resolve(list.map((a) => ({ appId: a.appId, name: a.name })));
        return true;
      });
      this.ws.send(JSON.stringify({ method: 'ms.channel.emit', params: { event: 'ed.installedApp.get', to: 'host' } }));
    });
  },

  info() {
    return new Promise((resolve) => {
      if (!config.tvIp) return resolve(null);
      const req = http.get({ host: config.tvIp, port: 8001, path: '/api/v2/', timeout: 2500 }, (res) => {
        let body = ''; res.on('data', (c) => (body += c));
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch (_) { resolve(null); } });
      });
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.on('error', () => resolve(null));
    });
  },
};

function wakeOnLan(mac) {
  return new Promise((resolve, reject) => {
    const hex = String(mac || '').replace(/[^0-9a-f]/gi, '');
    if (hex.length !== 12) return reject(new Error('Keine gültige MAC-Adresse für Einschalten per Netzwerk'));
    const macBuf = Buffer.from(hex, 'hex');
    const pkt = Buffer.alloc(102, 0xff);
    for (let i = 0; i < 16; i++) macBuf.copy(pkt, 6 + i * 6);
    const sock = dgram.createSocket('udp4');
    sock.once('error', (e) => { sock.close(); reject(e); });
    sock.bind(() => {
      sock.setBroadcast(true);
      let n = 0;
      const shot = () => sock.send(pkt, 9, '255.255.255.255', () => { if (++n < 3) setTimeout(shot, 150); else { sock.close(); resolve(); } });
      shot();
    });
  });
}

// ---------- EPG (XMLTV) ----------
const epg = { channels: {}, programmes: {}, updated: null, loading: false, error: '' };

function fetchBuffer(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'magentatv-remote/1.0', 'Accept-Encoding': 'gzip' }, timeout: 60000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(fetchBuffer(new URL(res.headers.location, url).toString(), redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`${url}: HTTP ${res.statusCode}`)); }
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        if (res.headers['content-encoding'] === 'gzip' || (buf[0] === 0x1f && buf[1] === 0x8b)) {
          try { buf = zlib.gunzipSync(buf); } catch (e) { return reject(e); }
        }
        resolve(buf);
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${url}: Zeitüberschreitung`)));
    req.on('error', reject);
  });
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function unxml(s) {
  if (!s) return '';
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
      if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return ENT[e] !== undefined ? ENT[e] : m;
    }).trim();
}
function tag(block, name) {
  const m = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? unxml(m[1]) : '';
}
function attr(head, name) {
  const m = head.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? unxml(m[1]) : '';
}
function parseXmltvTime(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4})?/.exec(s || '');
  if (!m) return NaN;
  const [, y, mo, d, h, mi, se = '00', tz = '+0000'] = m;
  const sign = tz[0] === '-' ? -1 : 1;
  const off = sign * (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3, 5)));
  return Date.UTC(+y, +mo - 1, +d, +h, +mi, +se) - off * 60000;
}

function parseXmltv(xml, into) {
  const now = Date.now();
  const minT = now - 8 * 864e5, maxT = now + 8 * 864e5;
  const chRe = /<channel\b([^>]*)>([\s\S]*?)<\/channel>/g;
  let m;
  while ((m = chRe.exec(xml))) {
    const id = attr(m[1], 'id');
    if (!id) continue;
    const iconM = m[2].match(/<icon\b[^>]*src="([^"]+)"/);
    into.channels[id] = { id, name: tag(m[2], 'display-name') || id, icon: iconM ? unxml(iconM[1]) : '' };
  }
  const prRe = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/g;
  let count = 0;
  while ((m = prRe.exec(xml))) {
    const ch = attr(m[1], 'channel');
    const start = parseXmltvTime(attr(m[1], 'start'));
    const stop = parseXmltvTime(attr(m[1], 'stop')) || start + 30 * 60000;
    if (!ch || isNaN(start) || stop < minT || start > maxT) continue;
    const b = m[2];
    const cats = []; const catRe = /<category\b[^>]*>([\s\S]*?)<\/category>/g; let c;
    while ((c = catRe.exec(b))) cats.push(unxml(c[1]));
    const epM = b.match(/<episode-num\b[^>]*system="onscreen"[^>]*>([\s\S]*?)<\/episode-num>/);
    (into.programmes[ch] = into.programmes[ch] || []).push({
      start, stop,
      title: tag(b, 'title'),
      sub: tag(b, 'sub-title'),
      desc: tag(b, 'desc').slice(0, 1200),
      cat: cats.slice(0, 3),
      ep: epM ? unxml(epM[1]) : '',
      year: tag(b, 'date').slice(0, 4),
    });
    count++;
  }
  return count;
}

async function refreshEpg() {
  if (epg.loading) return;
  epg.loading = true;
  const next = { channels: {}, programmes: {} };
  const errors = [];
  for (const url of config.epgUrls) {
    try {
      const buf = await fetchBuffer(url);
      parseXmltv(buf.toString('utf8'), next);
    } catch (e) { errors.push(e.message); }
  }
  for (const id of Object.keys(next.programmes)) {
    const arr = next.programmes[id].sort((a, b) => a.start - b.start);
    next.programmes[id] = arr.filter((p, i) => i === 0 || p.start !== arr[i - 1].start);
  }
  if (Object.keys(next.programmes).length) {
    epg.channels = next.channels; epg.programmes = next.programmes; epg.updated = Date.now();
    autoMatchChannels();
  }
  epg.error = errors.join(' | ');
  epg.loading = false;
}

// Sendernamen normalisieren, damit "Das Erste HD" und "ARD" zusammenfinden
const ALIASES = {
  daserste: ['daserste', 'ard', 'erstes'], zdf: ['zdf'], rtl: ['rtl', 'rtltelevision'], sat1: ['sat1'],
  prosieben: ['prosieben', 'pro7'], vox: ['vox'], kabeleins: ['kabeleins', 'kabel1'], rtlzwei: ['rtlzwei', 'rtl2'],
  '3sat': ['3sat'], arte: ['arte'], zdfneo: ['zdfneo'], one: ['one', 'onehd'], phoenix: ['phoenix'],
  tagesschau24: ['tagesschau24'], zdfinfo: ['zdfinfo'], kika: ['kika', 'kikavonardundzdf'], ntv: ['ntv'],
  welt: ['welt', 'weltn24'], sixx: ['sixx'], superrtl: ['superrtl'], dmax: ['dmax'], tlc: ['tlc'],
  prosiebenmaxx: ['prosiebenmaxx', 'pro7maxx'], sat1gold: ['sat1gold'], tele5: ['tele5'], nitro: ['nitro', 'rtlnitro'],
  rtlup: ['rtlup', 'rtlplus'], kabeleinsdoku: ['kabeleinsdoku', 'kabel1doku'], br: ['br', 'brfernsehen', 'brsued', 'brnord'],
  wdr: ['wdr', 'wdrfernsehen', 'wdrkoeln', 'wdrköln'], ndr: ['ndr', 'ndrfernsehen', 'ndrhamburg', 'ndrniedersachsen'],
  swr: ['swr', 'swrbw', 'swrrp', 'swrfernsehen'], hr: ['hr', 'hrfernsehen'], mdr: ['mdr', 'mdrsachsen', 'mdrfernsehen'],
  rbb: ['rbb', 'rbbberlin', 'rbbfernsehen'], eurosport1: ['eurosport1', 'eurosport'], sport1: ['sport1'],
  comedycentral: ['comedycentral'], dazn: ['dazn'],
};
function norm(s) {
  return String(s || '').toLowerCase().replace(/\.(de|tv)$/g, '').replace(/\b(hd|uhd|sd|deutschland|germany|de)\b/g, '')
    .replace(/[^a-z0-9äöü]/g, '');
}
function autoMatchChannels() {
  const byNorm = {};
  for (const ch of Object.values(epg.channels)) {
    for (const key of [norm(ch.name), norm(ch.id)]) if (key && !byNorm[key]) byNorm[key] = ch.id;
  }
  let changed = false;
  for (const c of config.channels) {
    if (c.epgId && epg.channels[c.epgId]) continue;
    const base = norm(c.name);
    const keys = ALIASES[base] || [base];
    const hit = keys.map((k) => byNorm[k]).find(Boolean);
    if (hit && hit !== c.epgId) { c.epgId = hit; changed = true; }
  }
  if (changed) saveConfig();
}

function visibleChannels() {
  return config.channels.filter((c) => c.show !== false).sort((a, b) => a.num - b.num);
}
function progsOf(c) { return (c.epgId && epg.programmes[c.epgId]) || []; }
function chInfo(c) { const e = epg.channels[c.epgId] || {}; return { num: c.num, name: c.name, icon: e.icon || '', replay: c.replay !== false }; }

// ---------- Mediathek (MediathekViewWeb) ----------
function mediathekSearch(q) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      queries: [{ fields: ['title', 'topic'], query: q }],
      sortBy: 'timestamp', sortOrder: 'desc', future: false, offset: 0, size: 40, duration_min: 600,
    });
    const req = https.request('https://mediathekviewweb.de/api/query', {
      method: 'POST', timeout: 15000,
      headers: { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'magentatv-remote/1.0' },
    }, (res) => {
      let d = ''; res.on('data', (c) => (d += c));
      res.on('end', () => {
        try {
          const r = JSON.parse(d);
          if (r.err) return reject(new Error(String(r.err)));
          resolve((r.result.results || []).map((x) => ({
            channel: x.channel, topic: x.topic, title: x.title, desc: (x.description || '').slice(0, 600),
            start: x.timestamp * 1000, duration: x.duration, video: x.url_video_hd || x.url_video, web: x.url_website,
          })));
        } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Mediathek antwortet nicht')));
    req.on('error', reject);
    req.end(body);
  });
}

// ---------- HTTP ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJson(req) {
  return new Promise((resolve) => {
    let d = ''; req.on('data', (c) => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (_) { resolve({}); } });
  });
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const KEY_OK = /^KEY_[A-Z0-9_]+$/;

const routes = {
  'GET /api/status': async () => {
    const info = await tv.info();
    if (info && info.device && info.device.wifiMac && !config.tvMac) { config.tvMac = info.device.wifiMac; saveConfig(); }
    return {
      tvIp: config.tvIp, tvMac: config.tvMac, paired: !!config.token, appId: config.appId, appName: config.appName,
      reachable: !!info, power: info && info.device ? (info.device.PowerState || 'on') : 'off',
      model: info && info.device ? info.device.modelName : '', tvName: info && info.device ? info.device.name : '',
      connected: tv.connected, lastError: tv.lastError, epgUrls: config.epgUrls,
      epg: { updated: epg.updated, loading: epg.loading, error: epg.error, channels: Object.keys(epg.channels).length },
    };
  },

  'POST /api/config': async (b) => {
    if (typeof b.tvIp === 'string' && b.tvIp.trim() !== config.tvIp) {
      config.tvIp = b.tvIp.trim(); config.token = ''; config.tvMac = '';
      if (tv.ws) tv.ws.close();
    }
    if (typeof b.tvMac === 'string') config.tvMac = b.tvMac.trim();
    if (typeof b.appId === 'string') { config.appId = b.appId; config.appName = b.appName || ''; }
    if (Array.isArray(b.epgUrls)) { config.epgUrls = b.epgUrls.map(String).filter((u) => /^https?:\/\//.test(u)); refreshEpg(); }
    saveConfig();
    return { ok: true };
  },

  'POST /api/pair': async () => { await tv.connect(); return { ok: true, paired: !!config.token }; },

  'POST /api/key': async (b) => {
    if (!KEY_OK.test(b.key || '')) throw new Error('Unbekannte Taste');
    await tv.key(b.key, b.cmd === 'Press' || b.cmd === 'Release' ? b.cmd : 'Click');
    return { ok: true };
  },

  'POST /api/text': async (b) => { await tv.text(String(b.text || '').slice(0, 200)); return { ok: true }; },

  'POST /api/power': async () => {
    const info = await tv.info();
    const on = info && (!info.device || !info.device.PowerState || info.device.PowerState === 'on');
    if (on) { await tv.key('KEY_POWER'); return { ok: true, action: 'aus' }; }
    await wakeOnLan(config.tvMac);
    return { ok: true, action: 'an' };
  },

  'POST /api/launch': async (b) => {
    const appId = b.appId || config.appId;
    if (!appId) throw new Error('MagentaTV-App noch nicht ausgewählt. Unter Einstellungen festlegen.');
    await tv.launch(appId);
    return { ok: true };
  },

  'POST /api/channel': async (b) => {
    const num = String(parseInt(b.num, 10));
    if (num === 'NaN') throw new Error('Keine Programmnummer');
    if (b.launch && config.appId) { await tv.launch(config.appId); await sleep(Number(b.launchDelay) || 6000); }
    await tv.keys(num.split('').map((d) => 'KEY_' + d), 400);
    await sleep(600);
    await tv.key('KEY_ENTER');
    return { ok: true };
  },

  'POST /api/tvbrowser': async (b) => {
    if (!/^https?:\/\//.test(b.url || '')) throw new Error('Ungültige Adresse');
    await tv.launch('org.tizen.browser', 'NATIVE_LAUNCH', b.url);
    return { ok: true };
  },

  'GET /api/apps': async () => {
    const list = await tv.apps();
    list.sort((a, b) => a.name.localeCompare(b.name));
    if (!config.appId) {
      const m = list.find((a) => /magenta/i.test(a.name));
      if (m) { config.appId = m.appId; config.appName = m.name; saveConfig(); }
    }
    return { apps: list, appId: config.appId };
  },

  'GET /api/epg/channels': async () => ({
    channels: Object.values(epg.channels).map((c) => ({ id: c.id, name: c.name, n: (epg.programmes[c.id] || []).length }))
      .filter((c) => c.n).sort((a, b) => a.name.localeCompare(b.name)),
  }),

  'POST /api/epg/refresh': async () => { await refreshEpg(); return { ok: true, error: epg.error }; },

  'GET /api/channels': async () => ({ channels: config.channels }),

  'POST /api/channels': async (b) => {
    if (!Array.isArray(b.channels)) throw new Error('Liste fehlt');
    config.channels = b.channels.map((c) => ({
      num: parseInt(c.num, 10) || 0, name: String(c.name || '').slice(0, 60), epgId: String(c.epgId || ''),
      show: c.show !== false, replay: c.replay !== false,
    })).filter((c) => c.name);
    saveConfig();
    autoMatchChannels();
    return { ok: true };
  },

  'GET /api/now': async () => {
    const now = Date.now();
    return {
      now,
      rows: visibleChannels().map((c) => {
        const list = progsOf(c);
        const i = list.findIndex((p) => p.start <= now && p.stop > now);
        return { ch: chInfo(c), cur: i >= 0 ? list[i] : null, next: i >= 0 ? list.slice(i + 1, i + 3) : list.filter((p) => p.start > now).slice(0, 2) };
      }),
    };
  },

  'GET /api/guide': async (_b, q) => {
    const from = Number(q.from) || Date.now();
    const to = Number(q.to) || from + 4 * 3600e3;
    return {
      from, to,
      rows: visibleChannels().map((c) => ({ ch: chInfo(c), progs: progsOf(c).filter((p) => p.stop > from && p.start < to) })),
    };
  },

  'GET /api/search': async (_b, q) => {
    const term = String(q.q || '').trim().toLowerCase();
    if (term.length < 2) return { hits: [] };
    const words = term.split(/\s+/);
    const now = Date.now();
    const hits = [];
    for (const c of visibleChannels()) {
      for (const p of progsOf(c)) {
        const hay = (p.title + ' ' + p.sub + ' ' + (q.desc ? p.desc : '')).toLowerCase();
        if (words.every((w) => hay.includes(w))) hits.push({ ch: chInfo(c), p, when: p.stop < now ? 'past' : p.start <= now ? 'live' : 'future' });
      }
    }
    hits.sort((a, b) => a.p.start - b.p.start);
    return { hits: hits.slice(0, 300) };
  },

  'GET /api/past': async (_b, q) => {
    const now = Date.now();
    const days = Math.min(Number(q.days) || 7, 8);
    const minT = now - days * 864e5;
    const cat = String(q.cat || '').toLowerCase();
    const minLen = (Number(q.minLen) || 0) * 60000;
    const out = [];
    for (const c of visibleChannels()) {
      if (q.ch && String(c.num) !== String(q.ch)) continue;
      for (const p of progsOf(c)) {
        if (p.stop > now || p.start < minT) continue;
        if (minLen && p.stop - p.start < minLen) continue;
        if (cat && !p.cat.some((x) => x.toLowerCase().includes(cat))) continue;
        out.push({ ch: chInfo(c), p });
      }
    }
    out.sort((a, b) => b.p.start - a.p.start);
    return { items: out.slice(0, 600) };
  },

  'GET /api/mediathek': async (_b, q) => ({ items: await mediathekSearch(String(q.q || '').slice(0, 100)) }),
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const handler = routes[`${req.method} ${u.pathname}`];
  if (handler) {
    try {
      const body = req.method === 'POST' ? await readJson(req) : {};
      send(res, 200, await handler(body, Object.fromEntries(u.searchParams)));
    } catch (e) { send(res, 400, { error: e.message }); }
    return;
  }
  if (req.method !== 'GET') return send(res, 404, { error: 'Nicht gefunden' });
  const rel = u.pathname === '/' ? 'index.html' : decodeURIComponent(u.pathname).replace(/^\/+/, '');
  const file = path.join(ROOT, 'public', path.normalize(rel));
  if (!file.startsWith(path.join(ROOT, 'public'))) return send(res, 403, { error: 'Verboten' });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'Nicht gefunden' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
    console.log('MagentaTV Dashboard läuft.');
    for (const ip of ips) console.log(`  Am Handy öffnen: http://${ip}:${PORT}`);
    if (!config.tvIp) console.log('  Erster Schritt: im Dashboard unter Einstellungen die IP-Adresse des TVs eintragen.');
  });
  refreshEpg();
  setInterval(refreshEpg, Math.max(1, config.epgRefreshHours) * 3600e3);
}

module.exports = { parseXmltv, parseXmltvTime, norm, autoMatchChannels, epg, config, routes };
