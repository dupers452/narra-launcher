'use strict';

/* ==========================================================================
   Narra Launcher — рендерер
   Вся логика интерфейса: навигация, каталог версий, установка, библиотека,
   настройки, аккаунт Microsoft и запуск игры.
   ========================================================================== */

(() => {
  const api = window.narra;
  const $ = (id) => document.getElementById(id);

  /* ---------------- состояние ---------------- */

  const state = {
    app: null,
    settings: null,
    java: null,
    installed: [],
    selected: '',
    auth: { status: 'signed-out', message: '', profile: null, ownsGame: false },
    totalMemoryMb: 0,
    manifest: null,
    manifestLoading: false,
    manifestError: '',
    filter: 'release',
    search: '',
    page: 'home',
    installing: new Map(), // id -> { phase, percent, detail, bytesDone, bytesTotal }
    installErrors: new Map(), // id -> message
    modded: { loader: 'fabric', gameVersion: '', loaderVersion: '', jobId: '', loadersKey: '' },
    mods: {
      query: '',
      loader: 'fabric',
      gameVersion: '',
      sort: 'relevance',
      hits: [],
      total: 0,
      loading: false,
      page: 1,
      error: '',
      installed: null,
      busy: new Set(),
      requestSeq: 0,
      loaded: false,
    },
    launch: { state: 'idle', versionId: '' }, // idle | preparing | running
    launchError: null, // { title, message, tail }
    confirmDelete: '',
    activities: [],
    loaded: false,
  };

  let loginBusy = false;
  let offlineBusy = false;
  let moddedLoadersSeq = 0;
  let modsSearchTimer = null;
  let confirmDeleteTimer = null;
  let memorySaveTimer = null;
  let sliderMaxMb = 8192;

  /* ---------------- утилиты ---------------- */

  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ESC_MAP[c]);
  const icon = (name, cls = '') => `<svg class="ico${cls ? ` ${cls}` : ''}"><use href="#i-${name}"/></svg>`;

  function fmtBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 Б';
    const units = ['Б', 'КБ', 'МБ', 'ГБ'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
  }

  function fmtDate(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
  }

  function plural(n, one, few, many) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
  }

  function typeLabel(type) {
    switch (type) {
      case 'snapshot': return 'Снапшот';
      case 'old_beta': return 'Бета';
      case 'old_alpha': return 'Альфа';
      case 'modified': return 'Forge / Fabric';
      default: return 'Релиз';
    }
  }

  function versionKind(entry) {
    const t = entry.type || 'release';
    if (t === 'snapshot') return 'snapshot';
    if (t.startsWith('old')) return 'old';
    return 'release';
  }

  function modLoaderLabel(v) {
    const name = v.id || '';
    if (/neoforge/i.test(name)) return 'NeoForge';
    if (/forge/i.test(name)) return 'Forge';
    if (/fabric/i.test(name)) return 'Fabric';
    if (/quilt/i.test(name)) return 'Quilt';
    return 'Modded';
  }

  function installedKind(v) {
    if (v.type === 'modified' || v.inheritsFrom) return 'modified';
    if (v.type === 'snapshot') return 'snapshot';
    if (v.type && v.type.startsWith('old')) return 'old';
    return 'release';
  }

  function installedTypeText(v) {
    if (v.type === 'modified' || v.inheritsFrom) return modLoaderLabel(v);
    return typeLabel(v.type);
  }

  function installedChipClass(v) {
    const kind = installedKind(v);
    if (kind === 'modified') {
      const label = modLoaderLabel(v);
      if (label === 'Forge' || label === 'NeoForge') return 'amber';
      if (label === 'Fabric' || label === 'Quilt') return 'blue';
      return 'outline';
    }
    if (kind === 'snapshot') return 'blue';
    if (kind === 'old') return 'amber';
    return 'green';
  }

  /* ---------------- тосты ---------------- */

  function toast(message, kind = 'info', timeout = 3800) {
    if (!message) return;
    const box = $('toasts');
    const node = document.createElement('div');
    node.className = `toast ${kind}`;
    const iconName = kind === 'ok' ? 'check' : kind === 'err' ? 'alert' : kind === 'warn' ? 'alert' : 'info';
    node.innerHTML = `${icon(iconName)}<span>${esc(message)}</span>`;
    box.appendChild(node);
    while (box.children.length > 4) box.firstElementChild.remove();
    setTimeout(() => {
      node.classList.add('out');
      setTimeout(() => node.remove(), 240);
    }, timeout);
  }

  /* ---------------- журнал действий ---------------- */

  const ACTIVITY_KEY = 'narra.activity.v1';

  function loadActivities() {
    try {
      const raw = JSON.parse(localStorage.getItem(ACTIVITY_KEY) || '[]');
      if (Array.isArray(raw)) {
        state.activities = raw.filter((a) => a && typeof a.text === 'string' && Number.isFinite(a.ts)).slice(0, 30);
      }
    } catch {
      state.activities = [];
    }
  }

  function saveActivities() {
    try {
      localStorage.setItem(ACTIVITY_KEY, JSON.stringify(state.activities.slice(0, 30)));
    } catch {
      /* ignore */
    }
  }

  function addActivity(text, kind = 'info') {
    state.activities.unshift({ text, kind, ts: Date.now() });
    state.activities = state.activities.slice(0, 30);
    saveActivities();
    renderActivities();
  }

  function activityTime(ts) {
    const diff = Date.now() - ts;
    if (diff < 60 * 1000) return 'только что';
    if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} мин назад`;
    if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} ч назад`;
    const d = new Date(ts);
    return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
  }

  function renderActivities() {
    const list = $('activity-list');
    if (!list) return;
    if (!state.activities.length) {
      list.innerHTML = '<div class="act-empty">Здесь появятся установки, запуски игры и вход в аккаунт.</div>';
      $('activity-clear').hidden = true;
      return;
    }
    $('activity-clear').hidden = false;
    const now = Date.now();
    list.innerHTML = state.activities.slice(0, 8).map((a) => {
      const dot = a.kind === 'ok' ? ' ok' : a.kind === 'err' ? ' err' : '';
      return `<div class="act-row"><span class="act-dot${dot}"></span><span class="act-text">${esc(a.text)}</span><span class="act-time">${esc(activityTime(a.ts))}</span></div>`;
    }).join('');
    // Перерисовываем относительное время раз в минуту, если вкладка открыта
    void now;
  }

  /* ---------------- навигация ---------------- */

  const PAGES = ['home', 'versions', 'mods', 'settings'];

  function navigate(page) {
    if (!PAGES.includes(page)) return;
    state.page = page;
    document.querySelectorAll('.page').forEach((el) => el.classList.toggle('active', el.id === `page-${page}`));
    document.querySelectorAll('.nav-item[data-page]').forEach((el) => el.classList.toggle('active', el.dataset.page === page));
    document.querySelector('.main').scrollTop = 0;
    if (page === 'versions') ensureManifest(false);
    if (page === 'mods') openModsPage();
  }

  function bindNavigation() {
    document.querySelectorAll('[data-page]').forEach((el) => {
      if (el.classList.contains('nav-item') || el.tagName === 'BUTTON') {
        el.addEventListener('click', () => navigate(el.dataset.page));
      }
    });
  }

  /* ---------------- главная ---------------- */

  function selectedVersionInfo() {
    return state.installed.find((v) => v.id === state.selected) || null;
  }

  function renderHome() {
    const versionSelect = $('home-version');
    versionSelect.innerHTML = state.installed.length
      ? state.installed.map((v) => `<option value="${esc(v.id)}">${esc(v.id)}</option>`).join('')
      : '<option value="">Установите Minecraft</option>';
    versionSelect.value = state.selected || '';
    versionSelect.disabled = !state.installed.length || state.launch.state !== 'idle';
    $('home-account-name').textContent = state.auth.profile
      ? `${state.auth.profile.name} · ${state.auth.mode === 'ely' ? 'Ely.by' : state.auth.mode === 'offline' ? 'Офлайн' : 'Microsoft'}`
      : 'Войти в аккаунт';
    const selected = selectedVersionInfo();
    const name = $('play-version-name');
    const sub = $('play-version-sub');
    if (name && sub) {
      if (selected) {
        name.textContent = selected.id;
        const kind = installedTypeText(selected);
        const parent = selected.inheritsFrom ? ` · ${selected.inheritsFrom}` : '';
        sub.textContent = `${kind}${parent}`;
      } else {
        name.textContent = 'не выбрана';
        sub.textContent = state.installed.length
          ? 'Выберите установленную версию в разделе «Версии»'
          : 'Установите Minecraft в разделе «Версии»';
      }
    }
    renderLaunch();
  }

  /* ---------------- запуск ---------------- */

  function renderLaunch() {
    const btn = $('play-btn');
    const label = $('play-label');
    const status = $('play-status');
    const bar = $('play-progress-bar');
    const text = $('play-status-text');
    const st = state.launch.state;
    $('restart-btn').disabled = st !== 'idle';
    $('home-version').disabled = !state.installed.length || st !== 'idle';
    $('home-delay').disabled = st !== 'idle' && st !== 'delayed';
    $('home-repair').disabled = st !== 'idle';

    btn.classList.toggle('busy', st === 'preparing');
    if (st === 'delayed') {
      btn.disabled = false;
      label.textContent = `Отмена · ${state.launch.seconds} с`;
      status.hidden = true;
    } else if (st === 'preparing') {
      btn.disabled = true;
      label.textContent = 'Запуск…';
      status.hidden = false;
      const l = state.launch;
      if (typeof l.percent === 'number') {
        bar.classList.remove('indeterminate');
        bar.style.width = `${Math.max(0, Math.min(100, l.percent))}%`;
        const bytes = l.bytesTotal && l.percent < 100 ? ` · ${fmtBytes(l.bytesDone)} из ${fmtBytes(l.bytesTotal)}` : '';
        text.textContent = `${l.message || 'Подготовка…'} · ${l.percent >= 100 ? 'готово' : `${Math.round(l.percent)}%`}${bytes}`;
      } else {
        bar.classList.add('indeterminate');
        bar.style.width = '';
        text.textContent = l.message || 'Подготовка к запуску Minecraft…';
      }
    } else if (st === 'running') {
      btn.disabled = true;
      label.textContent = 'Игра запущена';
      status.hidden = true;
    } else {
      btn.disabled = false;
      label.textContent = 'Играть';
      status.hidden = true;
    }

    const err = $('launch-error');
    if (state.launchError) {
      err.hidden = false;
      $('launch-error-title').textContent = state.launchError.title || 'Игра не запустилась';
      $('launch-error-message').textContent = state.launchError.message || '';
      const tail = $('launch-error-tail');
      if (state.launchError.tail) {
        tail.hidden = false;
        tail.textContent = state.launchError.tail;
      } else {
        tail.hidden = true;
        tail.textContent = '';
      }
    } else {
      err.hidden = true;
    }
  }

  function showLaunchError(title, message, tail = '') {
    state.launchError = { title, message, tail };
    state.launch = { state: 'idle', versionId: '' };
    renderLaunch();
  }

  async function doLaunch(versionId) {
    if (state.launch.state !== 'idle') return;
    if (!state.installed.length) {
      toast('Сначала установите версию Minecraft', 'warn');
      navigate('versions');
      return;
    }
    const id = versionId || state.selected || (state.installed[0] && state.installed[0].id) || '';
    if (!id) {
      navigate('versions');
      return;
    }
    state.launchError = null;
    state.launch = { state: 'preparing', versionId: id, message: 'Проверка сессии и подготовка файлов…' };
    if (state.page !== 'home') navigate('home');
    renderLaunch();
    if (state.page !== 'home') renderHome();

    let res;
    try {
      res = await api.launch.game(id, { repair: $('home-repair').checked });
    } catch (err) {
      showLaunchError('Игра не запустилась', err && err.message ? err.message : String(err));
      return;
    }
    if (res && res.ok) {
      // Состояние придёт событиями launch (running / exited)
      if (state.launch.state === 'preparing') {
        state.launch = { state: 'running', versionId: id, pid: res.pid };
        renderLaunch();
      }
      return;
    }
    if (!res) return;
    if (res.code === 'NO_AUTH' || res.code === 'AUTH') {
      state.launch = { state: 'idle', versionId: '' };
      renderLaunch();
      toast(res.message || 'Войдите в учётную запись Microsoft', 'warn');
      navigate('settings');
      const card = $('account-card');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if (res.code === 'NO_VERSION' || res.code === 'NOT_INSTALLED') {
      state.launch = { state: 'idle', versionId: '' };
      renderLaunch();
      toast(res.message, 'warn');
      navigate('versions');
      return;
    }
    if (res.code === 'INSTALLING') {
      state.launch = { state: 'idle', versionId: '' };
      renderLaunch();
      toast(res.message, 'warn');
      navigate('versions');
      return;
    }
    if (res.code === 'RUNNING') {
      state.launch = { state: 'running', versionId: id };
      renderLaunch();
      return;
    }
    // NO_JAVA, LAUNCH_FAILED и прочее — ошибка уже пришла событием launch/error;
    // если события не было, показываем сообщение сами.
    if (state.launch.state === 'preparing') {
      showLaunchError('Игра не запустилась', res.message || 'Неизвестная ошибка');
    }
  }

  /* ---------------- каталог версий ---------------- */

  async function ensureManifest(force) {
    if (state.manifestLoading) return;
    if (state.manifest && !force) return;
    state.manifestLoading = true;
    state.manifestError = '';
    renderVersions();
    try {
      const res = await api.versions.manifest(Boolean(force));
      if (res.ok) {
        state.manifest = res.manifest;
        if (res.manifest.stale) toast('Нет связи с Mojang — показан сохранённый каталог версий', 'warn');
        else if (force) toast('Каталог версий обновлён', 'ok');
      } else {
        state.manifestError = res.message || 'Не удалось загрузить каталог';
        toast(state.manifestError, 'err');
      }
    } catch (err) {
      state.manifestError = err && err.message ? err.message : String(err);
      toast(state.manifestError, 'err');
    }
    state.manifestLoading = false;
    renderVersions();
    onModsManifest();
  }

  function filteredVersions() {
    if (!state.manifest || !Array.isArray(state.manifest.versions)) return [];
    return state.manifest.versions.filter((v) => {
      if (state.filter === 'release' && v.type !== 'release') return false;
      if (state.filter === 'snapshot' && v.type !== 'snapshot') return false;
      if (state.filter === 'old' && !(v.type || '').startsWith('old')) return false;
      if (state.search && !v.id.toLowerCase().includes(state.search)) return false;
      return true;
    });
  }

  const ROW_LIMIT = 250;

  function versionRowHtml(entry, latestRelease) {
    const id = entry.id;
    const installedInfo = state.installed.find((v) => v.id === id) || null;
    const installed = Boolean(installedInfo);
    const job = state.installing.get(id);
    const error = state.installErrors.get(id);
    const current = state.selected === id;
    const confirming = state.confirmDelete === id;
    const kind = versionKind(entry);
    const modded = Boolean(installedInfo && (installedInfo.type === 'modified' || installedInfo.inheritsFrom));
    const badgeIcon = modded ? 'mods' : 'box';

    let chips = modded
      ? `<span class="chip ${installedChipClass(installedInfo)} sm">${esc(installedTypeText(installedInfo))}</span>`
      : `<span class="chip ${kind === 'release' ? 'green' : kind === 'snapshot' ? 'blue' : 'amber'} sm">${esc(typeLabel(entry.type))}</span>`;
    if (id === latestRelease) chips += '<span class="chip green sm">Актуальная</span>';
    if (installed) chips += '<span class="chip green sm">Установлена</span>';
    if (current) chips += '<span class="chip outline sm">Выбрана</span>';

    let actions = '';
    if (job) {
      actions = `<button class="btn ghost small" type="button" data-action="cancel" data-id="${esc(id)}">${icon('x', 'sm')}Отмена</button>`;
    } else if (installed) {
      if (!current) actions += `<button class="btn ghost small" type="button" data-action="select" data-id="${esc(id)}">Выбрать</button>`;
      if (installedInfo.launchable === false) {
        actions += `<button class="btn ghost small" type="button" disabled title="Клиентский jar не найден">${icon('play', 'sm')}Играть</button>`;
      } else {
        actions += `<button class="btn primary small" type="button" data-action="launch" data-id="${esc(id)}">${icon('play', 'sm')}Играть</button>`;
      }
      actions += `<button class="btn ${confirming ? 'danger' : 'ghost'} small icon-only" type="button" data-action="delete" data-id="${esc(id)}" title="${confirming ? 'Нажмите ещё раз для удаления' : 'Удалить версию'}" aria-label="${confirming ? 'Подтвердить удаление' : 'Удалить версию'}">${confirming ? icon('alert', 'sm') : icon('trash', 'sm')}</button>`;
    } else {
      actions = `<button class="btn ${error ? 'ghost' : 'primary'} small" type="button" data-action="install" data-id="${esc(id)}">${icon('download', 'sm')}${error ? 'Повторить' : 'Установить'}</button>`;
    }

    let meta;
    if (modded) {
      const parts = [installedTypeText(installedInfo)];
      if (installedInfo.inheritsFrom) parts.push(`родитель: ${installedInfo.inheritsFrom}`);
      if (installedInfo.launchable === false) parts.push('клиентский jar не найден — переустановите версию');
      meta = parts.join(' · ');
    } else if (installedInfo && installedInfo.launchable === false) {
      meta = 'клиентский jar не найден — переустановите версию';
    } else {
      meta = kind === 'release' ? 'стабильный релиз' : kind === 'snapshot' ? 'тестовый снапшот' : 'старая версия';
    }

    const progress = `<div class="v-progress"${job ? '' : ' hidden'}><div class="progress"><div class="progress-bar"></div></div><span class="v-progress-text"></span></div>`;
    const errorHtml = error && !job ? `<div class="v-err">${esc(error)}</div>` : '';

    return `<div class="v-row${current ? ' current' : ''}" data-id="${esc(id)}">
      <div class="v-badge ${kind}">${icon(badgeIcon)}</div>
      <div class="v-info">
        <div class="v-name-line"><span class="v-name">${esc(id)}</span>${chips}</div>
        <div class="v-meta">${esc(meta)}</div>
        ${progress}
        ${errorHtml}
      </div>
      <div class="v-actions">${actions}</div>
    </div>`;
  }

  function paintRowProgress(row, job) {
    const box = row.querySelector('.v-progress');
    const bar = row.querySelector('.progress-bar');
    const text = row.querySelector('.v-progress-text');
    if (!box || !bar || !text) return;
    box.hidden = false;
    if (job.percent == null) {
      bar.classList.add('indeterminate');
      bar.style.width = '';
      text.textContent = job.detail || 'Подготовка…';
    } else {
      bar.classList.remove('indeterminate');
      bar.style.width = `${Math.max(0, Math.min(100, job.percent))}%`;
      const bytes = job.bytesTotal ? ` · ${fmtBytes(job.bytesDone)} из ${fmtBytes(job.bytesTotal)}` : '';
      text.textContent = `${job.detail ? `${job.detail} · ` : ''}${Math.round(job.percent)}%${bytes}`;
    }
  }

  function renderVersions() {
    const list = $('version-list');
    const foot = $('version-foot');

    document.querySelectorAll('#version-tabs .tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.filter === state.filter));
    $('manifest-refresh').classList.toggle('spinning', state.manifestLoading);

    const moddedMode = state.filter === 'modded';
    const versionCard = document.querySelector('#page-versions .version-card');
    if (versionCard) versionCard.hidden = moddedMode;
    $('modded-panel').hidden = !moddedMode;
    if (moddedMode) {
      renderModdedPanel();
      return;
    }

    if (!state.manifest) {
      if (state.manifestLoading) {
        list.innerHTML = `<div class="version-skeleton">${'<div class="sk"></div>'.repeat(6)}</div>`;
        foot.innerHTML = '<span>Загружаем каталог Mojang…</span><span>Minecraft Java Edition</span>';
      } else if (state.manifestError) {
        list.innerHTML = `<div class="version-empty">Не удалось загрузить каталог версий.<br>${esc(state.manifestError)}<br><br><button class="btn primary small" type="button" data-action="reload">${icon('refresh', 'sm')}Повторить</button></div>`;
        foot.innerHTML = '<span>Каталог недоступен</span><span>Mojang</span>';
      } else {
        list.innerHTML = '<div class="version-empty">Каталог ещё не загружен.</div>';
        foot.innerHTML = '<span></span><span>Mojang</span>';
      }
      return;
    }

    const latestRelease = state.manifest.latest && state.manifest.latest.release;
    // Установленные мод-версии (Fabric/Forge) отсутствуют в каталоге Mojang —
    // показываем их первыми в списке, чтобы их можно было выбрать, запустить или удалить.
    const manifestIds = new Set(state.manifest.versions.map((v) => v.id));
    const extra = (state.filter === 'snapshot' || state.filter === 'old' ? [] : state.installed
      .filter((v) => !manifestIds.has(v.id))
      .filter((v) => !state.search || v.id.toLowerCase().includes(state.search))
      .map((v) => ({ id: v.id, type: 'modified', releaseTime: v.releaseTime })));
    const all = [...extra, ...filteredVersions()];
    const shown = all.slice(0, ROW_LIMIT);

    if (!shown.length) {
      list.innerHTML = `<div class="version-empty">${state.search ? `По запросу «${esc(state.search)}» ничего не найдено.` : 'В этой категории пока нет версий.'}</div>`;
    } else {
      list.innerHTML = shown.map((entry) => versionRowHtml(entry, latestRelease)).join('');
      for (const [id, job] of state.installing.entries()) {
        const row = list.querySelector(`.v-row[data-id="${CSS.escape(id)}"]`);
        if (row) paintRowProgress(row, job);
      }
    }

    const total = state.manifest.versions.length;
    const parts = [`Показано ${shown.length} из ${all.length} ${plural(all.length, 'версии', 'версий', 'версий')}`];
    if (all.length > ROW_LIMIT) parts.push(`уточните поиск, чтобы увидеть остальные`);
    if (state.manifest.stale) parts.push('каталог из кэша');
    foot.innerHTML = `<span>${esc(parts.join(' · '))} · всего в каталоге ${total}</span><span>Mojang · version_manifest_v2</span>`;
  }

  function updateRowForJob(id) {
    const list = $('version-list');
    const row = list.querySelector(`.v-row[data-id="${CSS.escape(id)}"]`);
    const job = state.installing.get(id);
    if (!row || !job) return false;
    paintRowProgress(row, job);
    return true;
  }

  /* ---------------- версии: установленные ---------------- */

  function moddedLoaderName(loader) {
    return loader === 'forge' ? 'Forge' : 'Fabric';
  }

  function renderModdedPanel() {
    const m = state.modded;
    const mcSel = $('modded-mc');
    const errNode = $('modded-error');

    // Загрузчик
    document.querySelectorAll('#modded-loader .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.loader === (m.loader || 'fabric'));
    });

    // Список версий Minecraft (релизы из каталога Mojang)
    const releases = state.manifest && Array.isArray(state.manifest.versions)
      ? state.manifest.versions.filter((v) => v.type === 'release')
      : [];
    if (!releases.length) {
      mcSel.innerHTML = '<option value="">Нет данных</option>';
      mcSel.disabled = true;
      m.gameVersion = '';
      m.loadersKey = '';
      moddedLoadersSeq += 1;
      $('modded-loader-version').innerHTML = '<option value="">Выберите версию Minecraft</option>';
      $('modded-loader-version').disabled = true;
      if (state.manifestError) {
        errNode.textContent = `Не удалось загрузить каталог версий: ${state.manifestError}. Нажмите кнопку обновления каталога справа сверху.`;
        errNode.hidden = false;
      } else {
        errNode.hidden = true;
        if (!state.manifestLoading) ensureManifest(false);
      }
      renderModdedProgress();
      return;
    }

    if (!m.gameVersion || !releases.some((v) => v.id === m.gameVersion)) {
      const preferred = (state.selected && releases.find((v) => v.id === state.selected)) || null;
      const latestId = state.manifest.latest && state.manifest.latest.release;
      const latest = (latestId && releases.find((v) => v.id === latestId)) || releases[0];
      m.gameVersion = (preferred || latest).id;
      m.loadersKey = '';
    }
    mcSel.disabled = false;
    mcSel.innerHTML = releases.map((v) => {
      const tags = [];
      if (v.id === (state.manifest.latest && state.manifest.latest.release)) tags.push('актуальная');
      if (v.id === state.selected) tags.push('выбрана');
      return `<option value="${esc(v.id)}">${esc(v.id)}${tags.length ? ` · ${tags.join(', ')}` : ''}</option>`;
    }).join('');
    mcSel.value = m.gameVersion;

    renderModdedLoaderVersions(m.gameVersion);
    renderModdedProgress();
  }

  async function renderModdedLoaderVersions(gameVersion, force = false) {
    const m = state.modded;
    const sel = $('modded-loader-version');
    const errNode = $('modded-error');
    errNode.hidden = true;

    if (!gameVersion) {
      m.loadersKey = '';
      moddedLoadersSeq += 1;
      sel.innerHTML = '<option value="">Выберите версию Minecraft</option>';
      sel.disabled = true;
      return;
    }

    const key = `${m.loader}|${gameVersion}`;
    if (!force && m.loadersKey === key) return;
    m.loadersKey = key;
    const seq = ++moddedLoadersSeq;
    const loader = m.loader || 'fabric';
    const name = moddedLoaderName(loader);

    sel.disabled = true;
    sel.innerHTML = '<option value="">Загрузка версий…</option>';

    let data;
    try {
      data = await api.modded.loaders(loader, gameVersion);
    } catch (err) {
      data = { ok: false, message: err && err.message ? err.message : String(err) };
    }
    if (seq !== moddedLoadersSeq) return;
    if (!data || !data.ok) {
      m.loadersKey = '';
      sel.innerHTML = '<option value="">Нет версий</option>';
      errNode.textContent = data && data.message ? data.message : `Не удалось получить список версий ${name}`;
      errNode.hidden = false;
      return;
    }

    const versions = Array.isArray(data.versions) ? data.versions : [];
    if (!versions.length) {
      m.loadersKey = '';
      sel.innerHTML = '<option value="">Нет версий</option>';
      errNode.textContent = `${name} не поддерживает Minecraft ${gameVersion} — выберите другую версию или другой загрузчик.`;
      errNode.hidden = false;
      return;
    }

    sel.innerHTML = '';
    versions.forEach((v) => {
      const opt = document.createElement('option');
      opt.value = v.version;
      if (loader === 'forge') {
        opt.textContent = `${v.version}${v.recommended ? ' (рекомендовано)' : ''}${v.latest && !v.recommended ? ' (последняя)' : ''}`;
      } else {
        opt.textContent = `${v.version}${v.stable ? ' (стабильная)' : ''}`;
      }
      sel.appendChild(opt);
    });
    let preferred = versions.find((v) => (loader === 'forge' ? v.recommended : v.stable))
      || versions.find((v) => v.latest)
      || versions[0];
    if (m.savedVersion && versions.some((v) => v.version === m.savedVersion)) {
      preferred = versions.find((v) => v.version === m.savedVersion) || preferred;
    }
    sel.value = preferred.version;
    sel.disabled = false;
    m.loaderVersion = preferred.version;
    m.savedVersion = '';
  }

  function renderModdedProgress() {
    const m = state.modded;
    const job = m.jobId ? state.installing.get(m.jobId) : null;
    const bar = $('modded-progress-bar');
    const text = $('modded-progress-text');
    $('btn-modded-cancel').hidden = !job;
    $('btn-modded-install').disabled = Boolean(job);
    $('btn-modded-label').textContent = job ? 'Установка…' : 'Установить';
    if (!job) {
      $('modded-progress').hidden = true;
      bar.classList.remove('indeterminate');
      bar.style.width = '0%';
      text.textContent = '';
      return;
    }
    $('modded-progress').hidden = false;
    if (typeof job.percent === 'number') {
      bar.classList.remove('indeterminate');
      bar.style.width = Math.max(0, Math.min(100, job.percent)) + '%';
      const bytes = job.bytesTotal ? ` · ${fmtBytes(job.bytesDone)} из ${fmtBytes(job.bytesTotal)}` : '';
      text.textContent = `${Math.round(job.percent)}%${bytes}${job.detail ? ` · ${job.detail}` : ''}`;
    } else {
      bar.classList.add('indeterminate');
      bar.style.width = '';
      text.textContent = job.detail || 'Подготовка…';
    }
  }

  /* ---------------- моды Modrinth ---------------- */

  const MOD_CATEGORY_RU = {
    optimization: 'Оптимизация', utility: 'Утилиты', library: 'Библиотеки', gameplay: 'Геймплей',
    adventure: 'Приключения', decoration: 'Декорации', worldgen: 'Генерация мира', mobs: 'Мобы',
    equipment: 'Снаряжение', management: 'Управление', storage: 'Хранилища', technology: 'Технологии',
    magic: 'Магия', transportation: 'Транспорт', food: 'Еда', economy: 'Экономика', minigame: 'Мини-игры',
    social: 'Социальные', cursed: 'Курьёзные', realistic: 'Реализм', themed: 'Тематические',
    tweaks: 'Твики', fonts: 'Шрифты', api: 'API', lighting: 'Освещение', chunks: 'Чанки',
  };

  function fmtCount(n) {
    const value = Number(n) || 0;
    if (value >= 1000000) return `${(value / 1000000).toFixed(1).replace('.', ',')} млн`;
    if (value >= 1000) return `${Math.round(value / 1000)} тыс.`;
    return String(value);
  }

  function guessGameVersionFromId(id, releases) {
    const value = String(id || '');
    if (!value) return '';
    const sorted = [...releases].sort((a, b) => b.id.length - a.id.length);
    const exact = sorted.find((v) => value === v.id);
    if (exact) return exact.id;
    const token = sorted.find((v) => value === v.id
      || value.startsWith(`${v.id}-`)
      || value.endsWith(`-${v.id}`)
      || value.includes(`-${v.id}-`));
    return token ? token.id : '';
  }

  function modIconHtml(iconUrl, small = false) {
    return `<span class="mod-icon-wrap${small ? ' sm' : ''}">${icon('box')}${iconUrl ? `<img class="mod-icon" src="${esc(iconUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}</span>`;
  }

  function modsReleases() {
    return state.manifest && Array.isArray(state.manifest.versions)
      ? state.manifest.versions.filter((v) => v.type === 'release')
      : [];
  }

  function populateModsMc() {
    const m = state.mods;
    const sel = $('mods-mc');
    const releases = modsReleases();
    if (!releases.length) {
      sel.innerHTML = '<option value="">Загрузка…</option>';
      sel.disabled = true;
      return false;
    }
    if (!m.gameVersion || !releases.some((v) => v.id === m.gameVersion)) {
      const latestId = state.manifest.latest && state.manifest.latest.release;
      const guessed = guessGameVersionFromId(state.selected, releases);
      const preferred = (guessed && releases.find((v) => v.id === guessed))
        || (state.selected && releases.find((v) => v.id === state.selected))
        || (latestId && releases.find((v) => v.id === latestId))
        || releases[0];
      m.gameVersion = preferred.id;
      m.loaded = false;
      // Если выбрана мод-версия, подставляем её загрузчик.
      const selectedId = String(state.selected || '');
      if (/forge/i.test(selectedId)) m.loader = 'forge';
      else if (/fabric/i.test(selectedId)) m.loader = 'fabric';
      const loaderSel = $('mods-loader');
      if (loaderSel) loaderSel.value = m.loader;
    }
    sel.disabled = false;
    sel.innerHTML = releases.map((v) => {
      const tags = [];
      if (v.id === (state.manifest.latest && state.manifest.latest.release)) tags.push('актуальная');
      if (v.id === state.selected) tags.push('выбрана');
      return `<option value="${esc(v.id)}">${esc(v.id)}${tags.length ? ` · ${tags.join(', ')}` : ''}</option>`;
    }).join('');
    sel.value = m.gameVersion;
    return true;
  }

  function renderMods() {
    const m = state.mods;
    const searchInput = $('mods-search');
    if (document.activeElement !== searchInput && searchInput.value !== m.query) searchInput.value = m.query;
    populateModsMc();
    $('mods-loader').value = m.loader;
    $('mods-sort').value = m.sort;
    renderModsResults();
    renderModsInstalled();
  }

  function modRowHtml(hit) {
    const m = state.mods;
    const installed = (m.installed || []).find((e) => e.projectId === hit.projectId);
    const busy = m.busy.has(hit.projectId);
    const cats = (hit.categories || []).slice(0, 3)
      .map((c) => `<span class="chip sm">${esc(MOD_CATEGORY_RU[c] || c)}</span>`)
      .join('');
    const actions = installed
      ? `<span class="chip green">Установлен</span><button class="btn ghost small" type="button" data-mod-action="remove" data-id="${esc(hit.projectId)}" ${busy ? 'disabled' : ''}>${icon('trash', 'sm')}${busy ? 'Удаление…' : 'Удалить'}</button>`
      : `<button class="btn primary small" type="button" data-mod-action="install" data-id="${esc(hit.projectId)}" ${busy ? 'disabled' : ''}>${icon('download', 'sm')}${busy ? 'Установка…' : 'Установить'}</button>`;
    return `<div class="mod-row${installed ? ' installed' : ''}" data-id="${esc(hit.projectId)}">
      ${modIconHtml(hit.iconUrl)}
      <div class="mod-info">
        <div class="mod-title-line"><span class="mod-title" title="${esc(hit.title)}">${esc(hit.title)}</span><span class="mod-author">${esc(hit.author || '')}</span></div>
        <p class="mod-desc">${esc(hit.description || '')}</p>
        <div class="mod-meta">
          <span title="Скачивания">${icon('download', 'xs')}${esc(fmtCount(hit.downloads))}</span>
          <span title="Подписки">★ ${esc(fmtCount(hit.follows))}</span>
          ${cats}
        </div>
      </div>
      <div class="mod-actions">${actions}</div>
    </div>`;
  }

  function renderModsResults() {
    const m = state.mods;
    renderModsPagination();
    const list = $('mods-results');
    const foot = $('mods-foot');
    if (m.loading) {
      list.innerHTML = `<div class="mods-skeleton">${'<div class="sk mod-sk"></div>'.repeat(5)}</div>`;
      foot.innerHTML = '<span>Загружаем каталог Modrinth…</span><span>Modrinth API v2</span>';
      return;
    }
    const releasesReady = modsReleases().length > 0;
    if (!releasesReady && !m.hits.length) {
      const message = state.manifestError
        ? `Не удалось загрузить каталог версий Minecraft: ${state.manifestError}`
        : 'Загружаем каталог версий Minecraft…';
      list.innerHTML = `<div class="version-empty">${esc(message)}</div>`;
      foot.innerHTML = '<span>Нужен каталог версий Mojang</span><span>Modrinth API v2</span>';
      return;
    }
    if (m.error) {
      list.innerHTML = `<div class="version-empty">Не удалось загрузить моды из Modrinth.<br>${esc(m.error)}<br><br><button class="btn primary small" type="button" data-mod-action="retry">${icon('refresh', 'sm')}Повторить</button></div>`;
      foot.innerHTML = '<span>Modrinth недоступен</span><span>Проверьте подключение к интернету</span>';
      return;
    }
    if (!m.loaded) {
      list.innerHTML = '<div class="version-empty">Выберите загрузчик и версию Minecraft — список модов загрузится автоматически.</div>';
      foot.innerHTML = '<span></span><span>Modrinth API v2</span>';
      return;
    }
    if (!m.hits.length) {
      list.innerHTML = `<div class="version-empty">${m.query ? `По запросу «${esc(m.query)}» ничего не найдено.` : 'Для этой версии и загрузчика модов не найдено.'}</div>`;
      foot.innerHTML = `<span>Найдено 0 · ${esc(moddedLoaderName(m.loader))} · Minecraft ${esc(m.gameVersion)}</span><span>Modrinth API v2</span>`;
      return;
    }
    list.innerHTML = m.hits.map(modRowHtml).join('');
    const start = (m.page - 1) * 20 + 1;
    foot.innerHTML = `<span>Показано ${start}–${start + m.hits.length - 1} из ${m.total} · ${esc(moddedLoaderName(m.loader))} · Minecraft ${esc(m.gameVersion)}</span><span>Modrinth API v2</span>`;
  }

  function renderModsPagination() {
    const m = state.mods;
    const nav = $('mods-pagination');
    const pages = Math.max(1, Math.ceil(m.total / 20));
    nav.hidden = !m.loaded || !!m.error || pages <= 1;
    if (nav.hidden) { nav.innerHTML = ''; return; }
    const button = (page, text, disabled = false) => `<button class="btn ghost small" type="button" data-mod-page="${page}" ${disabled || m.loading ? 'disabled' : ''} ${page === m.page && text === String(page) ? 'aria-current="page"' : ''}>${text}</button>`;
    const visible = [...new Set([1, m.page - 1, m.page, m.page + 1, pages])].filter((p) => p >= 1 && p <= pages).sort((a, b) => a - b);
    let previous = 0;
    const numbers = visible.map((page) => {
      const gap = previous && page - previous > 1 ? '<span class="pagination-gap" aria-hidden="true">…</span>' : '';
      previous = page;
      return gap + button(page, String(page), page === m.page);
    }).join('');
    nav.innerHTML = button(m.page - 1, 'Назад', m.page <= 1) + numbers + button(m.page + 1, 'Далее', m.page >= pages);
  }

  function renderModsInstalled() {
    const m = state.mods;
    const box = $('mods-installed');
    const list = m.installed;
    $('mods-count').textContent = list ? String(list.length) : '…';
    if (list === null) {
      box.innerHTML = '<div class="act-empty">Загружаем список…</div>';
      return;
    }
    if (!list.length) {
      box.innerHTML = `<div class="mods-empty">${icon('mods')}<strong>Моды ещё не установлены</strong><span>Найдите мод в каталоге и нажмите «Установить» — файл появится в папке mods и в этом списке.</span></div>`;
      return;
    }
    box.innerHTML = list.map((e) => {
      const busy = m.busy.has(e.projectId);
      const stateNote = !e.present
        ? ' · файл не найден'
        : e.active === false
          ? ` · ждёт запуска ${moddedLoaderName(e.loader)}`
          : '';
      return `<div class="mod-item${e.present ? '' : ' missing'}">
        ${modIconHtml(e.iconUrl, true)}
        <span class="mod-item-info">
          <strong title="${esc(e.title || e.filename)}">${esc(e.title || e.filename)}</strong>
          <small title="${esc(e.filename)}">${esc(moddedLoaderName(e.loader))} ${esc(e.gameVersion || '')} · ${esc(e.filename)}${esc(stateNote)}</small>
        </span>
        <button class="btn ghost icon-only small" type="button" data-mod-action="remove" data-id="${esc(e.projectId)}" title="Удалить мод" aria-label="Удалить мод" ${busy ? 'disabled' : ''}>${busy ? '…' : icon('trash', 'sm')}</button>
      </div>`;
    }).join('');
  }

  async function loadInstalledMods() {
    let res;
    try {
      res = await api.mods.list();
    } catch (err) {
      res = { ok: false, message: err && err.message ? err.message : String(err) };
    }
    if (!res || !res.ok) {
      toast((res && res.message) || 'Не удалось прочитать список установленных модов', 'err');
      if (state.mods.installed === null) state.mods.installed = [];
    } else {
      state.mods.installed = Array.isArray(res.installed) ? res.installed : [];
    }
    renderModsInstalled();
    renderModsResults();
  }

  async function searchMods(reset = true, page = 1) {
    const m = state.mods;
    if (!m.gameVersion) return;
    const seq = ++m.requestSeq;
    const targetPage = reset ? 1 : page;
    m.loading = true;
    m.error = '';
    m.loaded = true;
    if (reset) { m.page = 1; m.total = 0; }
    renderModsResults();
    let res;
    try {
      res = await api.mods.search({
        query: m.query,
        loader: m.loader,
        gameVersion: m.gameVersion,
        sort: m.sort,
        limit: 20,
        offset: (targetPage - 1) * 20,
      });
    } catch (err) {
      res = { ok: false, message: err && err.message ? err.message : String(err) };
    }
    if (seq !== m.requestSeq) return;
    m.loading = false;
    if (!res || !res.ok) {
      if (reset) {
        m.hits = [];
        m.total = 0;
        m.error = (res && res.message) || 'Не удалось загрузить каталог Modrinth';
      } else {
        toast((res && res.message) || 'Не удалось загрузить следующую страницу', 'err');
      }
      renderModsResults();
      return;
    }
    const hits = Array.isArray(res.hits) ? res.hits : [];
    m.hits = hits;
    m.page = targetPage;
    m.total = Math.max(0, Number(res.total) || m.hits.length);
    m.error = '';
    renderModsResults();
    if (!reset && state.page === 'mods') $('mods-pagination').scrollIntoView({ block: 'nearest' });
  }

  function openModsPage() {
    ensureManifest(false);
    renderMods();
    loadInstalledMods();
    if (populateModsMc() && !state.mods.loaded && !state.mods.loading) searchMods(true);
  }

  function onModsManifest() {
    if (state.page !== 'mods') return;
    const ready = populateModsMc();
    renderModsResults();
    if (ready && !state.mods.loaded && !state.mods.loading) searchMods(true);
  }

  async function installModFromList(projectId) {
    const m = state.mods;
    if (m.busy.has(projectId)) return;
    const hit = m.hits.find((h) => h.projectId === projectId);
    const title = hit ? hit.title : projectId;
    const loader = m.loader;
    const gameVersion = m.gameVersion;
    m.busy.add(projectId);
    renderModsResults();
    renderModsInstalled();
    toast(`Установка «${title}»…`, 'info', 2400);
    let res;
    try {
      res = await api.mods.install({ projectId, loader, gameVersion });
    } catch (err) {
      res = { ok: false, message: err && err.message ? err.message : String(err) };
    }
    m.busy.delete(projectId);
    if (res && res.ok) {
      if (Array.isArray(res.mods)) m.installed = res.mods;
      const installed = Array.isArray(res.installed) ? res.installed : [];
      const extraCount = Math.max(0, installed.length - 1);
      const extra = extraCount > 0
        ? ` (+${extraCount} ${plural(extraCount, 'зависимость', 'зависимости', 'зависимостей')})`
        : '';
      toast(`Установлено: ${title}${extra}`, 'ok', 5000);
      addActivity(`Установлен мод ${title}${extra} для ${moddedLoaderName(loader)} ${gameVersion}`, 'ok');
      if (res.warnings && res.warnings.length) {
        toast(`Не все зависимости установлены: ${res.warnings[0]}`, 'warn', 6500);
      }
    } else {
      const message = (res && res.message) || 'Не удалось установить мод';
      toast(`Не удалось установить «${title}»: ${message}`, 'err', 7000);
      addActivity(`Ошибка установки мода ${title}: ${message}`, 'err');
    }
    renderModsResults();
    renderModsInstalled();
  }

  async function removeModFromList(projectId) {
    const m = state.mods;
    if (m.busy.has(projectId)) return;
    m.busy.add(projectId);
    renderModsResults();
    renderModsInstalled();
    let res;
    try {
      res = await api.mods.remove(projectId);
    } catch (err) {
      res = { ok: false, message: err && err.message ? err.message : String(err) };
    }
    m.busy.delete(projectId);
    if (res && res.ok) {
      if (Array.isArray(res.mods)) m.installed = res.mods;
      toast('Мод удалён из папки mods', 'ok');
      addActivity('Мод удалён из папки mods', 'info');
    } else {
      toast((res && res.message) || 'Не удалось удалить мод', 'err', 6000);
    }
    renderModsResults();
    renderModsInstalled();
  }

  function bindModsUi() {
    const m = state.mods;
    const runSearch = () => {
      clearTimeout(modsSearchTimer);
      searchMods(true);
    };

    $('mods-search').addEventListener('input', (e) => {
      m.query = e.target.value.trim();
      m.requestSeq += 1;
      m.loading = true;
      renderModsResults();
      clearTimeout(modsSearchTimer);
      modsSearchTimer = setTimeout(() => searchMods(true), 450);
    });
    $('mods-search').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runSearch();
      }
    });
    $('mods-loader').addEventListener('change', (e) => {
      m.loader = e.target.value === 'forge' ? 'forge' : 'fabric';
      runSearch();
    });
    $('mods-mc').addEventListener('change', (e) => {
      m.gameVersion = e.target.value;
      runSearch();
    });
    $('mods-sort').addEventListener('change', (e) => {
      m.sort = e.target.value;
      runSearch();
    });
    $('mods-refresh').addEventListener('click', () => {
      if (state.page !== 'mods') return;
      if (!state.manifest) ensureManifest(true);
      runSearch();
      loadInstalledMods();
    });
    $('mods-open-folder').addEventListener('click', async () => {
      const res = await api.mods.openFolder();
      if (!res || !res.ok) toast((res && res.message) || 'Не удалось открыть папку mods', 'err');
    });

    const onAction = (e) => {
      const btn = e.target.closest('[data-mod-action]');
      if (!btn) return;
      const action = btn.dataset.modAction;
      if (action === 'retry') {
        if (state.mods.gameVersion) {
          state.mods.loaded = false;
          searchMods(true);
        } else {
          ensureManifest(true);
        }
        return;
      }
      const id = btn.dataset.id;
      if (!id) return;
      if (action === 'install') installModFromList(id);
      else if (action === 'remove') removeModFromList(id);
    };
    $('mods-results').addEventListener('click', onAction);
    $('mods-pagination').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mod-page]');
      if (!btn || btn.disabled || m.loading) return;
      const page = Number(btn.dataset.modPage);
      if (!Number.isInteger(page) || page < 1 || page > Math.ceil(m.total / 20) || page === m.page) return;
      searchMods(false, page);
    });
    $('mods-installed').addEventListener('click', onAction);

    // CSP запрещает inline onerror, поэтому битые иконки Modrinth убираем отсюда.
    const hideBrokenIcon = (e) => {
      const t = e.target;
      if (t && t.classList && t.classList.contains('mod-icon')) t.remove();
    };
    $('mods-results').addEventListener('error', hideBrokenIcon, true);
    $('mods-installed').addEventListener('error', hideBrokenIcon, true);
  }

  async function removeVersion(id) {
    const res = await api.versions.remove(id);
    if (!res.ok) {
      toast(res.message || 'Не удалось удалить версию', 'err');
      return;
    }
    state.installed = res.installed;
    state.selected = res.selected;
    state.confirmDelete = '';
    addActivity(`Версия ${id} удалена`, 'info');
    toast(`Версия ${id} удалена`, 'ok');
    renderAll();
  }

  /* ---------------- настройки ---------------- */

  function sourceLabel(source) {
    switch (source) {
      case 'settings': return 'выбрана вручную';
      case 'JAVA_HOME': return 'JAVA_HOME';
      case 'PATH': return 'PATH';
      case 'runtime': return 'runtime игры';
      default: return 'системная';
    }
  }

  function memoryOutput(mb) {
    return mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} ГБ` : `${mb} МБ`;
  }

  function updateMemoryOutputs() {
    $('set-min-out').textContent = memoryOutput(Number($('set-min').value) || 0);
    $('set-max-out').textContent = memoryOutput(Number($('set-max').value) || 0);
  }

  function renderSettings() {
    const s = state.settings;
    if (!s) return;

    // Память
    sliderMaxMb = Math.min(65536, Math.max(2048, Math.floor((state.totalMemoryMb * 0.9) / 256) * 256));
    const minSlider = $('set-min');
    const maxSlider = $('set-max');
    minSlider.max = String(Math.min(8192, Math.max(sliderMaxMb, s.memoryMinMb)));
    maxSlider.max = String(Math.max(sliderMaxMb, s.memoryMaxMb));
    minSlider.value = String(s.memoryMinMb);
    maxSlider.value = String(s.memoryMaxMb);
    updateMemoryOutputs();
    $('set-total').textContent = state.totalMemoryMb
      ? `Всего ОЗУ на компьютере: ${(state.totalMemoryMb / 1024).toFixed(1)} ГБ`
      : '';

    // Папка игры
    $('set-gamedir').textContent = s.gameDir;

    // Запуск
    if (document.activeElement !== $('set-width')) $('set-width').value = String(s.resolutionWidth || 0);
    if (document.activeElement !== $('set-height')) $('set-height').value = String(s.resolutionHeight || 0);
    $('set-fullscreen').checked = Boolean(s.fullscreen);

    // Аккаунт
    if (document.activeElement !== $('ms-client-id')) $('ms-client-id').value = s.msClientId || '';
  }

  function renderSidebarAccount() {
    const chip = $('account-chip');
    const avatar = $('account-avatar');
    const name = $('account-name');
    const sub = $('account-sub');
    const signed = state.auth.status === 'signed-in' && state.auth.profile;
    chip.classList.toggle('signed', Boolean(signed));
    if (signed) {
      const nick = state.auth.profile.name || 'Player';
      avatar.textContent = nick.slice(0, 1).toUpperCase();
      name.textContent = nick;
      sub.textContent = state.auth.mode === 'offline'
        ? 'Офлайн-режим · вход по нику'
        : state.auth.mode === 'ely' ? 'Ely.by · скины подключены' : state.auth.ownsGame ? 'Minecraft подтверждён' : 'Microsoft · вход выполнен';
    } else if (state.auth.status === 'waiting') {
      avatar.textContent = '…';
      name.textContent = 'Выполняется вход…';
      sub.textContent = state.auth.message || 'Ожидайте';
    } else {
      avatar.textContent = '?';
      name.textContent = 'Войти в аккаунт';
      sub.textContent = 'Аккаунт не подключён';
    }
  }

  function showAuthError(message) {
    const node = $('auth-error');
    node.hidden = !message;
    node.textContent = message || '';
  }

  function renderAuth() {
    const signed = state.auth.status === 'signed-in' && state.auth.profile;
    const elySigned = Boolean(signed && state.auth.mode === 'ely');
    $('ely-skins').hidden = !elySigned;
    $('btn-ely-login').disabled = state.auth.status === 'waiting';
    if (!elySigned) $('ely-preview').getContext('2d').clearRect(0, 0, 128, 256);
    $('acc-signed-in').hidden = !signed;
    $('acc-signed-out').hidden = Boolean(signed);

    const note = $('acc-mode-note');
    if (signed) {
      const p = state.auth.profile;
      const offline = state.auth.mode === 'offline';
      $('acc-avatar').textContent = (p.name || '?').slice(0, 1).toUpperCase();
      $('acc-name').textContent = p.name || '';
      $('acc-uuid').textContent = `UUID: ${p.id || ''}`;
      const owned = $('acc-owned');
      if (offline) {
        owned.textContent = 'Офлайн-режим';
        owned.className = 'chip amber';
        note.textContent = 'Вы вошли по нику в офлайн-режиме. Доступны одиночная игра и серверы с online-mode=false; для официальных серверов войдите через Microsoft.';
        note.hidden = false;
        if (document.activeElement !== $('offline-nick')) $('offline-nick').value = p.name || '';
      } else if (elySigned) {
        owned.textContent = 'Ely.by';
        owned.className = 'chip';
        note.textContent = 'Ely.by — отдельная учётная запись, не заменяющая лицензию Microsoft.';
        note.hidden = false;
      } else {
        owned.textContent = state.auth.ownsGame ? 'Minecraft подтверждён' : 'Владение не подтверждено';
        owned.className = `chip ${state.auth.ownsGame ? 'green' : 'amber'}`;
        note.hidden = true;
        note.textContent = '';
      }
    } else {
      const waiting = state.auth.status === 'waiting' || loginBusy;
      note.hidden = true;
      $('btn-login-label').textContent = waiting ? 'Ожидание входа в браузере…' : 'Войти через Microsoft';
      $('btn-login').disabled = waiting;
      $('btn-login-cancel').hidden = !waiting;
      const status = $('auth-status');
      status.hidden = !(waiting && state.auth.message);
      status.textContent = state.auth.message || '';
      if (state.auth.message && !waiting) {
        // сообщение об ошибке сессии показываем как ошибку
        showAuthError(state.auth.message);
      }
    }
    renderSidebarAccount();
  }

  /* ---------------- общий рендер ---------------- */

  function renderAll() {
    renderSidebarAccount();
    renderHome();
    renderVersions();
    renderMods();
    renderSettings();
    renderAuth();
    $('side-version').textContent = `v${state.app.version}`;
    $('foot-version').textContent = state.app.version;
  }

  /* ---------------- события из main ---------------- */

  function renderUpdate({ phase, message }) {
    const button = $('update-btn');
    button.disabled = ['checking', 'downloading', 'installing'].includes(phase);
    button.dataset.phase = phase;
    button.textContent = ({ ready: 'Установить', manual: 'Открыть GitHub ↗', checking: 'Проверка…',
      downloading: 'Загрузка…', installing: 'Установка…', error: 'Повторить' })[phase] || 'Проверить';
    $('update-status').textContent = message;
    $('update-status').classList.toggle('error', phase === 'error');
  }

  $('update-btn').addEventListener('click', async event => {
    const phase = event.currentTarget.dataset.phase;
    try {
      if (phase === 'manual' || phase === 'ready') await api.updates.apply();
      else await api.updates.check();
    } catch { toast('Не удалось выполнить обновление.', 'err'); }
  });

  function handleEvent(ev) {
    if (!ev || !ev.type) return;
    switch (ev.type) {
      case 'update':
        if (['ready', 'manual'].includes(ev.phase) && $('update-btn').dataset.phase !== 'installing') {
          toast('Обновление Narra доступно в настройках.', 'ok', 9000);
        }
        renderUpdate(ev);
        break;
      case 'narra-account':
        renderNarraAccount(ev.account);
        break;
      case 'auth': {
        const wasWaiting = state.auth.status === 'waiting';
        state.auth = ev.auth || state.auth;
        if (wasWaiting && state.auth.status === 'signed-out' && state.auth.message) {
          showAuthError(state.auth.message);
        }
        renderAuth();
        renderHome();
        break;
      }
      case 'install': {
        const id = ev.id;
        if (!id) break;
        const isModded = id.startsWith('modded:');
        if (ev.done) {
          state.installing.delete(id);
          if (isModded) {
            const m = state.modded;
            const name = moddedLoaderName(m.loader);
            const errNode = $('modded-error');
            if (ev.phase === 'done') {
              m.jobId = '';
              $('modded-error').hidden = true;
              const label = ev.versionId || `${name} ${m.loaderVersion}`;
              addActivity(`Установлена версия ${label} (${name})`, 'ok');
              toast(`${name} установлен: ${label}`, 'ok', 5000);
              if (ev.versionId) {
                api.versions.select(ev.versionId).then((res) => {
                  if (res && res.ok) toast(`Выбрана версия ${ev.versionId}`, 'ok', 2200);
                });
              }
            } else if (ev.phase === 'cancelled') {
              m.jobId = '';
              toast(`Установка ${name} отменена`, 'info');
            } else if (ev.phase === 'error') {
              m.jobId = '';
              const message = ev.error || 'неизвестная ошибка';
              errNode.textContent = `Не удалось установить ${name}: ${message}`;
              errNode.hidden = false;
              addActivity(`Ошибка установки ${name}: ${message}`, 'err');
              toast(`Не удалось установить ${name}: ${message}`, 'err', 7000);
            }
            renderModdedProgress();
            renderHome();
            break;
          }
          if (ev.phase === 'done') {
            state.installErrors.delete(id);
            addActivity(`Версия ${id} установлена`, 'ok');
            toast(`Версия ${id} установлена`, 'ok');
          } else if (ev.phase === 'cancelled') {
            toast(`Установка ${id} отменена`, 'info');
          } else if (ev.phase === 'error') {
            const message = ev.error || 'неизвестная ошибка';
            state.installErrors.set(id, message);
            addActivity(`Ошибка установки ${id}: ${message}`, 'err');
            toast(`Не удалось установить ${id}: ${message}`, 'err', 6000);
          }
          renderVersions();
          renderHome();
          break;
        }
        state.installing.set(id, {
          phase: ev.phase,
          percent: ev.percent,
          detail: ev.detail || '',
          bytesDone: ev.bytesDone || 0,
          bytesTotal: ev.bytesTotal || 0,
        });
        if (isModded) {
          if (state.modded.jobId === id) renderModdedProgress();
          break;
        }
        if (!updateRowForJob(id)) renderVersions();
        break;
      }
      case 'installed': {
        state.installed = ev.installed || [];
        state.selected = ev.selected || '';
        state.confirmDelete = '';
        renderHome();
        renderVersions();
        break;
      }
      case 'mods-staged': {
        // Перед запуском лаунчер разложил jar по загрузчикам — обновляем список.
        loadInstalledMods();
        break;
      }
      case 'selection': {
        state.selected = ev.selected || '';
        state.confirmDelete = '';
        renderHome();
        renderVersions();
        break;
      }
      case 'settings': {
        if (ev.settings) state.settings = ev.settings;
        if (ev.java !== undefined) state.java = ev.java;
        renderSettings();
        renderHome();
        break;
      }
      case 'launch': {
        if (ev.state === 'preparing') {
          state.launch = { state: 'preparing', versionId: ev.versionId, message: 'Подготовка к запуску Minecraft…' };
          renderLaunch();
        } else if (ev.state === 'runtime') {
          state.launch = {
            state: 'preparing',
            versionId: ev.versionId,
            message: ev.detail || 'Загрузка Java…',
            percent: typeof ev.percent === 'number' ? ev.percent : null,
            bytesDone: ev.bytesDone || 0,
            bytesTotal: ev.bytesTotal || 0,
          };
          renderLaunch();
        } else if (ev.state === 'running') {
          state.launch = { state: 'running', versionId: ev.versionId, pid: ev.pid };
          state.launchError = null;
          addActivity(`Запущена версия ${ev.versionId}`, 'ok');
          toast(`Minecraft ${ev.versionId} запущен`, 'ok');
          renderLaunch();
        } else if (ev.state === 'error') {
          addActivity(`Не удалось запустить ${ev.versionId}: ${ev.message || ''}`.trim(), 'err');
          toast(ev.message || 'Игра не запустилась', 'err', 6000);
          showLaunchError('Игра не запустилась', ev.message || 'Неизвестная ошибка', ev.tail || '');
        } else if (ev.state === 'exited') {
          const wasVersion = ev.versionId || state.launch.versionId;
          const st = state.launch.state;
          if (ev.error) {
            addActivity(`Ошибка запуска ${wasVersion}: ${ev.error}`, 'err');
            showLaunchError('Не удалось запустить игру', ev.error, ev.tail || '');
            toast(ev.error, 'err', 6000);
          } else if (ev.code === 0) {
            state.launch = { state: 'idle', versionId: '' };
            if (st === 'running') addActivity(`Игра ${wasVersion} завершена`, 'info');
            renderLaunch();
          } else {
            const msg = `Игра завершилась с кодом ${ev.code}${ev.signal ? ` (сигнал ${ev.signal})` : ''}.`;
            addActivity(`Игра ${wasVersion} завершилась с ошибкой (код ${ev.code})`, 'err');
            showLaunchError('Игра завершилась с ошибкой', msg, ev.tail || '');
          }
        }
        break;
      }
      case 'notice': {
        toast(ev.message, ev.level === 'warn' ? 'warn' : 'info', 5500);
        break;
      }
      default:
        break;
    }
  }

  /* ---------------- действия интерфейса ---------------- */

  async function onVersionAction(action, id) {
    if (!id) return;
    if (action === 'install') {
      state.installErrors.delete(id);
      if (state.installed.some((v) => v.id === id)) return;
      state.installing.set(id, { phase: 'starting', percent: null, detail: 'Подготовка…', bytesDone: 0, bytesTotal: 0 });
      renderVersions();
      const res = await api.versions.install(id);
      if (!res || !res.ok) {
        state.installing.delete(id);
        const message = (res && res.message) || 'Не удалось начать установку';
        state.installErrors.set(id, message);
        toast(message, 'err');
        renderVersions();
      } else {
        addActivity(`Начата установка версии ${id}`, 'info');
      }
    } else if (action === 'cancel') {
      const res = await api.versions.cancel(id);
      if (!res.ok) toast(res.message || 'Установка уже завершена', 'warn');
    } else if (action === 'select') {
      const res = await api.versions.select(id);
      if (!res.ok) toast(res.message || 'Не удалось выбрать версию', 'err');
      else toast(`Выбрана версия ${id}`, 'ok', 2200);
    } else if (action === 'launch') {
      doLaunch(id);
    } else if (action === 'delete') {
      if (state.confirmDelete === id) {
        clearTimeout(confirmDeleteTimer);
        state.confirmDelete = '';
        removeVersion(id);
      } else {
        state.confirmDelete = id;
        renderVersions();
        clearTimeout(confirmDeleteTimer);
        confirmDeleteTimer = setTimeout(() => {
          state.confirmDelete = '';
          renderVersions();
        }, 3500);
      }
    }
  }

  function bindVersionsUi() {
    $('version-tabs').addEventListener('click', (e) => {
      const tab = e.target.closest('.tab');
      if (!tab) return;
      state.filter = tab.dataset.filter;
      renderVersions();
    });
    $('version-search').addEventListener('input', (e) => {
      state.search = e.target.value.trim().toLowerCase();
      renderVersions();
    });
    $('manifest-refresh').addEventListener('click', () => ensureManifest(true));
    $('version-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      if (btn.dataset.action === 'reload') {
        ensureManifest(true);
        return;
      }
      onVersionAction(btn.dataset.action, btn.dataset.id);
    });
  }

  function bindModdedUi() {
    $('btn-modded-install').addEventListener('click', async () => {
      const m = state.modded;
      const gameVersion = $('modded-mc').value;
      const loader = m.loader || 'fabric';
      const name = moddedLoaderName(loader);
      const errNode = $('modded-error');
      errNode.hidden = true;
      if (!gameVersion) {
        toast('Выберите версию Minecraft', 'warn');
        return;
      }
      const loaderVersion = $('modded-loader-version').value;
      if (!loaderVersion || $('modded-loader-version').disabled) {
        toast('Выберите версию загрузчика', 'warn');
        return;
      }
      const jobId = `modded:${loader}:${gameVersion}`;
      if (state.installing.has(jobId)) {
        toast('Установка уже выполняется', 'warn');
        return;
      }
      m.gameVersion = gameVersion;
      m.loaderVersion = loaderVersion;
      m.jobId = jobId;
      state.installing.set(jobId, { phase: 'starting', percent: null, detail: 'Подготовка…', bytesDone: 0, bytesTotal: 0 });
      renderModdedProgress();
      let res;
      try {
        res = await api.modded.install({ loader, gameVersion, loaderVersion });
      } catch (err) {
        res = { ok: false, message: err && err.message ? err.message : String(err) };
      }
      if (!res || !res.ok) {
        state.installing.delete(jobId);
        if (m.jobId === jobId) m.jobId = '';
        errNode.textContent = (res && res.message) || 'Не удалось начать установку';
        errNode.hidden = false;
        renderModdedProgress();
        return;
      }
      toast(`Начата установка ${name} ${loaderVersion} для ${gameVersion}`, 'info');
      addActivity(`Начата установка ${name} ${loaderVersion} для Minecraft ${gameVersion}`, 'info');
    });

    $('btn-modded-cancel').addEventListener('click', async () => {
      const jobId = state.modded.jobId;
      if (!jobId) return;
      const res = await api.versions.cancel(jobId);
      if (!res || !res.ok) toast((res && res.message) || 'Установка уже завершена', 'warn');
    });

    $('modded-loader').addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      const loader = btn.dataset.loader === 'forge' ? 'forge' : 'fabric';
      if (state.modded.loader === loader) return;
      state.modded.loader = loader;
      state.modded.loadersKey = '';
      document.querySelectorAll('#modded-loader .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderModdedLoaderVersions(state.modded.gameVersion, true);
    });

    $('modded-mc').addEventListener('change', (e) => {
      state.modded.gameVersion = e.target.value;
      state.modded.loadersKey = '';
      renderModdedLoaderVersions(state.modded.gameVersion, true);
    });

    $('modded-loader-version').addEventListener('change', (e) => {
      state.modded.loaderVersion = e.target.value;
    });
  }

  function bindHomeUi() {
    $('restart-btn').addEventListener('click', async () => {
      const button = $('restart-btn');
      button.disabled = true;
      try {
        const res = await api.restart();
        if (!res || !res.ok) {
          toast((res && res.message) || 'Не удалось перезагрузить лаунчер', 'warn');
          renderLaunch();
        }
      } catch {
        toast('Не удалось перезагрузить лаунчер', 'err');
        renderLaunch();
      }
    });
    let delayTimer = null;
    $('play-btn').addEventListener('click', () => {
      if (state.launch.state === 'delayed') {
        clearInterval(delayTimer);
        state.launch = { state: 'idle', versionId: '' };
        renderLaunch();
      } else if ($('home-delay').checked && state.launch.state === 'idle') {
        const id = state.selected;
        if (!id) { navigate('versions'); return; }
        state.launch = { state: 'delayed', versionId: id, seconds: 10 };
        renderLaunch();
        delayTimer = setInterval(() => {
          state.launch.seconds -= 1;
          if (state.launch.seconds <= 0) {
            clearInterval(delayTimer);
            state.launch = { state: 'idle', versionId: '' };
            doLaunch(id);
          } else renderLaunch();
        }, 1000);
      } else doLaunch();
    });
    $('home-version').addEventListener('change', async (e) => {
      const res = await api.versions.select(e.target.value);
      if (!res || !res.ok) { toast((res && res.message) || 'Не удалось выбрать версию', 'err'); renderHome(); }
    });
    $('home-account').addEventListener('click', () => $('account-chip').click());
    $('launch-error-close').addEventListener('click', () => {
      state.launchError = null;
      renderLaunch();
    });
    $('account-chip').addEventListener('click', () => {
      navigate('settings');
      const card = $('account-card');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }

  async function saveSettings(patch) {
    const res = await api.settings.update(patch);
    if (res && res.ok) {
      state.settings = res.settings;
      if (res.java !== undefined) state.java = res.java;
      renderSettings();
      renderHome();
      return true;
    }
    if (res && res.message) toast(res.message, 'err');
    return false;
  }

  function bindSettingsUi() {
    for (const [id, page] of [['narra-register', 'register'], ['narra-site', 'home']]) {
      $(id).addEventListener('click', async () => {
        const res = await api.account.website(page);
        if (!res || !res.ok) toast((res && res.message) || 'Не удалось открыть сайт Narra', 'err');
      });
    }
    let narraBusy = false;
    $('narra-login-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      if (narraBusy) return;
      narraBusy = true;
      $('narra-login').disabled = true;
      $('narra-account-status').textContent = 'Входим в аккаунт Narra…';
      try {
        const res = await api.account.login({ email: $('narra-email').value.trim(), password: $('narra-password').value });
        if (res && res.ok) { $('narra-password').value = ''; renderNarraAccount(res); }
        else $('narra-account-status').textContent = (res && res.message) || 'Не удалось войти в Narra.';
      } catch { $('narra-account-status').textContent = 'Не удалось войти в Narra. Попробуйте позже.'; }
      finally { narraBusy = false; $('narra-login').disabled = false; }
    });
    $('narra-logout').addEventListener('click', async () => {
      if (narraBusy) return;
      narraBusy = true; $('narra-logout').disabled = true;
      try {
        const res = await api.account.logout();
        if (res && res.ok) renderNarraAccount(res);
        else $('narra-account-status').textContent = (res && res.message) || 'Не удалось выйти из Narra.';
      } catch { $('narra-account-status').textContent = 'Не удалось выйти из Narra.'; }
      finally { narraBusy = false; $('narra-logout').disabled = false; }
    });
    let elyBusy = false;
    let skinSeq = 0;
    $('ely-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (elyBusy) return;
      elyBusy = true;
      $('btn-ely-login').disabled = true;
      $('ely-error').hidden = true;
      const password = $('ely-password').value;
      try {
        const res = await api.auth.loginEly({ username: $('ely-username').value.trim(), password, totp: $('ely-totp').value.trim() });
        if (!res || !res.ok) {
          $('ely-error').textContent = (res && res.message) || 'Не удалось войти в Ely.by';
          $('ely-error').hidden = false;
          if (res && res.code === 'TOTP_REQUIRED') $('ely-totp').focus();
        } else {
          $('ely-password').value = '';
          $('ely-totp').value = '';
          toast('Вход в Ely.by выполнен', 'ok');
          $('ely-refresh').click();
        }
      } catch (err) {
        $('ely-error').textContent = err.message || 'Не удалось войти в Ely.by';
        $('ely-error').hidden = false;
      } finally { elyBusy = false; $('btn-ely-login').disabled = false; }
    });
    for (const [id, destination] of [['btn-ely-register', 'register'], ['ely-catalog', 'skins'], ['ely-upload', 'upload']]) {
      $(id).addEventListener('click', async () => {
        const res = await api.ely.open(destination);
        if (!res || !res.ok) toast((res && res.message) || 'Не удалось открыть браузер', 'err');
      });
    }
    $('ely-refresh').addEventListener('click', async () => {
      const seq = ++skinSeq;
      const accountId = state.auth.profile && state.auth.profile.id;
      $('ely-skin-status').textContent = 'Загрузка скина…';
      try {
        const res = await api.ely.skin();
        if (seq !== skinSeq || state.auth.mode !== 'ely' || !state.auth.profile || state.auth.profile.id !== accountId) return;
        const canvas = $('ely-preview');
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (!res || !res.ok) throw new Error((res && res.message) || 'Скин не загружен');
        if (!res.image) { $('ely-skin-status').textContent = 'Скин не выбран. Откройте каталог Ely.by.'; return; }
        const image = new Image();
        image.onload = () => {
          if (seq !== skinSeq || state.auth.mode !== 'ely' || !state.auth.profile || state.auth.profile.id !== accountId) return;
          const scale = image.width / 64;
          ctx.imageSmoothingEnabled = false;
          const draw = (sx, sy, w, h, dx, dy) => ctx.drawImage(image, sx * scale, sy * scale, w * scale, h * scale, dx * 8, dy * 8, w * 8, h * 8);
          draw(8, 8, 8, 8, 4, 0); draw(20, 20, 8, 12, 4, 8);
          draw(44, 20, 4, 12, 0, 8); draw(44, 20, 4, 12, 12, 8);
          draw(4, 20, 4, 12, 4, 20); draw(4, 20, 4, 12, 8, 20);
          if (image.height === image.width) {
            draw(36, 52, 4, 12, 12, 8); draw(20, 52, 4, 12, 8, 20);
            draw(20, 36, 8, 12, 4, 8); draw(44, 36, 4, 12, 0, 8);
            draw(52, 52, 4, 12, 12, 8); draw(4, 36, 4, 12, 4, 20); draw(4, 52, 4, 12, 8, 20);
          }
          draw(40, 8, 8, 8, 4, 0);
          $('ely-skin-status').textContent = 'Скин обновлён. Изменения появятся при следующем запуске игры.';
        };
        image.onerror = () => { if (seq === skinSeq) $('ely-skin-status').textContent = 'Не удалось отобразить скин.'; };
        image.src = res.image;
      } catch (err) {
        if (seq === skinSeq) $('ely-skin-status').textContent = err.message || 'Не удалось загрузить скин';
      }
    });
    const minS = $('set-min');
    const maxS = $('set-max');

    minS.addEventListener('input', () => {
      if (Number(minS.value) > Number(maxS.value)) maxS.value = minS.value;
      updateMemoryOutputs();
    });
    maxS.addEventListener('input', () => {
      if (Number(maxS.value) < Number(minS.value)) minS.value = maxS.value;
      updateMemoryOutputs();
    });
    const saveMemory = async () => {
      const min = Number(minS.value);
      const max = Number(maxS.value);
      clearTimeout(memorySaveTimer);
      const ok = await saveSettings({ memoryMinMb: min, memoryMaxMb: max });
      if (ok) {
        toast(`Память: ${memoryOutput(min)} – ${memoryOutput(max)}`, 'ok', 2000);
        addActivity(`Память изменена: ${memoryOutput(min)} – ${memoryOutput(max)}`, 'info');
      }
    };
    minS.addEventListener('change', saveMemory);
    maxS.addEventListener('change', saveMemory);

    $('btn-open-folder').addEventListener('click', async () => {
      const res = await api.settings.openFolder();
      if (!res.ok) toast(res.message || 'Не удалось открыть папку', 'err');
    });

    $('btn-folder').addEventListener('click', async () => {
      const res = await api.settings.chooseFolder();
      if (!res || res.canceled) return;
      if (!res.ok) {
        toast(res.message || 'Не удалось изменить папку игры', 'err');
        return;
      }
      state.settings = res.settings;
      state.installed = res.installed || [];
      state.selected = res.selected || '';
      state.java = res.java || null;
      // У новой папки игры свой список модов Modrinth.
      state.mods.installed = null;
      state.mods.loaded = false;
      state.mods.hits = [];
      state.mods.total = 0;
      state.mods.error = '';
      state.mods.loading = false;
      state.mods.page = 1;
      state.mods.requestSeq += 1;
      toast(`Папка игры: ${res.settings.gameDir}`, 'ok', 3500);
      addActivity(`Папка игры изменена: ${res.settings.gameDir}`, 'info');
      renderAll();
    });

    const onResolution = async () => {
      let w = parseInt($('set-width').value, 10);
      let h = parseInt($('set-height').value, 10);
      if (!Number.isFinite(w) || w < 0) w = 0;
      if (!Number.isFinite(h) || h < 0) h = 0;
      w = Math.min(7680, w);
      h = Math.min(4320, h);
      if (w === 0 || h === 0) { w = 0; h = 0; }
      $('set-width').value = String(w);
      $('set-height').value = String(h);
      if (w === state.settings.resolutionWidth && h === state.settings.resolutionHeight) return;
      const ok = await saveSettings({ resolutionWidth: w, resolutionHeight: h });
      if (ok) toast(w ? `Разрешение окна: ${w} × ${h}` : 'Разрешение окна: по умолчанию', 'ok', 2200);
    };
    $('set-width').addEventListener('change', onResolution);
    $('set-height').addEventListener('change', onResolution);

    $('set-fullscreen').addEventListener('change', async (e) => {
      const ok = await saveSettings({ fullscreen: e.target.checked });
      if (ok) toast(e.target.checked ? 'Полноэкранный режим включён' : 'Полноэкранный режим выключен', 'ok', 2200);
    });

    const doOfflineLogin = async () => {
      if (offlineBusy) return;
      const errNode = $('offline-error');
      errNode.hidden = true;
      errNode.textContent = '';
      const name = $('offline-nick').value.trim();
      if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) {
        errNode.textContent = 'Никнейм: 3–16 символов — латиница, цифры и «_».';
        errNode.hidden = false;
        $('offline-nick').focus();
        return;
      }
      offlineBusy = true;
      $('btn-offline-login').disabled = true;
      let res;
      try {
        res = await api.auth.loginOffline(name);
      } catch (err) {
        res = { ok: false, message: err && err.message ? err.message : String(err) };
      }
      offlineBusy = false;
      $('btn-offline-login').disabled = false;
      if (res && res.ok) {
        state.auth = { status: 'signed-in', mode: 'offline', message: '', profile: res.profile, ownsGame: false };
        showAuthError('');
        toast(`Офлайн-вход выполнен: ${res.profile.name}`, 'ok');
        addActivity(`Офлайн-вход по нику: ${res.profile.name}`, 'ok');
        renderAuth();
        renderHome();
      } else {
        errNode.textContent = (res && res.message) || 'Не удалось выполнить офлайн-вход';
        errNode.hidden = false;
        $('offline-nick').focus();
      }
    };

    $('btn-offline-login').addEventListener('click', doOfflineLogin);
    $('offline-nick').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        doOfflineLogin();
      }
    });
    $('offline-nick').addEventListener('input', () => {
      $('offline-error').hidden = true;
    });

    $('btn-login').addEventListener('click', async () => {
      if (loginBusy) return;
      showAuthError('');
      const clientId = $('ms-client-id').value.trim();
      if (!clientId) {
        showAuthError('Укажите Client ID приложения Microsoft Azure — это UUID из регистрации приложения.');
        $('ms-client-id').focus();
        return;
      }
      if (!/^[0-9a-fA-F-]{36}$/.test(clientId)) {
        showAuthError('Client ID должен быть UUID вида 00000000-0000-0000-0000-000000000000.');
        $('ms-client-id').focus();
        return;
      }
      loginBusy = true;
      state.auth = { ...state.auth, status: 'waiting', message: 'Открываем браузер для входа в Microsoft…' };
      renderAuth();
      renderHome();
      let res;
      try {
        res = await api.auth.login(clientId);
      } catch (err) {
        res = { ok: false, code: 'ERROR', message: err && err.message ? err.message : String(err) };
      }
      loginBusy = false;
      if (res.ok) {
        state.auth = { status: 'signed-in', mode: 'microsoft', message: '', profile: res.profile, ownsGame: Boolean(res.ownsGame) };
        if (res.ownsGame) {
          toast(`Вход выполнен: ${res.profile.name}`, 'ok');
          addActivity(`Вход в аккаунт Microsoft: ${res.profile.name}`, 'ok');
        } else {
          toast(`Вход выполнен: ${res.profile.name}. Владение Minecraft не подтверждено.`, 'warn', 5500);
          addActivity(`Вход выполнен (владение Minecraft не подтверждено): ${res.profile.name}`, 'err');
        }
      } else if (res.code === 'ABORTED') {
        state.auth = { status: 'signed-out', message: '', profile: null, ownsGame: false };
        toast('Вход отменён', 'info');
      } else {
        state.auth = { status: 'signed-out', message: '', profile: null, ownsGame: false };
        showAuthError(res.message || 'Не удалось выполнить вход');
        toast('Не удалось войти в аккаунт', 'err');
      }
      renderAuth();
      renderHome();
    });

    $('btn-login-cancel').addEventListener('click', () => {
      api.auth.cancel();
    });

    $('ms-client-id').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('btn-login').click();
    });

    $('btn-logout').addEventListener('click', async () => {
      const name = state.auth.profile && state.auth.profile.name;
      const res = await api.auth.logout();
      if (res.ok) {
        state.auth = { status: 'signed-out', message: '', profile: null, ownsGame: false };
        showAuthError('');
        toast('Вы вышли из аккаунта', 'ok');
        if (name) addActivity(`Выход из аккаунта: ${name}`, 'info');
        renderAuth();
        renderHome();
      }
    });
  }

  /* ---------------- запуск приложения ---------------- */

  function renderNarraAccount(account) {
    if (!account) return;
    const signedIn = !!account.user;
    $('narra-login-form').hidden = signedIn;
    $('narra-signed-in').hidden = !signedIn;
    $('narra-name').textContent = signedIn ? account.user.nickname || 'Аккаунт Narra' : '';
    $('narra-user-email').textContent = signedIn ? account.user.email : '';
    $('narra-login').disabled = !!account.busy;
    $('narra-logout').disabled = !!account.busy;
    $('narra-account-status').textContent = account.message || (signedIn ? 'Вход в Narra выполнен. Игровой профиль выбирается отдельно ниже.' : 'Регистрация и восстановление пароля доступны на сайте Narra после подключения сервиса аккаунтов.');
    if (signedIn) $('narra-password').value = '';
  }

  async function init() {
    loadActivities();
    bindNavigation();
    bindHomeUi();
    bindVersionsUi();
    bindModdedUi();
    bindModsUi();
    bindSettingsUi();

    if (!api) {
      toast('Ошибка: preload-мост Narra не загружен', 'err', 10000);
      return;
    }
    api.onEvent(handleEvent);
    api.updates.status().then(renderUpdate).catch(() => {});

    try {
      const boot = await api.bootstrap();
      state.app = boot.app;
      state.settings = boot.settings;
      state.java = boot.java;
      state.installed = boot.installed || [];
      state.selected = boot.selected || '';
      state.auth = boot.auth || state.auth;
      state.totalMemoryMb = boot.totalMemoryMb || 0;
    } catch (err) {
      toast(`Не удалось инициализировать приложение: ${err && err.message ? err.message : err}`, 'err', 8000);
      return;
    }
    state.loaded = true;
    renderAll();
    api.account.status().then(renderNarraAccount).catch(() => {});
  }

  init();
})();
