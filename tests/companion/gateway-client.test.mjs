import assert from 'node:assert/strict';
import test from 'node:test';
import { gatewayChat, cinemaWriteback, toOpenAITools, mediaContentPart, videoContentPart } from '../../src/companion/gateway-client.mjs';

test('toOpenAITools maps cinema tool definitions and filters allowlist', () => {
  const tools = toOpenAITools([
    { name: 'cinema_notebook', description: 'nb', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } },
    { name: 'open_watch_cinema_tick', description: 'tick', inputSchema: { type: 'object' } }
  ], ['cinema_notebook', 'cinema_inspect_frame']);
  assert.equal(tools.length, 1);
  assert.deepEqual(tools[0], {
    type: 'function',
    function: { name: 'cinema_notebook', description: 'nb', parameters: { type: 'object', properties: { action: { type: 'string' } } } }
  });
});

test('gatewayChat posts OpenAI-compatible request with session header and tools', async () => {
  let captured;
  const fetchImpl = async (url, options) => {
    captured = { url: String(url), options, body: JSON.parse(options.body) };
    return {
      ok: true, status: 200,
      async text() {
        return JSON.stringify({ choices: [{ message: { role: 'assistant', content: '你好', tool_calls: [] }, finish_reason: 'stop' }] });
      }
    };
  };
  const reply = await gatewayChat({
    baseUrl: 'http://127.0.0.1:8080', token: 'secret', sessionId: 'wang-cinema-film-abc',
    messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 't' } }],
    fetchImpl
  });
  assert.equal(captured.url, 'http://127.0.0.1:8080/v1/chat/completions');
  assert.equal(captured.options.headers.authorization, 'Bearer secret');
  assert.equal(captured.options.headers['x-session-id'], 'wang-cinema-film-abc');
  assert.equal(captured.body.stream, false);
  assert.equal(captured.body.tools.length, 1);
  assert.equal(reply.text, '你好');
});

test('gatewayChat surfaces upstream errors and base URL with /v1', async () => {
  let urlSeen = '';
  await assert.rejects(() => gatewayChat({
    baseUrl: 'http://127.0.0.1:8080/v1', token: 't', messages: [{ role: 'user', content: 'x' }],
    fetchImpl: async (url) => { urlSeen = String(url); return { ok: false, status: 502, async text() { return 'bad'; } }; }
  }), /HTTP 502/);
  assert.equal(urlSeen, 'http://127.0.0.1:8080/v1/chat/completions');
});

test('cinemaWriteback posts room-scoped receipt to gateway main-session endpoint', async () => {
  let captured;
  const fetchImpl = async (url, options) => {
    captured = { url: String(url), options, body: JSON.parse(options.body) };
    return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, session: 'wang', duplicate: false }); } };
  };
  const result = await cinemaWriteback({
    baseUrl: 'http://127.0.0.1:8080', token: 'secret', sessionId: 'wang-cinema-film-abc',
    roomId: 'room-1', content: '【观影回执】\n电影：测试片', fetchImpl
  });
  assert.equal(captured.url, 'http://127.0.0.1:8080/api/cinema/writeback');
  assert.equal(captured.options.headers.authorization, 'Bearer secret');
  assert.equal(captured.options.headers['x-session-id'], 'wang-cinema-film-abc');
  assert.deepEqual(captured.body, { roomId: 'room-1', content: '【观影回执】\n电影：测试片' });
  assert.equal(result.session, 'wang');

  await assert.rejects(() => cinemaWriteback({
    baseUrl: 'http://127.0.0.1:8080/v1', token: 't', roomId: 'room-1', content: 'x',
    fetchImpl: async (url) => { assert.equal(String(url), 'http://127.0.0.1:8080/api/cinema/writeback'); return { ok: false, status: 403, async text() { return 'forbidden'; } }; }
  }), /HTTP 403/);
});

test('media and video content parts use data URLs', () => {
  assert.deepEqual(mediaContentPart({ type: 'image', data: 'QUJD', mimeType: 'image/jpeg' }),
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } });
  assert.equal(mediaContentPart({ type: 'text', text: 'x' }), null);
  assert.deepEqual(videoContentPart('REVG'), { type: 'image_url', image_url: { url: 'data:video/mp4;base64,REVG' } });
});
