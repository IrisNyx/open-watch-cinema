import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase, openSession, addSessionMessage } from '../../src/storage/database.mjs';
import { setCompanionSettings } from '../../src/companion/settings.mjs';
import { createCompanionService } from '../../src/companion/service.mjs';

function makeFixture({ gatewayReply, item = { id: 'film-x', title: '测试片' } }) {
  const db = openDatabase(':memory:');
  const posted = [];
  const toolPosted = [];
  let active = {
    id: 'room-x', mediaId: item.id, mediaTitle: item.title, status: 'active',
    playbackState: 'playing', lastPositionMs: 1000, seekVersion: 0
  };
  let livePlayhead = 1000;
  const fakeRuntime = {
    roomId: 'room-x', mediaId: item.id, item, profileId: 'ai-1',
    scopeKey: item.id, sessionId: 'wang-cinema-film-' + item.id,
    introText: '', introSent: false, handledViewerMessageId: 0,
    anchorPlayheadMs: 0, lastSeekVersion: 0, busy: false,
    lastTurnAt: null, lastReason: '', lastError: '', lastVideo: null,
    lastPostedContent: '', lastPostedAtMs: 0,
    registry: {
      definitions: [{ name: 'cinema_post_message', description: '发言', inputSchema: { type: 'object' } }],
      async call(name, args) {
        if (name === 'open_watch_cinema_tick') {
          return { mcpContent: [{ type: 'text', text: '播放位置 1:01 · 播放中' }] };
        }
        if (name === 'cinema_post_message') {
          toolPosted.push(args.content);
          return { mcpContent: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
        }
        throw new Error('unexpected tool ' + name);
      }
    },
    cinema: {
      async cinemaRequest(path, options = {}) {
        if (path === '/api/ai/notebook?format=text') return { text: '' };
        if (path === '/api/ai/messages') {
          posted.push(JSON.parse(options.body));
          return { message: { content: 'ok' } };
        }
        throw new Error('unexpected path ' + path);
      }
    }
  };
  const service = createCompanionService({
    db,
    getActiveRoom: () => active,
    getRoom: () => (active ? { ...active, lastPositionMs: livePlayhead } : null),
    getItem: () => item,
    getMediaItems: () => [item],
    getProfileId: () => 'ai-1',
    getOpeningMessage: () => null,
    baseUrl: () => 'http://127.0.0.1:4182',
    createRuntimeImpl: async () => fakeRuntime,
    gatewayChatImpl: async (input) => {
      if (gatewayReply) return gatewayReply(input);
      return { message: { content: '看到这里了。' }, text: '看到这里了。' };
    }
  });
  setCompanionSettings(db, {
    enabled: true, gatewayToken: 'tok', gatewayUrl: 'http://127.0.0.1:8080',
    intervalSeconds: 60, videoEnabled: false, includeStoryboards: false, enableTools: true,
    captionEnabled: false
  });
  return {
    db, service, posted, toolPosted, fakeRuntime,
    setActive(patch) { active = active ? { ...active, ...patch } : null; },
    setLivePlayhead(ms) { livePlayhead = ms; }
  };
}

test('tool-posted message echoed as final reply is not posted twice', async () => {
  let round = 0;
  const fixture = makeFixture({
    gatewayReply: () => {
      round += 1;
      if (round === 1) {
        return {
          message: { content: null, tool_calls: [{ id: 'tc-post', type: 'function', function: { name: 'cinema_post_message', arguments: '{"content":"第二杀到手。"}' } }] },
          text: ''
        };
      }
      return { message: { content: '第二杀到手。' }, text: '第二杀到手。' };
    }
  });
  await fixture.service.pollOnce();
  fixture.setActive({ lastPositionMs: 61000 });
  await fixture.service.pollOnce();
  assert.deepEqual(fixture.toolPosted, ['第二杀到手。']);
  assert.equal(fixture.posted.length, 0);
  fixture.db.close();
});

test('silence marker is suppressed and identical consecutive replies are deduplicated', async () => {
  let reply = '[安静陪看]';
  const fixture = makeFixture({
    gatewayReply: () => ({ message: { content: reply }, text: reply })
  });
  await fixture.service.pollOnce();
  fixture.setActive({ lastPositionMs: 61000 });
  await fixture.service.pollOnce();
  assert.equal(fixture.posted.length, 0);
  assert.equal(fixture.fakeRuntime.lastReason, 'interval');

  reply = '这段有点意思。';
  fixture.setActive({ lastPositionMs: 122000 });
  await fixture.service.pollOnce();
  assert.equal(fixture.posted.length, 1);

  // 连续两轮相同内容只发一次。
  fixture.setActive({ lastPositionMs: 183000 });
  await fixture.service.pollOnce();
  assert.equal(fixture.posted.length, 1);
  fixture.db.close();
});

test('next interval anchor uses live room playhead after slow model reply', async () => {
  let calls = 0;
  let fixture;
  fixture = makeFixture({
    gatewayReply: () => {
      calls += 1;
      fixture.setLivePlayhead(125000);
      return { message: { content: '嗯。' }, text: '嗯。' };
    }
  });
  await fixture.service.pollOnce();
  fixture.setActive({ lastPositionMs: 122000 });
  fixture.setLivePlayhead(122000);
  await fixture.service.pollOnce();
  assert.equal(calls, 1);
  assert.equal(fixture.fakeRuntime.anchorPlayheadMs, 125000);

  // 距新锚点只推进 55 秒，不应触发。
  fixture.setActive({ lastPositionMs: 180000 });
  fixture.setLivePlayhead(180000);
  await fixture.service.pollOnce();
  assert.equal(calls, 1);

  fixture.setActive({ lastPositionMs: 186000 });
  fixture.setLivePlayhead(186000);
  await fixture.service.pollOnce();
  assert.equal(calls, 2);
  fixture.db.close();
});

test('restart does not replay an already answered viewer message', async () => {
  const fixture = makeFixture({ gatewayReply: () => ({ message: { content: '在。' }, text: '在。' }) });
  const session = openSession(fixture.db, { mediaId: 'film-x', mediaTitle: '测试片' });
  addSessionMessage(fixture.db, session.id, {
    senderKind: 'user', senderName: '观众', senderIdentity: 'viewer', content: '在吗', mediaTimeMs: 0
  });
  addSessionMessage(fixture.db, session.id, {
    senderKind: 'ai', senderName: '望', senderIdentity: 'ai-1', content: '在。', mediaTimeMs: 0
  });
  let gatewayCalls = 0;
  const originalService = fixture.service;
  void originalService;
  const service = createCompanionService({
    db: fixture.db,
    getActiveRoom: () => ({
      id: session.id, mediaId: 'film-x', mediaTitle: '测试片', status: 'active',
      playbackState: 'playing', lastPositionMs: 61000, seekVersion: 0
    }),
    getRoom: () => null,
    getItem: () => ({ id: 'film-x', title: '测试片' }),
    getMediaItems: () => [],
    getProfileId: () => 'ai-1',
    getOpeningMessage: () => null,
    baseUrl: () => 'http://127.0.0.1:4182',
    createRuntimeImpl: async () => ({
      roomId: session.id, mediaId: 'film-x', item: { id: 'film-x' }, profileId: 'ai-1',
      scopeKey: 'film-x', sessionId: 'wang-cinema-film-film-x',
      introText: '', introSent: false, handledViewerMessageId: 0,
      anchorPlayheadMs: 0, lastSeekVersion: 0, busy: false,
      lastTurnAt: null, lastReason: '', lastError: '', lastVideo: null,
      registry: { definitions: [], async call() { return { mcpContent: [{ type: 'text', text: 'ok' }] }; } },
      cinema: { async cinemaRequest() { return { text: '' }; } }
    }),
    gatewayChatImpl: async () => {
      gatewayCalls += 1;
      return { message: { content: '在。' }, text: '在。' };
    }
  });
  await service.pollOnce();
  assert.equal(gatewayCalls, 0);
  fixture.db.close();
});
