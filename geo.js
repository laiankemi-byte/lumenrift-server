// 地图可通行数据（由 data/Map*.json + Tilesets 生成）
const fs = require('fs');
const path = require('path');

let PASS = {};
try { PASS = JSON.parse(fs.readFileSync(path.join(__dirname, 'pass.json'), 'utf8')); } catch (e) {}

const cache = {};
function grid(mapId) {
  if (!PASS[mapId]) return null;
  if (!cache[mapId]) {
    const { w, h, b } = PASS[mapId];
    const buf = Buffer.from(b, 'base64');
    const pass = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) pass[i] = ((buf[i >> 3] >> (i & 7)) & 1) ? 0 : 1;
    cache[mapId] = { w, h, pass };
  }
  return cache[mapId];
}

function passable(mapId, x, y) {
  const g = grid(mapId);
  if (!g) return true;
  if (x < 0 || y < 0 || x >= g.w || y >= g.h) return false;
  return g.pass[y * g.w + x] === 1;
}

// 直线（同行或同列）之间是否没有遮挡（不含起点终点）
function lineClear(mapId, x0, y0, x1, y1) {
  if (x0 === x1) {
    const a = Math.min(y0, y1), b = Math.max(y0, y1);
    for (let y = a + 1; y < b; y++) if (!passable(mapId, x0, y)) return false;
    return true;
  }
  if (y0 === y1) {
    const a = Math.min(x0, x1), b = Math.max(x0, x1);
    for (let x = a + 1; x < b; x++) if (!passable(mapId, x, y0)) return false;
    return true;
  }
  return false;
}

// 朝向：2 下 / 4 左 / 6 右 / 8 上
function dirToward(fromX, fromY, toX, toY) {
  if (toX > fromX && toY === fromY) return 6;
  if (toX < fromX && toY === fromY) return 4;
  if (toY > fromY && toX === fromX) return 2;
  if (toY < fromY && toX === fromX) return 8;
  return 0;
}

module.exports = { passable, lineClear, dirToward, grid };
