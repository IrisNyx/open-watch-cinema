// 解析 MP4 moov 里的音轨信息，生成“只启用所选音轨”的字节补丁。
// Safari/iPad 会把所有 enabled/default 音轨混音播放；服务端在转发流时把非所选音轨的
// tkhd enabled 标志清掉，前端再用 /api/media/:id/audio-tracks 提供音轨下拉选择。
import { open } from 'node:fs/promises';
import { Transform } from 'node:stream';

const MAX_MOOV_BYTES = 64 * 1024 * 1024;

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
  return { size, type, headerSize, start: offset, dataStart: offset + headerSize, end: offset + size };
}

function childBoxes(buffer, start, end) {
  const out = [];
  let offset = start;
  while (offset + 8 <= end) {
    const box = readBoxHeader(buffer, offset);
    if (!box || box.end > end) break;
    out.push(box);
    offset = box.end;
  }
  return out;
}

function childBox(buffer, parent, type) {
  return childBoxes(buffer, parent.dataStart, parent.end).find((box) => box.type === type) || null;
}

function decodeLanguage(buffer, mdhd) {
  if (!mdhd) return 'und';
  const version = buffer[mdhd.dataStart];
  const languageOffset = mdhd.dataStart + (version === 1 ? 4 + 8 + 8 + 4 + 8 : 4 + 4 + 4 + 4 + 4);
  if (languageOffset + 2 > mdhd.end) return 'und';
  const code = buffer.readUInt16BE(languageOffset);
  if (!code) return 'und';
  const chars = [(code >> 10) & 31, (code >> 5) & 31, code & 31]
    .map((value) => String.fromCharCode(96 + value))
    .join('');
  return /^[a-z]{3}$/.test(chars) ? chars : 'und';
}

function parseChannels(buffer, stsd) {
  if (!stsd || stsd.dataStart + 36 > stsd.end) return null;
  const entryStart = stsd.dataStart + 8;
  if (entryStart + 26 > stsd.end) return null;
  const channels = buffer.readUInt16BE(entryStart + 24);
  return channels > 0 ? channels : null;
}

export function parseAudioTracksFromMoov(buffer, moovStart) {
  const roots = childBoxes(buffer, 0, buffer.length);
  const moov = roots.find((box) => box.type === 'moov');
  if (!moov) throw new Error('未找到 MP4 moov 索引。');
  const tracks = [];
  for (const trak of childBoxes(buffer, moov.dataStart, moov.end).filter((box) => box.type === 'trak')) {
    const tkhd = childBox(buffer, trak, 'tkhd');
    const mdia = childBox(buffer, trak, 'mdia');
    if (!tkhd || !mdia) continue;
    const hdlr = childBox(buffer, mdia, 'hdlr');
    if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;
    const handler = buffer.toString('latin1', hdlr.dataStart + 8, hdlr.dataStart + 12);
    if (handler !== 'soun') continue;
    const mdhd = childBox(buffer, mdia, 'mdhd');
    const minf = childBox(buffer, mdia, 'minf');
    const stbl = minf ? childBox(buffer, minf, 'stbl') : null;
    const stsd = stbl ? childBox(buffer, stbl, 'stsd') : null;
    const version = buffer[tkhd.dataStart];
    const flags = buffer.readUIntBE(tkhd.dataStart + 1, 3);
    const trackId = buffer.readUInt32BE(tkhd.dataStart + (version === 1 ? 4 + 16 : 4 + 8));
    const alternateGroupOffset = tkhd.dataStart + (version === 1 ? 46 : 34);
    const alternateGroup = alternateGroupOffset + 2 <= tkhd.end
      ? buffer.readUInt16BE(alternateGroupOffset) : 0;
    tracks.push({
      index: tracks.length,
      trackId,
      language: decodeLanguage(buffer, mdhd),
      channels: parseChannels(buffer, stsd),
      originalFlags: flags,
      alternateGroup,
      // tkhd flags 的 3 个字节与 alternate_group 在 moov 内的绝对位置（moovStart 为 moov 盒在文件中的偏移）
      flagsOffset: moovStart + tkhd.dataStart + 1,
      alternateGroupOffset: moovStart + alternateGroupOffset
    });
  }
  return tracks;
}

async function inspectMp4AudioTracks({ size, readRange }) {
  if (!Number.isSafeInteger(size) || size < 16) throw new Error('MP4 文件大小无效。');
  let offset = 0;
  while (offset + 8 <= size) {
    const header = await readRange(offset, 16);
    let boxSize = header.readUInt32BE(0);
    const type = header.toString('latin1', 4, 8);
    let headerSize = 8;
    if (boxSize === 1) {
      boxSize = Number(header.readBigUInt64BE(8));
      headerSize = 16;
    } else if (boxSize === 0) {
      boxSize = size - offset;
    }
    if (!Number.isSafeInteger(boxSize) || boxSize < headerSize) throw new Error('MP4 索引结构无效。');
    if (type === 'moov') {
      if (boxSize > MAX_MOOV_BYTES) throw new Error('MP4 moov 索引过大。');
      const moov = await readRange(offset, boxSize);
      if (moov.length !== boxSize) throw new Error('MP4 moov 索引读取不完整。');
      return parseAudioTracksFromMoov(moov, offset);
    }
    offset += boxSize;
  }
  throw new Error('未找到 MP4 moov 索引。');
}

export async function inspectLocalMp4AudioTracks(filePath) {
  const handle = await open(filePath, 'r');
  try {
    const info = await handle.stat();
    const readRange = async (offset, length) => {
      const buffer = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
        if (!bytesRead) break;
        filled += bytesRead;
      }
      return buffer.subarray(0, filled);
    };
    return await inspectMp4AudioTracks({ size: Number(info.size), readRange });
  } finally {
    await handle.close();
  }
}

export async function inspectRemoteMp4AudioTracks({ url, headers, size, fetchImpl = globalThis.fetch }) {
  if (!Number.isSafeInteger(Number(size)) || Number(size) <= 0) throw new Error('远程 MP4 大小未知。');
  const readRange = async (offset, length) => {
    const end = offset + length - 1;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { ...headers, Range: `bytes=${offset}-${end}` },
      redirect: 'follow',
      signal: AbortSignal.timeout(30000)
    });
    if (![200, 206].includes(response.status)) {
      await response.body?.cancel?.();
      throw new Error(`读取 MP4 索引失败（HTTP ${response.status}）。`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (response.status === 200) {
      if (buffer.length < offset + length) throw new Error('远程 MP4 索引读取不完整。');
      return buffer.subarray(offset, offset + length);
    }
    if (buffer.length < length) throw new Error('远程 MP4 索引读取不完整。');
    return buffer.subarray(0, length);
  };
  return inspectMp4AudioTracks({ size: Number(size), readRange });
}

export function buildAudioTrackPatches(tracks, selectedIndex = 0) {
  if (!Array.isArray(tracks) || tracks.length <= 1) return [];
  const selected = Math.min(Math.max(0, Number(selectedIndex) || 0), tracks.length - 1);
  return tracks.flatMap((track, index) => {
    const flags = index === selected
      ? (Number(track.originalFlags) | 1)
      : (Number(track.originalFlags) & ~1);
    const patches = [{
      offset: track.flagsOffset,
      bytes: Buffer.from([(flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff])
    }];
    // Safari/AVFoundation 会把同属多个 alternate_group 的已启用音轨混播；统一成 1 组让音轨互斥。
    if (Number.isSafeInteger(track.alternateGroupOffset)) {
      patches.push({ offset: track.alternateGroupOffset, bytes: Buffer.from([0, 1]) });
    }
    return patches;
  });
}

export function applyBytePatches(buffer, absoluteStart, patches) {
  if (!Array.isArray(patches) || !patches.length) return buffer;
  for (const patch of patches) {
    if (!patch?.bytes) continue;
    for (let index = 0; index < patch.bytes.length; index += 1) {
      const position = patch.offset + index;
      if (position >= absoluteStart && position < absoluteStart + buffer.length) {
        buffer[position - absoluteStart] = patch.bytes[index];
      }
    }
  }
  return buffer;
}

export function createPatchTransform(startOffset, patches) {
  const active = Array.isArray(patches)
    ? patches.filter((patch) => patch?.bytes).map((patch) => ({
      offset: patch.offset,
      end: patch.offset + patch.bytes.length,
      bytes: patch.bytes
    }))
    : [];
  let position = startOffset;
  return new Transform({
    transform(chunk, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const chunkEnd = position + buffer.length;
      const overlaps = active.some((patch) => patch.end > position && patch.offset < chunkEnd);
      if (overlaps) {
        const copy = Buffer.from(buffer);
        applyBytePatches(copy, position, active);
        position = chunkEnd;
        callback(null, copy);
      } else {
        position = chunkEnd;
        callback(null, chunk);
      }
    }
  });
}
