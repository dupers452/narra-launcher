'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const { ensureDir } = require('./util');
const AUTH = 'https://authserver.ely.by';
const INJECTOR = `${AUTH}/api/authlib-injector`;
const AGENT_URL = 'https://authlib-injector.yushi.moe/artifact/56/authlib-injector-1.2.8.jar';
const AGENT_SHA256 = '9c7f4343e6c82034958ffb48c14a2cb0c85928be7283103ce17da00c6d5a7b10';

async function request(route, body, signal) {
  const timeout = AbortSignal.timeout(30000);
  const res = await fetch(`${AUTH}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const twoFactor = /two factor/i.test(data.errorMessage || '');
    const err = new Error(twoFactor ? 'Введите код двухфакторной аутентификации Ely.by.'
      : res.status === 401 || res.status === 403 ? 'Неверный логин, пароль или истёкшая сессия Ely.by.'
        : `Ely.by недоступен (HTTP ${res.status}). Попробуйте позже.`);
    err.code = twoFactor ? 'TOTP_REQUIRED' : res.status === 401 || res.status === 403 ? 'ELY_AUTH' : 'ELY_NETWORK';
    throw err;
  }
  return data;
}

function session(data, clientToken) {
  const profile = data.selectedProfile;
  if (typeof data.accessToken !== 'string' || !data.accessToken || data.accessToken.length > 32768 || !profile || !/^[a-f0-9-]{32,36}$/i.test(profile.id) || typeof profile.name !== 'string') {
    throw new Error('Ely.by не вернул игровой профиль.');
  }
  return { mode: 'ely', refreshToken: data.accessToken, clientToken, profile: { id: profile.id.replace(/-/g, ''), name: profile.name }, ownsGame: false };
}

async function login({ username, password, totp, signal }) {
  if (typeof username !== 'string' || !username.trim() || username.length > 254 || typeof password !== 'string' || !password || password.length > 1024) {
    throw new Error('Введите логин и пароль Ely.by.');
  }
  if (totp && !/^\d{6}$/.test(totp)) throw new Error('Код Ely.by должен содержать 6 цифр.');
  const clientToken = crypto.randomUUID();
  const data = await request('/auth/authenticate', { username: username.trim(), password: totp ? `${password}:${totp}` : password, clientToken, requestUser: true }, signal);
  return session(data, clientToken);
}

async function refresh(acc, signal) {
  return session(await request('/auth/refresh', { accessToken: acc.refreshToken, clientToken: acc.clientToken, requestUser: true }, signal), acc.clientToken);
}

async function ensureAgent(cacheDir) {
  const file = path.join(cacheDir, 'authlib-injector-1.2.8.jar');
  const valid = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex') === AGENT_SHA256;
  try { if (valid(await fs.readFile(file))) return file; } catch { /* first run */ }
  const res = await fetch(AGENT_URL, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`Не удалось загрузить поддержку скинов Ely.by (HTTP ${res.status}).`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > 4 * 1024 * 1024 || !valid(bytes)) throw new Error('Контрольная сумма authlib-injector не совпала. Запуск отменён.');
  await ensureDir(cacheDir);
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temp, bytes);
  await fs.rename(temp, file);
  return file;
}

async function skin(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_]{1,16}$/.test(name)) throw new Error('Некорректный ник Ely.by.');
  const res = await fetch(`https://skinsystem.ely.by/skins/${encodeURIComponent(name)}.png`, { signal: AbortSignal.timeout(15000) });
  if (res.status === 404 || res.status === 204) return null;
  if (!res.ok) throw new Error('Не удалось загрузить скин Ely.by.');
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > 1024 * 1024 || bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Ely.by вернул неверный PNG.');
  const w = bytes.readUInt32BE(16), h = bytes.readUInt32BE(20);
  if (w > 1024 || h > 1024 || w < 64 || (h !== w && h * 2 !== w)) throw new Error('Неверные размеры скина.');
  return `data:image/png;base64,${bytes.toString('base64')}`;
}

module.exports = { login, refresh, ensureAgent, skin, INJECTOR };
