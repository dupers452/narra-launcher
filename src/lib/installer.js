'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const {
  ensureDir,
  exists,
  readJson,
  writeJson,
  fetchWithRetry,
  downloadJson,
  downloadFile,
  mavenToPath,
  rulesAllow,
  classifierArchAllowed,
  osName,
  osArch,
  mapLimit,
  abortError,
  isAbort,
} = require('./util');
const mojang = require('./mojang');
const fabric = require('./fabric');
const forge = require('./forge');

const RESOURCES_URL = 'https://resources.download.minecraft.net';

/* ---------------- minimal zip reader (stored / deflate) ---------------- */

async function readZip(zipPath) {
  const buf = await fsp.readFile(zipPath);
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error(`Некорректный zip-архив: ${path.basename(zipPath)}`);
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    entries.push({ name, method, compSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return { buf, entries };
}

function readZipEntry(zip, entry) {
  const lo = entry.localOffset;
  if (lo + 30 > zip.buf.length || zip.buf.readUInt32LE(lo) !== 0x04034b50) return null;
  const nameLen = zip.buf.readUInt16LE(lo + 26);
  const extraLen = zip.buf.readUInt16LE(lo + 28);
  const start = lo + 30 + nameLen + extraLen;
  const data = zip.buf.subarray(start, start + entry.compSize);
  if (entry.method === 0) return data;
  if (entry.method === 8) {
    try {
      return zlib.inflateRawSync(data);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Распаковывает нативные библиотеки из jar в указанную папку (плоская структура).
 */
async function extractNativesFromJar(jarPath, nativesDir, exclude = []) {
  if (!(await exists(jarPath))) throw new Error(`Не найден файл нативных библиотек: ${path.basename(jarPath)}`);
  const zip = await readZip(jarPath);
  await ensureDir(nativesDir);
  const excludeRegexes = exclude.map((pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`));
  const extracted = [];
  for (const entry of zip.entries) {
    if (entry.name.endsWith('/') || entry.name.endsWith('\\')) continue;
    if (entry.name.startsWith('META-INF/')) continue;
    if (excludeRegexes.some((re) => re.test(entry.name))) continue;
    const base = path.basename(entry.name.replace(/\\/g, '/'));
    if (!base || base === 'MANIFEST.MF') continue;
    // Распаковываем только бинарные библиотеки (пропускаем .sha1, .git, .pdb и прочее)
    if (!/\.(dll|so(\.\d+)*|dylib|jnilib)$/i.test(base)) continue;
    const data = readZipEntry(zip, entry);
    if (!data) continue;
    await fsp.writeFile(path.join(nativesDir, base), data);
    extracted.push(base);
  }
  return extracted;
}

/* ---------------- library resolution ---------------- */

function nativeClassifier(lib) {
  if (!lib.natives) return null;
  const template = lib.natives[osName()];
  if (!template) return null;
  return template.replace('${arch}', process.arch === 'ia32' ? '32' : '64');
}

function isLegacyNativeLib(lib) {
  return Boolean(lib.natives) || /:natives-/.test(lib.name || '');
}

function libraryArtifact(lib) {
  const art = lib.downloads && lib.downloads.artifact;
  if (art && art.url) {
    return { rel: art.path || mavenToPath(lib.name), url: art.url, sha1: art.sha1 || null, size: art.size || null };
  }
  if (lib.name) {
    const rel = mavenToPath(lib.name);
    if (rel) {
      const base = lib.url || 'https://libraries.minecraft.net/';
      return { rel, url: base.replace(/\/?$/, '/') + rel, sha1: lib.sha1 || null, size: lib.size || null };
    }
  }
  return null;
}

/**
 * Каталог, куда игра ожидает распакованные нативы: значение -Djava.library.path
 * из аргументов JVM (в новых версиях это natives/java, в старых — natives).
 */
function resolveNativeLibDir(versionJson, nativesDir) {
  const root = path.resolve(nativesDir);
  const entries = (versionJson && versionJson.arguments && versionJson.arguments.jvm) || [];
  for (const raw of entries) {
    const values = typeof raw === 'string' ? [raw] : raw && raw.value !== undefined ? (Array.isArray(raw.value) ? raw.value : [raw.value]) : [];
    for (const value of values) {
      if (typeof value !== 'string' || !value.startsWith('-Djava.library.path=')) continue;
      const candidate = value.slice('-Djava.library.path='.length).split(path.delimiter).find(Boolean);
      if (!candidate) continue;
      const resolved = path.resolve(candidate.replace(/\$\{natives_directory\}/g, nativesDir));
      if (resolved === root || resolved.startsWith(root + path.sep)) return resolved;
    }
  }
  return root;
}

/**
 * Формирует список задач установки для версии (без учёта скачивания ассетов).
 */
function buildLibraryTasks(versionJson, gameDir, versionId) {
  const libDir = path.join(gameDir, 'libraries');
  const nativesDir = resolveNativeLibDir(versionJson, path.join(gameDir, 'versions', versionId, 'natives'));
  const tasks = [];
  const seen = new Set();

  for (const lib of versionJson.libraries || []) {
    if (!rulesAllow(lib.rules)) continue;

    const classifier = nativeClassifier(lib);
    if (classifier) {
      if (!classifierArchAllowed(classifier)) continue;
      const dl = lib.downloads && lib.downloads.classifiers && lib.downloads.classifiers[classifier];
      if (!dl || !dl.url) continue;
      const rel = dl.path || mavenToPath(`${lib.name}:${classifier}`);
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      tasks.push({
        kind: 'native',
        rel,
        url: dl.url,
        sha1: dl.sha1 || null,
        size: dl.size || null,
        dest: path.join(libDir, rel),
        extract: { dir: nativesDir, exclude: (lib.extract && lib.extract.exclude) || [] },
      });
      continue;
    }

    const art = libraryArtifact(lib);
    if (!art || !art.rel || seen.has(art.rel)) continue;
    seen.add(art.rel);
    if (isLegacyNativeLib(lib) && /:natives-/.test(lib.name || '')) {
      // например org.lwjgl:lwjgl:3.3.1:natives-windows-x86 — берём только вариант своей архитектуры
      if (!classifierArchAllowed((lib.name || '').split(':').pop())) continue;
      tasks.push({
        kind: 'native',
        rel: art.rel,
        url: art.url,
        sha1: art.sha1,
        size: art.size,
        dest: path.join(libDir, art.rel),
        extract: { dir: nativesDir, exclude: (lib.extract && lib.extract.exclude) || [] },
      });
    } else {
      tasks.push({
        kind: 'library',
        rel: art.rel,
        url: art.url,
        sha1: art.sha1,
        size: art.size,
        dest: path.join(libDir, art.rel),
      });
    }
  }
  return tasks;
}

/* ---------------- install ---------------- */

function makeProgressReporter(onProgress, id) {
  let last = 0;
  let lastBytes = 0;
  return function report(payload) {
    if (!onProgress) return;
    const now = Date.now();
    const phaseDone = payload.force || payload.phase !== 'download';
    if (!phaseDone && now - last < 120 && payload.bytesDone - lastBytes < 512 * 1024) return;
    last = now;
    lastBytes = payload.bytesDone;
    onProgress({ id, ...payload });
  };
}

/**
 * Устанавливает ванильную версию Minecraft: client jar, библиотеки, нативы, ассеты.
 */
async function installVersion({ versionId, entry, gameDir, cacheDir, onProgress, signal }) {
  const report = makeProgressReporter(onProgress, versionId);
  const versionDir = path.join(gameDir, 'versions', versionId);
  const checkAbort = () => {
    if (signal && signal.aborted) throw abortError();
  };

  const simple = async (phase, detail) => report({ phase, percent: null, detail, force: true });
  await simple('metadata', 'Получение описания версии…');
  const versionJson = await mojang.getVersionJson(cacheDir, entry, { signal });
  checkAbort();
  await ensureDir(versionDir);

  // --- список задач
  const tasks = [];
  const client = versionJson.downloads && versionJson.downloads.client;
  if (client && client.url) {
    tasks.push({
      kind: 'client',
      rel: `${versionId}.jar`,
      url: client.url,
      sha1: client.sha1 || null,
      size: client.size || null,
      dest: path.join(versionDir, `${versionId}.jar`),
    });
  }
  const libraryTasks = buildLibraryTasks(versionJson, gameDir, versionId);
  tasks.push(...libraryTasks);

  // --- ассеты
  const assetIndexInfo = versionJson.assetIndex || (versionJson.downloads && versionJson.downloads.assetIndex);
  const assetIndexId = (assetIndexInfo && assetIndexInfo.id) || versionJson.assets || null;
  const assetsDir = path.join(gameDir, 'assets');
  const assetTasks = [];
  if (assetIndexInfo && assetIndexInfo.url) {
    await simple('assets', 'Индекс ресурсов…');
    await ensureDir(path.join(assetsDir, 'indexes'));
    const indexFile = path.join(assetsDir, 'indexes', `${assetIndexId}.json`);
    // Индекс мог остаться от прерванной установки: всегда строим список ассетов заново,
    // уже скачанные файлы будут пропущены в downloadFile.
    let indexJson = await readJson(indexFile, null);
    if (!indexJson || typeof indexJson !== 'object') {
      checkAbort();
      indexJson = await downloadJson(assetIndexInfo.url, { signal });
      await writeJson(indexFile, indexJson);
    }
    const objects = indexJson.objects || {};
    const seen = new Set();
    for (const obj of Object.values(objects)) {
      if (!obj || !obj.hash || seen.has(obj.hash)) continue;
      seen.add(obj.hash);
      const prefix = obj.hash.slice(0, 2);
      assetTasks.push({
        kind: 'asset',
        rel: `${prefix}/${obj.hash}`,
        url: `${RESOURCES_URL}/${prefix}/${obj.hash}`,
        sha1: obj.hash,
        size: obj.size || null,
        dest: path.join(assetsDir, 'objects', prefix, obj.hash),
      });
    }
  }

  const allTasks = [...tasks, ...assetTasks];
  const totalBytes = allTasks.reduce((sum, t) => sum + (t.size || 0), 0);
  const bytesByTask = new Map();
  let bytesDone = 0;
  let tasksDone = 0;

  const emitProgress = (phase, extra = {}) => {
    const percent = totalBytes > 0 ? Math.min(99.5, (bytesDone / totalBytes) * 100) : (allTasks.length ? (tasksDone / allTasks.length) * 100 : 0);
    report({
      phase,
      percent: Math.round(percent * 10) / 10,
      bytesDone,
      bytesTotal: totalBytes,
      tasksDone,
      tasksTotal: allTasks.length,
      ...extra,
    });
  };

  const processTask = async (task) => {
    checkAbort();
    const onBytes = (delta) => {
      const prev = bytesByTask.get(task) || 0;
      const next = Math.max(0, prev + delta);
      bytesDone += next - prev;
      bytesByTask.set(task, next);
    };
    await downloadFile(task.url, task.dest, { sha1: task.sha1, size: task.size, signal, onBytes });
    if (task.extract) {
      await extractNativesFromJar(task.dest, task.extract.dir, task.extract.exclude);
    }
    tasksDone += 1;
    if (task.kind === 'native') emitProgress('libraries', { detail: 'Нативные библиотеки' });
    else if (task.kind === 'asset') emitProgress('assets', { detail: 'Ресурсы игры' });
    else emitProgress('libraries', { detail: task.kind === 'client' ? 'Клиент игры' : 'Библиотеки' });
  };

  // Запускаем клиент и библиотеки первыми, затем ассеты.
  emitProgress('libraries', { detail: 'Клиент и библиотеки', force: true });
  await mapLimit(allTasks, 8, processTask);
  checkAbort();

  await simple('finishing', 'Завершение установки…');
  await extractNativesForVersion(versionJson, gameDir, versionId);
  await writeJson(path.join(versionDir, `${versionId}.json`), versionJson);
  await ensureDir(resolveNativeLibDir(versionJson, path.join(versionDir, 'natives')));
  report({
    phase: 'done',
    percent: 100,
    bytesDone: totalBytes || bytesDone,
    bytesTotal: totalBytes || bytesDone,
    tasksDone: allTasks.length,
    tasksTotal: allTasks.length,
    detail: 'Готово',
    done: true,
    force: true,
  });
  return { versionId, files: allTasks.length, bytes: totalBytes };
}

/**
 * Повторная распаковка нативов для произвольной версии (например, перед запуском
 * версии, установленной другим лаунчером).
 */
async function extractNativesForVersion(versionJson, gameDir, versionId) {
  const nativesDir = resolveNativeLibDir(versionJson, path.join(gameDir, 'versions', versionId, 'natives'));
  const libDir = path.join(gameDir, 'libraries');
  const done = new Set();
  for (const lib of versionJson.libraries || []) {
    if (!rulesAllow(lib.rules)) continue;
    if (!isLegacyNativeLib(lib)) continue;
    const classifier = nativeClassifier(lib);
    const nativeName = (lib.name || '').split(':').pop();
    if (/:natives-/.test(lib.name || '')) {
      if (!classifierArchAllowed(nativeName)) continue;
    } else if (classifier && !classifierArchAllowed(classifier)) {
      continue;
    }
    let jarPath = null;
    if (classifier && lib.downloads && lib.downloads.classifiers && lib.downloads.classifiers[classifier]) {
      const dl = lib.downloads.classifiers[classifier];
      const rel = dl.path || mavenToPath(`${lib.name}:${classifier}`);
      if (rel) jarPath = path.join(libDir, rel);
    } else {
      const art = libraryArtifact(lib);
      if (art && art.rel) jarPath = path.join(libDir, art.rel);
    }
    if (!jarPath || done.has(jarPath) || !(await exists(jarPath))) continue;
    done.add(jarPath);
    await extractNativesFromJar(jarPath, nativesDir, (lib.extract && lib.extract.exclude) || []);
  }
}

/* ---------------- Fabric / Forge ---------------- */

/** Убирает id задания и флаг завершения из прогресса ванильной установки. */
function stripJobFields(payload) {
  const { id: _id, done: _done, versionId: _versionId, ...rest } = payload || {};
  return rest;
}

/** Пересылает прогресс ванильной установки в общий прогресс модовой установки (0…share%). */
function forwardVanillaProgress(report, share, label) {
  return (p) => {
    const rest = stripJobFields(p);
    if (rest.phase === 'done') return;
    const percent = typeof rest.percent === 'number' ? Math.round((rest.percent * share / 100) * 10) / 10 : null;
    report({
      ...rest,
      phase: 'libraries',
      percent,
      detail: rest.detail ? `${label}: ${rest.detail}` : label,
      force: rest.force,
    });
  };
}

/**
 * Устанавливает Fabric: ванильная версия (если ещё не установлена) + библиотеки Fabric
 * + профиль версии с inheritsFrom. Возвращает id установленной версии.
 */
async function installFabric({ gameVersion, loaderVersion, entry, gameDir, cacheDir, onProgress, signal }) {
  const jobId = `modded:fabric:${gameVersion}`;
  const report = makeProgressReporter(onProgress, jobId);
  const checkAbort = () => {
    if (signal && signal.aborted) throw abortError();
  };
  const simple = (phase, detail, extra = {}) => report({ phase, percent: null, detail, force: true, ...extra });

  await simple('metadata', 'Fabric: подготовка ванильной версии…');
  await installVersion({
    versionId: gameVersion,
    entry,
    gameDir,
    cacheDir,
    signal,
    onProgress: forwardVanillaProgress(report, 80, `Minecraft ${gameVersion}`),
  });
  checkAbort();

  let loader = typeof loaderVersion === 'string' ? loaderVersion.trim() : '';
  if (!loader) {
    await simple('metadata', 'Fabric: выбор версии загрузчика…');
    const loaders = await fabric.listLoaders(gameVersion, { signal });
    if (!loaders.length) throw new Error(`Fabric не поддерживает Minecraft ${gameVersion}`);
    loader = (loaders.find((l) => l.stable) || loaders[0]).version;
  }

  await simple('metadata', 'Fabric: получение профиля версии…');
  const profile = await fabric.getProfile(gameVersion, loader, { signal });
  checkAbort();
  const versionId = profile.id;

  // Библиотеки Fabric: обычные maven-артефакты с maven.fabricmc.net.
  const tasks = buildLibraryTasks(profile, gameDir, versionId).map((task) => ({ ...task, kind: 'library' }));
  const totalBytes = tasks.reduce((sum, t) => sum + (t.size || 0), 0);
  const bytesByTask = new Map();
  let bytesDone = 0;
  let done = 0;
  const emit = (force = false) => {
    let percent;
    if (totalBytes > 0) percent = 80 + (bytesDone / totalBytes) * 19.5;
    else percent = tasks.length ? 80 + (done / tasks.length) * 19.5 : 99;
    report({
      phase: 'libraries',
      percent: Math.round(Math.min(99.5, percent) * 10) / 10,
      bytesDone,
      bytesTotal: totalBytes,
      detail: 'Библиотеки Fabric',
      force,
    });
  };
  if (tasks.length) {
    emit(true);
    await mapLimit(tasks, 8, async (task) => {
      checkAbort();
      const onBytes = (delta) => {
        const prev = bytesByTask.get(task) || 0;
        const next = Math.max(0, prev + delta);
        bytesDone += next - prev;
        bytesByTask.set(task, next);
        emit(false);
      };
      await downloadFile(task.url, task.dest, { sha1: task.sha1, size: task.size, signal, onBytes });
      if (task.extract) await extractNativesFromJar(task.dest, task.extract.dir, task.extract.exclude);
      done += 1;
      emit(true);
    });
  }
  checkAbort();

  const versionDir = path.join(gameDir, 'versions', versionId);
  await ensureDir(versionDir);
  await writeJson(path.join(versionDir, `${versionId}.json`), profile);
  checkAbort();
  report({ phase: 'done', percent: 100, detail: 'Fabric установлен', done: true, force: true, versionId });
  return versionId;
}

async function listVersionSubdirs(gameDir) {
  try {
    const entries = await fsp.readdir(path.join(gameDir, 'versions'), { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

function runJavaInstaller(javaPath, args, { cwd, signal, onLine }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(javaPath, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(new Error(`Не удалось запустить установщик Forge: ${err.message}`));
      return;
    }
    let killed = false;
    const tail = [];
    const handleChunk = (chunk) => {
      for (const rawLine of chunk.toString('utf8').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        tail.push(line);
        if (tail.length > 40) tail.shift();
        if (onLine) onLine(line.slice(0, 160));
      }
    };
    if (child.stdout) child.stdout.on('data', handleChunk);
    if (child.stderr) child.stderr.on('data', handleChunk);

    const onAbort = () => {
      killed = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    child.on('error', (err) => {
      cleanup();
      reject(new Error(`Не удалось запустить установщик Forge: ${err.message}`));
    });
    child.on('exit', (code) => {
      cleanup();
      if (killed || (signal && signal.aborted)) {
        reject(abortError());
        return;
      }
      if (code === 0) {
        resolve({ tail });
        return;
      }
      const lines = tail.slice(-4).join(' | ');
      reject(new Error(`Установщик Forge завершился с кодом ${code}${lines ? `: ${lines}` : ''}`));
    });
  });
}

/**
 * Устанавливает Forge официальным установщиком в headless-режиме:
 * ванильная версия → forge-installer.jar → `--installClient <gameDir>`.
 * Возвращает id установленной версии (определяется по появившейся папке в versions).
 */
async function installForge({ gameVersion, forgeVersion, entry, gameDir, cacheDir, onProgress, signal, java }) {
  const jobId = `modded:forge:${gameVersion}`;
  const report = makeProgressReporter(onProgress, jobId);
  const checkAbort = () => {
    if (signal && signal.aborted) throw abortError();
  };
  const simple = (phase, detail, extra = {}) => report({ phase, percent: null, detail, force: true, ...extra });

  if (!java || !java.path) throw new Error('Для установки Forge не найдена подходящая Java');

  await simple('metadata', 'Forge: подготовка ванильной версии…');
  await installVersion({
    versionId: gameVersion,
    entry,
    gameDir,
    cacheDir,
    signal,
    onProgress: forwardVanillaProgress(report, 55, `Minecraft ${gameVersion}`),
  });
  checkAbort();

  const art = await forge.resolveInstaller(gameVersion, forgeVersion, cacheDir, { signal });
  const installerPath = path.join(cacheDir, 'forge', art.fileName);
  await simple('modded', 'Forge: загрузка установщика…');
  await downloadFile(art.url, installerPath, { signal, timeoutMs: 180000 });
  checkAbort();

  // Установщик Forge требует существующий launcher_profiles.json в папке игры.
  const profilesFile = path.join(gameDir, 'launcher_profiles.json');
  if (!(await exists(profilesFile))) {
    await writeJson(profilesFile, { profiles: {}, settings: {}, version: 3 });
  }

  const before = new Set(await listVersionSubdirs(gameDir));
  await simple('modded', 'Forge: запуск установщика…');
  let lastEmit = 0;
  await runJavaInstaller(java.path, ['-jar', installerPath, '--installClient', gameDir], {
    cwd: gameDir,
    signal,
    onLine: (line) => {
      const now = Date.now();
      if (now - lastEmit < 250) return;
      lastEmit = now;
      simple('modded', `Forge: ${line.replace(/^\[[^\]]+\]\s*(\[[^\]]+\])?\s*/, '')}`);
    },
  });
  checkAbort();

  const after = await listVersionSubdirs(gameDir);
  const created = after.filter((name) => !before.has(name));
  const candidates = [
    ...created,
    `${gameVersion}-forge-${forgeVersion}`,
    `${gameVersion}-Forge${forgeVersion}`,
    `${gameVersion}-forge-${art.raw}`,
  ];
  let versionId = null;
  for (const id of candidates) {
    if (await exists(path.join(gameDir, 'versions', id, `${id}.json`))) {
      versionId = id;
      break;
    }
  }
  if (!versionId) {
    throw new Error('Установщик Forge завершился, но версия Forge не найдена в папке versions. Проверьте папку игры.');
  }
  report({ phase: 'done', percent: 100, detail: 'Forge установлен', done: true, force: true, versionId });
  return versionId;
}

async function removeVersion(gameDir, versionId) {
  if (!versionId || /[\\/]|\.\./.test(versionId)) throw new Error('Некорректный идентификатор версии');
  const versionsDir = path.resolve(gameDir, 'versions');
  const target = path.resolve(versionsDir, versionId);
  if (!target.startsWith(versionsDir + path.sep)) throw new Error('Некорректный путь версии');
  await fsp.rm(target, { recursive: true, force: true });
}

module.exports = {
  installVersion,
  installFabric,
  installForge,
  extractNativesForVersion,
  extractNativesFromJar,
  resolveNativeLibDir,
  buildLibraryTasks,
  removeVersion,
  isAbort,
  osArch,
  fs,
};
