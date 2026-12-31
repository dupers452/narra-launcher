'use strict';

const path = require('node:path');
const { readJson, writeJson } = require('./util');
const SITE = 'https://dupers452.github.io/narra-launcher/';

// Narra identity is deliberately separate from Minecraft credentials.
function createNarraAccount({ dataDir, safeStorage, fetchImpl = globalThis.fetch }) {
  const file = path.join(dataDir, 'narra-account.json');
  let user = null;
  let session = null;
  let busy = false;
  let message = '';
  const status = () => ({ user: user ? { ...user } : null, busy, message });
  const protectedStorage = () => {
    if (process.platform === 'linux' && (!safeStorage?.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend() === 'basic_text')) throw new Error('Защищённое хранилище недоступно. Разблокируйте GNOME Keyring или KWallet.');
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) throw new Error('Защищённое хранилище недоступно. Вход Narra не сохранён.');
  };
  async function configuration() {
    const response = await fetchImpl(`${SITE}auth-config.json`, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('Сервис аккаунтов Narra недоступен. Попробуйте позже.');
    const config = await response.json();
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(config.supabaseUrl) || typeof config.publishableKey !== 'string' || !config.publishableKey.startsWith('sb_publishable_')) {
      throw new Error('Регистрация Narra ещё не запущена. Владелец сайта должен подключить сервис аккаунтов.');
    }
    return config;
  }
  async function request(config, endpoint, body, accessToken = '') {
    const headers = { apikey: config.publishableKey, 'Content-Type': 'application/json' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const response = await fetchImpl(`${config.supabaseUrl}/auth/v1/${endpoint}`, {
      method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000), redirect: 'error',
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const code = data.error_code || data.code;
      const error = new Error(code === 'email_not_confirmed' ? 'Подтвердите почту по ссылке из письма.'
        : code === 'invalid_credentials' ? 'Неверная почта или пароль Narra.'
          : response.status === 429 ? 'Слишком много запросов. Попробуйте позже.' : 'Не удалось войти в Narra. Проверьте интернет или повторите вход.');
      error.expired = response.status === 400 || response.status === 401;
      throw error;
    }
    return data;
  }
  async function accept(config, tokens) {
    if (typeof tokens.access_token !== 'string' || typeof tokens.refresh_token !== 'string' || !tokens.access_token || !tokens.refresh_token || tokens.refresh_token.length > 32768) throw new Error('Некорректная сессия Narra.');
    const verified = await request(config, 'user', undefined, tokens.access_token);
    if (typeof verified.id !== 'string' || !verified.email_confirmed_at || typeof verified.email !== 'string') throw new Error('Подтвердите почту Narra перед входом.');
    const nextUser = { id: verified.id, email: verified.email, nickname: String(verified.user_metadata && verified.user_metadata.nickname || '').slice(0, 32) };
    protectedStorage();
    const encrypted = safeStorage.encryptString(tokens.refresh_token).toString('base64');
    await writeJson(file, { v: 1, encrypted: true, refreshToken: encrypted, issuer: config.supabaseUrl });
    user = nextUser;
    session = { config, accessToken: tokens.access_token };
    message = '';
    return status();
  }
  async function exclusive(task) {
    if (busy) throw new Error('Дождитесь завершения входа в аккаунт Narra.');
    busy = true;
    try { return await task(); }
    catch (error) { message = error.message || 'Сервис Narra недоступен.'; throw new Error(message); }
    finally { busy = false; }
  }
  return {
    status,
    async login(payload) {
      await exclusive(async () => {
        const email = typeof payload.email === 'string' ? payload.email.trim() : '';
        const password = typeof payload.password === 'string' ? payload.password : '';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || !password || password.length > 1024) throw new Error('Введите почту и пароль Narra.');
        protectedStorage();
        const config = await configuration();
        const tokens = await request(config, 'token?grant_type=password', { email, password });
        await accept(config, tokens);
      });
      return status();
    },
    async restore() {
      try {
        await exclusive(async () => {
          const saved = await readJson(file, null);
          if (!saved || saved.encrypted !== true || !saved.refreshToken) return;
          protectedStorage();
          const config = await configuration();
          if (saved.issuer !== config.supabaseUrl) throw new Error('Сервис аккаунтов Narra изменён. Войдите заново.');
          const refreshToken = safeStorage.decryptString(Buffer.from(saved.refreshToken, 'base64'));
          const tokens = await request(config, 'token?grant_type=refresh_token', { refresh_token: refreshToken });
          await accept(config, tokens);
        });
      } catch { /* Keep the encrypted token for a later retry; no authenticated UI without verification. */ }
      return status();
    },
    async logout() {
      await exclusive(async () => {
        // First remove local persistence; a failed disk write must not claim logout succeeded.
        await writeJson(file, null);
        const old = session;
        user = null; session = null; message = '';
        if (old) await request(old.config, 'logout?scope=local', {}, old.accessToken).catch(() => {});
      });
      return status();
    },
  };
}

module.exports = { createNarraAccount, SITE };
