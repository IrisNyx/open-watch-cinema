import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../../src/storage/database.mjs';
import { setCompanionSettings } from '../../src/companion/settings.mjs';
import { createCompanionService } from '../../src/companion/service.mjs';

test('companion uses browser-captured frames for online films without remote ffmpeg work', async () => {
  const db = openDatabase(':memory:');
  const gatewayCalls = [];
  const clipCalls = [];
  const frameCalls = [];
  const item = {
    id: 'a'.repeat(24), title: '夸克测试片',
    remote: { provider: 'quark', fid: 'f'.repeat(32) }
  };
  let active = {
    id: 'room-remote', mediaId: item.id, mediaTitle: item.title, status: 'active',
    playbackState: 'playing', lastPositionMs: 61000, seekVersion: 0
  };
  const fakeRuntime = {
    roomId: active.id, mediaId: item.id, item, profileId: 'ai-1',
    scopeKey: item.id, sessionId: 'wang-cinema-film-' + item.id,
    introText: '', introSent: false, handledViewerMessageId: 0,
    anchorPlayheadMs: 0, lastSeekVersion: 0, busy: false,
    lastTurnAt: null, lastReason: '', lastError: '', lastVideo: null,
    registry: {
      definitions: [],
      async call(name) {
        assert.equal(name, 'open_watch_cinema_tick');
        return { mcpContent: [{ type: 'text', text: '播放位置 2:02 · 播放中\n房间暂未准备分镜。' }] };
      }
    },
    cinema: {
      async cinemaRequest(path) {
        if (path === '/api/ai/notebook?format=text') return { text: '' };
        if (path === '/api/ai/messages') return { message: { content: 'ok' } };
        throw new Error('unexpected path ' + path);
      }
    }
  };
  const service = createCompanionService({
    db,
    getActiveRoom: () => active,
    getRoom: () => active,
    getItem: () => item,
    getMediaItems: () => [item],
    getProfileId: () => 'ai-1',
    getOpeningMessage: () => null,
    getCapturedFrames: () => [{
      mediaTimeMs: 121000,
      data: Buffer.from('browser-jpeg').toString('base64'),
      mimeType: 'image/jpeg'
    }],
    baseUrl: () => 'http://127.0.0.1:4182',
    createRuntimeImpl: async () => fakeRuntime,
    extractClipImpl: async (args) => {
      clipCalls.push(args);
      return Buffer.from('remote-mp4');
    },
    extractFramesImpl: async (args) => {
      frameCalls.push(args);
      return [{ atMs: args.timesMs[0], buffer: Buffer.from('remote-jpeg'), mimeType: 'image/jpeg' }];
    },
    gatewayChatImpl: async (input) => {
      gatewayCalls.push(input);
      return { message: { content: '看到这一段了。' }, text: '看到这一段了。' };
    }
  });
  setCompanionSettings(db, {
    enabled: true, gatewayToken: 'tok', gatewayUrl: 'http://127.0.0.1:8080',
    intervalSeconds: 60, videoEnabled: true, videoSeconds: 30, includeStoryboards: true, enableTools: false
  });

  await service.pollOnce();
  active = { ...active, lastPositionMs: 122000 };
  await service.pollOnce();

  assert.equal(clipCalls.length, 0);
  assert.equal(frameCalls.length, 0);
  assert.equal(gatewayCalls.length, 1);
  const parts = gatewayCalls[0].messages[0].content;
  assert.ok(parts.some((part) => part.type === 'text' && part.text.includes('本轮画面截图')));
  assert.ok(parts.some((part) => part.type === 'image_url' && part.image_url.url === 'data:image/jpeg;base64,' + Buffer.from('browser-jpeg').toString('base64')));
  assert.ok(!parts.some((part) => part.type === 'text' && part.text.includes('本轮视频片段')));
  assert.ok(!JSON.stringify(gatewayCalls[0].messages).includes('__puus'));
  db.close();
});
