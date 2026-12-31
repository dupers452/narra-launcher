'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const { UA, abortError, isAbort } = require('./util');

const AUTHORITY = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const SCOPE = 'XboxLive.signin offline_access';
const XBL_AUTH_URL = 'https://user.auth.xboxlive.com/user/authenticate';
const XSTS_AUTH_URL = 'https://xsts.auth.xboxlive.com/xsts/authorize';
const MC_LOGIN_URL = 'https://api.minecraftservices.com/authentication/login_with_xbox';
const MC_ENTITLEMENTS_URL = 'https://api.minecraftservices.com/entitlements/mcstore';
const MC_PROFILE_URL = 'https://api.minecraftservices.com/minecraft/profile';

const XSTS_ERRORS = {
  2148916233: 'У этой учётной записи Microsoft нет профиля Xbox Live. Войдите на xbox.com и создайте профиль, затем повторите вход.',
  2148916235: 'Xbox Live недоступен в вашем регионе.',
  2148916236: 'Требуется подтверждение совершеннолетия в семье Microsoft.',
  2148916237: 'Требуется подтверждение совершеннолетия в семье Microsoft.',
  2148916238: 'Аккаунт принадлежит ребёнку. Добавьте его в семейную группу Microsoft, чтобы играть.',
  2148916227: 'Учётная запись Xbox Live заблокирована.',
  2148916229: 'Учётная запись заблокирована службой Xbox Live.',
};

function base64url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function createPkce() {
  const verifier = base64url(crypto.randomBytes(48));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function assertClientId(clientId) {
  if (!clientId || typeof clientId !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(clientId.trim())) {
    const err = new Error('Некорректный Client ID приложения Microsoft Azure (ожидается UUID вида 00000000-0000-0000-0000-000000000000).');
    err.code = 'BAD_CLIENT_ID';
    throw err;
  }
  return clientId.trim();
}

function buildAuthorizeUrl({ clientId, redirectUri, state, codeChallenge }) {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    response_mode: 'query',
    scope: SCOPE,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  return `${AUTHORITY}/authorize?${params.toString()}`;
}

/* ---------------- token endpoint ---------------- */

async function tokenRequest(params) {
  let response;
  try {
    response = await fetch(`${AUTHORITY}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
      body: new URLSearchParams(params).toString(),
    });
  } catch (err) {
    throw new Error(`Не удалось связаться с сервером входа Microsoft: ${err.message}`);
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(body.error_description || `Ошибка авторизации Microsoft (HTTP ${response.status})`);
    err.code = body.error || 'TOKEN_ERROR';
    err.oauth = body;
    throw err;
  }
  return body;
}

function exchangeCode({ clientId, code, redirectUri, codeVerifier }) {
  return tokenRequest({
    client_id: clientId,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
    scope: SCOPE,
  });
}

function refreshMsToken({ clientId, refreshToken }) {
  return tokenRequest({
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope: SCOPE,
  });
}

/* ---------------- interactive login (loopback + PKCE) ---------------- */

function login({ clientId, openExternal, signal, onStatus = () => {} }) {
  return new Promise((resolve, reject) => {
    let cid;
    try {
      cid = assertClientId(clientId);
    } catch (err) {
      reject(err);
      return;
    }

    const { verifier, challenge } = createPkce();
    const state = base64url(crypto.randomBytes(16));
    let finished = false;
    let redirectUri = '';
    let server = null;
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (server) {
        try {
          server.close();
        } catch {
          /* ignore */
        }
        server = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(err);
    };
    const done = (result) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(result);
    };
    const onAbort = () => fail(abortError());
    if (signal) {
      if (signal.aborted) {
        fail(abortError());
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    server = http.createServer((req, res) => {
      let url;
      try {
        url = new URL(req.url, 'http://localhost');
      } catch {
        res.writeHead(400).end();
        return;
      }
      // В Azure регистрируется http://localhost без пути (порт для localhost игнорируется),
      // поэтому callback приходит на корень /. Путь /callback тоже принимаем.
      if (url.pathname !== '/' && url.pathname !== '/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const send = (title, text, ok) => {
        res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
        res.end(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${title}</title><style>
          body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0e0c;color:#edf4ee;font:15px/1.6 "Segoe UI",sans-serif}
          main{max-width:460px;padding:36px 40px;background:#111613;border:1px solid #263229;border-radius:14px}
          h1{margin:0 0 10px;font-size:22px;color:${ok ? '#a4f36b' : '#f0796e'}}p{margin:0;color:#9aa79d}
        </style></head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`);
      };

      const error = url.searchParams.get('error');
      if (error) {
        const desc = url.searchParams.get('error_description') || error;
        send('Вход не выполнен', 'Окно можно закрыть и вернуться в Narra.', false);
        fail(new Error(`Вход отменён или отклонён: ${desc}`));
        return;
      }
      const code = url.searchParams.get('code');
      const returnedState = url.searchParams.get('state');
      if (!code || returnedState !== state) {
        send('Некорректный ответ', 'Параметры ответа не совпали. Повторите вход из Narra.', false);
        fail(new Error('Некорректный ответ авторизации Microsoft'));
        return;
      }
      send('Готово — можно закрыть вкладку', 'Narra завершает вход в учётную запись Microsoft.', true);
      onStatus('exchanging');
      exchangeCode({ clientId: cid, code, redirectUri, codeVerifier: verifier })
        .then((tokens) => {
          if (!tokens.access_token) throw new Error('Сервер Microsoft не вернул токен доступа');
          done({ accessToken: tokens.access_token, refreshToken: tokens.refresh_token || null, expiresIn: tokens.expires_in || 3600 });
        })
        .catch((err) => fail(err));
    });

    server.on('error', (err) => fail(new Error(`Не удалось запустить локальный сервер для входа: ${err.message}`)));
    // Слушаем на всех локальных интерфейсах (dual-stack), чтобы localhost работал и по IPv4, и по IPv6.
    // Порт эфемерный, вход защищён state + PKCE, сервер живёт только до завершения входа.
    server.listen(0, () => {
      const { port } = server.address();
      // Без пути: в Microsoft Entra ID для localhost игнорируется только порт,
      // а путь должен совпадать с зарегистрированным http://localhost.
      redirectUri = `http://localhost:${port}`;
      const authUrl = buildAuthorizeUrl({ clientId: cid, redirectUri, state, codeChallenge: challenge });
      onStatus('waiting-browser');
      Promise.resolve(openExternal(authUrl)).catch((err) => fail(new Error(`Не удалось открыть браузер: ${err.message}`)));
      timer = setTimeout(() => fail(new Error('Время ожидания входа истекло (5 минут). Попробуйте снова.')), 5 * 60 * 1000);
    });
  });
}

/* ---------------- Xbox / Minecraft chain ---------------- */

async function postJson(url, body, headers = {}) {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA, ...headers },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`Сервер ${new URL(url).host} недоступен: ${err.message}`);
  }
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

/**
 * Проходит цепочку: аккаунт Microsoft → Xbox Live → XSTS → Minecraft Services → профиль.
 */
async function completeMsAuth(msAccessToken) {
  // 1. Xbox Live
  const xbl = await postJson(XBL_AUTH_URL, {
    Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: `d=${msAccessToken}` },
    RelyingParty: 'http://auth.xboxlive.com',
    TokenType: 'JWT',
  });
  if (!xbl.response.ok || !xbl.data.Token) {
    throw new Error(`Не удалось войти в Xbox Live (HTTP ${xbl.response.status}). ${xbl.data.XErr || ''}`.trim());
  }
  const xblToken = xbl.data.Token;
  const xui = (xbl.data.DisplayClaims && xbl.data.DisplayClaims.xui && xbl.data.DisplayClaims.xui[0]) || {};

  // 2. XSTS
  const xsts = await postJson(XSTS_AUTH_URL, {
    Properties: { SandboxId: 'RETAIL', UserTokens: [xblToken] },
    RelyingParty: 'rp://api.minecraftservices.com/',
    TokenType: 'JWT',
  });
  if (!xsts.response.ok || !xsts.data.Token) {
    const code = xsts.data.XErr;
    const message = XSTS_ERRORS[code] || `Авторизация Xbox Live не удалась (код ${code || xsts.response.status}).`;
    const err = new Error(message);
    err.code = 'XSTS';
    throw err;
  }
  const xstsToken = xsts.data.Token;
  const xstsXui = (xsts.data.DisplayClaims && xsts.data.DisplayClaims.xui && xsts.data.DisplayClaims.xui[0]) || {};
  const uhs = xstsXui.uhs || xui.uhs;

  // 3. Minecraft
  const mc = await postJson(MC_LOGIN_URL, { identityToken: `XBL3.0 x=${uhs};${xstsToken}` });
  if (!mc.response.ok || !mc.data.access_token) {
    throw new Error(`Minecraft Services отклонил вход (HTTP ${mc.response.status}).`);
  }
  const accessToken = mc.data.access_token;
  const expiresIn = Number(mc.data.expires_in) || 86400;

  // 4. Владение игрой
  let ownsGame = false;
  try {
    const entRes = await fetch(MC_ENTITLEMENTS_URL, { headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': UA } });
    if (entRes.ok) {
      const ent = await entRes.json().catch(() => ({}));
      ownsGame = Array.isArray(ent.items) && ent.items.length > 0;
    }
  } catch {
    ownsGame = false;
  }

  // 5. Профиль Minecraft
  const profRes = await fetch(MC_PROFILE_URL, { headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': UA } });
  if (profRes.status === 404) {
    const err = new Error('У этой учётной записи Microsoft нет профиля Minecraft. Убедитесь, что Minecraft Java Edition куплен и профиль создан.');
    err.code = 'NO_MINECRAFT_PROFILE';
    throw err;
  }
  if (!profRes.ok) throw new Error(`Не удалось получить профиль Minecraft (HTTP ${profRes.status}).`);
  const profile = await profRes.json();

  return {
    mcToken: accessToken,
    mcExpiresAt: Date.now() + Math.max(60, expiresIn - 120) * 1000,
    ownsGame,
    xuid: xstsXui.xid || xui.xid || '0',
    profile: { id: profile.id, name: profile.name },
  };
}

module.exports = {
  AUTHORITY,
  SCOPE,
  createPkce,
  buildAuthorizeUrl,
  assertClientId,
  exchangeCode,
  refreshMsToken,
  login,
  completeMsAuth,
  isAbort,
};
