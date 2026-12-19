<div align="center">

<img src="docs/images/banner.webp" alt="telegram-notifications" width="100%">

基于 Cloudflare Workers 的 Telegram 通知网关：图片、文本、Uptime Kuma webhook、收到的邮件。

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

🇷🇺 [Русский](README.md) · 🇬🇧 [English](README.en.md) · 🇨🇳 **中文**

</div>

---

> [!WARNING]
> 无鉴权。任何知道 Worker 地址的人都能向 `TELEGRAM_CHAT_ID` 发消息。不要公开地址。

## 功能

| 请求 | 机器人 | 结果 |
|---|---|---|
| `POST /photo`，`multipart/form-data` | 调用方的（请求中带 `token`） | 图片发送到一个或多个聊天 |
| `POST /`，带 `token` 和 `chat_ids` 的 JSON | 调用方的 | 文本发送到一个或多个聊天 |
| `POST /`，Uptime Kuma webhook JSON | Worker 的 | ✅ / ❌ / ⚠️ 状态 |
| `POST /`，JSON `{"type":"warning","text":"..."}` | Worker 的 | 带级别表情的文本 |
| 经 Cloudflare Email Routing 的邮件 | Worker 的 | 邮件主题和正文 |

由 Worker 调用 Telegram；客户端无需直接访问 `api.telegram.org`。

## API

```bash
GATEWAY="https://telegram-notifications.<your-subdomain>.workers.dev"
```

除 `/photo` 外的所有 `POST` 都按 JSON 解析。分支按顺序选择：`token` + `chat_ids` →
`monitor` 或 `heartbeat`（Uptime Kuma）→ 通用通知。

### `POST /photo`

| 字段 | 必填 | 含义 |
|---|---|---|
| `token` | 是 | 机器人令牌 |
| `chat_ids` | 是 | 逗号分隔的聊天 id |
| `photo` | 是 | 图片文件，最大 10 MB |
| `caption` | 否 | 说明文字，纯文本 |

```bash
curl -sS "$GATEWAY/photo" -F token="$BOT_TOKEN" -F chat_ids="$CHAT_ID" -F caption="report" -F photo=@report.png
```

响应：`{"ok":true,"results":[{"chatId":"...","status":200,"response":"..."}]}` —— 每个聊天一条。字节原样以
`screenshot.gif` 名称发送。

### `POST /` —— 用自己的机器人发文本

```bash
curl -sS "$GATEWAY/" -H 'Content-Type: application/json' \
  -d '{"token":"'"$BOT_TOKEN"'","chat_ids":"111,222","text":"*bold* text"}'
```

`chat_ids` 为逗号分隔字符串或数组。文本取自 `text`，其次 `msg`。标记：Markdown（legacy）。

### Uptime Kuma

*通知 → Webhook*，*Post URL* 填 Worker 地址，请求体 **application/json**。状态 `1`/`up` → ✅，`0`/`down` → ❌，
其他 → ⚠️。消息包含监控名称、文本、URL、时间、ping。

### `POST /` —— 通用通知

```bash
curl -sS "$GATEWAY/" -H 'Content-Type: application/json' -d '{"type":"warning","text":"disk 90%"}'
```

`type`（默认 `info`）：`critical` 🔴 · `error` ❌ · `warning` ⚠️ · `info` ℹ️ · `debug` 🔍。

### 邮件

Email Routing → 动作为 **Send to a Worker** 的规则 → 本 Worker。适用于简短的纯文本邮件（路由器日志）：
主题（RFC 2047）、`text/plain` 部分，基本支持 base64 和 quoted-printable。

<details>
<summary>响应与错误</summary>

| 情况 | HTTP | 响应体 |
|---|---:|---|
| 图片 | 200 | `{"ok":true,"results":[...]}` |
| 文本 / 通用 | 200 | `OK` |
| Uptime Kuma | 200 | `{"success":true}` |
| 缺少 boundary | 400 | `No boundary in Content-Type` |
| 缺少图片字段 | 400 | `Missing token, chat_ids or photo` |
| 非 `POST` | 405 | `Use POST / for messages or POST /photo for images` |
| JSON 错误、其他错误 | 500 | `Error: ...` |

200 不代表已送达：图片请查看 `results[].status`；文本不检查 Telegram 的响应。

</details>

## Excel（VBA）

```vb
Const GatewayUrl = "https://telegram-notifications.<your-subdomain>.workers.dev"

Private Function JsonEscape(ByVal s As String) As String
    Dim i As Long
    s = Replace(s, "\", "\\")
    s = Replace(s, """", "\""")
    For i = 0 To 31
        s = Replace(s, Chr$(i), "\u" & Right$("0000" & Hex$(i), 4))
    Next i
    JsonEscape = s
End Function

Sub SendTelegram(botToken As String, chatIds As String, messageText As String)
    Dim http As Object
    Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
    http.Open "POST", GatewayUrl & "/", False
    http.setRequestHeader "Content-Type", "application/json"
    http.send "{""token"":""" & JsonEscape(botToken) & _
              """,""chat_ids"":""" & JsonEscape(chatIds) & _
              """,""text"":""" & JsonEscape(messageText) & """}"
End Sub
```

截图：将区域或图表导出为图片，发送到 `/photo`。

## Secret

`TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_CHAT_ID` —— 用于 Uptime Kuma、通用通知和邮件分支。`/photo` 和用自己的机器人发文本
不需要。设置：`npx wrangler secret put <名称>` 或在控制台中设置（类型 **Secret**）。`wrangler dev` 使用 `.dev.vars` 文件。

## 部署

### 1. Cloudflare 控制台

1. *Workers & Pages → Create* → *Hello World* → 名称 `telegram-notifications` → *Deploy*。

   <img src="docs/images/dashboard-1-create.webp" width="720" alt="Create：Start with Hello World">
   <img src="docs/images/dashboard-2-hello-world.webp" width="720" alt="Worker 名称和 Deploy">

2. *Edit code* → 粘贴 [`worker.js`](worker.js) → *Deploy*。

   <img src="docs/images/dashboard-3-edit-code.webp" width="720" alt="Edit code 和 Deploy">

3. *Settings → Variables and Secrets* → `TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID`，类型 **Secret**。

   <img src="docs/images/dashboard-4-secrets.webp" width="560" alt="Variables and Secrets">

从 Git 部署会覆盖在控制台中所做的修改。

### 2. Wrangler

需要 Node.js 22+。在 [`wrangler.toml`](wrangler.toml) 中填写自己的 `account_id`，或删除该行。

```bash
git clone https://github.com/a-demidenko/telegram-notifications.git
cd telegram-notifications
npm ci
npx wrangler login
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler deploy
```

部署会保留已设置的 secret。本地运行：`npx wrangler dev` → `http://localhost:8787`。

### 3. GitHub Actions

push 到 `main` 且 `worker.js`、`wrangler.toml`、`package.json` 或 `package-lock.json` 有改动时，
[`deploy.yml`](.github/workflows/deploy.yml) 执行 `wrangler deploy`。需要仓库 secret `CLOUDFLARE_API_TOKEN`
（模板 **Edit Cloudflare Workers**）。手动运行：*Actions → Run workflow*。

Workers Builds（*Settings → Builds → Connect*）可替代 Actions；两者不要同时启用。

## 限制

- 无鉴权 —— 不要公开 Worker 地址。
- Worker 能看到机器人令牌（TLS 在 Cloudflare 终止）；Worker 不保存令牌。
- Markdown（legacy）：未配对的 `*` 或 `_` 会导致 Telegram 拒绝消息。图片说明为纯文本。
- Workers 免费套餐：每个账户每天 100,000 次请求。

## 许可证

[MIT](LICENSE)
