'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const ely = require('../src/lib/ely');
const { createStore } = require('../src/lib/store');
const { buildLaunchPlan } = require('../src/lib/launcher');

async function main() {
  const originalFetch = global.fetch;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'narra-ely-test-'));
  const profile = { id: '0123456789abcdef0123456789abcdef', name: 'TestPlayer' };
  let count = 0;
  const check = (name) => { count += 1; console.log(`OK ${count}: ${name}`); };
  try {
    let request;
    global.fetch = async (url, options) => {
      request = { url, body: JSON.parse(options.body) };
      return new Response(JSON.stringify({ accessToken: 'test-access', selectedProfile: profile }), { status: 200 });
    };
    const acc = await ely.login({ username: ' test@example.invalid ', password: 'test-password', totp: '123456' });
    assert.equal(request.url, 'https://authserver.ely.by/auth/authenticate');
    assert.equal(request.body.password, 'test-password:123456');
    assert.equal(request.body.username, 'test@example.invalid');
    assert.equal(acc.mode, 'ely'); assert.deepEqual(acc.profile, profile);
    assert.equal(JSON.stringify(acc).includes('test-password'), false);
    check('login + 2FA, password excluded from saved account');
    await ely.refresh(acc);
    assert.equal(request.url, 'https://authserver.ely.by/auth/refresh');
    assert.equal(request.body.accessToken, 'test-access');
    assert.equal(request.body.clientToken, acc.clientToken);
    check('session refresh');
    global.fetch = async () => new Response(JSON.stringify({ errorMessage: 'Account protected with two factor auth.' }), { status: 401 });
    await assert.rejects(ely.login({ username: 'test', password: 'secret' }), (e) => e.code === 'TOTP_REQUIRED');
    check('2FA prompt');
    global.fetch = async () => new Response(JSON.stringify({ errorMessage: 'sensitive-body' }), { status: 403 });
    await assert.rejects(ely.login({ username: 'test', password: 'secret' }), (e) => e.code === 'ELY_AUTH' && !e.message.includes('sensitive-body'));
    await assert.rejects(ely.login({ username: '', password: '' }));
    await assert.rejects(ely.login({ username: 'test', password: 'secret', totp: 'bad' }));
    check('invalid credentials and local input validation');
    const safeStorage = { isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (s) => Buffer.from(`MOCK:${s}`), decryptString: (b) => b.toString().slice(5) };
    const store = createStore({ dataDir: dir, safeStorage });
    await store.load(); await store.setAccounts(acc);
    const disk = JSON.parse(await fs.readFile(path.join(dir, 'accounts.json'), 'utf8'));
    assert.equal(disk.mode, 'ely'); assert.equal(disk.encrypted, true);
    assert.equal(disk.refreshToken.includes('test-access'), false);
    assert.equal(disk.password, undefined);
    const again = createStore({ dataDir: dir, safeStorage });
    const loaded = await again.load();
    assert.equal(loaded.accounts.mode, 'ely'); assert.equal(loaded.accounts.clientToken, acc.clientToken);
    assert.equal(loaded.accounts.refreshToken, 'test-access');
    check('encrypted session round-trip');
    const unsafe = createStore({ dataDir: path.join(dir, 'unsafe'), safeStorage: { isEncryptionAvailable: () => false } });
    await unsafe.load();
    await assert.rejects(unsafe.setAccounts(acc)); assert.equal(unsafe.getAccounts(), null);
    check('fail closed without secure storage, roll back in-memory account');
    await again.setAccounts({ mode: 'offline', name: profile.name, profile });
    await again.load(); assert.equal(again.getAccounts().mode, 'offline');
    await again.setAccounts({ mode: 'microsoft', refreshToken: 'ms-test', profile, ownsGame: true });
    await again.load(); assert.equal(again.getAccounts().mode, 'microsoft');
    await again.setAccounts(null); await again.load(); assert.equal(again.getAccounts(), null);
    check('offline/Microsoft persistence and logout regression');
    global.fetch = async () => new Response(null, { status: 404 });
    assert.equal(await ely.skin('TestPlayer'), null);
    await assert.rejects(ely.skin('../bad'));
    global.fetch = async () => new Response('not-png', { status: 200 });
    await assert.rejects(ely.skin('TestPlayer'));
    check('missing skin and malformed image validation');
    global.fetch = async () => new Response('tampered-agent', { status: 200 });
    await assert.rejects(ely.ensureAgent(path.join(dir, 'cache')), /Контрольная сумма/);
    check('reject modified Java agent');
    const versionDir = path.join(dir, 'versions', 'test');
    await fs.mkdir(versionDir, { recursive: true });
    await fs.writeFile(path.join(versionDir, 'test.jar'), 'test fixture');
    await fs.writeFile(path.join(versionDir, 'test.json'), JSON.stringify({ id: 'test', type: 'release', mainClass: 'test.Main', libraries: [], arguments: { jvm: ['-cp', '${classpath}'], game: ['--username', '${auth_player_name}', '--userType', '${user_type}', '--accessToken', '${auth_access_token}'] } }));
    for (const mode of ['ely', 'microsoft', 'offline']) {
      const plan = await buildLaunchPlan({ versionId: 'test', gameDir: dir, auth: { mode, name: profile.name, uuid: profile.id, accessToken: 'test-access', agentPath: 'C:/Test Folder/agent.jar' } });
      assert.equal(plan.args.some((a) => a.startsWith('-javaagent:')), mode === 'ely');
      assert.equal(plan.args[plan.args.indexOf('--userType') + 1], mode === 'ely' ? 'mojang' : mode === 'offline' ? 'legacy' : 'msa');
      if (mode === 'ely') assert.equal(plan.args[0], '-javaagent:C:/Test Folder/agent.jar=https://authserver.ely.by/api/authlib-injector');
    }
    check('agent only for Ely.by, JVM order, paths with spaces, separate account types');
    console.log(`Passed ${count} checks.`);
  } finally {
    global.fetch = originalFetch;
    await fs.rm(dir, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
