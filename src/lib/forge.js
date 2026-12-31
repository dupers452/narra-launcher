'use strict';

/**
 * Forge: список версий из официального maven-metadata.xml и promotions_slim.json,
 * установщик — официальный forge-<mc>-<forge>-installer.jar с maven.minecraftforge.net.
 */

const path = require('node:path');
const { fetchWithRetry, readJson, writeJson } = require('./util');

const PROMOS_URL = 'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json';
const METADATA_URL = 'https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml';
const MAVEN_URL = 'https://maven.minecraftforge.net/net/minecraftforge/forge';
const INDEX_TTL_MS = 6 * 60 * 60 * 1000;

async function fetchText(url, options = {}) {
  const response = await fetchWithRetry(url, options);
  return response.text();
}

function cacheFile(cacheDir) {
  return path.join(cacheDir, 'forge-index.json');
}

async function getIndex(cacheDir, { force = false, signal = null } = {}) {
  const file = cacheFile(cacheDir);
  const cached = await readJson(file, null);
  if (!force && cached && cached.data && Date.now() - cached.fetchedAt < INDEX_TTL_MS) return cached.data;
  try {
    const [promosText, metaText] = await Promise.all([
      fetchText(PROMOS_URL, { signal, timeoutMs: 30000 }).catch(() => ''),
      fetchText(METADATA_URL, { signal, timeoutMs: 60000 }),
    ]);
    let promos = {};
    try {
      promos = (JSON.parse(promosText) || {}).promos || {};
    } catch {
      promos = {};
    }
    const versions = [...String(metaText).matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1].trim()).filter(Boolean);
    if (!versions.length) throw new Error('в maven-metadata.xml нет версий');
    const data = { promos, versions };
    await writeJson(file, { fetchedAt: Date.now(), data });
    return data;
  } catch (err) {
    if (signal && signal.aborted) throw err;
    if (cached && cached.data) return cached.data;
    throw new Error(`Не удалось получить список версий Forge: ${err.message}`);
  }
}

function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => Number(n) || 0);
  const pb = String(b).split('.').map((n) => Number(n) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Превращает сырой список maven в список версий Forge для конкретной версии Minecraft.
 * Примеры: «1.20.1-47.2.0» → forge 47.2.0; «1.7.10-10.13.4.1614-1.7.10» → forge 10.13.4.1614.
 */
function parseForgeVersions(index, gameVersion) {
  const prefix = `${gameVersion}-`;
  const promos = (index && index.promos) || {};
  const recommended = promos[`${gameVersion}-recommended`] || null;
  const latest = promos[`${gameVersion}-latest`] || null;
  const map = new Map();
  for (const raw of (index && index.versions) || []) {
    if (typeof raw !== 'string' || !raw.startsWith(prefix)) continue;
    let forge = raw.slice(prefix.length);
    if (forge.endsWith(prefix)) forge = forge.slice(0, -prefix.length);
    if (!/^\d+(\.\d+)*$/.test(forge)) continue;
    const canonical = `${gameVersion}-${forge}`;
    const prev = map.get(forge);
    // Для старых версий предпочитаем каноническое имя без повторного суффикса Minecraft.
    if (!prev || (prev.raw !== canonical && raw === canonical)) map.set(forge, { forge, raw });
  }
  const list = [...map.values()].map((item) => ({
    version: item.forge,
    raw: item.raw,
    recommended: item.forge === recommended,
    latest: item.forge === latest,
    gameVersion,
  }));
  list.sort((a, b) => compareVersions(b.version, a.version));
  return list;
}

async function listVersions(gameVersion, cacheDir, options = {}) {
  const index = await getIndex(cacheDir, options);
  return parseForgeVersions(index, gameVersion);
}

async function resolveInstaller(gameVersion, forgeVersion, cacheDir, options = {}) {
  const list = await listVersions(gameVersion, cacheDir, options);
  const found = list.find((item) => item.version === forgeVersion || item.raw === forgeVersion);
  if (!found) {
    throw new Error(`Forge ${forgeVersion} для Minecraft ${gameVersion} не найден в каталоге Forge`);
  }
  return {
    raw: found.raw,
    version: found.version,
    url: `${MAVEN_URL}/${found.raw}/forge-${found.raw}-installer.jar`,
    fileName: `forge-${found.raw}-installer.jar`,
  };
}

module.exports = {
  PROMOS_URL,
  METADATA_URL,
  MAVEN_URL,
  getIndex,
  parseForgeVersions,
  compareVersions,
  listVersions,
  resolveInstaller,
};
