// 存储总览与缓存清理的底层文件系统工具。
// 只统计/清理影院明确标记为可重建的目录；不触碰影片源文件、字幕和 SQLite 记录。
import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const DOWNLOAD_TEMP_PREFIX = '.cinema-download-';

async function treeUsage(path) {
  let file;
  try {
    file = await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return { bytes: 0, files: 0 };
    throw error;
  }
  if (!file.isDirectory()) return { bytes: file.isFile() ? file.size : 0, files: file.isFile() ? 1 : 0 };
  let bytes = 0;
  let files = 0;
  for (const entry of await readdir(path)) {
    const child = await treeUsage(join(path, entry));
    bytes += child.bytes;
    files += child.files;
  }
  return { bytes, files };
}

export async function directoryUsage(path) {
  return treeUsage(path);
}

export async function tempDownloadUsage(mediaRoot) {
  let entries = [];
  try {
    entries = await readdir(mediaRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return { bytes: 0, dirs: 0 };
    throw error;
  }
  let bytes = 0;
  let dirs = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(DOWNLOAD_TEMP_PREFIX)) continue;
    const usage = await treeUsage(join(mediaRoot, entry.name));
    bytes += usage.bytes;
    dirs += 1;
  }
  return { bytes, dirs };
}

// 仅删除残留的 .cinema-download-* 临时下载目录；不带任何源文件判断，调用方需确认当前没有活动的下载任务。
export async function removeTempDownloadDirs(mediaRoot) {
  let entries = [];
  try {
    entries = await readdir(mediaRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return { bytes: 0, dirs: 0 };
    throw error;
  }
  let bytes = 0;
  let dirs = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(DOWNLOAD_TEMP_PREFIX)) continue;
    const path = join(mediaRoot, entry.name);
    const usage = await treeUsage(path);
    await rm(path, { recursive: true, force: true });
    bytes += usage.bytes;
    dirs += 1;
  }
  return { bytes, dirs };
}
