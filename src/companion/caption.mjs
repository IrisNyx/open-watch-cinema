// MiniMax 看图写一句中文画面描述（下一轮再补进文字上下文用）。
// 走 OpenAI 兼容 /chat/completions；格式与网关 media.caption 的 caption_relay 保持一致：
// minmax M3 是思考模型，max_tokens 不能太小（>=300），正文可能落在 reasoning_content 里。

const THINK_BLOCK = /<think>[\s\S]*?<\/think>/gi;

export function cleanCaption(text) {
  let value = String(text || '').replace(THINK_BLOCK, '').trim();
  // 有些中转只给思考块/尖括号残留，取最后一个非空段落或直接清掉标签。
  value = value.replace(/<\/?think>/gi, '').trim();
  if (!value) return '';
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const picked = lines.length > 1 ? lines[lines.length - 1] : (lines[0] || '');
  return picked.replace(/^["“]|["”]$/g, '').slice(0, 300);
}

export function collectStoryboardImages(content) {
  const images = [];
  let lastText = '';
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      lastText = block.text;
      continue;
    }
    if (block.type === 'image' && typeof block.data === 'string' && block.data) {
      const lines = String(lastText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const timeLabel = (lines[lines.length - 1] || '').slice(0, 80);
      images.push({ data: block.data, mimeType: block.mimeType || 'image/jpeg', timeLabel });
      lastText = '';
    }
  }
  return images;
}

export function formatCaptionRecord(entries) {
  const list = (Array.isArray(entries) ? entries : []).filter((entry) => entry && entry.description);
  if (!list.length) return '';
  return '【此前画面的文字记录（系统补看的画面说明，仅供回忆；当前画面以上面本轮新资料为准）】\n'
    + list.map((entry) => `${entry.timeLabel ? entry.timeLabel + ' · ' : ''}${entry.description}`).join('\n');
}

export async function captionImage({
  baseUrl = 'https://api.minimaxi.com/v1', apiKey, model = 'MiniMax-M3',
  imageData, mimeType = 'image/jpeg', maxTokens = 300, timeoutMs = 60000, signal,
  fetchImpl = globalThis.fetch
}) {
  if (!apiKey) throw new Error('未配置 MiniMax API key。');
  if (!imageData) throw new Error('缺少图片数据。');
  const trimmed = String(baseUrl || '').replace(/\/+$/, '');
  const url = trimmed.endsWith('/v1') || trimmed.endsWith('/v4') || trimmed.includes('/chat/completions') === false
    ? trimmed + '/chat/completions'
    : trimmed;
  const body = {
    model,
    max_tokens: Math.max(300, Number(maxTokens) || 300),
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '用一句简短的中文说明这张电影画面里是什么（谁、在做什么、表情或画面变化）。不要客套、不要反问、不要 markdown。' },
        { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageData}` } }
      ]
    }]
  };
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
    body: JSON.stringify(body), signal: requestSignal
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`MiniMax 返回 HTTP ${response.status}：${raw.slice(0, 200)}`);
  let payload;
  try { payload = JSON.parse(raw); } catch { throw new Error('MiniMax 返回了无效 JSON。'); }
  const message = payload?.choices?.[0]?.message || {};
  const text = cleanCaption(message.content || message.reasoning_content || '');
  if (!text) throw new Error('MiniMax 没有返回画面描述。');
  return text;
}
