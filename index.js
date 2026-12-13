// Lumenrift 联机服务器（零依赖）
// 规则依据：lumenrift_work/设计-世界与战斗.md（回合 3 起、RPS 策略、coin 底注、HP 10、炁 100）
// 12 座 = 12 本书：AI 先占位，真人顶替；第一个真人房主决定开局；
// 开局前所有人都在「准备房间」，房主开局后各自随机降生到本局 100 张图里。
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { attach } = require('./ws');

const PORT = process.env.PORT || 8080;
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || '';

const USERS = new Map();
const SESSIONS = new Map();
const PLAYERS = new Map();   // userId -> seat
const ROOMS = new Map();
let NEXT_ROOM = 1;
let LAST_SAVE_ERROR = null;

const BOOKS = [
  '锦书', '山盟', '莫比乌斯', '海市蜃楼', '天女散花', '森罗万象',
  '斗转星移', '枯荣', '绝弦', '回声', '燕返', '忘忧'
];

// ---------- 地图 ----------
function loadMaps() {
  try {
    const own = JSON.parse(fs.readFileSync(path.join(__dirname, 'maps.json'), 'utf8'));
    if (Array.isArray(own) && own.length) return own.map(m => m.id);
  } catch (e) {}
  return Array.from({ length: 45 }, (_, i) => i + 1);
}
const MAPS = loadMaps();
const pickMap = () => MAPS[Math.floor(Math.random() * MAPS.length)];
const randPos = () => ({ x: 3 + Math.floor(Math.random() * 8), y: 3 + Math.floor(Math.random() * 8) });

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
const roll = (n) => 1 + Math.floor(Math.random() * n);
const roomOf = (seat) => seat && seat.roomId ? ROOMS.get(seat.roomId) : null;

// ---------- 房间 ----------
function makeSeat(id, seatIndex, name, book, isAI, roomId) {
  return {
    seat: seatIndex, book, isAI, name, userId: null, ws: null, roomId,
    coins: 3, qi: 100, atk: 4, hp: 10, maxHp: 10,
    mapId: 0, x: 0, y: 0, inBattle: false, alive: true,
  };
}

function createRoom() {
  const id = NEXT_ROOM++;
  const prepMap = pickMap();
  const prep = randPos();
  const seats = [];
  for (let i = 0; i < 12; i++) {
    const s = makeSeat('ai-' + id + '-' + i, i, '旅人' + (i + 1), BOOKS[i], true, id);
    s.mapId = prepMap;
    s.x = prep.x + (i % 4);
    s.y = prep.y + Math.floor(i / 4);
    seats.push(s);
  }
  const room = { id, seats, hostId: null, started: false, prepMap, prepX: prep.x, prepY: prep.y };
  ROOMS.set(id, room);
  return room;
}

function roomStats(room) {
  const real = room.seats.filter(s => !s.isAI).length;
  return { id: room.id, real, ai: 12 - real, started: room.started, hostId: room.hostId, prepMap: room.prepMap };
}

function pickRoom() {
  let best = null;
  for (const room of ROOMS.values()) {
    if (room.started) continue;
    if (!room.seats.some(s => s.isAI)) continue;
    const real = room.seats.filter(s => !s.isAI).length;
    if (!best || real > best.real) best = { room, real };
  }
  return best ? best.room : createRoom();
}

function seatForJson(s) {
  return {
    seat: s.seat, userId: s.userId, name: s.name, book: s.book, isAI: s.isAI,
    hp: s.hp, maxHp: s.maxHp, coins: s.coins, mapId: s.mapId, x: s.x, y: s.y, alive: s.alive,
  };
}
function roster(room) { return room.seats.map(seatForJson); }
function sendTo(room, msg, exceptSeat) {
  for (const s of room.seats) if (s !== exceptSeat && s.ws) s.ws.send(msg);
}

// ---------- 持久化 ----------
function saveBattle(row) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  fetch(SUPABASE_URL + '/rest/v1/battles', {
    method: 'POST',
    headers: {
      'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY,
      'Content-Type': 'application/json', 'Prefer': 'return=minimal',
    },
    body: JSON.stringify(row),
  }).then(async (r) => {
    if (!r.ok) { const txt = await r.text(); LAST_SAVE_ERROR = r.status + ' ' + txt.slice(0, 300); }
    else LAST_SAVE_ERROR = null;
  }).catch(e => { LAST_SAVE_ERROR = String(e && e.message || e) + ' ' + String(e && e.cause || ''); });
}

// ---------- 战斗（按既定规则：RPS 策略 / coin 底注 / HP 10 / 攻击 1dATK / 魔法 1d4） ----------
// 魔法 > 攻击 > 化解 > 魔法；决策相同则双方各自结算。
function pickAction(seat) {
  const r = Math.random();
  if (seat.hp <= 3 && r < 0.30) return 'defend';
  if (r < 0.45) return 'magic';
  if (r < 0.80) return 'attack';
  return 'defend';
}
const BEATS = { magic: 'attack', attack: 'defend', defend: 'magic' };

function damageOf(seat, action) {
  if (action === 'magic') return roll(4);   // 雷鸣 1d4，作为默认魔法
  return roll(seat.atk);                    // 攻击 / 化解反击 1dATK
}

function resolveBattle(room, a, b) {
  // 底注：各押 1 coin
  a.coins = Math.max(0, a.coins - 1);
  b.coins = Math.max(0, b.coins - 1);
  let ah = a.hp, bh = b.hp;
  const rounds = [];
  let fled = null;
  for (let r = 1; r <= 12 && ah > 0 && bh > 0; r++) {
    // 第 4 回合起可以逃跑；AI 低血时有概率跑
    if (r >= 4) {
      if (a.isAI && a.hp <= 2 && Math.random() < 0.25) { fled = a; break; }
      if (b.isAI && b.hp <= 2 && Math.random() < 0.25) { fled = b; break; }
    }
    const ca = pickAction(a), cb = pickAction(b);
    let dmgA = 0, dmgB = 0;   // 打向 a / 打向 b
    if (ca === cb) {
      dmgB += damageOf(a, ca);
      dmgA += damageOf(b, cb);
    } else if (BEATS[ca] === cb) {
      dmgB += damageOf(a, ca);
    } else {
      dmgA += damageOf(b, cb);
    }
    ah = Math.max(0, ah - dmgA);
    bh = Math.max(0, bh - dmgB);
    rounds.push({ r, a: ca, b: cb, dmgA, dmgB, ah, bh });
    if (ah <= 0 || bh <= 0) break;
  }
  a.hp = ah; b.hp = bh;
  a.inBattle = b.inBattle = false;

  let winner = null, refund = 0;
  if (fled) {
    winner = fled === a ? b.seat : a.seat;    // 逃跑算平局，底注不退
    winner = null;
  } else if (ah <= 0 && bh <= 0) {
    winner = null;
  } else if (ah <= 0) {
    winner = b.seat;
  } else if (bh <= 0) {
    winner = a.seat;
  } else {
    // 打满回合：按剩余 HP 判，平则平局
    winner = ah > bh ? a.seat : (bh > ah ? b.seat : null);
  }

  if (winner !== null) {
    const w = winner === a.seat ? a : b;
    w.coins += 2;
    // 胜者收下败者的一枚（世界观），实际就是 +2
  }
  const deadSeats = [];
  for (const s of [a, b]) {
    if (s.hp <= 0 || s.coins <= 0) {
      s.alive = false;
      deadSeats.push(s.seat);
    } else {
      s.hp = Math.min(s.maxHp, s.hp + 5);   // 战后回 5
      s.qi = Math.min(100, s.qi + 25);
    }
  }
  const result = {
    t: 'battle',
    a: { seat: a.seat, name: a.name, isAI: a.isAI, hp: a.hp, coins: a.coins },
    b: { seat: b.seat, name: b.name, isAI: b.isAI, hp: b.hp, coins: b.coins },
    winner, dead: deadSeats, fled: fled ? fled.seat : null,
    rounds,
  };
  sendTo(room, result);
  saveBattle({ run_id: null, a: a.userId, b: b.userId, result, created_at: new Date().toISOString() });
}

function checkEncounter(s) {
  if (!s || s.inBattle || s.hp <= 0 || !s.alive) return;
  const room = roomOf(s);
  if (!room || !room.started) return;
  for (const o of room.seats) {
    if (o === s || o.inBattle || o.hp <= 0 || !o.alive) continue;
    if (o.mapId !== s.mapId) continue;
    if (Math.abs(o.x - s.x) + Math.abs(o.y - s.y) <= 2) { resolveBattle(room, s, o); return; }
  }
}

function spawnSeat(s) {
  s.mapId = pickMap();
  const p = randPos();
  s.x = p.x; s.y = p.y;
  s.hp = s.maxHp;
  s.inBattle = false;
  s.alive = true;
}

function startRoom(room) {
  if (room.started) return;
  room.started = true;
  for (const s of room.seats) spawnSeat(s);
  sendTo(room, { t: 'started', roomId: room.id, roster: roster(room) });
}

function moveSeat(s, x, y) {
  if (!s || s.inBattle || s.hp <= 0 || !s.alive) return;
  const room = roomOf(s);
  if (!room) return;
  const dx = Math.abs(x - s.x), dy = Math.abs(y - s.y);
  if (dx > 2 || dy > 2 || x < 0 || y < 0) return;
  s.x = x; s.y = y;
  sendTo(room, { t: 'pos', seat: s.seat, mapId: s.mapId, x, y }, s);
  if (room.started) checkEncounter(s);
}

// ---------- AI：一直在慢速走动（和人差不多的一步一步） ----------
setInterval(() => {
  for (const room of ROOMS.values()) {
    for (const s of room.seats) {
      if (!s.isAI || s.inBattle || s.hp <= 0 || !s.alive) continue;
      // 小概率换地图（NPC 也会在地图之间移动）
      if (Math.random() < 0.012) {
        s.mapId = pickMap();
        const np = randPos();
        s.x = np.x; s.y = np.y;
      } else {
        const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        const d = dirs[Math.floor(Math.random() * dirs.length)];
        s.x = Math.max(0, s.x + d[0]);
        s.y = Math.max(0, s.y + d[1]);
      }
      sendTo(room, { t: 'pos', seat: s.seat, mapId: s.mapId, x: s.x, y: s.y });
      if (room.started) checkEncounter(s);
    }
  }
}, 650);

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
    return json(res, 200, { ok: true, players: [...PLAYERS.values()].filter(s => !s.isAI).length, rooms: ROOMS.size, detail: [...ROOMS.values()].map(roomStats) });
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
  const room = pickRoom();
  const seat = room.seats.find(x => x.isAI);
  if (!seat) { socket.write('HTTP/1.1 503 Full\r\n\r\n'); return socket.destroy(); }

  seat.isAI = false;
  seat.userId = user.id;
  seat.name = user.username;
  seat.hp = seat.maxHp;
  seat.alive = true;
  seat.coins = 3;
  seat.mapId = room.prepMap;
  seat.x = room.prepX + (seat.seat % 4);
  seat.y = room.prepY + Math.floor(seat.seat / 4);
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
        cur.isAI = true;
        cur.userId = null;
        cur.name = '旅人' + (cur.seat + 1);
        cur.ws = null;
        cur.hp = cur.maxHp;
        cur.alive = true;
        cur.coins = 3;
        cur.mapId = r.prepMap;
        cur.x = r.prepX + (cur.seat % 4);
        cur.y = r.prepY + Math.floor(cur.seat / 4);
        if (r.hostId === user.id) {
          const nextHost = r.seats.find(x => !x.isAI);
          r.hostId = nextHost ? nextHost.userId : null;
        }
        sendTo(r, { t: 'roster', roomId: r.id, hostId: r.hostId, roster: roster(r) });
        if (r.seats.every(x => x.isAI)) ROOMS.delete(r.id);
      }
      PLAYERS.delete(user.id);
    },
  });

  if (PLAYERS.has(user.id)) PLAYERS.delete(user.id);
  seat.ws = ws;
  PLAYERS.set(user.id, seat);

  ws.send({
    t: 'welcome',
    roomId: room.id,
    host: room.hostId === user.id,
    started: room.started,
    prepMap: room.prepMap,
    you: { seat: seat.seat, name: seat.name, book: seat.book, mapId: seat.mapId, x: seat.x, y: seat.y, hp: seat.hp, coins: seat.coins },
    roster: roster(room),
  });
  sendTo(room, { t: 'roster', roomId: room.id, hostId: room.hostId, roster: roster(room) }, seat);
});

server.listen(PORT, () => {
  console.log('listening on ' + PORT + ', maps=' + MAPS.length);
});
