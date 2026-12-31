'use strict';

const path = require('node:path');
const { downloadJson, readJson, writeJson, exists } = require('./util');

const MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const MANIFEST_TTL_MS = 30 * 60 * 1000;

function manifestPath(cacheDir) {
  return path.join(cacheDir, 'version_manifest_v2.json');
}

function versionCachePath(cacheDir, id) {
  return path.join(cacheDir, 'versions', `${id}.json`);
}

let memoryManifest = null;

/**
 * Возвращает манифест версий Mojang. Использует кэш на диске (30 минут),
 * при недоступности сети — устаревший кэш, если он есть.
 */
async function getManifest(cacheDir, options = {}) {
  const { force = false, signal = null } = options;
  const file = manifestPath(cacheDir);
  const cached = await readJson(file, null);
  const fresh = cached && cached.data && Date.now() - cached.fetchedAt < MANIFEST_TTL_MS;

  if (!force && fresh) {
    memoryManifest = cached.data;
    return { ...cached.data, stale: false, fromCache: true };
  }
  if (!force && memoryManifest && !cached) {
    // нет кэша на диске, но есть в памяти — обновим
  }

  try {
    const data = await downloadJson(MANIFEST_URL, { signal });
    if (!data || !Array.isArray(data.versions)) throw new Error('Некорректный ответ каталога версий');
    await writeJson(file, { fetchedAt: Date.now(), data });
    memoryManifest = data;
    return { ...data, stale: false, fromCache: false };
  } catch (err) {
    if (signal && signal.aborted) throw err;
    if (cached && cached.data) {
      return { ...cached.data, stale: true, fromCache: true, warning: err.message };
    }
    throw new Error(`Не удалось получить список версий Minecraft: ${err.message}`);
  }
}

/**
 * Загружает и кэширует JSON конкретной версии (по записи из манифеста или по id).
 */
async function getVersionJson(cacheDir, entryOrId, options = {}) {
  const { signal = null } = options;
  const entry = typeof entryOrId === 'string' ? { id: entryOrId, url: null } : entryOrId;
  const file = versionCachePath(cacheDir, entry.id);
  const cached = await readJson(file, null);
  if (cached && cached.data && cached.url && (!entry.url || cached.url === entry.url)) {
    return cached.data;
  }
  let url = entry.url;
  if (!url) {
    const manifest = await getManifest(cacheDir, { signal });
    const found = manifest.versions.find((v) => v.id === entry.id);
    if (!found) throw new Error(`Версия ${entry.id} не найдена в каталоге Mojang`);
    url = found.url;
  }
  const data = await downloadJson(url, { signal });
  await writeJson(file, { url, data });
  return data;
}

async function versionJsonExists(cacheDir, id) {
  return exists(versionCachePath(cacheDir, id));
}

module.exports = {
  MANIFEST_URL,
  getManifest,
  getVersionJson,
  versionJsonExists,
  versionCachePath,
};
