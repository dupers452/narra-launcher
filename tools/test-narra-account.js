'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createNarraAccount, SITE } = require('../src/lib/narra-account');

(async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'narra-account-test-'));
  const file = path.join(dataDir, 'narra-account.json');
  const safeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: value => Buffer.from(`protected:${value}`),
    decryptString: value => value.toString().replace(/^protected:/, ''),
  };
  let configured = true;
  let failLogin = false;
  let failRefresh = false;
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    assert.equal(options.redirect, 'error');
    if (url === `${SITE}auth-config.json`) return { ok: true, json: async () => configured ? { supabaseUrl: 'https://test.supabase.co', publishableKey: 'sb_publishable_fixture' } : { supabaseUrl: '', publishableKey: '' } };
    if (url.includes('/token?')) {
      if (url.endsWith('password') && failLogin || url.endsWith('refresh_token') && failRefresh) return { ok: false, status: 400, json: async () => ({ error_code: 'invalid_credentials' }) };
      return { ok: true, json: async () => ({ access_token: 'test-access', refresh_token: 'test-refresh' }) };
    }
    if (url.endsWith('/user')) {
      assert.equal(options.headers.Authorization, 'Bearer test-access');
      return { ok: true, json: async () => ({ id: 'test-user', email: 'test@example.com', email_confirmed_at: '2026-01-01', user_metadata: { nickname: 'NarraPlayer' } }) };
    }
    if (url.includes('/logout?')) return { ok: true, json: async () => ({}) };
    throw new Error(`Unexpected endpoint ${url}`);
  };
  const create = () => createNarraAccount({ dataDir, safeStorage, fetchImpl });
  const account = create();
  try {
    await assert.rejects(account.login({ email: 'bad', password: '' }), /почту и пароль/);
    assert.equal(calls.length, 0);
    configured = false;
    await assert.rejects(account.login({ email: 'test@example.com', password: 'test-password' }), /ещё не запущена/);
    assert.equal(calls.filter(c => c.url.includes('/token?')).length, 0);
    configured = true;
    const result = await account.login({ email: 'test@example.com', password: 'test-password' });
    assert.equal(result.user.nickname, 'NarraPlayer');
    assert.equal(result.busy, false);
    assert.equal(JSON.stringify(result).includes('test-access'), false);
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(saved.encrypted, true);
    assert.equal(saved.refreshToken.includes('test-refresh'), false);
    assert.equal(JSON.stringify(saved).includes('test-password'), false);
    assert.equal(JSON.stringify(saved).includes('test-access'), false);
    failLogin = true;
    await assert.rejects(account.login({ email: 'test@example.com', password: 'wrong' }), /Неверная/);
    assert.equal(account.status().user.nickname, 'NarraPlayer');
    const restored = create();
    assert.equal((await restored.restore()).user.nickname, 'NarraPlayer');
    failRefresh = true;
    assert.equal((await create().restore()).user, null);
    assert.equal((await account.logout()).user, null);
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')), null);
    const unsafe = createNarraAccount({ dataDir, safeStorage: { isEncryptionAvailable: () => false }, fetchImpl });
    await assert.rejects(unsafe.login({ email: 'test@example.com', password: 'password' }), /хранилище/);
    console.log('Passed: validation, unconfigured service, verified login, encrypted persistence, no exposed tokens/password, failed login rollback, refresh, failed refresh, logout, fail-closed secure storage.');
  } finally { await fs.rm(dataDir, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
