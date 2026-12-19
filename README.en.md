<div align="center">

<img src="docs/images/banner.webp" alt="telegram-notifications" width="100%">

A Telegram notification gateway on Cloudflare Workers: pictures, text, Uptime Kuma webhooks, incoming e-mail.

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

🇷🇺 [Русский](README.md) · 🇬🇧 **English** · 🇨🇳 [中文](README.zh-CN.md)

</div>

---

> [!WARNING]
> Branches with the caller's bot (`token` in the request) are open — do not publish the Worker URL. Branches with the
> Worker's bot require the `X-Notify-Secret` header.

## Features

| Request | Bot | Result |
|---|---|---|
| `POST /photo`, `multipart/form-data` | caller's (`token` in the request) | picture to one or more chats |
| `POST /`, JSON with `token` and `chat_ids` | caller's | text to one or more chats |
| `POST /`, Uptime Kuma webhook JSON + `X-Notify-Secret` | Worker's | ✅ / ❌ / ⚠️ status |
| `POST /`, JSON `{"type":"warning","text":"..."}` + `X-Notify-Secret` | Worker's | text with a level emoji |
| e-mail via Cloudflare Email Routing | Worker's | subject and body |

The Worker calls Telegram; clients do not need direct access to `api.telegram.org`.

## API

```bash
GATEWAY="https://telegram-notifications.<your-subdomain>.workers.dev"
```

`POST /` is read as JSON; other paths are 404. With `token` or `chat_ids` — the caller's bot (both are required).
Otherwise — the Worker's bot: `monitor` or `heartbeat` is Uptime Kuma, anything else is a generic notification. Chats
are sent to in parallel.

### `POST /photo`

| Field | Required | Meaning |
|---|---|---|
| `token` | yes | bot token |
| `chat_ids` | yes | comma-separated chat ids, up to 10 |
| `photo` | yes | image file, up to 10 MB |
| `caption` | no | caption, plain text |

```bash
curl -sS "$GATEWAY/photo" -F token="$BOT_TOKEN" -F chat_ids="$CHAT_ID" -F caption="report" -F photo=@report.png
```

Response: `{"ok":true,"results":[{"chatId":"...","ok":true,"status":200}]}` — one entry per chat. The bytes are
sent unchanged as `screenshot.gif`.

### `POST /` — text with your own bot

```bash
curl -sS "$GATEWAY/" -H 'Content-Type: application/json' \
  -d '{"token":"'"$BOT_TOKEN"'","chat_ids":"111,222","text":"*bold* text","parse_mode":"Markdown"}'
```

`chat_ids` is a comma-separated string or an array, up to 10 chats. Text comes from `text`, then `msg`, up to 4096
characters. Plain text by default; markup on request: `"parse_mode": "Markdown"`, `"MarkdownV2"` or `"HTML"`. A raw
TAB inside JSON strings (as Excel macros send it) is accepted.

### Uptime Kuma

*Notification → Webhook*, *Post URL* — the Worker URL, body — **application/json**, *Additional Headers* —
`{"X-Notify-Secret": "<NOTIFY_SECRET>"}`. Status `1`/`up` → ✅,
`0`/`down` → ❌, anything else → ⚠️. The message has the monitor name, text, URL, time, ping.

### `POST /` — generic notification

```bash
curl -sS "$GATEWAY/" -H 'Content-Type: application/json' -H "X-Notify-Secret: $NOTIFY_SECRET" \
  -d '{"type":"warning","text":"disk 90%"}'
```

`type` (default `info`): `critical` 🔴 · `error` ❌ · `warning` ⚠️ · `info` ℹ️ · `debug` 🔍.

### E-mail

Email Routing → a rule with the action **Send to a Worker** → this Worker. Meant for short plain-text letters (router
logs): subject (RFC 2047), the `text/plain` part, basic base64 and quoted-printable.

<details>
<summary>Responses and errors</summary>

| Case | HTTP | Body |
|---|---:|---|
| every chat got it | 200 | `{"ok":true,"results":[{"chatId":"…","ok":true,"status":200}]}` |
| Telegram refused at least one chat | 502 | same; a refusal has `error_code` or `error`: `timeout`, `network`, `not_configured` |
| no boundary | 400 | `No boundary in Content-Type` |
| missing photo field | 400 | `Missing token, chat_ids or photo` |
| bad JSON, token not like `123:abc`, no `chat_ids`, a bad id or more than 10 chats | 400 | `{"ok":false,"error":"…"}` |
| Worker bot branch without the secret | 403 | `{"ok":false,"error":"forbidden"}` |
| other path | 404 | `{"ok":false,"error":"not_found"}` |
| not `POST` | 405 | `Use POST / for messages or POST /photo for images` |
| body over the limit (photo 10 MB, JSON 64 KB) | 413 | `{"ok":false,"error":"too_large"}` |
| internal error | 500 | `{"ok":false,"error":"internal_error"}` |

Responses never contain tokens, message text or Telegram answers.

</details>

## Excel (VBA)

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

Screenshot: export a range or chart to an image and send it to `/photo`.

## Secrets

| Secret | Purpose |
|---|---|
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | the Worker's bot and chat: Uptime Kuma, generic notification, e-mail |
| `NOTIFY_SECRET` | value of the `X-Notify-Secret` header; without it the Worker bot branches answer 403 over HTTP |

`/photo` and text with your own bot need no secrets. Set with `npx wrangler secret put <NAME>` or in the dashboard
(type **Secret**). For `wrangler dev` — a `.dev.vars` file.

## Deploy

### 1. Cloudflare dashboard

1. *Workers & Pages → Create* → *Hello World* → name `telegram-notifications` → *Deploy*.

   <img src="docs/images/dashboard-1-create.webp" width="720" alt="Create: Start with Hello World">
   <img src="docs/images/dashboard-2-hello-world.webp" width="720" alt="Worker name and Deploy">

2. *Edit code* → paste [`worker.js`](worker.js) → *Deploy*.

   <img src="docs/images/dashboard-3-edit-code.webp" width="720" alt="Edit code and Deploy">

3. *Settings → Variables and Secrets* → `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `NOTIFY_SECRET`, type **Secret**
   (needed only for the Worker bot branches).

   <img src="docs/images/dashboard-4-secrets.webp" width="560" alt="Variables and Secrets">

A deploy from Git overwrites changes made in the dashboard.

### 2. Wrangler

Node.js 22+. Set your own `account_id` in [`wrangler.toml`](wrangler.toml) or delete the line.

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

Deploys keep secrets that are already set. Local: `npx wrangler dev` → `http://localhost:8787`.

### 3. GitHub Actions

[`deploy.yml`](.github/workflows/deploy.yml) runs `wrangler deploy` on push to `main` when `worker.js`,
`wrangler.toml`, `package.json` or `package-lock.json` change. Requires the repository secret `CLOUDFLARE_API_TOKEN`
(template **Edit Cloudflare Workers**). Manual run: *Actions → Run workflow*.

Workers Builds (*Settings → Builds → Connect*) is an alternative to Actions; do not enable both.

## Limitations

- Branches with the caller's bot are open — do not publish the Worker URL.
- Bot tokens are visible to the Worker (TLS terminates at Cloudflare); it neither stores nor returns them.
- The photo goes to Telegram as `screenshot.gif`; the bytes are unchanged.
- Workers Free: 100,000 requests per day per account.

## License

[MIT](LICENSE)
