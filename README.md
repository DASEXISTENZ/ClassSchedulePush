# PB 待办推送（PutraBLAST → Telegram）

仓库：<https://github.com/DASEXISTENZ/ClassSchedulePush>

把 PutraBLAST 日历里的作业、考试、上课时间变成每天早上一条 Telegram 消息。

**零依赖**：只用 Node.js 内置模块，不用 `npm install`。
**零成本**：默认不调用任何 AI，不需要 API key。
**数据本机**：只有你自己的日历链接和 bot token，没有服务器。

支持 Windows（主）；macOS/Linux 把 `.cmd` 换成对应命令即可。

---

## 它做什么 / 不做什么

| 做 | 不做 |
|---|---|
| 从你 PB 日历拉作业、考试、上课时间 | **不读** WhatsApp / Telegram 群消息 |
| 每天定时推一条汇总到你的 Telegram | 不上传任何数据到别人的服务器 |
| 识别已过期、已提交、已完成 | 默认不调用 AI（`config.json` 里没有 `llm` 段就不会联网调模型） |

> 群消息即时提醒是作者自用版的额外功能，**不在这个仓库里**。

---

## 你需要三样东西

### 1. Node.js 22+

<https://nodejs.org> → 下载 LTS → 装完重开终端 → `node -v` 应显示 `v22.x` 以上。

### 2. 你的日历导出链接（ICS）

这是整个流程的核心，也是个**秘密链接**：

1. 登录 <https://putrablastdk.upm.edu.my>
2. 右上角头像 → **Calendar / 日历**
3. 页面底部有 **Export calendar**，或直接打开 <https://putrablastdk.upm.edu.my/calendar/export.php>
4. 复制形如这样的地址：

```
https://putrablastdk.upm.edu.my/calendar/export_execute.php?userid=12345&authtoken=abcdef...
```

> ⚠️ **这个链接里的 `authtoken` 等价于密码**——拿到它就能读你全部日历。
> 只填进本机 config，不要贴到群里、不要提交到仓库。怀疑泄露就去 PB 重新生成一次（旧链接立即失效）。

### 3. 一个属于你自己的 Telegram bot

1. Telegram 搜 **@BotFather** → 发 `/newbot` → 起个名字 → 它回你一行 token（`123456:ABC...`）
2. 搜索你刚建的 bot → 点进去 → 发一条 `/start`
   （**必须先发**，Telegram 不允许 bot 主动给陌生人发消息）

**每个人用自己建的 bot。** 不要共用别人的 bot token：拿到 token 的人能往任何订阅者的聊天里发消息。

---

## 快速开始

### 方式一：向导（推荐）

```bash
setup.cmd          # Windows，双击也行
```

它会依次问：日历链接 → bot token →（让你给 bot 发条消息，自动探测你的 chat id）→ 推送时间。
最后写 `config.json`、同步一次台账、真发一条测试消息、注册每日计划任务。

### 方式二：非交互（给 agent / 脚本用）

```bash
node setup.mjs --ics "<你的 ICS 链接>" --token "<bot token>" --no-task
node setup.mjs --ics "..." --token "..." --chat 123456789
```

`--chat` 已知就传，省掉探测环节。
探测**必须**有人先给 bot 发过消息，否则 Telegram 不会给 bot 任何 update。

### 方式三：手动

```bash
cp config.example.json config.json
# 编辑 config.json：填 icsUrl、telegram.token、telegram.chatId
node doctor.mjs          # 自检
node plan.mjs --sync     # 生成台账
node pb-digest.mjs --dry # 看推送长什么样（不发）
node pb-digest.mjs --force
```

---

## 常用命令

| 命令 | 作用 |
|---|---|
| `node doctor.mjs` | **自检**：为什么没收到推送 |
| `node doctor.mjs --send-test` | 顺便真发一条测试消息 |
| `node plan.mjs` | 打印台账 |
| `node plan.mjs --sync` | 从 PB 日历重建台账 |
| `node plan.mjs --done "标题"` | 标记某条完成 |
| `node pb-digest.mjs --dry` | 只打印，不发送 |
| `node pb-digest.mjs --force` | 立刻推一次（忽略 20 分钟去重） |
| `node pb-digest.mjs --remind` | 上课前提醒模式 |
| `node pb-digest.mjs --days 30` | 临时改推送窗口 |

每天自动推送 = Windows 任务计划程序里建一个每日任务，跑
`node "路径\pb-digest.mjs" --force`（`setup.mjs` 能帮你注册）。

---

## 给 AI agent 的执行要点

这个仓库经常是**由 agent 代装**。按顺序执行、检查退出码：

```bash
node -v                 # 需要 v22+
node setup.mjs --ics "$ICS" --token "$TOKEN" --chat "$CHAT_ID" --no-task
node doctor.mjs         # 期望：全部 ✅ 或只有 ⚠️（无 ❌），退出码 0
node pb-digest.mjs --dry    # 期望：输出一段中文待办表格
node pb-digest.mjs --force  # 期望：Telegram 收到消息
```

坑位清单：

1. **先给 bot 发 `/start`**，否则 `sendMessage` 返回 `400 chat not found`。这是最常见的失败。
2. **chat id 探测需要现存 update**。若 `--chat` 不传且探测失败，让用户去 `https://api.telegram.org/bot<TOKEN>/getUpdates` 里找 `"chat":{"id":...}`。
3. **不要提交 `config.json`**（`.gitignore` 已挡住）。里面有两个秘密。
4. **Node 20 也能勉强跑**，但 `node:sqlite` 相关功能会静默降级；建议 22+。
5. 日历链接**会过期**。报 `拉取失败` 时先让用户回 PB 重新生成链接，不要改代码。
6. 时区取系统本地时区。时间显示不对先查 `node -e "console.log(Intl.DateTimeFormat().resolvedOptions().timeZone)"`。

---

## 排错

先跑 `node doctor.mjs`，它会指出具体哪一环断了：

| 症状 | 原因 | 修法 |
|---|---|---|
| `拉取失败` / 解析出 0 个事件 | 日历链接过期或复制不全 | 回 PB 重新生成 |
| `getMe 失败 401` | token 错 | BotFather 重新拿一次 |
| `发送失败 chat not found` | 没给 bot 发过 `/start` | 点进 bot 发一条消息 |
| `chatId` 是负数 | 填了群 id | 用与你私聊的那个正数 id |
| 收到推送但内容很旧 | 台账没同步 | `node plan.mjs --sync` |
| 定时任务没跑 | 电脑关机 / 权限 | 任务计划程序里看 `PBDigest` 的历史记录 |

---

## 文件说明

| 文件 | 作用 |
|---|---|
| `core.mjs` | 核心：拉 ICS、解析、分类、渲染、发 Telegram |
| `plan.mjs` | 台账：ICS → 待办清单，支持 `--sync` / `--done` |
| `pb-digest.mjs` | CLI：推送日报 / 上课提醒 |
| `doctor.mjs` | 自检 |
| `setup.mjs` | 安装向导 |
| `config.example.json` | 配置模板（真实配置叫 `config.json`，被 gitignore） |
| `pb-login.mjs` | **可选**：登录 PB 查作业提交状态（见下） |
| `set-pb-credentials.cmd` | **可选**：用 Windows DPAPI 存 PB 账号 |

## 可选：看作业提交状态

日历只知道"有作业、什么时候截止"，不知道**你交没交**。要看提交状态需要登录 PB：

```bash
set-pb-credentials.cmd     # 一次性：账号密码用 DPAPI 加密存本机，只有你能解密
node pb-login.mjs          # 拉取并写 data/pb-status.json
```

之后 `pb-digest.mjs` 会自动把"已提交"的作业标掉。
代价是你得在机器上存密码（DPAPI 加密、绑定当前 Windows 用户，文件拷走用不了）。
**只要截止时间的话，不用做这一步。**

---

## License

MIT。自己用、改、再发都行；出了问题自己兜。
