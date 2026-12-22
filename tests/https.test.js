const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const express = require('express');
const { HTTPS_PORTS, requirePrivateFile, loadHttpsConfig, httpsOrigins } = require('../backend/httpsConfig');
const { createAccountWeb } = require('../backend/accountWeb');
const { createAccountSessions } = require('../backend/accountSessions');
const { ROLE_LABELS, VIEW_ROLES, allowedViews, apiRoles, hasRole, isTabletEndpoint, pageView } = require('../backend/browserPermissions');
const { createPageRouter } = require('../backend/pages');
const { createHttpsFixture } = require('./helpers/httpsFixture');

let root, configFile, config;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tournament-https-'));
  ({ config, configFile } = createHttpsFixture(root));
});
after(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });

test('HTTPS config loads external CA-signed DNS/IP certificates and stable surface ports', () => {
  const loaded = loadHttpsConfig(configFile);
  assert.equal(loaded.options.minVersion, 'TLSv1.2');
  assert.equal(HTTPS_PORTS.pre, 3443);
  assert.equal(HTTPS_PORTS.monitoring, 3445);
  assert.equal(HTTPS_PORTS.adminProgress, 3447);
  assert.deepEqual(httpsOrigins(loaded, 'pre'), [
    'https://tourn-svr.home.arpa:3443',
    'https://192.168.4.42:3443',
    'https://10.90.111.23:3443'
  ]);
  const legacyConfigFile = path.join(root, 'legacy.json');
  const legacyConfig = { ...config };
  delete legacyConfig.additionalIpAddresses;
  fs.writeFileSync(legacyConfigFile, JSON.stringify(legacyConfig));
  assert.deepEqual(httpsOrigins(loadHttpsConfig(legacyConfigFile), 'pre'), [
    'https://tourn-svr.home.arpa:3443',
    'https://192.168.4.42:3443'
  ]);
  assert.throws(() => loadHttpsConfig(undefined), /HTTPS configuration is required/);
});

test('HTTPS config rejects repository files, missing files, bad SANs, keys, CA and source limit', () => {
  assert.throws(() => requirePrivateFile(path.join(__dirname, '..', 'package.json')), /outside/);
  assert.throws(() => requirePrivateFile('relative.pem'), /absolute/);
  assert.throws(() => loadHttpsConfig(path.join(root, 'missing.json')), /ENOENT/);
  const badFile = path.join(root, 'bad.json');
  for (const [changes, expected] of [
    [{ hostname: 'other.home.arpa' }, /cover/],
    [{ ipAddress: '192.168.4.43' }, /cover/],
    [{ additionalIpAddresses: ['10.90.111.24'] }, /cover/],
    [{ additionalIpAddresses: ['10.90.111.23', '10.90.111.23'] }, /unique IPv4/],
    [{ additionalIpAddresses: ['not-an-ip'] }, /unique IPv4/],
    [{ sourceLimit: { maxAttempts: 0, windowMs: 900000 } }, /rate limit/],
    [{ keyFile: path.join(root, 'ca-key.pem') }, /key values mismatch/],
    [{ caFile: config.certFile }, /signed by/],
    [{ hostname: 'bad"host' }, /DNS/],
    [{ unknown: true }, /unknown/]
  ]) {
    fs.writeFileSync(badFile, JSON.stringify({ ...config, ...changes }));
    assert.throws(() => loadHttpsConfig(badFile), expected);
  }
});

function request(server, { secure = true, pathname = '/', method = 'GET', body,
  host = 'tourn-svr.home.arpa:3443', headers = {}, trust = true, servername = 'tourn-svr.home.arpa' } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = (secure ? https : http).request({
      hostname: '127.0.0.1', port: server.address().port, path: pathname, method,
      ...(secure ? { servername, ...(trust ? { ca: fs.readFileSync(config.caFile) } : {}) } : {}),
      headers: { Host: host, ...(payload === undefined ? {} :
        { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Origin: `https://${host}` }),
      ...headers }
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (data) => { raw += data; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw,
        json: raw && res.headers['content-type']?.includes('application/json') ? JSON.parse(raw) : null }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function setup(t, enabled = true) {
  const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'https-web-'));
  const store = await createAccountSessions({ file: path.join(privateRoot, 'accounts.db') });
  await store.createAccount({ userId: 'admin', password: 'A long administrator test phrase1!', roles: ['administrator'], actor: 'test' });
  const app = express();
  let accountWeb = createAccountWeb({ store, config: enabled ? config : null, surface: 'pre' });
  app.use((req, res, next) => accountWeb(req, res, next));
  app.use(express.json({ limit: '50mb' }));
  app.use((req, res, next) => {
    if (!req.socket.encrypted) res.set('Access-Control-Allow-Origin', '*');
    next();
  });
  app.post('/api/rings/ring-a-1/heartbeat', (req, res) => res.json({ ok: true, value: req.body.value }));
  app.post('/api/events/create', (req, res) => res.json({ ok: true }));
  app.get('/api/rings/monitor', (_req, res) => res.json({ audience: true }));
  app.get('/api/groups', (_req, res) => res.json({ groups: [] }));
  app.get('/api/events/list', (_req, res) => res.json({ events: [] }));
  app.get('/api/rings/config', (_req, res) => res.json({ allowedRings: [] }));
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.get('/download-app', (_req, res) => res.type('application/vnd.android.package-archive').send('test APK'));
  app.use('/api', (_req, res) => res.json({ reachedHandler: true }));
  app.use(createPageRouter(path.resolve(__dirname, '..'), path.resolve(__dirname, '..', 'head-table'), 'pre'));
  const tlsServer = https.createServer(loadHttpsConfig(configFile).options, app).listen(0, '127.0.0.1');
  const httpServer = http.createServer(app).listen(0, '127.0.0.1');
  await Promise.all([tlsServer, httpServer].map((server) => new Promise((resolve) => server.once('listening', resolve))));
  t.after(async () => {
    await Promise.all([tlsServer, httpServer].map((server) => new Promise((resolve) => server.close(resolve))));
    await store.close();
    fs.rmSync(privateRoot, { recursive: true, force: true });
  });
  return { tlsServer, httpServer, store, restartAuthorization: () => {
    accountWeb = createAccountWeb({ store, config: enabled ? config : null, surface: 'pre' });
  } };
}

test('HTTPS requires trusted CA/name and HTTP test requests cannot expose login or tablet operations', async (t) => {
  const { tlsServer, httpServer } = await setup(t);
  for (const pathname of ['/account/users', '/account/settings']) {
    assert.equal((await request(tlsServer, { pathname })).status, 302);
  }
  assert.equal((await request(tlsServer, { pathname: '/account/index.html' })).status, 404);
  const headers = await roleLogin(tlsServer, 'admin');
  for (const pathname of ['/account/users', '/account/settings', '/account/login']) {
    const response = await request(tlsServer, { pathname, headers });
    assert.equal(response.status, 200);
    assert.match(response.raw, /Account Administration/);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['access-control-allow-origin'], undefined);
  }
  assert.equal((await request(tlsServer, { pathname: '/account/users', host: 'evil.example:3443' })).status, 403);
  await assert.rejects(request(tlsServer, { pathname: '/account/users', trust: false }), /certificate|issuer/i);
  await assert.rejects(request(tlsServer, { pathname: '/account/users', servername: 'other.home.arpa' }), /Hostname|IP does not match/i);
  const blocked = await request(httpServer, { secure: false, pathname: '/account/users' });
  assert.equal(blocked.status, 426);
  assert.match(blocked.raw, /https:\/\/tourn-svr.home.arpa:3443/);
  const settings = await request(httpServer, { secure: false, pathname: '/account/settings?embedded=1' });
  assert.equal(settings.status, 426);
  assert.match(settings.raw, /view=user-account-settings/);
  const login = await request(httpServer, { secure: false, pathname: '/api/account/login', method: 'POST',
    body: { userId: 'admin', password: 'A long administrator test phrase1!' } });
  assert.equal(login.status, 403);
  assert.equal(login.headers['set-cookie'], undefined);
  const legacy = await request(httpServer, { secure: false, pathname: '/api/rings/ring-a-1/heartbeat',
    method: 'POST', body: { value: 42 }, headers: { Origin: '', 'User-Agent': 'Dalvik/2.1.0 (Android)' } });
  assert.equal(legacy.status, 426);
  assert.equal(legacy.headers['access-control-allow-origin'], undefined);
  const status = await request(httpServer, { secure: false, pathname: '/api/https-status' });
  assert.equal(status.json.legacyHttpEnabled, false);
  assert.equal(status.json.browserAuthorizationEnforced, true);
  assert.equal(status.json.tournamentAuthorizationEnforced, false);
});

async function roleLogin(server, userId) {
  const response = await request(server, { pathname: '/api/account/login', method: 'POST',
    body: { userId, password: 'A long administrator test phrase1!' } });
  assert.equal(response.status, 200);
  return { Cookie: response.headers['set-cookie'][0].split(';')[0], 'X-CSRF-Token': response.json.csrfToken };
}

test('only update reads are public, with HTTPS and configured same-origin checks still enforced', async (t) => {
  const { tlsServer, httpServer } = await setup(t);
  for (const pathname of ['/api/version', '/download-app']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await request(tlsServer, { pathname, method });
      assert.equal(response.status, 200, `${method} ${pathname}`);
      assert.equal(response.headers['cache-control'], 'no-store');
    }
    assert.equal((await request(httpServer, { secure: false, pathname })).status, 426);
    assert.equal((await request(tlsServer, { pathname, host: 'evil.example:3443' })).status, 403);
    assert.equal((await request(tlsServer, { pathname, headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await request(tlsServer, { pathname, method: 'POST', body: {} })).status, 401);
  }
  for (const pathname of ['/api/rings/config', '/api/groups', '/api/tablet/session']) {
    assert.equal((await request(tlsServer, { pathname })).status, 401, pathname);
  }
});

test('browser page aliases require sign-in and deny disallowed roles; raw repository files cannot bypass authorization', async (t) => {
  const { tlsServer, httpServer, store } = await setup(t);
  await store.createAccount({ userId: 'viewer', password: 'A long administrator test phrase1!', roles: ['viewer'], actor: 'test' });
  const paths = ['/tournament-management/', '/tournament-management/index.html', '/head-table/',
    '/head-table/index.html', '/head-table.html', '/dashboard/', '/control-board',
    '/event-progress/', '/administration-progress.html', '/audience-monitor/', '/audience-monitor/index.html',
    '/ring-assignment/', '/competitors/', '/simulator/', '/admin/'];
  for (const pathname of paths) {
    const unsigned = await request(tlsServer, { pathname });
    assert.equal(unsigned.status, 302, pathname);
    assert.equal(unsigned.headers.location, '/account/login');
    assert.equal((await request(httpServer, { secure: false, pathname })).status, 426);
  }
  for (const pathname of ['/account/profile', '/account/users', '/account/settings']) {
    const unsigned = await request(tlsServer, { pathname });
    assert.equal(unsigned.status, 302, pathname);
    assert.equal(unsigned.headers.location, '/account/login', pathname);
  }
  const headers = await roleLogin(tlsServer, 'viewer');
  assert.equal((await request(tlsServer, { pathname: '/account/users', headers })).status, 403);
  assert.equal((await request(tlsServer, { pathname: '/account/settings', headers })).status, 403);
  assert.equal((await request(tlsServer, { pathname: '/account/profile', headers })).status, 200);
  for (const pathname of paths) {
    const result = await request(tlsServer, { pathname, headers });
    assert.equal(result.status, pathname.includes('audience-monitor') ? 200 :
      pathname.includes('tournament-management') ? 302 : 403, pathname);
  }
  const forbidden = await request(tlsServer, { pathname: '/head-table/', headers });
  assert.match(forbidden.raw, /href="\/".*permitted home page/i);
  for (const pathname of ['/db/tournament.db', '/judge-management-data/judges.db', '/judge-management-data/judges.db-wal', '/events/active.json', '/backend/accountSessions.js',
    '/Results/result.json', '/app-releases/current.json', '/package.json', '/README.md', '/app-debug.apk',
    '/node_modules/express/package.json', '/group-server.js', '/assets/../backend/accountSessions.js']) {
    assert.equal((await request(tlsServer, { pathname, headers })).status, pathname.includes('/../') ? 400 : 404, pathname);
  }
  const adminHeaders = await roleLogin(tlsServer, 'admin');
  const crossSiteHeaders = {
    ...adminHeaders,
    Origin: 'http://127.0.0.1:3456',
    'Sec-Fetch-Site': 'cross-site',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Dest': 'document'
  };
  assert.equal((await request(tlsServer, {
    pathname: '/simulation-setup/', headers: crossSiteHeaders
  })).status, 403);
  assert.equal((await request(tlsServer, {
    pathname: '/api/events/list', headers: crossSiteHeaders
  })).status, 403);
});

test('all five roles have enforced API permissions, including union of roles and read-only Viewer', async (t) => {
  const { tlsServer, store } = await setup(t);
  const roleHeaders = {};
  for (const [index, role] of Object.keys(ROLE_LABELS).entries()) {
    const userId = `role-${index}`;
    await store.createAccount({ userId, password: 'A long administrator test phrase1!', roles: [role], actor: 'test' });
    roleHeaders[role] = await roleLogin(tlsServer, userId);
  }
  const cases = [
    ['GET', '/api/events/list', ['administrator', 'event-coordinator', 'judging-coordinator', 'tournament-operator']],
    ['GET', '/api/events/csv-settings', ['administrator']],
    ['PUT', '/api/events/csv-settings', ['administrator']],
    ['GET', '/api/live-events/list', ['administrator', 'event-coordinator', 'judging-coordinator', 'tournament-operator']],
    ['GET', '/api/version', Object.keys(ROLE_LABELS)],
    ['POST', '/api/events/create', ['administrator', 'event-coordinator']],
    ['GET', '/api/groups', ['administrator', 'event-coordinator', 'tournament-operator']],
    ['GET', '/api/rings/monitor', ['administrator', 'event-coordinator', 'tournament-operator', 'viewer']],
    ['GET', '/api/ring-judges', ['administrator', 'event-coordinator', 'judging-coordinator']],
    ['GET', '/api/judge-assignments', ['administrator', 'event-coordinator', 'judging-coordinator']],
    ['POST', '/api/judge-assignments/review-import/preview', ['administrator', 'event-coordinator', 'judging-coordinator']],
    ['POST', '/api/judge-assignments/review-import/apply', ['administrator', 'event-coordinator', 'judging-coordinator']],
    ['GET', '/api/volunteer-types', ['administrator', 'event-coordinator']],
    ['GET', '/api/judge-management', ['administrator', 'event-coordinator', 'judging-coordinator']],
    ['POST', '/api/judge-management/12/award', ['administrator', 'judging-coordinator']],
    ['POST', '/api/judge-management-import', ['administrator', 'event-coordinator', 'judging-coordinator']],
    ['POST', '/api/judge-management-event-import', ['administrator', 'event-coordinator', 'judging-coordinator']],
    ['PUT', '/api/judge-management-settings', ['administrator', 'judging-coordinator']],
    ['POST', '/api/volunteers/import', ['administrator', 'event-coordinator', 'judging-coordinator']],
    ['POST', '/api/rings/ring-a-1/queue', ['administrator', 'event-coordinator', 'tournament-operator']],
    ['POST', '/api/rings/ring-a-1/heartbeat', ['administrator', 'event-coordinator', 'tournament-operator']],
    ['PUT', '/api/visual-definitions', ['administrator']],
    ['GET', '/api/simulator/runs', ['administrator', 'event-coordinator', 'tournament-operator', 'viewer']],
    ['GET', '/api/simulator/judge-lifecycle', ['administrator']],
    ['GET', '/api/simulator/runs/rehearsal/log', ['administrator']],
    ['GET', '/api/simulator/runs/rehearsal/audience', ['administrator', 'event-coordinator', 'tournament-operator', 'viewer']],
    ['POST', '/api/simulator/runs/rehearsal/start', ['administrator']],
    ['GET', '/api/tournament-results', ['administrator', 'event-coordinator']],
    ['POST', '/api/reset', ['administrator']]
  ];
  for (const [role, headers] of Object.entries(roleHeaders)) {
    for (const [method, pathname, permitted] of cases) {
      const response = await request(tlsServer, { pathname, method, headers,
        ...(method === 'GET' ? {} : { body: {} }) });
      const expectedStatus = permitted.includes(role)
        ? pathname.startsWith('/api/simulator/') && pathname !== '/api/simulator/judge-lifecycle' ? 409 : 200
        : 403;
      assert.equal(response.status, expectedStatus, `${role}: ${method} ${pathname}`);
    }
    const response = await request(tlsServer, { pathname: '/api/account/session', headers });
    assert.deepEqual(response.json.allowedViews, allowedViews([role]));
    assert.equal(response.json.roleLabels.viewer, 'Viewer');
    for (const view of ['judge-management', 'judge-testing', 'judge-eligibility', 'judge-experience', 'judge-csv-settings']) {
      const expected = view === 'judge-management'
        ? ['administrator', 'event-coordinator', 'judging-coordinator'].includes(role)
        : ['administrator', 'judging-coordinator'].includes(role);
      assert.equal(response.json.allowedViews.includes(view), expected, `${role}: ${view}`);
    }
    assert.equal(response.json.allowedViews.includes('simulated-judge-history'), role === 'administrator', `${role}: simulated-judge-history`);
    if (role !== 'viewer') {
      for (const view of ['head-table', 'ring-judges', 'users', 'clinic-management', 'judge-management', 'volunteer-types',
        'judge-testing', 'judge-eligibility', 'judge-experience', 'judge-csv-settings', 'simulated-judge-history', 'server-maintenance']) {
        assert.equal((await request(tlsServer, { pathname: `/tournament-management/?view=${view}`, headers })).status,
          allowedViews([role]).includes(view) ? 200 : 403, `${role}: workspace ${view}`);
      }
    }
  }
  await store.createAccount({ userId: 'combined', password: 'A long administrator test phrase1!',
    roles: ['viewer', 'judging-coordinator'], actor: 'test' });
  const combined = await roleLogin(tlsServer, 'combined');
  assert.equal((await request(tlsServer, { pathname: '/api/ring-judges', headers: combined })).status, 200);
  assert.equal((await request(tlsServer, { pathname: '/api/rings/monitor', headers: combined })).status, 200);
  assert.equal((await request(tlsServer, { pathname: '/api/groups', headers: combined })).status, 403);
  assert.equal((await request(tlsServer, { pathname: '/api/simulator/runs', headers: roleHeaders.administrator })).status, 409);
  assert.equal((await request(tlsServer, { pathname: '/api/simulator/runs',
    headers: { ...roleHeaders.administrator, 'X-Simulation-Workspace': '123e4567-e89b-12d3-a456-426614174000' } })).status, 200);
  assert.equal((await request(tlsServer, { pathname: '/api/simulator/runs',
    headers: { ...roleHeaders['event-coordinator'], 'X-Simulation-Workspace': '123e4567-e89b-12d3-a456-426614174000' } })).status, 403);
  for (const pathname of ['/tournament-management/?view=simulator', '/simulator/?embedded=1']) {
    const response = await request(tlsServer, { pathname, headers: roleHeaders.administrator });
    assert.equal(response.status, 302, pathname);
    assert.equal(response.headers.location, '/tournament-management/?view=event-setup&createSimulation=1');
  }
  assert.equal((await request(tlsServer, {
    pathname: '/tournament-management/?view=simulator',
    headers: roleHeaders['event-coordinator']
  })).status, 403);
});

test('browser API mutations require same-origin JSON and shared session CSRF before parsers/handlers', async (t) => {
  const { tlsServer } = await setup(t);
  const headers = await roleLogin(tlsServer, 'admin');
  const pathname = '/api/events/create';
  assert.equal((await request(tlsServer, { pathname })).status, 401);
  for (const changes of [{ Origin: '' }, { Origin: 'https://evil.example' },
    { 'Sec-Fetch-Site': 'cross-site' }, { Host: 'evil.example:3443' },
    { 'X-CSRF-Token': '' }, { 'X-CSRF-Token': '0'.repeat(64) }]) {
    assert.equal((await request(tlsServer, { pathname, method: 'POST', body: {}, headers: { ...headers, ...changes } })).status, 403);
  }
  assert.equal((await request(tlsServer, { pathname, method: 'POST', body: {},
    headers: { ...headers, 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await request(tlsServer, { pathname: '/api/new-unclassified-endpoint', headers })).status, 404);
  assert.equal((await request(tlsServer, { pathname: '/api/rings/ring-a-1/bootstrap', headers })).status, 404);
  assert.equal((await request(tlsServer, { pathname: '/api/events/create', method: 'POST', body: {}, headers })).status, 200);
});

test('role changes, disabling, policy revocation and logout revoke live browser API access', async (t) => {
  const { tlsServer, store } = await setup(t);
  let user = await store.createAccount({ userId: 'event-user', password: 'A long administrator test phrase1!',
    roles: ['event-coordinator'], actor: 'test' });
  let headers = await roleLogin(tlsServer, 'event-user');
  assert.equal((await request(tlsServer, { pathname: '/api/events/create', method: 'POST', body: {}, headers })).status, 200);
  user = await store.changeAccount({ userId: user.userId, revision: user.revision, roles: ['viewer'], actor: 'test' });
  assert.equal((await request(tlsServer, { pathname: '/api/groups', headers })).status, 401);
  headers = await roleLogin(tlsServer, 'event-user');
  assert.equal((await request(tlsServer, { pathname: '/api/groups', headers })).status, 403);
  await store.changeAccount({ userId: user.userId, revision: user.revision, enabled: false, actor: 'test' });
  assert.equal((await request(tlsServer, { pathname: '/api/rings/monitor', headers })).status, 401);
  const admin = await roleLogin(tlsServer, 'admin');
  assert.equal((await request(tlsServer, { pathname: '/api/account/logout', method: 'POST', body: {}, headers: admin })).status, 204);
  assert.equal((await request(tlsServer, { pathname: '/api/events/list', headers: admin })).status, 401);
});

test('current roles apply when role-change revocation is disabled, and restarting authorization rotates CSRF without losing sessions', async (t) => {
  const { tlsServer, store, restartAuthorization } = await setup(t);
  const saved = await store.getPolicy();
  await store.changePolicy({ revision: saved.revision, policy: { ...saved.policy, revokeOnRoleChange: false }, actor: 'test' });
  const user = await store.createAccount({ userId: 'changing-role', password: 'A long administrator test phrase1!',
    roles: ['event-coordinator'], actor: 'test' });
  const headers = await roleLogin(tlsServer, user.userId);
  await store.changeAccount({ userId: user.userId, revision: user.revision, roles: ['viewer'], actor: 'test' });
  assert.equal((await request(tlsServer, { pathname: '/api/events/create', method: 'POST', body: {}, headers })).status, 403);
  assert.equal((await request(tlsServer, { pathname: '/api/rings/monitor', headers })).status, 200);
  const admin = await roleLogin(tlsServer, 'admin');
  restartAuthorization();
  assert.equal((await request(tlsServer, { pathname: '/api/events/create', method: 'POST', body: {}, headers: admin })).status, 403);
  const session = await request(tlsServer, { pathname: '/api/account/session', headers: admin });
  assert.equal(session.status, 200);
  assert.notEqual(session.json.csrfToken, admin['X-CSRF-Token']);
  admin['X-CSRF-Token'] = session.json.csrfToken;
  assert.equal((await request(tlsServer, { pathname: '/api/events/create', method: 'POST', body: {}, headers: admin })).status, 200);
});

test('Judge DB environment access is limited to its authorized management roles', async (t) => {
  const { tlsServer, store } = await setup(t);
  await store.createAccount({
    userId: 'judge-coordinator',
    password: 'A long administrator test phrase1!',
    roles: ['judging-coordinator'],
    actor: 'test'
  });
  const coordinator = await roleLogin(tlsServer, 'judge-coordinator');
  const simulationEnvironment = { 'X-Judge-Environment': 'simulation' };
  const inHouseEnvironment = { 'X-Judge-Environment': 'in-house' };
  const simulationWorkspace = { 'X-Simulation-Workspace': '123e4567-e89b-12d3-a456-426614174000' };
  assert.equal((await request(tlsServer, {
    pathname: '/api/judge-management-environment',
    headers: { ...coordinator, ...simulationEnvironment }
  })).status, 403);
  assert.equal((await request(tlsServer, {
    pathname: '/api/events/list',
    headers: { ...coordinator, ...simulationWorkspace }
  })).status, 403);
  assert.equal((await request(tlsServer, {
    pathname: '/api/judge-management-environment',
    headers: { ...coordinator, ...inHouseEnvironment }
  })).status, 200);
  assert.equal((await request(tlsServer, {
    pathname: '/api/judge-management-environment',
    headers: { ...coordinator, ...inHouseEnvironment, ...simulationWorkspace }
  })).status, 400);
  const admin = await roleLogin(tlsServer, 'admin');
  assert.equal((await request(tlsServer, {
    pathname: '/api/judge-management-environment',
    headers: { ...admin, ...simulationEnvironment }
  })).status, 200);
  await store.createAccount({
    userId: 'event-coordinator',
    password: 'A long administrator test phrase1!',
    roles: ['event-coordinator'],
    actor: 'test'
  });
  const eventCoordinator = await roleLogin(tlsServer, 'event-coordinator');
  const eventCoordinatorEnvironment = await request(tlsServer, {
    pathname: '/api/judge-management-environment',
    headers: { ...eventCoordinator, ...inHouseEnvironment }
  });
  assert.equal(eventCoordinatorEnvironment.status, 200);
  assert.equal(eventCoordinatorEnvironment.json.simulationConfigured, undefined);
  if (eventCoordinatorEnvironment.json.inHouseFeature) {
    assert.deepEqual(Object.keys(eventCoordinatorEnvironment.json.inHouseFeature).sort(),
      ['approvalRequired', 'enabled', 'revision']);
  }
  assert.deepEqual(apiRoles('GET', '/api/judge-management-environment'),
    ['administrator', 'event-coordinator', 'judging-coordinator']);
  assert.deepEqual(apiRoles('GET', '/api/judge-management'),
    ['administrator', 'event-coordinator', 'judging-coordinator']);
  assert.deepEqual(apiRoles('POST', '/api/judge-management-import'),
    ['administrator', 'event-coordinator', 'judging-coordinator']);
  assert.deepEqual(apiRoles('POST', '/api/judge-management'),
    ['administrator', 'judging-coordinator']);
  assert.deepEqual(apiRoles('POST', '/api/judge-management-environment/simulation'), ['administrator']);
  assert.deepEqual(apiRoles('DELETE', '/api/judge-management-environment/simulation'), ['administrator']);
});

test('Dalvik user agents no longer bypass authorization on either listener', async (t) => {
  const { tlsServer, httpServer } = await setup(t);
  const native = { 'User-Agent': 'Dalvik/2.1.0 (Linux; Android)', Origin: '' };
  for (const [method, pathname] of [
    ['GET', '/api/rings/config'], ['GET', '/api/rings/ring-a-1/current'],
    ['POST', '/api/rings/ring-a-1/request-group'], ['POST', '/api/rings/ring-a-1/heartbeat'],
    ['POST', '/api/rings/ring-a-1/complete'], ['POST', '/api/rings/ring-a-1/assistance'],
    ['POST', '/api/rings/ring-a-1/assistance/clear']
  ]) {
    for (const secure of [true, false]) {
      assert.equal((await request(secure ? tlsServer : httpServer, {
        secure, method, pathname, headers: native, ...(method === 'POST' ? { body: {} } : {})
      })).status, secure ? (method === 'POST' ? 403 : 401) : 426, pathname);
    }
  }
  for (const headers of [{ 'User-Agent': 'Mozilla/5.0' },
    { ...native, Origin: 'https://tourn-svr.home.arpa:3443' },
    { ...native, 'Sec-Fetch-Site': 'none' }, { ...native, Cookie: 'unrelated=1' }]) {
    assert.equal((await request(tlsServer, { pathname: '/api/rings/config', headers })).status, 401);
  }
  assert.equal((await request(tlsServer, { pathname: '/api/events/list', headers: native })).status, 401);
  assert.equal((await request(tlsServer, { pathname: '/api/rings/ring-a-1/queue', method: 'POST', body: {}, headers: native })).status, 403);
  assert.equal(isTabletEndpoint('GET', '/api/rings/ring-a-1/bootstrap'), false);
  assert.equal(apiRoles('DELETE', '/api/events/list'), null);
  assert.equal(hasRole(['viewer'], apiRoles('GET', '/api/rings/monitor')), true);
  assert.equal(pageView('/simulation-setup/'), 'simulation-setup');
  assert.ok(allowedViews(['administrator']).includes('simulation-setup'));
  assert.equal(hasRole(['administrator'], VIEW_ROLES['simulation-setup']), true);
  assert.equal(hasRole(['event-coordinator'], VIEW_ROLES['simulation-setup']), false);
  assert.deepEqual(apiRoles('GET', '/api/simulation-workspaces'), ['administrator']);
  assert.deepEqual(apiRoles('POST', '/api/simulation-workspaces'), ['administrator']);
  assert.deepEqual(apiRoles('POST', '/api/simulation-workspaces/123e4567-e89b-12d3-a456-426614174000/open'), ['administrator']);
  assert.deepEqual(apiRoles('POST', '/api/simulation-workspaces/123e4567-e89b-12d3-a456-426614174000/stop'), ['administrator']);
  assert.deepEqual(apiRoles('PUT', '/api/simulation-workspaces/123e4567-e89b-12d3-a456-426614174000/settings'), ['administrator']);
  assert.deepEqual(apiRoles('DELETE', '/api/simulation-workspaces/123e4567-e89b-12d3-a456-426614174000'), ['administrator']);
  assert.equal(apiRoles('PUT', '/api/simulation-workspaces/not-a-workspace-id/settings'), null);
  assert.equal(apiRoles('DELETE', '/api/simulation-workspaces/not-a-workspace-id'), null);
});

test('mounted account API applies its size/origin/CSRF checks before legacy parsers and CORS', async (t) => {
  const { tlsServer } = await setup(t);
  assert.equal((await request(tlsServer, { pathname: '/api/account/users' })).status, 401);
  const login = await request(tlsServer, { pathname: '/api/account/login', method: 'POST',
    body: { userId: 'admin', password: 'A long administrator test phrase1!' } });
  assert.equal(login.status, 200);
  assert.match(login.headers['set-cookie'][0], /Secure/);
  const headers = { Cookie: login.headers['set-cookie'][0].split(';')[0], 'X-CSRF-Token': login.json.csrfToken };
  const users = await request(tlsServer, { pathname: '/api/account/users', headers });
  assert.equal(users.status, 200);
  assert.equal(users.json.users[0].userId, 'admin');
  const oversized = await request(tlsServer, { pathname: '/api/account/login', method: 'POST', body: { password: 'x'.repeat(9000) } });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.headers['access-control-allow-origin'], undefined);
  assert.equal((await request(tlsServer, { pathname: '/api/account/policy', method: 'PUT',
    headers: { ...headers, Origin: 'https://evil.example' }, body: {} })).status, 403);
  assert.equal((await request(tlsServer, { pathname: '/api/account/logout', method: 'POST',
    headers: { Cookie: headers.Cookie }, body: {} })).status, 403);
});

test('unconfigured HTTP installations block all account routes rather than web-serving the UI', async (t) => {
  const { httpServer } = await setup(t, false);
  for (const pathname of ['/account/users', '/account/account.js', '/api/account/login']) {
    assert.equal((await request(httpServer, { secure: false, pathname })).status, 503);
  }
});
