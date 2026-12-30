import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../../src/storage/database.mjs';
import { setCompanionSettings } from '../../src/companion/settings.mjs';
import { createCompanionService } from '../../src/companion/service.mjs';

test('captions generated for turn N are injected as text in turn N+1', async () => {
  const db = openDatabase(':memory:');
  const gatewayCalls = [];
  const item = { id: 'film-1', title: '第1集', collection: '某剧 第一季', absolutePath: '' };
  let active = {
    id: 'room-1', mediaId: 'film-1', mediaTitle: '第1集', status: 'active',
    playbackState: 'playing', lastPositionMs: 61000, seekVersion: 0
  };
  let tickCount = 0;
  const fakeRuntime = {
    roomId: 'room-1', mediaId: 'film-1', item, profileId: 'ai-1',
    scopeKey: 'season:某剧 第一季', sessionId: 'wang-cinema-season-caption',
    introText: '', introSent: false, handledViewerMessageId: 0,
    anchorPlayheadMs: 0, lastSeekVersion: 0, busy: false,
    lastTurnAt: null, lastReason: '', lastError: '', lastVideo: null,
    pendingCaptions: [], captionJobs: [], captionInFlight: 0, captionSeen: new Set(),
    registry: {
      definitions: [],
      async call(name) {
        if (name !== 'open_watch_cinema_tick') throw new Error('unexpected ' + name);
        tickCount += 1;
        return { mcpContent: [
          { type: 'text', text: `播放位置 ${tickCount}:00 · 播放中\n${tickCount}:00–${tickCount}:10` },
          { type: 'image', data: tickCount === 1 ? 'QUJD' : 'REVG', mimeType: 'image/jpeg' }
        ] };
      }
    },
    cinema: {
      async cinemaRequest(path, options = {}) {
        if (path === '/api/ai/notebook?format=text') return { text: '' };
        if (path === '/api/ai/messages') return { message: JSON.parse(options.body) };
        return {};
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
    baseUrl: () => 'http://127.0.0.1:4182',
    createRuntimeImpl: async () => fakeRuntime,
    extractClipImpl: async () => { throw new Error('video disabled in this test'); },
    captionImageImpl: async ({ imageData }) => imageData === 'QUJD' ? '画面里甲在微笑。' : '画面里甲转身。',
    gatewayChatImpl: async (input) => {
      gatewayCalls.push(input);
      return { message: { content: '嗯。' }, text: '嗯。' };
    }
  });
  setCompanionSettings(db, {
    enabled: true, gatewayToken: 'tok', gatewayUrl: 'http://127.0.0.1:8080',
    intervalSeconds: 60, videoEnabled: false, enableTools: false,
    captionEnabled: true, minimaxApiKey: 'mm-key'
  });

  await service.pollOnce();                       // 建 runtime，锚点 61s
  active = { ...active, lastPositionMs: 122000 }; // 第 1 轮：拿到图 QUJD，后台写描述
  await service.pollOnce();
  assert.equal(gatewayCalls.length, 1);
  assert.ok(!JSON.stringify(gatewayCalls[0].messages).includes('此前画面的文字记录'));
  await new Promise((resolve) => setTimeout(resolve, 10)); // 等后台描述完成

  active = { ...active, lastPositionMs: 183000 }; // 第 2 轮：带上上一轮的文字记录
  await service.pollOnce();
  assert.equal(gatewayCalls.length, 2);
  const textParts = gatewayCalls[1].messages[0].content
    .filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  assert.match(textParts, /此前画面的文字记录/);
  assert.match(textParts, /画面里甲在微笑。/);
  assert.ok(gatewayCalls[1].messages[0].content.some((part) => part.type === 'image_url'
    && part.image_url.url === 'data:image/jpeg;base64,REVG'));
  db.close();
});
