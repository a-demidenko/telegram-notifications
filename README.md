<div align="center">

<img src="docs/images/banner.webp" alt="telegram-notifications" width="100%">

Шлюз уведомлений в Telegram на Cloudflare Workers: картинки, текст, вебхуки Uptime Kuma, входящая почта.

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

🇷🇺 **Русский** · 🇬🇧 [English](README.en.md) · 🇨🇳 [中文](README.zh-CN.md)

</div>

---

> [!WARNING]
> Ветки с ботом клиента (`token` в запросе) открыты — адрес воркера не публикуйте. Ветки с ботом воркера требуют
> заголовок `X-Notify-Secret`.

## Возможности

| Запрос | Бот | Результат |
|---|---|---|
| `POST /photo`, `multipart/form-data` | клиента (`token` в запросе) | картинка в один или несколько чатов |
| `POST /`, JSON с `token` и `chat_ids` | клиента | текст в один или несколько чатов |
| `POST /`, JSON вебхука Uptime Kuma + `X-Notify-Secret` | воркера | статус ✅ / ❌ / ⚠️ |
| `POST /`, JSON `{"type":"warning","text":"..."}` + `X-Notify-Secret` | воркера | текст с эмодзи уровня |
| письмо через Cloudflare Email Routing | воркера | тема и текст письма |

К Telegram обращается воркер; клиенту не нужен прямой доступ к `api.telegram.org`.

## API

```bash
GATEWAY="https://telegram-notifications.<your-subdomain>.workers.dev"
```

`POST /` читается как JSON, другие пути — 404. Есть `token` или `chat_ids` — бот клиента (нужны оба). Иначе — бот
воркера: `monitor` или `heartbeat` — Uptime Kuma, прочее — общее уведомление. Отправка по чатам — параллельно.

### `POST /photo`

| Поле | Обязательно | Значение |
|---|---|---|
| `token` | да | токен бота |
| `chat_ids` | да | id чатов через запятую, до 10 |
| `photo` | да | файл картинки, до 10 МБ |
| `caption` | нет | подпись, простой текст |

```bash
curl -sS "$GATEWAY/photo" -F token="$BOT_TOKEN" -F chat_ids="$CHAT_ID" -F caption="report" -F photo=@report.png
```

Ответ: `{"ok":true,"results":[{"chatId":"...","ok":true,"status":200}]}` — по записи на чат. Байты уходят без
изменений под именем `screenshot.gif`.

### `POST /` — текст своим ботом

```bash
curl -sS "$GATEWAY/" -H 'Content-Type: application/json' \
  -d '{"token":"'"$BOT_TOKEN"'","chat_ids":"111,222","text":"*bold* text","parse_mode":"Markdown"}'
```

`chat_ids` — строка через запятую или массив, до 10 чатов. Текст — из `text`, затем `msg`, до 4096 символов. По
умолчанию — простой текст; разметка по запросу: `"parse_mode": "Markdown"`, `"MarkdownV2"` или `"HTML"`.
Неэкранированная табуляция в JSON (так шлют макросы Excel) принимается.

### Uptime Kuma

*Уведомление → Webhook*, *Post URL* — адрес воркера, тело — **application/json**, *Additional Headers* —
`{"X-Notify-Secret": "<NOTIFY_SECRET>"}`. Статус `1`/`up` → ✅, `0`/`down` → ❌,
прочее → ⚠️. В сообщении — имя монитора, текст, URL, время, пинг.

### `POST /` — общее уведомление

```bash
curl -sS "$GATEWAY/" -H 'Content-Type: application/json' -H "X-Notify-Secret: $NOTIFY_SECRET" \
  -d '{"type":"warning","text":"disk 90%"}'
```

`type` (по умолчанию `info`): `critical` 🔴 · `error` ❌ · `warning` ⚠️ · `info` ℹ️ · `debug` 🔍.

### Почта

Email Routing → правило с действием **Send to a Worker** → этот воркер. Рассчитано на короткие текстовые письма
(логи роутеров): тема (RFC 2047), часть `text/plain`, base64 и quoted-printable — базово.

<details>
<summary>Ответы и ошибки</summary>

| Случай | HTTP | Тело |
|---|---:|---|
| все чаты получили | 200 | `{"ok":true,"results":[{"chatId":"…","ok":true,"status":200}]}` |
| Telegram отказал хотя бы одному чату | 502 | то же, у отказа — `error_code` или `error`: `timeout`, `network`, `not_configured` |
| нет boundary | 400 | `No boundary in Content-Type` |
| нет поля фото | 400 | `Missing token, chat_ids or photo` |
| неверный JSON, токен не формата `123:abc`, нет `chat_ids`, неверный id или больше 10 чатов | 400 | `{"ok":false,"error":"…"}` |
| ветка бота воркера без секрета | 403 | `{"ok":false,"error":"forbidden"}` |
| другой путь | 404 | `{"ok":false,"error":"not_found"}` |
| не `POST` | 405 | `Use POST / for messages or POST /photo for images` |
| тело больше лимита (фото 10 МБ, JSON 64 КБ) | 413 | `{"ok":false,"error":"too_large"}` |
| внутренняя ошибка | 500 | `{"ok":false,"error":"internal_error"}` |

Ответ не содержит токенов, текста сообщений и ответов Telegram.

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

Скриншот: выгрузить диапазон или диаграмму в картинку и отправить на `/photo`.

## Секреты

| Секрет | Зачем |
|---|---|
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | бот и чат воркера: Uptime Kuma, общее уведомление, почта |
| `NOTIFY_SECRET` | значение заголовка `X-Notify-Secret`; без него ветки бота воркера по HTTP отвечают 403 |

`/photo` и текст своим ботом секретов не требуют. Задать: `npx wrangler secret put <ИМЯ>` или в панели (тип
**Secret**). Для `wrangler dev` — файл `.dev.vars`.

## Выкладка

### 1. Панель Cloudflare

1. *Workers & Pages → Create* → *Hello World* → имя `telegram-notifications` → *Deploy*.

   <img src="docs/images/dashboard-1-create.webp" width="720" alt="Create: Start with Hello World">
   <img src="docs/images/dashboard-2-hello-world.webp" width="720" alt="Имя воркера и Deploy">

2. *Edit code* → вставить [`worker.js`](worker.js) → *Deploy*.

   <img src="docs/images/dashboard-3-edit-code.webp" width="720" alt="Edit code и Deploy">

3. *Settings → Variables and Secrets* → `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `NOTIFY_SECRET`, тип **Secret**
   (нужны только для веток бота воркера).

   <img src="docs/images/dashboard-4-secrets.webp" width="560" alt="Variables and Secrets">

Выкладка из Git перезаписывает правки, сделанные в панели.

### 2. Wrangler

Node.js 22+. `account_id` в [`wrangler.toml`](wrangler.toml) — свой или удалить строку.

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

Секреты, заданные раньше, выкладка сохраняет. Локально: `npx wrangler dev` → `http://localhost:8787`.

### 3. GitHub Actions

[`deploy.yml`](.github/workflows/deploy.yml) выполняет `wrangler deploy` при push в `main`, если изменены `worker.js`,
`wrangler.toml`, `package.json` или `package-lock.json`. Нужен секрет репозитория `CLOUDFLARE_API_TOKEN` (шаблон
**Edit Cloudflare Workers**). Ручной запуск: *Actions → Run workflow*.

Workers Builds (*Settings → Builds → Connect*) — альтернатива Actions; вместе не включать.

## Ограничения

- Ветки с ботом клиента открыты — адрес воркера не публикуйте.
- Токены ботов видны воркеру (TLS завершается в Cloudflare); воркер их не сохраняет и не возвращает.
- Фото уходит в Telegram как `screenshot.gif`, байты не меняются.
- Workers Free: 100 000 запросов в сутки на аккаунт.

## Лицензия

[MIT](LICENSE)
