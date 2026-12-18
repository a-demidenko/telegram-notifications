// Telegram notification gateway.
//   POST /photo  multipart: token, chat_ids, photo, caption  -> sendPhoto with the caller's bot
//   POST /       JSON: token, chat_ids, text                 -> sendMessage with the caller's bot
//   POST /       JSON: Uptime Kuma webhook or {type, text}   -> the Worker's bot; needs NOTIFY_SECRET
//   email        Cloudflare Email Routing                    -> the Worker's bot
// Messages go as plain text unless the client asks for parse_mode.

const TELEGRAM_API = 'https://api.telegram.org';
const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // Telegram sendPhoto limit
const MAX_MULTIPART_BYTES = MAX_PHOTO_BYTES + 64 * 1024;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 4096;
const MAX_CAPTION_LENGTH = 1024;
const MAX_CHATS = 10;
const TEXT_TIMEOUT_MS = 15000;
const PHOTO_TIMEOUT_MS = 30000;
const PARSE_MODES = ['Markdown', 'MarkdownV2', 'HTML'];
const LEVEL_EMOJI = { critical: '🔴', error: '❌', warning: '⚠️', info: 'ℹ️', debug: '🔍' };

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname !== '/' && pathname !== '/photo') return jsonResponse({ ok: false, error: 'not_found' }, 404);
    if (request.method !== 'POST') {
      return new Response('Use POST / for messages or POST /photo for images', { status: 405 });
    }
    try {
      return pathname === '/photo' ? await handlePhoto(request) : await handleJson(request, env);
    } catch (error) {
      console.error('request failed:', error?.name);
      return jsonResponse({ ok: false, error: 'internal_error' }, 500);
    }
  },

  async email(message, env) {
    const subject = decodeEmailSubject(message.headers.get('subject') || 'MikroTik');
    const bodyText = message.raw ? extractPlainText(await new Response(message.raw).text()) : '';
    const levelMatch = subject.match(/(critical|error|warning|info|debug)/i) || bodyText.match(/(critical|error|warning|info|debug)/i);
    const level = levelMatch ? levelMatch[1].toLowerCase() : 'alert';
    const cleanSubject = subject.replace(/^\[(CRITICAL|ERROR|WARNING|INFO)\] /i, '');
    const messageText = `${LEVEL_EMOJI[level] ?? 'ℹ️'} ${level.toUpperCase()}: ${cleanSubject}\n\n${bodyText || '—'}`;
    const result = await sendToWorkerChat(env, messageText);
    // An exception tells Email Routing that delivery failed.
    if (!result.ok) throw new Error(`Telegram rejected the e-mail notification (${result.status})`);
  },
};

async function handlePhoto(request) {
  const boundary = getBoundary(request.headers.get('content-type') || '');
  if (!boundary) return new Response('No boundary in Content-Type', { status: 400 });
  if (Number(request.headers.get('content-length') || 0) > MAX_MULTIPART_BYTES) {
    return jsonResponse({ ok: false, error: 'too_large' }, 413);
  }
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > MAX_MULTIPART_BYTES) return jsonResponse({ ok: false, error: 'too_large' }, 413);

  const fields = {};
  let photoBytes = null;
  for (const part of parseMultipart(body, boundary)) {
    if (part.name === 'photo') photoBytes = part.data;
    else fields[part.name] = new TextDecoder().decode(part.data);
  }
  const chatIds = normalizeChatIds(fields.chat_ids);
  if (!fields.token || !chatIds.length || !photoBytes?.length) {
    return new Response('Missing token, chat_ids or photo', { status: 400 });
  }
  if (photoBytes.length > MAX_PHOTO_BYTES) return jsonResponse({ ok: false, error: 'too_large' }, 413);

  const photoBlob = new Blob([photoBytes], { type: 'image/gif' });
  const caption = (fields.caption || '').slice(0, MAX_CAPTION_LENGTH);
  const results = await Promise.all(chatIds.map(chatId => {
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('photo', photoBlob, 'screenshot.gif');
    if (caption) form.append('caption', caption);
    return callTelegram(fields.token, 'sendPhoto', form, PHOTO_TIMEOUT_MS, chatId);
  }));
  return deliveryResponse(results);
}

async function handleJson(request, env) {
  if (Number(request.headers.get('content-length') || 0) > MAX_JSON_BYTES) {
    return jsonResponse({ ok: false, error: 'too_large' }, 413);
  }
  const body = parseLenientJson(await request.text());
  if (!body || typeof body !== 'object') return jsonResponse({ ok: false, error: 'invalid_json' }, 400);

  // Caller's own bot: token + chat_ids. Both are required; half of them is an error, not a fallback.
  if (body.token !== undefined || body.chat_ids !== undefined) {
    const chatIds = normalizeChatIds(body.chat_ids);
    if (typeof body.token !== 'string' || !body.token || !chatIds.length) {
      return jsonResponse({ ok: false, error: 'missing_token_or_chat_ids' }, 400);
    }
    const text = toText(body.text) || toText(body.msg) || 'Уведомление';
    const parseMode = PARSE_MODES.includes(body.parse_mode) ? body.parse_mode : undefined;
    const results = await Promise.all(chatIds.map(chatId =>
      callTelegram(body.token, 'sendMessage', messagePayload(chatId, text, parseMode), TEXT_TIMEOUT_MS, chatId)
    ));
    return deliveryResponse(results);
  }

  // The Worker's own bot: only with the shared secret.
  if (!env.NOTIFY_SECRET || request.headers.get('x-notify-secret') !== env.NOTIFY_SECRET) {
    return jsonResponse({ ok: false, error: 'forbidden' }, 403);
  }
  const messageText = body.monitor || body.heartbeat ? formatKumaMessage(body) : formatLevelMessage(body);
  return deliveryResponse([await sendToWorkerChat(env, messageText)]);
}

function formatKumaMessage(body) {
  const status = body.monitor?.status ?? body.heartbeat?.status;
  const emoji = status === 1 || status === 'up' ? '✅' : status === 0 || status === 'down' ? '❌' : '⚠️';
  const lines = [`${emoji} ${toText(body.monitor?.name) || 'Monitor'}`, ''];
  const kumaText = toText(body.msg) || toText(body.message);
  if (kumaText) lines.push(kumaText, '');
  const monitorUrl = toText(body.monitor?.url) || toText(body.heartbeat?.monitorURL);
  if (monitorUrl) lines.push(`URL: ${monitorUrl}`);
  if (body.heartbeat?.time) lines.push(`Время: ${body.heartbeat.time}`);
  if (body.heartbeat?.ping !== undefined && body.heartbeat?.ping !== null) lines.push(`Ping: ${body.heartbeat.ping}ms`);
  return lines.join('\n').trim();
}

function formatLevelMessage(body) {
  const level = typeof body.type === 'string' ? body.type.toLowerCase() : 'info';
  const text = toText(body.text) || toText(body.msg) || 'Тестовое уведомление';
  return `${LEVEL_EMOJI[level] ?? 'ℹ️'} ${level.toUpperCase()}\n\n${text}`;
}

async function sendToWorkerChat(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return { ok: false, status: 0, error: 'not_configured' };
  const chatId = String(env.TELEGRAM_CHAT_ID);
  return callTelegram(env.TELEGRAM_BOT_TOKEN, 'sendMessage', messagePayload(chatId, text), TEXT_TIMEOUT_MS, chatId);
}

function messagePayload(chatId, text, parseMode) {
  return JSON.stringify({
    chat_id: chatId,
    text: text.slice(0, MAX_TEXT_LENGTH),
    disable_web_page_preview: true,
    ...(parseMode ? { parse_mode: parseMode } : {}),
  });
}

// One Telegram call. Returns only safe fields: never the token, the request URL or the message.
async function callTelegram(botToken, method, body, timeoutMs, chatId) {
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), timeoutMs);
  try {
    const response = await fetch(`${TELEGRAM_API}/bot${botToken}/${method}`, {
      method: 'POST',
      headers: typeof body === 'string' ? { 'Content-Type': 'application/json' } : undefined,
      body,
      signal: abortController.signal,
    });
    const answer = await response.json().catch(() => null);
    const ok = response.ok && answer?.ok === true;
    return { chatId, ok, status: response.status, ...(ok ? {} : { error_code: answer?.error_code ?? null }) };
  } catch (error) {
    return { chatId, ok: false, status: 0, error: error?.name === 'AbortError' ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

// 200 when every chat got the message, 502 otherwise. Excel macros do not read the answer.
function deliveryResponse(results) {
  const ok = results.every(result => result.ok);
  return jsonResponse({ ok, results }, ok ? 200 : 502);
}

function jsonResponse(data, status) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function normalizeChatIds(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',');
  const chatIds = list.map(chatId => String(chatId).trim()).filter(chatId => /^-?\d+$|^@\w+$/.test(chatId));
  return [...new Set(chatIds)].slice(0, MAX_CHATS);
}

function toText(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

// Excel macros escape quotes, backslashes and new lines, but not TAB and other control characters.
// Strict JSON first; on failure, escape raw control characters inside string literals only.
function parseLenientJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    const repaired = raw.replace(/"(?:\\.|[^"\\])*"/g, literal =>
      literal.replace(/[\u0000-\u001f]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
    );
    try {
      return JSON.parse(repaired);
    } catch {
      return null;
    }
  }
}

function getBoundary(contentType) {
  const match = contentType.match(/;\s*boundary=(?:"([^"]{1,70})"|([^;\s]{1,70}))/i);
  return match ? match[1] ?? match[2] : null;
}

// Hand-made parser on purpose: the Excel macros close the body with "--boundary---" and send the file part
// without Content-Type; request.formData() rejects such bodies. A delimiter counts only at the start of
// the body or right after CRLF, so the boundary text inside image bytes is not a split point.
function parseMultipart(buffer, boundary) {
  const delimiter = new TextEncoder().encode(`--${boundary}`);
  const positions = [];
  for (let index = indexOfBytes(buffer, delimiter, 0); index !== -1; index = indexOfBytes(buffer, delimiter, index + 1)) {
    const atLineStart = index === 0 || (buffer[index - 2] === 0x0d && buffer[index - 1] === 0x0a);
    const after = index + delimiter.length;
    const validEnd = (buffer[after] === 0x0d && buffer[after + 1] === 0x0a) || (buffer[after] === 0x2d && buffer[after + 1] === 0x2d);
    if (atLineStart && validEnd) positions.push(index);
  }

  const parts = [];
  for (let i = 0; i < positions.length - 1; i++) {
    const partStart = positions[i] + delimiter.length + 2; // skip CRLF after the delimiter
    const partEnd = positions[i + 1] - 2; // drop CRLF before the next delimiter
    const headerEnd = indexOfBytes(buffer, new Uint8Array([0x0d, 0x0a, 0x0d, 0x0a]), partStart);
    if (headerEnd === -1 || headerEnd > partEnd) continue;
    const headers = new TextDecoder().decode(buffer.subarray(partStart, headerEnd));
    const nameMatch = headers.match(/\bname="([^"]*)"/i);
    if (nameMatch) parts.push({ name: nameMatch[1], data: buffer.subarray(headerEnd + 4, partEnd) });
  }
  return parts;
}

function indexOfBytes(buffer, pattern, fromIndex) {
  const firstByte = pattern[0];
  for (let i = buffer.indexOf(firstByte, fromIndex); i !== -1 && i <= buffer.length - pattern.length; i = buffer.indexOf(firstByte, i + 1)) {
    let match = true;
    for (let j = 1; j < pattern.length; j++) {
      if (buffer[i + j] !== pattern[j]) {
        match = false;
        break;
      }
    }
    if (match) return i;
  }
  return -1;
}

// E-mail (Cloudflare Email Routing): plain-text part of a short alert letter.
function extractPlainText(rawEmail) {
  const partMatch = rawEmail.match(/Content-Type: text\/plain([\s\S]*?)\r?\n\r?\n([\s\S]*?)(?:\r?\n--|$)/i);
  if (!partMatch) return '';
  const partHeaders = partMatch[1];
  let text = partMatch[2].trim();
  const encoding = (partHeaders.match(/Content-Transfer-Encoding:\s*([\w-]+)/i)?.[1] || '7bit').toLowerCase();
  const charset = partHeaders.match(/charset="?([\w-]+)"?/i)?.[1] || 'utf-8';
  try {
    if (encoding === 'base64') text = decodeBytes(base64ToBytes(text.replace(/\s/g, '')), charset);
    else if (encoding === 'quoted-printable') text = decodeBytes(quotedPrintableToBytes(text), charset);
  } catch {
    // Keep the raw text if decoding fails.
  }
  return text
    .replace(/\[\w{8}-\w{4}-\w{4}-\w{4}-\w{12}\]/g, '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, MAX_TEXT_LENGTH);
}

function decodeEmailSubject(subject) {
  return subject.replace(/=\?([^?]+)\?([QB])\?([^?]*)\?=/gi, (match, charset, encoding, encoded) => {
    try {
      const bytes = encoding.toUpperCase() === 'B' ? base64ToBytes(encoded) : quotedPrintableToBytes(encoded.replace(/_/g, ' '));
      return decodeBytes(bytes, charset);
    } catch {
      return match;
    }
  });
}

function base64ToBytes(text) {
  return Uint8Array.from(atob(text), char => char.charCodeAt(0));
}

function quotedPrintableToBytes(text) {
  const binary = text.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (match, hex) => String.fromCharCode(parseInt(hex, 16)));
  return Uint8Array.from(binary, char => char.charCodeAt(0) & 0xff);
}

function decodeBytes(bytes, charset) {
  return new TextDecoder(charset).decode(bytes);
}
