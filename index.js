// Lumenrift 联机服务器（零依赖）
// 规则：12 本魔法书 / 12 座 / 准备房间 / 视线遭遇 / RPS 战斗 / 一次锁血 / coin 换血 / 淘汰掉书掉币
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { attach } = require('./ws');
const geo = require('./geo');
const db = require('./db');

const PORT = process.env.PORT || 8080;
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const LOGTAIL = process.env.LOGTAIL_SOURCE_TOKEN || '';

const USERS = new Map();
const SESSIONS = new Map();
const PLAYERS = new Map();
const ROOMS = new Map();
const LOOTS = [];
const BATTLES = new Map();
const USER_BATTLE = new Map();
let NEXT_ROOM = 1, NEXT_BATTLE = 1;
let LAST_SAVE_ERROR = null;

function log(obj) {
  if (!LOGTAIL) return;
  fetch('https://in.logs.betterstack.com', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + LOGTAIL, 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ dt: new Date().toISOString(), service: 'lumenrift-server' }, obj)),
  }).catch(() => {});
}

// ---------- 书 / 地图 ----------
function loadJson(name, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8')); } catch (e) { return fallback; }
}
const BOOKS = loadJson('books.json', []);
const MAPS = (loadJson('maps.json', []) || []).map(m => m.id);
const pickMap = () => MAPS[Math.floor(Math.random() * MAPS.length)];
const randPos = () => ({ x: 3 + Math.floor(Math.random() * 8), y: 3 + Math.floor(Math.random() * 8) });
const roll = n => 1 + Math.floor(Math.random() * n);
const roomOf = s => s && s.roomId ? ROOMS.get(s.roomId) : null;

function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 32).toString('hex'); }
function newToken() { return crypto.randomBytes(24).toString('hex'); }
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
  });
}
function auth(req) {
  const h = req.headers.authorization || '';
  const s = SESSIONS.get(h.replace(/^Bearer /, ''));
  return s && s.expires > Date.now() ? s.user : null;
}

// ---------- 座位 ----------
function makeSeat(seatIndex, book, name, isAI, roomId) {
  return {
    seat: seatIndex, book: book.name, bookIndex: book.book, skills: book.skills || [],
    isAI, name, userId: null, ws: null, roomId,
    coins: 3, qi: 100, atk: 4, hp: 20, maxHp: 20,
    lock: true, revived: false, usedSkills: [], poison: 0,
    mapId: 0, x: 0, y: 0, dir: 2, inBattle: false, alive: true,
    personality: ['aggressive', 'cautious', 'opportunistic'][Math.floor(Math.random() * 3)],
  };
}

function createRoom() {
  const id = NEXT_ROOM++;
  const prepMap = pickMap();
  const prep = randPos();
  const seats = [];
  for (let i = 0; i < 12; i++) {
    const s = makeSeat(i, BOOKS[i] || { name: '魔法书·' + (i + 1), book: i + 1, skills: [] }, '旅人' + (i + 1), true, id);
    s.mapId = prepMap;
    s.x = prep.x + (i % 4);
    s.y = prep.y + Math.floor(i / 4);
    seats.push(s);
  }
  const room = { id, seats, hostId: null, started: false, prepMap, prepX: prep.x, prepY: prep.y };
  ROOMS.set(id, room);
  return room;
}
function roomStats(r) {
  const real = r.seats.filter(s => !s.isAI).length;
  return { id: r.id, real, ai: 12 - real, started: r.started, hostId: r.hostId, prepMap: r.prepMap };
}
function pickRoom() {
  let best = null;
  for (const r of ROOMS.values()) {
    if (r.started || !r.seats.some(s => s.isAI)) continue;
    const real = r.seats.filter(s => !s.isAI).length;
    if (!best || real > best.real) best = { room: r, real };
  }
  return best ? best.room : createRoom();
}
function seatJson(s) {
  return {
    seat: s.seat, userId: s.userId, name: s.name, book: s.book, isAI: s.isAI,
    hp: s.hp, maxHp: s.maxHp, coins: s.coins, qi: s.qi, poison: s.poison,
    mapId: s.mapId, x: s.x, y: s.y, dir: s.dir, alive: s.alive,
  };
}
const roster = r => r.seats.map(seatJson);
function sendTo(room, msg, except) {
  for (const s of room.seats) if (s !== except && s.ws) s.ws.send(msg);
}

// ---------- 遗产 ----------
function dropLoot(seat) {
  if (seat.coins > 0) {
    LOOTS.push({ mapId: seat.mapId, x: seat.x, y: seat.y, coins: seat.coins, from: seat.name });
    seat.coins = 0;
  }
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
function dieOutsideBattle(seat) {
  if (!seat.alive) return;
  seat.alive = false;
  seat.hp = 0;
  seat.book = null;
  seat.skills = [];
  dropLoot(seat);
  const room = roomOf(seat);
  if (room) sendTo(room, { t: 'died', seat: seat.seat, name: seat.name, mapId: seat.mapId, x: seat.x, y: seat.y });
  log({ event: 'death_outside', seat: seat.seat, name: seat.name });
}

// ---------- 中毒等状态：每走一步算一回合 ----------
function tickPoison(seat) {
  if (!seat.poison || seat.poison <= 0 || !seat.alive) return;
  const dmg = roll(seat.poison);
  seat.hp -= dmg;
  seat.poison = Math.max(0, seat.poison - roll(seat.poison));
  const room = roomOf(seat);
  if (room) sendTo(room, { t: 'status', seat: seat.seat, hp: seat.hp, poison: seat.poison, dmg });
  if (seat.hp <= 0 && !seat.inBattle) {
    if (seat.coins > 0 && !seat.revived) {
      seat.coins -= 1; seat.revived = true; seat.hp = 5;
      if (room) sendTo(room, { t: 'status', seat: seat.seat, hp: seat.hp, coins: seat.coins, revive: true });
    } else {
      dieOutsideBattle(seat);
    }
  }
}

// ---------- 视线遭遇 ----------
// 相邻必触发；否则同行/同列、朝对方、距离 2–4、视线无遮挡
function sees(a, b) {
  if (a.mapId !== b.mapId) return false;
  const dx = b.x - a.x, dy = b.y - a.y;
  const dist = Math.abs(dx) + Math.abs(dy);
  if (dist <= 1) return true;
  if (dist > 4 || geo.dirToward(a.x, a.y, b.x, b.y) !== a.dir) return false;
  return geo.lineClear(a.mapId, a.x, a.y, b.x, b.y);
}
function checkEncounter(s) {
  if (!s || s.inBattle || !s.alive || s.hp <= 0) return;
  const room = roomOf(s);
  if (!room || !room.started) return;
  for (const o of room.seats) {
    if (o === s || o.inBattle || !o.alive || o.hp <= 0) continue;
    if (sees(s, o) || sees(o, s)) { startBattle(room, s, o); return; }
  }
}

// ---------- 战斗 ----------
function battleSkillList(seat) {
  return (seat.skills || []).filter(sk => seat.usedSkills.indexOf(sk.id) < 0 && seat.qi >= sk.qi);
}
function rollDice(d) { let n = 0; for (let i = 0; i < d[0]; i++) n += roll(d[1]); return n; }

function battleStart(room, a, b) {
  const st = {
    id: NEXT_BATTLE++, room, a, b, round: 0, over: false,
    choices: {}, timer: null,
    mods: {
      [a.seat]: { atk: 0, weaken: 0, shield: 0 },
      [b.seat]: { atk: 0, weaken: 0, shield: 0 },
    },
  };
  a.inBattle = b.inBattle = true;
  a.usedSkills = []; b.usedSkills = [];
  a.revived = false; b.revived = false;
  a.coins = Math.max(0, a.coins - 1);
  b.coins = Math.max(0, b.coins - 1);
  BATTLES.set(st.id, st);
  if (a.userId) USER_BATTLE.set(a.userId, st.id);
  if (b.userId) USER_BATTLE.set(b.userId, st.id);
  for (const [self, foe] of [[a, b], [b, a]]) {
    if (!self.isAI && self.ws) {
      self.ws.send({
        t: 'battleStart', battleId: st.id,
        you: sideJson(self), foe: sideJson(foe),
        skills: battleSkillList(self),
      });
    }
  }
  log({ event: 'battle_start', a: a.seat, b: b.seat, aAI: a.isAI, bAI: b.isAI });
  nextRound(st);
}

function sideJson(s) {
  return { seat: s.seat, name: s.name, hp: s.hp, maxHp: s.maxHp, coins: s.coins, qi: s.qi, book: s.book, isAI: s.isAI };
}

const AI_KINDS = ['attack', 'defend', 'skill'];
function aiChoose(st, self, foe) {
  const skills = battleSkillList(self);
  const r = Math.random();
  if (self.hp <= 6 && r < 0.45) return { kind: 'defend' };
  if (skills.length && r < 0.72) {
    const sk = skills[Math.floor(Math.random() * skills.length)];
    return { kind: 'skill', skillId: sk.id };
  }
  return { kind: 'attack' };
}

function nextRound(st) {
  if (st.over) return;
  st.round++;
  st.choices = {};
  for (const seat of [st.a, st.b]) {
    if (seat.isAI) {
      st.choices[seat.seat] = aiChoose(st, seat, seat === st.a ? st.b : st.a);
    } else if (seat.ws) {
      seat.ws.send({
        t: 'choose', battleId: st.id, round: st.round,
        you: sideJson(seat), foe: sideJson(seat === st.a ? st.b : st.a),
        skills: battleSkillList(seat),
      });
    } else {
      st.choices[seat.seat] = { kind: 'attack' };
    }
  }
  if (Object.keys(st.choices).length === 2) return resolveRound(st);
  clearTimeout(st.timer);
  st.timer = setTimeout(() => {
    for (const seat of [st.a, st.b]) {
      if (!st.choices[seat.seat]) st.choices[seat.seat] = seat.isAI ? aiChoose(st, seat, seat === st.a ? st.b : st.a) : { kind: 'attack' };
    }
    resolveRound(st);
  }, 12000);
}

function battleAction(st, seat, choice) {
  const foe = seat === st.a ? st.b : st.a;
  if (!choice || !choice.kind) choice = { kind: 'attack' };
  if (choice.kind === 'skill') {
    const sk = (seat.skills || []).find(x => x.id === choice.skillId);
    if (!sk || seat.usedSkills.indexOf(sk.id) >= 0 || seat.qi < sk.qi) return { kind: 'attack' };
    seat.qi -= sk.qi;
    seat.usedSkills.push(sk.id);
    return { kind: 'skill', skill: sk };
  }
  if (choice.kind === 'defend') return { kind: 'defend' };
  return { kind: 'attack' };
}

const BEATS = { magic: 'attack', attack: 'defend', defend: 'magic' };
function klass(act) { return act.kind === 'skill' ? 'magic' : act.kind; }

function actionDamage(st, seat, act) {
  const mod = st.mods[seat.seat];
  let dmg;
  if (act.kind === 'skill') dmg = rollDice(act.skill.dice);
  else dmg = roll(seat.atk + mod.atk);
  if (act.kind === 'skill' && act.skill.id === 43) dmg = roll(100);   // 天女散花
  if (act.kind === 'skill' && act.skill.id === 50) dmg = roll(5) + roll(5); // 鬼火
  if (act.kind === 'skill' && act.skill.id === 51) dmg = roll(5) + roll(5); // 落英缤纷
  dmg = Math.max(0, dmg - mod.weaken);
  return dmg;
}

function dealDamage(st, target, dmg) {
  const mod = st.mods[target.seat];
  if (mod.shield > 0) {
    const absorb = Math.min(mod.shield, dmg);
    mod.shield -= absorb;
    dmg -= absorb;
    if (dmg <= 0) return { res: 'shield', hp: target.hp };
  }
  if (target.lock && target.hp - dmg < 10) {
    target.hp = 10;
    target.lock = false;
    return { res: 'lock', hp: 10 };
  }
  target.hp -= dmg;
  if (target.hp <= 0) {
    if (!target.revived && target.coins > 0) {
      target.coins -= 1;
      target.revived = true;
      target.hp = 5;
      return { res: 'revive', hp: 5 };
    }
    target.hp = 0;
    return { res: 'dead', hp: 0 };
  }
  return { res: 'hit', hp: target.hp };
}

// 技能附加效果（按设计文档的常见条目）
function skillEffects(st, self, foe, sk, events) {
  if (!sk) return;
  const id = sk.id;
  if (id === 6) { self.hp = Math.min(self.maxHp, self.hp + roll(2)); foe.poison += 1; }        // 寄生
  else if (id === 11) { self.hp = Math.max(0, self.hp - roll(2)); }                            // 溶解反噬
  else if (id === 36) { st.mods[self.seat].weaken += roll(3); self.poison = 0; }               // 忘忧
  else if (id === 38) { self.hp = Math.max(0, self.hp - (roll(5) + roll(5))); foe.poison += roll(5) + roll(5); } // 锦书
  else if (id === 39) {                                                                        // 森罗万象
    self.hp = Math.min(self.maxHp, self.hp + rollDice([roll(5), roll(5)]));
    foe.hp = Math.max(0, foe.hp - rollDice([roll(5), roll(5)]));
  } else if (id === 41) { st.mods[self.seat].shield += roll(25); }                             // 假面
  else if (id === 42) { st.mods[self.seat].atk += roll(50); }                                  // 超载
  else if (id === 44) { foe.poison += roll(25); }                                              // 祈愿
  else if (id === 48) { self.hp = Math.min(self.maxHp, self.hp + roll(4)); }                   // 百川
  else if (id === 24) { st.mods[foe.seat].atk -= roll(3); }                                    // 扬沙
}

function resolveRound(st) {
  if (st.over) return;
  clearTimeout(st.timer);
  const A = st.a, B = st.b;
  const actA = battleAction(st, A, st.choices[A.seat]);
  const actB = battleAction(st, B, st.choices[B.seat]);
  const cA = klass(actA), cB = klass(actB);
  const hits = [];
  if (cA === cB) {
    hits.push({ t: B, dmg: actionDamage(st, A, actA), by: A, act: actA });
    hits.push({ t: A, dmg: actionDamage(st, B, actB), by: B, act: actB });
  } else if (BEATS[cA] === cB) {
    hits.push({ t: B, dmg: actionDamage(st, A, actA), by: A, act: actA });
  } else {
    hits.push({ t: A, dmg: actionDamage(st, B, actB), by: B, act: actB });
  }
  const events = [];
  let over = false, loser = null;
  for (const h of hits) {
    if (h.t.hp <= 0) continue;
    const r = dealDamage(st, h.t, h.dmg);
    events.push({ seat: h.t.seat, dmg: h.dmg, res: r.res, hp: h.t.hp });
    // 技能附加
    skillEffects(st, h.by, h.t, h.act.kind === 'skill' ? h.act.skill : null, events);
    if (r.res === 'dead') { over = true; loser = h.t; }
    else if (r.res === 'lock') { over = true; loser = h.t; }
  }
  // 自身技能附加（非伤害类）
  if (actA.kind === 'skill') skillEffects(st, A, B, actA.skill, events);
  if (actB.kind === 'skill') skillEffects(st, B, A, actB.skill, events);

  const payload = {
    t: 'battleRound', battleId: st.id, round: st.round,
    a: sideJson(A), b: sideJson(B),
    actA: actA.kind === 'skill' ? actA.skill.name : actA.kind,
    actB: actB.kind === 'skill' ? actB.skill.name : actB.kind,
    events,
  };
  for (const s of [A, B]) if (!s.isAI && s.ws) s.ws.send(payload);

  if (over) return endBattle(st, loser);
  if (st.round >= 20) return endBattle(st, A.hp > B.hp ? B : (B.hp > A.hp ? A : null));
  nextRound(st);
}

function endBattle(st, loser) {
  if (st.over) return;
  st.over = true;
  clearTimeout(st.timer);
  const A = st.a, B = st.b;
  const winner = loser ? (loser === A ? B : A) : null;
  if (winner) winner.coins += 2;
  const deadSeats = [];
  for (const s of [A, B]) {
    s.inBattle = false;
    if (s.hp <= 0) {
      s.alive = false;
      s.book = null;
      s.skills = [];
      deadSeats.push(s.seat);
      dropLoot(s);
      const room = st.room;
      if (room) sendTo(room, { t: 'died', seat: s.seat, name: s.name, mapId: s.mapId, x: s.x, y: s.y });
    } else {
      s.hp = Math.min(s.maxHp, s.hp + 5);
      s.qi = Math.min(100, s.qi + 25);
    }
  }
  const result = {
    t: 'battleEnd', battleId: st.id,
    a: sideJson(A), b: sideJson(B),
    winner: winner ? winner.seat : null,
    dead: deadSeats,
    round: st.round,
  };
  for (const s of [A, B]) if (!s.isAI && s.ws) s.ws.send(result);
  const room = st.room;
  if (room) sendTo(room, { t: 'roster', roomId: room.id, hostId: room.hostId, roster: roster(room) });
  BATTLES.delete(st.id);
  if (A.userId) USER_BATTLE.delete(A.userId);
  if (B.userId) USER_BATTLE.delete(B.userId);
  log({ event: 'battle_end', winner: winner ? winner.seat : null, dead: deadSeats, rounds: st.round });
  saveBattle({ run_id: null, a: A.userId, b: B.userId, result, created_at: new Date().toISOString() });
}

function saveBattle(row) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  fetch(SUPABASE_URL + '/rest/v1/battles', {
    method: 'POST',
    headers: {
      apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY,
      'Content-Type': 'application/json', Prefer: 'return=minimal',
    },
    body: JSON.stringify(row),
  }).then(async r => {
    if (!r.ok) { LAST_SAVE_ERROR = r.status + ' ' + (await r.text()).slice(0, 200); }
    else LAST_SAVE_ERROR = null;
  }).catch(e => { LAST_SAVE_ERROR = String(e && e.message || e); });
}
const startBattle = battleStart;

// ---------- 移动 ----------
function moveSeat(s, x, y, dir) {
  if (!s || s.inBattle || !s.alive || s.hp <= 0) return;
  const room = roomOf(s);
  if (!room) return;
  const dx = Math.abs(x - s.x), dy = Math.abs(y - s.y);
  if (dx > 2 || dy > 2 || x < 0 || y < 0) return;
  if (!geo.passable(s.mapId, x, y)) return;
  if (dir) s.dir = dir;
  else s.dir = geo.dirToward(s.x, s.y, x, y) || s.dir;
  s.x = x; s.y = y;
  sendTo(room, { t: 'pos', seat: s.seat, mapId: s.mapId, x, y, dir: s.dir }, s);
  pickupLoot(s);
  tickPoison(s);
  if (room.started && s.alive) checkEncounter(s);
}

function spawnSeat(s) {
  s.mapId = (s.wantMap && MAPS.indexOf(s.wantMap) >= 0) ? s.wantMap : pickMap();
  const p = randPos();
  s.x = p.x; s.y = p.y;
  s.hp = s.maxHp;
  s.revived = false;
  s.usedSkills = [];
  s.inBattle = false;
  s.alive = true;
  s.poison = 0;
  s.dir = 2;
}

function startRoom(room) {
  if (room.started) return;
  room.started = true;
  for (const s of room.seats) spawnSeat(s);
  sendTo(room, { t: 'started', roomId: room.id, roster: roster(room) });
  log({ event: 'room_start', room: room.id });
}

// ---------- AI ----------
function aiStep(room, s) {
  if (!s.alive || s.hp <= 0 || s.inBattle) return;
  if (Math.random() < 0.012) {   // 换地图
    s.mapId = pickMap();
    const p = randPos(); s.x = p.x; s.y = p.y;
    sendTo(room, { t: 'pos', seat: s.seat, mapId: s.mapId, x: s.x, y: s.y, dir: s.dir });
    return;
  }
  const targets = room.seats.filter(o => o !== s && o.alive && o.hp > 0 && o.mapId === s.mapId);
  let tx = null, ty = null;
  if (targets.length) {
    const nearest = targets.sort((p, q) => (Math.abs(p.x - s.x) + Math.abs(p.y - s.y)) - (Math.abs(q.x - s.x) + Math.abs(q.y - s.y)))[0];
    const dist = Math.abs(nearest.x - s.x) + Math.abs(nearest.y - s.y);
    if (s.personality === 'aggressive') { tx = nearest.x; ty = nearest.y; }
    else if (s.personality === 'cautious' && dist <= 5) {
      tx = s.x + Math.sign(s.x - nearest.x); ty = s.y + Math.sign(s.y - nearest.y);
    } else if (s.personality === 'opportunistic' && nearest.hp <= 8 && dist <= 6) {
      tx = nearest.x; ty = nearest.y;
    }
  }
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  let step = null;
  if (tx !== null) {
    const dx = Math.sign(tx - s.x), dy = Math.sign(ty - s.y);
    const cands = Math.abs(tx - s.x) >= Math.abs(ty - s.y) ? [[dx, 0], [0, dy]] : [[0, dy], [dx, 0]];
    for (const c of cands) {
      if ((c[0] || c[1]) && geo.passable(s.mapId, s.x + c[0], s.y + c[1])) { step = c; break; }
    }
  }
  if (!step) {
    const valid = dirs.filter(d => geo.passable(s.mapId, s.x + d[0], s.y + d[1]));
    step = valid.length ? valid[Math.floor(Math.random() * valid.length)] : null;
  }
  if (!step) return;
  s.dir = step[1] === 1 ? 2 : step[1] === -1 ? 8 : step[0] === 1 ? 6 : 4;
  s.x += step[0]; s.y += step[1];
  sendTo(room, { t: 'pos', seat: s.seat, mapId: s.mapId, x: s.x, y: s.y, dir: s.dir });
  pickupLoot(s);
  tickPoison(s);
  if (room.started && s.alive) checkEncounter(s);
}

setInterval(() => {
  for (const room of ROOMS.values()) {
    for (const s of room.seats) if (s.isAI) aiStep(room, s);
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
    return json(res, 200, {
      ok: true,
      players: [...PLAYERS.values()].filter(s => !s.isAI).length,
      rooms: ROOMS.size, battles: BATTLES.size, loots: LOOTS.length,
      db: db.configured(), detail: [...ROOMS.values()].map(roomStats),
    });
  }
  if (url.pathname === '/api/rooms') return json(res, 200, { rooms: [...ROOMS.values()].map(roomStats) });

  if (url.pathname === '/api/register' && req.method === 'POST') {
    const { username, password } = await readBody(req);
    if (!username || !password) return json(res, 400, { error: 'need username & password' });
    if (!/^[\u4e00-\u9fa5A-Za-z0-9_]{3,16}$/.test(username)) return json(res, 400, { error: 'bad username' });
    if (password.length < 6) return json(res, 400, { error: 'password too short' });
    if (USERS.has(username)) return json(res, 409, { error: 'exists' });
    const salt = crypto.randomBytes(16).toString('hex');
    const passHash = hashPass(password, salt);
    try {
      if (db.configured()) {
        const r = await db.createUser(username, passHash, salt);
        if (!r.ok) return json(res, 409, { error: 'exists' });
        USERS.set(username, { id: r.id || USERS.size + 1, pass: passHash, salt });
      } else {
        USERS.set(username, { id: USERS.size + 1, pass: passHash, salt });
      }
    } catch (e) {
      return json(res, 500, { error: 'db error' });
    }
    return json(res, 200, { ok: true });
  }

  if (url.pathname === '/api/login' && req.method === 'POST') {
    const { username, password } = await readBody(req);
    let u = USERS.get(username);
    if (!u && db.configured()) {
      try {
        const row = await db.findByUsername(username);
        if (row) { u = { id: row.id, pass: row.pass_hash, salt: row.salt }; USERS.set(username, u); }
      } catch (e) {}
    }
    if (!u || u.pass !== hashPass(password, u.salt)) return json(res, 401, { error: 'bad login' });
    if (db.configured()) db.touchLogin(u.id);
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
    if (url.searchParams.get('key') !== (process.env.DEBUG_KEY || 'lumenrift-debug')) return json(res, 401, { error: 'unauthorized' });
    if (!SUPABASE_URL || !SUPABASE_KEY) return json(res, 200, { configured: false, rows: [] });
    try {
      const r = await fetch(SUPABASE_URL + '/rest/v1/battles?select=id,a,b,result,created_at&order=created_at.desc&limit=8', {
        headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY },
      });
      const rows = await r.json();
      return json(res, 200, { configured: true, count: Array.isArray(rows) ? rows.length : 0, rows, lastSaveError: LAST_SAVE_ERROR });
    } catch (e) {
      return json(res, 200, { configured: true, error: String(e && e.message || e) });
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
  const sess = SESSIONS.get(token);
  if (!sess || sess.expires < Date.now()) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  const user = sess.user;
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
  seat.poison = 0;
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
      if (msg.t === 'move') moveSeat(cur, msg.x | 0, msg.y | 0, msg.dir | 0);
      else if (msg.t === 'start') {
        const r = roomOf(cur);
        if (r && r.hostId === user.id && !r.started) startRoom(r);
      } else if (msg.t === 'choice') {
        const id = USER_BATTLE.get(user.id);
        const st = id && BATTLES.get(id);
        if (st && st.round === (msg.round | 0) && !st.choices[cur.seat]) {
          st.choices[cur.seat] = msg.choice || { kind: 'attack' };
          if (Object.keys(st.choices).length === 2) resolveRound(st);
        }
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
        cur.poison = 0;
        cur.mapId = r.prepMap;
        cur.x = r.prepX + (cur.seat % 4);
        cur.y = r.prepY + Math.floor(cur.seat / 4);
        if (r.hostId === user.id) {
          const next = r.seats.find(x => !x.isAI);
          r.hostId = next ? next.userId : null;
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
    t: 'welcome', roomId: room.id, host: room.hostId === user.id, started: room.started,
    prepMap: room.prepMap,
    you: {
      seat: seat.seat, userId: user.id, name: seat.name, book: seat.book, bookIndex: seat.bookIndex,
      skills: (seat.skills || []).map(s => s.name), mapId: seat.mapId, x: seat.x, y: seat.y,
      hp: seat.hp, maxHp: seat.maxHp, coins: seat.coins, qi: seat.qi,
    },
    roster: roster(room),
  });
  sendTo(room, { t: 'roster', roomId: room.id, hostId: room.hostId, roster: roster(room) }, seat);
  log({ event: 'join', user: user.username, room: room.id, seat: seat.seat });
});

server.listen(PORT, () => console.log('listening on ' + PORT + ', maps=' + MAPS.length + ', books=' + BOOKS.length));
