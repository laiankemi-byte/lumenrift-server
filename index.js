// Lumenrift 联机服务器（零依赖）：注册/登录 + WebSocket 房间 + 12 本书 + 遭遇战
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { attach } = require('./ws');

const PORT = process.env.PORT || 8080;
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || '';

const USERS = new Map();     // username -> {id, pass, salt}
const SESSIONS = new Map();  // token -> {user, expires}
const ROOMS = new Map();     // mapId -> Set<player>
const PLAYERS = new Map();   // userId -> player
let LAST_SAVE_ERROR = null;

const BOOKS = [
  '锦书', '山盟', '莫比乌斯', '海市蜃楼', '天女散花', '森罗万象',
  '斗转星移', '枯荣', '绝弦', '回声', '燕返', '忘忧'
];

// ---------- 地图清单 ----------
function loadMaps() {
  const root = path.join(__dirname, '..', 'data');
  try {
    const own = JSON.parse(fs.readFileSync(path.join(__dirname, 'maps.json'), 'utf8'));
    if (Array.isArray(own) && own.length) return own.map(m => m.id);
  } catch (e) {}
  const runPath = path.join(__dirname, '..', 'runs', 'run-demo.json');
  try {
    const run = JSON.parse(fs.readFileSync(runPath, 'utf8'));
    return run.maps.map(m => m.id);
  } catch (e) {}
  try {
    const world = JSON.parse(fs.readFileSync(path.join(root, 'world.json'), 'utf8'));
    const ids = [];
    for (const v of world.variants) for (const t of v.themes) for (const m of t.maps) ids.push(m.id);
    return ids;
  } catch (e) {
    return Array.from({ length: 45 }, (_, i) => i + 1);
  }
}
const MAPS = loadMaps();

// ---------- 工具 ----------
function hashPass(pass, salt) {
  return crypto.scryptSync(pass, salt, 32).toString('hex');
}
function newToken() { return crypto.randomBytes(24).toString('hex'); }
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
  });
}
function auth(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const s = SESSIONS.get(token);
  if (!s || s.expires < Date.now()) return null;
  return s.user;
}

// ---------- 持久化（可选） ----------
async function saveBattle(row) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/battles', {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal',
      },
      body: JSON.stringify(row),
    });
    if (!r.ok) {
      const txt = await r.text();
      LAST_SAVE_ERROR = r.status + ' ' + txt.slice(0, 300);
      console.error('saveBattle http', r.status, txt.slice(0, 300));
    } else {
      LAST_SAVE_ERROR = null;
    }
  } catch (e) { console.error('saveBattle failed:', e && e.message, e && e.cause); LAST_SAVE_ERROR = String(e && e.message || e) + ' ' + String(e && e.cause || ''); }
}

// ---------- 游戏 ----------
function assignBook() {
  const used = new Set([...PLAYERS.values()].map(p => p.book));
  for (const b of BOOKS) if (!used.has(b)) return b;
  return BOOKS[Math.floor(Math.random() * BOOKS.length)];
}

function spawn(user, wantMap) {
  const mapId = (wantMap && MAPS.includes(wantMap)) ? wantMap : MAPS[Math.floor(Math.random() * MAPS.length)];
  return {
    id: user.id, name: user.username, book: assignBook(),
    mapId, x: 3 + Math.floor(Math.random() * 8), y: 3 + Math.floor(Math.random() * 8),
    hp: 100, inBattle: false, ws: null,
  };
}

function broadcast(mapId, msg, except) {
  const room = ROOMS.get(mapId);
  if (!room) return;
  for (const p of room) if (p !== except && p.ws) p.ws.send(msg);
}

function move(p, x, y) {
  if (p.inBattle || p.hp <= 0) return;
  const dx = Math.abs(x - p.x), dy = Math.abs(y - p.y);
  if (dx > 2 || dy > 2 || x < 0 || y < 0) return;   // 防瞬移
  p.x = x; p.y = y;
  broadcast(p.mapId, { t: 'pos', id: p.id, x, y }, p);
  checkEncounter(p);
}

function checkEncounter(p) {
  if (p.inBattle || p.hp <= 0) return;
  const room = ROOMS.get(p.mapId) || new Set();
  for (const q of room) {
    if (q === p || q.inBattle || q.hp <= 0) continue;
    if (Math.abs(q.x - p.x) + Math.abs(q.y - p.y) <= 2) {
      startBattle(p, q);
      return;
    }
  }
}

function roll(n) { return 1 + Math.floor(Math.random() * n); }

function startBattle(a, b) {
  a.inBattle = b.inBattle = true;
  const rounds = [];
  let ah = a.hp, bh = b.hp;
  for (let i = 0; i < 3 && ah > 0 && bh > 0; i++) {
    const ar = roll(100) + Math.floor(ah / 5);
    const br = roll(100) + Math.floor(bh / 5);
    const win = ar >= br ? a : b;
    const dmg = roll(18) + 4;
    if (win === a) bh = Math.max(0, bh - dmg);
    else ah = Math.max(0, ah - dmg);
    rounds.push({ a: ar, b: br, dmg, to: win.id });
  }
  a.hp = ah; b.hp = bh;
  a.inBattle = b.inBattle = false;
  const result = {
    t: 'battle',
    a: { id: a.id, name: a.name, book: a.book, hp: a.hp },
    b: { id: b.id, name: b.name, book: b.book, hp: b.hp },
    rounds,
    winner: ah > bh ? a.id : (bh > ah ? b.id : null),
    dead: [a.hp <= 0 ? a.id : null, b.hp <= 0 ? b.id : null].filter(Boolean),
  };
  broadcast(a.mapId, result);
  saveBattle({
    run_id: null, a: a.id, b: b.id, result,
    created_at: new Date().toISOString(),
  });
}

// ---------- HTTP ----------
const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    });
    return res.end();
  }
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/healthz') {
    return json(res, 200, { ok: true, players: PLAYERS.size, rooms: ROOMS.size });
  }

  if (url.pathname === '/api/register' && req.method === 'POST') {
    const { username, password } = await readBody(req);
    if (!username || !password) return json(res, 400, { error: 'need username & password' });
    if (!/^[\u4e00-\u9fa5A-Za-z0-9_]{3,16}$/.test(username)) return json(res, 400, { error: 'bad username' });
    if (password.length < 6) return json(res, 400, { error: 'password too short' });
    if (USERS.has(username)) return json(res, 409, { error: 'exists' });
    const salt = crypto.randomBytes(16).toString('hex');
    USERS.set(username, { id: USERS.size + 1, pass: hashPass(password, salt), salt });
    return json(res, 200, { ok: true });
  }

  if (url.pathname === '/api/login' && req.method === 'POST') {
    const { username, password } = await readBody(req);
    const u = USERS.get(username);
    if (!u || u.pass !== hashPass(password, u.salt)) return json(res, 401, { error: 'bad login' });
    const token = newToken();
    SESSIONS.set(token, { user: { id: u.id, username }, expires: Date.now() + 7 * 864e5 });
    return json(res, 200, { ok: true, token, user: { id: u.id, username } });
  }

  if (url.pathname === '/api/me') {
    const user = auth(req);
    if (!user) return json(res, 401, { error: 'unauthorized' });
    return json(res, 200, { user });
  }

  // 调试：读最近的对局（带 key 才返回）
  if (url.pathname === '/api/battles') {
    if (url.searchParams.get('key') !== (process.env.DEBUG_KEY || 'lumenrift-debug')) {
      return json(res, 401, { error: 'unauthorized' });
    }
    if (!SUPABASE_URL || !SUPABASE_KEY) return json(res, 200, { configured: false, rows: [] });
    try {
      const r = await fetch(SUPABASE_URL + '/rest/v1/battles?select=id,a,b,result,created_at&order=created_at.desc&limit=5', {
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY },
      });
      const rows = await r.json();
      return json(res, 200, { configured: true, count: Array.isArray(rows) ? rows.length : 0, rows, lastSaveError: LAST_SAVE_ERROR });
    } catch (e) {
      return json(res, 200, { configured: true, error: String(e && e.message || e), cause: String(e && e.cause || '') });
    }
  }

  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('Lumenrift server\n');
  }

  json(res, 404, { error: 'not found' });
});

// ---------- WebSocket ----------
server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://x');
  const token = url.searchParams.get('token') || '';
  const s = SESSIONS.get(token);
  if (!s || s.expires < Date.now()) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  const user = s.user;
  const wantMap = parseInt(url.searchParams.get('map') || '', 10) || 0;
  const ws = attach(socket, {
    key: req.headers['sec-websocket-key'],
    onMessage(text) {
      let msg;
      try { msg = JSON.parse(text); } catch (e) { return; }
      const p = PLAYERS.get(user.id);
      if (!p) return;
      if (msg.t === 'move') move(p, msg.x | 0, msg.y | 0);
    },
    onClose() {
      const p = PLAYERS.get(user.id);
      if (p) {
        const room = ROOMS.get(p.mapId);
        if (room) { room.delete(p); if (!room.size) ROOMS.delete(p.mapId); }
        broadcast(p.mapId, { t: 'leave', id: p.id });
        PLAYERS.delete(user.id);
      }
    },
  });

  let p = PLAYERS.get(user.id);
  if (!p) {
    p = spawn(user, wantMap);
    PLAYERS.set(user.id, p);
  } else if (wantMap && MAPS.includes(wantMap) && wantMap !== p.mapId) {
    const oldRoom = ROOMS.get(p.mapId);
    if (oldRoom) { oldRoom.delete(p); if (!oldRoom.size) ROOMS.delete(p.mapId); }
    p.mapId = wantMap;
  }
  p.ws = ws;
  if (!ROOMS.has(p.mapId)) ROOMS.set(p.mapId, new Set());
  ROOMS.get(p.mapId).add(p);

  ws.send({
    t: 'welcome', you: { id: p.id, name: p.name, book: p.book, mapId: p.mapId, x: p.x, y: p.y, hp: p.hp },
    others: [...ROOMS.get(p.mapId)].filter(o => o !== p).map(o => ({ id: o.id, name: o.name, book: o.book, x: o.x, y: o.y, hp: o.hp })),
  });
  broadcast(p.mapId, { t: 'join', id: p.id, name: p.name, book: p.book, x: p.x, y: p.y }, p);
  checkEncounter(p);
});

server.listen(PORT, () => {
  console.log('listening on ' + PORT + ', maps=' + MAPS.length);
});
