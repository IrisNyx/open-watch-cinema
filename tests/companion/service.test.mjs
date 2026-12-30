import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../../src/storage/database.mjs';
import { setCompanionSettings, getSeriesSummaries } from '../../src/companion/settings.mjs';
import { createCompanionService } from '../../src/companion/service.mjs';

test('companion service turns tick + video into gateway request, executes tool calls, posts reply and writes episode summary', async () => {
  const db = openDatabase(':memory:');
  const posted = [];
  const clipCalls = [];
  const gatewayCalls = [];
  const registryCalls = [];
  const item = { id: 'film-1', title: '第1集', collection: '某剧 第一季', absolutePath: 'C:/films/ep1.mp4' };
  let active = {
    id: 'room-1', mediaId: 'film-1', mediaTitle: '第1集', status: 'active',
    playbackState: 'playing', lastPositionMs: 61000, seekVersion: 0
  };
  const fakeRuntime = {
    roomId: 'room-1', mediaId: 'film-1', item, profileId: 'ai-1',
    scopeKey: 'season:某剧 第一季', sessionId: 'wang-cinema-season-test',
    introText: '', introSent: false, handledViewerMessageId: 0,
    anchorPlayheadMs: 0, lastSeekVersion: 0, busy: false,
    lastTurnAt: null, lastReason: '', lastError: '', lastVideo: null,
    registry: {
      definitions: [
        { name: 'cinema_notebook', description: '读小本本', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } },
        { name: 'cinema_read_window', description: '回查', inputSchema: { type: 'object' } },
        { name: 'open_watch_cinema_tick', description: '不该给模型', inputSchema: { type: 'object' } }
      ],
      async call(name, args) {
        registryCalls.push({ name, args });
        if (name === 'open_watch_cinema_tick') {
          return { mcpContent: [
            { type: 'text', text: '播放位置 1:01 · 播放中\n1:00–1:10\n1:01 · 甲：“你好”' },
            { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' }
          ] };
        }
        if (name === 'cinema_notebook') return { mcpContent: [{ type: 'text', text: '[人物]\n@甲 | 主角' }] };
        throw new Error('unexpected tool ' + name);
      }
    },
    cinema: {
      async cinemaRequest(path, options = {}) {
        if (path === '/api/ai/notebook?format=text') return { text: '[人物]\n@甲 | 主角' };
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
    getRoom: () => active,
    getItem: () => item,
    getMediaItems: () => [item],
    getProfileId: () => 'ai-1',
    getOpeningMessage: () => '今晚一起看第一集',
    baseUrl: () => 'http://127.0.0.1:4182',
    createRuntimeImpl: async () => fakeRuntime,
    extractClipImpl: async (args) => { clipCalls.push(args); return Buffer.from('fake-mp4'); },
    gatewayChatImpl: async (input) => {
      gatewayCalls.push(input);
      const first = input.messages[0]?.content;
      if (typeof first === 'string' && first.includes('系统：本集放映结束')) {
        return { message: { content: '本集摘要：甲乙相遇，留下一个疑问。我很喜欢最后那个镜头。' }, text: '本集摘要：甲乙相遇，留下一个疑问。我很喜欢最后那个镜头。' };
      }
      if (gatewayCalls.length === 1) {
        return {
          message: { content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'cinema_notebook', arguments: '{"action":"read"}' } }] },
          text: ''
        };
      }
      return { message: { content: '记下了，继续看。' }, text: '记下了，继续看。' };
    }
  });

  setCompanionSettings(db, {
    enabled: true, gatewayToken: 'tok', gatewayUrl: 'http://127.0.0.1:8080',
    intervalSeconds: 60, videoEnabled: true, videoSeconds: 30, includeStoryboards: true, enableTools: true
  });

  // 第一次 poll 建立运行时，锚点 = 当前播放头（61s），不到间隔不发。
  await service.pollOnce();
  assert.equal(gatewayCalls.length, 0);
  assert.equal(clipCalls.length, 0);

  // 播放推进 61 秒 → 触发一轮：tick + intro + 截图 + 30s 视频 → AI 同伴调小本本工具 → 回复发到房间。
  active = { ...active, lastPositionMs: 122000 };
  await service.pollOnce();
  assert.equal(gatewayCalls.length, 2);
  assert.equal(clipCalls.length, 1);
  assert.deepEqual({ fromMs: clipCalls[0].fromMs, toMs: clipCalls[0].toMs }, { fromMs: 92000, toMs: 122000 });
  const firstParts = gatewayCalls[0].messages[0].content;
  assert.ok(Array.isArray(firstParts));
  const textParts = firstParts.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  assert.match(textParts, /观影系统资料/);
  assert.match(textParts, /今晚一起看第一集/);
  assert.match(textParts, /本季共享小本本/);
  assert.match(textParts, /甲：“你好”/);
  assert.match(textParts, /本轮视频片段：1:32–2:02/);
  assert.ok(firstParts.some((part) => part.type === 'image_url' && part.image_url.url === 'data:image/jpeg;base64,QUJD'));
  assert.ok(firstParts.some((part) => part.type === 'image_url' && part.image_url.url === 'data:video/mp4;base64,' + Buffer.from('fake-mp4').toString('base64')));
  assert.equal(gatewayCalls[0].sessionId, 'wang-cinema-season-test');
  const toolNames = (gatewayCalls[0].tools || []).map((tool) => tool.function.name).sort();
  assert.deepEqual(toolNames, ['cinema_notebook', 'cinema_read_window']);
  const toolMessage = gatewayCalls[1].messages.find((message) => message.role === 'tool');
  assert.equal(toolMessage.name, 'cinema_notebook');
  assert.match(toolMessage.content, /主角/);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].senderIdentity, 'ai-1');
  assert.equal(posted[0].content, '记下了，继续看。');
  assert.equal(registryCalls.filter((call) => call.name === 'cinema_notebook').length, 1);

  // 房间结束 → 让 AI 同伴自己写本集摘要并存进系列摘要。
  active = null;
  await service.pollOnce();
  assert.equal(gatewayCalls.length, 3);
  assert.match(String(gatewayCalls[2].messages[0].content), /系统：本集放映结束/);
  const summaries = getSeriesSummaries(db, 'wang-cinema-season-test');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].mediaId, 'film-1');
  assert.match(summaries[0].summary, /本集摘要/);
  db.close();
});
