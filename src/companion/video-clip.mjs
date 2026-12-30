import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// 把本地原片的一小段切成适合模型看的低码率 mp4（含音轨）。
export function videoClipArgs({ input, output, fromMs, toMs, height = 480, fps = 8 }) {
  const startSec = Math.max(0, fromMs) / 1000;
  const durationSec = Math.max(0, toMs - fromMs) / 1000;
  if (!Number.isFinite(startSec) || !Number.isFinite(durationSec) || durationSec <= 0) {
    throw new RangeError('视频片段时长必须大于 0。');
  }
  const h = Math.max(144, Math.round(height / 2) * 2);
  const rate = Math.max(1, Math.round(fps));
  return [
    '-nostdin', '-v', 'error',
    '-ss', startSec.toFixed(3),
    '-i', input,
    '-t', durationSec.toFixed(3),
    '-vf', `fps=${rate},scale=-2:${h}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k', '-ac', '1',
    '-movflags', '+faststart',
    '-y', output
  ];
}

export async function extractVideoClip({
  input, fromMs, toMs, height = 480, fps = 8, timeoutMs = 20000, runner = execFileAsync
}) {
  if (!input) throw new Error('缺少原片路径。');
  const dir = await mkdtemp(join(tmpdir(), 'owc-companion-clip-'));
  const output = join(dir, 'clip.mp4');
  try {
    const args = videoClipArgs({ input, output, fromMs, toMs, height, fps });
    await runner('ffmpeg', args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true });
    const buffer = await readFile(output);
    if (!buffer.length) throw new Error('ffmpeg 生成了空片段。');
    return buffer;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function formatFilmTime(ms) {
  const value = Math.max(0, Math.trunc(Number(ms) || 0));
  const seconds = Math.floor(value / 1000);
  const clock = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  return value % 1000 ? clock + '.' + String(value % 1000).padStart(3, '0') : clock;
}
