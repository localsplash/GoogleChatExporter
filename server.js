// Google Chat Export: a small web app for reading your own Google Chat messages.
// No dependencies. Needs Node 22 or newer. Settings come from .env (see .env.example).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function stop(message) {
  console.error(message);
  process.exit(1);
}

/* ---------- settings ---------- */
try {
  process.loadEnvFile(path.join(__dirname, '.env')); // real environment variables win over the file
} catch (e) {
  if (e.code !== 'ENOENT') stop('Could not read .env: ' + e.message);
}
const env = name => (process.env[name] || '').trim();

let base;
try {
  base = new URL(env('BASE_URL') || `http://localhost:${env('PORT') || 8765}`);
} catch {
  stop('BASE_URL is not a valid address. Example: https://chat.example.com');
}
const LOCAL = base.hostname === 'localhost';
const SECURE = base.protocol === 'https:';
if (base.pathname !== '/' || base.search || base.hash || base.username) stop('BASE_URL must be only the address, with no path. Example: https://chat.example.com');
if (!SECURE && !(LOCAL && base.protocol === 'http:')) stop('BASE_URL must start with https:// unless it is http://localhost.');

const ORIGIN = base.origin;
const REDIRECT = `${ORIGIN}/oauth/callback`;
const PORT = Number(env('PORT') || (LOCAL && base.port) || 8765);
const HOST = env('HOST') || '127.0.0.1';
const CLIENT_ID = env('GOOGLE_CLIENT_ID');
const CLIENT_SECRET = env('GOOGLE_CLIENT_SECRET');
const configured = !!(CLIENT_ID && CLIENT_SECRET);
const ALLOWED_DOMAINS = env('ALLOWED_DOMAINS').toLowerCase().split(',').map(d => d.trim().replace(/^@/, '')).filter(Boolean);
if (!LOCAL && !ALLOWED_DOMAINS.length) stop('Set ALLOWED_DOMAINS (for example: example.com) before hosting this app, so that only your organization can sign in.');

// Overridable only so the app can be tested against a fake Google.
const AUTH_URL = env('TEST_AUTH_URL') || 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = env('TEST_TOKEN_URL') || 'https://oauth2.googleapis.com/token';
const REVOKE_URL = env('TEST_REVOKE_URL') || 'https://oauth2.googleapis.com/revoke';
const CHAT_URL = env('TEST_CHAT_URL') || 'https://chat.googleapis.com/v1';

// Read-only permissions.
const CHAT_SCOPES = ['spaces', 'messages', 'memberships']
  .map(s => `https://www.googleapis.com/auth/chat.${s}.readonly`);

/* ---------- sessions ---------- */
const SESSION_HOURS = 12;
const sessions = new Map(); // tokens stay in memory and vanish when the app stops
const rand = () => crypto.randomBytes(32).toString('base64url');
const sleep = ms => new Promise(r => setTimeout(r, ms));
setInterval(() => {
  for (const [id, s] of sessions) if (Date.now() > s.endsAt) sessions.delete(id);
}, 600000).unref();

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* ---------- Google ---------- */
async function tokenRequest(params) {
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...params }),
    signal: AbortSignal.timeout(30000),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(401, body.error_description || body.error || `Sign-in failed (${r.status})`);
  return body;
}
const revoke = token => fetch(REVOKE_URL, {
  method: 'POST', body: new URLSearchParams({ token }), signal: AbortSignal.timeout(10000),
}).catch(() => {}); // best effort

async function accessToken(s) {
  if (Date.now() < s.expires) return s.access;
  if (!s.refresh) throw new HttpError(401, 'Your sign-in expired. Please sign in again.');
  s.refreshing ||= tokenRequest({ grant_type: 'refresh_token', refresh_token: s.refresh })
    .then(t => { s.access = t.access_token; s.expires = Date.now() + (t.expires_in - 60) * 1000; })
    .finally(() => { s.refreshing = null; });
  await s.refreshing;
  return s.access;
}

async function chat(s, resource, params, body) {
  const url = `${CHAT_URL}/${resource}?${new URLSearchParams(params)}`;
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, {
      headers: { Authorization: `Bearer ${await accessToken(s)}`, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60000),
    });
    if (r.ok) return r.json();
    if ((r.status === 429 || r.status >= 500) && attempt < 5) {
      await sleep(1000 * 2 ** attempt + Math.random() * 500);
      continue;
    }
    const failure = await r.json().catch(() => ({}));
    throw new HttpError(r.status, failure.error?.message || `Google returned ${r.status}`);
  }
}

// Only Google Workspace accounts carry "hd", so a personal account that uses a work address is refused.
function domainAllowed(claims) {
  if (!ALLOWED_DOMAINS.length) return true;
  const domain = String(claims.email || '').toLowerCase().split('@')[1];
  return !!claims.hd && claims.email_verified === true && ALLOWED_DOMAINS.includes(domain);
}

/* ---------- API for the page ---------- */
function spaceName(name) {
  if (typeof name !== 'string' || !/^spaces\/[\w-]+$/.test(name)) throw new HttpError(400, 'Invalid space');
  return name;
}
const spaceParam = q => spaceName(q.get('space'));
function timeParam(q, key) {
  const d = new Date(q.get(key) || '');
  if (isNaN(d)) throw new HttpError(400, `Invalid "${key}" date`);
  return d;
}

const api = {
  '/api/spaces': async s => {
    const spaces = [];
    let pageToken = '';
    do {
      const r = await chat(s, 'spaces', { pageSize: 1000, ...(pageToken && { pageToken }) });
      spaces.push(...(r.spaces || []));
      pageToken = r.nextPageToken;
    } while (pageToken);
    return { spaces };
  },
  '/api/members': (s, q) => chat(s, `${spaceParam(q)}/members`, { pageSize: 20 }),
  '/api/messages': (s, q) => {
    // Google documents only > and <, so step back 1 ms to include the start itself.
    const from = new Date(timeParam(q, 'from').getTime() - 1).toISOString();
    const to = timeParam(q, 'to').toISOString();
    const params = {
      pageSize: 1000,
      orderBy: 'createTime ASC',
      markupSyntax: 'MARKUP_SYNTAX_CHAT', // newer projects default to Markdown, which the page doesn't read
      filter: `createTime > "${from}" AND createTime < "${to}"`,
    };
    if (q.get('deleted') === '1') params.showDeleted = 'true';
    if (q.get('pageToken')) params.pageToken = q.get('pageToken');
    return chat(s, `${spaceParam(q)}/messages`, params);
  },
  // One whole thread, whatever its dates.
  '/api/thread': (s, q) => {
    const thread = q.get('thread') || '';
    if (!/^spaces\/[\w-]+\/threads\/[\w-]+$/.test(thread)) throw new HttpError(400, 'Invalid thread');
    const params = {
      pageSize: 1000,
      orderBy: 'createTime ASC',
      markupSyntax: 'MARKUP_SYNTAX_CHAT',
      filter: `thread.name = ${thread}`,
    };
    if (q.get('deleted') === '1') params.showDeleted = 'true';
    if (q.get('pageToken')) params.pageToken = q.get('pageToken');
    return chat(s, `${thread.split('/threads/')[0]}/messages`, params);
  },
};

const MAX_FILTER = 1000; // Google's limit
// Google does the searching, so only matches reach the browser. Newest first.
async function search(s, input) {
  const q = new URLSearchParams({ from: input.from || '', to: input.to || '' });
  const from = timeParam(q, 'from').toISOString(), to = timeParam(q, 'to').toISOString();
  // Quote every word, so that nothing typed is read as filter syntax. "Quoted phrases" stay together.
  const terms = [...String(input.text || '').replace(/[\u201c\u201d]/g, '"').replace(/\\/g, ' ').matchAll(/"([^"]+)"|[^\s"]+/g)]
    .map(m => (m[1] ?? m[0]).trim()).filter(Boolean);
  if (!terms.length) throw new HttpError(400, 'Type something to search for.');
  if (!Array.isArray(input.spaces || [])) throw new HttpError(400, 'Invalid space');
  const only = new Set((input.spaces || []).map(spaceName));

  let filter = [...terms.map(t => `"${t}"`), `create_time >= "${from}"`, `create_time < "${to}"`].join(' AND ');
  if (filter.length > MAX_FILTER) throw new HttpError(400, 'That search is too long. Use fewer words.');
  // When the chosen conversations don't fit in the filter, search everywhere and drop the others below.
  const within = only.size ? ` AND (${[...only].map(n => `space.name = "${n}"`).join(' OR ')})` : '';
  if (filter.length + within.length <= MAX_FILTER) filter += within;

  const r = await chat(s, 'spaces/-/messages:search', {}, {
    filter, pageSize: 100, markupSyntax: 'MARKUP_SYNTAX_CHAT', ...(input.pageToken && { pageToken: String(input.pageToken) }),
  });
  const messages = (r.results || []).map(x => x.message).filter(m => m && (!only.size || only.has(m.name.split('/messages/')[0])));
  return { messages, nextPageToken: r.nextPageToken };
}

async function readJson(req) {
  let size = 0;
  const parts = [];
  for await (const part of req) {
    size += part.length;
    if (size > 500000) throw new HttpError(413, 'Request too large');
    parts.push(part);
  }
  try {
    const body = JSON.parse(Buffer.concat(parts));
    if (body && typeof body === 'object') return body;
  } catch { /* reported below */ }
  throw new HttpError(400, 'Bad request');
}

/* ---------- web server ---------- */
const page = (file, type) => ({ body: fs.readFileSync(path.join(__dirname, 'public', file)), type: `${type}; charset=utf-8` });
const files = {
  '/': page('index.html', 'text/html'),
  '/app.js': page('app.js', 'text/javascript'),
  '/style.css': page('style.css', 'text/css'),
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    ...(SECURE && { 'Strict-Transport-Security': 'max-age=31536000' }),
    ...headers,
  });
  res.end(body);
}
const json = (res, status, data) => send(res, status, JSON.stringify(data), { 'Content-Type': 'application/json' });
const redirect = (res, to, headers) => send(res, 302, '', { Location: to, ...headers });

// The __Host- prefix makes browsers refuse these cookies from other subdomains or over plain HTTP.
const SID = `${SECURE ? '__Host-' : ''}chat_export_sid`;
const LOGIN = `${SECURE ? '__Host-' : ''}chat_export_login`;
const cookie = (name, value, age) => `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${SECURE ? '; Secure' : ''}`;

async function handle(req, res) {
  if (req.url === '/healthz') return send(res, 200, 'ok');
  // Refuse other host names so websites you visit can't reach this app.
  if (req.headers.host !== base.host) {
    if (LOCAL && req.headers.host === `127.0.0.1:${PORT}`) return redirect(res, ORIGIN);
    return send(res, 403, 'Forbidden: this address does not match BASE_URL.');
  }
  if (!URL.canParse(req.url, ORIGIN)) return send(res, 400, 'Bad request');
  const url = new URL(req.url, ORIGIN);
  const p = url.pathname;
  const cookies = Object.fromEntries((req.headers.cookie || '').split(/; */).map(c => c.split('=')));
  const sid = cookies[SID];
  let session = sessions.get(sid);
  if (session && Date.now() > session.endsAt) { sessions.delete(sid); session = undefined; }

  if (req.method === 'POST' && p === '/api/logout') {
    if (req.headers.origin !== ORIGIN) return send(res, 403, 'Forbidden');
    sessions.delete(sid);
    if (session) await revoke(session.refresh || session.access);
    return send(res, 204, '', { 'Set-Cookie': cookie(SID, '', 0) });
  }
  // POST, so that search words stay out of addresses and proxy logs.
  if (req.method === 'POST' && p === '/api/search') {
    if (req.headers.origin !== ORIGIN) return send(res, 403, 'Forbidden');
    if (!session) return json(res, 401, { error: 'Please sign in.' });
    return json(res, 200, await search(session, await readJson(req)));
  }
  if (req.method !== 'GET') return send(res, 405, 'Method not allowed');

  if (files[p]) return send(res, 200, files[p].body, { 'Content-Type': files[p].type });
  if (p === '/api/me') {
    return json(res, 200, { configured, redirect: REDIRECT, signedIn: !!session, email: session?.email, userId: session?.userId });
  }

  if (p === '/login') {
    if (!configured) return redirect(res, '/');
    const state = rand(), verifier = rand();
    const q = new URLSearchParams({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: ['openid', 'email', ...CHAT_SCOPES].join(' '),
      access_type: 'offline',
      prompt: 'select_account consent',
      state,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    return redirect(res, `${AUTH_URL}?${q}`, { 'Set-Cookie': cookie(LOGIN, `${state}.${verifier}`, 600) });
  }

  if (p === '/oauth/callback') {
    const done = (to, ...more) => redirect(res, to, { 'Set-Cookie': [cookie(LOGIN, '', 0), ...more] });
    const fail = m => done(`/?error=${encodeURIComponent(m)}`);
    const [state, verifier] = (cookies[LOGIN] || '').split('.');
    if (!state || !verifier || url.searchParams.get('state') !== state) return fail('That sign-in link expired. Please try again.');
    if (url.searchParams.get('error')) return fail(`Google sign-in was not completed (${url.searchParams.get('error')}).`);
    try {
      const t = await tokenRequest({
        grant_type: 'authorization_code',
        code: url.searchParams.get('code') || '',
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      });
      // Received straight from Google over HTTPS, so reading the claims is enough.
      const claims = t.id_token ? JSON.parse(Buffer.from(t.id_token.split('.')[1], 'base64url')) : {};
      if (!domainAllowed(claims)) {
        await revoke(t.refresh_token || t.access_token);
        return fail('That Google account is not allowed to use this app. Sign in with your work account.');
      }
      const granted = (t.scope || '').split(' ');
      if (!CHAT_SCOPES.every(x => granted.includes(x))) {
        return fail('Some permissions were left unticked. Sign in again and allow all of them.');
      }
      const id = rand();
      sessions.delete(sid);
      sessions.set(id, {
        access: t.access_token, refresh: t.refresh_token,
        expires: Date.now() + (t.expires_in - 60) * 1000,
        endsAt: Date.now() + SESSION_HOURS * 3600000,
        email: claims.email, userId: claims.sub && `users/${claims.sub}`,
      });
      return done('/', cookie(SID, id, SESSION_HOURS * 3600));
    } catch (e) {
      if (!e.status) console.error(e);
      return fail(e.status ? e.message : 'Could not reach Google. Please try again.');
    }
  }

  if (api[p]) {
    if (!session) return json(res, 401, { error: 'Please sign in.' });
    return json(res, 200, await api[p](session, url.searchParams));
  }
  send(res, 404, 'Not found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    if (!e.status) console.error(e);
    if (!res.headersSent) json(res, e.status || 502, { error: e.status ? e.message : 'Could not reach Google. Please try again.' });
    else res.end();
  });
});
server.on('error', e => stop(e.code === 'EADDRINUSE'
  ? `Port ${PORT} is already in use. Close the other copy, or change PORT in .env.` : e.message));
server.listen(PORT, HOST, () => {
  console.log(`Google Chat Export is running. Open ${ORIGIN}`);
  console.log(`Authorized redirect URI for your Google client: ${REDIRECT}`);
  if (!configured) console.log('Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to .env, then restart.');
});
