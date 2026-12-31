'use strict';

/**
 * Fabric: официальный Meta API (meta.fabricmc.net).
 * Список загрузчиков для версии игры и готовый профиль версии (JSON с inheritsFrom).
 */

const { downloadJson } = require('./util');

const META_URL = 'https://meta.fabricmc.net/v2';

const enc = (value) => encodeURIComponent(String(value));

async function listLoaders(gameVersion, { signal = null } = {}) {
  const data = await downloadJson(`${META_URL}/versions/loader/${enc(gameVersion)}`, { signal, timeoutMs: 30000 });
  if (!Array.isArray(data)) throw new Error('Fabric Meta вернул неожиданный ответ');
  return data
    .filter((item) => item && item.loader && item.loader.version)
    .map((item) => ({
      version: String(item.loader.version),
      stable: Boolean(item.loader.stable),
      gameVersion,
    }));
}

async function getProfile(gameVersion, loaderVersion, { signal = null } = {}) {
  if (!gameVersion || !loaderVersion) throw new Error('Не указана версия Minecraft или Fabric Loader');
  const data = await downloadJson(
    `${META_URL}/versions/loader/${enc(gameVersion)}/${enc(loaderVersion)}/profile/json`,
    { signal, timeoutMs: 30000 },
  );
  if (!data || typeof data !== 'object' || !data.mainClass) {
    throw new Error('Fabric Meta вернул некорректный профиль версии');
  }
  data.id = data.id || `fabric-loader-${loaderVersion}-${gameVersion}`;
  data.inheritsFrom = data.inheritsFrom || gameVersion;
  data.type = data.type || 'release';
  return data;
}

module.exports = {
  META_URL,
  listLoaders,
  getProfile,
};
