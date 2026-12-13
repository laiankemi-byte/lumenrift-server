# Lumenrift 联机服务器

零依赖 Node 服务：注册/登录、WebSocket 房间、12 本魔法书、随机降生、遭遇战。
本地已跑通：`/healthz`、`/api/register`、`/api/login`、WebSocket 握手与 `welcome`。

## 本地跑

```
node index.js
```

默认端口 8080（`PORT` 可改）。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/healthz` | 探活，返回在线人数与房间数 |
| POST | `/api/register` | `{username, password}` |
| POST | `/api/login` | 返回 `{token}` |
| GET | `/api/me` | `Authorization: Bearer <token>` |
| WS | `/?token=<token>` | 游戏连接 |

## 游戏规则（当前实现）

- 12 本魔法书（锦书、山盟、莫比乌斯、海市蜃楼、天女散花、森罗万象、斗转星移、枯荣、绝弦、回声、燕返、忘忧），每局按顺序发给 12 个玩家
- 玩家随机降生在 `runs/run-demo.json`（或 `data/world.json`）中的任意一张图
- 移动：客户端上报坐标，服务器限制每步不超过 2 格
- 遭遇：同图两人曼哈顿距离 ≤ 2 自动开战
- 战斗：3 回合掷 1d100 + 血量加成，输者掉血；结果广播并写库（若配了 Supabase）
- 没有旧版的乱码机制

## 部署到 Render

1. 新建 Web Service，连本目录（`Root Directory` 设为 `server`）
2. Build：`npm install`（无依赖，可留空）
3. Start：`node index.js`
4. 环境变量：
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_KEY`
   - `PORT`（Render 自动注入）
5. 健康检查路径填 `/healthz`
6. Better Stack 每分钟探活 `/healthz`（顺便防休眠）

## Supabase

跑 `schema.sql`，然后只把 `SUPABASE_URL` 和 `SERVICE_KEY` 放在服务器环境变量里；客户端不接触数据库。

## 下一步

- MV 插件：登录界面、WebSocket 客户端、同图远端玩家精灵
- 战斗规则从 `LumenRift_Battle.js` 抽成纯函数，搬到服务器
