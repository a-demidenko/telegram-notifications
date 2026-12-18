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
const MAX_PARTS = 20;
const MAX_PART_HEADER_BYTES = 4096;
const BOT_TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]+$/;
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
  const body = await readBodyLimited(request, MAX_MULTIPART_BYTES);
  if (!body) return jsonResponse({ ok: false, error: 'too_large' }, 413);

  const fields = {};
  let photoBytes = null;
  for (const part of parseMultipart(body, boundary)) {
    if (part.name === 'photo') photoBytes = part.data;
    else fields[part.name] = new TextDecoder().decode(part.data);
  }
  if (!fields.token || !fields.chat_ids || !photoBytes?.length) {
    return new Response('Missing token, chat_ids or photo', { status: 400 });
  }
  const chatIds = normalizeChatIds(fields.chat_ids);
  if (!chatIds) return jsonResponse({ ok: false, error: 'invalid_chat_ids' }, 400);
  if (!BOT_TOKEN_PATTERN.test(fields.token)) return jsonResponse({ ok: false, error: 'invalid_token' }, 400);
  if (photoBytes.length > MAX_PHOTO_BYTES) return jsonResponse({ ok: false, error: 'too_large' }, 413);

  const photoBlob = new Blob([photoBytes], { type: 'image/gif' });
  const caption = truncate(fields.caption || '', MAX_CAPTION_LENGTH);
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
  const rawBody = await readBodyLimited(request, MAX_JSON_BYTES);
  if (!rawBody) return jsonResponse({ ok: false, error: 'too_large' }, 413);
  const body = parseLenientJson(new TextDecoder().decode(rawBody));
  if (!body || typeof body !== 'object') return jsonResponse({ ok: false, error: 'invalid_json' }, 400);

  // Caller's own bot: token + chat_ids. Both are required; half of them is an error, not a fallback.
  if (body.token !== undefined || body.chat_ids !== undefined) {
    const chatIds = normalizeChatIds(body.chat_ids);
    if (typeof body.token !== 'string' || !BOT_TOKEN_PATTERN.test(body.token)) {
      return jsonResponse({ ok: false, error: 'invalid_token' }, 400);
    }
    if (!chatIds) return jsonResponse({ ok: false, error: 'invalid_chat_ids' }, 400);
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
  if (!BOT_TOKEN_PATTERN.test(env.TELEGRAM_BOT_TOKEN || '') || !env.TELEGRAM_CHAT_ID) {
    return { ok: false, status: 0, error: 'not_configured' };
  }
  const chatId = String(env.TELEGRAM_CHAT_ID);
  return callTelegram(env.TELEGRAM_BOT_TOKEN, 'sendMessage', messagePayload(chatId, text), TEXT_TIMEOUT_MS, chatId);
}

function messagePayload(chatId, text, parseMode) {
  return JSON.stringify({
    chat_id: chatId,
    // With parse_mode Telegram counts length after parsing, so marked-up text is sent as is.
    text: parseMode ? text : truncate(text, MAX_TEXT_LENGTH),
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
    let answer = null;
    try {
      answer = await response.json();
    } catch (error) {
      if (error?.name !== 'SyntaxError') throw error; // timeout or broken connection while reading
    }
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

// One id, a comma-separated string or an array. Null when empty, too many or not a chat id.
function normalizeChatIds(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',');
  const chatIds = [...new Set(list.map(chatId => String(chatId).trim()))];
  const valid = chatIds.length > 0 && chatIds.length <= MAX_CHATS && chatIds.every(chatId => /^-?\d+$|^@\w{5,}$/.test(chatId));
  return valid ? chatIds : null;
}

// Cuts by code points, so emoji and other surrogate pairs stay whole.
function truncate(text, maxLength) {
  const codePoints = Array.from(text);
  return codePoints.length > maxLength ? codePoints.slice(0, maxLength).join('') : text;
}

// Reads the body as a stream and stops once it is over the limit. Null means "too large".
async function readBodyLimited(request, maxBytes) {
  if (Number(request.headers.get('content-length') || 0) > maxBytes) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.length;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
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
  const headerSeparator = new Uint8Array([0x0d, 0x0a, 0x0d, 0x0a]);
  const positions = [];
  for (let index = indexOfBytes(buffer, delimiter, 0); index !== -1; index = indexOfBytes(buffer, delimiter, index + 1)) {
    if (index !== 0 && !(buffer[index - 2] === 0x0d && buffer[index - 1] === 0x0a)) continue;
    const after = index + delimiter.length;
    if (buffer[after] === 0x0d && buffer[after + 1] === 0x0a) {
      positions.push(index);
      if (positions.length > MAX_PARTS) return [];
      continue;
    }
    // Closing delimiter: "--" (standard) or "---" (Excel macros), then CRLF or the end of the body.
    if (buffer[after] === 0x2d && buffer[after + 1] === 0x2d) {
      let closingEnd = after + 2;
      if (buffer[closingEnd] === 0x2d) closingEnd += 1;
      if (closingEnd >= buffer.length || (buffer[closingEnd] === 0x0d && buffer[closingEnd + 1] === 0x0a)) {
        positions.push(index);
        break;
      }
    }
  }

  const parts = [];
  for (let i = 0; i < positions.length - 1; i++) {
    const partStart = positions[i] + delimiter.length + 2; // skip CRLF after the delimiter
    const partEnd = positions[i + 1] - 2; // drop CRLF before the next delimiter
    const searchEnd = Math.min(partEnd, partStart + MAX_PART_HEADER_BYTES);
    const headerEnd = indexOfBytes(buffer.subarray(0, searchEnd), headerSeparator, partStart);
    if (headerEnd === -1) continue;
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

// E-mail (Cloudflare Email Routing): the plain-text body of a short alert letter.
// Works for a single-part letter and for the first text/plain part of a multipart one.
function extractPlainText(rawEmail) {
  const [topHeaders, topBody] = splitHeaders(rawEmail);
  let partHeaders = topHeaders;
  let partBody = topBody;
  const boundary = /content-type:\s*multipart\//i.test(topHeaders) ? getBoundary(headerValue(topHeaders, 'content-type')) : null;
  if (boundary) {
    const textPart = topBody
      .split(`--${boundary}`)
      .map(splitHeaders)
      .find(([headers]) => /content-type:\s*text\/plain/i.test(headers));
    if (!textPart) return '';
    [partHeaders, partBody] = textPart;
  } else if (!/content-type:\s*text\/plain/i.test(topHeaders) && /content-type:/i.test(topHeaders)) {
    return '';
  }
  const encoding = (headerValue(partHeaders, 'content-transfer-encoding') || '7bit').toLowerCase();
  const charset = headerValue(partHeaders, 'content-type').match(/charset="?([\w-]+)"?/i)?.[1] || 'utf-8';
  let text = partBody.trim();
  try {
    if (encoding === 'base64') text = decodeBytes(base64ToBytes(text.replace(/\s/g, '')), charset);
    else if (encoding === 'quoted-printable') text = decodeBytes(quotedPrintableToBytes(text), charset);
  } catch {
    // Keep the raw text if decoding fails.
  }
  return truncate(text.replace(/\[\w{8}-\w{4}-\w{4}-\w{4}-\w{12}\]/g, '').replace(/\r\n/g, '\n').trim(), MAX_TEXT_LENGTH);
}

// "headers CRLF CRLF body" -> [headers, body]; headers are unfolded.
function splitHeaders(text) {
  const separator = text.search(/\r?\n\r?\n/);
  if (separator === -1) return [text.replace(/\r?\n[ \t]+/g, ' '), ''];
  const bodyStart = text.slice(separator).match(/^\r?\n\r?\n/)[0].length + separator;
  return [text.slice(0, separator).replace(/\r?\n[ \t]+/g, ' '), text.slice(bodyStart)];
}

function headerValue(headers, name) {
  return headers.match(new RegExp(`^${name}:\\s*(.*)$`, 'im'))?.[1]?.trim() ?? '';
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
