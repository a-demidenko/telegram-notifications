import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';

const BOT_TOKEN = '123456:clientTokenSecret';
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x0d, 0x0a, 0x2d, 0x2d, 0x00, 0xff]);

// fetch is replaced per test; t.mock restores it afterwards.
function mockTelegram(t, answerFor = () => Response.json({ ok: true, result: {} })) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const call = { url: String(url), init };
    calls.push(call);
    return answerFor(call, calls.length);
  });
  return calls;
}

// The exact multipart body built by the Excel VBA macros: no part Content-Type, a Windows file path,
// and a malformed closing delimiter "--boundary---".
function vbaMultipart(fields) {
  const boundary = 'QWERTYUIOPASDFGH46374.9318287037';
  const encoder = new TextEncoder();
  let head = '';
  for (const [name, value] of Object.entries(fields)) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  }
  head += `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="C:\\Users\\user\\AppData\\Local\\Temp\\tmp.gif"\r\n\r\n`;
  const tail = encoder.encode(`\r\n--${boundary}---`);
  const headBytes = encoder.encode(head);
  const body = new Uint8Array(headBytes.length + GIF_BYTES.length + tail.length);
  body.set(headBytes, 0);
  body.set(GIF_BYTES, headBytes.length);
  body.set(tail, headBytes.length + GIF_BYTES.length);
  return new Request('https://worker.example/photo', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body,
  });
}

function vbaJson(body) {
  return new Request('https://worker.example/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body,
  });
}

test('VBA /photo: one chat, GIF bytes unchanged', async t => {
  const calls = mockTelegram(t);
  const response = await worker.fetch(vbaMultipart({ token: BOT_TOKEN, chat_ids: '111' }), {});
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`);
  const form = calls[0].init.body;
  assert.equal(form.get('chat_id'), '111');
  const photo = form.get('photo');
  assert.deepEqual(new Uint8Array(await photo.arrayBuffer()), GIF_BYTES);
});

test('VBA /photo: three chats in one field', async t => {
  const calls = mockTelegram(t);
  const response = await worker.fetch(vbaMultipart({ token: BOT_TOKEN, chat_ids: '111,222,333' }), {});
  assert.equal(response.status, 200);
  assert.deepEqual(calls.map(call => call.init.body.get('chat_id')).sort(), ['111', '222', '333']);
});

test('VBA text: chat_ids as an array, text with underscores and new lines', async t => {
  const calls = mockTelegram(t);
  const body = JSON.stringify({ token: BOT_TOKEN, chat_ids: ['111'], text: 'Ivan\nreport_2026_12.xlsx\nДобрый день' });
  const response = await worker.fetch(vbaJson(body), {});
  assert.equal(response.status, 200);
  assert.ok(calls.length >= 1);
  assert.equal(calls[0].url, `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.chat_id, '111');
  assert.equal(sent.text, 'Ivan\nreport_2026_12.xlsx\nДобрый день');
});

test('VBA text: chat_ids as a comma-separated string', async t => {
  const calls = mockTelegram(t);
  const body = JSON.stringify({ token: BOT_TOKEN, chat_ids: '111, 222', text: 'x' });
  await worker.fetch(vbaJson(body), {});
  assert.deepEqual(calls.map(call => JSON.parse(call.init.body).chat_id).sort(), ['111', '222']);
});

test('GET is rejected with 405', async t => {
  const calls = mockTelegram(t);
  const response = await worker.fetch(new Request('https://worker.example/'), {});
  assert.equal(response.status, 405);
  assert.equal(calls.length, 0);
});

// ---- Behaviour added on the improve/hardening branch ----

const workerEnv = { TELEGRAM_BOT_TOKEN: '999:workerTokenSecret', TELEGRAM_CHAT_ID: '-100500', NOTIFY_SECRET: 's3cret' };

function postJson(body, headers = {}) {
  return new Request('https://worker.example/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('text goes as plain text unless parse_mode is requested', async t => {
  const calls = mockTelegram(t);
  await worker.fetch(postJson({ token: BOT_TOKEN, chat_ids: ['1'], text: 'a_b' }), {});
  assert.equal(JSON.parse(calls[0].init.body).parse_mode, undefined);
  await worker.fetch(postJson({ token: BOT_TOKEN, chat_ids: ['1'], text: '*a*', parse_mode: 'Markdown' }), {});
  assert.equal(JSON.parse(calls[1].init.body).parse_mode, 'Markdown');
  await worker.fetch(postJson({ token: BOT_TOKEN, chat_ids: ['1'], text: 'x', parse_mode: 'evil' }), {});
  assert.equal(JSON.parse(calls[2].init.body).parse_mode, undefined);
});

test('raw TAB from the Excel macro is accepted', async t => {
  const calls = mockTelegram(t);
  const raw = `{"token":"${BOT_TOKEN}","chat_ids":["1"],"text":"col1\tcol2\\nnext"}`;
  const response = await worker.fetch(postJson(raw), {});
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(calls[0].init.body).text, 'col1\tcol2\nnext');
});

test('broken JSON is 400 and no internals leak', async t => {
  mockTelegram(t);
  const response = await worker.fetch(postJson(`{"token":"${BOT_TOKEN}", oops`), {});
  assert.equal(response.status, 400);
  assert.ok(!(await response.text()).includes(BOT_TOKEN));
});

test('Telegram refusal is reported as 502; other chats still get the message', async t => {
  const calls = mockTelegram(t, call => {
    const chatId = JSON.parse(call.init.body).chat_id;
    if (chatId === '2') return Response.json({ ok: false, error_code: 400, description: 'Bad Request' }, { status: 400 });
    if (chatId === '3') throw new TypeError('network down');
    return Response.json({ ok: true, result: {} });
  });
  const response = await worker.fetch(postJson({ token: BOT_TOKEN, chat_ids: ['1', '2', '3'], text: 'x' }), {});
  assert.equal(response.status, 502);
  assert.equal(calls.length, 3);
  const answer = await response.json();
  assert.deepEqual(answer.results.map(result => [result.chatId, result.ok]), [['1', true], ['2', false], ['3', false]]);
  assert.equal(answer.results[1].error_code, 400);
  assert.equal(answer.results[2].error, 'network');
  assert.ok(!JSON.stringify(answer).includes(BOT_TOKEN));
});

test('half of the caller credentials is 400, not a message from the Worker bot', async t => {
  const calls = mockTelegram(t);
  const response = await worker.fetch(postJson({ token: BOT_TOKEN, text: 'x' }), workerEnv);
  assert.equal(response.status, 400);
  assert.equal(calls.length, 0);
});

test('Worker bot branches need NOTIFY_SECRET', async t => {
  const calls = mockTelegram(t);
  assert.equal((await worker.fetch(postJson({ type: 'warning', text: 'x' }), workerEnv)).status, 403);
  assert.equal((await worker.fetch(postJson({ type: 'warning', text: 'x' }, { 'X-Notify-Secret': 's3cret' }), {})).status, 403);
  assert.equal(calls.length, 0);

  const response = await worker.fetch(postJson({ type: 'warning', text: 'disk 90%' }, { 'X-Notify-Secret': 's3cret' }), workerEnv);
  assert.equal(response.status, 200);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.chat_id, '-100500');
  assert.equal(sent.text, '⚠️ WARNING\n\ndisk 90%');
});

test('Uptime Kuma webhook with the secret', async t => {
  const calls = mockTelegram(t);
  const kuma = { monitor: { name: 'site_1', url: 'https://example.com' }, heartbeat: { status: 0, time: '2026-12-18 10:00', ping: 120 }, msg: 'timeout' };
  const response = await worker.fetch(postJson(kuma, { 'X-Notify-Secret': 's3cret' }), workerEnv);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(calls[0].init.body).text, '❌ site_1\n\ntimeout\n\nURL: https://example.com\nВремя: 2026-12-18 10:00\nPing: 120ms');
});

test('unknown path is 404', async t => {
  const calls = mockTelegram(t);
  assert.equal((await worker.fetch(postJson({ token: BOT_TOKEN, chat_ids: ['1'], text: 'x' }).clone(), {})).status, 200);
  const response = await worker.fetch(new Request('https://worker.example/other', { method: 'POST', body: '{}' }), {});
  assert.equal(response.status, 404);
  assert.equal(calls.length, 1);
});

test('boundary text inside the image bytes does not split the file', async t => {
  const calls = mockTelegram(t);
  const boundary = 'BOUNDARY123';
  const encoder = new TextEncoder();
  const image = encoder.encode(`GIF89a--${boundary}-inside`);
  const head = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="token"\r\n\r\n${BOT_TOKEN}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="chat_ids"\r\n\r\n1\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="a.gif"\r\n\r\n`
  );
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array([...head, ...image, ...tail]);
  const request = new Request('https://worker.example/photo', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary="${boundary}"; charset=utf-8` },
    body,
  });
  assert.equal((await worker.fetch(request, {})).status, 200);
  assert.deepEqual(new Uint8Array(await calls[0].init.body.get('photo').arrayBuffer()), image);
});

test('oversized upload is 413 before any Telegram call', async t => {
  const calls = mockTelegram(t);
  const request = new Request('https://worker.example/photo', {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=X', 'Content-Length': String(20 * 1024 * 1024) },
    body: 'x',
  });
  assert.equal((await worker.fetch(request, {})).status, 413);
  assert.equal(calls.length, 0);
});

test('e-mail: quoted-printable UTF-8 subject and body, plain text', async t => {
  const calls = mockTelegram(t);
  const raw =
    'Subject: =?UTF-8?Q?=D0=A2=D0=B5=D1=81=D1=82_error?=\r\n' +
    'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n' +
    '=D0=9F=D1=80=D0=B8=D0=B2=D0=B5=D1=82\r\n';
  const message = {
    headers: new Headers({ subject: '=?UTF-8?Q?=D0=A2=D0=B5=D1=81=D1=82_error?=' }),
    raw: new Response(raw).body,
  };
  await worker.email(message, workerEnv);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.text, '❌ ERROR: Тест error\n\nПривет');
  assert.equal(sent.parse_mode, undefined);
});

// ---- Second review round ----

test('JSON over the limit without Content-Length is 413', async t => {
  const calls = mockTelegram(t);
  const bigText = 'x'.repeat(70 * 1024);
  const stream = new Response(JSON.stringify({ token: BOT_TOKEN, chat_ids: ['1'], text: bigText })).body;
  const request = new Request('https://worker.example/', { method: 'POST', body: stream, duplex: 'half' });
  assert.equal((await worker.fetch(request, {})).status, 413);
  assert.equal(calls.length, 0);
});

test('too many or invalid chat ids and a malformed token are 400', async t => {
  const calls = mockTelegram(t);
  const elevenChats = Array.from({ length: 11 }, (_, i) => String(i + 1));
  assert.equal((await worker.fetch(postJson({ token: BOT_TOKEN, chat_ids: elevenChats, text: 'x' }), {})).status, 400);
  assert.equal((await worker.fetch(postJson({ token: BOT_TOKEN, chat_ids: ['1', 'abc'], text: 'x' }), {})).status, 400);
  assert.equal((await worker.fetch(postJson({ token: '1:a/../x?y', chat_ids: ['1'], text: 'x' }), {})).status, 400);
  assert.equal(calls.length, 0);
});

test('"--boundary--" followed by other bytes inside the image is not a closing delimiter', async t => {
  const calls = mockTelegram(t);
  const boundary = 'XYZ';
  const encoder = new TextEncoder();
  const image = encoder.encode(`GIF89a\r\n--${boundary}--other`);
  const head = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="token"\r\n\r\n${BOT_TOKEN}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="chat_ids"\r\n\r\n1\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="a.gif"\r\n\r\n`
  );
  const tail = encoder.encode(`\r\n--${boundary}---`);
  const request = new Request('https://worker.example/photo', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body: new Uint8Array([...head, ...image, ...tail]),
  });
  assert.equal((await worker.fetch(request, {})).status, 200);
  assert.deepEqual(new Uint8Array(await calls[0].init.body.get('photo').arrayBuffer()), image);
});

test('a timeout while reading the Telegram answer is reported as timeout', async t => {
  mockTelegram(t, () => new Response(new ReadableStream({
    start(controller) {
      controller.error(new DOMException('aborted', 'AbortError'));
    },
  })));
  const response = await worker.fetch(postJson({ token: BOT_TOKEN, chat_ids: ['1'], text: 'x' }), {});
  assert.equal(response.status, 502);
  assert.equal((await response.json()).results[0].error, 'timeout');
});

test('long text is cut by code points, emoji stay whole', async t => {
  const calls = mockTelegram(t);
  const text = 'a'.repeat(4095) + '😀😀';
  await worker.fetch(postJson({ token: BOT_TOKEN, chat_ids: ['1'], text }), {});
  const sent = JSON.parse(calls[0].init.body).text;
  assert.equal(Array.from(sent).length, 4096);
  assert.ok(sent.endsWith('😀'));
});

function emailMessage(raw) {
  return { headers: new Headers({ subject: 'error on gw' }), raw: new Response(raw).body };
}

test('e-mail without Content-Type: the body is plain text', async t => {
  const calls = mockTelegram(t);
  await worker.email(emailMessage('Subject: error on gw\r\nFrom: gw@example.com\r\n\r\ninterface down\r\n'), workerEnv);
  assert.equal(JSON.parse(calls[0].init.body).text, '❌ ERROR: error on gw\n\ninterface down');
});

test('e-mail multipart: Content-Transfer-Encoding before Content-Type', async t => {
  const calls = mockTelegram(t);
  const raw =
    'Subject: error on gw\r\nContent-Type: multipart/alternative; boundary="b1"\r\n\r\n' +
    '--b1\r\nContent-Transfer-Encoding: base64\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n' +
    btoa(String.fromCharCode(...new TextEncoder().encode('Привет'))) + '\r\n' +
    '--b1\r\nContent-Type: text/html\r\n\r\n<p>html</p>\r\n--b1--\r\n';
  await worker.email(emailMessage(raw), workerEnv);
  assert.equal(JSON.parse(calls[0].init.body).text, '❌ ERROR: error on gw\n\nПривет');
});
