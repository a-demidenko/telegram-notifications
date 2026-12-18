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
