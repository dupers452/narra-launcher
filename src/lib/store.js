'use strict';

const path = require('node:path');
const os = require('node:os');
const { readJson, writeJson } = require('./util');

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function defaultSettings() {
  const totalMb = Math.floor(os.totalmem() / (1024 * 1024));
  const half = Math.round((totalMb / 2) / 256) * 256;
  const memoryMaxMb = clampInt(half, 1024, 8192, 2048);
  return {
    version: 1,
    gameDir: '', // пусто = папка по умолчанию (dataDir/minecraft)
    memoryMinMb: 512,
    memoryMaxMb,
    javaPath: '',
    resolutionWidth: 0,
    resolutionHeight: 0,
    fullscreen: false,
    animations: true,
    keepLauncherOpen: true,
    selectedVersion: '',
    msClientId: '',
  };
}

function sanitizeSettings(input, base) {
  const out = { ...base };
  const src = input && typeof input === 'object' ? input : {};
  if ('memoryMaxMb' in src) out.memoryMaxMb = clampInt(src.memoryMaxMb, 256, 131072, base.memoryMaxMb);
  if ('memoryMinMb' in src) out.memoryMinMb = clampInt(src.memoryMinMb, 128, 131072, base.memoryMinMb);
  if (out.memoryMinMb > out.memoryMaxMb) out.memoryMinMb = out.memoryMaxMb;
  if ('javaPath' in src) out.javaPath = typeof src.javaPath === 'string' ? src.javaPath.trim() : base.javaPath;
  if ('resolutionWidth' in src) out.resolutionWidth = clampInt(src.resolutionWidth, 0, 7680, base.resolutionWidth);
  if ('resolutionHeight' in src) out.resolutionHeight = clampInt(src.resolutionHeight, 0, 4320, base.resolutionHeight);
  if (out.resolutionWidth > 0 && out.resolutionHeight <= 0) out.resolutionHeight = 480;
  if (out.resolutionWidth <= 0) { out.resolutionWidth = 0; out.resolutionHeight = 0; }
  if ('fullscreen' in src) out.fullscreen = Boolean(src.fullscreen);
  if ('animations' in src) out.animations = Boolean(src.animations);
  if ('keepLauncherOpen' in src) out.keepLauncherOpen = Boolean(src.keepLauncherOpen);
  if ('selectedVersion' in src) out.selectedVersion = typeof src.selectedVersion === 'string' ? src.selectedVersion.slice(0, 120) : base.selectedVersion;
  if ('msClientId' in src) {
    const value = typeof src.msClientId === 'string' ? src.msClientId.trim() : '';
    if (value === '' || /^[0-9a-fA-F-]{36}$/.test(value)) out.msClientId = value;
  }
  if ('gameDir' in src && typeof src.gameDir === 'string' && src.gameDir.trim()) out.gameDir = src.gameDir.trim();
  return out;
}

function createStore({ dataDir, safeStorage }) {
  const settingsFile = path.join(dataDir, 'settings.json');
  const accountsFile = path.join(dataDir, 'accounts.json');
  let settings = defaultSettings();
  let accounts = null;

  async function load() {
    const saved = await readJson(settingsFile, null);
    settings = sanitizeSettings(saved || {}, defaultSettings());

    const acc = await readJson(accountsFile, null);
    accounts = null;
    if (acc && typeof acc === 'object' && acc.mode === 'offline' && typeof acc.name === 'string' && acc.name) {
      accounts = {
        mode: 'offline',
        name: acc.name,
        refreshToken: null,
        msClientId: '',
        profile: { id: acc.uuid || '', name: acc.name },
        ownsGame: false,
      };
    } else if (acc && typeof acc === 'object' && acc.refreshToken) {
      let refreshToken = null;
      try {
        if (acc.encrypted) {
          if (safeStorage && safeStorage.isEncryptionAvailable()) {
            refreshToken = safeStorage.decryptString(Buffer.from(acc.refreshToken, 'base64'));
          }
        } else {
          refreshToken = Buffer.from(acc.refreshToken, 'base64').toString('utf8');
        }
      } catch {
        refreshToken = null;
      }
      if (refreshToken) {
        accounts = {
          mode: acc.mode === 'ely' ? 'ely' : 'microsoft',
          clientToken: acc.mode === 'ely' && typeof acc.clientToken === 'string' ? acc.clientToken : '',
          refreshToken,
          msClientId: acc.msClientId || '',
          profile: acc.profile && acc.profile.id ? { id: acc.profile.id, name: acc.profile.name } : null,
          ownsGame: Boolean(acc.ownsGame),
        };
      }
    }
    return { settings, accounts };
  }

  // Записи выполняются строго по очереди: иначе два параллельных сохранения
  // (например, обновление токена и выход из аккаунта) могли бы перезаписать
  // файл в обратном порядке или столкнуться на временном файле.
  let writeChain = Promise.resolve();
  function enqueue(task) {
    const run = writeChain.then(task, task);
    writeChain = run.then(() => {}, () => {});
    return run;
  }

  async function persistSettings(snapshot) {
    await writeJson(settingsFile, snapshot);
  }

  async function persistAccounts(acc) {
    if (acc && process.platform === 'linux' && acc.mode !== 'offline' && acc.refreshToken &&
        (!safeStorage?.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend() === 'basic_text')) {
      throw new Error('Для сохранения входа разблокируйте GNOME Keyring или KWallet.');
    }
    if (acc && acc.mode === 'ely' && (!safeStorage || !safeStorage.isEncryptionAvailable())) {
      throw new Error('Защищённое хранилище недоступно. Сессия Ely.by не сохранена.');
    }
    if (acc && acc.mode === 'offline' && acc.name) {
      await writeJson(accountsFile, {
        v: 2,
        mode: 'offline',
        name: acc.name,
        uuid: (acc.profile && acc.profile.id) || '',
      });
      return;
    }
    if (!acc || !acc.refreshToken) {
      await writeJson(accountsFile, null);
      return;
    }
    let encrypted = false;
    let token = Buffer.from(acc.refreshToken, 'utf8').toString('base64');
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      try {
        token = safeStorage.encryptString(acc.refreshToken).toString('base64');
        encrypted = true;
      } catch {
        if (process.platform === 'linux') throw new Error('Не удалось безопасно сохранить сессию. Проверьте GNOME Keyring или KWallet.');
        if (acc.mode === 'ely') throw new Error('Не удалось безопасно сохранить сессию Ely.by.');
        encrypted = false;
      }
    }
    await writeJson(accountsFile, {
      v: 1,
      mode: acc.mode === 'ely' ? 'ely' : 'microsoft',
      clientToken: acc.mode === 'ely' ? acc.clientToken : undefined,
      encrypted,
      refreshToken: token,
      msClientId: acc.msClientId || '',
      profile: acc.profile || null,
      ownsGame: Boolean(acc.ownsGame),
    });
  }

  return {
    load,
    flush: () => writeChain,
    getSettings: () => ({ ...settings }),
    updateSettings(patch) {
      settings = sanitizeSettings(patch, settings);
      const snapshot = { ...settings };
      return enqueue(() => persistSettings(snapshot)).then(() => ({ ...settings }));
    },
    getAccounts: () => (accounts ? { ...accounts, profile: accounts.profile ? { ...accounts.profile } : null } : null),
    async setAccounts(next) {
      const previous = accounts;
      accounts = next ? { ...next, profile: next.profile ? { ...next.profile } : null } : null;
      const snapshot = accounts;
      try { await enqueue(() => persistAccounts(snapshot)); }
      catch (err) { if (accounts === snapshot) accounts = previous; throw err; }
    },
    settingsFile,
    accountsFile,
  };
}

module.exports = { createStore, defaultSettings, sanitizeSettings };
