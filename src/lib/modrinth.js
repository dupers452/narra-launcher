'use strict';

/**
 * Modrinth: поиск модов, выбор совместимой версии, загрузка файлов в <gameDir>/mods
 * и учёт установленных модов в <gameDir>/narra-mods.json.
 * Документация API: https://docs.modrinth.com/api/
 */

const path = require('node:path');
const fsp = require('node:fs/promises');
const {
  downloadJson,
  downloadFile,
  readJson,
  writeJson,
  exists,
  ensureDir,
} = require('./util');

const API_URL = 'https://api.modrinth.com/v2';
const REGISTRY_FILE = 'narra-mods.json';
const DISABLED_DIR = 'mods-disabled';
const STASH_BUCKETS = ['fabric', 'forge', 'other'];
const ALLOWED_LOADERS = new Set(['fabric', 'forge']);
const SORTS = new Set(['relevance', 'downloads', 'follows', 'newest', 'updated']);
const MAX_DEPENDENCY_DEPTH = 2;
const MAX_INSTALLS_PER_REQUEST = 25;

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function projectIdOf(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('Некорректный идентификатор мода');
  return id;
}

function safeJarName(name) {
  const base = path.basename(String(name || '')).replace(/[^\w.\-+ ()]/g, '_').trim();
  if (!base || !/\.jar$/i.test(base)) throw new Error('В файле мода нет подходящего .jar');
  return base;
}

function typeRank(type) {
  const idx = ['release', 'beta', 'alpha'].indexOf(type);
  return idx === -1 ? 9 : idx;
}

function isCompatible(version, loader, gameVersion) {
  if (!version) return false;
  if (loader && !version.loaders.includes(loader)) return false;
  if (gameVersion && !version.gameVersions.includes(gameVersion)) return false;
  return true;
}

function mapSearchHit(hit) {
  return {
    projectId: hit.project_id,
    slug: hit.slug || '',
    title: hit.title || hit.slug || hit.project_id,
    description: hit.description || '',
    author: hit.author || '',
    downloads: Number(hit.downloads) || 0,
    follows: Number(hit.follows) || 0,
    iconUrl: typeof hit.icon_url === 'string' ? hit.icon_url : '',
    categories: Array.isArray(hit.display_categories)
      ? hit.display_categories
      : Array.isArray(hit.categories) ? hit.categories : [],
    versions: Array.isArray(hit.versions) ? hit.versions : [],
    dateModified: hit.date_modified || '',
  };
}

function mapVersion(v) {
  const files = (Array.isArray(v.files) ? v.files : [])
    .filter((f) => f && typeof f.url === 'string' && typeof f.filename === 'string')
    .map((f) => ({
      url: f.url,
      filename: f.filename,
      primary: Boolean(f.primary),
      size: Number(f.size) > 0 ? Number(f.size) : null,
      sha1: f.hashes && f.hashes.sha1 ? String(f.hashes.sha1) : null,
    }))
    .sort((a, b) => Number(b.primary) - Number(a.primary));
  return {
    id: v.id,
    projectId: v.project_id,
    name: v.name || v.version_number || v.id,
    versionNumber: v.version_number || v.name || v.id,
    versionType: v.version_type || 'release',
    gameVersions: Array.isArray(v.game_versions) ? v.game_versions : [],
    loaders: Array.isArray(v.loaders) ? v.loaders : [],
    datePublished: v.date_published || '',
    downloads: Number(v.downloads) || 0,
    files,
    dependencies: (Array.isArray(v.dependencies) ? v.dependencies : []).map((d) => ({
      versionId: d.version_id || null,
      projectId: d.project_id || null,
      dependencyType: d.dependency_type || 'required',
    })),
  };
}

function mapProject(p) {
  return {
    projectId: p.id,
    slug: p.slug || '',
    title: p.title || p.slug || p.id,
    description: p.description || '',
    iconUrl: typeof p.icon_url === 'string' ? p.icon_url : '',
    categories: Array.isArray(p.categories) ? p.categories : [],
  };
}

/* ---------------- Modrinth API ---------------- */

async function searchMods({ query = '', loader = 'fabric', gameVersion = '', sort = 'relevance', limit = 20, offset = 0, signal = null } = {}) {
  if (!ALLOWED_LOADERS.has(loader)) throw new Error('Поддерживаются только Fabric и Forge');
  const q = String(query || '').trim().slice(0, 100);
  const facets = [['project_type:mod'], [`categories:${loader}`]];
  if (gameVersion) {
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(gameVersion)) throw new Error('Некорректная версия Minecraft');
    facets.push([`versions:${gameVersion}`]);
  }
  const params = new URLSearchParams({
    query: q,
    facets: JSON.stringify(facets),
    index: SORTS.has(sort) ? sort : 'relevance',
    limit: String(clampInt(limit, 1, 50, 20)),
    offset: String(clampInt(offset, 0, 10000, 0)),
  });
  const data = await downloadJson(`${API_URL}/search?${params.toString()}`, { signal, timeoutMs: 30000 });
  if (!data || !Array.isArray(data.hits)) throw new Error('Modrinth вернул некорректный ответ поиска');
  return {
    hits: data.hits.filter((h) => h && h.project_id).map(mapSearchHit),
    total: Number(data.total_hits) || 0,
    offset: Number(data.offset) || 0,
    limit: Number(data.limit) || clampInt(limit, 1, 50, 20),
  };
}

async function getProject(projectId, { signal = null } = {}) {
  const id = projectIdOf(projectId);
  const data = await downloadJson(`${API_URL}/project/${encodeURIComponent(id)}`, { signal, timeoutMs: 30000 });
  if (!data || !data.id) throw new Error('Modrinth вернул некорректные данные мода');
  return mapProject(data);
}

async function getVersion(versionId, { signal = null } = {}) {
  const id = typeof versionId === 'string' ? versionId.trim() : '';
  if (!/^[A-Za-z0-9]{4,32}$/.test(id)) throw new Error('Некорректный идентификатор версии мода');
  const data = await downloadJson(`${API_URL}/version/${encodeURIComponent(id)}`, { signal, timeoutMs: 30000 });
  if (!data || !data.id) throw new Error('Modrinth вернул некорректные данные версии мода');
  return mapVersion(data);
}

async function listProjectVersions(projectId, { loader = '', gameVersion = '', signal = null } = {}) {
  const id = projectIdOf(projectId);
  const params = new URLSearchParams();
  if (loader) params.set('loaders', JSON.stringify([loader]));
  if (gameVersion) params.set('game_versions', JSON.stringify([gameVersion]));
  const suffix = params.toString() ? `?${params.toString()}` : '';
  const data = await downloadJson(`${API_URL}/project/${encodeURIComponent(id)}/version${suffix}`, { signal, timeoutMs: 30000 });
  if (!Array.isArray(data)) throw new Error('Modrinth вернул некорректный список версий мода');
  return data.filter((v) => v && v.id).map(mapVersion);
}

async function findCompatibleVersion(projectId, loader, gameVersion, signal = null) {
  const versions = await listProjectVersions(projectId, { loader, gameVersion, signal });
  const compatible = versions.filter((v) => isCompatible(v, loader, gameVersion) && v.files.length > 0);
  compatible.sort((a, b) => (typeRank(a.versionType) - typeRank(b.versionType))
    || String(b.datePublished).localeCompare(String(a.datePublished)));
  return compatible[0] || null;
}

/* ---------------- локальный реестр установленных модов ---------------- */

function registryFile(gameDir) {
  return path.join(gameDir, REGISTRY_FILE);
}

async function readRegistry(gameDir) {
  const raw = await readJson(registryFile(gameDir), []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((e) => e && typeof e.projectId === 'string' && typeof e.filename === 'string');
}

async function locateJar(gameDir, filename) {
  const safe = path.basename(String(filename || ''));
  if (!safe) return { present: false, active: false, bucket: null };
  const modsDir = path.join(gameDir, 'mods');
  try {
    if (await exists(path.join(modsDir, safe))) return { present: true, active: true, bucket: null };
  } catch {
    /* ignore */
  }
  for (const bucket of STASH_BUCKETS) {
    try {
      if (await exists(path.join(gameDir, DISABLED_DIR, bucket, safe))) {
        return { present: true, active: false, bucket };
      }
    } catch {
      /* ignore */
    }
  }
  return { present: false, active: false, bucket: null };
}

async function listInstalled(gameDir) {
  const list = await readRegistry(gameDir);
  const out = [];
  for (const entry of list) {
    const loc = await locateJar(gameDir, entry.filename);
    out.push({ ...entry, present: loc.present, active: loc.active, bucket: loc.bucket });
  }
  return out;
}

async function removeJarEverywhere(gameDir, filename) {
  const safe = path.basename(String(filename || ''));
  if (!safe) return;
  const targets = [path.join(gameDir, 'mods', safe)];
  for (const bucket of STASH_BUCKETS) targets.push(path.join(gameDir, DISABLED_DIR, bucket, safe));
  for (const target of targets) {
    try {
      await fsp.rm(target, { force: true });
    } catch {
      /* файл уже удалён или занят — запись из реестра всё равно убираем */
    }
  }
}

async function removeMod(gameDir, projectId) {
  const pid = projectIdOf(projectId);
  const list = await readRegistry(gameDir);
  const removed = list.filter((e) => e.projectId === pid);
  if (!removed.length) throw new Error('Мод не найден среди установленных');
  for (const entry of removed) await removeJarEverywhere(gameDir, entry.filename);
  await writeJson(registryFile(gameDir), list.filter((e) => e.projectId !== pid));
  return { removed };
}

/* ---------------- определение загрузчика по содержимому jar ---------------- */

/**
 * Читает центральный каталог zip-архива и возвращает имена файлов (в верхнем регистре).
 * Нужен только список имён, поэтому распаковка не требуется.
 */
async function readZipEntryNames(file) {
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    const stat = await fh.stat();
    const size = stat.size;
    if (size < 22) return [];
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd === -1) return [];
    let entries = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    if (cdOffset === 0xffffffff || entries === 0xffff || cdSize === 0xffffffff) {
      const loc = eocd - 20;
      if (loc >= 0 && tail.readUInt32LE(loc) === 0x07064b50) {
        const z64Off = Number(tail.readBigUInt64LE(loc + 8));
        const z64 = Buffer.alloc(56);
        await fh.read(z64, 0, 56, z64Off);
        if (z64.readUInt32LE(0) === 0x06064b50) {
          entries = Number(z64.readBigUInt64LE(32));
          cdSize = Number(z64.readBigUInt64LE(40));
          cdOffset = Number(z64.readBigUInt64LE(48));
        }
      }
    }
    if (!Number.isFinite(cdOffset) || cdOffset < 0 || cdSize <= 0 || cdSize > 64 * 1024 * 1024) return [];
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const names = [];
    let p = 0;
    while (p + 46 <= cdSize && cd.readUInt32LE(p) === 0x02014b50) {
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      if (p + 46 + nameLen > cdSize) break;
      names.push(cd.toString('utf8', p + 46, p + 46 + nameLen).toUpperCase());
      p += 46 + nameLen + extraLen + commentLen;
    }
    return names;
  } catch {
    return [];
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/** Определяет, для каких загрузчиков собран jar: Fabric (fabric.mod.json) и/или Forge (mods.toml). */
async function jarSupport(file) {
  const names = new Set(await readZipEntryNames(file));
  return {
    fabric: names.has('FABRIC.MOD.JSON'),
    forge: names.has('META-INF/MODS.TOML') || names.has('META-INF/NEOFORGE.MODS.TOML') || names.has('MODS.TOML'),
  };
}

async function moveFile(src, dest) {
  await ensureDir(path.dirname(dest));
  await fsp.rm(dest, { force: true }).catch(() => {});
  try {
    await fsp.rename(src, dest);
  } catch (err) {
    await fsp.copyFile(src, dest);
    await fsp.rm(src, { force: true });
  }
}

/**
 * Готовит папку mods к запуску версии с указанным загрузчиком.
 * Forge 1.21+ падает при виде чужих jar в mods, поэтому моды другого загрузчика
 * (и непонятные jar) временно переносятся в mods-disabled/<загрузчик>,
 * а моды нужного загрузчика оттуда возвращаются. Для ванильных версий ничего не делаем.
 */
async function stageForLaunch(gameDir, loader) {
  if (loader !== 'fabric' && loader !== 'forge') return { moved: [], restored: [] };
  const modsDir = path.join(gameDir, 'mods');
  const disabledRoot = path.join(gameDir, DISABLED_DIR);
  await ensureDir(modsDir);
  const moved = [];
  const restored = [];

  let jars = [];
  try {
    jars = (await fsp.readdir(modsDir, { withFileTypes: true }))
      .filter((d) => d.isFile() && /\.jar$/i.test(d.name));
  } catch {
    jars = [];
  }
  const registry = await readRegistry(gameDir);
  const regByFile = new Map(registry.map((e) => [e.filename, e]));

  for (const jar of jars) {
    const file = path.join(modsDir, jar.name);
    const supports = await jarSupport(file);
    if (loader === 'fabric' ? supports.fabric : supports.forge) continue;
    const entry = regByFile.get(jar.name);
    let bucket;
    if (entry && (entry.loader === 'fabric' || entry.loader === 'forge')) bucket = entry.loader;
    else if (supports.fabric && !supports.forge) bucket = 'fabric';
    else if (supports.forge && !supports.fabric) bucket = 'forge';
    else bucket = 'other';
    if (bucket === loader) continue;
    try {
      await moveFile(file, path.join(disabledRoot, bucket, jar.name));
      moved.push({ filename: jar.name, to: bucket });
    } catch {
      /* файл занят или недоступен — не мешаем запуску */
    }
  }

  const bucketDir = path.join(disabledRoot, loader);
  let stash = [];
  try {
    stash = (await fsp.readdir(bucketDir, { withFileTypes: true }))
      .filter((d) => d.isFile() && /\.jar$/i.test(d.name));
  } catch {
    stash = [];
  }
  for (const jar of stash) {
    const src = path.join(bucketDir, jar.name);
    const dest = path.join(modsDir, jar.name);
    try {
      if (await exists(dest)) {
        await fsp.rm(src, { force: true });
      } else {
        await fsp.rename(src, dest);
        restored.push(jar.name);
      }
    } catch {
      try {
        await fsp.copyFile(src, dest);
        await fsp.rm(src, { force: true });
        restored.push(jar.name);
      } catch {
        /* ignore */
      }
    }
  }
  return { moved, restored };
}

/* ---------------- установка ---------------- */

async function installResolved(ctx, version, depth) {
  const { gameDir, loader, gameVersion, signal, onProgress, seen } = ctx;
  if (seen.size >= MAX_INSTALLS_PER_REQUEST) return;
  const file = version.files[0];
  if (!file) throw new Error('У мода нет файлов для скачивания');
  const filename = safeJarName(file.filename);
  const modsDir = path.join(gameDir, 'mods');
  const dest = path.join(modsDir, filename);

  if (onProgress) {
    onProgress({
      stage: 'download',
      projectId: version.projectId,
      filename,
      detail: `Скачиваем ${filename}…`,
    });
  }
  await downloadFile(file.url, dest, {
    sha1: file.sha1 || null,
    size: file.size || null,
    signal,
    timeoutMs: 180000,
  });

  const project = await getProject(version.projectId, { signal }).catch(() => null);
  const entry = {
    projectId: version.projectId,
    slug: project ? project.slug : '',
    title: project ? project.title : version.name || filename,
    iconUrl: project ? project.iconUrl : '',
    versionId: version.id,
    versionNumber: version.versionNumber,
    versionName: version.name,
    filename,
    loader,
    gameVersion,
    size: file.size || null,
    installedAt: Date.now(),
  };

  const registry = await readRegistry(gameDir);
  const previous = registry.filter((e) => e.projectId === entry.projectId);
  // Убираем старый файл этого же мода, если имя файла изменилось (включая копии в mods-disabled).
  for (const old of previous) {
    if (old.filename && old.filename !== filename) await removeJarEverywhere(gameDir, old.filename);
  }
  // Если файл с таким именем принадлежал другому моду, он только что перезаписан — убираем чужую запись
  // и возможные старые копии этого файла в mods-disabled.
  for (const bucket of STASH_BUCKETS) {
    try {
      await fsp.rm(path.join(gameDir, DISABLED_DIR, bucket, filename), { force: true });
    } catch {
      /* ignore */
    }
  }
  const next = registry.filter((e) => e.projectId !== entry.projectId && e.filename !== filename);
  next.push(entry);
  await writeJson(registryFile(gameDir), next);
  ctx.installed.push(entry);

  if (depth >= MAX_DEPENDENCY_DEPTH) return;
  const required = version.dependencies.filter((d) => d.dependencyType === 'required');
  for (const dep of required) {
    if (seen.size >= MAX_INSTALLS_PER_REQUEST) break;
    if (!dep.versionId && !dep.projectId) continue;
    try {
      let depVersion = null;
      if (dep.versionId) {
        try {
          const candidate = await getVersion(dep.versionId, { signal });
          if (isCompatible(candidate, loader, gameVersion)) depVersion = candidate;
        } catch {
          depVersion = null;
        }
      }
      const depPid = (depVersion && depVersion.projectId) || dep.projectId;
      if (!depPid || seen.has(depPid)) continue;
      if (!depVersion) depVersion = await findCompatibleVersion(depPid, loader, gameVersion, signal);
      if (!depVersion) {
        const proj = await getProject(depPid, { signal }).catch(() => null);
        ctx.warnings.push(`не найдена версия зависимости «${proj ? proj.title : depPid}» для ${loader} ${gameVersion}`);
        continue;
      }
      if (seen.has(depVersion.projectId)) continue;
      seen.add(depPid);
      seen.add(depVersion.projectId);
      const current = await readRegistry(gameDir);
      if (current.some((e) => e.projectId === depVersion.projectId && e.versionId === depVersion.id)) continue;
      await installResolved(ctx, depVersion, depth + 1);
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.code === 'ABORTED')) throw err;
      ctx.warnings.push(`Зависимость ${dep.projectId || dep.versionId}: ${err && err.message ? err.message : err}`);
    }
  }
}

/**
 * Устанавливает мод (и его обязательные зависимости) в <gameDir>/mods.
 * Если versionId не указан, берётся самая свежая стабильная версия под loader/gameVersion.
 */
async function installMod({ projectId, versionId = '', loader = 'fabric', gameVersion = '', gameDir, signal = null, onProgress = null } = {}) {
  if (!ALLOWED_LOADERS.has(loader)) throw new Error('Моды поддерживаются для Fabric и Forge');
  if (!gameDir) throw new Error('Не указана папка игры');
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(String(gameVersion || ''))) throw new Error('Некорректная версия Minecraft');
  const pid = projectIdOf(projectId || '');

  let version;
  if (versionId) {
    version = await getVersion(versionId, { signal });
    if (!isCompatible(version, loader, gameVersion)) {
      throw new Error(`Версия мода не подходит для ${loader} ${gameVersion}`);
    }
  } else {
    version = await findCompatibleVersion(pid, loader, gameVersion, signal);
    if (!version) throw new Error(`У мода пока нет версии для ${loader} ${gameVersion}`);
  }

  const ctx = {
    gameDir,
    loader,
    gameVersion,
    signal,
    onProgress,
    seen: new Set([pid, version.projectId].filter(Boolean)),
    installed: [],
    warnings: [],
  };
  await installResolved(ctx, version, 0);
  return { installed: ctx.installed, warnings: ctx.warnings };
}

module.exports = {
  API_URL,
  REGISTRY_FILE,
  DISABLED_DIR,
  searchMods,
  getProject,
  getVersion,
  listProjectVersions,
  findCompatibleVersion,
  listInstalled,
  removeMod,
  installMod,
  stageForLaunch,
  jarSupport,
};
