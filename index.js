// Lumenrift 联机服务器（零依赖）
// 12 个座位 = 12 本书：AI 先占位，真实玩家进来顶替 AI；
// 第一个真实玩家成为房主，由房主决定开局；开局后全员随机降生到 100 张图里。
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { attach } = require('./ws');

const PORT = process.env.PORT || 8080;
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || '';

const USERS = new Map();      // username -> {id, pass, salt}
const SESSIONS = new Map();   // token -> {user, expires}
const PLAYERS = new Map();    // userId -> seat
const ROOMS = new Map();      // roomId -> room
let NEXT_ROOM = 1;
let LAST_SAVE_ERROR = null;
const roomOf = (seat) => seat && seat.roomId ? ROOMS.get(seat.roomId) : null;

const BOOKS = [
  '锦书', '山盟', '莫比乌斯', '海市蜃楼', '天女散花', '森罗万象',
  '斗转星移', '枯荣', '绝弦', '回声', '燕返', '忘忧'
];

// ---------- 地图清单 ----------
function loadMaps() {
  try {
    const own = JSON.parse(fs.readFileSync(path.join(__dirname, 'maps.json'), 'utf8'));
    if (Array.isArray(own) && own.length) return own.map(m => m.id);
  } catch (e) {}
  try {
    const run = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'runs', 'run-demo.json'), 'utf8'));
    return run.maps.map(m => m.id);
  } catch (e) {}
  return Array.from({ length: 45 }, (_, i) => i + 1);
}
const MAPS = loadMaps();

// ---------- 工具 ----------
function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 32).toString('hex'); }
function newToken() { return crypto.randomBytes(24).toString('hex'); }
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
function roll(n) { return 1 + Math.floor(Math.random() * n); }

// ---------- 房间 ----------
function createRoom() {
  const id = NEXT_ROOM++;
  const seats = [];
  for (let i = 0; i < 12; i++) {
    seats.push({
      seat: i, book: BOOKS[i], isAI: true, name: '旅人' + (i + 1), userId: null,
      ws: null, mapId: 0, x: 0, y: 0, hp: 100, inBattle: false, roomId: id,
    });
  }
  const room = { id, seats, hostId: null, started: false };
  ROOMS.set(id, room);
  return room;
}

function roomStats(room) {
  const real = room.seats.filter(s => !s.isAI).length;
  const ai = 12 - real;
  return { id: room.id, real, ai, started: room.started, hostId: room.hostId };
}

// 匹配：进真实玩家最多的、还有 AI 位可顶替的房间
function pickRoom() {
  let best = null;
  for (const room of ROOMS.values()) {
    if (room.started) continue;
    const hasAISeat = room.seats.some(s => s.isAI);
    if (!hasAISeat) continue;
    const real = room.seats.filter(s => !s.isAI).length;
    if (!best || real > best.real) best = { room, real };
  }
  return best ? best.room : createRoom();
}

function seatForJson(s) {
  return { seat: s.seat, userId: s.userId, name: s.name, book: s.book, isAI: s.isAI, hp: s.hp, mapId: s.mapId, x: s.x, y: s.y };
}
function roster(room) { return room.seats.map(seatForJson); }

function sendTo(room, msg, exceptSeat) {
  for (const s of room.seats) {
    if (s !== exceptSeat && s.ws) s.ws.send(msg);
  }
}

// ---------- 持久化 ----------
function saveBattle(row) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  fetch(SUPABASE_URL + '/rest/v1/battles', {
    method: 'POST',
    headers: {
      'apikey': SUPABASE_KEY,
      'Authorization': 'Bearer ' + SUPABASE_KEY,
      'Content-Type': 'application/json',
      'Prefer': 'return=minimal',
    },
    body: JSON.stringify(row),
  }).then(async (r) => {
    if (!r.ok) {
      const txt = await r.text();
      LAST_SAVE_ERROR = r.status + ' ' + txt.slice(0, 300);
      console.error('saveBattle http', r.status, txt.slice(0, 300));
    } else {
      LAST_SAVE_ERROR = null;
    }
  }).catch(e => {
    LAST_SAVE_ERROR = String(e && e.message || e) + ' ' + String(e && e.cause || '');
    console.error('saveBattle failed:', e && e.message, e && e.cause);
  });
}

// ---------- 开局 ----------
function spawnSeat(s) {
  s.mapId = (s.wantMap && MAPS.includes(s.wantMap)) ? s.wantMap : MAPS[Math.floor(Math.random() * MAPS.length)];
  s.x = 3 + Math.floor(Math.random() * 8);
  s.y = 3 + Math.floor(Math.random() * 8);
  s.hp = 100;
  s.inBattle = false;
}

function startRoom(room) {
  if (room.started) return;
  room.started = true;
  for (const s of room.seats) spawnSeat(s);
  for (const s of room.seats) {
    if (s.isAI) { s.name = s.name; }
  }
  sendTo(room, { t: 'started', roomId: room.id, roster: roster(room) });
}

// ---------- 移动与遭遇 ----------
function moveSeat(s, x, y) {
  if (!s || s.inBattle || s.hp <= 0) return;
  const room = roomOf(s);
  if (!room || !room.started) return;
  const dx = Math.abs(x - s.x), dy = Math.abs(y - s.y);
  if (dx > 2 || dy > 2 || x < 0 || y < 0) return;
  s.x = x; s.y = y;
  sendTo(room, { t: 'pos', seat: s.seat, mapId: s.mapId, x, y }, s);
  checkEncounter(s);
}

function checkEncounter(s) {
  if (!s || s.inBattle || s.hp <= 0) return;
  const room = roomOf(s);
  if (!room || !room.started) return;
  for (const o of room.seats) {
    if (o === s || o.inBattle || o.hp <= 0) continue;
    if (o.mapId !== s.mapId) continue;
    if (o.isAI && s.isAI) continue;                 // AI 不互打，免得刷屏
    if (Math.abs(o.x - s.x) + Math.abs(o.y - s.y) <= 2) { startBattle(room, s, o); return; }
  }
}

function startBattle(room, a, b) {
  a.inBattle = b.inBattle = true;
  const rounds = [];
  let ah = a.hp, bh = b.hp;
  for (let i = 0; i < 3 && ah > 0 && bh > 0; i++) {
    const ar = roll(100) + Math.floor(ah / 5);
    const br = roll(100) + Math.floor(bh / 5);
    const win = ar >= br ? a : b;
    const dmg = roll(18) + 4;
    if (win === a) bh = Math.max(0, bh - dmg); else ah = Math.max(0, ah - dmg);
    rounds.push({ a: ar, b: br, dmg, to: win.seat });
  }
  a.hp = ah; b.hp = bh;
  a.inBattle = b.inBattle = false;
  const result = {
    t: 'battle',
    a: { seat: a.seat, name: a.name, book: a.book, isAI: a.isAI, hp: a.hp },
    b: { seat: b.seat, name: b.name, book: b.book, isAI: b.isAI, hp: b.hp },
    rounds,
    winner: ah > bh ? a.seat : (bh > ah ? b.seat : null),
    dead: [a.hp <= 0 ? a.seat : null, b.hp <= 0 ? b.seat : null].filter(v => v !== null),
  };
  sendTo(room, result);
  saveBattle({ run_id: null, a: a.userId, b: b.userId || null, result, created_at: new Date().toISOString() });
}

// ---------- AI 行动 ----------
setInterval(() => {
  for (const room of ROOMS.values()) {
    if (!room.started) continue;
    for (const s of room.seats) {
      if (!s.isAI || s.inBattle || s.hp <= 0) continue;
      const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      const d = dirs[Math.floor(Math.random() * dirs.length)];
      s.x = Math.max(0, s.x + d[0]);
      s.y = Math.max(0, s.y + d[1]);
      sendTo(room, { t: 'pos', seat: s.seat, mapId: s.mapId, x: s.x, y: s.y });
      checkEncounter(s);
    }
  }
}, 5000);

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
    const rooms = [...ROOMS.values()].map(roomStats);
    return json(res, 200, { ok: true, players: [...PLAYERS.values()].filter(s => !s.isAI).length, rooms: ROOMS.size, detail: rooms });
  }

  if (url.pathname === '/api/rooms') {
    return json(res, 200, { rooms: [...ROOMS.values()].map(roomStats) });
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
  const room = pickRoom();
  const seat = room.seats.find(x => x.isAI) || room.seats.find(x => x.isAI == false && !x.ws);
  if (!seat) { socket.write('HTTP/1.1 503 Full\r\n\r\n'); return socket.destroy(); }

  // 顶替 AI 座位，书沿用这个座位
  seat.isAI = false;
  seat.userId = user.id;
  seat.name = user.username;
  seat.hp = 100;
  seat.wantMap = wantMap;
  if (room.hostId == null) room.hostId = user.id;

  const ws = attach(socket, {
    key: req.headers['sec-websocket-key'],
    onMessage(text) {
      let msg;
      try { msg = JSON.parse(text); } catch (e) { return; }
      const cur = PLAYERS.get(user.id);
      if (!cur) return;
      if (msg.t === 'move') moveSeat(cur, msg.x | 0, msg.y | 0);
      if (msg.t === 'start') {
        const r = roomOf(cur);
        if (r && r.hostId === user.id && !r.started) startRoom(r);
      }
    },
    onClose() {
      const cur = PLAYERS.get(user.id);
      if (!cur) return;
      const r = roomOf(cur);
      if (r) {
        // 座位退回 AI
        cur.isAI = true;
        cur.userId = null;
        cur.name = '旅人' + (cur.seat + 1);
        cur.ws = null;
        cur.hp = 100;
        cur.inBattle = false;
        if (r.hostId === user.id) {
          const nextHost = r.seats.find(x => !x.isAI);
          r.hostId = nextHost ? nextHost.userId : null;
        }
        sendTo(r, { t: 'leave', seat: cur.seat, name: cur.name });
        sendTo(r, { t: 'roster', roomId: r.id, hostId: r.hostId, roster: roster(r) });
        if (r.seats.every(x => x.isAI)) { ROOMS.delete(r.id); }
      }
      PLAYERS.delete(user.id);
    },
  });

  const existing = PLAYERS.get(user.id);
  if (existing) { PLAYERS.delete(user.id); }

  seat.ws = ws;
  PLAYERS.set(user.id, seat);

  ws.send({
    t: 'welcome',
    roomId: room.id,
    host: room.hostId === user.id,
    started: room.started,
    you: { seat: seat.seat, name: seat.name, book: seat.book, mapId: seat.mapId, x: seat.x, y: seat.y, hp: seat.hp },
    roster: roster(room),
  });
  sendTo(room, { t: 'join', seat: seat.seat, name: seat.name, book: seat.book, isAI: false }, seat);
  sendTo(room, { t: 'roster', roomId: room.id, hostId: room.hostId, roster: roster(room) }, seat);
});

server.listen(PORT, () => {
  console.log('listening on ' + PORT + ', maps=' + MAPS.length);
});
