# Sakura Music 🌸

聚合 **网易云音乐** 与 **QQ 音乐** 的自建音乐平台：一套账号系统、一次搜索同时命中两个平台、扫码登录后可自行选择把凭据存在服务器还是只存在本机。

- 两个上游都在本仓库里，且都只依赖**已发布的第三方包**：网易云 `netease-upstream/`（npm 版 `@neteasecloudmusicapienhanced/api`）、QQ 音乐 `qq-upstream/`（PyPI 版 `qqmusic-api-python`）——**不需要克隆任何上游仓库**。
- 不使用 Docker，全部为原生进程；数据库使用你已有的 PostgreSQL 实例。
- 前端：Vue 3 + Vite + TypeScript + Pinia；网关：Node.js + Fastify + TypeScript。
- 要开发其它客户端（桌面端 / 移动端 / 第三方前端）？接口清单见下文 **[主要接口](#主要接口)**，完整实现以 `gateway/src/routes/` 为准。


---

## 架构

```
                     ┌──────────────────────────────┐
   浏览器  ──────────▶│  web (Vue 3 + Vite, :5173)   │
   (Vite 代理 /api)   └──────────────┬───────────────┘
                                     │ /api/*
                     ┌───────────────▼──────────────┐         ┌──────────────────┐
                     │  gateway (Fastify, :8787)    │────────▶│ PostgreSQL       │
                     │  账户 / 会话 / 凭据保险库     │         │ (你已有的实例)    │
                     │  聚合搜索 / 音频流代理        │         └──────────────────┘
                     └───┬──────────────────┬────┘
                         │                  │
     Cookie 头注入凭据    │                  │
                         ▼                  ▼
        ┌──────────────────┐  ┌────────────────────────────────┐
        │ netease-upstream │  │ qq-upstream (:3701)            │
        │ (:3700)          │  │ 自建 QQ 音乐上游（FastAPI）      │
        │ 自建网易云上游     │  │ 含三种扫码，App 走 MQTT 长连接   │
        │ (Node + SDK)     │  │ 一个二维码一条连接               │
        └──────────────────┘  └────────────────────────────────┘
```

> 两个自建上游都是"薄壳 + 钉住的发布版 SDK"：网易云复用 `@neteasecloudmusicapienhanced/api`，
> QQ 音乐直接 `import qqmusic_api` 复用官方 SDK；加密、风控与接口变更都交给 SDK。
> 三种扫码登录都在 QQ 上游里：手机 QQ / 微信是请求-响应，App 扫码要为每个二维码维持一条 MQTT 长连接
> （见 `qq-upstream/mobile.py`）；网易云的扫码登录走它自己的 `/login/qr/*` 三个接口。

> 多设备之间不直连：各客户端的播放状态与控制指令都经网关中转（`/api/connect/*`，一条 SSE 长连接），
> 音频永远由每一台真正出声的设备自己去取 —— 控制端与跟随端都不承担别人的音频流量。完整协议见 `docs/connect-protocol.md`。

### 凭据是如何工作的（核心设计）

两个上游都支持**按请求注入凭据**，这是整个方案的基础：

| | 网易云 | QQ 音乐 |
|---|---|---|
| 注入方式 | `Cookie` 头（上游原样带上，不做任何拼接） | `Cookie` 头（`musicid` / `musickey` / … ；按请求带什么就用什么，上游没有账号池） |
| 凭据形态 | 一整串 Cookie | 结构化 `Credential`，网关转成 Cookie |

据此网关提供两种存储模式，请求链路完全一致：

- **存服务器**：凭据以 AES-256-GCM 加密写入 `credentials` 表，网关按需解密后注入。QQ 凭据过期前会自动刷新并写回。
- **仅本机**：凭据只写入浏览器 IndexedDB，每次请求通过 `X-Sakura-Credential` 头透传，网关**只在内存中转发，不落库、不写日志**。

扫码成功后前端会强制弹窗要求选择其中一种（不设默认值）。

---

## 目录结构

```
sakura-music/
├─ gateway/                 Node.js + Fastify 聚合网关
│  ├─ src/
│  │  ├─ app.ts             应用组装（CORS、错误处理、路由注册）
│  │  ├─ config.ts          环境变量与凭据主密钥加载
│  │  ├─ db/                连接池与幂等建表脚本
│  │  ├─ lib/               AES-GCM / scrypt / 解析工具
│  │  ├─ upstream/          netease.ts、qq.ts 两个平台适配器
│  │  ├─ services/          账户、凭据保险库、聚合、音频流、音乐库
│  │  └─ routes/            HTTP 路由
├─ web/                     Vue 3 + Vite 前端（毛玻璃 + 6 套配色，默认深海蓝，浅色/暗色）
├─ netease-upstream/        自建网易云上游（Node + 钉住的 npm 版 SDK；接口清单见该目录 src/endpoints.ts）
├─ qq-upstream/             自建 QQ 音乐上游（FastAPI，只依赖 PyPI 版 SDK；见该目录 app.py / mobile.py）
├─ docs/
│  ├─ API.md                网关 HTTP 接口参考（含播放取流、音质、歌词、音乐库、电台续播）
│  ├─ connect-protocol.md   多设备播放协议（供 Android / Windows 等客户端对接）
│  └─ together-protocol.md  一起听（房间）协议（供 Android / Windows 等客户端对接）
├─ scripts/
│  ├─ bootstrap.mjs         首次准备：装依赖（两个上游都在工作区里）、生成 gateway/.env、建表
│  ├─ start-all.mjs         开发模式一键拉起 5 个进程（前端跑 Vite dev server）
│  ├─ start-prod.mjs        生产模式一键拉起（网关跑 dist、前端跑静态产物）
│  └─ serve-web.mjs         零依赖静态服务：托管 web/dist + 反代 /api（可单独运行）
└─ .env.example             环境变量模板（复制为 gateway/.env）
```

> `gateway/.env` 与仓库根的 `.env` 都会被网关加载，模板统一放在仓库根 `.env.example`。

---

## 前置要求

| 组件 | 版本 | 说明 |
|---|---|---|
| Node.js | ≥ 20.11 | 建议 22 LTS |
| pnpm | ≥ 9 | 仓库使用 pnpm workspace |
| Python | ≥ 3.10 | 自建 QQ 上游与「QQ音乐扫码」需要（依赖见 `qq-upstream/requirements.txt`） |
| PostgreSQL | ≥ 13 | 使用你已有的实例，填连接串即可 |

---

## 首次运行

### 一键准备（推荐）

```powershell
git clone https://github.com/elysiawen/SakuraMusic.git ; cd SakuraMusic
node scripts/bootstrap.mjs          # 也可以加 --start，准备完直接把全部进程拉起来
```

它会依次：检查 Node / pnpm / Python → `pnpm install` 装好本仓库与**两个上游**的依赖（网易云上游的 SDK 就在工作区里），并为 QQ 上游创建 `.runtime/qq-upstream-venv` → 生成 `gateway/.env`（自动写入随机 `CREDENTIAL_KEY`，会问你一次数据库连接串）→ 连库并幂等建表。

跑完执行 `pnpm start:all` 即可（或直接用 `node scripts/bootstrap.mjs --start`）。

> **关于上游**：两个上游都是本仓库自带的**薄壳**（`netease-upstream/`、`qq-upstream/`），重活交给第三方库：
> 网易云用 npm 上的 `@neteasecloudmusicapienhanced/api`（MIT，版本**钉死**在它的 `package.json`），
> QQ 音乐用 PyPI 上的 `qqmusic-api-python`（版本**钉死**在 `qq-upstream/requirements.txt`），都不依赖 uv。
> 因此不需要克隆上游仓库，也不会出现"上游拉默认分支、同一份代码装出不同版本"的情况 ——
> 升级 = 改 pin + 重装依赖 + 重启（网易云那侧还要 `pnpm build`，见「升级已有部署」）。

下面是手动版步骤，需要逐步控制或排错时照着做。

### 1. 准备两个上游的依赖

网易云上游是工作区里的一个包，依赖跟着根目录的 `pnpm install` 一起装（就在 `node_modules` 里）：

```powershell
pnpm install
```

QQ 上游另外还需要 Python 环境（它依赖 PyPI 包）：`node scripts/bootstrap.mjs` 会自动创建
`.runtime/qq-upstream-venv` 并装好；手动准备也可以：`python -m venv .runtime/qq-upstream-venv`，
再 `pip install -r qq-upstream/requirements.txt`。

### 2. 创建数据库

```sql
-- 在你的 PostgreSQL 实例上
CREATE DATABASE sakura_music;
```

### 3. 配置网关环境变量

```powershell
cd sakura-music
Copy-Item .env.example gateway/.env
notepad gateway/.env   # 至少填好 DATABASE_URL
```

关键项：

| 变量 | 说明 |
|---|---|
| `DATABASE_URL` | **必填**，指向你已有的 PostgreSQL |
| `CREDENTIAL_KEY` | 可选。32 字节 base64 主密钥；留空时网关自动生成到 `gateway/.data/credential.key`（请妥善保管，删了旧凭据就解不开了） |
| `NETEASE_BASE_URL` / `QQ_BASE_URL` | 两个上游地址，默认 `:3700` / `:3701` |
| `WEB_ORIGIN` | 前端来源，默认 `http://localhost:5173` |
| `ALLOW_REGISTER` | 是否开放注册，默认 `true` |

生成主密钥（可选，推荐显式配置以便备份）：

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

### 4. 安装依赖并建表

```powershell
pnpm install
pnpm db:init      # 幂等建表 / 补列，也可等网关启动时自动执行
```

### 5. 启动全部进程

```powershell
pnpm start:all
```

会依次拉起：网易云上游 `:3700`、QQ 音乐上游（自建）`:3701`、网关 `:8787`、前端 `:5173`。

也可以分开启动，方便看日志：

```powershell
pnpm start:netease     # 终端 1  网易云上游
pnpm start:qq          # 终端 2  QQ 音乐上游（自建，含三种扫码登录）
pnpm dev:gateway       # 终端 3  网关
pnpm dev:web           # 终端 4  前端
```

### 6. 开始使用

打开 <http://localhost:5173>：

1. **注册第一个账号** —— 系统内的第一个用户会自动成为 `admin`。
2. 进入「设置」→「第三方音乐账号」→ 扫码绑定网易云 / QQ 音乐。
3. 扫码成功后弹窗选择「保存在服务器」或「仅保存在本机」。
4. 回到「发现」或「搜索」开始使用。

> 不绑定任何第三方账号也能搜索、播放与使用收藏/歌单/历史，只是「每日推荐」「私人 FM」等个性化内容不可用；
> 浏览并导入**平台账号自己**的歌单（见上文「音乐库」）需要绑定对应平台。

---

## 功能一览

| 模块 | 能力 |
|---|---|
| 账户系统 | 注册 / 登录 / 登出、HttpOnly Cookie + 服务端 Session、scrypt 密码散列、改昵称与头像、改密码（吊销全部会话） |
| 凭据管理 | 双平台扫码登录（QQ 音乐支持 **手机 QQ / 微信 / QQ 音乐 App** 三种码）、强制选择存储位置、查看状态、刷新、解绑 |
| 聚合搜索 | 各平台并发搜索 → 标题+歌手归一化去重 → 相关性排序，同一首歌带多个 `sources`；页签与页码写入 URL，点进详情再返回仍停在原处 |
| 平台开关 | 每个平台有总开关（关掉即该平台任何功能都不参与：搜索、推荐、账号歌单、私人 FM / 猜你喜欢电台一起失效），开启后可再按能力（搜索 / 首页推荐 / 账号歌单）逐项启用；关掉的平台不再被请求，也不出现在结果与状态条里。配置存在账号下，换设备自动同步。**播放不受影响**：老内容里该平台的歌照常能放 |
| 播放 | 底部播放条（进度拖动、音量、上下首、列表/单曲/不循环、随机）、音质切换、**手动切源**、断点续传的 Range 代理；**下次打开自动回到上次的队列与进度**（停在那首歌的暂停状态，点一下续播） |
| 多设备 | 同账号设备互相可见（一条 SSE 长连接）；远程控制进度 / 音量、把队列连进度搬到另一台设备；**双向跟随**——任意一台可镜像另一台同步播放（时钟校正 + 速率微调，实际稳在 ±100~300ms）；设备状态只在内存里，不落库。**一起听期间**设备面板只剩「看状态 / 调音量 / 让声音切到这台」，内容控制归房间 |
| 一起听 | 和朋友共享同一个播放现场（6 位房间码 / 邀请链接）：**服务端权威**，谁都能切歌、暂停、拖进度、点歌，两端镜像同一首歌的同一进度（差值小则调速、大则直接跳，不反复 seek）；同账号的第二台设备自动成为「旁观」，可一键「把播放转移到本机」，也能从设备面板**把声音推到另一台**；**会员共享**按平台借用对方账号的会员取流（需对方本人确认，服务端只存授权关系、不存凭据）；一起听时长按「用户对」累计落库（跨房间跨会话），账户中心可见与每位好友的累计与明细；多人房暂未开放；**本机占着席位时与私人电台互斥**，旁观设备（同账号另一台在放）照常可用电台（见下文「私人电台」） |
| 歌词 | **逐字歌词与按行 LRC 同时保留**：上游给了逐字数据就按字擦除高亮（帧级进度），否则自动退回逐行滚动；逐字数据来自网易云 YRC / QQ 音乐 QRC，按歌曲覆盖；翻译/罗马音合并、点击跳转、全屏歌词页（歌手与专辑可直接点进详情页） |
| 音乐库 | 本地歌单增删改、收藏、播放历史（自动合并 5 分钟内的重复播放）；同一页可切到已绑定的**网易云 / QQ 音乐**账号，浏览它的歌单（收藏「我喜欢」也在其中）并**一键导入成本地歌单**——只读 + 单向复制，不与平台同步 |
| 发现 | 网易云每日推荐 / 私人 FM / 榜单，QQ 猜你喜欢 / 新歌速递 / 热门歌单 / 排行榜；**私人 FM 与猜你喜欢是「电台」**：首页并排两张卡片，点开把发现页已取回的那批 3~5 首整批入队（零额外请求，封面歌就是第一首），最后一首开始播时才自动续一小批；刷新后自动恢复；**电台跟随平台开关**（关掉即隐藏并停播），且仅在**本机占着一起听席位**时互斥（旁观设备可用，见下文「私人电台」） |
| 外观 | 毛玻璃质感；明暗模式（浅色 / 暗色 / 跟随系统）与 6 套主题配色（樱花 / 抹茶 / 深海 / 紫藤 / 晚霞 / 水墨）可自由组合，樱花飘落背景动画，响应式布局 |

### 私人电台（私人 FM / 猜你喜欢）

- **怎么播**：发现页已经把上游那一批歌取回来了（网易云私人 FM 3 首 / QQ 猜你喜欢 5 首），卡片只把第一首画成封面。点「开始电台」直接整批入队，**不额外调接口**；等最后一首开始播时才请求一次 `/api/radio/:platform` 续一小批追加到队尾 —— 留一整首歌的时间给网络，不会断歌，也不会为凑数反复打上游。
- **去重与重试**：网关按「用户 + 平台」在内存里维护会话（`session`，`exclude` 传当前队列的 `track.key`），上游把听过的歌又推回来会被过滤；偶尔整批都是重复歌就返回空批次，`hasMore` 仍为 `true` —— 这不是电台枯竭，客户端 20 秒冷却后自动重试，点「下一首」可立即再试。会话只活在网关进程内（TTL 6 小时），重启后靠 `exclude` 接上。
- **跟随平台开关**：平台总开关或该平台的「首页推荐」能力在设置里关掉后，对应卡片立即隐藏、正在播的该平台电台自动停止，启动入口与后台续播也一并拦住 —— 关掉的源不会再被请求；只有「已经在队列 / 收藏 / 歌单里的歌照常能放」这一条不变。
- **与「一起听」互斥**（只限本机占着席位的那台设备，判据 `room.seatActive`）：电台中，创建 / 加入 / 转移到本机这些「让本机占席位」的动作全部禁用（入口按钮、面板里的创建 / 加入 / 转移席位、歌单页的「一起听播放」），`room` store 也做了硬拦截，覆盖**邀请链接、刷新自动回房、设备面板转移席位**这些绕过 UI 的路径；反过来，本机在席位上时首页两张电台卡片置灰、不可点。**旁观设备不受影响**：同账号另一台设备在放时，本机可照常开电台、续播，房间快照也不会动它的播放器。
- **退出与恢复**：卡片上的「退出电台」结束电台流，剩下的队列按普通队列播完，之后本机即可接入「一起听」。电台状态由前端 `player.radio` 显式记录（非 `null` 即在电台中），不靠播放状态或队列内容推断；**点「退出电台」会立刻把电台现场从本地存档删掉**，刷新后就是普通队列、不会复活；仍在听电台时刷新才从本地恢复并强制按「可续」继续，同时跳过**会让本机占席位**的一起听自动回房（旁观的房间状态照常恢复）。

> 接口参数、批次语义与会话细节见 `docs/API.md`。

---

## 主要接口

所有接口都在网关 `/api` 前缀下，除 `/api/auth/*`、`/api/health`、`/api/stream` 外均需登录。

<details>
<summary>展开接口清单</summary>

**账户**

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/auth/register` | 注册（首个用户为管理员） |
| POST | `/api/auth/login` | 登录 |
| POST | `/api/auth/logout` | 登出 |
| GET | `/api/auth/me` | 当前用户与统计 |
| PATCH | `/api/auth/profile` | 改昵称 / 头像 |
| POST | `/api/auth/password` | 改密码 |

**凭据**

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/credentials` | 服务器已保存的凭据 |
| POST | `/api/bind/start` | 获取二维码 |
| GET | `/api/bind/poll` | 轮询扫码状态 |
| POST | `/api/bind/commit` | 提交存储模式（`server` / `local`） |
| DELETE | `/api/credentials/:platform` | 解绑 |
| POST | `/api/credentials/:platform/refresh` | 刷新凭据 |
| GET | `/api/credentials/:platform/status` | 校验凭据 |

**音乐**

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/platforms` | 平台清单与静态能力（设置页据此渲染开关） |
| GET | `/api/search?keyword=&page=&limit=&platforms=` | 聚合搜索（`platforms` 为启用的平台，缺省全部） |
| GET | `/api/track/:platform/:id` | 单曲详情 |
| GET | `/api/track/:platform/:id/lyric` | 歌词（按行 LRC + 上游有则附逐字歌词） |
| POST | `/api/play/resolve` | 换取带令牌的流地址 |
| GET | `/api/stream?t=` | 音频流代理（支持 Range） |
| GET | `/api/discover/feed?platforms=` | 发现页聚合（按启用的平台取板块） |
| GET | `/api/radio/:platform?session=&limit=&exclude=` | 电台续播（**只在最后一首开播时**调用）：`limit` 默认 6 / 上限 10，只取上游一小批 3~5 首并按会话去重，不为凑数连打上游；空批次 `hasMore` 仍为可续，由客户端冷却重试；**平台总开关 / 首页推荐能力关闭时前端不会调用**。详见 `docs/API.md` |
| GET | `/api/toplists?platform=` | 榜单列表 |
| GET | `/api/toplist/:platform/:id` | 榜单详情 |
| GET | `/api/collection/:platform/:id` | 平台歌单详情 |

**偏好**

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/preferences` | 云端偏好列表（仅「存到云端」模式会用到） |
| PUT | `/api/preferences/:key` | 整份写入某个偏好 |
| DELETE | `/api/preferences/:key` | 删除某个偏好 |

**音乐库**

| 方法 | 路径 | 说明 |
|---|---|---|
| GET/POST | `/api/playlists` | 歌单列表 / 新建 |
| GET/PATCH/DELETE | `/api/playlists/:id` | 详情 / 改名 / 删除 |
| POST | `/api/playlists/:id/tracks` | 加入歌曲 |
| DELETE | `/api/playlists/:id/tracks/:platform/:trackId` | 移除歌曲 |
| GET/POST | `/api/favorites` | 收藏列表 / 收藏或取消 |
| GET/POST/DELETE | `/api/history` | 历史列表 / 记录 / 清空 |

**平台账号音乐库**（只读 + 导入，需先绑定对应平台）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/platform/:platform/playlists` | 该账号的歌单（我创建的 + 我收藏的） |
| GET | `/api/platform/:platform/favorites` | 该账号的收藏 |
| POST | `/api/platform/:platform/playlists/:id/import` | 把平台歌单复制成本地歌单 |
| POST | `/api/platform/:platform/favorites/import` | 把收藏复制成本地歌单 |

**多设备**

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/connect/events` | 设备长连接（SSE），建立即上线、断开即下线 |
| POST | `/api/connect/state` | 上报本机播放状态 |
| POST | `/api/connect/command` | 控制其它设备（或把播放搬过去） |

> 字段、事件、接管时序等细节见 `docs/connect-protocol.md`。

**一起听**

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/rooms/create` | 创建房间（可带初始队列），返回 6 位房间码 |
| POST | `/api/rooms/join` | 凭房间码入房；**同账号的第二台设备执行它就是「把播放转移过来」** |
| POST | `/api/rooms/action` | 提交播放动作（`play` / `pause` / `seek` / `next` / `add` / `unplayable` …） |
| POST | `/api/rooms/leave` / `/api/rooms/dissolve` | 自己退出（房间留给对方）/ 结束整个房间 |
| GET | `/api/rooms/:code` | 入房前预览：房间类型、席位在哪台设备、在放什么 |
| GET | `/api/rooms/overview` | 我的累计一起听时长与伙伴数（账户中心用） |
| GET | `/api/rooms/overview/:partnerId` | 与某位好友的每次一起听明细 |

> 房间事件复用设备那条 SSE（`room` / `room-playback`）；席位、旁观与「转移到本机」的完整语义见
> `docs/together-protocol.md`。

</details>

---

## 生产部署

### 一键启动

```powershell
pnpm start:prod
```

它会先确保构建产物存在（缺 `gateway/dist` 或 `web/dist` 时自动执行 `pnpm build`），然后拉起
**网易云上游 :3700、QQ 音乐上游（自建）:3701、网关（跑编译产物）:8787、前端静态服务 :6173**。
浏览器直接开 <http://127.0.0.1:6173> 即可。

| 参数 | 作用 |
|---|---|
| `--no-build` | 缺产物时直接报错，不自动构建 |
| `--no-web` | 不启动内置静态服务（已用 Nginx 托管 `web/dist` 时） |

与开发用的 `pnpm start:all` 的区别：网关跑 `dist/index.js` 而非 `tsx watch`，前端跑静态产物而非 Vite dev server。
`--no-web` 之外也可以单独运行 `pnpm start:web`（由 `WEB_HOST` / `WEB_PORT` / `GATEWAY_URL` / `WEB_DIST` 控制）。
临时换端口不必改代码，例如 PowerShell 下 `$env:WEB_PORT="80"` 后再执行 `pnpm start:prod`。

> 内置静态服务是零依赖的 `node:http` 实现：托管 `web/dist`、SPA 路由回退、`/api` 原样反代（含音频流的 `Range`）。
> 它与网关同源，因此不需要额外配置 CORS。**它是明文 HTTP**，适合单机/内网；面向公网请按下文用 Nginx 终结 TLS。

### 面向公网（Nginx 托管静态 + /api 反代）

生产推荐让 Nginx 直接托管 `web/dist`：省掉内置静态服务那一跳，`sendfile` / gzip / 长缓存都能用上，网关只负责 `/api`。

```powershell
pnpm build                  # 构建网关 (dist) 与前端 (web/dist)
pnpm start:prod --no-web    # 只拉起后端进程（上游 ×2 + 网关）
```

站点根目录指向 `sakura-music/web/dist`，`server {}` 里只需要这四段：

```nginx
# 1) 带内容哈希的静态资源：长期强缓存
location ^~ /assets/ {
    expires 365d;
    add_header Cache-Control "public, immutable";
    access_log off;
    try_files $uri =404;            # 真缺文件时给 404，别回退成 HTML
}

# 2) 入口页不缓存：发版后客户端立刻拿得到新的资源清单
location = /index.html {
    expires -1;
}

# 3) 网关 API
location /api/ {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    # 音频流：Range 透传 + 关闭缓冲，否则起播慢、拖动卡
    proxy_set_header Range $http_range;
    proxy_set_header If-Range $http_if_range;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
}

# 4) 管理后台独立入口：/admin、/admin/users 刷新时回到 admin.html
location ^~ /admin {
    try_files $uri /admin.html;
}

# 5) SPA 路由回退 —— 必须放最后，否则 /discover、/search 这类前端路由会 404
location / {
    try_files $uri $uri/ /index.html;
}
```

三个几乎必踩的坑：

| 现象 | 原因 |
|---|---|
| 接口全 404 | `proxy_pass http://127.0.0.1:8787**/**;` 多了尾斜杠会把 `/api` 前缀剥掉，必须**不带** |
| `duplicate location "/"` | 面板建的静态站自带一个 `location /`，把 `try_files` 加进那一个即可，别再新建一个 |
| `/discover` 直接 404 | 漏了 `try_files $uri $uri/ /index.html;`——`index` 指令只管目录索引，兜不住前端路由 |

### HTTPS 与 Cookie

TLS 由 Nginx 或 CDN 终结即可。上线后改 `gateway/.env` 并重启网关：

```ini
WEB_ORIGIN=https://你的域名     # 多条用英文逗号分隔
COOKIE_SECURE=true              # 顺序别反：先有 HTTPS，再打开它
ALLOW_REGISTER=false            # 先注册出首个管理员账号，再关掉注册
```

前后端同源（同一个 `server{}` 同时提供静态与 `/api`），CORS 不会触发，`WEB_ORIGIN` 只是兜底。

> **挂了 CDN 的话**：`/api/` 一定要设成「不缓存」（登录态 Cookie 与音频流被缓存会出大问题），缓存策略选「遵循源站」；`index.html` 已经返回 `Cache-Control: no-cache`，CDN 就不会再缓存入口页。

### 长期运行与自启

`pnpm start:prod` 是前台进程，适合排查问题。要开机自启 + 崩溃重拉：

- **宝塔面板**：装「Supervisor 管理器」，启动命令用 `cd /www/wwwroot/music/SakuraMusic && pnpm start:prod --no-web`（静态已交给 Nginx）。注意 Supervisor 的环境变量很干净，`node` / `pnpm` / `uv` 常常不在 PATH 里，用绝对路径最稳。
- **Linux**：为网关、两个上游各写一个 systemd unit（`Restart=always`，`WorkingDirectory` 指向各自目录）。
- **Windows**：用 NSSM / WinSW 注册成服务，或 `pm2 start` 托管。

防火墙只放行 `80` / `443`；`3700`、`3701`、`8787` 一律只听 `127.0.0.1`。

### 发版

```powershell
pnpm build      # 产物就地写进 gateway/dist 与 web/dist
```

Nginx 托管 `web/dist` 时**不用拷文件、不用重启 Nginx、不用重启网关**（只有网关代码改动才需要重启）。挂了 CDN 再刷一下 `/` 与 `/index.html` 两个地址即可——静态资源带内容哈希且 `immutable`，入口页一更新，客户端自然会去拉新的哈希资源。

> 管理后台是独立入口 `admin.html`。自己写 Nginx 配置时，记得保留上面那段 `location ^~ /admin`，
> 否则 `/admin`、`/admin/users` 刷新会回退到主应用的 `index.html`；用 `pnpm start:prod` 的内置静态服务则已自动处理。

### 升级已有部署（结构自动，老数据补一次）

网关启动时会执行一份**幂等**的结构脚本（`create table` / `create index` / `add column if not exists`），
所以**表结构不需要手工迁移**：`git pull && pnpm install && pnpm build` 之后启动即可；
也可以先显式跑一次 `pnpm db:init`（生产只装了生产依赖、没有 `tsx` 时用 `node gateway/dist/db/init.js`）。

网易云上游是工作区里的一个包（`netease-upstream/`）：`pnpm install && pnpm build` 就会把它一起更新，
重启时和网关一起换新 —— 它的 SDK 版本钉在 `netease-upstream/package.json` 里。

**Python 那一侧不跟着 `pnpm install` 走。** QQ 上游的 SDK 钉在 `qq-upstream/requirements.txt` 里，
那个文件改了就必须重装虚拟环境里的包，并**重启 QQ 上游**（进程里 import 的是启动那一刻的代码，
装包不会影响已经在跑的进程 —— 只重装不重启，`/health` 会照旧报旧版本）：

```bash
# Linux / macOS
.runtime/qq-upstream-venv/bin/python -m pip install -r qq-upstream/requirements.txt
# Windows（PowerShell）
.runtime\qq-upstream-venv\Scripts\python.exe -m pip install -r qq-upstream\requirements.txt
```

也可以让 bootstrap 代劳：`pnpm bootstrap --no-pull`（幂等：已有 `gateway/.env` 会保持原样，
`CREDENTIAL_KEY` 不会被重写，虚拟环境与设备档案都保留，**不需要重新扫码**）。

装完重启 QQ 上游（Supervisor 点重启、`systemctl restart`、或前台 `pnpm start:prod` 的 Ctrl+C 再拉），
然后确认版本真的换过来了：

```bash
curl -s http://127.0.0.1:3701/health     # 会直接报出实际加载的 SDK 版本与路径
```

回退同理：把 `requirements.txt` 的 pin 改回去（或 `pip install qqmusic-api-python==<旧版本>`）再重启，
不涉及数据库与凭据。

需要手动补的只有一处**数据**：老版本的本地库只存歌手名与专辑名、没存它们的 ID，于是歌单 / 收藏 /
播放历史里的曲目点不进歌手页与专辑页。新版本写入的数据自带这些字段，**上线前已有的那些行**跑一次回填即可：

```powershell
pnpm --filter @sakura/gateway backfill:track-refs          # 开发机（有 tsx）
node gateway/dist/scripts/backfill-track-refs.js           # 生产（只装生产依赖）
```

- 先建列再回填（网关启动过或跑过 `db:init` 即可），否则更新语句找不到新列。
- 回填要连上游取详情，两个上游进程得先起着；约 150ms 一首（上游有频控），失败的单首跳过并汇总。
- **可重复执行**：只挑缺 ID 的行，写回时 `coalesce` 不覆盖已有值，重跑只会显示「待补 0 首」。
- **线上本地库是空的就不用跑**；不跑也不会坏，只是那些老行的歌手 / 专辑名点不动。
- 不涉及 `credentials` 与 `credential.key`，**不需要重新扫码绑定**。

### 必须保管的东西

`gateway/.data/credential.key`（未显式配置 `CREDENTIAL_KEY` 时生成）是解密已入库第三方凭据的唯一钥匙，**迁移机器必须一并复制**，丢了旧凭据就全部解不开（见下文 FAQ）。

---

## 常见问题

**搜索返回“上游返回 4xx/5xx”**
先在浏览器直接访问 `http://127.0.0.1:3700` 与 `http://127.0.0.1:3701` 确认上游已启动。网易云的未登录接口偶尔会触发风控，稍后重试通常即可。

**某首歌播不出来 / 只有试听片段**
会员或版权限制。网关已内置音质降级链（网易云 `hires→lossless→exhigh→standard`，QQ `母带→无损→320→128`），仍失败时可在播放条点击另一平台的标签手动切源。

实测结论：**网易云未登录也能取流**（含免费与部分版权歌曲）；**QQ 音乐未登录时只有免费歌曲能取到播放地址**，其余会返回 `result=104003`（无权限）。所以想听 QQ 音乐的歌，请扫码绑定一个 QQ 音乐账号。

**私人电台播到最后一首没自动续歌**
刷屏的 `/api/connect/state` 只是设备状态上报，跟电台无关；真正的续播请求是 `/api/radio/:platform`，控制台会打 `[sakura] 电台续播触发：…`，且只在**最后一首开始播时**才发。上游把听过的歌又推一遍时网关返回空批次，客户端 20 秒冷却后自动重试，点「下一首」可立即再试；请求在途时点下一首会等补歌回来自动接上。电台只在仍在听时才写进浏览器本地存档，退出电台会同步删掉这份现场，刷新后不会再复活（旧版本留下的电台存档也不再被读取）。也别忘了确认本机没占着「一起听」的席位 —— 只有那台设备与电台互斥，旁观设备不受影响。

**绑定时报“凭据解密失败”**
说明 `CREDENTIAL_KEY` 与入库时不一致（例如删掉了 `gateway/.data/credential.key`）。重新绑定该平台账号即可。

**QQ 音乐显示“QQ 音乐用户 1234…”而不是真实昵称**
昵称取自 `/user/{euin}/homepage`，该接口在上游结构变动或账号受限时可能取不到，不影响播放。

**「QQ音乐扫码」提示手机端扫码服务不可用**
QQ 音乐上游没起来 —— 这个能力已经并进上游服务，不再有单独的 sidecar。执行 `pnpm start:qq`，
再用 `http://127.0.0.1:3701/health` 确认它还活着；起不来的排查见下面「QQ 音乐上游起不来」那条。

**QQ 音乐上游启动报「端口已被占用」**
上一次没退干净（QQ 上游只有一个进程实例，`pnpm start:qq` 与 `pnpm start:all` 都会占 3701）：
`Get-NetTCPConnection -LocalPort 3701 -State Listen | Select-Object -ExpandProperty OwningProcess | ForEach-Object { Stop-Process -Id $_ -Force }`

**网易云上游报 `xeapi public key is missing`**
上游 SDK 启动时是「注册匿名 token + 取 xeapi 公钥」的顺序，两样都缓存在系统临时目录
（Linux 即 `/tmp/anonymous_token`、`/tmp/xeapi_public_key`）。**全新环境第一次启动可能失败一次**
（文件还没生成），随后它会自己拉取并写入，第二次启动就干净了 —— 网易云侧的网络时不时抽一下，
这也是常态，不致命：免费接口（搜索 / 试听片段）照样能用。

现在这两样是否就绪一眼可查，不用去翻文件：

```bash
curl -s http://127.0.0.1:3700/health
# {..., "state":{"anonymousToken":true,"xeapiPublicKey":true}}
```

启动日志里也会写明缺了哪一个。

**网易云上游启动时报 `Error: unexpected EOF` / `fzstd` / `neapiConfig.js`**
SDK 4.41.x 起多了一步「neapi 密钥」引导（`register_neapikey`）：它去网易云取一份配置做 zstd 解压，
而那份返回现在解不开 —— **必现，是上游自己的毛病**，被它自己的 try/catch 兜住，只打一行栈、不中断启动。
449 个模块里只有它自己提到 `neapi`，**没有任何接口用这种加密**，所以不影响任何功能：要紧的匿名 token
与 xeapi 公钥照常刷新（`/health` 的 `state` 里能看到），启动日志里现在也会先声明一句。
哪天上游把它修好了，`neapi_key` 会自己出现在系统临时目录里，你什么都不用做。

如果反复出现，通常是**属主冲突**：有人用 root 跑过一次（文件属主变成 root），之后换 www 跑就读得到、覆盖不了。

```bash
rm -f /tmp/xeapi_public_key /tmp/anonymous_token   # 让运行用户自己重建
ls -ld /tmp                                        # 正常应为 drwxrwxrwt
```

根治办法是**始终用同一个用户**跑上游，别 root / www 混用（`/tmp` 被系统定期清理后也会自动重建，不影响使用）。

**QQ 音乐上游起不来 / 报 `No module named 'qqmusic_api'`**
自建上游要一个装了 `qqmusic-api-python==0.9.0` 的解释器：先跑一次 `node scripts/bootstrap.mjs`
（会创建 `.runtime/qq-upstream-venv` 并装好依赖），或手动指定解释器：
`QQ_UPSTREAM_PYTHON=/path/to/python pnpm start:qq`。

启动后访问 `http://127.0.0.1:3701/health`，它会直接报出**实际加载的 SDK 版本与路径** ——
版本漂移（比如误用了 QQMusicApi 仓库里 dev 分支的可编辑安装）一眼就能看出来。

**想换成原版上游（api-enhanced / QQMusicApi）**

网关对两个上游只依赖「HTTP + JSON」这一层契约，不认识实现，所以**换回原项目照样能用**：

- **网易云**：网关说的就是 api-enhanced 的 Express 契约（原样照抄，且做过逐接口比对）。把它克隆下来、
  `pnpm install`、`node app.js` 跑起来，把它监听的地址填进 `NETEASE_BASE_URL` 即可；同时**别再启动**
  本仓库的 `netease-upstream`（两者默认都占 3700）。
- **QQ 音乐**：`qq-upstream/` 复刻的正是原项目 web 层的路径与 `{ code, msg, data }` 信封
  （见 `qq-upstream/envelope.py` 开头），所以网关适配器也不用改，启动方式用原项目自己的
  `uv run --no-sync web/run.py`。**唯一补不回来的是「QQ 音乐 App 扫码」**：它当年是独立进程
  `sidecar/qq_mobile_login.py`（MQTT 长连接），该目录已随重构删除（可从 git 历史里取回），
  不恢复它就只剩手机 QQ / 微信两种扫码。
- 两边可以**混搭**（一个用原版、一个用自带的），两个地址本来就分别配置。

换回原版会**失去**：版本钉住（原项目跟着 `git pull` 漂移）、`/health` 报 SDK 版本、token 状态与缓存战绩、
以及 `pnpm install` 一把装齐；会**多出**：需要显式开 `ENABLE_GENERAL_UNBLOCK=true` 的灰歌解锁。
（它那层 2 分钟响应缓存我们照抄了，见 `netease-upstream/src/cache.ts` —— 键同样是 `host + 完整 URL + cookies`，
所以行为一致：只缓存 200、不做请求合并。）

**改了上游端口后网易云一直失败**
默认端口：网易云 `3700`、QQ 音乐 `3701`、网关 `8787`。
`pnpm start:prod` 用环境变量 `NETEASE_PORT` 启动网易云上游，而网关侧读的是 `gateway/.env` 里的 `NETEASE_BASE_URL`——**两者必须一致**，否则网关会把请求打到没人监听的端口上（现象是所有网易云搜索/播放都失败，但进程看着都正常）。改端口时两个一起改。

**收藏 / 歌单 / 播放历史里的歌手、专辑点不动**
这三处网关是按文本存库的（只有歌手名与专辑名），没有平台 ID，所以列表里的歌手链接不可用；**正在播放的那首**会在开始播放时自动补一次单曲详情，播放页里可以正常跳转。想让列表里也能点，需要网关把 `id` / `platform` 一并存库。

**想换回 SQLite / 不想用 PostgreSQL**
网关的数据库访问集中在 `gateway/src/db/`（连接池 + 一份幂等建表 SQL），更换驱动只需改这一层。

---

## 免责声明

音乐版权归各平台所有。本项目仅用于个人学习与技术研究，请勿用于商业用途或侵犯版权的行为。使用第三方平台的账号进行登录，可能受各平台用户协议约束，请自行评估风险。
