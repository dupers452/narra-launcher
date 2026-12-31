'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const {
  ensureDir,
  exists,
  readJson,
  mavenToPath,
  rulesAllow,
  classifierArchAllowed,
  osName,
  formatBytes,
} = require('./util');
const mojang = require('./mojang');
const installer = require('./installer');

const LAUNCHER_NAME = 'Narra';
const LAUNCHER_VERSION = require('../../package.json').version;

/* ---------------- installed versions ---------------- */

async function listVersionDirs(gameDir) {
  const dir = path.join(gameDir, 'versions');
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const result = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const jsonPath = path.join(dir, entry.name, `${entry.name}.json`);
    const data = await readJson(jsonPath, null);
    if (!data || typeof data !== 'object') continue;
    let rootId = data.inheritsFrom || entry.name;
    let rootJson = data;
    // если это версия с наследованием, проверим наличие родительского json/jar
    if (data.inheritsFrom) {
      const parentPath = path.join(dir, data.inheritsFrom, `${data.inheritsFrom}.json`);
      const parent = await readJson(parentPath, null);
      if (!parent) continue;
      rootJson = parent;
      while (rootJson.inheritsFrom) {
        const next = await readJson(path.join(dir, rootJson.inheritsFrom, `${rootJson.inheritsFrom}.json`), null);
        if (!next) { rootJson = null; break; }
        rootJson = next;
      }
      if (!rootJson) continue;
      rootId = rootJson.id || rootId;
    }
    // Ищем существующий клиентский jar: поле jar, корневой id, имя папки версии.
    const jarIds = [data.jar, rootJson && rootJson.jar, rootId, entry.name].filter((v, i, arr) => v && arr.indexOf(v) === i);
    let jarId = jarIds[0];
    for (const candidate of jarIds) {
      if (await exists(path.join(dir, candidate, `${candidate}.jar`))) { jarId = candidate; break; }
    }
    const jarPresent = await exists(path.join(dir, jarId, `${jarId}.jar`));
    const javaMajorRaw = Number(data.javaVersion && data.javaVersion.majorVersion) || 0;
    result.push({
      id: entry.name,
      type: data.type || 'release',
      inheritsFrom: data.inheritsFrom || null,
      releaseTime: data.releaseTime || data.time || null,
      installedAt: null,
      jarId,
      requiredJavaMajor: javaMajorRaw || null,
      jarPresent,
      launchable: jarPresent,
      folder: path.join(dir, entry.name),
    });
  }
  // сортировка: сначала по времени релиза (новые выше), затем по имени
  result.sort((a, b) => {
    const ta = a.releaseTime ? Date.parse(a.releaseTime) : 0;
    const tb = b.releaseTime ? Date.parse(b.releaseTime) : 0;
    if (ta !== tb) return tb - ta;
    return a.id.localeCompare(b.id);
  });
  return result;
}

/* ---------------- merge inheritsFrom ---------------- */

async function loadVersionJson(gameDir, id) {
  return readJson(path.join(gameDir, 'versions', id, `${id}.json`), null);
}

async function mergeVersion(gameDir, versionId) {
  const chain = [];
  let currentId = versionId;
  const seen = new Set();
  for (;;) {
    if (seen.has(currentId)) throw new Error(`Циклическое наследование версий (${currentId})`);
    seen.add(currentId);
    const json = await loadVersionJson(gameDir, currentId);
    if (!json) throw new Error(`Не найден JSON версии ${currentId}`);
    chain.push({ id: currentId, json });
    if (!json.inheritsFrom) break;
    currentId = json.inheritsFrom;
  }
  const root = chain[chain.length - 1];
  const merged = {
    id: versionId,
    rootId: root.id,
    jarId: chain[0].json.jar || root.id,
    type: chain[0].json.type || root.json.type || 'release',
    mainClass: undefined,
    assetIndex: undefined,
    assets: undefined,
    downloads: undefined,
    javaVersion: undefined,
    logging: undefined,
    libraries: [],
    arguments: { game: [], jvm: [] },
    minecraftArguments: null,
    releaseTime: chain[0].json.releaseTime || root.json.releaseTime || null,
    time: chain[0].json.time || null,
  };

  // от корня к дочерним
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const { json } = chain[i];
    if (json.mainClass) merged.mainClass = json.mainClass;
    if (json.assetIndex) merged.assetIndex = json.assetIndex;
    if (json.assets) merged.assets = json.assets;
    if (json.downloads) merged.downloads = json.downloads;
    if (json.javaVersion) merged.javaVersion = json.javaVersion;
    if (json.logging) merged.logging = json.logging;
    if (Array.isArray(json.libraries)) merged.libraries.push(...json.libraries);
    if (json.arguments) {
      if (Array.isArray(json.arguments.game)) merged.arguments.game.push(...json.arguments.game);
      if (Array.isArray(json.arguments.jvm)) merged.arguments.jvm.push(...json.arguments.jvm);
    }
    if (json.minecraftArguments) merged.minecraftArguments = json.minecraftArguments;
  }
  merged.assetIndex = merged.assetIndex || null;
  merged.assetIndexId = (merged.assetIndex && merged.assetIndex.id) || merged.assets || null;
  return merged;
}

/* ---------------- Java detection ---------------- */

function parseJavaVersion(output) {
  const match = /version "([^"]+)"/.exec(output || '');
  if (!match) return null;
  const raw = match[1];
  const parts = raw.split(/[._+-]/);
  let major = Number(parts[0]);
  if (major === 1 && parts[1]) major = Number(parts[1]);
  return { version: raw, major: Number.isFinite(major) ? major : null };
}

function probeJava(exe) {
  if (!exe) return null;
  try {
    const res = spawnSync(exe, ['-version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const output = `${res.stderr || ''}\n${res.stdout || ''}`;
    if (res.error || res.status === null) return null;
    if (res.status !== 0 && !/version "/.test(output)) return null;
    const parsed = parseJavaVersion(output);
    if (!parsed) return null;
    return { path: exe, version: parsed.version, major: parsed.major };
  } catch {
    return null;
  }
}

function findOnPath() {
  const exeName = process.platform === 'win32' ? 'where' : 'which';
  try {
    const res = spawnSync(exeName, ['java'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    if (res.status !== 0 || !res.stdout) return null;
    const first = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return first || null;
  } catch {
    return null;
  }
}

async function listRuntimeJavas(gameDir) {
  const result = [];
  const runtimeDir = path.join(gameDir, 'runtime');
  let dirs = [];
  try {
    dirs = await fsp.readdir(runtimeDir, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const candidates = [
      path.join(runtimeDir, d.name, 'bin', 'java.exe'),
      path.join(runtimeDir, d.name, process.platform === 'darwin' ? 'jre.bundle/Contents/Home/bin/java' : 'bin/java'),
    ];
    for (const c of candidates) {
      if (await exists(c)) {
        result.push(c);
        break;
      }
    }
  }
  return result;
}

function globJavaHomes() {
  const roots = [];
  if (process.platform === 'win32') {
    roots.push(
      'C:\\Program Files\\Java',
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\AdoptOpenJDK',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\Zulu',
      'C:\\Program Files\\BellSoft',
      'C:\\Program Files\\Amazon Corretto',
      'C:\\Program Files\\Azul',
    );
  } else if (process.platform === 'darwin') {
    roots.push('/Library/Java/JavaVirtualMachines');
  } else {
    roots.push('/usr/lib/jvm', '/usr/java');
  }
  return roots;
}

function findJavaInDirs() {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  for (const root of globJavaHomes()) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const sub = entry.name;
      const candidates = [
        path.join(root, sub, 'bin', exe),
        path.join(root, sub, 'Contents', 'Home', 'bin', exe),
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
  }
  return null;
}

/**
 * Ищет Java: настройка пользователя → JAVA_HOME → PATH → runtime игры → стандартные папки.
 */
async function detectJava({ javaPath = '', gameDir = '' } = {}) {
  const tried = new Set();
  const attempt = (exe) => {
    if (!exe || tried.has(exe)) return null;
    tried.add(exe);
    return probeJava(exe);
  };

  if (javaPath) {
    const hit = attempt(javaPath);
    if (hit) return { ...hit, source: 'settings' };
  }
  if (process.env.JAVA_HOME) {
    const exe = path.join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    const hit = attempt(exe);
    if (hit) return { ...hit, source: 'JAVA_HOME' };
  }
  const onPath = findOnPath();
  if (onPath) {
    const hit = attempt(onPath);
    if (hit) return { ...hit, source: 'PATH' };
  }
  if (gameDir) {
    for (const candidate of await listRuntimeJavas(gameDir)) {
      const hit = attempt(candidate);
      if (hit) return { ...hit, source: 'runtime' };
    }
  }
  const found = findJavaInDirs();
  if (found) {
    const hit = attempt(found);
    if (hit) return { ...hit, source: 'system' };
  }
  return null;
}

/* ---------------- launch plan ---------------- */

function collectLibraries(merged, gameDir, features) {
  const classpath = [];
  const nativeJars = [];
  const missing = [];
  let nativesArchive = null;

  for (const lib of merged.libraries) {
    if (!rulesAllow(lib.rules, features)) continue;
    const classifiers = lib.downloads && lib.downloads.classifiers;
    if (lib.natives) {
      const template = lib.natives[osName()];
      if (!template) continue;
      const classifier = template.replace('${arch}', process.arch === 'ia32' ? '32' : '64');
      if (!classifierArchAllowed(classifier)) continue;
      if (classifiers && classifiers[classifier]) {
        const rel = classifiers[classifier].path || mavenToPath(`${lib.name}:${classifier}`);
        const full = path.join(gameDir, 'libraries', rel);
        if (fs.existsSync(full)) nativeJars.push(full);
        else missing.push(rel);
      }
      if (classifiers && classifiers[classifier]) continue;
      // старый формат: нативы внутри основного artifact (natives-windows.jar и т.п.)
      const artRel = (lib.downloads && lib.downloads.artifact && lib.downloads.artifact.path) || mavenToPath(lib.name);
      if (artRel) {
        const full = path.join(gameDir, 'libraries', artRel);
        if (fs.existsSync(full)) {
          if (/_natives|natives-/.test(artRel)) nativeJars.push(full);
          else nativesArchive = full;
        }
      }
      continue;
    }
    const rel = (lib.downloads && lib.downloads.artifact && lib.downloads.artifact.path) || (lib.name ? mavenToPath(lib.name) : null);
    if (!rel) continue;
    const full = path.join(gameDir, 'libraries', rel);
    if (/:natives-/.test(lib.name || '')) {
      // только нативные библиотеки своей архитектуры (x64 / arm64 / x86)
      if (classifierArchAllowed((lib.name || '').split(':').pop()) && fs.existsSync(full)) nativeJars.push(full);
      continue;
    }
    if (fs.existsSync(full)) classpath.push(full);
    else missing.push(rel);
  }
  return { classpath, nativeJars, missing, nativesArchive };
}

function substitute(value, vars) {
  return String(value).replace(/\$\{([a-zA-Z0-9_]+)\}/g, (match, key) => (key in vars ? String(vars[key] ?? '') : match));
}

/**
 * Новые версии (26.x) указывают java.library.path=${natives_directory}/java,
 * а рядом создают служебные папки lwjgl/jna/netty. Нативы нужно распаковывать
 * именно в каталог из java.library.path, иначе System.loadLibrary их не найдёт.
 */
function resolveNativeLibDir(jvmArgs, nativesDir) {
  const arg = (jvmArgs || []).find((a) => typeof a === 'string' && a.startsWith('-Djava.library.path='));
  if (!arg) return nativesDir;
  const raw = arg.slice('-Djava.library.path='.length).split(path.delimiter).find(Boolean);
  if (!raw) return nativesDir;
  const resolved = path.resolve(raw);
  const root = path.resolve(nativesDir);
  if (resolved === root || resolved.startsWith(root + path.sep)) return resolved;
  return nativesDir;
}

function expandArgumentEntries(entries, features, vars) {
  const out = [];
  for (const item of entries || []) {
    if (typeof item === 'string') {
      out.push(substitute(item, vars));
    } else if (item && typeof item === 'object') {
      if (!rulesAllow(item.rules, features)) continue;
      const values = Array.isArray(item.value) ? item.value : [item.value];
      for (const v of values) if (v !== undefined && v !== null) out.push(substitute(v, vars));
    }
  }
  return out;
}

/**
 * Собирает план запуска (без побочных эффектов): Java-аргументы, mainClass, classpath.
 */
async function buildLaunchPlan({ versionId, gameDir, settings = {}, auth, java }) {
  const merged = await mergeVersion(gameDir, versionId);
  if (!merged.mainClass) throw new Error(`В JSON версии ${versionId} не указан главный класс (mainClass).`);
  const width = Number(settings.resolutionWidth) || 0;
  const height = Number(settings.resolutionHeight) || 0;
  const fullscreen = Boolean(settings.fullscreen);
  const features = {
    is_demo_user: false,
    has_custom_resolution: width > 0 && height > 0,
    has_quick_plays_support: false,
    is_quick_play_singleplayer: false,
    is_quick_play_multiplayer: false,
    is_quick_play_realms: false,
  };

  const nativesDir = path.join(gameDir, 'versions', versionId, 'natives');
  const { classpath, nativeJars, missing, nativesArchive } = collectLibraries(merged, gameDir, features);
  // Ищем существующий клиентский jar (ванильный, Forge/Fabric с наследованием или standalone)
  const clientJarCandidates = [merged.jarId, merged.rootId, versionId].filter((v, i, arr) => v && arr.indexOf(v) === i);
  let clientJar = path.join(gameDir, 'versions', clientJarCandidates[0], `${clientJarCandidates[0]}.jar`);
  for (const candidate of clientJarCandidates) {
    const abs = path.join(gameDir, 'versions', candidate, `${candidate}.jar`);
    if (fs.existsSync(abs)) { clientJar = abs; break; }
  }
  if (!fs.existsSync(clientJar)) missing.unshift(`versions/${clientJarCandidates[0]}/${clientJarCandidates[0]}.jar`);
  classpath.push(clientJar);
  if (missing.length) {
    const preview = missing.slice(0, 5).join(', ');
    throw new Error(`Не хватает файлов версии ${versionId}: ${preview}${missing.length > 5 ? ` и ещё ${missing.length - 5}` : ''}. Переустановите версию.`);
  }

  const accessToken = auth.accessToken;
  const uuid = String(auth.uuid || '').replace(/-/g, '');
  const offline = auth.mode === 'offline';
  const vars = {
    auth_player_name: auth.name || 'Player',
    version_name: versionId,
    game_directory: gameDir,
    assets_root: path.join(gameDir, 'assets'),
    game_assets: path.join(gameDir, 'assets'),
    assets_index_name: merged.assetIndexId || 'legacy',
    auth_uuid: uuid,
    auth_access_token: accessToken,
    auth_session: `token:${accessToken}:${uuid}`,
    clientid: 'narra',
    auth_xuid: auth.xuid || '0',
    user_type: offline ? 'legacy' : auth.mode === 'ely' ? 'mojang' : 'msa',
    user_properties: '{}',
    version_type: merged.type || 'release',
    natives_directory: nativesDir,
    launcher_name: LAUNCHER_NAME,
    launcher_version: LAUNCHER_VERSION,
    classpath: classpath.join(path.delimiter),
    library_directory: path.join(gameDir, 'libraries'),
    classpath_separator: path.delimiter,
    resolution_width: width || 854,
    resolution_height: height || 480,
    primary_jar: clientJar,
  };

  const memoryMin = Math.max(128, Number(settings.memoryMinMb) || 512);
  const memoryMax = Math.max(memoryMin, Number(settings.memoryMaxMb) || 2048);

  let jvmArgs = [];
  let gameArgs = [];

  if (Array.isArray(merged.arguments.jvm) && merged.arguments.jvm.length > 0) {
    jvmArgs = expandArgumentEntries(merged.arguments.jvm, features, vars);
  } else {
    jvmArgs = [
      `-Djava.library.path=${nativesDir}`,
      '-Dminecraft.launcher.brand=${launcher_name}',
      '-Dminecraft.launcher.version=${launcher_version}',
      '-cp',
      '${classpath}',
    ].map((a) => substitute(a, vars));
  }

  if (merged.minecraftArguments) {
    gameArgs = merged.minecraftArguments.split(/\s+/).filter(Boolean).map((a) => substitute(a, vars));
    if (width > 0 && height > 0 && !gameArgs.includes('--width')) {
      gameArgs.push('--width', String(width), '--height', String(height));
    }
  } else {
    gameArgs = expandArgumentEntries(merged.arguments.game, features, vars);
  }

  if (fullscreen) gameArgs.push('--fullscreen');

  // Убедимся, что java.library.path присутствует (для нестандартных версий)
  if (!jvmArgs.some((a) => a.startsWith('-Djava.library.path='))) {
    jvmArgs.unshift(`-Djava.library.path=${nativesDir}`);
  }
  const nativeLibDir = resolveNativeLibDir(jvmArgs, nativesDir);

  const args = [
    ...(auth.mode === 'ely' && auth.agentPath ? [`-javaagent:${auth.agentPath}=https://authserver.ely.by/api/authlib-injector`] : []),
    `-Xms${memoryMin}M`,
    `-Xmx${memoryMax}M`,
    ...(merged.javaVersion && merged.javaVersion.majorVersion && Number(merged.javaVersion.majorVersion) > 8
      ? ['-XX:+UnlockExperimentalVMOptions', '-XX:+UseG1GC', '-XX:G1NewSizePercent=20', '-XX:G1ReservePercent=20', '-XX:MaxGCPauseMillis=50', '-XX:G1HeapRegionSize=16M']
      : []),
    ...jvmArgs,
    merged.mainClass,
    ...gameArgs,
  ];

  return {
    versionId,
    rootId: merged.rootId,
    jarId: merged.jarId,
    javaComponent: (merged.javaVersion && merged.javaVersion.component) || null,
    mainClass: merged.mainClass,
    type: merged.type,
    args,
    classpath,
    nativeJars,
    nativesArchive,
    nativesDir,
    nativeLibDir,
    java,
    requiredJavaMajor: (merged.javaVersion && merged.javaVersion.majorVersion) || 8,
    assetIndexId: merged.assetIndexId,
  };
}

/* ---------------- launch ---------------- */

let activeChild = null;

async function launchVersion({ versionId, gameDir, settings, auth, java, onState }) {
  if (activeChild && activeChild.exitCode === null) {
    throw new Error('Игра уже запущена');
  }
  if (!java || !java.path) {
    throw new Error('Java не найдена. Укажите путь к Java в настройках.');
  }
  if (!auth || !auth.accessToken || !auth.uuid) {
    throw new Error('Требуется вход в аккаунт (Microsoft или офлайн-ник)');
  }
  await ensureDir(path.join(gameDir, 'versions', versionId));
  const plan = await buildLaunchPlan({ versionId, gameDir, settings, auth, java });

  // подготовка нативов (для версий, установленных не через Narra)
  await ensureDir(plan.nativeLibDir);
  for (const jar of plan.nativeJars) {
    try {
      await installer.extractNativesFromJar(jar, plan.nativeLibDir, []);
    } catch (err) {
      throw new Error(`Не удалось распаковать нативные библиотеки (${path.basename(jar)}): ${err.message}`);
    }
  }
  if (plan.nativesArchive) {
    try {
      await installer.extractNativesFromJar(plan.nativesArchive, plan.nativeLibDir, ['META-INF']);
    } catch {
      /* архив без нативов — не критично, если нативы уже есть */
    }
  }

  const logsDir = path.join(gameDir, 'logs');
  await ensureDir(logsDir);
  const logFile = path.join(logsDir, `narra-${versionId.replace(/[^a-zA-Z0-9._-]/g, '_')}-${Date.now()}.log`);
  const logStream = fs.createWriteStream(logFile);

  if (onState) onState({ state: 'preparing', versionId, java: java.path, logFile });

  const child = spawn(java.path, plan.args, {
    cwd: gameDir,
    windowsHide: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  activeChild = child;

  const tail = [];
  const pushChunk = (chunk) => {
    logStream.write(chunk);
    const text = chunk.toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      tail.push(line);
      if (tail.length > 60) tail.shift();
    }
  };
  child.stdout.on('data', pushChunk);
  child.stderr.on('data', pushChunk);

  let spawnError = null;
  child.on('error', (err) => {
    spawnError = err;
    logStream.end(`\n[Ошибка запуска] ${err.message}\n`);
    if (onState) onState({ state: 'exited', code: -1, error: err.message, tail: tail.join('\n') });
    if (activeChild === child) activeChild = null;
  });
  child.on('exit', (code, signal) => {
    logStream.end(`\n[Процесс завершён] code=${code} signal=${signal || ''}\n`);
    if (activeChild === child) activeChild = null;
    if (spawnError) return;
    if (onState) onState({ state: 'exited', code, signal, tail: tail.join('\n') });
  });

  if (onState) onState({ state: 'running', versionId, pid: child.pid, logFile });
  return { child, plan, logFile };
}

/**
 * Требования версии к Java: минимальная мажорная версия и компонент среды выполнения Mojang.
 */
async function requiredJava(gameDir, versionId) {
  const merged = await mergeVersion(gameDir, versionId);
  return {
    major: (merged.javaVersion && Number(merged.javaVersion.majorVersion)) || 8,
    component: (merged.javaVersion && merged.javaVersion.component) || null,
  };
}

function isGameRunning() {
  return Boolean(activeChild && activeChild.exitCode === null);
}

function killGame() {
  if (activeChild && activeChild.exitCode === null) {
    activeChild.kill();
    return true;
  }
  return false;
}

module.exports = {
  LAUNCHER_NAME,
  LAUNCHER_VERSION,
  listVersionDirs,
  loadVersionJson,
  mergeVersion,
  detectJava,
  probeJava,
  parseJavaVersion,
  buildLaunchPlan,
  resolveNativeLibDir,
  requiredJava,
  launchVersion,
  isGameRunning,
  killGame,
  formatBytes,
  mojang,
};
