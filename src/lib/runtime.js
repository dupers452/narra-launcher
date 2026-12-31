'use strict';

/**
 * Загрузка официальных сред выполнения Java от Mojang.
 * Используется, когда для версии Minecraft нужна Java новее, чем найденная в системе
 * (например, Java 25 для Minecraft 26.x). Файлы берутся только с серверов Mojang.
 */

const path = require('node:path');
const fsp = require('node:fs/promises');
const {
  ensureDir,
  exists,
  readJson,
  writeJson,
  downloadJson,
  downloadFile,
  mapLimit,
  abortError,
} = require('./util');

const RUNTIME_INDEX_URL = 'https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json';
const INDEX_TTL_MS = 24 * 60 * 60 * 1000;

function platformKey() {
  if (process.platform === 'win32') {
    if (process.arch === 'arm64') return 'windows-arm64';
    if (process.arch === 'ia32') return 'windows-x86';
    return 'windows-x64';
  }
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'mac-os-arm64' : 'mac-os';
  return 'linux';
}

function javaExeName() {
  return process.platform === 'win32' ? 'java.exe' : 'java';
}

function runtimeExePath(gameDir, component) {
  return path.join(gameDir, 'runtime', component, 'bin', javaExeName());
}

async function getRuntimeIndex(cacheDir, signal) {
  const file = path.join(cacheDir, 'java-runtime-index.json');
  const cached = await readJson(file, null);
  if (cached && cached.data && Date.now() - cached.fetchedAt < INDEX_TTL_MS) return cached.data;
  try {
    const data = await downloadJson(RUNTIME_INDEX_URL, { signal });
    await writeJson(file, { fetchedAt: Date.now(), data });
    return data;
  } catch (err) {
    if (signal && signal.aborted) throw err;
    if (cached && cached.data) return cached.data;
    throw new Error(`Не удалось получить список сред выполнения Java: ${err.message}`);
  }
}

/**
 * Проверяет, установлена ли среда выполнения, и при необходимости скачивает её.
 * @returns {Promise<{path: string, component: string, version: string|null, downloaded: boolean}>}
 */
async function ensureRuntime({ component, gameDir, cacheDir, signal, onProgress = null, timeoutMs = 90000 }) {
  if (!component || !/^[a-z0-9-]+$/i.test(component)) {
    throw new Error('Некорректное имя компонента Java');
  }
  const runtimeDir = path.resolve(gameDir, 'runtime', component);
  const exePath = path.join(runtimeDir, 'bin', javaExeName());
  if (await exists(exePath)) {
    return { path: exePath, component, version: null, downloaded: false };
  }

  const report = (payload) => {
    if (onProgress) onProgress(payload);
  };
  const checkAbort = () => {
    if (signal && signal.aborted) throw abortError();
  };

  report({ percent: null, detail: 'Получение описания Java…' });
  const index = await getRuntimeIndex(cacheDir, signal);
  checkAbort();
  const platform = platformKey();
  const list = index && index[platform] && index[platform][component];
  if (!Array.isArray(list) || !list.length || !list[0] || !list[0].manifest || !list[0].manifest.url) {
    throw new Error(`Mojang не предоставляет компонент Java «${component}» для платформы ${platform}`);
  }
  const info = list[0];
  const versionName = (info.version && info.version.name) || null;

  report({ percent: null, detail: 'Загрузка манифеста Java…' });
  const manifest = await downloadJson(info.manifest.url, { signal, timeoutMs });
  checkAbort();

  const files = Object.entries((manifest && manifest.files) || {});
  const tasks = [];
  for (const [rel, meta] of files) {
    if (!meta || meta.type !== 'file') continue;
    const raw = meta.downloads && meta.downloads.raw;
    if (!raw || !raw.url) continue;
    const dest = path.resolve(runtimeDir, rel);
    if (!dest.startsWith(runtimeDir + path.sep)) continue; // защита от выхода за пределы папки
    tasks.push({
      rel,
      dest,
      url: raw.url,
      sha1: raw.sha1 || null,
      size: raw.size || null,
      executable: Boolean(meta.executable),
    });
  }
  if (!tasks.length) throw new Error('Манифест Java не содержит файлов для загрузки');

  const totalBytes = tasks.reduce((sum, t) => sum + (t.size || 0), 0);
  let doneBytes = 0;
  let filesDone = 0;
  let lastEmit = 0;
  let lastBytes = 0;

  const emit = (force) => {
    const now = Date.now();
    if (!force && now - lastEmit < 180 && doneBytes - lastBytes < 400 * 1024) return;
    lastEmit = now;
    lastBytes = doneBytes;
    const percent = totalBytes > 0 ? Math.min(99.5, Math.round((doneBytes / totalBytes) * 1000) / 10) : Math.round((filesDone / tasks.length) * 1000) / 10;
    report({
      percent,
      bytesDone: doneBytes,
      bytesTotal: totalBytes,
      detail: `Загрузка Java ${versionName || component}`,
    });
  };

  await ensureDir(runtimeDir);
  emit(true);
  await mapLimit(tasks, 6, async (task) => {
    checkAbort();
    let prevBytes = 0;
    await downloadFile(task.url, task.dest, {
      sha1: task.sha1,
      size: task.size,
      signal,
      timeoutMs,
      onBytes: (delta) => {
        const next = Math.max(0, prevBytes + delta);
        doneBytes += next - prevBytes;
        prevBytes = next;
        emit(false);
      },
    });
    if (task.executable && process.platform !== 'win32') {
      await fsp.chmod(task.dest, 0o755).catch(() => {});
    }
    filesDone += 1;
    emit(false);
  });
  checkAbort();

  if (!(await exists(exePath))) {
    throw new Error(`После загрузки Java не найден исполняемый файл ${path.basename(exePath)}`);
  }
  report({ percent: 100, bytesDone: totalBytes, bytesTotal: totalBytes, detail: `Java ${versionName || component} готова` });
  return { path: exePath, component, version: versionName, downloaded: true, files: tasks.length, bytes: totalBytes };
}

module.exports = {
  RUNTIME_INDEX_URL,
  platformKey,
  runtimeExePath,
  ensureRuntime,
};
