<div align="center">

# 📨 telegram-notifications

**A notification gateway to Telegram on Cloudflare Workers**

Excel screenshots, plain messages, Uptime Kuma webhooks and incoming e-mail — one small Worker, no servers.

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**English** · [Русский](README.ru.md)

</div>

---

> [!WARNING]
> The HTTP endpoints have no authentication. Anyone who knows the Worker URL can send messages to your
> `TELEGRAM_CHAT_ID`. Keep the URL private.

## What it does

| Source | Request | Result |
|---|---|---|
| 🖼 Excel / any client | `POST /photo` — `multipart/form-data` | picture → one or more chats, caller's bot |
| 💬 Excel / any client | `POST /` — JSON with `token` + `chat_ids` | text → one or more chats, caller's bot |
| 📈 Uptime Kuma | `POST /` — Kuma webhook JSON | ✅ / ❌ / ⚠️ status → Worker's chat |
| 🔔 Any client | `POST /` — `{"type":"warning","text":"..."}` | message with a level emoji → Worker's chat |
| ✉️ E-mail | Cloudflare Email Routing → Worker | subject and body → Worker's chat |

The Worker calls Telegram from Cloudflare's network, so it also works where `api.telegram.org` is blocked but
Cloudflare is reachable.

```
Excel  /photo ─ multipart ─┐
Excel  /      ─ JSON ──────┤
Uptime Kuma   ─ JSON ──────┼──►  Cloudflare Worker  ──►  Telegram Bot API
Any client    ─ JSON ──────┤
E-mail        ─ Routing ───┘
```

## Deploy — three ways

| | How | Good for |
|---|---|---|
| **1. Copy & paste** | paste the code in the Cloudflare dashboard | the fastest start, no tools at all |
| **2. Wrangler** | one command from your machine | working from a terminal |
| **3. GitHub Actions** | `git push` to `main` | everyday changes — this repo's default |

### 1. Copy & paste in the dashboard

1. Cloudflare → *Workers & Pages → Create* → *Hello World* template → name it `telegram-notifications` → *Deploy*.

   <img src="docs/images/dashboard-1-create.webp" width="720" alt="Create an app: Start with Hello World">
   <img src="docs/images/dashboard-2-hello-world.webp" width="720" alt="Deploy Hello World: Worker name and Deploy">

2. *Edit code* → replace everything with [`worker.js`](worker.js) → *Deploy*.

   <img src="docs/images/dashboard-3-edit-code.webp" width="720" alt="Edit code: paste worker.js and Deploy">

3. For the Uptime Kuma, generic and e-mail branches: Worker → *Settings → Variables and Secrets* → add
   `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` as **Secret**.

   <img src="docs/images/dashboard-4-secrets.webp" width="560" alt="Variables and Secrets">

4. Your URL is on the Worker page: `https://telegram-notifications.<your-subdomain>.workers.dev`.

To update: open the Worker → *Edit code* → paste → *Deploy*. A later deploy from Git overwrites dashboard edits —
copy the change back into the repository.

### 2. Wrangler

Needs Node.js 22+. Set your own `account_id` in [`wrangler.toml`](wrangler.toml) first, or delete the line and
Wrangler will ask.

```bash
git clone https://github.com/a-demidenko/telegram-notifications.git
cd telegram-notifications
npm ci
npx wrangler login

# Only for the Uptime Kuma, generic and e-mail branches
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID

npx wrangler deploy     # prints https://telegram-notifications.<your-subdomain>.workers.dev
```

`wrangler deploy` keeps the secrets already set on the Worker. Local run: `npx wrangler dev` →
`http://localhost:8787`.

### 3. GitHub Actions

[`deploy.yml`](.github/workflows/deploy.yml) runs `wrangler deploy` on every push to `main` that changes
`worker.js`, `wrangler.toml`, `package.json` or `package-lock.json`. Docs-only commits do not redeploy.

One-time setup:
1. Cloudflare → *My Profile → API Tokens → Create Token* → template **Edit Cloudflare Workers**.
2. GitHub → *Settings → Secrets and variables → Actions* → new secret `CLOUDFLARE_API_TOKEN`.

Then just `git push`. Manual run: *Actions → Deploy to Cloudflare Workers → Run workflow*.

> [!TIP]
> Cloudflare can also pull the repository itself: Worker → *Settings → Builds → Connect*. Use it **instead of**
> GitHub Actions, not together — otherwise every push deploys twice.

## API

Examples below use:

```bash
GATEWAY="https://telegram-notifications.<your-subdomain>.workers.dev"
BOT_TOKEN="<your-bot-token>"
CHAT_ID="<your-chat-id>"
```

Every `POST` except `/photo` is read as JSON. The branch is chosen in this order: `token` + `chat_ids` →
Uptime Kuma (`monitor` or `heartbeat`) → generic.

### 🖼 `POST /photo` — send a picture

| Field | Required | Meaning |
|---|---|---|
| `token` | yes | bot token |
| `chat_ids` | yes | one chat id or several, comma-separated |
| `photo` | yes | image file, up to 10 MB (Telegram `sendPhoto` limit) |
| `caption` | no | plain text under the picture |

```bash
curl -sS "$GATEWAY/photo" -F token="$BOT_TOKEN" -F chat_ids="$CHAT_ID" \
  -F caption="Daily report" -F photo=@report.png
```

Reply: `{"ok":true,"results":[{"chatId":"...","status":200,"response":"..."}]}` — one entry per chat, with
Telegram's own answer. The bytes are forwarded unchanged as `screenshot.gif`; Telegram detects the real format.

### 💬 `POST /` — text with your own bot

```bash
curl -sS "$GATEWAY/" -H 'Content-Type: application/json' \
  -d '{"token":"'"$BOT_TOKEN"'","chat_ids":"111,222","text":"*Sales* are up 12%"}'
```

`chat_ids` is a comma-separated string or a JSON array. Text comes from `text`, then `msg`.

### 📈 Uptime Kuma

*Notification → Webhook* → *Post URL*: your Worker URL → *Request body*: **Preset — application/json**.

```
❌ My website

Connection timeout

URL: https://example.com
Время: 2026-12-18 10:00:00
Ping: 1200ms
```

Status `1` / `"up"` → ✅, `0` / `"down"` → ❌, anything else → ⚠️. Fixed labels are in Russian (`Время` — time).

### 🔔 `POST /` — generic notification

```bash
curl -sS "$GATEWAY/" -H 'Content-Type: application/json' \
  -d '{"type":"warning","text":"Disk is 90% full"}'
```

`type` (any case, default `info`): `critical` 🔴 · `error` ❌ · `warning` ⚠️ · `info` ℹ️ · `debug` 🔍.

### ✉️ E-mail

Enable Email Routing for your domain, then add a routing rule with the action **Send to a Worker** → this Worker.
Built for short plain-text alerts such as MikroTik logs: the Worker decodes the subject, takes the `text/plain` part
(basic base64 and quoted-printable), finds the level in the subject or body and posts it. Complex MIME letters may
come out imperfect.

<details>
<summary><b>Responses and errors</b></summary>

| Case | HTTP | Body |
|---|---:|---|
| photo sent | 200 | `{"ok":true,"results":[...]}` |
| text with your bot / generic | 200 | `OK` |
| Uptime Kuma | 200 | `{"success":true}` |
| no multipart boundary | 400 | `No boundary in Content-Type` |
| missing photo field | 400 | `Missing token, chat_ids or photo` |
| not a `POST` | 405 | `Use POST / for messages or POST /photo for images` |
| bad JSON or other error | 500 | `Error: ...` |

**200 does not mean delivered.** For photos check `results[].status`. Text, Kuma and generic requests do not check
Telegram's answer.

</details>

## Excel (VBA, Windows)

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

For screenshots, export a range or chart to an image and send it to `/photo` as `multipart/form-data`.

## Secrets

| Secret | Used by |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Uptime Kuma, generic, e-mail |
| `TELEGRAM_CHAT_ID` | the same |

Set them with `npx wrangler secret put <NAME>`. For `npx wrangler dev`, put them in a local `.dev.vars` file
(ignored by Git):

```dotenv
TELEGRAM_BOT_TOKEN=<your-bot-token>
TELEGRAM_CHAT_ID=<your-chat-id>
```

`/photo` and text with `token` + `chat_ids` need no secrets: the caller brings its own bot.

## Things to know

- 🔑 **Bot tokens travel in the request.** TLS ends at Cloudflare, so the Worker sees them. It does not log or store
  them; observability is off in `wrangler.toml`.
- 📝 **Markdown.** Text messages use Telegram's legacy Markdown: an unpaired `*` or `_` makes Telegram reject the
  message. Photo captions go as plain text.
- 📊 **Quota.** Workers Free gives 100,000 requests per day per account, reset at 00:00 UTC.

## License

[MIT](LICENSE)
