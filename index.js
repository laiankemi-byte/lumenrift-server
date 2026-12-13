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

// 12 本魔法书（数据来自游戏工程的 Skills/Items，见 books.json）
function loadBooks() {
  try {
    const arr = JSON.parse(fs.readFileSync(path.join(__dirname, 'books.json'), 'utf8'));
    if (Array.isArray(arr) && arr.length >= 12) return arr;
  } catch (e) {}
  return Array.from({ length: 12 }, (_, i) => ({ book: i + 1, name: '魔法书·' + String(i + 1).padStart(2, '0'), skills: [] }));
}
const BOOKS = loadBooks();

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
    seat: seatIndex, book: book.name, bookIndex: book.book, skills: book.skills || [],
    isAI, name, userId: null, ws: null, roomId,
    coins: 3, qi: 100, atk: 4, hp: 20, maxHp: 20, lock: true, revived: false, usedSkills: [],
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

// ---------- 战斗（规则：RPS 策略 / HP 20 起始 / 锁 10 血 / 首次归零用 coin 换 5 HP / 无逃跑 / 无经验） ----------
// 魔法 > 攻击 > 化解 > 魔法；决策相同则双方各自结算。
// 锁 10 血：一次伤害若会把 HP 打到 10 以下，HP 停在 10、锁失效、该方当场判负。
// 首次 HP 归零：coin > 0 则消耗 1 枚换 5 HP（每场一次），否则死亡。
const BEATS = { magic: 'attack', attack: 'defend', defend: 'magic' };

function rollDice(dice) {
  let sum = 0;
  for (let i = 0; i < dice[0]; i++) sum += roll(dice[1]);
  return sum;
}

function usableSkills(seat) {
  return (seat.skills || []).filter(sk => seat.usedSkills.indexOf(sk.id) < 0 && seat.qi >= sk.qi);
}

function chooseAction(seat) {
  const skills = usableSkills(seat);
  const r = Math.random();
  if (seat.hp <= 12 && r < 0.30) return { kind: 'defend' };
  if (skills.length && r < 0.70) return { kind: 'skill', skill: skills[Math.floor(Math.random() * skills.length)] };
  return { kind: 'attack' };
}

function actionClass(act) { return act.kind === 'skill' ? 'magic' : act.kind; }

function actionDamage(seat, act, counter) {
  if (act.kind === 'skill') return rollDice(act.skill.dice);
  return roll(seat.atk);   // 攻击 / 化解反击
}

// 返回 'ok' | 'lockbroken' | 'dead' | 'revived'
function applyDamage(target, dmg) {
  if (target.lock && target.hp > 10 && target.hp - dmg < 10) {
    target.hp = 10;
    target.lock = false;
    return 'lockbroken';
  }
  target.hp -= dmg;
  if (target.hp <= 0) {
    if (!target.revived && target.coins > 0) {
      target.coins -= 1;
      target.revived = true;
      target.hp = 5;
      return 'revived';
    }
    target.hp = 0;
    return 'dead';
  }
  return 'ok';
}

function resolveBattle(room, a, b) {
  // 底注：各押 1 coin（没有奖赏阶段）
  a.coins = Math.max(0, a.coins - 1);
  b.coins = Math.max(0, b.coins - 1);
  a.inBattle = b.inBattle = true;
  a.lock = b.lock = true;
  a.revived = b.revived = false;
  a.usedSkills = []; b.usedSkills = [];

  const rounds = [];
  let winner = null, loser = null, reason = '';

  for (let r = 1; r <= 12; r++) {
    const aa = chooseAction(a);
    const ab = chooseAction(b);
    // 扣炁 / 标记已用
    for (const [seat, act] of [[a, aa], [b, ab]]) {
      if (act.kind === 'skill') {
        seat.qi -= act.skill.qi;
        seat.usedSkills.push(act.skill.id);
      }
    }
    const ca = actionClass(aa), cb = actionClass(ab);
    const hits = [];   // {target, dmg}
    if (ca === cb) {
      hits.push({ target: b, dmg: actionDamage(a, aa) });
      hits.push({ target: a, dmg: actionDamage(b, ab) });
    } else if (BEATS[ca] === cb) {
      hits.push({ target: b, dmg: actionDamage(a, aa) });
    } else {
      hits.push({ target: a, dmg: actionDamage(b, ab) });
    }
    const events = [];
    for (const h of hits) {
      if (h.target.hp <= 0) continue;
      const res = applyDamage(h.target, h.dmg);
      events.push({ seat: h.target.seat, dmg: h.dmg, res, hp: h.target.hp });
      // 锁血破了就结束战斗（避免第一场战斗直接因 HP 归零被淘汰），不淘汰、不掉书
      // HP 归零（且没有 coin 换血机会）才淘汰
      if (res === 'lockbroken') {
        loser = h.target; winner = h.target === a ? b : a;
        reason = 'lock';
      } else if (res === 'dead') {
        loser = h.target; winner = h.target === a ? b : a;
        reason = 'dead';
      }
    }
    rounds.push({
      r,
      a: aa.kind === 'skill' ? aa.skill.name : aa.kind,
      b: ab.kind === 'skill' ? ab.skill.name : ab.kind,
      events, hpA: a.hp, hpB: b.hp,
    });
    if (winner) break;
  }
  if (!winner) {
    if (a.hp > b.hp) { winner = a; loser = b; reason = 'hp'; }
    else if (b.hp > a.hp) { winner = b; loser = a; reason = 'hp'; }
  }

  if (winner) winner.coins += 2;   // 收下对方押的一枚（净 +1）

  const deadSeats = [];
  for (const s of [a, b]) {
    if (s.hp <= 0) {
      s.alive = false;
      s.hp = 0;
      deadSeats.push(s.seat);
      s.book = null;              // 魔法书消失
      s.skills = [];
      dropLoot(s);                // 原地只留剩下的 coin
      if (room) sendTo(room, { t: 'died', seat: s.seat, name: s.name, mapId: s.mapId, x: s.x, y: s.y });
    } else {
      s.hp = Math.min(s.maxHp, s.hp + 5);
      s.qi = Math.min(100, s.qi + 25);
      s.lock = true;              // 每场战斗重新获得一次锁血
      s.revived = false;
    }
    s.inBattle = false;
  }

  const result = {
    t: 'battle',
    a: { seat: a.seat, name: a.name, isAI: a.isAI, hp: a.hp, coins: a.coins, book: a.book },
    b: { seat: b.seat, name: b.name, isAI: b.isAI, hp: b.hp, coins: b.coins, book: b.book },
    winner: winner ? winner.seat : null,
    dead: deadSeats,
    reason,
    rounds,
  };
  sendTo(room, result);
  saveBattle({ run_id: null, a: a.userId, b: b.userId, result, created_at: new Date().toISOString() });
}

// ---------- 遗产：非战斗状态死亡时原地留下 coin ----------
const LOOTS = [];

function dropLoot(seat) {
  if (seat.coins > 0) {
    LOOTS.push({ mapId: seat.mapId, x: seat.x, y: seat.y, coins: seat.coins, from: seat.name });
    seat.coins = 0;
  }
}

function dieOutsideBattle(seat) {
  seat.alive = false;
  seat.hp = 0;
  seat.book = null;
  seat.skills = [];
  dropLoot(seat);
  const room = roomOf(seat);
  if (room) sendTo(room, { t: 'died', seat: seat.seat, name: seat.name, mapId: seat.mapId, x: seat.x, y: seat.y });
}

function pickupLoot(seat) {
  for (let i = LOOTS.length - 1; i >= 0; i--) {
    const l = LOOTS[i];
    if (l.mapId === seat.mapId && Math.abs(l.x - seat.x) + Math.abs(l.y - seat.y) <= 1) {
      seat.coins += l.coins;
      LOOTS.splice(i, 1);
      const room = roomOf(seat);
      if (room) sendTo(room, { t: 'loot', seat: seat.seat, coins: l.coins, from: l.from });
    }
  }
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
  s.mapId = (s.wantMap && MAPS.indexOf(s.wantMap) >= 0) ? s.wantMap : pickMap();
  const p = randPos();
  s.x = p.x; s.y = p.y;
  s.hp = s.maxHp;
  s.lock = true;
  s.revived = false;
  s.usedSkills = [];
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
  pickupLoot(s);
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
  const wantMap = parseInt(url.searchParams.get('map') || '', 10) || 0;
  const room = pickRoom();
  const seat = room.seats.find(x => x.isAI);
  if (!seat) { socket.write('HTTP/1.1 503 Full\r\n\r\n'); return socket.destroy(); }

  seat.isAI = false;
  seat.userId = user.id;
  seat.name = user.username;
  seat.hp = seat.maxHp;
  seat.alive = true;
  seat.coins = 3;
  seat.wantMap = wantMap;
  seat.mapId = (wantMap && MAPS.indexOf(wantMap) >= 0) ? wantMap : room.prepMap;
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
    you: { seat: seat.seat, userId: user.id, name: seat.name, book: seat.book, bookIndex: seat.bookIndex, skills: (seat.skills || []).map(s => s.name), mapId: seat.mapId, x: seat.x, y: seat.y, hp: seat.hp, coins: seat.coins },
    roster: roster(room),
  });
  sendTo(room, { t: 'roster', roomId: room.id, hostId: room.hostId, roster: roster(room) }, seat);
});

server.listen(PORT, () => {
  console.log('listening on ' + PORT + ', maps=' + MAPS.length);
});
