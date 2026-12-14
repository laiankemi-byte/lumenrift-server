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
const LOGTAIL_HOST = process.env.LOGTAIL_HOST || 'in.logs.betterstack.com';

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
  fetch('https://' + LOGTAIL_HOST, {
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
const EDGES = loadJson('edges.json', []);
const HIDDEN = loadJson('hidden.json', { variantHidden: [], palaceHidden: [] });
const ADJ = new Map();
for (const e of EDGES) {
  const a = e[0], b = e[1];
  if (!ADJ.has(a)) ADJ.set(a, []);
  if (!ADJ.has(b)) ADJ.set(b, []);
  ADJ.get(a).push(b); ADJ.get(b).push(a);
}

const MAPS = (loadJson('maps.json', []) || []).map(m => m.id);
const pickMap = () => MAPS[Math.floor(Math.random() * MAPS.length)];
const randPos = () => ({ x: 3 + Math.floor(Math.random() * 8), y: 3 + Math.floor(Math.random() * 8) });
const roll = n => 1 + Math.floor(Math.random() * n);
const roomOf = s => s && s.roomId ? ROOMS.get(s.roomId) : null;

function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 32).toString('hex'); }
const TOKEN_SECRET = process.env.TOKEN_SECRET || 'lumenrift-dev-secret-2026';
function signToken(user) {
  const data = Buffer.from(user.id + ':' + user.username + ':' + (Date.now() + 7 * 864e5)).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url');
  return data + '.' + sig;
}
function verifyToken(token) {
  if (!token || token.indexOf('.') < 0) return null;
  const parts = token.split('.');
  const data = parts[0], sig = parts[1];
  const expect = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url');
  if (sig !== expect) return null;
  const raw = Buffer.from(data, 'base64url').toString();
  const bits = raw.split(':');
  const until = Number(bits[2]);
  if (!until || until < Date.now()) return null;
  return { id: Number(bits[0]), username: bits[1] };
}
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
  return verifyToken(h.replace(/^Bearer /, ''));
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

// 战斗核心：策略（暗选）→ 对策（公开）→ 结算；RPS / 锁血一次 / coin 换血 / 技能按设计文档
const BEATS = { magic: 'attack', attack: 'defend', defend: 'magic' };

function battleSkillList(seat) {
  return (seat.skills || []).filter(sk => seat.usedSkills.indexOf(sk.id) < 0 && seat.qi >= sk.qi);
}
function rollDice(d) { let n = 0; for (let i = 0; i < d[0]; i++) n += roll(d[1]); return n; }

function battleStart(room, a, b) {
  const st = {
    id: NEXT_BATTLE++, room, a, b, round: 0, over: false,
    choices: {}, timer: null,
    mods: { [a.seat]: mkMod(), [b.seat]: mkMod() },
    flags: { [a.seat]: {}, [b.seat]: {} },
    init: { [a.seat]: { hp: a.hp, qi: a.qi, maxHp: a.maxHp }, [b.seat]: { hp: b.hp, qi: b.qi, maxHp: b.maxHp } },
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
      self.ws.send({ t: 'battleStart', battleId: st.id, you: sideJson(self), foe: sideJson(foe), skills: battleSkillList(self) });
    }
  }
  log({ event: 'battle_start', a: a.seat, b: b.seat });
  nextRound(st);
}

function mkMod() { return { atk: 0, weaken: 0, shield: 0, boostNext: 1, skip: 0, nehan: 0, yanfan: 0, jiutian: 0, mountain: 0, rewind: 0 }; }

function sideJson(s) {
  return { seat: s.seat, name: s.name, hp: s.hp, maxHp: s.maxHp, coins: s.coins, qi: s.qi, book: s.book, isAI: s.isAI };
}

function aiChoose(st, self, foe) {
  const skills = battleSkillList(self);
  const r = Math.random();
  if (self.hp <= 6 && r < 0.45) return { kind: 'defend' };
  if (skills.length && r < 0.72) return { kind: 'skill', skillId: skills[Math.floor(Math.random() * skills.length)].id };
  return { kind: 'attack' };
}

function nextRound(st) {
  if (st.over) return;
  st.round++;
  // 回合开始：超载/加速残留、跳过回合、涅槃、九天
  for (const seat of [st.a, st.b]) {
    const m = st.mods[seat.seat];
    if (m.skip > 0) { m.skip--; st.flags[seat.seat].skipped = true; } else st.flags[seat.seat].skipped = false;
    if (m.nehan > 0) { st.flags[seat.seat].nehan = true; m.nehan--; } else st.flags[seat.seat].nehan = false;
    if (m.boostNext > 1) { m.atk += 0; }
  }
  st.choices = {};
  for (const seat of [st.a, st.b]) {
    if (st.flags[seat.seat].skipped) { st.choices[seat.seat] = { kind: 'skip' }; continue; }
    if (seat.isAI) st.choices[seat.seat] = aiChoose(st, seat, seat === st.a ? st.b : st.a);
    else if (seat.ws) seat.ws.send({ t: 'choose', battleId: st.id, round: st.round, you: sideJson(seat), foe: sideJson(seat === st.a ? st.b : st.a), skills: battleSkillList(seat) });
    else st.choices[seat.seat] = { kind: 'attack' };
  }
  if (Object.keys(st.choices).length === 2) return resolveRound(st);
  clearTimeout(st.timer);
  st.timer = setTimeout(() => {
    for (const seat of [st.a, st.b]) if (!st.choices[seat.seat]) st.choices[seat.seat] = { kind: 'attack' };
    resolveRound(st);
  }, 12000);
}

function battleAction(st, seat, choice) {
  if (!choice || !choice.kind || choice.kind === 'skip') return { kind: 'skip' };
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
function klass(act) { return act.kind === 'skill' ? 'magic' : act.kind; }

function baseDamage(st, seat, act) {
  const m = st.mods[seat.seat];
  let dmg;
  if (act.kind === 'skill') dmg = rollDice(act.skill.dice);
  else dmg = roll(Math.max(1, seat.atk + m.atk));
  return Math.max(0, dmg * (m.boostNext || 1) - m.weaken);
}

// 所有技能的特殊效果：返回 {events:[], dmgToFoe, healSelf...} 直接改状态，由 resolveRound 施加伤害
function skillEffect(st, self, foe, sk, ctx) {
  const m = st.mods[self.seat], fm = st.mods[foe.seat], fl = st.flags[self.seat];
  const id = sk.id;
  const ev = [];
  switch (id) {
    case 2: case 3: case 5: break;                       // 纯骰子伤害
    case 4: m.boostNext = 2; ev.push(self.name + '蓄势'); break;                 // 一闪
    case 6: self.hp = Math.min(self.maxHp, self.hp + roll(2)); foe.poison += 2; break; // 寄生
    case 7: {                                            // 同命：交换剩余炁
      const t = Math.floor((self.qi + foe.qi) / 2);
      self.qi = t; foe.qi = t; break;
    }
    case 8: {                                            // 觉醒
      self.maxHp = Math.max(5, self.maxHp - roll(2));
      foe.maxHp = Math.max(5, foe.maxHp - roll(2));
      self.hp = Math.min(self.maxHp, self.hp + roll(2)); break;
    }
    case 9: fl.reviveOnce = true; break;                 // 死者苏生
    case 10: fl.echo = true; break;                      // 回声（复制对方行动，见 resolveRound）
    case 11: self.hp = Math.max(0, self.hp - roll(2)); break; // 溶解反噬
    case 12: {                                           // 分身
      m.shield += Math.ceil(self.hp / 2);
      self.hp = Math.max(1, Math.floor(self.hp / 2));
      self.qi = Math.floor(self.qi / 2);
      ev.push('分身出现'); break;
    }
    case 13: {                                           // 海市蜃楼：回档
      self.hp = st.init[self.seat].hp; self.qi = st.init[self.seat].qi;
      foe.hp = st.init[foe.seat].hp; foe.qi = st.init[foe.seat].qi;
      self.usedSkills = []; foe.usedSkills = [];
      m.boostNext = 1; st.round = 0; break;
    }
    case 14: fm.weaken += roll(4); break;                // 绝弦：封技能（简化为削弱）
    case 15: m.yanfan = 1; break;                        // 折射
    case 16: {                                           // 噪声
      const r = roll(50);
      if (r === 1) self.hp = 0;
      else if (r === 2) foe.hp = Math.min(foe.maxHp, foe.hp + 100);
      else if (r === 3) self.maxHp += 25;
      else if (r === 50) ctx.scramble = true;
      else if (r % 2 === 0) m.shield += r;
      else m.atk += r;
      break;
    }
    case 17: {                                           // 不协和音
      let total = 0, x;
      do { x = roll(7); total += x; } while (x === 7 && total < 200);
      ctx.bonusDamage = (ctx.bonusDamage || 0) + total;
      break;
    }
    case 24: fm.atk -= roll(3); break;                   // 扬沙
    case 25: fm.skip += 1; break;                        // 不眠
    case 26: m.nehan = 1; break;                         // 涅槃
    case 27: fm.weaken += roll(5); m.atk += roll(5); break; // 无法无天
    case 28: {                                           // 烟幕
      if (roll(100) >= roll(20)) fm.skip += 1; break;
    }
    case 29: fm.atk = Math.floor(fm.atk / 2); break;     // 嚎叫
    case 30: fl.ghost = true; break;                     // 怨念
    case 31: ctx.bonusDamage = (ctx.bonusDamage || 0) + rollDice([10, 3]); break; // 背水一战
    case 32: m.atk += roll(3); break;                    // 滑翔
    case 33: ctx.bonusDamage = (ctx.bonusDamage || 0) + roll(3); break; // 望月
    case 34: fm.skip += 0; break;                        // 不哭（无逃跑机制）
    case 35: {                                           // 莫比乌斯：抢技能
      const pool = (foe.skills || []).filter(s => self.skills.indexOf(s) < 0);
      if (pool.length) {
        const stolen = pool[Math.floor(Math.random() * pool.length)];
        self.skills.push(stolen);
        foe.skills = foe.skills.filter(s => s.id !== stolen.id);
        ev.push('夺走' + stolen.name);
      }
      break;
    }
    case 36: m.weaken += roll(3); self.poison = 0; break; // 忘忧
    case 37: m.mountain = 1; break;                      // 山盟
    case 38: self.hp = Math.max(0, self.hp - (roll(5) + roll(5))); foe.poison += roll(5) + roll(5); break; // 锦书
    case 39: {                                           // 森罗万象
      self.hp = Math.min(self.maxHp, self.hp + rollDice([roll(5), roll(5)]));
      foe.hp = Math.max(0, foe.hp - rollDice([roll(5), roll(5)]));
      break;
    }
    case 40: m.atk += roll(3); break;                    // 加速
    case 41: m.shield += roll(25); break;                // 假面
    case 42: m.atk += roll(50); m.boostNext = 2; break;  // 超载
    case 43: ctx.bonusDamage = (ctx.bonusDamage || 0) + roll(100); break; // 天女散花
    case 44: foe.poison += roll(25); break;              // 祈愿
    case 45: {                                           // 枯荣
      self.maxHp = Math.max(5, self.maxHp - roll(2));
      foe.maxHp = Math.max(5, foe.maxHp + roll(2));
      break;
    }
    case 46: m.jiutian = 9; break;                       // 九天
    case 47: {                                           // 斗转星移
      const hp = self.hp, qi = self.qi, atk = self.atk, sk = self.skills;
      self.hp = foe.hp; self.qi = foe.qi; self.atk = foe.atk; self.skills = foe.skills;
      foe.hp = hp; foe.qi = qi; foe.atk = atk; foe.skills = sk;
      break;
    }
    case 48: ctx.bonusDamage = (ctx.bonusDamage || 0) + rollDice([5, 2]); break; // 地动
    case 49: fl.breaking = (fl.breaking || 0) + 1; ctx.bonusDamage = (ctx.bonusDamage || 0) + (fl.breaking > 1 ? rollDice([3, 3]) : 0); break; // 破天
    case 50: {                                           // 共鸣
      const x = roll(9), y = roll(9), z = roll(9);
      if (x === y && y === z) { ctx.specialWin = true; }
      else if (x === y || y === z || x === z) { foe.qi = 0; }
      break;
    }
    case 51: fm.skip += roll(9); break;                  // 天罗地网
    case 52: self.hp = Math.min(self.maxHp, self.hp + roll(4)); break; // 百川
    case 53: m.yanfan = 6; break;                        // 燕返（简化：连续 6 回合追加）
    case 54: ctx.bonusDamage = (ctx.bonusDamage || 0) + roll(5) + roll(5); break;
    case 55: ctx.bonusDamage = (ctx.bonusDamage || 0) + roll(5) + roll(5); break;
    default: break;
  }
  return ev;
}

function dealDamage(st, target, dmg, fromSkill) {
  const m = st.mods[target.seat], fl = st.flags[target.seat];
  if (dmg <= 0) return { res: 'none', hp: target.hp };
  if (m.shield > 0) {
    const a = Math.min(m.shield, dmg); m.shield -= a; dmg -= a;
    if (dmg <= 0) return { res: 'shield', hp: target.hp };
  }
  if (m.mountain && !fromSkill) {           // 山盟：我们受到的直接伤害转给对手
    dmg = 0;
  }
  if (fl.nehan) {                           // 涅槃：伤害变回复
    target.hp = Math.min(target.maxHp, target.hp + dmg);
    target.qi = Math.min(100, target.qi + dmg);
    return { res: 'heal', hp: target.hp };
  }
  if (target.lock && target.hp - dmg < 10) { target.hp = 10; target.lock = false; return { res: 'lock', hp: 10 }; }
  target.hp -= dmg;
  if (target.hp <= 0) {
    if (st.flags[target.seat].reviveOnce) {
      st.flags[target.seat].reviveOnce = false;
      target.hp = roll(5);
      return { res: 'revive', hp: target.hp };
    }
    if (!target.revived && target.coins > 0) {
      target.coins -= 1; target.revived = true; target.hp = 5;
      return { res: 'revive', hp: 5 };
    }
    target.hp = 0;
    return { res: 'dead', hp: 0 };
  }
  return { res: 'hit', hp: target.hp };
}

function resolveRound(st) {
  if (st.over) return;
  clearTimeout(st.timer);
  const A = st.a, B = st.b;
  let actA = battleAction(st, A, st.choices[A.seat]);
  let actB = battleAction(st, B, st.choices[B.seat]);
  if (st.flags[A.seat].echo && actB.kind !== 'skip') { actA = actB; st.flags[A.seat].echo = false; }
  if (st.flags[B.seat].echo && actA.kind !== 'skip') { actB = actA; st.flags[B.seat].echo = false; }
  const cA = klass(actA), cB = klass(actB);
  const ctxA = {}, ctxB = {};
  const hits = [];
  if (cA === cB) {
    hits.push({ t: B, dmg: baseDamage(st, A, actA), by: A, act: actA, ctx: ctxA });
    hits.push({ t: A, dmg: baseDamage(st, B, actB), by: B, act: actB, ctx: ctxB });
  } else if (BEATS[cA] === cB) {
    hits.push({ t: B, dmg: baseDamage(st, A, actA), by: A, act: actA, ctx: ctxA });
  } else {
    hits.push({ t: A, dmg: baseDamage(st, B, actB), by: B, act: actB, ctx: ctxB });
  }
  // 技能自身效果（含追加伤害）
  const extra = [];
  for (const [self, foe, act, ctx] of [[A, B, actA, ctxA], [B, A, actB, ctxB]]) {
    if (act.kind === 'skill') {
      const ev = skillEffect(st, self, foe, act.skill, ctx);
      if (ctx.bonusDamage) extra.push({ target: foe, dmg: ctx.bonusDamage, by: self });
      if (ctx.specialWin) return endBattle(st, foe);
    }
  }
  const events = [];
  let over = false, loser = null;
  const all = hits.concat(extra.map(e => ({ t: e.target, dmg: e.dmg, by: e.by, act: null, ctx: {} })));
  for (const h of all) {
    if (h.t.hp <= 0) continue;
    const r = dealDamage(st, h.t, h.dmg, false);
    events.push({ seat: h.t.seat, dmg: h.dmg, res: r.res, hp: h.t.hp });
    if (r.res === 'lock' || r.res === 'dead') { over = true; loser = h.t; }
  }
  // 山盟：把对手造成的直接伤害转回来（简化：山盟方每次受击后对手吃等量）
  for (const seat of [A, B]) {
    if (st.mods[seat.seat].mountain && st.flags[seat.seat].mountainHit) {
      // 已在 dealDamage 置零，这里不追加
    }
  }
  // 九天：HP 归零改用炁
  for (const seat of [A, B]) {
    if (st.mods[seat.seat].jiutian > 0) {
      if (seat.hp <= 0) { seat.hp = Math.min(seat.maxHp, seat.qi); seat.qi = 0; }
      st.mods[seat.seat].jiutian--;
      if (st.mods[seat.seat].jiutian === 0) { /* 到期 */ }
    }
  }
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
      s.book = null; s.skills = [];
      deadSeats.push(s.seat);
      dropLoot(s);
      if (st.room) sendTo(st.room, { t: 'died', seat: s.seat, name: s.name, mapId: s.mapId, x: s.x, y: s.y });
    } else {
      s.hp = Math.min(s.maxHp, s.hp + 5);
      s.qi = Math.min(100, s.qi + 25);
    }
    st.mods[s.seat] = mkMod();
    st.flags[s.seat] = {};
  }
  const result = { t: 'battleEnd', battleId: st.id, a: sideJson(A), b: sideJson(B), winner: winner ? winner.seat : null, dead: deadSeats, round: st.round };
  for (const s of [A, B]) if (!s.isAI && s.ws) s.ws.send(result);
  if (st.room) sendTo(st.room, { t: 'roster', roomId: st.room.id, hostId: st.room.hostId, roster: roster(st.room) });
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
    if (!r.ok) LAST_SAVE_ERROR = r.status + ' ' + (await r.text()).slice(0, 200);
    else LAST_SAVE_ERROR = null;
  }).catch(e => { LAST_SAVE_ERROR = String(e && e.message || e); });
}

const startBattle = battleStart;


// ---------- 移动 ----------
// ---------- 传送门 / 隐藏区域 ----------
function rngFor(seed) { let s = seed >>> 0; return function() { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const PORTAL_CACHE = new Map();
function portalOf(mapId) {
  if (PORTAL_CACHE.has(mapId)) return PORTAL_CACHE.get(mapId);
  const g = geo.grid(mapId);
  let cell = null;
  if (g) {
    const rnd = rngFor(mapId * 7919 + 13);
    for (let i = 0; i < 120; i++) {
      const x = Math.floor(rnd() * g.w), y = Math.floor(rnd() * g.h);
      if (g.pass[y * g.w + x] === 1) { cell = { x, y }; break; }
    }
  }
  if (!cell) cell = { x: 4, y: 4 };
  const p = { x: cell.x, y: cell.y, boss: mapId % 10 === 0 };
  PORTAL_CACHE.set(mapId, p);
  return p;
}
function randomPassable(mapId) {
  const g = geo.grid(mapId);
  if (g) {
    for (let i = 0; i < 120; i++) {
      const x = Math.floor(Math.random() * g.w), y = Math.floor(Math.random() * g.h);
      if (g.pass[y * g.w + x] === 1) return { x, y };
    }
  }
  return { x: 4, y: 4 };
}
function teleportSeat(seat, targetMap) {
  const pos = randomPassable(targetMap);
  seat.mapId = targetMap;
  seat.x = pos.x; seat.y = pos.y;
  if (seat.ws) seat.ws.send({ t: 'teleport', mapId: targetMap, x: pos.x, y: pos.y });
  const room = roomOf(seat);
  if (room) sendTo(room, { t: 'pos', seat: seat.seat, mapId: targetMap, x: seat.x, y: seat.y, dir: seat.dir }, seat);
  log({ event: 'teleport', seat: seat.seat, to: targetMap });
}
function checkPortal(seat) {
  const p = portalOf(seat.mapId);
  if (seat.x !== p.x || seat.y !== p.y) return false;
  let target = null;
  if (p.boss) {
    const pool = (HIDDEN.palaceHidden || []).concat(HIDDEN.variantHidden || []);
    target = pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
  } else {
    const adj = ADJ.get(seat.mapId);
    target = adj && adj.length ? adj[Math.floor(Math.random() * adj.length)] : null;
  }
  if (!target) target = pickMap();
  teleportSeat(seat, target);
  return true;
}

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
  if (checkPortal(s)) return;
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
  // 低血 AI 有逃跑意图：远离同图目标
  if (s.hp <= 5 && targets.length && Math.random() < 0.5) {
    const t0 = targets[0];
    const dx = Math.sign(s.x - t0.x), dy = Math.sign(s.y - t0.y);
    const flee = [];
    for (const d of [[dx,0],[0,dy],[-dx,0],[0,-dy]]) {
      if ((d[0]||d[1]) && geo.passable(s.mapId, s.x+d[0], s.y+d[1])) flee.push(d);
    }
    if (flee.length) {
      const d = flee[Math.floor(Math.random()*flee.length)];
      s.dir = d[1]===1?2:d[1]===-1?8:d[0]===1?6:4;
      s.x += d[0]; s.y += d[1];
      sendTo(room, { t: 'pos', seat: s.seat, mapId: s.mapId, x: s.x, y: s.y, dir: s.dir });
      pickupLoot(s); tickPoison(s);
      if (checkPortal(s)) return;
      if (room.started && s.alive) checkEncounter(s);
      return;
    }
  }
  // 组队：偶尔跟着同阵营的另一个 AI 走
  if (s.hp > 8 && Math.random() < 0.25) {
    const ally = room.seats.find(o => o !== s && o.isAI && o.alive && o.hp > 8 && o.mapId === s.mapId);
    if (ally) { targets.push(ally); }
  }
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
  if (checkPortal(s)) return;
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
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!username || !password) return json(res, 400, { error: '名字和密码都要填' });
    if (!/^[\u4e00-\u9fa5A-Za-z0-9_]{2,16}$/.test(username)) return json(res, 400, { error: '名字要 2–16 个字，只能用中文、字母、数字、下划线' });
    if (password.length < 6) return json(res, 400, { error: '密码至少 6 位' });
    if (USERS.has(username)) return json(res, 409, { error: '这个名字已经有人用了' });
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
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!username || !password) return json(res, 400, { error: '名字和密码都要填' });
    let u = USERS.get(username);
    if (!u && db.configured()) {
      try {
        const row = await db.findByUsername(username);
        if (row) { u = { id: row.id, pass: row.pass_hash, salt: row.salt }; USERS.set(username, u); }
      } catch (e) {}
    }
    if (!u || u.pass !== hashPass(password, u.salt)) return json(res, 401, { error: '名字或密码不对' });
    if (db.configured()) db.touchLogin(u.id);
    const token = signToken({ id: u.id, username });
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
  const user = verifyToken(token);
  if (!user) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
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

server.listen(PORT, () => {
  console.log('listening on ' + PORT + ', maps=' + MAPS.length + ', books=' + BOOKS.length);
  log({ event: 'boot', maps: MAPS.length, books: BOOKS.length });
});
