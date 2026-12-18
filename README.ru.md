<div align="center">

# 📨 telegram-notifications

**Шлюз уведомлений в Telegram на Cloudflare Workers**

Скриншоты из Excel, текстовые сообщения, вебхуки Uptime Kuma и входящая почта — один маленький воркер, без серверов.

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) · **Русский**

</div>

---

> [!WARNING]
> HTTP-запросы не требуют авторизации. Любой, кто знает адрес воркера, может писать в ваш `TELEGRAM_CHAT_ID`.
> Не публикуйте адрес.

## Что умеет

| Источник | Запрос | Результат |
|---|---|---|
| 🖼 Excel / любой клиент | `POST /photo` — `multipart/form-data` | картинка → в один или несколько чатов, бот клиента |
| 💬 Excel / любой клиент | `POST /` — JSON с `token` + `chat_ids` | текст → в один или несколько чатов, бот клиента |
| 📈 Uptime Kuma | `POST /` — JSON вебхука Kuma | статус ✅ / ❌ / ⚠️ → чат воркера |
| 🔔 Любой клиент | `POST /` — `{"type":"warning","text":"..."}` | сообщение с эмодзи уровня → чат воркера |
| ✉️ Почта | Cloudflare Email Routing → воркер | тема и текст письма → чат воркера |

Воркер обращается к Telegram из сети Cloudflare. Поэтому он работает и там, где `api.telegram.org` заблокирован,
а Cloudflare доступен.

```
Excel  /photo ─ multipart ─┐
Excel  /      ─ JSON ──────┤
Uptime Kuma   ─ JSON ──────┼──►  Cloudflare Worker  ──►  Telegram Bot API
Любой клиент  ─ JSON ──────┤
Почта         ─ Routing ───┘
```

## Быстрый старт

Нужны Node.js 22+, npm и аккаунт Cloudflare. Сначала впишите свой `account_id` в [`wrangler.toml`](wrangler.toml)
или удалите строку — Wrangler спросит сам.

```bash
git clone https://github.com/a-demidenko/telegram-notifications.git
cd telegram-notifications
npm ci
npx wrangler login

# Только для веток Uptime Kuma, общих уведомлений и почты
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID

npx wrangler deploy     # выведет https://telegram-notifications.<your-subdomain>.workers.dev
```

## API

В примерах:

```bash
GATEWAY="https://telegram-notifications.<your-subdomain>.workers.dev"
BOT_TOKEN="<your-bot-token>"
CHAT_ID="<your-chat-id>"
```

Любой `POST`, кроме `/photo`, читается как JSON. Ветка выбирается по порядку: `token` + `chat_ids` →
Uptime Kuma (`monitor` или `heartbeat`) → общее уведомление.

### 🖼 `POST /photo` — отправить картинку

| Поле | Обязательно | Смысл |
|---|---|---|
| `token` | да | токен бота |
| `chat_ids` | да | один id чата или несколько через запятую |
| `photo` | да | файл картинки, до 10 МБ (предел `sendPhoto` в Telegram) |
| `caption` | нет | подпись под картинкой, простым текстом |

```bash
curl -sS "$GATEWAY/photo" -F token="$BOT_TOKEN" -F chat_ids="$CHAT_ID" \
  -F caption="Отчёт за день" -F photo=@report.png
```

Ответ: `{"ok":true,"results":[{"chatId":"...","status":200,"response":"..."}]}` — по записи на чат, внутри ответ
Telegram. Байты уходят без изменений под именем `screenshot.gif`; настоящий формат Telegram определит сам.

### 💬 `POST /` — текст своим ботом

```bash
curl -sS "$GATEWAY/" -H 'Content-Type: application/json' \
  -d '{"token":"'"$BOT_TOKEN"'","chat_ids":"111,222","text":"*Продажи* выросли на 12%"}'
```

`chat_ids` — строка через запятую или массив JSON. Текст берётся из `text`, затем из `msg`.

### 📈 Uptime Kuma

*Уведомление → Webhook* → *Post URL*: адрес воркера → *Тело запроса*: **Пресет — application/json**.

```
❌ Мой сайт

Connection timeout

URL: https://example.com
Время: 2026-12-18 10:00:00
Ping: 1200ms
```

Статус `1` / `"up"` → ✅, `0` / `"down"` → ❌, остальное → ⚠️.

### 🔔 `POST /` — общее уведомление

```bash
curl -sS "$GATEWAY/" -H 'Content-Type: application/json' \
  -d '{"type":"warning","text":"Диск заполнен на 90%"}'
```

`type` (регистр любой, по умолчанию `info`): `critical` 🔴 · `error` ❌ · `warning` ⚠️ · `info` ℹ️ · `debug` 🔍.

### ✉️ Почта

Включите Email Routing для домена и добавьте правило с действием **Send to a Worker** → этот воркер. Сделано под
короткие текстовые алерты вроде логов MikroTik: воркер раскодирует тему, берёт часть `text/plain` (base64 и
quoted-printable — базово), находит уровень в теме или тексте и публикует. Сложные MIME-письма могут выйти неровно.

<details>
<summary><b>Ответы и ошибки</b></summary>

| Случай | HTTP | Тело |
|---|---:|---|
| фото отправлено | 200 | `{"ok":true,"results":[...]}` |
| текст своим ботом / общее | 200 | `OK` |
| Uptime Kuma | 200 | `{"success":true}` |
| нет boundary в multipart | 400 | `No boundary in Content-Type` |
| не хватает поля фото | 400 | `Missing token, chat_ids or photo` |
| не `POST` | 405 | `Use POST / for messages or POST /photo for images` |
| неверный JSON или другая ошибка | 500 | `Error: ...` |

**200 не значит «доставлено».** У фото смотрите `results[].status`. Для текста, Kuma и общих уведомлений ответ
Telegram не проверяется.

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

Для скриншотов выгрузите диапазон или диаграмму в картинку и отправьте на `/photo` как `multipart/form-data`.

## Секреты

| Секрет | Кому нужен |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Uptime Kuma, общие уведомления, почта |
| `TELEGRAM_CHAT_ID` | им же |

Задаются командой `npx wrangler secret put <ИМЯ>`. Для `npx wrangler dev` — в локальном файле `.dev.vars`
(Git его не видит):

```dotenv
TELEGRAM_BOT_TOKEN=<your-bot-token>
TELEGRAM_CHAT_ID=<your-chat-id>
```

`/photo` и текст с `token` + `chat_ids` секретов не требуют: клиент приходит со своим ботом.

## Выкладка — три способа

| | Как | Когда удобно |
|---|---|---|
| **1. Wrangler** | `npx wrangler deploy` со своей машины | первая выкладка, быстрая правка |
| **2. GitHub Actions** | `git push` в `main` | обычная работа — способ этого репозитория |
| **3. Панель Cloudflare** | вставить `worker.js` в браузере | под рукой нет инструментов |

**1. Wrangler.** Смотрите «Быстрый старт». `wrangler deploy` сохраняет секреты, уже заданные у воркера.

**2. GitHub Actions.** [`deploy.yml`](.github/workflows/deploy.yml) запускает `wrangler deploy` при каждом push в
`main`, который меняет `worker.js`, `wrangler.toml`, `package.json` или `package-lock.json`. Коммиты только с
документацией воркер не трогают. Один раз: Cloudflare → *My Profile → API Tokens → Create Token* → шаблон
**Edit Cloudflare Workers** → GitHub → *Settings → Secrets and variables → Actions* → секрет `CLOUDFLARE_API_TOKEN`.
Вручную: *Actions → Deploy to Cloudflare Workers → Run workflow*.

**3. Панель Cloudflare.** *Workers & Pages* → воркер → *Edit code* → вставить `worker.js` → *Deploy*. Следующая
выкладка из Git правку перезапишет — перенесите её в репозиторий.

Cloudflare умеет и сам забирать репозиторий (*Settings → Builds → Connect*). Это замена GitHub Actions, а не
дополнение: вместе каждый push выкладывается дважды.

## Что важно знать

- 🔑 **Токены ботов идут в запросе.** TLS-соединение завершается в Cloudflare, поэтому воркер видит токен. Он его
  не пишет и не хранит; журналы (observability) в `wrangler.toml` выключены.
- 📝 **Markdown.** Текст идёт в старой разметке Markdown Telegram: непарная `*` или `_` — и Telegram сообщение
  отклонит. Подписи к фото — простым текстом.
- 📊 **Квота.** Workers Free — 100 000 запросов в сутки на аккаунт, сброс в 00:00 UTC.

## Лицензия

[MIT](LICENSE)
