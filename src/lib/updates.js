'use strict';

const { createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');
const repo = 'dupers452/narra-launcher';
const releases = `https://github.com/${repo}/releases`;

function newer(tag, current) {
  if (!/^v(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/.test(tag)) return false;
  const next = tag.slice(1).split('.').map(Number);
  const installed = current.split('.').map(Number);
  const i = next.findIndex((n, j) => n !== installed[j]);
  return i !== -1 && next[i] > installed[i];
}

async function verify(file, digest) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (`sha256:${hash.digest('hex')}` !== digest) throw new Error('Digest mismatch');
}

function createUpdates({ version, kind, engine, emit, fetchRelease = fetch }) {
  let state = { phase: 'idle', message: 'Автоматическая проверка при запуске.' };
  let pending, ready, manualUrl;
  function set(phase, message) {
    state = { phase, message };
    emit({ type: 'update', ...state });
    return state;
  }
  const failed = () => set('error', 'Не удалось проверить или загрузить обновление. Повторите позже.');
  if (engine) {
    engine.autoDownload = false;
    engine.autoInstallOnAppQuit = false;
    engine.allowPrerelease = false;
    engine.allowDowngrade = false;
    engine.disableDifferentialDownload = true;
    engine.on('error', () => { if (!pending) failed(); });
    engine.on('download-progress', ({ percent }) => {
      if (state.phase === 'downloading') set('downloading', `Загрузка Narra: ${Math.floor(percent)}%`);
    });
  }
  async function run() {
    set('checking', 'Проверяем обновления на GitHub…');
    const response = await fetchRelease(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { 'User-Agent': `Narra/${version}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15000), redirect: 'error',
    });
    if (!response.ok) throw new Error('GitHub unavailable');
    const { tag_name: tag, draft, prerelease, assets } = await response.json();
    if (!tag || !Array.isArray(assets)) throw new Error('Invalid release');
    if (draft || prerelease || !newer(tag, version)) return set('current', `Narra ${version} · Обновлений нет.`);
    const next = tag.slice(1);
    const name = { win: `Narra-Setup-${next}.exe`, portable: `Narra-Portable-${next}-x64.zip`,
      appimage: `Narra-${next}-x64.AppImage`, deb: `Narra-${next}-amd64.deb` }[kind];
    const file = assets.find(a => a.name === name && a.state === 'uploaded');
    if (!file) return set('current', `Narra ${version} · Нет новой сборки для этой платформы.`);
    const channel = kind === 'win' ? 'latest.yml' : 'latest-linux.yml';
    if (!engine || !assets.some(a => a.name === channel && a.state === 'uploaded') || !/^sha256:[0-9a-f]{64}$/.test(file.digest)) {
      manualUrl = `${releases}/tag/${tag}`;
      return set('manual', `Доступна Narra ${next}. Скачайте новую сборку на GitHub.`);
    }
    // Pin the feed to this stable release, even if another release appears during download.
    engine.setFeedURL({ provider: 'generic', url: `${releases}/download/${tag}/`, useMultipleRangeRequest: false });
    const result = await engine.checkForUpdates();
    const info = result?.updateInfo;
    if (!result?.isUpdateAvailable || info.version !== next || info.files.length !== 1 || info.files[0].url !== name || !info.files[0].sha512) {
      throw new Error('Unexpected update metadata');
    }
    set('downloading', `Загрузка Narra ${next}…`);
    const [path] = await engine.downloadUpdate();
    await verify(path, file.digest);
    ready = { path, digest: file.digest, version: next };
    return set('ready', `Narra ${next} готова к установке. Лаунчер перезапустится.`);
  }
  return {
    status: () => state,
    manual: () => state.phase === 'manual' ? manualUrl : null,
    check() {
      if (ready) return Promise.resolve(state);
      if (!pending) pending = run().catch(failed).finally(() => { pending = null; });
      return pending;
    },
    async install(prepare) {
      if (!ready || state.phase !== 'ready') return;
      const previous = state.message;
      set('installing', 'Проверяем установщик…');
      try {
        await verify(ready.path, ready.digest);
        if (!await prepare(ready.version)) { set('ready', previous); return; }
        engine.quitAndInstall(true, true);
      } catch { ready = null; failed(); }
    },
  };
}

module.exports = { createUpdates, newer };
