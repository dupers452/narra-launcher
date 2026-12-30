'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.hash.slice(1));
  const callback = ['access_token', 'refresh_token', 'error'].some(key => params.has(key));
  const register = location.hash === '#register';
  if (callback) history.replaceState(null, '', '?account');
  const isCabinet = () => new URLSearchParams(location.search).has('account');
  const homeTitle = document.title;
  const cabinetLink = document.querySelector('nav a[href="?account"]');
  const downloadLink = document.querySelector('nav a[href="#download"]');
  function renderPage() {
    const cabinet = isCabinet();
    if (cabinet !== document.body.classList.contains('account-page') && !token && !busy) {
      setMode(cabinet ? 'login' : 'signup');
    }
    document.body.classList.toggle('account-page', cabinet);
    document.title = cabinet ? 'Личный кабинет — Narra' : homeTitle;
    $('account-title').textContent = cabinet ? 'Личный кабинет' : 'Аккаунт Narra';
    cabinetLink.href = cabinet ? './' : '?account';
    cabinetLink.textContent = cabinet ? 'Главная' : 'Личный кабинет';
    downloadLink.href = cabinet ? './#download' : '#download';
    document.querySelectorAll('.brand').forEach(link => link.href = cabinet ? './' : '#home');
    if (location.hash === '#privacy') $('privacy').open = true;
  }
  function navigate(url) {
    history.pushState(null, '', url);
    renderPage();
    const section = location.hash && $(location.hash.slice(1));
    if (section) section.scrollIntoView();
    else window.scrollTo({ top: 0, behavior: 'instant' });
  }
  // Keep the session in memory while navigating between the two pages.
  document.addEventListener('click', event => {
    const link = event.target.closest('a');
    if (!link || link.target || event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (!['./', './#download', '?account'].includes(link.getAttribute('href'))) return;
    event.preventDefault();
    navigate(link.href);
  });
  window.addEventListener('popstate', renderPage);
  let config = null;
  let token = '';
  let mode = 'signup';
  let busy = false;
  const intro = document.querySelector('.account-copy p');
  const guestIntro = intro.textContent;
  let accountId = '';
  const message = (text, error = false) => {
    $('auth-message').textContent = text;
    $('auth-message').classList.toggle('error', error);
  };
  const errorText = error => {
    const code = error && error.code;
    if (code === 'avatar_format') return 'Выбери исправное изображение PNG, JPG или WebP до 5 МБ.';
    if (code === 'same_password') return 'Новый пароль должен отличаться от текущего.';
    if (code === 'current_password_invalid' || code === 'invalid_credentials' && accountId) return 'Проверь текущий пароль.';
    if (error.status === 401 || code === 'session_not_found') return 'Сессия истекла. Войди заново или запроси новую ссылку для восстановления.';
    if (code === 'invalid_credentials') return 'Неверная почта или пароль.';
    if (code === 'email_not_confirmed') return 'Подтверди почту по ссылке из письма.';
    if (code === 'user_already_exists' || code === 'email_exists') return 'Почта уже зарегистрирована. Попробуй войти или восстановить пароль.';
    if (code === 'weak_password') return 'Выбери более надёжный пароль: не менее 12 символов.';
    if (code === 'over_email_send_rate_limit' || code === 'over_request_rate_limit' || error.status === 429) return 'Слишком много запросов. Попробуй позже.';
    if (code === 'signup_disabled') return 'Регистрация временно отключена владельцем сайта.';
    if (code === 'otp_expired') return 'Ссылка истекла или уже использована. Запроси новое письмо.';
    return 'Не удалось выполнить запрос. Проверь интернет и попробуй позже.';
  };
  async function request(endpoint, body, accessToken = '') {
    if (!config) throw new Error('Not configured');
    const headers = { apikey: config.publishableKey, 'Content-Type': 'application/json' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const response = await fetch(`${config.supabaseUrl}/auth/v1/${endpoint}`, {
      method: body === undefined ? 'GET' : endpoint === 'user' ? 'PUT' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
      credentials: 'omit',
      redirect: 'error',
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { const error = new Error('Auth request failed'); error.code = data.error_code || data.code; error.status = response.status; throw error; }
    return data;
  }
  function setMode(next) {
    mode = next;
    intro.textContent = mode === 'signup' ? 'Создай аккаунт Narra для входа на сайт и в лаунчер.' : guestIntro;
    $('forgot-password').hidden = mode === 'signup';
    $('password').placeholder = mode === 'signup' ? 'Не менее 12 символов' : 'Пароль Narra';
    if (config) $('service-status').hidden = mode === 'login';
    for (const tab of document.querySelectorAll('[data-auth-tab]')) {
      const active = tab.dataset.authTab === mode;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-pressed', String(active));
    }
    $('nickname-field').hidden = mode !== 'signup';
    $('nickname').required = mode === 'signup';
    $('nickname').disabled = mode !== 'signup';
    $('password').autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
    $('password').minLength = mode === 'signup' ? 12 : 1;
    $('password').value = '';
    $('auth-submit').textContent = mode === 'signup' ? 'Создать аккаунт' : 'Войти';
    message('');
  }
  function passwordForm(open, recovery = false) {
    $('recovery-form').reset();
    $('recovery-form').hidden = !open;
    $('current-field').hidden = recovery;
    $('current-password').disabled = recovery;
    $('change-password').textContent = open ? 'Отмена' : 'Сменить пароль';
    $('change-password').setAttribute('aria-expanded', String(open));
  }
  function renderAvatar(src) {
    const valid = typeof src === 'string' && src.length <= 1800 && /^data:image\/(webp|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(src);
    if (valid) $('avatar').src = src;
    else $('avatar').removeAttribute('src');
    $('avatar').hidden = !valid;
    $('initial').hidden = valid;
    $('remove-avatar').hidden = !valid;
    $('choose-avatar').textContent = valid ? 'Заменить аватар' : 'Загрузить аватар';
  }
  async function thumbnail(file) {
    const invalid = Object.assign(new Error(), { code: 'avatar_format' });
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size > 5 * 1024 * 1024) throw invalid;
    const bitmap = await createImageBitmap(file).catch(() => { throw invalid; });
    try {
      const side = Math.min(bitmap.width, bitmap.height);
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      // Supabase includes user metadata in access tokens. Keep the preview small.
      for (const size of [72, 48, 32]) {
        canvas.width = canvas.height = size;
        ctx.fillStyle = '#242424';
        ctx.fillRect(0, 0, size, size);
        ctx.drawImage(bitmap, (bitmap.width-side)/2, (bitmap.height-side)/2, side, side, 0, 0, size, size);
        for (const quality of [0.82, 0.55, 0.3]) {
          let src = canvas.toDataURL('image/webp', quality);
          if (!src.startsWith('data:image/webp;')) src = canvas.toDataURL('image/jpeg', quality);
          if (src.length <= 1800) return src;
        }
      }
      throw invalid;
    } finally { bitmap.close(); }
  }
  function lockProfile(value) {
    busy = value;
    for (const id of ['avatar-fields', 'change-password', 'password-fields', 'signout']) $(id).disabled = value;
  }
  async function saveAvatar(file) {
    if (busy || !token || !accountId) return;
    lockProfile(true);
    message('Сохраняем профиль…');
    try {
      const avatar = file ? await thumbnail(file) : null;
      const user = await request('user', { data: { narra_avatar: avatar } }, token);
      renderAvatar(user.user_metadata?.narra_avatar);
      message(file ? 'Аватар обновлён.' : 'Аватар удалён.');
    } catch (error) { message(errorText(error), true); }
    finally { lockProfile(false); }
  }
  $('choose-avatar').onclick = () => $('avatar-file').click();
  $('avatar-file').onchange = event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (file) saveAvatar(file);
  };
  $('remove-avatar').onclick = () => saveAvatar(null);
  $('change-password').onclick = () => {
    passwordForm($('recovery-form').hidden);
    message('');
    if (!$('recovery-form').hidden) $('current-password').focus();
  };
  function showAccount(user) {
    if (!isCabinet()) navigate('?account');
    accountId = user.id;
    intro.textContent = 'Здесь можно обновить аватар и пароль Narra. Для входа в лаунчер используй ту же почту и пароль.';
    $('auth-form').hidden = true;
    passwordForm(false);
    document.querySelector('.auth-tabs').hidden = true;
    $('account-panel').hidden = false;
    $('account-name').textContent = user.user_metadata && user.user_metadata.nickname || 'Игрок Narra';
    $('account-email').textContent = user.email || '';
    $('initial').textContent = Array.from($('account-name').textContent)[0].toUpperCase();
    renderAvatar(user.user_metadata?.narra_avatar);
    $('password').value = '';
    $('service-status').hidden = true;
  }
  for (const tab of document.querySelectorAll('[data-auth-tab]')) tab.addEventListener('click', () => { if (!busy) setMode(tab.dataset.authTab); });
  $('auth-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || !config) return;
    busy = true;
    $('auth-fields').disabled = true;
    message(mode === 'signup' ? 'Создаём аккаунт…' : 'Входим…');
    try {
      const email = $('email').value.trim();
      const password = $('password').value;
      if (mode === 'signup') {
        await request(`signup?redirect_to=${encodeURIComponent(`${location.origin}${location.pathname}`)}`, { email, password, data: { nickname: $('nickname').value.trim() } });
        $('password').value = '';
        message('Проверь почту: если регистрация доступна для этого адреса, придёт письмо с подтверждением. Затем войди на сайте или в лаунчере.');
      } else {
        const session = await request('token?grant_type=password', { email, password });
        if (!session.access_token || !session.user) throw new Error('Invalid session');
        token = session.access_token;
        showAccount(session.user);
        message('Вход выполнен. Сессия сайта завершится после закрытия или обновления страницы.');
      }
    } catch (error) { message(errorText(error), true); }
    finally { busy = false; $('auth-fields').disabled = false; }
  });
  $('forgot-password').addEventListener('click', async () => {
    if (busy || !config) return;
    if (!$('email').reportValidity()) return;
    busy = true; $('auth-fields').disabled = true;
    try {
      await request(`recover?redirect_to=${encodeURIComponent(`${location.origin}${location.pathname}`)}`, { email: $('email').value.trim() });
      message('Если аккаунт с этой почтой существует, придёт письмо для восстановления пароля.');
    } catch (error) { message(errorText(error), true); }
    finally { busy = false; $('auth-fields').disabled = false; }
  });
  $('recovery-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || !token || !config) return;
    const password = $('new-password').value;
    const current = $('current-password').value;
    if (password !== $('confirm-password').value) return message('Новые пароли не совпадают.', true);
    if (current === password) return message('Новый пароль должен отличаться от текущего.', true);
    lockProfile(true);
    message('Обновляем пароль…');
    try {
      const update = { password };
      if (accountId) {
        const session = await request('token?grant_type=password', { email: $('account-email').textContent, password: current });
        if (!session.access_token || session.user?.id !== accountId) throw new Error('Invalid session');
        token = session.access_token;
        update.current_password = current;
      }
      const user = await request('user', update, token);
      showAccount(user);
      message('Пароль обновлён. Используй его для входа в лаунчер.');
    } catch (error) { message(errorText(error), true); }
    finally { lockProfile(false); }
  });
  $('signout').addEventListener('click', async () => {
    if (busy) return;
    lockProfile(true);
    try { if (token) await request('logout?scope=local', {}, token); }
    catch { /* Local memory session is cleared even if the server is offline. */ }
    finally {
      token = ''; accountId = ''; lockProfile(false);
      intro.textContent = guestIntro;
      $('service-status').hidden = false;
      $('initial').textContent = ''; renderAvatar(null);
      $('auth-form').reset(); passwordForm(false);
      $('account-name').textContent = ''; $('account-email').textContent = '';
      $('account-panel').hidden = true; $('auth-form').hidden = false;
      document.querySelector('.auth-tabs').hidden = false;
      $('service-status').textContent = 'Регистрация с подтверждением почты.';
      setMode('login'); message('Вы вышли из аккаунта.');
    }
  });
  async function initAuth() {
    const callbackToken = params.get('access_token');
    const type = params.get('type');
    const callbackError = params.get('error');
    try {
      const response = await fetch('auth-config.json', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('Configuration unavailable');
      const value = await response.json();
      if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(value.supabaseUrl) || typeof value.publishableKey !== 'string' || !value.publishableKey.startsWith('sb_publishable_')) throw new Error('Configuration pending');
      config = value;
      $('service-status').hidden = mode === 'login';
      $('auth-fields').disabled = false;
      $('service-status').textContent = 'Регистрация с подтверждением почты. После регистрации проверь письмо.';
      if (callbackError) { message('Ссылка недействительна или истекла. Попробуй войти или запроси восстановление пароля.', true); return; }
      if (callbackToken) {
        $('auth-fields').disabled = true;
        let user;
        try { user = await request('user', undefined, callbackToken); }
        catch {
          message('Не удалось проверить ссылку. Запроси новое письмо или попробуй войти.', true);
          $('register').scrollIntoView();
          return;
        } finally { $('auth-fields').disabled = false; }
        token = callbackToken;
        if (type === 'recovery') {
          $('auth-form').hidden = true; document.querySelector('.auth-tabs').hidden = true;
          intro.textContent = 'Восстановление пароля Narra';
          passwordForm(true, true);
          message('Задай новый пароль.');
        } else { showAccount(user); message('Почта подтверждена. Добро пожаловать в Narra!'); }
        $('register').scrollIntoView({ block: 'start' });
      }
    } catch {
      config = null; token = '';
      $('auth-fields').disabled = true;
      $('service-status').textContent = 'Регистрация ещё не запущена: владелец подключает сервис аккаунтов. Почта и пароль сейчас никуда не отправляются.';
    }
  }
  renderPage();
  setMode(register || !isCabinet() ? 'signup' : 'login');
  initAuth();
})();

// Paint only the area around the pointer. The resting dots are a CSS pattern.
(() => {
  const canvas = document.getElementById('dot-wave');
  const ctx = canvas?.getContext('2d');
  if (!ctx) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  const size = 504;
  canvas.width = canvas.height = Math.round(size * scale);
  ctx.scale(canvas.width / size, canvas.height / size);
  let x = 0, y = 0, targetX = 0, targetY = 0;
  let strength = 0, active = false, frame = 0, last = 0;

  function draw(time) {
    frame = 0;
    const dt = Math.min(64, time - last || 16);
    last = time;
    const follow = 1 - Math.exp(-dt / 45);
    x += (targetX - x) * follow;
    y += (targetY - y) * follow;
    strength += (Number(active) - strength) * (1 - Math.exp(-dt / 90));
    ctx.clearRect(0, 0, size, size);
    if (!active && strength < 0.005) { strength = 0; return; }

    // Align the moving canvas with the staggered 42 × 84 px background tile.
    const left = Math.round(x / 42) * 42 - size / 2;
    const top = Math.round(y / 84) * 84 - size / 2;
    canvas.style.transform = `translate(${left}px, ${top}px)`;
    for (let row = 0; row < 12; row++) {
      const cy = row * 42 + 15;
      for (let cx = row % 2 ? 8 : 29; cx < size; cx += 42) {
        const distance = Math.hypot(left + cx - x, top + cy - y);
        if (distance >= 195) continue;
        const t = 1 - distance / 195;
        const wave = strength * t * t * (3 - 2 * t);
        ctx.fillStyle = `rgb(${21 + 10 * wave}, ${25 + 39 * wave}, ${26 + 28 * wave})`;
        ctx.beginPath();
        ctx.arc(cx, cy, 2.6 + 13.4 * wave, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    if (!active || strength < 0.998 || Math.hypot(targetX - x, targetY - y) > 0.1) schedule();
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(draw);
  }
  function fade() {
    if (!active) return;
    active = false;
    schedule();
  }
  window.addEventListener('pointermove', event => {
    if (reduced.matches || event.pointerType === 'touch') return;
    targetX = event.clientX;
    targetY = event.clientY;
    if (!strength) { x = targetX; y = targetY; }
    active = true;
    schedule();
  }, { passive: true });
  document.documentElement.addEventListener('pointerleave', fade);
  window.addEventListener('blur', fade);
  reduced.addEventListener('change', fade);
})();
