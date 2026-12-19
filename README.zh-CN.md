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
> 使用调用方机器人（请求中带 `token`）的分支是开放的 —— 不要公开 Worker 地址。使用 Worker 机器人的分支需要
> `X-Notify-Secret` 请求头。

## 功能

| 请求 | 机器人 | 结果 |
|---|---|---|
| `POST /photo`，`multipart/form-data` | 调用方的（请求中带 `token`） | 图片发送到一个或多个聊天 |
| `POST /`，带 `token` 和 `chat_ids` 的 JSON | 调用方的 | 文本发送到一个或多个聊天 |
| `POST /`，Uptime Kuma webhook JSON + `X-Notify-Secret` | Worker 的 | ✅ / ❌ / ⚠️ 状态 |
| `POST /`，JSON `{"type":"warning","text":"..."}` + `X-Notify-Secret` | Worker 的 | 带级别表情的文本 |
| 经 Cloudflare Email Routing 的邮件 | Worker 的 | 邮件主题和正文 |

由 Worker 调用 Telegram；客户端无需直接访问 `api.telegram.org`。

## API

```bash
GATEWAY="https://telegram-notifications.<your-subdomain>.workers.dev"
```

`POST /` 按 JSON 解析，其他路径返回 404。带 `token` 或 `chat_ids` 时使用调用方机器人（两者都必须提供）。否则使用
Worker 机器人：`monitor` 或 `heartbeat` 为 Uptime Kuma，其他为通用通知。多个聊天并行发送。

### `POST /photo`

| 字段 | 必填 | 含义 |
|---|---|---|
| `token` | 是 | 机器人令牌 |
| `chat_ids` | 是 | 逗号分隔的聊天 id，最多 10 个 |
| `photo` | 是 | 图片文件，最大 10 MB |
| `caption` | 否 | 说明文字，纯文本 |

```bash
curl -sS "$GATEWAY/photo" -F token="$BOT_TOKEN" -F chat_ids="$CHAT_ID" -F caption="report" -F photo=@report.png
```

响应：`{"ok":true,"results":[{"chatId":"...","ok":true,"status":200}]}` —— 每个聊天一条。字节原样以
`screenshot.gif` 名称发送。

### `POST /` —— 用自己的机器人发文本

```bash
curl -sS "$GATEWAY/" -H 'Content-Type: application/json' \
  -d '{"token":"'"$BOT_TOKEN"'","chat_ids":"111,222","text":"*bold* text","parse_mode":"Markdown"}'
```

`chat_ids` 为逗号分隔字符串或数组，最多 10 个聊天。文本取自 `text`，其次 `msg`，最多 4096 个字符。默认纯文本；
按需指定标记：`"parse_mode": "Markdown"`、`"MarkdownV2"` 或 `"HTML"`。JSON 字符串中未转义的制表符
（Excel 宏就这样发送）可以接受。

### Uptime Kuma

*通知 → Webhook*，*Post URL* 填 Worker 地址，请求体 **application/json**，*Additional Headers* 填
`{"X-Notify-Secret": "<NOTIFY_SECRET>"}`。状态 `1`/`up` → ✅，`0`/`down` → ❌，
其他 → ⚠️。消息包含监控名称、文本、URL、时间、ping。

### `POST /` —— 通用通知

```bash
curl -sS "$GATEWAY/" -H 'Content-Type: application/json' -H "X-Notify-Secret: $NOTIFY_SECRET" \
  -d '{"type":"warning","text":"disk 90%"}'
```

`type`（默认 `info`）：`critical` 🔴 · `error` ❌ · `warning` ⚠️ · `info` ℹ️ · `debug` 🔍。

### 邮件

Email Routing → 动作为 **Send to a Worker** 的规则 → 本 Worker。适用于简短的纯文本邮件（路由器日志）：
主题（RFC 2047）、`text/plain` 部分，基本支持 base64 和 quoted-printable。

<details>
<summary>响应与错误</summary>

| 情况 | HTTP | 响应体 |
|---|---:|---|
| 所有聊天均已收到 | 200 | `{"ok":true,"results":[{"chatId":"…","ok":true,"status":200}]}` |
| Telegram 拒绝了至少一个聊天 | 502 | 同上；失败项带 `error_code` 或 `error`：`timeout`、`network`、`not_configured` |
| 缺少 boundary | 400 | `No boundary in Content-Type` |
| 缺少图片字段 | 400 | `Missing token, chat_ids or photo` |
| JSON 错误、令牌不符合 `123:abc` 格式、缺少 `chat_ids`、id 无效或超过 10 个聊天 | 400 | `{"ok":false,"error":"…"}` |
| Worker 机器人分支未带 secret | 403 | `{"ok":false,"error":"forbidden"}` |
| 其他路径 | 404 | `{"ok":false,"error":"not_found"}` |
| 非 `POST` | 405 | `Use POST / for messages or POST /photo for images` |
| 超出大小限制（图片 10 MB，JSON 64 KB） | 413 | `{"ok":false,"error":"too_large"}` |
| 内部错误 | 500 | `{"ok":false,"error":"internal_error"}` |

响应中不包含令牌、消息文本或 Telegram 的响应。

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

| Secret | 用途 |
|---|---|
| `TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID` | Worker 的机器人和聊天：Uptime Kuma、通用通知、邮件 |
| `NOTIFY_SECRET` | `X-Notify-Secret` 请求头的值；未设置时 Worker 机器人的 HTTP 分支返回 403 |

`/photo` 和用自己的机器人发文本不需要 secret。设置：`npx wrangler secret put <名称>` 或在控制台中设置（类型
**Secret**）。`wrangler dev` 使用 `.dev.vars` 文件。

## 部署

### 1. Cloudflare 控制台

1. *Workers & Pages → Create* → *Hello World* → 名称 `telegram-notifications` → *Deploy*。

   <img src="docs/images/dashboard-1-create.webp" width="720" alt="Create：Start with Hello World">
   <img src="docs/images/dashboard-2-hello-world.webp" width="720" alt="Worker 名称和 Deploy">

2. *Edit code* → 粘贴 [`worker.js`](worker.js) → *Deploy*。

   <img src="docs/images/dashboard-3-edit-code.webp" width="720" alt="Edit code 和 Deploy">

3. *Settings → Variables and Secrets* → `TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID`、`NOTIFY_SECRET`，类型 **Secret**
   （仅 Worker 机器人分支需要）。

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
npx wrangler secret put NOTIFY_SECRET
npx wrangler deploy
```

部署会保留已设置的 secret。本地运行：`npx wrangler dev` → `http://localhost:8787`。

### 3. GitHub Actions

push 到 `main` 且 `worker.js`、`wrangler.toml`、`package.json` 或 `package-lock.json` 有改动时，
[`deploy.yml`](.github/workflows/deploy.yml) 执行 `wrangler deploy`。需要仓库 secret `CLOUDFLARE_API_TOKEN`
（模板 **Edit Cloudflare Workers**）。手动运行：*Actions → Run workflow*。

Workers Builds（*Settings → Builds → Connect*）可替代 Actions；两者不要同时启用。

## 限制

- 使用调用方机器人的分支是开放的 —— 不要公开 Worker 地址。
- Worker 能看到机器人令牌（TLS 在 Cloudflare 终止）；Worker 既不保存也不返回令牌。
- 图片以 `screenshot.gif` 发送到 Telegram，字节不变。
- Workers 免费套餐：每个账户每天 100,000 次请求。

## 许可证

[MIT](LICENSE)
