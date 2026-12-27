// anthropic-shim
//
// Принимает HTTP-запросы от контейнеров учеников (claude-cli/SDK), подставляет
// реальный OAuth-токен из credentials-файла и форвардит в api.anthropic.com.
// Сам токен в контейнер никогда не уходит — ученик видит только адрес шима
// и фейковый ANTHROPIC_AUTH_TOKEN.
//
// Сменить аккаунт Claude:
//   1) Положить новый credentials JSON по CREDENTIALS_PATH
//   2) systemctl restart anthropic-shim
//
// ENV:
//   CREDENTIALS_PATH  — путь к OAuth credentials (формат claude-cli .credentials.json)
//   LISTEN_HOST       — на каком интерфейсе слушать (по умолчанию 127.0.0.1)
//   LISTEN_PORT       — порт (по умолчанию 8090)
//   ALLOWED_CIDRS     — список разрешённых source CIDR через запятую (пусто = все)
//   UPSTREAM_HOST     — куда форвардить (api.anthropic.com)
//   HTTPS_PROXY       — HTTPS_PROXY для outbound. ОБЯЗАТЕЛЕН: без него шим не
//                       стартует (прямые запросы к Anthropic запрещены)
//   OAUTH_CLIENT_ID   — client_id для refresh (default из claude-cli)
//   LOGIN_STATE_PATH  — где помнить дату последнего `claude login` (для виджета)

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import * as transcript from './transcript.js';
import { checkLimit, recordUsage } from './token-limits.js';

const CREDENTIALS_PATH = process.env.CREDENTIALS_PATH
  || '/data/config/auth/claude-vibe.credentials.json';
const LISTEN_HOST = process.env.LISTEN_HOST || '127.0.0.1';
const LISTEN_PORT = parseInt(process.env.LISTEN_PORT || '8090', 10);
const UPSTREAM_HOST = process.env.UPSTREAM_HOST || 'api.anthropic.com';
const HTTPS_PROXY = process.env.HTTPS_PROXY || process.env.HTTPS_PROXY_URL || '';
// Весь outbound (OAuth refresh, апстрим /v1/*, /_shim/usage) — только через
// прокси. Без HTTPS_PROXY не стартуем вовсе: тихий фолбэк на прямое соединение
// запрещён (2026-10-05). systemd (Restart=always) будет перезапускать, пока
// прокси не вернут в env — в журнале видна причина.
if (!HTTPS_PROXY) {
  console.error('[shim] FATAL: HTTPS_PROXY не задан — прямые запросы к Anthropic запрещены, выходим');
  process.exit(1);
}
const outboundDispatcher = new ProxyAgent(HTTPS_PROXY);
const OAUTH_CLIENT_ID = process.env.OAUTH_CLIENT_ID
  || '9d1c250a-e61b-44d9-88ed-5944d1962f5e'; // claude-code client id
const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const LOGIN_STATE_PATH = process.env.LOGIN_STATE_PATH
  || '/data/config/auth/claude-login.json';
const ALLOWED_CIDRS = (process.env.ALLOWED_CIDRS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

// ---------- утилиты IP / CIDR ----------

function ipToInt(ip) {
  // IPv4 only; IPv6 пока пропускаем (docker bridge всегда IPv4)
  const m = ip.replace(/^::ffff:/, '').match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return ((+m[1] << 24) | (+m[2] << 16) | (+m[3] << 8) | (+m[4])) >>> 0;
}

function cidrMatch(ip, cidr) {
  const [net, bitsStr] = cidr.split('/');
  const bits = parseInt(bitsStr || '32', 10);
  const ipi = ipToInt(ip);
  const neti = ipToInt(net);
  if (ipi === null || neti === null) return false;
  if (bits === 0) return true;
  const mask = (~0 << (32 - bits)) >>> 0;
  return (ipi & mask) === (neti & mask);
}

function isAllowed(ip) {
  if (!ALLOWED_CIDRS.length) return true;
  return ALLOWED_CIDRS.some(c => cidrMatch(ip, c));
}

// ---------- credentials & refresh ----------

let creds = null;
let credsMtime = 0;

function loadCredentials() {
  const raw = fs.readFileSync(CREDENTIALS_PATH, 'utf-8');
  const json = JSON.parse(raw);
  const o = json.claudeAiOauth || json;
  creds = {
    accessToken: o.accessToken,
    refreshToken: o.refreshToken,
    expiresAt: o.expiresAt, // ms
    // Абсолютный срок жизни refresh-токена (~30 дней от `claude login`):
    // ротация RT его НЕ продлевает — после него только ручной логин
    // (инцидент 2026-11-29, «Refresh token expired»).
    refreshTokenExpiresAt: o.refreshTokenExpiresAt || null, // ms
    raw: json,
  };
  credsMtime = fs.statSync(CREDENTIALS_PATH).mtimeMs;
  log(`creds loaded; expiresAt=${new Date(creds.expiresAt).toISOString()}`);
  trackLogin();
}

// ---------- дата последнего `claude login` ----------
// В кредах её нет, а срок RT сервер выдаёт не ровно 30 дней (27.12 вышло
// ~27.5 сут), поэтому «срок − 30 дн» врёт. Новый логин = срок RT прыгнул
// вперёд больше чем на сутки (ротация двигает его лишь на секунды). Время
// логина = mtime файла кредов в момент, когда мы впервые видим новый срок.
let loginState = null; // { loginAt, refreshTokenExpiresAt }

function trackLogin() {
  const rtExp = creds.refreshTokenExpiresAt;
  if (!rtExp) return;
  if (loginState === null) {
    try { loginState = JSON.parse(fs.readFileSync(LOGIN_STATE_PATH, 'utf-8')); }
    catch { loginState = {}; }
  }
  if (loginState.refreshTokenExpiresAt && rtExp <= loginState.refreshTokenExpiresAt + 86_400_000) return;
  loginState = { loginAt: credsMtime, refreshTokenExpiresAt: rtExp };
  try {
    fs.writeFileSync(LOGIN_STATE_PATH, JSON.stringify(loginState, null, 2));
    log(`claude login detected at ${new Date(credsMtime).toISOString()}`);
  } catch (e) {
    log('save login state failed: ' + e.message);
  }
}

function saveCredentials() {
  // сохраняем обратно в тот же файл, оставляя остальные поля
  const json = creds.raw;
  const o = json.claudeAiOauth || json;
  o.accessToken = creds.accessToken;
  o.refreshToken = creds.refreshToken;
  o.expiresAt = creds.expiresAt;
  if (creds.refreshTokenExpiresAt) o.refreshTokenExpiresAt = creds.refreshTokenExpiresAt;
  fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(json, null, 2));
  credsMtime = fs.statSync(CREDENTIALS_PATH).mtimeMs;
}

function maybeReloadFromDisk() {
  try {
    const m = fs.statSync(CREDENTIALS_PATH).mtimeMs;
    if (m > credsMtime) {
      log('credentials file changed on disk — reloading');
      loadCredentials();
      // свежий токен положил кто-то другой (хостовый claude) — это тоже успех
      if (creds.expiresAt > Date.now() + 10 * 60_000) markRefreshOk();
    }
  } catch (e) {
    log('stat creds failed: ' + e.message);
  }
}

let refreshing = null;

// Состояние автообновления для виджета «Токен Claude» в панели (/_shim/health).
// failingSince — первая неудача после последнего успеха; сбрасывается успехом
// refresh'а или появлением на диске свежего токена (обновил хостовый claude).
const refreshState = {
  startedAt: Date.now(),
  lastOkAt: null,
  lastAttemptAt: null,
  lastError: null,
  lastErrorAt: null,
  failingSince: null,
  failures: 0,
};

function markRefreshOk() {
  refreshState.lastOkAt = Date.now();
  refreshState.failingSince = null;
  refreshState.failures = 0;
}

function markRefreshFail(e) {
  const now = Date.now();
  refreshState.lastError = e.message;
  refreshState.lastErrorAt = now;
  if (!refreshState.failingSince) refreshState.failingSince = now;
  refreshState.failures++;
}

// ok — токен жив и последний refresh не падал; warn — refresh падает, но токен
// ещё действует; expired — токен истёк (запросы учеников получат 401/502).
function tokenStatus() {
  if (!creds?.expiresAt || creds.expiresAt <= Date.now()) return 'expired';
  return refreshState.failingSince ? 'warn' : 'ok';
}

async function refreshIfNeeded() {
  maybeReloadFromDisk();
  const skewMs = 10 * 60_000; // обновляем за 10 мин до истечения
  if (creds.expiresAt && creds.expiresAt - Date.now() > skewMs) return;
  if (refreshing) return refreshing;

  refreshing = (async () => {
    log('refreshing OAuth token…');
    refreshState.lastAttemptAt = Date.now();
    const dispatcher = outboundDispatcher;
    const resp = await undiciFetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: creds.refreshToken,
        client_id: OAUTH_CLIENT_ID,
      }),
      dispatcher,
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`refresh failed: ${resp.status} ${text.slice(0, 200)}`);
    }
    const data = await resp.json();
    creds.accessToken = data.access_token;
    if (data.refresh_token) creds.refreshToken = data.refresh_token;
    creds.expiresAt = Date.now() + (data.expires_in * 1000);
    // если сервер сообщает срок RT — берём его; иначе остаётся срок от логина
    if (data.refresh_token_expires_in) {
      creds.refreshTokenExpiresAt = Date.now() + (data.refresh_token_expires_in * 1000);
    }
    log(`refresh response fields: ${Object.keys(data).join(',')}`);
    saveCredentials();
    markRefreshOk();
    log(`refresh ok; new expiresAt=${new Date(creds.expiresAt).toISOString()}`);
  })().catch(e => { markRefreshFail(e); throw e; })
    .finally(() => { refreshing = null; });

  return refreshing;
}

// ---------- proxy логика ----------

const upstreamDispatcher = outboundDispatcher;

const STRIP_REQ_HEADERS = new Set([
  'host', 'connection', 'authorization', 'x-api-key',
  'content-length', 'accept-encoding', // undici сам выставит
]);

const STRIP_RESP_HEADERS = new Set([
  'connection', 'transfer-encoding', 'content-encoding',
]);

// Запрос подлежит аудиту, если это обращение к Messages API (сам диалог).
// count_tokens и прочую служебку не пишем.
function isLoggable(req) {
  return req.method === 'POST'
    && req.url.startsWith('/v1/messages')
    && !req.url.includes('count_tokens');
}

// Лимит на буферизацию тела запроса для аудита (защита от OOM на аномалии).
const REQ_BUFFER_CAP = 64 * 1024 * 1024;

async function forward(req, res, ip) {
  const url = `https://${UPSTREAM_HOST}${req.url}`;

  // собираем заголовки
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const low = k.toLowerCase();
    if (STRIP_REQ_HEADERS.has(low)) continue;
    headers[low] = Array.isArray(v) ? v.join(',') : v;
  }
  headers['authorization'] = `Bearer ${creds.accessToken}`;
  // claude-cli OAuth требует этот beta-header; некоторые клиенты его уже шлют —
  // тогда оставляем что прислали. Если нет — выставляем дефолт.
  if (!headers['anthropic-beta']) {
    headers['anthropic-beta'] = 'oauth-2025-04-20';
  }
  headers['host'] = UPSTREAM_HOST;

  const hasBody = !['GET', 'HEAD'].includes(req.method);
  const loggable = hasBody && isLoggable(req);

  // Для аудируемых запросов: определяем пользователя заранее и проверяем лимит.
  let shimUser = null;
  if (loggable) {
    shimUser = await transcript.resolveUser(ip);
    if (shimUser) {
      const over = checkLimit(shimUser);
      if (over) {
        const label = over.period === 'day' ? 'сегодня' : 'всего';
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: {
            type: 'rate_limit_error',
            message: `Лимит расходов исчерпан (${label}: $${over.spent.toFixed(4)} из $${over.limitUsd})`,
          },
        }));
        log(`limit exceeded ${shimUser}: $${over.spent.toFixed(4)}/$${over.limitUsd} (${over.period})`);
        return;
      }
    }
  }

  // тело: для аудируемых запросов буферизуем целиком (нужно распарсить + всё
  // равно это завершённый JSON), иначе стримим как раньше. undici принимает и
  // Buffer, и async-generator.
  let body;
  let reqBuf = null;
  if (hasBody && loggable) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size <= REQ_BUFFER_CAP) chunks.push(chunk);
    }
    reqBuf = size <= REQ_BUFFER_CAP ? Buffer.concat(chunks) : null;
    body = reqBuf || Buffer.alloc(0);
  } else if (hasBody) {
    body = (async function*() {
      for await (const chunk of req) yield chunk;
    })();
  }

  let upstream;
  try {
    upstream = await undiciFetch(url, {
      method: req.method,
      headers,
      body,
      duplex: 'half',
      dispatcher: upstreamDispatcher,
    });
  } catch (e) {
    log(`upstream error: ${e.message}`);
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'shim_upstream_error', message: e.message }));
    return;
  }

  const outHeaders = {};
  upstream.headers.forEach((v, k) => {
    if (!STRIP_RESP_HEADERS.has(k.toLowerCase())) outHeaders[k] = v;
  });
  res.writeHead(upstream.status, outHeaders);

  // Аудит: накапливаем ответ по мере проксирования (без задержки клиенту).
  const acc = loggable ? new transcript.ResponseAccumulator() : null;

  if (upstream.body) {
    for await (const chunk of upstream.body) {
      if (acc) { try { acc.push(chunk); } catch {} }
      if (!res.write(chunk)) {
        await new Promise(r => res.once('drain', r));
      }
    }
  }
  res.end();

  // Запись транскрипта и учёт расходов — после ответа, чтобы не влиять на латентность.
  if (loggable) {
    try {
      const user = shimUser || await transcript.resolveUser(ip);
      const reqInfo = reqBuf
        ? transcript.parseRequest(reqBuf)
        : { model: null, numMessages: 0, userText: '(request too large to log)', isToolContinuation: false };
      const out = acc.finalize();
      const effectiveModel = out.model || reqInfo.model;
      if (user) recordUsage(user, effectiveModel, out.usage.input, out.usage.output);
      transcript.write({
        ts: new Date().toISOString(),
        user: user || `unknown-${(ip || 'noip').replace(/[^a-zA-Z0-9]/g, '-')}`,
        ip,
        status: upstream.status,
        model: effectiveModel,
        numMessages: reqInfo.numMessages,
        userText: reqInfo.userText,
        isToolContinuation: reqInfo.isToolContinuation,
        assistantText: out.text,
        toolCalls: out.tools,
        stopReason: out.stopReason,
        usage: out.usage,
      });
    } catch (e) {
      log(`transcript record failed: ${e.message}`);
    }
  }
}

// ---------- сервер ----------

function log(msg) {
  console.log(`[shim ${new Date().toISOString()}] ${msg}`);
}

function clientIp(req) {
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

// ---------- лимиты подписки (виджет панели) ----------
//
// GET /_shim/usage — проценты лимитов подписки Claude (сессия 5ч, неделя) из
// того же эндпоинта, что показывает расширение VS Code в «Account & Usage».
// Ходит шим, т.к. только он владеет OAuth-токеном и его refresh'ем — панель
// токен не видит. Доступ только с loopback (панель на хосте), не из vibe-net.
// Кэш 60с: панель опрашивает раз в минуту на вкладку, апстрим не дёргаем зря.

const USAGE_URL = `https://${UPSTREAM_HOST}/api/oauth/usage`;
const USAGE_TTL_MS = 60_000;
let usageCache = null; // { at, data }
let usageInflight = null;

function pickUsage(raw) {
  const win = (key, label) => raw[key] && typeof raw[key].utilization === 'number'
    ? { key, label, percent: raw[key].utilization, resetsAt: raw[key].resets_at || null }
    : null;
  const limits = [
    win('five_hour', 'Сессия (5 ч)'),
    win('seven_day', 'Неделя — все модели'),
    win('seven_day_sonnet', 'Неделя — Sonnet'),
    win('seven_day_opus', 'Неделя — Opus'),
  ].filter(Boolean);
  const ex = raw.extra_usage;
  return {
    subscriptionType: creds?.raw?.claudeAiOauth?.subscriptionType || null,
    limits,
    extraUsage: ex && ex.is_enabled
      ? { utilization: ex.utilization, usedCredits: ex.used_credits, monthlyLimit: ex.monthly_limit, currency: ex.currency }
      : null,
  };
}

async function fetchUsage() {
  if (usageCache && Date.now() - usageCache.at < USAGE_TTL_MS) return usageCache;
  if (usageInflight) return usageInflight;
  usageInflight = (async () => {
    try { await refreshIfNeeded(); } catch (e) { log(`usage: refresh failed: ${e.message}`); }
    const resp = await undiciFetch(USAGE_URL, {
      headers: {
        authorization: `Bearer ${creds.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        accept: 'application/json',
      },
      dispatcher: upstreamDispatcher,
    });
    if (!resp.ok) throw new Error(`upstream ${resp.status}`);
    usageCache = { at: Date.now(), data: pickUsage(await resp.json()) };
    return usageCache;
  })().finally(() => { usageInflight = null; });
  return usageInflight;
}

async function handleUsage(res) {
  try {
    const c = await fetchUsage();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...c.data, fetchedAt: new Date(c.at).toISOString() }));
  } catch (e) {
    log(`usage fetch failed: ${e.message}`);
    // апстрим лёг/429 — лучше отдать последнее известное, чем пустоту
    if (usageCache) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...usageCache.data, fetchedAt: new Date(usageCache.at).toISOString(), stale: true }));
      return;
    }
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'usage_unavailable', message: e.message }));
  }
}

async function handle(req, res) {
  const ip = clientIp(req);

  // health
  if (req.url === '/_shim/health') {
    const status = tokenStatus();
    const body = {
      ok: status !== 'expired',
      status,
      expiresAt: creds?.expiresAt || null,
      now: Date.now(),
      validForMs: creds ? (creds.expiresAt - Date.now()) : null,
      // срок refresh-токена: после него автообновление невозможно, нужен `claude login`
      refreshTokenExpiresAt: creds?.refreshTokenExpiresAt || null,
      refreshTokenValidForMs: creds?.refreshTokenExpiresAt ? (creds.refreshTokenExpiresAt - Date.now()) : null,
      loginAt: loginState?.loginAt || null, // последний `claude login` (mtime кредов)
    };
    // детали refresh (текст ошибки) — только хосту/панели, не контейнерам
    if (/^127\./.test(ip)) body.refresh = refreshState;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }

  if (req.url === '/_shim/usage') {
    if (!/^127\./.test(ip)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'shim_forbidden_source', ip }));
      return;
    }
    return handleUsage(res);
  }

  if (!isAllowed(ip)) {
    log(`denied ${ip} ${req.method} ${req.url}`);
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'shim_forbidden_source', ip }));
    return;
  }

  try {
    await refreshIfNeeded();
  } catch (e) {
    log(`refresh failed: ${e.message}`);
    // RT мог быть уже ротирован хостовым claude (общий файл) — перечитаем
    // с диска принудительно: там может лежать свежий токен.
    try {
      loadCredentials();
    } catch (e2) {
      log(`reload after refresh failure failed: ${e2.message}`);
    }
    // продолжим с тем, что есть — токен на диске может быть ещё валиден
  }

  const t0 = Date.now();
  await forward(req, res, ip);
  log(`${ip} ${req.method} ${req.url} → ${res.statusCode} ${Date.now() - t0}ms`);
}

loadCredentials();
// после рестарта истории нет — берём время последней записи файла кредов
// (его переписывает каждый успешный refresh, наш или хостового claude)
if (creds.expiresAt > Date.now()) refreshState.lastOkAt = Math.round(credsMtime);

const server = http.createServer((req, res) => {
  handle(req, res).catch(err => {
    log(`unhandled: ${err.stack || err.message}`);
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
    }
    try { res.end(JSON.stringify({ error: 'shim_internal', message: err.message })); }
    catch {}
  });
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  log(`listening on ${LISTEN_HOST}:${LISTEN_PORT}`);
  log(`upstream: https://${UPSTREAM_HOST}`);
  log(`proxy: ${HTTPS_PROXY.replace(/\/\/[^@/]*@/, '//***@')}`);
  log(`allowed cidrs: ${ALLOWED_CIDRS.join(', ') || '(any)'}`);
});

// прогрев — попробуем обновить заранее
refreshIfNeeded().catch(e => log(`startup refresh: ${e.message}`));

// периодическая проверка OAuth-токена каждые 5 минут
setInterval(() => {
  refreshIfNeeded().catch(e => log(`scheduled refresh: ${e.message}`));
}, 5 * 60_000).unref();

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    log(`got ${sig}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  });
}
