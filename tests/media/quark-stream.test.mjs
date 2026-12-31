import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { proxyQuarkStream, probeQuarkStream } from '../../src/media/quark-stream.mjs';

const SOURCE = {
  streamUrl: 'https://video-play-m4-zb.drive.quark.cn/path/video.mp4?auth_key=1',
  cookie: '__puus=secret-cookie',
  title: 'Demo'
};

test('proxyQuarkStream forwards Range and upstream auth headers', async t => {
  let upstreamRequest = null;
  const fetchImpl = async (url, init) => {
    upstreamRequest = { url, init };
    return new Response(Buffer.from('2345'), {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-length': '4',
        'content-range': 'bytes 2-5/10',
        'accept-ranges': 'bytes'
      }
    });
  };
  const server = http.createServer((request, response) => {
    void proxyQuarkStream(request, response, SOURCE, { fetchImpl });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}/stream`, { headers: { Range: 'bytes=2-5' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(response.headers.get('content-type'), 'video/mp4');
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.equal(await response.text(), '2345');
  assert.equal(upstreamRequest.url, SOURCE.streamUrl);
  assert.equal(upstreamRequest.init.headers.Cookie, SOURCE.cookie);
  assert.equal(upstreamRequest.init.headers.Range, 'bytes=2-5');
  assert.equal(upstreamRequest.init.redirect, 'follow');
});

test('proxyQuarkStream reports expired upstream URLs clearly', async t => {
  const fetchImpl = async () => new Response(null, { status: 412 });
  const server = http.createServer((request, response) => {
    void proxyQuarkStream(request, response, SOURCE, { fetchImpl });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}/stream`, { headers: { Range: 'bytes=0-' } });
  assert.equal(response.status, 410);
  assert.match(await response.text(), /重新同步/);
});

test('probeQuarkStream checks HEAD availability and reads total size', async () => {
  let seen = null;
  const size = await probeQuarkStream(SOURCE, {
    fetchImpl: async (url, init) => {
      seen = init;
      return new Response(null, { status: 200, headers: { 'content-length': '6672879557', 'content-type': 'video/mp4' } });
    }
  });
  assert.equal(size.size, 6672879557);
  assert.equal(seen.method, 'HEAD');
  assert.equal(seen.headers.Cookie, SOURCE.cookie);
  await assert.rejects(() => probeQuarkStream(SOURCE, {
    fetchImpl: async () => new Response(null, { status: 412 })
  }), /HTTP 412/);
});
