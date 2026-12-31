// 从夸克网盘提供的 MP4 里按 HTTP Range 取出内封 mov_text 字幕，避免为对白下载整部电影。
// 只读取 moov 和各字幕 chunk 的极小区间（一部电影通常约 100 KB）。
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { quarkUpstreamHeaders } from './quark-stream.mjs';

const MAX_MOOV_BYTES = 48 * 1024 * 1024;

function readBoxHeader(buffer, offset) {
  if (offset + 8 > buffer.length) return null;
  let size = buffer.readUInt32BE(offset);
  const type = buffer.toString('latin1', offset + 4, offset + 8);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > buffer.length) return null;
    size = Number(buffer.readBigUInt64BE(offset + 8));
    headerSize = 16;
  } else if (size === 0) {
    size = buffer.length - offset;
  }
  if (!Number.isSafeInteger(size) || size < headerSize) return null;
  return { size, type, headerSize, end: offset + size };
}

function childBoxes(buffer, start = 0, end = buffer.length) {
  const boxes = [];
  let offset = start;
  while (offset + 8 <= end) {
    const header = readBoxHeader(buffer, offset);
    if (!header || header.end > end) break;
    boxes.push({ ...header, start: offset, dataStart: offset + header.headerSize });
    offset = header.end;
  }
  return boxes;
}

function findBox(buffer, start, end, types) {
  const wanted = new Set(Array.isArray(types) ? types : [types]);
  let queue = childBoxes(buffer, start, end);
  while (queue.length) {
    const box = queue.shift();
    if (wanted.has(box.type)) return box;
    if (['trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'udta'].includes(box.type)) {
      queue = [...childBoxes(buffer, box.dataStart, box.end), ...queue];
    }
  }
  return null;
}

function childBox(buffer, parent, type) {
  return childBoxes(buffer, parent.dataStart, parent.end).find(box => box.type === type) || null;
}

function parseHandlerType(buffer, mdia) {
  const hdlr = childBox(buffer, mdia, 'hdlr');
  if (!hdlr || hdlr.dataStart + 12 > hdlr.end) return '';
  return buffer.toString('latin1', hdlr.dataStart + 8, hdlr.dataStart + 12);
}

function parseTimescale(buffer, mdia) {
  const mdhd = childBox(buffer, mdia, 'mdhd');
  if (!mdhd) return 1_000_000;
  const version = buffer[mdhd.dataStart];
  const offset = mdhd.dataStart + (version === 1 ? 20 : 12);
  if (offset + 4 > mdhd.end) return 1_000_000;
  return buffer.readUInt32BE(offset) || 1_000_000;
}

function parseStts(buffer, stts, sampleCount) {
  const count = buffer.readUInt32BE(stts.dataStart + 4);
  const durations = [];
  let offset = stts.dataStart + 8;
  for (let i = 0; i < count && offset + 8 <= stts.end; i += 1, offset += 8) {
    const n = buffer.readUInt32BE(offset);
    const delta = buffer.readUInt32BE(offset + 4);
    for (let j = 0; j < n && durations.length < sampleCount; j += 1) durations.push(delta);
  }
  while (durations.length < sampleCount) durations.push(0);
  return durations;
}

function parseStsz(buffer, stsz) {
  const fixed = buffer.readUInt32BE(stsz.dataStart + 4);
  const count = buffer.readUInt32BE(stsz.dataStart + 8);
  if (fixed) return Array.from({ length: count }, () => fixed);
  const sizes = [];
  let offset = stsz.dataStart + 12;
  for (let i = 0; i < count && offset + 4 <= stsz.end; i += 1, offset += 4) {
    sizes.push(buffer.readUInt32BE(offset));
  }
  return sizes;
}

function parseStsc(buffer, stsc) {
  const count = buffer.readUInt32BE(stsc.dataStart + 4);
  const rows = [];
  let offset = stsc.dataStart + 8;
  for (let i = 0; i < count && offset + 12 <= stsc.end; i += 1, offset += 12) {
    rows.push({
      firstChunk: buffer.readUInt32BE(offset),
      samplesPerChunk: buffer.readUInt32BE(offset + 4)
    });
  }
  return rows;
}

function parseChunkOffsets(buffer, stbl, stco, co64) {
  const box = stco || co64;
  const count = buffer.readUInt32BE(box.dataStart + 4);
  const offsets = [];
  let offset = box.dataStart + 8;
  const width = co64 ? 8 : 4;
  for (let i = 0; i < count && offset + width <= box.end; i += 1, offset += width) {
    offsets.push(co64 ? Number(buffer.readBigUInt64BE(offset)) : buffer.readUInt32BE(offset));
  }
  return offsets;
}

function samplesPerChunkByChunk(stscRows, chunkCount) {
  const result = [];
  let row = 0;
  let current = 0;
  for (let chunk = 1; chunk <= chunkCount; chunk += 1) {
    while (row < stscRows.length && stscRows[row].firstChunk <= chunk) {
      current = stscRows[row].samplesPerChunk;
      row += 1;
    }
    result.push(current);
  }
  return result;
}

function decodeTx3gSample(sample) {
  if (!sample || sample.length < 2) return '';
  const length = sample.readUInt16BE(0);
  if (!length) return '';
  const end = Math.min(sample.length, 2 + length);
  let text = sample.toString('utf8', 2, end).replace(/^\uFEFF/, '').trim();
  text = text.replace(/\r\n?/g, '\n').replace(/\n+/g, ' ').trim();
  return text;
}

export function parseMovTextTrack(moovBuffer) {
  if (!moovBuffer || moovBuffer.length < 8) throw new Error('夸克片源缺少 MP4 索引。');
  const roots = childBoxes(moovBuffer, 0, moovBuffer.length);
  const moov = roots.find(box => box.type === 'moov')
    || (roots.length === 1 && roots[0].type === 'moov' ? roots[0] : null);
  if (!moov) throw new Error('夸克片源没有找到 MP4 moov 索引。');
  // 兼容传入的是完整 moov 内容（而非外层容器）。
  const container = moov.dataStart <= 8 && moov.end === moovBuffer.length && !childBoxes(moovBuffer, moov.dataStart, moov.end).length
    ? { dataStart: 0, end: moovBuffer.length }
    : moov;
  const traks = childBoxes(moovBuffer, container.dataStart, container.end).filter(box => box.type === 'trak');
  for (const trak of traks) {
    const mdia = childBox(moovBuffer, trak, 'mdia');
    if (!mdia) continue;
    const handler = parseHandlerType(moovBuffer, mdia);
    if (!['sbtl', 'text', 'subt'].includes(handler)) continue;
    const minf = childBox(moovBuffer, mdia, 'minf');
    if (!minf) continue;
    const stbl = childBox(moovBuffer, minf, 'stbl');
    if (!stbl) continue;
    const stsd = childBox(moovBuffer, stbl, 'stsd');
    const stts = childBox(moovBuffer, stbl, 'stts');
    const stsc = childBox(moovBuffer, stbl, 'stsc');
    const stsz = childBox(moovBuffer, stbl, 'stsz');
    const stco = childBox(moovBuffer, stbl, 'stco');
    const co64 = childBox(moovBuffer, stbl, 'co64');
    if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) continue;
    const codec = moovBuffer.toString('latin1', stsd.dataStart + 12, stsd.dataStart + 16);
    if (!['tx3g', 'text', 'wvtt'].includes(codec)) continue;
    const timescale = parseTimescale(moovBuffer, mdia);
    const sizes = parseStsz(moovBuffer, stsz);
    const durations = parseStts(moovBuffer, stts, sizes.length);
    const chunkOffsets = parseChunkOffsets(moovBuffer, stbl, stco, co64);
    const stscRows = parseStsc(moovBuffer, stsc);
    const samplesPerChunk = samplesPerChunkByChunk(stscRows, chunkOffsets.length);
    const chunks = [];
    const samples = [];
    let sampleIndex = 0;
    let time = 0;
    for (let ci = 0; ci < chunkOffsets.length && sampleIndex < sizes.length; ci += 1) {
      const count = samplesPerChunk[ci] || 0;
      const chunkSamples = [];
      let offset = chunkOffsets[ci];
      for (let n = 0; n < count && sampleIndex < sizes.length; n += 1, sampleIndex += 1) {
        const size = sizes[sampleIndex] || 0;
        const duration = durations[sampleIndex] || 0;
        const fromMs = Math.round(time / timescale * 1000);
        time += duration;
        const toMs = Math.round(time / timescale * 1000);
        chunkSamples.push({ offset, size, fromMs, toMs });
        offset += size;
      }
      if (chunkSamples.length) {
        const first = chunkSamples[0];
        const last = chunkSamples.at(-1);
        const rangeStart = first.offset;
        const rangeEnd = last.offset + last.size - 1;
        if (last.offset + last.size > first.offset) {
          chunks.push({ start: rangeStart, end: rangeEnd, samples: chunkSamples });
        }
        for (const sample of chunkSamples) samples.push(sample);
      }
    }
    if (!samples.length) continue;
    return { codec, handler, timescale, samples, chunks };
  }
  return null;
}

async function fetchRange(url, headers, start, end, { fetchImpl = globalThis.fetch, signal, timeoutMs = 30000 } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetchImpl(url, {
    headers: { ...headers, Range: `bytes=${start}-${end}` },
    redirect: 'follow',
    signal: requestSignal
  });
  if (!response.ok) {
    await response.body?.cancel?.();
    throw new Error(`夸克字幕读取失败（HTTP ${response.status}）。`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const contentRange = response.headers.get('content-range') || '';
  const total = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(contentRange)?.[1];
  return { buffer, total: total ? Number(total) : null };
}

async function readBoxAt(url, headers, offset, options) {
  const { buffer } = await fetchRange(url, headers, offset, offset + 15, options);
  return readBoxHeader(buffer, 0);
}

async function fetchMoovBuffer(url, headers, options) {
  const head = await fetchRange(url, headers, 0, 65535, options);
  const total = head.total;
  if (!total) throw new Error('夸克片源没有返回文件大小，无法读取字幕。');
  let pos = 0;
  while (pos + 8 <= total) {
    const header = readBoxHeader(head.buffer, pos);
    let box = header;
    if (!box || pos > 65520) box = await readBoxAt(url, headers, pos, options);
    if (!box) break;
    if (box.type === 'moov') {
      if (box.size > MAX_MOOV_BYTES) throw new Error('夸克片源索引过大，无法解析字幕。');
      const data = await fetchRange(url, headers, pos, pos + box.size - 1, options);
      return data.buffer.subarray(0, box.size);
    }
    if (box.size <= 0) break;
    pos += box.size;
    if (pos >= total) break;
    // 大 mdat 后面通常是尾部 moov：直接看文件末尾。
    if (box.type === 'mdat' && total - pos > 65536) {
      const tailStart = Math.max(0, total - 65536);
      const tail = await fetchRange(url, headers, tailStart, total - 1, options);
      for (let i = tail.buffer.length - 8; i >= 0; i -= 1) {
        if (tail.buffer.toString('latin1', i + 4, i + 8) !== 'moov') continue;
        const candidate = readBoxHeader(tail.buffer, i);
        if (!candidate || candidate.size > MAX_MOOV_BYTES) continue;
        const boxOffset = tailStart + i;
        if (boxOffset + candidate.size !== total) continue;
        const data = await fetchRange(url, headers, boxOffset, total - 1, options);
        return data.buffer;
      }
      break;
    }
  }
  throw new Error('夸克片源没有找到 MP4 moov 索引。');
}

export async function extractQuarkSubtitles({ streamUrl, cookie }, {
  fetchImpl = globalThis.fetch, signal, concurrency = 20
} = {}) {
  if (!streamUrl || !cookie) throw new Error('缺少夸克片源地址或登录 cookie。');
  const headers = quarkUpstreamHeaders({ cookie });
  const moov = await fetchMoovBuffer(streamUrl, headers, { fetchImpl, signal, timeoutMs: 30000 });
  const track = parseMovTextTrack(moov);
  if (!track) return { status: 'no_subtitles', cues: [], vtt: '', stats: { chunks: 0, bytes: 0 } };
  const results = new Map();
  let cursor = 0;
  let bytesFetched = 0;
  async function worker() {
    while (cursor < track.chunks.length) {
      const index = cursor;
      cursor += 1;
      const chunk = track.chunks[index];
      const { buffer } = await fetchRange(streamUrl, headers, chunk.start, chunk.end, { fetchImpl, signal, timeoutMs: 30000 });
      bytesFetched += buffer.length;
      results.set(index, buffer);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, track.chunks.length)) }, () => worker()));
  const cues = [];
  for (let ci = 0; ci < track.chunks.length; ci += 1) {
    const chunk = track.chunks[ci];
    const buffer = results.get(ci);
    if (!buffer) continue;
    for (const sample of chunk.samples) {
      const start = sample.offset - chunk.start;
      const end = start + sample.size;
      if (start < 0 || end > buffer.length || end <= start) continue;
      const text = decodeTx3gSample(buffer.subarray(start, end));
      if (!text || sample.toMs <= sample.fromMs) continue;
      cues.push({ fromMs: sample.fromMs, toMs: sample.toMs, text });
    }
  }
  cues.sort((a, b) => a.fromMs - b.fromMs || a.toMs - b.toMs);
  const vtt = cuesToWebVtt(cues);
  return {
    status: cues.length ? 'ready' : 'empty',
    cues,
    vtt,
    stats: { chunks: track.chunks.length, bytes: bytesFetched }
  };
}

function vttTime(ms) {
  const value = Math.max(0, Math.round(ms));
  const hours = Math.floor(value / 3_600_000);
  const minutes = Math.floor((value % 3_600_000) / 60_000);
  const seconds = Math.floor((value % 60_000) / 1000);
  const millis = value % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

export function cuesToWebVtt(cues) {
  const lines = ['WEBVTT', ''];
  for (const cue of cues) {
    lines.push(`${vttTime(cue.fromMs)} --> ${vttTime(cue.toMs)}`);
    lines.push(cue.text);
    lines.push('');
  }
  return lines.join('\n');
}

export function cuesInRange(cues, fromMs, toMs) {
  const start = Math.max(0, Number(fromMs) || 0);
  const end = Math.max(start, Number(toMs) || 0);
  return (Array.isArray(cues) ? cues : []).filter(cue => cue.fromMs >= start && cue.fromMs <= end);
}

export function createQuarkDialogueStore(directory) {
  const memory = new Map();
  function cachePath(id) {
    return `${directory}/${id}.json`;
  }
  async function read(id) {
    if (memory.has(id)) return memory.get(id);
    try {
      const parsed = JSON.parse(await readFile(cachePath(id), 'utf8'));
      if (!Array.isArray(parsed?.cues)) return null;
      memory.set(id, parsed);
      return parsed;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }
  async function write(id, payload) {
    const value = { version: 1, id, ...payload };
    await mkdir(dirname(cachePath(id)), { recursive: true });
    const temporary = cachePath(id) + '.tmp';
    await writeFile(temporary, JSON.stringify(value) + '\n', 'utf8');
    await rename(temporary, cachePath(id));
    memory.set(id, value);
    return value;
  }
  async function list() {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    const out = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = /^([a-f0-9]{24})\.json$/.exec(entry.name);
      if (!match) continue;
      const info = await stat(cachePath(match[1])).catch(() => null);
      if (info?.isFile()) out.push({ id: match[1], bytes: info.size });
    }
    return out;
  }
  async function remove(id) {
    if (!/^[a-f0-9]{24}$/.test(String(id))) throw new TypeError('字幕缓存 ID 无效。');
    memory.delete(id);
    await rm(cachePath(id), { force: true });
  }
  return { read, write, list, remove };
}
