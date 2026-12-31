'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const UA = `NarraLauncher/${require('../../package.json').version} (Electron; +https://github.com/dupers452/narra-launcher)`;

/* ---------------- filesystem helpers ---------------- */

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readJson(p, fallback = null) {
  try {
    const text = await fsp.readFile(p, 'utf8');
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

async function writeJson(p, data) {
  await ensureDir(path.dirname(p));
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fsp.rename(tmp, p);
}

/* ---------------- errors ---------------- */

function abortError() {
  const err = new Error('Операция отменена');
  err.name = 'AbortError';
  err.code = 'ABORTED';
  return err;
}

function isAbort(err) {
  return Boolean(err) && (err.name === 'AbortError' || err.code === 'ABORTED' || err.code === 'UND_ERR_ABORTED');
}

/* ---------------- hashing / network ---------------- */

function sha1File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function requestSignal(outer, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => controller.abort();
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer);
      if (outer) outer.removeEventListener('abort', onAbort);
    },
  };
}

async function fetchWithRetry(url, options = {}, retries = 3) {
  const { timeoutMs = 45000, ...fetchOptions } = options;
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (fetchOptions.signal && fetchOptions.signal.aborted) throw abortError();
    const wrapped = requestSignal(fetchOptions.signal, timeoutMs);
    try {
      const response = await fetch(url, {
        ...fetchOptions,
        headers: { 'User-Agent': UA, ...(fetchOptions.headers || {}) },
        signal: wrapped.signal,
      });
      wrapped.done();
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status} (${url})`);
        error.status = response.status;
        // 4xx (кроме 408/429) повторять бессмысленно
        error.fatal = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
        if (error.fatal) throw error;
        lastError = error;
      } else {
        return response;
      }
    } catch (err) {
      wrapped.done();
      if (fetchOptions.signal && fetchOptions.signal.aborted) throw abortError();
      if (err && err.fatal) throw err;
      lastError = err && err.name === 'AbortError' && !(fetchOptions.signal && fetchOptions.signal.aborted)
        ? new Error(`Превышено время ожидания ответа сервера (${url})`)
        : err;
    }
    if (attempt < retries) await sleep(600 * (attempt + 1), fetchOptions.signal);
  }
  throw lastError || new Error(`Не удалось загрузить ${url}`);
}

async function downloadJson(url, options = {}) {
  const response = await fetchWithRetry(url, options);
  try {
    return await response.json();
  } catch {
    throw new Error(`Сервер вернул некорректный JSON (${url})`);
  }
}

/**
 * Скачивает файл во временный .part и атомарно переименовывает.
 * Уже существующий файл пропускается, если совпадает размер или sha1.
 * onBytes(delta) вызывается по мере загрузки для прогресса.
 */
async function downloadFile(url, dest, options = {}) {
  const { sha1 = null, size = null, signal = null, onBytes = null, timeoutMs = 60000 } = options;
  await ensureDir(path.dirname(dest));

  if (await exists(dest)) {
    const stat = await fsp.stat(dest);
    let ok = false;
    if (sha1) ok = (await sha1File(dest)) === sha1;
    else if (size) ok = stat.size === size;
    else ok = true;
    if (ok) {
      if (onBytes) onBytes(stat.size);
      return { skipped: true, size: stat.size };
    }
  }

  let lastError;
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    if (signal && signal.aborted) throw abortError();
    const wrapped = requestSignal(signal, timeoutMs);
    const part = `${dest}.part`;
    let received = 0;
    try {
      const response = await fetch(url, { headers: { 'User-Agent': UA }, signal: wrapped.signal });
      if (!response.ok || !response.body) {
        const error = new Error(`HTTP ${response.status} (${url})`);
        error.fatal = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
        throw error;
      }
      const hash = crypto.createHash('sha1');
      const body = Readable.fromWeb(response.body);
      body.on('data', (chunk) => {
        hash.update(chunk);
        received += chunk.length;
        if (onBytes) onBytes(chunk.length);
      });
      await pipeline(body, fs.createWriteStream(part));
      wrapped.done();
      const digest = hash.digest('hex');
      if (sha1 && digest !== sha1) {
        const error = new Error(`Файл повреждён при загрузке (${path.basename(dest)})`);
        error.retryable = true;
        throw error;
      }
      if (size && received !== size) {
        const error = new Error(`Неполная загрузка ${path.basename(dest)}: ${received} из ${size} байт`);
        error.retryable = true;
        throw error;
      }
      await fsp.rename(part, dest);
      return { skipped: false, size: received, sha1: digest };
    } catch (err) {
      wrapped.done();
      // На Windows файл .part может освобождаться чуть позже закрытия потока — пробуем удалить ещё раз.
      const tryRemove = () => fsp.rm(part, { force: true }).then(() => true, () => false);
      if (!(await tryRemove())) {
        await new Promise((resolve) => setTimeout(resolve, 160));
        if (!(await tryRemove())) {
          await new Promise((resolve) => setTimeout(resolve, 260));
          await tryRemove();
        }
      }
      if (signal && signal.aborted) throw abortError();
      if (err && err.fatal) throw err;
      lastError = err;
      if (onBytes && received > 0) onBytes(-received);
      if (attempt < 2) await sleep(700 * (attempt + 1), signal);
    }
  }
  throw lastError || new Error(`Не удалось скачать ${url}`);
}

/* ---------------- Maven / rules ---------------- */

function mavenToPath(name) {
  let coord = name;
  let ext = 'jar';
  const at = name.indexOf('@');
  if (at !== -1) {
    coord = name.slice(0, at);
    ext = name.slice(at + 1);
  }
  const parts = coord.split(':');
  const [group, artifact, version, classifier] = parts;
  if (!group || !artifact || !version) return null;
  const dir = `${group.split('.').join('/')}/${artifact}/${version}`;
  const file = `${artifact}-${version}${classifier ? `-${classifier}` : ''}.${ext}`;
  return `${dir}/${file}`;
}

function osName() {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'osx';
  return 'linux';
}

function osArch() {
  if (process.arch === 'ia32') return 'x86';
  if (process.arch === 'arm64') return 'arm64';
  return 'x64';
}

function ruleMatches(rule, features = {}) {
  if (rule.os) {
    const { name, arch, version } = rule.os;
    if (name && name !== osName()) return false;
    if (arch) {
      if (arch === 'x86' && process.arch !== 'ia32') return false;
      if (arch === 'arm64' && process.arch !== 'arm64') return false;
      if (!['x86', 'arm64'].includes(arch) && process.arch === 'ia32') return false;
    }
    if (version) {
      try {
        if (!new RegExp(version).test(os.release())) return false;
      } catch {
        /* некорректное выражение — правило пропускаем */
      }
    }
  }
  if (rule.features) {
    for (const [key, value] of Object.entries(rule.features)) {
      if (Boolean(features[key]) !== Boolean(value)) return false;
    }
  }
  return true;
}

/**
 * Проверяет, подходит ли классификатор нативной библиотеки (natives-windows, natives-windows-x86,
 * natives-macos-arm64 и т.п.) текущей архитектуре процесса.
 * Mojang перечисляет в манифесте все платформенные варианты с одинаковым правилом ОС,
 * поэтому архитектуру нужно фильтровать по имени классификатора.
 */
function classifierArchAllowed(classifier) {
  const c = String(classifier || '').toLowerCase();
  const arch = process.arch;
  const isArm = /(?:^|-)arm64(?:$|-)/.test(c);
  const isX86 = /(?:^|-)(?:x86|i386|32)(?:$|-)/.test(c);
  const isX64 = /(?:^|-)(?:x64|x86_64|amd64|64)(?:$|-)/.test(c);
  if (isArm) return arch === 'arm64';
  if (isX86) return arch === 'ia32';
  if (isX64) return arch === 'x64';
  // Классификатор без явной архитектуры: для Windows/macOS это x64, для Linux подходит и arm64.
  return arch === 'x64' || (arch === 'arm64' && osName() === 'linux');
}

function rulesAllow(rules, features = {}) {
  if (!Array.isArray(rules) || rules.length === 0) return true;
  let allowed = false;
  for (const rule of rules) {
    if (ruleMatches(rule, features)) allowed = rule.action === 'allow';
  }
  return allowed;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  const runners = [];
  for (let i = 0; i < Math.min(limit, items.length); i += 1) runners.push(run());
  await Promise.all(runners);
  return results;
}

/**
 * UUID офлайн-аккаунта — тот же алгоритм, что в Java:
 * UUID.nameUUIDFromBytes(("OfflinePlayer:" + name).getBytes(UTF_8)).
 */
function offlineUuid(name) {
  const hash = crypto.createHash('md5').update(`OfflinePlayer:${name}`, 'utf8').digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function formatBytes(bytes) {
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

module.exports = {
  UA,
  ensureDir,
  exists,
  readJson,
  writeJson,
  abortError,
  isAbort,
  sha1File,
  sleep,
  fetchWithRetry,
  downloadJson,
  downloadFile,
  mavenToPath,
  osName,
  osArch,
  classifierArchAllowed,
  rulesAllow,
  mapLimit,
  formatBytes,
  offlineUuid,
};
