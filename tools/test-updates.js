'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { createUpdates, newer } = require('../src/lib/updates');

function setup(kind = 'win') {
  const name = { win: 'Narra-Setup-0.8.0.exe', portable: 'Narra-Portable-0.8.0-x64.zip',
    appimage: 'Narra-0.8.0-x64.AppImage', deb: 'Narra-0.8.0-amd64.deb' }[kind];
  const channel = kind === 'appimage' || kind === 'deb' ? 'latest-linux.yml' : 'latest.yml';
  const digest = 'sha256:' + createHash('sha256').update(readFileSync(__filename)).digest('hex');
  const release = { tag_name: 'v0.8.0', assets: [{ name, digest, state: 'uploaded' }, { name: channel, state: 'uploaded' }] };
  const events = [];
  const engine = Object.assign(new EventEmitter(), {
    setFeedURL(feed) { assert.equal(feed.url, 'https://github.com/dupers452/narra-launcher/releases/download/v0.8.0/'); },
    checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: { version: '0.8.0', files: [{url: name, sha512: 'test'}] } }),
    downloadUpdate: async () => [__filename],
    quitAndInstall(...args) { events.push(args); },
  });
  const updates = createUpdates({ version: '0.7.0', kind, engine: ['win', 'appimage'].includes(kind) ? engine : null,
    emit: event => events.push(event.phase), fetchRelease: async () => ({ ok: true, json: async () => release }) });
  return { updates, events, release, engine };
}
test('Linux AppImage downloads only with the Linux update manifest', async () => {
  const { updates, events } = setup('appimage');
  await updates.check();
  assert.deepEqual(events, ['checking', 'downloading', 'ready']);
  const missing = setup('appimage');
  missing.release.assets.pop();
  assert.equal((await missing.updates.check()).phase, 'manual');
});
test('Linux deb directs users to the release without downloading', async () => {
  const { updates, events } = setup('deb');
  await updates.check();
  assert.deepEqual(events, ['checking', 'manual']);
  assert.equal(updates.manual(), 'https://github.com/dupers452/narra-launcher/releases/tag/v0.8.0');
});
test('stable versions only', () => {
  for (const v of ['v0.7.0','v0.6.1','v0.8.0-beta','../v1.0.0','v1.0.0/path']) assert.equal(newer(v,'0.7.0'),false);
  assert.equal(newer('v0.10.0','0.9.9'),true);
});
test('download once, defer or install only after confirmation', async () => {
  const { updates, events, engine } = setup();
  assert.equal(engine.autoInstallOnAppQuit, false);
  await Promise.all([updates.check(),updates.check()]);
  assert.deepEqual(events, ['checking','downloading','ready']);
  await updates.install(async () => false);
  assert.equal(updates.status().phase,'ready');
  await updates.install(async () => true);
  assert.deepEqual(events.at(-1), [true,true]);
});
test('wrong digest prevents installation', async () => {
  const { updates, release } = setup();
  release.assets[0].digest = 'sha256:' + '0'.repeat(64);
  assert.equal((await updates.check()).phase,'error');
  await updates.install(() => assert.fail());
});
test('portable keeps its data folder and directs to ZIP', async () => {
  const { updates } = setup('portable');
  assert.equal((await updates.check()).phase,'manual');
  assert.equal(updates.manual(),'https://github.com/dupers452/narra-launcher/releases/tag/v0.8.0');
});
test('older, draft, and prerelease builds skipped', async () => {
  const { updates, release } = setup();
  release.draft = true;
  assert.equal((await updates.check()).phase,'current');
  release.draft = false; release.prerelease = true;
  assert.equal((await updates.check()).phase,'current');
  release.prerelease = false; release.tag_name = 'v0.6.0';
  assert.equal((await updates.check()).phase,'current');
});
