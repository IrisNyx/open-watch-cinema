// 影院内置的“观影同伴”适配器（方案 A：宿主执行工具 + 网关单 API 透传）。
//
// 职责：
//   - 监听当前活动房间，按影片时间间隔（或观众新留言）从影院自己的 MCP 会话层取 tick 资料；
//   - 调网关 /v1/chat/completions（普通默认模式 + 子 session），把文字/分镜/最近一小段视频发给 AI 同伴；
//   - AI 同伴直接返回 tool_calls 时，由本服务执行影院工具（小本本 / 细看分镜 / 回查窗口 / 房间发言）并回传；
//   - 把 AI 同伴的普通回复发到房间；一集结束让 AI 同伴自己写本集摘要，供同一季下一集做前情提要。
import { createHash } from 'node:crypto';
import { createCinemaClient } from '../../mcp/runtime/cinema-client.mjs';
import { createViewingSession } from '../../mcp/viewing/viewing-session.mjs';
import { createToolRegistry } from '../../mcp/tools/index.mjs';
import { requireObject, requireString, optionalString, requireInteger, cinemaError } from '../../mcp/runtime/validation.mjs';
import { describeViewingSettings, aiExperienceWarning } from '../../mcp/viewing/viewing-guidance.mjs';
import { DEFAULT_TICK_LIMITS } from '../../mcp/runtime/configuration.mjs';
import { notebookScopeKey, isSeasonNotebookKey } from '../storage/notebook-scope.mjs';
import { getWatchBridgeState } from '../storage/watch-bridge-settings.mjs';
import { getCompanionSettings, getSeriesSummaries, saveSeriesSummary } from './settings.mjs';
import { gatewayChat, toOpenAITools, mediaContentPart, videoContentPart } from './gateway-client.mjs';
import { extractVideoClip, formatFilmTime } from './video-clip.mjs';
import { captionImage, collectStoryboardImages, formatCaptionRecord } from './caption.mjs';

const TOOL_NAMES = ['cinema_inspect_frame', 'cinema_notebook', 'cinema_read_window', 'cinema_post_message'];
const SUMMARY_PROMPT_HEADER = '【系统：本集放映结束】';

function companionSessionId(scopeKey) {
  if (isSeasonNotebookKey(scopeKey)) {
    return 'wang-cinema-season-' + createHash('sha256').update(scopeKey).digest('hex').slice(0, 16);
  }
  return 'wang-cinema-film-' + scopeKey;
}

function truncateText(text, limit) {
  const s = String(text || '');
  return s.length <= limit ? s : s.slice(0, limit) + '\n……（已截断）';
}

function normalizeMcpResult(result) {
  if (result && Array.isArray(result.mcpContent)) {
    const texts = [];
    const images = [];
    for (const block of result.mcpContent) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text) texts.push(block.text);
      else if (block.type === 'image' && typeof block.data === 'string' && block.data) {
        images.push({ data: block.data, mimeType: block.mimeType || 'image/jpeg' });
      }
    }
    return {
      text: texts.join('\n') || (images.length ? '已取到图像，见下一条消息。' : '{}'),
      images
    };
  }
  return { text: JSON.stringify(result ?? {}), images: [] };
}

export function createCompanionService({
  db, getActiveRoom, getRoom, getItem, getMediaItems, getProfileId, getOpeningMessage,
  baseUrl = () => '', fetchImpl = globalThis.fetch,
  gatewayChatImpl = gatewayChat, extractClipImpl = extractVideoClip,
  captionImageImpl = captionImage, createRuntimeImpl = null, logger = console
}) {
  const state = {
    started: false,
    timer: null,
    looping: false,
    runtime: null,
    lastError: '',
    lastSummaryAt: null,
    cooldownUntil: 0,
    abort: new AbortController(),
    currentTurn: null,
    captionCache: new Map()
  };

  function makeRuntime(room) {
    const url = state.startUrl || baseUrl();
    if (!url) throw new Error('影院服务地址尚未就绪。');
    const profileId = getProfileId();
    if (!profileId) throw new Error('请先在影院“名字与档案”里选择 AI 同伴的档案。');
    const cinema = createCinemaClient({ urls: [url], expectedRoomId: room.id, fetchImpl });
    const session = createViewingSession({
      cinemaRequest: cinema.cinemaRequest, profileId, expectedRoomId: room.id
    });
    const registry = createToolRegistry({
      ...cinema, ...session,
      requireObject, requireString, optionalString, requireInteger, cinemaError,
      describeViewingSettings, aiExperienceWarning, DEFAULT_TICK_LIMITS,
      CATCHUP_TIME_BUDGET_MS: 30_000,
      IMAGE_BUDGET_BYTES: 12 * 1024 * 1024,
      TRACK_IMAGE_REFS: false,
      enableHistory: getCompanionSettings(db).historyTool,
      enableControl: false,
      manualChat: false,
      chatFeedToken: undefined
    });
    const item = typeof getItem === 'function' ? getItem(room.mediaId) : null;
    const items = typeof getMediaItems === 'function' ? getMediaItems() : [];
    const scopeKey = notebookScopeKey(item || { id: room.mediaId, title: room.mediaTitle }, items);
    return {
      roomId: room.id, mediaId: room.mediaId, item, profileId,
      cinema, session, registry, scopeKey,
      sessionId: companionSessionId(scopeKey),
      introText: '', introSent: false,
      handledViewerMessageId: 0,
      anchorPlayheadMs: 0, lastSeekVersion: -1,
      busy: false, lastTurnAt: null, lastReason: '', lastError: '',
      lastVideo: null, pendingCaptions: [], captionJobs: [], captionInFlight: 0, captionSeen: new Set()
    };
  }

  function cacheCaption(hash, description) {
    state.captionCache.set(hash, description);
    while (state.captionCache.size > 500) {
      state.captionCache.delete(state.captionCache.keys().next().value);
    }
  }

  function pumpCaptions(runtime, settings) {
    if ((runtime.captionInFlight || 0) >= 2) return;
    const job = runtime.captionJobs?.shift();
    if (!job) return;
    runtime.captionInFlight = (runtime.captionInFlight || 0) + 1;
    Promise.resolve()
      .then(() => captionImageImpl({
        baseUrl: settings.minimaxBaseUrl, apiKey: settings.minimaxApiKey, model: settings.minimaxModel,
        imageData: job.image.data, mimeType: job.image.mimeType,
        maxTokens: settings.captionMaxTokens, fetchImpl
      }))
      .then((description) => {
        if (!description) return;
        cacheCaption(job.hash, description);
        runtime.pendingCaptions.push({ timeLabel: job.image.timeLabel, description });
      })
      .catch((error) => {
        if (error?.name !== 'AbortError') logger?.warn?.('画面文字描述失败：' + (error?.message || String(error)));
        runtime.captionSeen?.delete(job.hash);
      })
      .finally(() => {
        runtime.captionInFlight = Math.max(0, (runtime.captionInFlight || 1) - 1);
        pumpCaptions(runtime, settings);
      });
  }

  function enqueueCaptions(runtime, settings, content) {
    if (!settings.captionEnabled || !settings.minimaxApiKey) return;
    for (const image of collectStoryboardImages(content)) {
      const hash = createHash('sha256').update(image.data).digest('hex');
      if (runtime.captionSeen.has(hash)) continue;
      runtime.captionSeen.add(hash);
      if (state.captionCache.has(hash)) {
        runtime.pendingCaptions.push({ timeLabel: image.timeLabel, description: state.captionCache.get(hash) });
        continue;
      }
      runtime.captionJobs.push({ hash, image });
    }
    pumpCaptions(runtime, settings);
  }

  async function buildIntroText(runtime, room) {
    const sections = [];
    const opening = typeof getOpeningMessage === 'function' ? getOpeningMessage(room.id) : null;
    if (opening && String(opening).trim()) sections.push('【本场开场白】\n' + String(opening).trim());
    const summaries = getSeriesSummaries(db, runtime.sessionId).filter((entry) => entry.mediaId !== runtime.mediaId);
    if (summaries.length) {
      const lines = summaries.map((entry) => {
        const date = String(entry.at || '').slice(0, 10);
        return `《${entry.title || '之前的一集'}》${date ? '（' + date + '）' : ''}：${entry.summary}`;
      });
      sections.push('【前情摘要（之前一起看过的集数）】\n' + lines.join('\n'));
    }
    try {
      const notebook = await runtime.cinema.cinemaRequest('/api/ai/notebook?format=text', { signal: state.abort.signal });
      const text = String(notebook?.text || '').trim();
      if (text) {
        sections.push((isSeasonNotebookKey(runtime.scopeKey) ? '【本季共享小本本】\n' : '【本片小本本】\n')
          + truncateText(text, 8000));
      }
    } catch (error) {
      // 没有小本本不算失败（新片/新季一开始是空的）。
      if (error?.name === 'AbortError') throw error;
    }
    if (!sections.length) return '';
    return '【观影系统资料 · 系统整理，不是观众发言】\n' + sections.join('\n\n');
  }

  async function buildTurnParts(runtime, settings, room, playheadMs) {
    const tick = await runtime.registry.call('open_watch_cinema_tick', {}, { signal: state.abort.signal });
    const parts = [];
    if (!runtime.introText) runtime.introText = await buildIntroText(runtime, room);
    if (!runtime.introSent && runtime.introText) {
      parts.push({ type: 'text', text: runtime.introText });
    }
    if (runtime.pendingCaptions?.length) {
      const record = formatCaptionRecord(runtime.pendingCaptions.splice(0));
      if (record) parts.push({ type: 'text', text: record });
    }
    enqueueCaptions(runtime, settings, tick?.mcpContent || []);
    for (const block of tick?.mcpContent || []) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && block.text) {
        parts.push({ type: 'text', text: block.text });
      } else if (block.type === 'image' && block.data && settings.includeStoryboards) {
        const part = mediaContentPart(block);
        if (part) parts.push(part);
      }
    }
    if (!parts.some((part) => part.type === 'text' && String(part.text || '').trim())) {
      parts.push({ type: 'text', text: '（本轮没有新的观影资料，安静陪着看。）' });
    }
    runtime.lastVideo = null;
    if (settings.videoEnabled && runtime.item?.absolutePath) {
      const endMs = Math.max(0, Math.round(Number(playheadMs) || 0));
      const startMs = Math.max(0, endMs - Math.round(settings.videoSeconds * 1000));
      if (endMs - startMs >= 1000) {
        try {
          const buffer = await extractClipImpl({
            input: runtime.item.absolutePath,
            fromMs: startMs, toMs: endMs,
            height: settings.videoHeight, fps: settings.videoFps
          });
          const label = `\n【本轮视频片段：${formatFilmTime(startMs)}–${formatFilmTime(endMs)}`
            + `（只覆盖本轮最后 ${settings.videoSeconds} 秒；其余时间的画面以文字和截图为依据）】\n`;
          parts.push({ type: 'text', text: label });
          const video = videoContentPart(buffer.toString('base64'), 'video/mp4');
          if (video) parts.push(video);
          runtime.lastVideo = { fromMs: startMs, toMs: endMs, bytes: buffer.length };
        } catch (error) {
          if (error?.name === 'AbortError') throw error;
          runtime.lastError = '视频切片失败：' + error.message;
          logger?.warn?.('陪看视频切片失败：' + error.message);
        }
      }
    }
    return { tick, parts };
  }

  async function runTurn(runtime, settings, room, reason, playheadMs) {
    runtime.busy = true;
    try {
      const { parts } = await buildTurnParts(runtime, settings, room, playheadMs);
      const tools = settings.enableTools
        ? toOpenAITools(runtime.registry.definitions, TOOL_NAMES)
          .filter((tool) => settings.historyTool || tool.function.name !== 'cinema_read_window')
        : [];
      const messages = [{ role: 'user', content: parts }];
      let finalText = '';
      let rounds = 0;
      for (let round = 0; round <= settings.maxToolRounds; round += 1) {
        const reply = await gatewayChatImpl({
          baseUrl: settings.gatewayUrl, token: settings.gatewayToken,
          sessionId: runtime.sessionId, messages,
          tools: tools.length ? tools : undefined,
          signal: state.abort.signal, fetchImpl
        });
        runtime.introSent = true;
        rounds = round + 1;
        const toolCalls = Array.isArray(reply.message?.tool_calls) ? reply.message.tool_calls : [];
        if (!toolCalls.length || round === settings.maxToolRounds) {
          finalText = String(reply.text || '').trim();
          break;
        }
        messages.push({
          role: 'assistant', content: reply.message.content ?? null,
          tool_calls: toolCalls
        });
        const images = [];
        for (const call of toolCalls) {
          const name = call?.function?.name;
          const callId = call?.id || `call_${round}_${Math.random().toString(36).slice(2)}`;
          let args = {};
          try {
            args = call?.function?.arguments ? JSON.parse(call.function.arguments) : {};
          } catch {
            args = {};
          }
          let result;
          if (!TOOL_NAMES.includes(name)) {
            result = { text: JSON.stringify({ error: 'UNKNOWN_TOOL', message: '影院没有这个工具。' }), images: [] };
          } else {
            try {
              result = normalizeMcpResult(await runtime.registry.call(name, args, { signal: state.abort.signal }));
            } catch (error) {
              result = {
                text: JSON.stringify({ error: error?.code || 'TOOL_ERROR', message: error?.message || String(error) }),
                images: []
              };
            }
          }
          messages.push({ role: 'tool', tool_call_id: callId, name, content: result.text });
          for (const image of result.images) {
            const part = mediaContentPart(image);
            if (part) images.push(part);
          }
        }
        if (images.length) messages.push({ role: 'user', content: images });
      }
      if (finalText) {
        await runtime.cinema.cinemaRequest('/api/ai/messages', {
          method: 'POST', signal: state.abort.signal,
          body: JSON.stringify({ senderIdentity: runtime.profileId, content: finalText })
        });
      }
      runtime.lastTurnAt = new Date().toISOString();
      runtime.lastReason = reason;
      runtime.lastError = '';
      return { text: finalText, rounds };
    } catch (error) {
      runtime.lastError = error?.message || String(error);
      throw error;
    } finally {
      runtime.busy = false;
    }
  }

  async function finalizeRuntime(runtime, settings) {
    if (!runtime || !runtime.lastTurnAt) return;
    if (!settings.gatewayToken) return;
    try {
      const title = runtime.item?.title || runtime.item?.collection || '本集';
      const series = runtime.item?.collection || title;
      const prompt = `${SUMMARY_PROMPT_HEADER}\n`
        + `刚看完：${series} / ${title}。\n`
        + '请用 3～5 句中文总结这一集（剧情推进、人物关系变化、未解悬念），再加 1 句你自己的感受。'
        + '只输出摘要正文，不要写给观众的对话，不要调用工具。';
      const reply = await gatewayChatImpl({
        baseUrl: settings.gatewayUrl, token: settings.gatewayToken,
        sessionId: runtime.sessionId,
        messages: [{ role: 'user', content: prompt }],
        timeoutMs: 180000, signal: state.abort.signal, fetchImpl
      });
      const summary = String(reply.text || '').trim();
      if (summary) {
        saveSeriesSummary(db, runtime.sessionId, {
          mediaId: runtime.mediaId, title, summary
        });
        state.lastSummaryAt = new Date().toISOString();
      }
    } catch (error) {
      if (error?.name === 'AbortError') return;
      state.lastError = '本集摘要生成失败：' + (error?.message || String(error));
      logger?.warn?.(state.lastError);
    }
  }

  async function pollOnce() {
    const settings = getCompanionSettings(db);
    const room = getActiveRoom();

    if (state.runtime && (!room || state.runtime.roomId !== room.id)) {
      const ended = state.runtime;
      state.runtime = null;
      await finalizeRuntime(ended, settings);
    }
    if (!settings.enabled) return;
    if (!room) return;
    if (!settings.gatewayToken) {
      state.lastError = '未配置网关 token。';
      return;
    }

    if (!state.runtime) {
      state.runtime = createRuntimeImpl ? await createRuntimeImpl(room) : makeRuntime(room);
      state.runtime.handledViewerMessageId = 0;
      state.runtime.anchorPlayheadMs = Number(room.lastPositionMs) || 0;
      state.runtime.lastSeekVersion = room.seekVersion;
    }
    const runtime = state.runtime;
    if (runtime.busy) return;

    const latestViewer = getWatchBridgeState(db).latestViewerMessageId ?? 0;
    const chat = latestViewer > runtime.handledViewerMessageId;
    const seekChanged = room.seekVersion !== runtime.lastSeekVersion;
    if (seekChanged) {
      runtime.lastSeekVersion = room.seekVersion;
      runtime.anchorPlayheadMs = Number(room.lastPositionMs) || 0;
      runtime.pendingCaptions = [];
      runtime.captionJobs = [];
    }
    const playheadMs = Number(room.lastPositionMs) || 0;
    const playing = room.playbackState === 'playing';
    const due = playing && (playheadMs - runtime.anchorPlayheadMs) >= settings.intervalSeconds * 1000;
    if (!chat && !due) return;

    const previousViewer = runtime.handledViewerMessageId;
    runtime.handledViewerMessageId = latestViewer;
    try {
      await runTurn(runtime, settings, room, chat ? 'chat' : 'interval', playheadMs);
      // Chat-triggered turn also resets the interval anchor（与 watch-bridge 一致）。
      runtime.anchorPlayheadMs = playheadMs;
      state.lastError = '';
    } catch (error) {
      if (error?.name === 'AbortError') return;
      runtime.handledViewerMessageId = previousViewer;
      runtime.lastError = error?.message || String(error);
      state.lastError = runtime.lastError;
      state.cooldownUntil = Date.now() + 5000;
      logger?.warn?.('陪看回合失败：' + runtime.lastError);
    }
  }

  function schedule(delayMs) {
    if (!state.started) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(() => { void loop(); }, Math.max(0, delayMs));
    state.timer.unref?.();
  }

  async function loop() {
    if (!state.started || state.looping) return;
    if (Date.now() < state.cooldownUntil) {
      schedule(state.cooldownUntil - Date.now());
      return;
    }
    state.looping = true;
    const task = pollOnce().catch((error) => {
      if (error?.name !== 'AbortError') {
        state.lastError = error?.message || String(error);
        logger?.warn?.('陪看循环失败：' + state.lastError);
      }
    }).finally(() => {
      state.looping = false;
      state.currentTurn = null;
      schedule(1000);
    });
    state.currentTurn = task;
    await task;
  }

  return {
    start(url) {
      state.started = true;
      state.abort = new AbortController();
      state.startUrl = url;
      schedule(0);
    },
    async close() {
      state.started = false;
      clearTimeout(state.timer);
      state.abort.abort();
      const current = state.currentTurn;
      if (current) await current.catch(() => {});
    },
    notifyRoomChange() {
      if (state.started && !state.looping) schedule(0);
    },
    pollOnce,
    status() {
      const settings = getCompanionSettings(db);
      return {
        enabled: settings.enabled,
        gatewayConfigured: Boolean(settings.gatewayToken),
        roomId: state.runtime?.roomId || null,
        sessionId: state.runtime?.sessionId || null,
        notebookScope: state.runtime?.scopeKey || null,
        busy: Boolean(state.runtime?.busy),
        lastTurnAt: state.runtime?.lastTurnAt || null,
        lastReason: state.runtime?.lastReason || '',
        lastError: state.runtime?.lastError || state.lastError || '',
        lastSummaryAt: state.lastSummaryAt
      };
    }
  };
}
