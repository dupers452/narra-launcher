'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {
  app,
  BrowserWindow,
  ipcMain,
  shell,
  dialog,
  safeStorage,
  Menu,
} = require('electron');

const { createStore } = require('./lib/store');
const mojang = require('./lib/mojang');
const installer = require('./lib/installer');
const launcher = require('./lib/launcher');
const runtime = require('./lib/runtime');
const msa = require('./lib/msa');
const fabric = require('./lib/fabric');
const forge = require('./lib/forge');
const modrinth = require('./lib/modrinth');
const ely = require('./lib/ely');
const { createNarraAccount, SITE: NARRA_SITE } = require('./lib/narra-account');
const { offlineUuid } = require('./lib/util');

const APP_VERSION = app.getVersion();
const { createUpdates } = require('./lib/updates');
let updates;

let win = null;
let store = null;
let settings = null;
let paths = null;
let narraAccount = null;

const auth = {
  status: 'signed-out', // signed-out | waiting | signed-in
  mode: '', // microsoft | offline
  message: '',
  profile: null,
  mcToken: null,
  mcExpiresAt: 0,
  xuid: '0',
  ownsGame: false,
  msClientId: '',
};
let loginController = null;
let silentRefreshStarted = false;
let refreshInFlight = null;
let sessionEpoch = 0;

const installs = new Map(); // versionId -> AbortController
let launching = false;

// Установка/удаление модов Modrinth выполняются по очереди, чтобы не потерять
// записи реестра narra-mods.json при одновременных кликах.
let modsQueue = Promise.resolve();
let modsPending = 0;
function enqueueMods(task) {
  modsPending += 1;
  const run = modsQueue.then(task, task).finally(() => { modsPending -= 1; });
  modsQueue = run.then(() => undefined, () => undefined);
  return run;
}

/* ---------------- helpers ---------------- */

function emit(event) {
  if (win && !win.isDestroyed()) win.webContents.send('narra:event', event);
}

function gameDir() {
  return settings.gameDir || paths.defaultGameDir;
}

function publicSettings() {
  return {
    ...settings,
    gameDir: gameDir(),
    defaultGameDir: paths.defaultGameDir,
    msClientIdEnv: Boolean(process.env.NARRA_MS_CLIENT_ID),
  };
}

function publicAuth() {
  return {
    status: auth.status,
    mode: auth.mode,
    message: auth.message,
    profile: auth.profile ? { ...auth.profile } : null,
    ownsGame: auth.ownsGame,
  };
}

function setAuth(status, message = '') {
  auth.status = status;
  auth.message = message;
  emit({ type: 'auth', auth: publicAuth() });
}

async function currentJava() {
  return launcher.detectJava({ javaPath: settings.javaPath, gameDir: gameDir() });
}

/**
 * Подбирает Java для конкретной версии. Если найденная Java слишком старая
 * (и пользователь не выбирал её вручную), скачивает официальную среду выполнения Mojang.
 */
async function resolveJavaForVersion(versionId, onProgress) {
  let req = { major: 8, component: null };
  try {
    req = await launcher.requiredJava(gameDir(), versionId);
  } catch {
    /* требования неизвестны — считаем Java 8 достаточной */
  }
  const isEnough = (j) => Boolean(j) && (!req.major || Number(j.major || 0) >= Number(req.major));
  let java = await currentJava();
  if (isEnough(java)) return { ok: true, java };

  let runtimeError = '';
  // Ручной выбор уважаем только тогда, когда выбранная Java действительно найдена;
  // если она пропала с диска, разрешаем автоматически скачать среду Mojang.
  const explicit = Boolean(java && java.source === 'settings');
  if (!explicit && req.component) {
    try {
      let lastEmit = 0;
      const rt = await runtime.ensureRuntime({
        component: req.component,
        gameDir: gameDir(),
        cacheDir: paths.cacheDir,
        onProgress: (p) => {
          const now = Date.now();
          if (p.percent == null || p.percent >= 100 || now - lastEmit > 160) {
            lastEmit = now;
            onProgress(p);
          }
        },
      });
      const probed = launcher.probeJava(rt.path);
      if (probed) java = { ...probed, source: 'runtime' };
    } catch (err) {
      runtimeError = err && err.message ? err.message : String(err);
    }
  }

  if (isEnough(java)) return { ok: true, java };
  if (!java) {
    return {
      ok: false,
      code: 'NO_JAVA',
      message: runtimeError
        ? `Не удалось скачать официальную Java ${req.major} с серверов Mojang: ${runtimeError}`
        : `Java не найдена. Установите Java ${req.major}+ или укажите путь к Java в настройках.`,
    };
  }
  return {
    ok: false,
    code: 'JAVA_TOO_OLD',
    message: `Для версии ${versionId} нужна Java ${req.major}+, а выбранная Java ${java.major} не подходит. Установите Java ${req.major} или сбросьте ручной выбор Java в настройках (кнопка «Авто»).`,
  };
}

async function selectFallbackVersion(installed) {
  if (settings.selectedVersion && installed.some((v) => v.id === settings.selectedVersion)) return;
  const next = installed.length ? installed[0].id : '';
  if (next !== settings.selectedVersion) {
    settings = await store.updateSettings({ selectedVersion: next });
  }
}

/* ---------------- Microsoft session ---------------- */

/**
 * Обновляет сессию Microsoft по refresh token. Одновременные вызовы
 * (тихое обновление при старте и запуск игры) объединяются в один запрос,
 * чтобы не использовать один refresh token параллельно.
 */
function refreshSession() {
  if (refreshInFlight) return refreshInFlight;
  const epoch = sessionEpoch;
  const task = doRefreshSession(epoch).finally(() => {
    if (refreshInFlight === task) refreshInFlight = null;
  });
  refreshInFlight = task;
  return task;
}

async function doRefreshSession(epoch) {
  const acc = store.getAccounts();
  if (acc && acc.mode === 'ely') {
    const next = await ely.refresh(acc);
    if (epoch !== sessionEpoch) { const err = new Error('Сессия изменена'); err.code = 'ABORTED'; throw err; }
    await store.setAccounts(next);
    if (epoch !== sessionEpoch) { const err = new Error('Сессия изменена'); err.code = 'ABORTED'; throw err; }
    auth.mode = 'ely'; auth.profile = next.profile; auth.mcToken = next.refreshToken;
    auth.mcExpiresAt = Date.now() + 5 * 60 * 1000; auth.xuid = '0'; auth.ownsGame = false;
    return next;
  }
  if (acc && acc.mode === 'offline') {
    const err = new Error('Выполнен офлайн-вход — обновление сессии Microsoft не требуется');
    err.code = 'OFFLINE';
    throw err;
  }
  if (!acc || !acc.refreshToken) {
    const err = new Error('Нет сохранённой учётной записи Microsoft');
    err.code = 'NO_ACCOUNT';
    throw err;
  }
  const clientId = acc.msClientId || settings.msClientId || process.env.NARRA_MS_CLIENT_ID || '';
  if (!clientId) {
    const err = new Error('Не указан Client ID приложения Microsoft Azure. Откройте «Настройки → Аккаунт».');
    err.code = 'NO_CLIENT_ID';
    throw err;
  }
  const tokens = await msa.refreshMsToken({ clientId, refreshToken: acc.refreshToken });
  const mc = await msa.completeMsAuth(tokens.access_token);
  if (epoch !== sessionEpoch) {
    const err = new Error('Сессия изменена');
    err.code = 'ABORTED';
    throw err;
  }
  await store.setAccounts({
    mode: 'microsoft',
    refreshToken: tokens.refresh_token || acc.refreshToken,
    msClientId: clientId,
    profile: mc.profile,
    ownsGame: mc.ownsGame,
  });
  // Пока шла запись, пользователь мог войти заново или выйти из аккаунта.
  // Записи в store идут по очереди, поэтому более позднее действие (новый вход
  // или выход) уже стоит следом в очереди и перезапишет это сохранение;
  // здесь только не трогаем актуальное состояние сессии в памяти.
  if (epoch !== sessionEpoch) {
    const err = new Error('Сессия изменена');
    err.code = 'ABORTED';
    throw err;
  }
  auth.mode = 'microsoft';
  auth.mcToken = mc.mcToken;
  auth.mcExpiresAt = mc.mcExpiresAt;
  auth.profile = mc.profile;
  auth.xuid = mc.xuid;
  auth.ownsGame = mc.ownsGame;
  auth.msClientId = clientId;
  return mc;
}

async function ensureMcToken() {
  if (auth.mcToken && Date.now() < auth.mcExpiresAt - 60000) return auth.mcToken;
  await refreshSession();
  return auth.mcToken;
}

function startSilentRefresh() {
  if (silentRefreshStarted) return;
  silentRefreshStarted = true;
  const acc = store.getAccounts();
  if (!acc) return;
  if (acc.mode === 'offline') {
    auth.mode = 'offline';
    auth.profile = acc.profile || { id: '', name: acc.name || 'Player' };
    auth.ownsGame = false;
    auth.mcToken = null;
    auth.xuid = '0';
    setAuth('signed-in', '');
    return;
  }
  if (!acc.refreshToken) return;
  auth.mode = acc.mode === 'ely' ? 'ely' : 'microsoft';
  auth.profile = acc.profile || null;
  auth.ownsGame = Boolean(acc.ownsGame);
  setAuth('waiting', `Проверяем сохранённую сессию ${auth.mode === 'ely' ? 'Ely.by' : 'Microsoft'}…`);
  refreshSession()
    .then(() => setAuth('signed-in', ''))
    .catch((err) => {
      if (err.code === 'ABORTED') return;
      if (err.code === 'invalid_grant' || err.code === 'interaction_required' || err.code === 'NO_ACCOUNT') {
        store.setAccounts(null).catch(() => {});
        auth.profile = null;
        auth.mode = '';
        auth.mcToken = null;
        setAuth('signed-out', 'Сессия Microsoft истекла — войдите снова.');
      } else if (err.code === 'NO_CLIENT_ID' || err.code === 'NO_MINECRAFT_PROFILE' || err.code === 'XSTS') {
        auth.profile = null;
        setAuth('signed-out', err.message);
      } else {
        // временная сетевая ошибка: профиль сохраняем, войти можно повторно
        setAuth('signed-out', `Не удалось обновить сессию: ${err.message}`);
        if (acc.profile) auth.profile = acc.profile;
      }
    });
}

/* ---------------- bootstrap ---------------- */

async function bootstrap() {
  const installed = await launcher.listVersionDirs(gameDir());
  await selectFallbackVersion(installed);
  const java = await currentJava();
  return {
    app: {
      version: APP_VERSION,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      dataDir: paths.dataDir,
      logsDir: path.join(paths.dataDir, 'logs'),
      hasCustomIcon: paths.hasCustomIcon,
    },
    settings: publicSettings(),
    java,
    installed,
    selected: settings.selectedVersion || '',
    auth: publicAuth(),
    totalMemoryMb: Math.floor(os.totalmem() / (1024 * 1024)),
    envClientId: Boolean(process.env.NARRA_MS_CLIENT_ID),
  };
}

/* ---------------- install jobs ---------------- */

async function runInstall(id, entry, controller) {
  try {
    await installer.installVersion({
      versionId: id,
      entry,
      gameDir: gameDir(),
      cacheDir: paths.cacheDir,
      signal: controller.signal,
      onProgress: (p) => emit({ type: 'install', ...p }),
    });
    if (!settings.selectedVersion) {
      settings = await store.updateSettings({ selectedVersion: id });
    }
    const installed = await launcher.listVersionDirs(gameDir());
    emit({ type: 'installed', installed, selected: settings.selectedVersion || '' });
  } catch (err) {
    const aborted = err && (err.name === 'AbortError' || err.code === 'ABORTED');
    emit({
      type: 'install',
      id,
      phase: aborted ? 'cancelled' : 'error',
      done: true,
      error: aborted ? null : err.message,
    });
  } finally {
    installs.delete(id);
  }
}

/* ---------------- modded install jobs (Fabric / Forge) ---------------- */

/**
 * Подбирает Java для запуска установщика Forge. Для старых версий (Java 8)
 * предпочитает официальную jre-legacy, если установленная Java новее.
 */
async function resolveJavaForForge(gameVersion, onProgress = () => {}) {
  let req = { major: 8, component: null };
  try {
    req = await launcher.requiredJava(gameDir(), gameVersion);
  } catch {
    /* требования неизвестны — считаем Java 8 достаточной */
  }
  const requiredMajor = Number(req.major) || 8;
  const enough = (j) => Boolean(j) && Number(j.major || 0) >= requiredMajor;
  const java = await currentJava();
  if (enough(java) && !(requiredMajor <= 8 && Number(java.major || 0) > 8)) return java;
  if (requiredMajor <= 8 || !java) {
    try {
      const rt = await runtime.ensureRuntime({
        component: req.component || 'jre-legacy',
        gameDir: gameDir(),
        cacheDir: paths.cacheDir,
        onProgress,
      });
      const probed = launcher.probeJava(rt.path);
      if (enough(probed)) return { ...probed, source: 'runtime' };
    } catch {
      /* не получилось — попробуем найденную Java */
    }
  }
  if (enough(java)) return java;
  try {
    const resolved = await resolveJavaForVersion(gameVersion, onProgress);
    if (resolved.ok) return resolved.java;
  } catch {
    /* ignore */
  }
  return null;
}

async function runModdedInstall(jobId, loader, gameVersion, loaderVersion, entry, controller) {
  const forward = (p) => emit({ type: 'install', id: jobId, ...p });
  try {
    let versionId;
    if (loader === 'fabric') {
      versionId = await installer.installFabric({
        gameVersion,
        loaderVersion,
        entry,
        gameDir: gameDir(),
        cacheDir: paths.cacheDir,
        signal: controller.signal,
        onProgress: forward,
      });
    } else {
      emit({ type: 'install', id: jobId, phase: 'metadata', percent: null, detail: 'Forge: подбор Java для установщика…', force: true });
      const java = await resolveJavaForForge(gameVersion, (p) =>
        emit({
          type: 'install',
          id: jobId,
          phase: 'modded',
          percent: typeof p.percent === 'number' ? Math.round(p.percent * 0.2 * 10) / 10 : null,
          detail: `Java: ${p.detail || 'загрузка…'}`,
          bytesDone: p.bytesDone || 0,
          bytesTotal: p.bytesTotal || 0,
        }),
      );
      if (!java) throw new Error('Для установки Forge не найдена подходящая Java. Установите Java или укажите путь в настройках.');
      versionId = await installer.installForge({
        gameVersion,
        forgeVersion: loaderVersion,
        entry,
        gameDir: gameDir(),
        cacheDir: paths.cacheDir,
        signal: controller.signal,
        java,
        onProgress: forward,
      });
    }
    const installed = await launcher.listVersionDirs(gameDir());
    emit({ type: 'install', id: jobId, phase: 'done', done: true, percent: 100, versionId, force: true });
    emit({ type: 'installed', installed, selected: settings.selectedVersion || '' });
  } catch (err) {
    const aborted = err && (err.name === 'AbortError' || err.code === 'ABORTED');
    emit({
      type: 'install',
      id: jobId,
      phase: aborted ? 'cancelled' : 'error',
      done: true,
      error: aborted ? null : err && err.message ? err.message : String(err),
    });
  } finally {
    installs.delete(jobId);
  }
}

/* ---------------- launch ---------------- */

function versionLoaderOf(id) {
  const name = String(id || '');
  if (/neoforge/i.test(name)) return 'neoforge';
  if (/forge/i.test(name)) return 'forge';
  if (/fabric/i.test(name)) return 'fabric';
  if (/quilt/i.test(name)) return 'quilt';
  return '';
}

async function launchGame(versionIdArg, options = {}) {
  if (launching || launcher.isGameRunning()) {
    return { ok: false, code: 'RUNNING', message: 'Игра уже запущена' };
  }
  if (options.repair && installs.size) return { ok: false, code: 'INSTALLING', message: 'Дождитесь завершения установки перед обновлением клиента.' };
  const installed = await launcher.listVersionDirs(gameDir());
  const id = (typeof versionIdArg === 'string' && versionIdArg) || settings.selectedVersion || '';
  if (!id) {
    return { ok: false, code: 'NO_VERSION', message: 'Версия не выбрана. Откройте «Версии», чтобы установить игру.' };
  }
  const target = installed.find((v) => v.id === id);
  if (!target) {
    return { ok: false, code: 'NOT_INSTALLED', message: `Версия ${id} не установлена.` };
  }
  if (!target.launchable && !options.repair) {
    return { ok: false, code: 'NO_JAR', message: `У версии ${id} отсутствует клиентский jar. Установите версию заново.` };
  }
  if (installs.has(id)) {
    return { ok: false, code: 'INSTALLING', message: `Версия ${id} ещё устанавливается.` };
  }
  if (id !== settings.selectedVersion) {
    settings = await store.updateSettings({ selectedVersion: id });
    emit({ type: 'selection', selected: id });
  }
  if (!auth.profile) {
    return { ok: false, code: 'NO_AUTH', message: 'Войдите в аккаунт Microsoft или выполните офлайн-вход по нику, чтобы начать игру.' };
  }

  launching = true;
  const launchEpoch = sessionEpoch;
  try {
    emit({ type: 'launch', state: 'preparing', versionId: id });
    if (options.repair) {
      const merged = await launcher.mergeVersion(gameDir(), id);
      const manifest = await mojang.getManifest(paths.cacheDir, { force: true });
      const entry = manifest.versions.find((v) => v.id === merged.rootId);
      if (!entry) throw new Error('Исходная версия клиента не найдена в каталоге Mojang');
      await installer.installVersion({ versionId: entry.id, entry, gameDir: gameDir(), cacheDir: paths.cacheDir,
        onProgress: (p) => emit({ type: 'launch', state: 'preparing', versionId: id, message: p.detail || 'Проверка файлов клиента…', percent: p.percent }) });
    }
    let token;
    if (auth.mode === 'offline') {
      // Офлайн-режим: официальный клиент принимает токен «0» с типом аккаунта legacy.
      token = '0';
    } else {
      try {
        token = await ensureMcToken();
      } catch (err) {
        const message = `Не удалось подтвердить сессию ${auth.mode === 'ely' ? 'Ely.by' : 'Microsoft'}: ${err.message}`;
        emit({ type: 'launch', state: 'error', versionId: id, message });
        return { ok: false, code: 'AUTH', message };
      }
    }

    let resolved;
    try {
      resolved = await resolveJavaForVersion(id, (p) => emit({ type: 'launch', state: 'runtime', versionId: id, ...p }));
    } catch (err) {
      resolved = { ok: false, code: 'NO_JAVA', message: err && err.message ? err.message : String(err) };
    }
    if (!resolved.ok) {
      emit({ type: 'launch', state: 'error', versionId: id, message: resolved.message });
      return { ok: false, code: resolved.code, message: resolved.message };
    }
    const java = resolved.java;
    const agentPath = auth.mode === 'ely' ? await ely.ensureAgent(paths.cacheDir) : null;
    if (launchEpoch !== sessionEpoch) throw new Error('Аккаунт изменён. Нажмите «Играть» снова.');
    const onState = (state) => emit({ type: 'launch', versionId: id, ...state });
    // Fabric и Forge не уживаются в одной папке mods (Forge падает на чужих jar),
    // поэтому перед запуском оставляем в mods только моды нужного загрузчика.
    try {
      const loader = versionLoaderOf(id);
      const staged = await modrinth.stageForLaunch(gameDir(), loader);
      if (staged.moved.length || staged.restored.length) emit({ type: 'mods-staged', versionId: id, ...staged });
    } catch (err) {
      console.warn('[narra] не удалось подготовить папку mods:', err && err.message ? err.message : err);
    }
    try {
      const { child, plan, logFile } = await launcher.launchVersion({
        versionId: id,
        gameDir: gameDir(),
        settings,
        auth: {
          mode: auth.mode,
          agentPath,
          accessToken: token,
          uuid: auth.profile.id,
          name: auth.profile.name,
          xuid: auth.xuid,
        },
        java,
        onState,
      });
      return { ok: true, pid: child.pid, versionId: id, logFile };
    } catch (err) {
      const message = err.message || String(err);
      emit({ type: 'launch', state: 'error', versionId: id, message });
      return { ok: false, code: 'LAUNCH_FAILED', message };
    }
  } finally {
    launching = false;
  }
}

/* ---------------- IPC ---------------- */

function registerIpc() {
  const narraAction = async (task) => {
    try { await task(); return { ok: true, ...narraAccount.status() }; }
    catch (err) { return { ...narraAccount.status(), ok: false, message: err.message }; }
    finally { emit({ type: 'narra-account', account: narraAccount.status() }); }
  };
  ipcMain.handle('narra:status', () => narraAccount.status());
  ipcMain.handle('narra:login', (_e, payload) => narraAction(() => narraAccount.login(payload && typeof payload === 'object' ? payload : {})));
  ipcMain.handle('narra:logout', () => narraAction(() => narraAccount.logout()));
  ipcMain.handle('narra:website', async (_e, page) => {
    const suffix = { register: '#register', home: '', download: '#download' };
    if (!Object.hasOwn(suffix, page)) return { ok: false };
    try { await shell.openExternal(NARRA_SITE + suffix[page]); return { ok: true }; }
    catch { return { ok: false, message: 'Не удалось открыть сайт Narra.' }; }
  });
  let restarting = false;
  const occupied = () => launching || launcher.isGameRunning() || installs.size || modsPending || loginController || narraAccount.status().busy;
  ipcMain.handle('updates:status', () => updates.status());
  ipcMain.handle('updates:check', () => updates.check());
  ipcMain.handle('updates:apply', async () => {
    const url = updates.manual();
    if (url) return shell.openExternal(url);
    await updates.install(async version => {
      if (restarting || occupied()) {
        await dialog.showMessageBox(win, { message: 'Закройте игру и дождитесь завершения загрузок и входа в аккаунт.' });
        return false;
      }
      const choice = await dialog.showMessageBox(win, { type: 'question', message: `Установить Narra ${version}?`,
        detail: 'Лаунчер закроется и перезапустится после установки.', buttons: ['Установить', 'Позже'], cancelId: 1, defaultId: 1 });
      if (choice.response !== 0) return false;
      await store.flush();
      return !restarting && !occupied();
    });
  });
  ipcMain.handle('app:restart', async () => {
    if (restarting) return { ok: false, message: 'Лаунчер уже перезагружается.' };
    if (occupied() || updates.status().phase === 'installing') {
      return { ok: false, message: 'Закройте игру и дождитесь завершения загрузок и входа в аккаунт.' };
    }
    restarting = true;
    try {
      await store.flush();
      app.relaunch();
      setTimeout(() => app.quit(), 200);
      return { ok: true };
    } catch {
      restarting = false;
      return { ok: false, message: 'Не удалось перезагрузить лаунчер.' };
    }
  });
  ipcMain.handle('auth:login-ely', async (_e, payload) => {
    if (loginController || launching) return { ok: false, message: 'Дождитесь завершения текущей операции.' };
    const controller = new AbortController();
    loginController = controller;
    const epoch = ++sessionEpoch;
    setAuth('waiting', 'Вход в Ely.by…');
    try {
      const next = await ely.login({ username: payload && payload.username, password: payload && payload.password, totp: payload && payload.totp, signal: controller.signal });
      if (epoch !== sessionEpoch || controller.signal.aborted) throw new Error('Вход отменён');
      await store.setAccounts(next);
      if (epoch !== sessionEpoch) return { ok: false, message: 'Аккаунт изменён' };
      auth.mode = 'ely'; auth.profile = next.profile; auth.mcToken = next.refreshToken;
      auth.mcExpiresAt = Date.now() + 5 * 60 * 1000; auth.xuid = '0'; auth.ownsGame = false;
      setAuth('signed-in', '');
      return { ok: true };
    } catch (err) {
      if (epoch === sessionEpoch) setAuth(auth.profile ? 'signed-in' : 'signed-out', '');
      return { ok: false, code: err.code || 'ERROR', message: err.message };
    } finally { if (loginController === controller) loginController = null; }
  });
  ipcMain.handle('ely:skin', async () => {
    try { return { ok: true, image: auth.mode === 'ely' && auth.profile ? await ely.skin(auth.profile.name) : null }; }
    catch (err) { return { ok: false, message: err.message }; }
  });
  ipcMain.handle('ely:open', async (_e, destination) => {
    const urls = { skins: 'https://ely.by/skins', upload: 'https://ely.by/skins/add', register: 'https://account.ely.by/register' };
    if (!Object.hasOwn(urls, destination)) return { ok: false };
    try { await shell.openExternal(urls[destination]); return { ok: true }; }
    catch { return { ok: false, message: 'Не удалось открыть браузер' }; }
  });
  ipcMain.handle('app:bootstrap', () => bootstrap());

  ipcMain.handle('versions:manifest', async (_e, force) => {
    try {
      const manifest = await mojang.getManifest(paths.cacheDir, { force: Boolean(force) });
      return { ok: true, manifest };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  });

  ipcMain.handle('versions:install', async (_e, id) => {
    if (launching) return { ok: false, message: 'Дождитесь завершения запуска игры.' };
    if (typeof id !== 'string' || !id) return { ok: false, message: 'Некорректная версия' };
    if (installs.has(id)) return { ok: false, message: 'Установка уже выполняется' };
    let entry;
    try {
      const manifest = await mojang.getManifest(paths.cacheDir);
      entry = manifest.versions.find((v) => v.id === id);
    } catch (err) {
      return { ok: false, message: err.message };
    }
    if (!entry) return { ok: false, message: 'Версия не найдена в каталоге Mojang' };
    const controller = new AbortController();
    installs.set(id, controller);
    runInstall(id, entry, controller);
    return { ok: true, started: true };
  });

  ipcMain.handle('versions:cancel', (_e, id) => {
    const controller = installs.get(id);
    if (!controller) return { ok: false, message: 'Установка не выполняется' };
    controller.abort();
    return { ok: true };
  });

  ipcMain.handle('versions:remove', async (_e, id) => {
    if (launching) return { ok: false, message: 'Дождитесь завершения запуска игры.' };
    if (typeof id !== 'string' || !id) return { ok: false, message: 'Некорректная версия' };
    if (installs.has(id)) return { ok: false, message: 'Сначала отмените установку' };
    if (launcher.isGameRunning()) return { ok: false, message: 'Игра запущена — закройте её перед удалением версии' };
    try {
      await installer.removeVersion(gameDir(), id);
      const installed = await launcher.listVersionDirs(gameDir());
      if (settings.selectedVersion === id) {
        settings = await store.updateSettings({ selectedVersion: installed.length ? installed[0].id : '' });
      }
      emit({ type: 'installed', installed, selected: settings.selectedVersion || '' });
      return { ok: true, installed, selected: settings.selectedVersion || '' };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  });

  ipcMain.handle('modded:loaders', async (_e, payload) => {
    const loader = payload && payload.loader;
    const gameVersion = payload && typeof payload.gameVersion === 'string' ? payload.gameVersion : '';
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(gameVersion)) return { ok: false, message: 'Некорректная версия Minecraft' };
    try {
      if (loader === 'fabric') return { ok: true, versions: await fabric.listLoaders(gameVersion) };
      if (loader === 'forge') return { ok: true, versions: await forge.listVersions(gameVersion, paths.cacheDir) };
      return { ok: false, message: 'Неизвестный загрузчик' };
    } catch (err) {
      return { ok: false, message: err && err.message ? err.message : String(err) };
    }
  });

  ipcMain.handle('modded:install', async (_e, payload) => {
    if (launching) return { ok: false, message: 'Дождитесь завершения запуска игры.' };
    const loader = payload && payload.loader;
    const gameVersion = payload && typeof payload.gameVersion === 'string' ? payload.gameVersion : '';
    const loaderVersion = payload && typeof payload.loaderVersion === 'string' ? payload.loaderVersion.trim() : '';
    if (loader !== 'fabric' && loader !== 'forge') return { ok: false, message: 'Неизвестный загрузчик' };
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(gameVersion)) return { ok: false, message: 'Некорректная версия Minecraft' };
    if (!/^[A-Za-z0-9._+-]{1,60}$/.test(loaderVersion)) return { ok: false, message: 'Некорректная версия загрузчика' };
    const jobId = `modded:${loader}:${gameVersion}`;
    if (installs.has(jobId)) return { ok: false, message: 'Установка уже выполняется' };
    let entry;
    try {
      const manifest = await mojang.getManifest(paths.cacheDir);
      entry = manifest.versions.find((v) => v.id === gameVersion);
    } catch (err) {
      return { ok: false, message: err.message };
    }
    if (!entry) return { ok: false, message: `Версия ${gameVersion} не найдена в каталоге Mojang` };
    const controller = new AbortController();
    installs.set(jobId, controller);
    runModdedInstall(jobId, loader, gameVersion, loaderVersion, entry, controller);
    return { ok: true, started: true, jobId };
  });

  ipcMain.handle('mods:search', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const loader = p.loader === 'forge' ? 'forge' : p.loader === 'fabric' ? 'fabric' : '';
    if (!loader) return { ok: false, message: 'Поддерживаются только Fabric и Forge' };
    try {
      const res = await modrinth.searchMods({
        query: typeof p.query === 'string' ? p.query : '',
        loader,
        gameVersion: typeof p.gameVersion === 'string' ? p.gameVersion : '',
        sort: typeof p.sort === 'string' ? p.sort : 'relevance',
        limit: Number.isFinite(Number(p.limit)) ? Number(p.limit) : 20,
        offset: Number.isFinite(Number(p.offset)) ? Number(p.offset) : 0,
      });
      return { ok: true, ...res };
    } catch (err) {
      return { ok: false, message: err && err.message ? err.message : String(err) };
    }
  });

  ipcMain.handle('mods:list', async () => {
    try {
      const installed = await modrinth.listInstalled(gameDir());
      return { ok: true, installed, modsDir: path.join(gameDir(), 'mods') };
    } catch (err) {
      return { ok: false, message: err && err.message ? err.message : String(err) };
    }
  });

  ipcMain.handle('mods:install', (_e, payload) => enqueueMods(async () => {
    const p = payload && typeof payload === 'object' ? payload : {};
    if (p.loader !== 'fabric' && p.loader !== 'forge') {
      return { ok: false, message: 'Поддерживаются только Fabric и Forge' };
    }
    try {
      const res = await modrinth.installMod({
        projectId: p.projectId,
        versionId: typeof p.versionId === 'string' ? p.versionId : '',
        loader: p.loader,
        gameVersion: typeof p.gameVersion === 'string' ? p.gameVersion : '',
        gameDir: gameDir(),
        onProgress: (progress) => emit({ type: 'mod', ...progress }),
      });
      const installed = await modrinth.listInstalled(gameDir());
      return { ok: true, installed: res.installed, warnings: res.warnings, mods: installed };
    } catch (err) {
      return { ok: false, message: err && err.message ? err.message : String(err) };
    }
  }));

  ipcMain.handle('mods:remove', (_e, projectId) => enqueueMods(async () => {
    try {
      await modrinth.removeMod(gameDir(), projectId);
      const installed = await modrinth.listInstalled(gameDir());
      return { ok: true, mods: installed };
    } catch (err) {
      return { ok: false, message: err && err.message ? err.message : String(err) };
    }
  }));

  ipcMain.handle('mods:open-folder', async () => {
    try {
      const dir = path.join(gameDir(), 'mods');
      await fs.promises.mkdir(dir, { recursive: true });
      const err = await shell.openPath(dir);
      return err ? { ok: false, message: err } : { ok: true };
    } catch (err) {
      return { ok: false, message: err && err.message ? err.message : String(err) };
    }
  });

  ipcMain.handle('versions:select', async (_e, id) => {
    const installed = await launcher.listVersionDirs(gameDir());
    if (!installed.some((v) => v.id === id)) return { ok: false, message: 'Версия не установлена' };
    settings = await store.updateSettings({ selectedVersion: id });
    emit({ type: 'selection', selected: id });
    return { ok: true, selected: id };
  });

  ipcMain.handle('launch:game', async (_e, payload) => {
    try { return await launchGame(payload && payload.versionId, { repair: Boolean(payload && payload.repair) }); }
    catch (err) { emit({ type: 'launch', state: 'error', message: err.message }); return { ok: false, code: 'LAUNCH_FAILED', message: err.message }; }
  });

  ipcMain.handle('auth:login', async (_e, payload) => {
    if (launching) return { ok: false, message: 'Дождитесь завершения запуска игры.' };
    if (loginController) return { ok: false, code: 'BUSY', message: 'Вход уже выполняется' };
    const provided = payload && typeof payload.clientId === 'string' ? payload.clientId.trim() : '';
    const clientId = provided || settings.msClientId || process.env.NARRA_MS_CLIENT_ID || '';
    if (!clientId) {
      return { ok: false, code: 'NO_CLIENT_ID', message: 'Укажите Client ID приложения Microsoft Azure.' };
    }
    let cid;
    try {
      cid = msa.assertClientId(clientId);
    } catch (err) {
      return { ok: false, code: 'BAD_CLIENT_ID', message: err.message };
    }
    if (provided && provided !== settings.msClientId) {
      settings = await store.updateSettings({ msClientId: provided });
      emit({ type: 'settings', settings: publicSettings() });
    }
    sessionEpoch += 1;
    loginController = new AbortController();
    setAuth('waiting', 'Открываем браузер для входа в Microsoft…');
    try {
      const ms = await msa.login({
        clientId: cid,
        openExternal: (url) => shell.openExternal(url),
        signal: loginController.signal,
        onStatus: (status) => {
          if (status === 'exchanging') setAuth('waiting', 'Завершаем вход в Microsoft…');
        },
      });
      setAuth('waiting', 'Проверяем владение Minecraft и получаем профиль…');
      const mc = await msa.completeMsAuth(ms.accessToken);
      await store.setAccounts({
        mode: 'microsoft',
        refreshToken: ms.refreshToken,
        msClientId: cid,
        profile: mc.profile,
        ownsGame: mc.ownsGame,
      });
      auth.mode = 'microsoft';
      auth.mcToken = mc.mcToken;
      auth.mcExpiresAt = mc.mcExpiresAt;
      auth.profile = mc.profile;
      auth.xuid = mc.xuid;
      auth.ownsGame = mc.ownsGame;
      auth.msClientId = cid;
      setAuth('signed-in', '');
      return { ok: true, profile: mc.profile, ownsGame: mc.ownsGame };
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || err.code === 'ABORTED');
      const acc = store.getAccounts();
      if (acc && (acc.refreshToken || acc.mode === 'offline')) {
        auth.mode = acc.mode || (acc.refreshToken ? 'microsoft' : '');
        auth.profile = auth.profile || acc.profile;
        setAuth('signed-in', '');
      } else {
        auth.profile = null;
        setAuth('signed-out', aborted ? '' : err.message);
      }
      return { ok: false, code: aborted ? 'ABORTED' : err.code || 'ERROR', message: aborted ? 'Вход отменён' : err.message };
    } finally {
      loginController = null;
    }
  });

  ipcMain.handle('auth:cancel', () => {
    if (loginController) loginController.abort();
    return { ok: true };
  });

  ipcMain.handle('auth:login-offline', async (_e, payload) => {
    if (launching) return { ok: false, message: 'Дождитесь завершения запуска игры.' };
    const name = payload && typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) {
      return { ok: false, code: 'BAD_NAME', message: 'Никнейм: 3–16 символов — латиница, цифры и «_».' };
    }
    sessionEpoch += 1;
    if (loginController) {
      loginController.abort();
      loginController = null;
    }
    const profile = { id: offlineUuid(name), name };
    await store.setAccounts({ mode: 'offline', name, profile, refreshToken: null, ownsGame: false, msClientId: '' });
    auth.mode = 'offline';
    auth.profile = profile;
    auth.mcToken = null;
    auth.mcExpiresAt = 0;
    auth.xuid = '0';
    auth.ownsGame = false;
    setAuth('signed-in', '');
    return { ok: true, mode: 'offline', profile, ownsGame: false };
  });

  ipcMain.handle('auth:logout', async () => {
    if (launching) return { ok: false, message: 'Дождитесь завершения запуска игры.' };
    sessionEpoch += 1;
    if (loginController) {
      loginController.abort();
      loginController = null;
    }
    await store.setAccounts(null);
    auth.mode = '';
    auth.profile = null;
    auth.mcToken = null;
    auth.mcExpiresAt = 0;
    auth.xuid = '0';
    auth.ownsGame = false;
    setAuth('signed-out', '');
    return { ok: true };
  });

  ipcMain.handle('settings:update', async (_e, patch) => {
    if (!patch || typeof patch !== 'object') return { ok: false, message: 'Некорректные настройки' };
    const allowed = {};
    for (const key of ['memoryMinMb', 'memoryMaxMb', 'javaPath', 'resolutionWidth', 'resolutionHeight', 'fullscreen', 'animations', 'keepLauncherOpen', 'msClientId']) {
      if (key in patch) allowed[key] = patch[key];
    }
    const before = { ...settings };
    let java = null;
    try {
      settings = await store.updateSettings(allowed);
    } catch (err) {
      return { ok: false, message: err.message };
    }
    if (before.javaPath !== settings.javaPath || before.gameDir !== settings.gameDir) {
      java = await currentJava();
    }
    emit({ type: 'settings', settings: publicSettings(), java });
    return { ok: true, settings: publicSettings(), java };
  });

  ipcMain.handle('settings:choose-folder', async () => {
    if (launching) return { ok: false, message: 'Дождитесь завершения запуска игры.' };
    const res = await dialog.showOpenDialog(win, {
      title: 'Папка игры Minecraft',
      defaultPath: gameDir(),
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Выбрать папку',
    });
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true };
    settings = await store.updateSettings({ gameDir: res.filePaths[0] });
    const installed = await launcher.listVersionDirs(gameDir());
    await selectFallbackVersion(installed);
    const java = await currentJava();
    emit({ type: 'settings', settings: publicSettings(), java });
    emit({ type: 'installed', installed, selected: settings.selectedVersion || '' });
    return { ok: true, settings: publicSettings(), installed, selected: settings.selectedVersion || '', java };
  });

  ipcMain.handle('settings:choose-java', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: process.platform === 'win32' ? 'Выберите исполняемый файл Java (java.exe)' : 'Выберите исполняемый файл Java (java)',
      properties: ['openFile'],
      filters: process.platform === 'win32' ? [{ name: 'Java', extensions: ['exe'] }] : [],
      buttonLabel: 'Выбрать',
    });
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true };
    const javaPath = res.filePaths[0];
    const probe = launcher.probeJava(javaPath);
    if (!probe) return { ok: false, message: 'Выбранный файл не является исполняемым файлом Java.' };
    settings = await store.updateSettings({ javaPath });
    emit({ type: 'settings', settings: publicSettings(), java: probe });
    return { ok: true, settings: publicSettings(), java: probe };
  });

  ipcMain.handle('settings:open-folder', async () => {
    const dir = gameDir();
    fs.mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    return err ? { ok: false, message: err } : { ok: true };
  });

  ipcMain.handle('settings:reset-java', async () => {
    settings = await store.updateSettings({ javaPath: '' });
    const java = await currentJava();
    emit({ type: 'settings', settings: publicSettings(), java });
    return { ok: true, settings: publicSettings(), java };
  });
}

/* ---------------- window ---------------- */

function createWindow() {
  win = new BrowserWindow({
    width: 1240,
    height: 800,
    minWidth: 1000,
    minHeight: 660,
    backgroundColor: '#0b0e0c',
    title: 'Narra',
    autoHideMenuBar: true,
    icon: paths.iconFile || undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: !process.env.NARRA_SHOT_DIR,
    },
  });
  if (process.env.NARRA_SHOT_DIR) {
    win.show();
    win.focus();
  }

  win.loadFile(path.join(__dirname, 'index.html'));

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  win.webContents.on('did-finish-load', () => {
    startSilentRefresh();
  });

  win.on('closed', () => {
    win = null;
  });
}

/* ---------------- служебный режим снимков (только для разработки) ---------------- */

function setupShotMode() {
  const shotDir = process.env.NARRA_SHOT_DIR;
  if (!shotDir) return;
  win.webContents.once('did-finish-load', async () => {
    try {
      fs.mkdirSync(shotDir, { recursive: true });
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const waitFor = async (expression, timeoutMs = 15000) => {
        const started = Date.now();
        while (Date.now() - started < timeoutMs) {
          const ok = await win.webContents.executeJavaScript(`(() => { try { return Boolean(${expression}); } catch { return false; } })()`).catch(() => false);
          if (ok) return true;
          await wait(200);
        }
        return false;
      };
      await waitFor("document.querySelector('#play-btn') && document.querySelector('#play-version-name') && document.querySelector('#play-version-name').textContent.trim().length > 0");
      await wait(700);
      const snap = async (name) => {
        await win.webContents
          .executeJavaScript('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 260))))')
          .catch(() => {});
        const image = await win.webContents.capturePage();
        fs.writeFileSync(path.join(shotDir, `${name}.png`), image.toPNG());
      };
      await snap('home');
      await win.webContents.executeJavaScript("document.querySelector('.nav-item[data-page=versions]').click()");
      await waitFor("document.querySelectorAll('#version-list .v-row').length > 0");
      await wait(500);
      await snap('versions');
      await win.webContents.executeJavaScript("document.querySelector('.nav-item[data-page=mods]').click()");
      await waitFor("document.querySelectorAll('#mods-results .mod-row').length > 0", 20000);
      await wait(500);
      await snap('mods');
      await win.webContents.executeJavaScript("document.querySelector('.nav-item[data-page=settings]').click()");
      await wait(600);
      await snap('settings');
      await win.webContents.executeJavaScript("document.querySelector('.main').scrollTop = 520");
      await wait(400);
      await snap('settings-2');
      await win.webContents.executeJavaScript("document.querySelector('.main').scrollTop = 1500");
      await wait(400);
      await snap('settings-3');
      await win.webContents.executeJavaScript("document.querySelector('.nav-item[data-page=home]').click(); document.querySelector('.main').scrollTop = 520");
      await wait(500);
      await snap('home-2');

      const installVersion = process.env.NARRA_SHOT_INSTALL;
      if (installVersion) {
        const q = JSON.stringify(installVersion);
        await win.webContents.executeJavaScript("document.querySelector('.nav-item[data-page=versions]').click()");
        await waitFor("document.querySelectorAll('#version-list .v-row').length > 0");
        await win.webContents.executeJavaScript(`(() => { const s = document.getElementById('version-search'); s.value = ${q}; s.dispatchEvent(new Event('input')); return true; })()`);
        await wait(500);
        await snap('install-0-search');
        const clicked = await win.webContents.executeJavaScript(`(() => { const row = [...document.querySelectorAll('#version-list .v-row')].find((r) => r.dataset.id === ${q}); if (!row) return 'no-row'; const btn = row.querySelector('[data-action=install]'); if (!btn) return 'no-btn'; btn.click(); return 'clicked'; })()`);
        console.log('[shot] install click:', clicked);
        await wait(1600);
        await snap('install-1-progress');
        await wait(5000);
        await snap('install-2-progress');
        const finished = await waitFor(`(() => { const r = [...document.querySelectorAll('#version-list .v-row')].find((r) => r.dataset.id === ${q}); return Boolean(r) && r.textContent.includes('Установлена'); })()`, 480000);
        console.log('[shot] install finished:', finished);
        await wait(900);
        await snap('install-3-done');
        await win.webContents.executeJavaScript(`(() => { const r = [...document.querySelectorAll('#version-list .v-row')].find((r) => r.dataset.id === ${q}); const b = r && r.querySelector('[data-action=launch]'); if (b) b.click(); })()`);
        await wait(2600);
        await snap('install-4-launch-noauth');
        await win.webContents.executeJavaScript("document.querySelector('.nav-item[data-page=versions]').click()");
        await wait(800);
        await snap('install-5-versions');
        await win.webContents.executeJavaScript("document.querySelector('.nav-item[data-page=home]').click()");
        await wait(800);
        await snap('install-6-home');
      }
    } catch (err) {
      console.error('[NARRA_SHOT_DIR]', err);
    } finally {
      app.quit();
    }
  });
}

/* ---------------- lifecycle ---------------- */

if (app.isPackaged && require('../package.json').narraPortable === 'yes') {
  const portableDir = path.join(path.dirname(process.execPath), 'NarraData');
  try {
    fs.mkdirSync(portableDir, { recursive: true });
    fs.accessSync(portableDir, fs.constants.W_OK);
    app.setPath('userData', portableDir);
    app.setPath('sessionData', portableDir);
    app.setPath('crashDumps', path.join(portableDir, 'Crashpad'));
    app.setAppLogsPath(path.join(portableDir, 'logs'));
  } catch {
    dialog.showErrorBox('Narra Portable', 'Не удаётся открыть папку NarraData. Распакуйте весь архив в папку с правом записи.');
    app.exit(1);
  }
} else if (process.env.NARRA_DATA_DIR) {
  try {
    app.setPath('userData', path.resolve(process.env.NARRA_DATA_DIR));
  } catch {
    /* ignore */
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    const dataDir = app.getPath('userData');
    paths = {
      dataDir,
      defaultGameDir: path.join(dataDir, 'minecraft'),
      cacheDir: path.join(dataDir, 'cache'),
    };
    const assetsDir = path.join(__dirname, '..', 'assets');
    const icoPath = path.join(assetsDir, 'narra.ico');
    const pngPath = path.join(assetsDir, 'narra-fox-icon.png');
    const preferredIcon = process.platform === 'win32' ? [icoPath, pngPath] : [pngPath, icoPath];
    paths.iconFile = preferredIcon.find((p) => fs.existsSync(p)) || null;
    paths.hasCustomIcon = Boolean(paths.iconFile);

    store = createStore({ dataDir, safeStorage });
    const loaded = await store.load();
    settings = loaded.settings;
    narraAccount = createNarraAccount({ dataDir, safeStorage });
    const acc = loaded.accounts;
    if (acc) {
      auth.mode = acc.mode || (acc.refreshToken ? 'microsoft' : '');
      auth.profile = acc.profile || null;
      auth.ownsGame = Boolean(acc.ownsGame);
      auth.msClientId = acc.msClientId || '';
      // Офлайн-аккаунт не требует проверки сети — сразу считаем вход выполненным.
      if (auth.mode === 'offline' && auth.profile) auth.status = 'signed-in';
    }

    const kind = require('../package.json').narraPortable === 'yes' ? 'portable'
      : process.platform === 'win32' ? 'win' : process.env.APPIMAGE ? 'appimage' : 'deb';
    const automatic = app.isPackaged && (kind === 'win' || kind === 'appimage');
    updates = createUpdates({ version: APP_VERSION, kind, emit,
      engine: automatic ? require('electron-updater').autoUpdater : null });
    registerIpc();
    createWindow();
    if (app.isPackaged && !process.env.NARRA_SHOT_DIR) {
      setTimeout(() => updates.check(), 3500).unref();
      setInterval(() => updates.check(), 6 * 60 * 60 * 1000).unref();
    }
    narraAccount.restore().then(account => emit({ type: 'narra-account', account }));
    setupShotMode();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => {
    for (const controller of installs.values()) {
      try { controller.abort(); } catch { /* ignore */ }
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
