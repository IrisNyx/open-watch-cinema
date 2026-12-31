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
import { gatewayChat, cinemaWriteback, toOpenAITools, mediaContentPart, videoContentPart } from './gateway-client.mjs';
import { extractVideoClip, extractVideoFrames, formatFilmTime } from './video-clip.mjs';
import { captionImage, collectStoryboardImages, formatCaptionRecord } from './caption.mjs';

const TOOL_NAMES = ['cinema_inspect_frame', 'cinema_notebook', 'cinema_read_window', 'cinema_post_message'];
const SUMMARY_PROMPT_HEADER = '【系统：本集放映结束】';
const SILENCE_REPLY_PATTERN = /^[\[【（(]\s*(?:安静陪看|沉默)\s*[\]】）)]$/;
const DUPLICATE_MESSAGE_WINDOW_MS = 120_000;

function normalizeMessageContent(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function isSilenceReply(text) {
  return SILENCE_REPLY_PATTERN.test(String(text || '').trim());
}

function wasRecentlyPosted(runtime, content) {
  const normalized = normalizeMessageContent(content);
  return Boolean(normalized) && normalized === runtime.lastPostedContent
    && Date.now() - Number(runtime.lastPostedAtMs || 0) < DUPLICATE_MESSAGE_WINDOW_MS;
}

function rememberPosted(runtime, content) {
  const normalized = normalizeMessageContent(content);
  if (!normalized) return;
  runtime.lastPostedContent = normalized;
  runtime.lastPostedAtMs = Date.now();
}

function formatWatchTime(ms) {
  const totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function formatWatchMoment(value) {
  let date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) date = new Date();
  // 以北京时间（UTC+8）记结束时刻，跨零点按本地观影常用时区落款。
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const iso = shifted.toISOString();
  const hour = Number(iso.slice(11, 13));
  const period = hour < 5 ? '凌晨' : hour < 8 ? '清晨' : hour < 12 ? '上午'
    : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 22 ? '晚上' : '深夜';
  return { date: iso.slice(0, 10), time: iso.slice(11, 16), period };
}

export function formatMovieTitle(rawTitle) {
  const raw = String(rawTitle || '').trim();
  if (!raw) return '本片';
  const withoutExt = raw.replace(/\.[a-z0-9]{2,4}$/i, '');
  const normalized = withoutExt.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
  // 发布文件名常带年份与压制信息：取最后一个像年份的片段作为上映年，保留它前面的片名。
  const yearMatches = [...normalized.matchAll(/(?:^|[\s(\[])((?:19|20)\d{2})(?=$|[\s)\]])/g)];
  if (yearMatches.length) {
    const last = yearMatches[yearMatches.length - 1];
    const name = normalized.slice(0, last.index).replace(/[\s\-–—(\[]+$/, '').trim();
    if (name) return `${name} (${last[1]})`;
  }
  // 没找到年份时，从常见发布标记处截断，避免把 2160p/BluRay 等当成片名。
  const marker = /\b(?:2160p|1080p|720p|480p|4k|uhd|bluray|blu-ray|web-dl|webrip|hdrip|hdtv|dvdrip|remux|x264|x265|h\.?264|h\.?265|hevc|avc|aac|dts|truehd|atmos|hdr|dv|10bit)\b/i;
  const cut = normalized.search(marker);
  if (cut > 0) {
    const name = normalized.slice(0, cut).replace(/[\s\-–—]+$/, '').trim();
    if (name) return name;
  }
  return normalized || raw;
}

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

function ffmpegHeaderString(headers) {
  if (!headers || typeof headers !== 'object') return '';
  return Object.entries(headers)
    .filter(([name, value]) => name && value !== undefined && value !== null)
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join('');
}

export function createCompanionService({
  db, getActiveRoom, getRoom, getItem, getMediaItems, getProfileId, getOpeningMessage,
  getRemoteSource = null, getCapturedFrames = null,
  baseUrl = () => '', fetchImpl = globalThis.fetch,
  gatewayChatImpl = gatewayChat, cinemaWritebackImpl = cinemaWriteback, extractClipImpl = extractVideoClip,
  extractFramesImpl = extractVideoFrames,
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
      lastVideo: null, pendingCaptions: [], captionJobs: [], captionInFlight: 0, captionSeen: new Set(),
      lastPostedContent: '', lastPostedAtMs: 0
    };
  }

  function formatTranscriptLine(row) {
    const name = String(row.sender_name || '').trim()
      || (row.sender_kind === 'user' ? '夜鸢' : '望');
    const text = String(row.content || '').replace(/\s+/g, ' ').trim();
    return `[${formatWatchTime(row.media_time_ms)}] ${name}：${text}`;
  }

  function readRoomMessages(roomId) {
    try {
      return db.prepare(`
        select sender_kind, sender_name, content, media_time_ms
        from watch_messages where session_id = ? order by id
      `).all(roomId);
    } catch {
      return [];
    }
  }

  function readRoomTranscript(roomId, maxChars = 18000) {
    const rows = readRoomMessages(roomId);
    if (!rows.length) return '';
    const text = rows.map(formatTranscriptLine).join('\n');
    if (text.length <= maxChars) return text;
    return '（较早的聊天已截断）\n' + text.slice(text.length - maxChars);
  }

  function readRecentDialogueRounds(roomId, rounds = 5) {
    const rows = readRoomMessages(roomId);
    if (!rows.length) return '';
    // 一轮 = 夜鸢的一次发言 + 望之后的回复；取最后 N 轮，保留原始说话人与时间。
    const viewerIndexes = [];
    rows.forEach((row, index) => { if (row.sender_kind === 'user') viewerIndexes.push(index); });
    let startIndex = 0;
    if (viewerIndexes.length >= rounds) startIndex = viewerIndexes[viewerIndexes.length - rounds];
    else if (viewerIndexes.length > 0) startIndex = viewerIndexes[0];
    else startIndex = Math.max(0, rows.length - rounds * 2);
    return rows.slice(startIndex).map(formatTranscriptLine).join('\n');
  }

  function initialHandledViewerMessageId(roomId) {
    // 服务重启后不要重放一个已经回复过的观众留言；只有最后一条仍是未回复的观众发言才触发。
    try {
      const latest = db.prepare(
        'select sender_kind from watch_messages where session_id = ? order by id desc limit 1'
      ).get(roomId);
      if (latest?.sender_kind === 'ai') {
        const viewer = db.prepare(
          "select max(id) as id from watch_messages where session_id = ? and sender_kind = 'user'"
        ).get(roomId);
        return Number(viewer?.id) || 0;
      }
    } catch {
      // 测试或旧数据库没有消息表时按 0 处理。
    }
    return 0;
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
    const isRemote = Boolean(!runtime.item?.absolutePath && runtime.item?.remote);
    if (isRemote) {
      // 在线片源不再让服务端 ffmpeg 去远程解码 4K：由浏览器每 8 秒把当前播放画面
      // 压成 480p JPEG 送到影院，陪看直接用这些画面做截图/MiniMax 说明，避免抢网速和 CPU。
      if (settings.includeStoryboards || settings.captionEnabled) {
        let captured = [];
        try {
          captured = typeof getCapturedFrames === 'function' ? getCapturedFrames(runtime.roomId) : [];
        } catch { captured = []; }
        const endMs = Math.max(0, Math.round(Number(playheadMs) || 0));
        const windowMs = Math.max(15_000, Math.min(90_000, Math.round(settings.videoSeconds * 1000) || 30_000));
        const candidates = (Array.isArray(captured) ? captured : [])
          .filter((frame) => frame && typeof frame.data === 'string' && frame.data
            && Number.isFinite(Number(frame.mediaTimeMs))
            && Number(frame.mediaTimeMs) <= endMs + 3000
            && Number(frame.mediaTimeMs) >= Math.max(0, endMs - windowMs))
          .sort((a, b) => Number(a.mediaTimeMs) - Number(b.mediaTimeMs));
        let picked = [];
        if (candidates.length) {
          picked = [candidates[candidates.length - 1]];
          if (candidates.length >= 2) picked.unshift(candidates[Math.max(0, candidates.length - 2)]);
          const seen = new Set();
          picked = picked.filter((frame) => {
            const key = frame.mediaTimeMs + ':' + frame.data.length;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        }
        const blocks = [];
        for (const frame of picked) {
          const atMs = Math.max(0, Math.round(Number(frame.mediaTimeMs) || 0));
          blocks.push({ type: 'text', text: `\n【本轮画面截图 ${formatFilmTime(atMs)}】` });
          blocks.push({
            type: 'image',
            data: frame.data,
            mimeType: frame.mimeType === 'image/png' ? 'image/png' : frame.mimeType === 'image/webp' ? 'image/webp' : 'image/jpeg'
          });
        }
        if (blocks.length) {
          enqueueCaptions(runtime, settings, blocks);
          if (settings.includeStoryboards) {
            for (const block of blocks) {
              if (block.type === 'text') parts.push({ type: 'text', text: block.text });
              else {
                const part = mediaContentPart(block);
                if (part) parts.push(part);
              }
            }
          }
        }
      }
    } else if (settings.videoEnabled && runtime.item?.absolutePath) {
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
      const postedThisTurn = [];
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
            const postContent = name === 'cinema_post_message' && typeof args.content === 'string'
              ? args.content.trim() : '';
            if (postContent && wasRecentlyPosted(runtime, postContent)) {
              result = {
                text: JSON.stringify({ ok: true, skipped: true, reason: '重复内容已忽略，未再次发送。' }),
                images: []
              };
            } else {
              try {
                result = normalizeMcpResult(await runtime.registry.call(name, args, { signal: state.abort.signal }));
                if (postContent) {
                  rememberPosted(runtime, postContent);
                  postedThisTurn.push(normalizeMessageContent(postContent));
                }
              } catch (error) {
                result = {
                  text: JSON.stringify({ error: error?.code || 'TOOL_ERROR', message: error?.message || String(error) }),
                  images: []
                };
              }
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
      if (isSilenceReply(finalText)) finalText = '';
      const normalizedFinal = normalizeMessageContent(finalText);
      const duplicateFinal = Boolean(normalizedFinal) && (
        postedThisTurn.includes(normalizedFinal) || wasRecentlyPosted(runtime, finalText)
      );
      if (finalText && !duplicateFinal) {
        await runtime.cinema.cinemaRequest('/api/ai/messages', {
          method: 'POST', signal: state.abort.signal,
          body: JSON.stringify({ senderIdentity: runtime.profileId, content: finalText })
        });
        rememberPosted(runtime, finalText);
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
    let endedRoom = null;
    try {
      endedRoom = typeof getRoom === 'function' ? getRoom(runtime.roomId) : null;
    } catch {
      endedRoom = null;
    }
    const watchedMs = Math.max(0, Number(endedRoom?.lastPositionMs) || Number(runtime.anchorPlayheadMs) || 0);
    const watchedAt = endedRoom?.endedAt || new Date().toISOString();
    const durationMs = Number(runtime.item?.durationMs ?? runtime.item?.aiPackage?.durationMs) || 0;
    try {
      const rawTitle = runtime.item?.title || runtime.item?.collection || '本片';
      const title = formatMovieTitle(rawTitle);
      const collection = runtime.item?.collection ? formatMovieTitle(runtime.item.collection) : '';
      const viewingLabel = collection && collection !== title ? `${collection} / ${title}` : title;
      const transcript = readRoomTranscript(runtime.roomId);
      const recentDialogue = readRecentDialogueRounds(runtime.roomId, 5);
      const moment = formatWatchMoment(watchedAt);
      const progress = formatWatchTime(watchedMs);
      const progressText = Number(durationMs) > 0 ? `${progress} / ${formatWatchTime(durationMs)}` : progress;
      const prompt = `${SUMMARY_PROMPT_HEADER}\n`
        + `刚和夜鸢一起看了：${viewingLabel}。\n\n`
        + '【本场信息（影院提供，仅供你自然写入，不要照抄成清单）】\n'
        + `日期：${moment.date}（${moment.period}）\n`
        + `结束时间：${moment.time}\n`
        + `看到：${progressText}\n\n`
        + '【本场房间聊天记录（按影片时间，包含夜鸢和望两人的发言；这是总结的主要依据）】\n'
        + (transcript || '（本场没有房间聊天记录）') + '\n\n'
        + '【写作要求】\n'
        + '写一段给“离开电影院的自己”看的观影回顾正文——不是给观众看的事后复盘，而是刚散场、身上还带着影厅余温时记下的几句散碎印象。这段话之后会作为你自己的记忆接回主对话，所以要像你本人刚从厅里推门出来随手记下的，不是影院系统生成的总结。\n\n'
        + '- 开头不要写“观影回执”、标题或字段清单。把电影、看到的进度和日期用极轻的一行角标写出来（例如〔2026.12.31 晨 ·《皇家赌场》散场〕），或者直接化进第一句人话里（例如“天快亮的时候跟你在被窝里把《皇家赌场》看到两小时二十分”）。片名用你熟悉的大名，别抄文件名。\n'
        + '- 以本场聊天记录和后面的真实对话为依据，自然地带回两三句你们在影厅里真正斗过嘴的原话或半原话；不要编造没说过的话。\n'
        + '- 重点写你们俩这一场真实发生过的互动：互相吐槽、接梗、笑点、分歧、默契、斗嘴和有意思的对话；尤其是关于夜鸢本人的内容（喜好、习惯、情绪、近况、雷点、在意的事、说过的话），以及关于你自己在这场里流露出的偏好、感受和想法。\n'
        + '- 可以写你对影片的分析和“影评”，但必须个人化：从你自己的视角和感受出发，和你们刚才的聊天、以及之后可能继续和夜鸢聊起、吐槽或互相打趣的剧情点有关；纯剧情复述要克制，剧情只作为引子，不要写成百科式梗概。\n'
        + '- 只写这一场确实说过、发生过或你真实产生的想法，不要脑补不存在的对话或情节；没有聊到私人话题就如实记录你们对电影的吐槽和相处状态。\n'
        + '- 用中文写 5～10 句，像刚推门出来时还热乎的随手记，具体、有细节；不要事后复盘腔，不要写给观众的对话，不要调用工具。\n'
        + '- 只输出这段正文，不要加任何前后说明。\n\n'
        + '【最后 5 轮真实对话（影院房间里的原话，不是系统生成的观影资料）】\n'
        + (recentDialogue || '（本场没有可引用的真实对话）') + '\n'
        + '（真实对话提示：以上是你们刚才真正说过的话；回顾时自然带回其中两三句原话或半原话，别编造新的“原话”。）';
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
        try {
          await cinemaWritebackImpl({
            baseUrl: settings.gatewayUrl, token: settings.gatewayToken,
            sessionId: runtime.sessionId, roomId: runtime.roomId,
            content: summary, signal: state.abort.signal, fetchImpl
          });
          state.lastWritebackAt = new Date().toISOString();
        } catch (writebackError) {
          if (writebackError?.name === 'AbortError') return;
          state.lastError = '观影总结已保存，但写回主 session 失败：' + (writebackError?.message || String(writebackError));
          logger?.warn?.(state.lastError);
        }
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
      state.runtime.handledViewerMessageId = initialHandledViewerMessageId(room.id);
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
      // 回合结束时用最新播放头做下一轮锚点，避免模型响应期间继续播放导致下一轮提前触发。
      let latestPlayheadMs = playheadMs;
      try {
        if (typeof getRoom === 'function') {
          const latestRoom = getRoom(runtime.roomId);
          const value = Number(latestRoom?.lastPositionMs);
          if (Number.isFinite(value) && value > latestPlayheadMs) latestPlayheadMs = value;
        }
      } catch {
        // 读不到最新房间就退回本轮开始时的播放头。
      }
      runtime.anchorPlayheadMs = latestPlayheadMs;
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
        lastSummaryAt: state.lastSummaryAt,
        lastWritebackAt: state.lastWritebackAt || null
      };
    }
  };
}
