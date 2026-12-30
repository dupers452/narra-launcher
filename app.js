'use strict';
(() => {
  const $ = id => document.getElementById(id);
  let config = null;
  let token = '';
  let mode = 'signup';
  let busy = false;
  const message = (text, error = false) => {
    $('auth-message').textContent = text;
    $('auth-message').classList.toggle('error', error);
  };
  const errorText = error => {
    const code = error && error.code;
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
  function showAccount(user) {
    $('auth-form').hidden = true;
    $('recovery-form').hidden = true;
    document.querySelector('.auth-tabs').hidden = true;
    $('account-panel').hidden = false;
    $('account-name').textContent = user.user_metadata && user.user_metadata.nickname || 'Игрок Narra';
    $('account-email').textContent = user.email || '';
    $('password').value = '';
    $('service-status').textContent = 'Аккаунт Narra подключён. Игровой аккаунт выбирается отдельно в лаунчере.';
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
    busy = true;
    const button = $('recovery-form').querySelector('button'); button.disabled = true;
    try {
      const user = await request('user', { password: $('new-password').value }, token);
      $('new-password').value = '';
      showAccount(user);
      message('Пароль обновлён. Используй его для входа в лаунчер.');
    } catch (error) { message(errorText(error), true); }
    finally { busy = false; button.disabled = false; }
  });
  $('signout').addEventListener('click', async () => {
    if (busy) return;
    busy = true; $('signout').disabled = true;
    try { if (token) await request('logout?scope=local', {}, token); }
    catch { /* Local memory session is cleared even if the server is offline. */ }
    finally {
      token = ''; busy = false; $('signout').disabled = false;
      $('account-name').textContent = ''; $('account-email').textContent = '';
      $('account-panel').hidden = true; $('auth-form').hidden = false;
      document.querySelector('.auth-tabs').hidden = false;
      $('service-status').textContent = 'Регистрация с подтверждением почты.';
      setMode('login'); message('Вы вышли из аккаунта.');
    }
  });
  async function initAuth() {
    // Remove callback tokens immediately, before any network request.
    const params = new URLSearchParams(location.hash.slice(1));
    const callbackToken = params.get('access_token');
    const type = params.get('type');
    const callbackError = params.get('error');
    if (callbackToken || callbackError || params.has('refresh_token')) history.replaceState(null, '', `${location.pathname}${location.search}#register`);
    try {
      const response = await fetch('auth-config.json', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('Configuration unavailable');
      const value = await response.json();
      if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(value.supabaseUrl) || typeof value.publishableKey !== 'string' || !value.publishableKey.startsWith('sb_publishable_')) throw new Error('Configuration pending');
      config = value;
      $('auth-fields').disabled = false;
      $('service-status').textContent = 'Регистрация с подтверждением почты. После регистрации проверь письмо.';
      if (callbackError) { message('Ссылка недействительна или истекла. Попробуй войти или запроси восстановление пароля.', true); return; }
      if (callbackToken) {
        let user;
        try { user = await request('user', undefined, callbackToken); }
        catch {
          message('Не удалось проверить ссылку. Запроси новое письмо или попробуй войти.', true);
          $('register').scrollIntoView();
          return;
        }
        token = callbackToken;
        if (type === 'recovery') {
          $('auth-form').hidden = true; document.querySelector('.auth-tabs').hidden = true;
          $('recovery-form').hidden = false;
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
  async function initDownload() {
    try {
      const response = await fetch('https://api.github.com/repos/dupers452/narra-launcher/releases/latest', { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('No release');
      const release = await response.json();
      const asset = (release.assets || []).find(a => /^Narra-Setup-[\d.]+\.exe$/.test(a.name) && a.browser_download_url.startsWith('https://github.com/dupers452/narra-launcher/releases/download/'));
      if (!asset) throw new Error('No installer');
      $('download-link').href = asset.browser_download_url;
      $('download-link').textContent = 'Скачать Narra ↓';
      $('release-status').textContent = `${release.tag_name} · ${(asset.size / 1024 / 1024).toFixed(0)} МБ · Установщик Windows`;
    } catch { $('release-status').textContent = 'Установщик ещё не опубликован в релизах. Следи за обновлениями на GitHub.'; }
  }
  initAuth(); initDownload();
})();
