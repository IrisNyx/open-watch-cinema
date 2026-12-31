// 方案 A：影院/宿主直接调网关的 OpenAI 兼容接口。
// 网关（tool_caller_enabled=false）会把 tools 透传给 generator，tool_calls 原样回给宿主执行。
function endpointFor(baseUrl) {
  const trimmed = String(baseUrl || '').replace(/\/+$/, '');
  if (!trimmed) throw new Error('未配置网关地址。');
  return trimmed.endsWith('/v1') ? trimmed + '/chat/completions' : trimmed + '/v1/chat/completions';
}

function writebackEndpointFor(baseUrl) {
  const trimmed = String(baseUrl || '').replace(/\/+$/, '');
  if (!trimmed) throw new Error('未配置网关地址。');
  const root = trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
  return root + '/api/cinema/writeback';
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') return part.text;
      return '';
    }).join('');
  }
  return '';
}

export async function gatewayChat({
  baseUrl, token, sessionId, messages, tools, model = 'cinema', temperature = 0.8,
  timeoutMs = 240000, signal, fetchImpl = globalThis.fetch
}) {
  if (!token) throw new Error('未配置网关 token（请先在影院设置里填写观影同伴的网关 token）。');
  if (!Array.isArray(messages) || !messages.length) throw new Error('网关消息不能为空。');
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token };
  if (sessionId) headers['x-session-id'] = sessionId;
  const body = { model, messages, stream: false, temperature };
  if (Array.isArray(tools) && tools.length) body.tools = tools;
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetchImpl(endpointFor(baseUrl), {
      method: 'POST', headers, body: JSON.stringify(body), signal: requestSignal
    });
  } catch (error) {
    if (timeout.aborted) throw new Error('网关请求超时。');
    throw error;
  }
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`网关返回 HTTP ${response.status}：${raw.slice(0, 500)}`);
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error('网关返回了无效 JSON：' + raw.slice(0, 200));
  }
  const message = payload?.choices?.[0]?.message;
  if (!message || typeof message !== 'object') {
    throw new Error('网关响应里没有 choices[0].message。');
  }
  return { message, text: messageText(message.content), finishReason: payload?.choices?.[0]?.finish_reason ?? '' };
}

// 把关房观影回执写回网关主 session（影院专用的 /api/cinema/writeback，按 roomId 幂等）。
export async function cinemaWriteback({
  baseUrl, token, sessionId, roomId, content,
  timeoutMs = 30000, signal, fetchImpl = globalThis.fetch
}) {
  if (!token) throw new Error('未配置网关 token（请先在影院设置里填写观影同伴的网关 token）。');
  if (!roomId) throw new Error('缺少房间 ID，无法写回主 session。');
  if (!String(content || '').trim()) throw new Error('写回内容不能为空。');
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token };
  if (sessionId) headers['x-session-id'] = sessionId;
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetchImpl(writebackEndpointFor(baseUrl), {
      method: 'POST', headers, body: JSON.stringify({ roomId, content }), signal: requestSignal
    });
  } catch (error) {
    if (timeout.aborted) throw new Error('网关写回请求超时。');
    throw error;
  }
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`网关写回返回 HTTP ${response.status}：${raw.slice(0, 500)}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('网关写回返回了无效 JSON：' + raw.slice(0, 200));
  }
}

export function toOpenAITools(definitions, allowedNames) {
  const allowed = allowedNames ? new Set(allowedNames) : null;
  return (Array.isArray(definitions) ? definitions : [])
    .filter((definition) => definition?.name && (!allowed || allowed.has(definition.name)))
    .map((definition) => ({
      type: 'function',
      function: {
        name: definition.name,
        description: definition.description || '',
        parameters: definition.inputSchema || { type: 'object', properties: {} }
      }
    }));
}

export function mediaContentPart(block) {
  if (!block || block.type !== 'image' || !block.data) return null;
  const mime = block.mimeType === 'image/jpeg' || block.mimeType === 'image/png' || block.mimeType === 'image/webp'
    ? block.mimeType : 'image/jpeg';
  return { type: 'image_url', image_url: { url: `data:${mime};base64,${block.data}` } };
}

export function videoContentPart(base64, mime = 'video/mp4') {
  if (!base64) return null;
  return { type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } };
}
