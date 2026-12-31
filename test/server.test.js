// Runs the real server against a simulated Google. No credentials or network access needed.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SERVER = path.join(__dirname, '..', 'server.js');
const SCOPES = ['spaces', 'messages', 'memberships'].map(s => `https://www.googleapis.com/auth/chat.${s}.readonly`).join(' ');
const WORKER = { sub: '1', email: 'alex@example.com', email_verified: true, hd: 'example.com' };
let google, googleUrl, claims, scope, revoked, lastToken, lastMessages, lastSearch;
const running = [];

before(async () => {
  google = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; }).on('end', () => {
      const url = new URL(req.url, 'http://google');
      const reply = o => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (url.pathname === '/token') {
        lastToken = new URLSearchParams(body);
        const idToken = `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.x`;
        return reply({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, scope, id_token: idToken });
      }
      if (url.pathname === '/revoke') { revoked.push(new URLSearchParams(body).get('token')); return reply({}); }
      if (url.pathname === '/v1/spaces') return reply({ spaces: [{ name: 'spaces/A', displayName: 'Team' }] });
      if (url.pathname === '/v1/spaces/A/messages') { lastMessages = url.searchParams; return reply({ messages: [] }); }
      if (url.pathname === '/v1/spaces/-/messages:search' && req.method === 'POST') {
        lastSearch = JSON.parse(body);
        return reply({
          results: ['A', 'B'].map(s => ({ message: { name: `spaces/${s}/messages/1`, text: 'budget' } })), nextPageToken: 'next',
        });
      }
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise(r => google.listen(0, '127.0.0.1', r));
  googleUrl = `http://127.0.0.1:${google.address().port}`;
});
after(() => { running.forEach(p => p.kill()); google.close(); });

const freePort = () => new Promise(r => {
  const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); });
});
function launch(settings) {
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, HOST: '', BASE_URL: '', ALLOWED_DOMAINS: '',
      GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'top-secret',
      TEST_AUTH_URL: `${googleUrl}/auth`, TEST_TOKEN_URL: `${googleUrl}/token`,
      TEST_REVOKE_URL: `${googleUrl}/revoke`, TEST_CHAT_URL: `${googleUrl}/v1`, ...settings,
    },
  });
  running.push(child);
  return child;
}
async function start(settings = {}) {
  claims = WORKER; scope = SCOPES; revoked = [];
  const port = await freePort();
  const child = launch({ PORT: String(port), ...settings });
  await new Promise((ok, bad) => {
    child.stdout.on('data', d => String(d).includes('running') && ok());
    child.stderr.on('data', d => bad(new Error(String(d))));
  });
  const base = settings.BASE_URL || `http://localhost:${port}`;
  const jar = {};
  const call = (url, { method = 'GET', headers = {}, body: sent } = {}) => new Promise((ok, bad) => {
    const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    http.request({ host: '127.0.0.1', port, path: url, method, headers: { Host: new URL(base).host, cookie, ...headers } }, res => {
      let body = '';
      res.on('data', d => { body += d; }).on('end', () => {
        for (const c of res.headers['set-cookie'] || []) {
          const [, k, v] = c.match(/^([^=]+)=([^;]*)/);
          if (v) jar[k] = v; else delete jar[k];
        }
        ok({ status: res.statusCode, headers: res.headers, body });
      });
    }).on('error', bad).end(sent);
  });
  const signIn = async () => {
    const state = new URL((await call('/login')).headers.location).searchParams.get('state');
    return call(`/oauth/callback?code=c&state=${state}`);
  };
  return { base, call, jar, signIn };
}
const refusesToStart = async (settings, message) => {
  const child = launch({ PORT: String(await freePort()), ...settings });
  let err = '';
  child.stderr.on('data', d => { err += d; });
  const code = await new Promise(r => child.on('close', r));
  assert.equal(code, 1);
  assert.match(err, message);
};

test('local: signs in, reads messages, signs out and revokes access', async () => {
  const app = await start();
  assert.equal((await app.call('/api/spaces')).status, 401);
  assert.equal((await app.signIn()).headers.location, '/');
  assert.equal(lastToken.get('redirect_uri'), `${app.base}/oauth/callback`);
  assert.ok(lastToken.get('code_verifier').length >= 43);
  const me = (await app.call('/api/me')).body;
  assert.equal(JSON.parse(me).email, 'alex@example.com');
  assert.doesNotMatch(me, /top-secret|access"|refresh/);
  assert.equal(JSON.parse((await app.call('/api/spaces')).body).spaces.length, 1);
  assert.equal((await app.call('/api/messages?space=spaces/A&from=2026-01-01&to=2026-01-02')).status, 200);
  assert.equal(lastMessages.get('markupSyntax'), 'MARKUP_SYNTAX_CHAT');
  assert.equal((await app.call('/api/messages?space=../x&from=2026-01-01&to=2026-01-02')).status, 400);

  assert.equal((await app.call('/api/logout', { method: 'POST', headers: { Origin: 'https://evil.example' } })).status, 403);
  const sid = { ...app.jar };
  assert.equal((await app.call('/api/logout', { method: 'POST', headers: { Origin: app.base } })).status, 204);
  assert.deepEqual(revoked, ['refresh']);
  Object.assign(app.jar, sid);
  assert.equal((await app.call('/api/spaces')).status, 401, 'an old cookie must not work after signing out');
});

test('search: Google filters, and only matches are returned', async () => {
  const app = await start();
  const search = (input, Origin = app.base) => app.call('/api/search', {
    method: 'POST', headers: { Origin }, body: JSON.stringify({ from: '2026-01-01', to: '2026-01-02', ...input }),
  });
  assert.equal((await search({ text: 'budget' })).status, 401);
  await app.signIn();
  assert.equal((await search({ text: 'budget' }, 'https://evil.example')).status, 403);

  const dates = 'create_time >= "2026-01-01T00:00:00.000Z" AND create_time < "2026-01-02T00:00:00.000Z"';
  const r = JSON.parse((await search({ text: 'budget "next year" OR', pageToken: 'p' })).body);
  assert.equal(lastSearch.filter, `"budget" AND "next year" AND "OR" AND ${dates}`);
  assert.equal(lastSearch.pageToken, 'p');
  assert.equal(r.messages.length, 2);
  assert.equal(r.nextPageToken, 'next');

  await search({ text: 'budget', spaces: ['spaces/A', 'spaces/B'] });
  assert.equal(lastSearch.filter, `"budget" AND ${dates} AND (space.name = "spaces/A" OR space.name = "spaces/B")`);

  // Too many conversations for one filter: the server drops the ones that were not chosen.
  const many = ['spaces/A', ...Array.from({ length: 60 }, (_, i) => `spaces/other${i}`)];
  const some = JSON.parse((await search({ text: 'budget', spaces: many })).body);
  assert.equal(lastSearch.filter, `"budget" AND ${dates}`);
  assert.deepEqual(some.messages.map(m => m.name), ['spaces/A/messages/1']);

  for (const bad of [{ text: ' "" ' }, { text: 'x', spaces: ['spaces/A" OR'] }, { text: 'x', spaces: 'spaces/A' }, { text: 'x', from: 'no' }, { text: 'x'.repeat(1000) }]) {
    assert.equal((await search(bad)).status, 400);
  }
});

test('thread: asks Google for one whole thread', async () => {
  const app = await start();
  const url = '/api/thread?thread=spaces/A/threads/T-1';
  assert.equal((await app.call(url)).status, 401);
  await app.signIn();
  assert.equal((await app.call(`${url}&pageToken=p&deleted=1`)).status, 200);
  assert.equal(lastMessages.get('filter'), 'thread.name = spaces/A/threads/T-1');
  assert.equal(lastMessages.get('markupSyntax'), 'MARKUP_SYNTAX_CHAT');
  assert.equal(lastMessages.get('pageToken'), 'p');
  assert.equal(lastMessages.get('showDeleted'), 'true');
  for (const bad of ['', 'spaces/A', 'spaces/A/threads/', 'spaces/A/threads/T%20AND%20x', '../A/threads/T']) {
    assert.equal((await app.call(`/api/thread?thread=${bad}`)).status, 400, bad);
  }
});

test('hosted: uses the domain for the redirect, and secure cookies and headers', async () => {
  const app = await start({ BASE_URL: 'https://chat.example.com', ALLOWED_DOMAINS: 'example.com' });
  const login = await app.call('/login');
  assert.equal(new URL(login.headers.location).searchParams.get('redirect_uri'), 'https://chat.example.com/oauth/callback');
  const signedIn = await app.signIn();
  assert.equal(signedIn.headers.location, '/');
  for (const c of [...login.headers['set-cookie'], ...signedIn.headers['set-cookie']]) {
    assert.match(c, /^__Host-.*HttpOnly; SameSite=Lax; Path=\/;.*; Secure$/);
  }
  const home = await app.call('/');
  assert.match(home.headers['strict-transport-security'], /max-age=\d+/);
  assert.doesNotMatch(home.headers['content-security-policy'], /unsafe/);
  assert.equal((await app.call('/api/spaces')).status, 200);
});

test('refuses unknown host names, but answers health checks', async () => {
  const app = await start({ BASE_URL: 'https://chat.example.com', ALLOWED_DOMAINS: 'example.com' });
  assert.equal((await app.call('/', { headers: { Host: 'evil.example' } })).status, 403);
  assert.equal((await app.call('/healthz', { headers: { Host: '10.0.0.1' } })).body, 'ok');
});

test('only allows the chosen Workspace domains', async () => {
  const app = await start({ ALLOWED_DOMAINS: 'example.com, @Example.org' });
  const refused = [
    { ...WORKER, email: 'sam@other.com', hd: 'other.com' },
    { ...WORKER, email: 'sam@notexample.com', hd: 'notexample.com' },
    { ...WORKER, hd: undefined },
    { ...WORKER, email_verified: false },
    {},
  ];
  for (const c of refused) {
    claims = c;
    assert.match((await app.signIn()).headers.location, /error=.*not%20allowed/);
    assert.equal((await app.call('/api/spaces')).status, 401);
  }
  assert.equal(revoked.length, refused.length);
  claims = { ...WORKER, email: 'Kim@example.org', hd: 'example.org' };
  assert.equal((await app.signIn()).headers.location, '/');
});

test('rejects forged sign-ins and missing permissions', async () => {
  const app = await start();
  assert.match((await app.call('/oauth/callback?code=c&state=undefined')).headers.location, /expired/);
  await app.call('/login');
  assert.match((await app.call('/oauth/callback?code=c&state=forged')).headers.location, /expired/);
  scope = SCOPES.split(' ')[0];
  assert.match((await app.signIn()).headers.location, /unticked/);
  assert.equal((await app.call('/api/spaces')).status, 401);
});

test('never serves files outside the page', async () => {
  const app = await start();
  for (const p of ['/.env', '/server.js', '/../.env', '/%2e%2e/.env', '/public/app.js', '/package.json']) {
    assert.equal((await app.call(p)).status, 404, p);
  }
});

test('refuses to start with unsafe settings', async () => {
  await refusesToStart({ BASE_URL: 'https://chat.example.com' }, /ALLOWED_DOMAINS/);
  await refusesToStart({ BASE_URL: 'http://chat.example.com', ALLOWED_DOMAINS: 'example.com' }, /https/);
  await refusesToStart({ BASE_URL: 'https://chat.example.com/app', ALLOWED_DOMAINS: 'example.com' }, /no path/);
  await refusesToStart({ BASE_URL: 'chat.example.com' }, /BASE_URL/);
});
