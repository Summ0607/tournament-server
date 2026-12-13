const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { allowedViews, apiRoles } = require('../backend/browserPermissions');

async function harness({ audience = false, initialSession = true, simulationWorkspaceId = '', shellView = '', judgeEnvironment = '' } = {}) {
  const nodes = new Map(), intervals = [], handlers = {}, calls = [];
  let valid = initialSession, timestamp = 0, rejectLogin = false, legacySession = false;
  class Node {
    constructor() { this.handlers = {}; this.value = ''; this.disabled = false; this.textContent = ''; this.dataset = {}; }
    set innerHTML(html) {
      for (const [, id] of html.matchAll(/id="([^"]+)"/g)) {
        const node = new Node(); node.id = id; nodes.set(id, node);
      }
    }
    append(node) { if (node.id) nodes.set(node.id, node); }
    prepend(node) { this.append(node); }
    setAttribute() {}
    addEventListener(name, callback) { this.handlers[name] = callback; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    focus() {}
  }
  const draft = new Node(); draft.value = 'unsaved competitor changes';
  nodes.set('draft', draft);
  const passwordDraft = new Node(); passwordDraft.value = 'a sensitive password draft';
  nodes.set('passwordDraft', passwordDraft);
  const roleNode = new Node();
  roleNode.getAttribute = (name) => name === 'data-nav-id' ? 'users' : null;
  const body = new Node();
  const origin = 'https://tourn-svr.home.arpa:3443';
  const pagePath = shellView ? `/tournament-management/?view=${shellView}`
    : audience ? '/audience-monitor/' : simulationWorkspaceId ? '/simulator/' : '/tournament-management/';
  const href = `${origin}${pagePath}${simulationWorkspaceId
    ? `${pagePath.includes('?') ? '&' : '?'}simulationWorkspaceId=${encodeURIComponent(simulationWorkspaceId)}` : ''}${judgeEnvironment
    ? `${pagePath.includes('?') || simulationWorkspaceId ? '&' : '?'}judgeEnvironment=${encodeURIComponent(judgeEnvironment)}` : ''}`;
  const parsedLocation = new URL(href);
  const location = { href, origin, protocol: parsedLocation.protocol, hostname: parsedLocation.hostname,
    search: parsedLocation.search,
    assign: (value) => { location.assigned = value; }, replace: (value) => { location.replaced = value; } };
  class BrowserRequest extends Request {
    constructor(input, options) { super(typeof input === 'string' ? new URL(input, location.href) : input, options); }
  }
  const session = { account: { userId: 'operator', roles: ['tournament-operator'] },
    csrfToken: 'session-csrf', allowedViews: ['ring-assignment', 'head-table', 'audience-viewer', 'your-account'],
    roleLabels: { 'tournament-operator': 'Tournament Operator' }, homePath: '/tournament-management/?view=ring-assignment' };
  const originalFetch = async (input, options) => {
    const request = new BrowserRequest(input, options);
    const endpoint = new URL(request.url).pathname;
    const body = request.method === 'GET' ? null : await request.clone().text();
    calls.push({ endpoint, method: request.method, headers: request.headers, body });
    const json = (data, status = 200) => Response.json(data, { status });
    if (endpoint === '/api/account/login') {
      if (rejectLogin) return json({ error: 'Invalid user ID or password.' }, 401);
      valid = true; return json({ account: session.account });
    }
    if (!valid) return json({ error: 'Sign in to continue.' }, 401);
    if (endpoint === '/api/account/session') return json(legacySession
      ? { account: session.account, csrfToken: session.csrfToken } : session);
    if (endpoint === '/api/account/logout') { valid = false; return new Response(null, { status: 204 }); }
    return json({ ok: true });
  };
  const window = { fetch: originalFetch, dispatchEvent() {}, confirm: () => true };
  window.top = { location };
  const context = vm.createContext({
    window, location, document: {
      readyState: 'complete', head: new Node(), body,
      getElementById: (id) => nodes.get(id), createElement: () => new Node(),
      querySelectorAll: (selector) => selector === 'input[type="password"]' ? [passwordDraft, nodes.get('browserLoginPassword')]
        : selector === '[data-nav-id], [data-auth-view]' ? [roleNode] : [],
      addEventListener: (name, callback) => { handlers[name] = callback; }
    },
    URL, URLSearchParams, Headers, Request: BrowserRequest, CustomEvent: class {}, Date: { now: () => timestamp },
    setInterval: (callback) => intervals.push(callback)
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'assets', 'browser-session.js'), 'utf8'), context);
  if (initialSession && window.BrowserSession) await window.BrowserSession.ready;
  async function signIn() {
    nodes.get('browserLoginPassword').value = 'a password';
    await nodes.get('browserLoginForm').handlers.submit({ preventDefault() {} });
  }
  const flush = async () => { for (let count = 0; count < 5; count++) await new Promise(setImmediate); };
  if (!initialSession) await flush();
  return { window, location, nodes, calls, intervals, handlers, roleNode, signIn, flush,
    expire: () => { valid = false; }, advance: () => { timestamp += 60001; },
    switchAccount: (userId) => { session.account.userId = userId; valid = true; },
    rejectLogin: () => { rejectLogin = true; }, useLegacySession: () => { legacySession = true; } };
}

test('same-origin workspace simulator keeps browser authentication and scopes its API requests', async () => {
  const simulationWorkspaceId = '123e4567-e89b-12d3-a456-426614174000';
  const h = await harness({ simulationWorkspaceId });
  assert.ok(h.window.BrowserSession);
  assert.equal(h.calls[0].endpoint, '/api/account/session');
  assert.equal(h.calls[0].headers.get('x-simulation-workspace'), null);
  const response = await h.window.fetch('/api/simulator/runs');
  assert.equal(response.status, 200);
  assert.equal(h.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);
});

test('workspace context scopes simulated setup reads without rerouting live tournament APIs', async () => {
  const simulationWorkspaceId = '123e4567-e89b-12d3-a456-426614174000';
  const workspacePage = await harness({ simulationWorkspaceId, shellView: 'head-table' });
  await workspacePage.window.fetch('/api/events');
  assert.equal(workspacePage.calls.at(-1).headers.get('x-simulation-workspace'), null);
  await workspacePage.window.fetch('/api/simulator/runs');
  assert.equal(workspacePage.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);
  const simulatorShell = await harness({ simulationWorkspaceId, shellView: 'simulator' });
  await simulatorShell.window.fetch('/api/events');
  assert.equal(simulatorShell.calls.at(-1).headers.get('x-simulation-workspace'), null);
  await simulatorShell.window.fetch('/api/events/list');
  assert.equal(simulatorShell.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);
  await simulatorShell.window.fetch('/api/live-events/list');
  assert.equal(simulatorShell.calls.at(-1).headers.get('x-simulation-workspace'), null);
  await simulatorShell.window.fetch('/api/simulator/runs');
  assert.equal(simulatorShell.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);
  const simulatorFrame = await harness({ simulationWorkspaceId });
  await simulatorFrame.window.fetch('/api/events/list');
  assert.equal(simulatorFrame.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);
  const simulationSetupPage = await harness({ simulationWorkspaceId, shellView: 'event-setup' });
  for (const endpoint of [
    '/api/events/list',
    '/api/events/active',
    '/api/events/config?eventName=Regional%20Simulation'
  ]) {
    await simulationSetupPage.window.fetch(endpoint);
    assert.equal(simulationSetupPage.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);
  }
  await simulationSetupPage.window.fetch('/api/live-events/list');
  assert.equal(simulationSetupPage.calls.at(-1).headers.get('x-simulation-workspace'), null);
  const ordinarySetupPage = await harness({ shellView: 'event-setup' });
  await ordinarySetupPage.window.fetch('/api/events/list');
  assert.equal(ordinarySetupPage.calls.at(-1).headers.get('x-simulation-workspace'), null);
  const assignmentsPage = await harness({ simulationWorkspaceId, shellView: 'judge-assignments' });
  for (const endpoint of [
    '/api/events/list',
    '/api/events/active',
    '/api/events/config?eventName=Regional%20Simulation',
    '/api/judge-assignments?eventName=Regional%20Simulation'
  ]) {
    await assignmentsPage.window.fetch(endpoint);
    assert.equal(assignmentsPage.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);
  }
  await assignmentsPage.window.fetch('/api/rings');
  assert.equal(assignmentsPage.calls.at(-1).headers.get('x-simulation-workspace'), null);
  const competitorsPage = await harness({ simulationWorkspaceId, shellView: 'competitors' });
  for (const endpoint of [
    '/api/events/list',
    '/api/events/active',
    '/api/events/config?eventName=Regional%20Simulation',
    '/api/competitors?eventName=Regional%20Simulation',
    '/api/groups?eventName=Regional%20Simulation'
  ]) {
    await competitorsPage.window.fetch(endpoint);
    assert.equal(competitorsPage.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);
  }
  const divisionsPage = await harness({ simulationWorkspaceId, shellView: 'groups' });
  for (const endpoint of ['/api/competitors?eventName=Regional%20Simulation',
    '/api/groups?eventName=Regional%20Simulation', '/api/divisions/build', '/api/divisions/save']) {
    const options = endpoint.includes('/build') || endpoint.includes('/save') ? { method: 'POST' } : undefined;
    await divisionsPage.window.fetch(endpoint, options);
    assert.equal(divisionsPage.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);
  }
  const resultsPage = await harness({ simulationWorkspaceId, shellView: 'results' });
  await resultsPage.window.fetch('/api/tournament-results?eventName=Regional%20Simulation');
  assert.equal(resultsPage.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);
  const ringJudgesPage = await harness({ simulationWorkspaceId, shellView: 'ring-judges' });
  await ringJudgesPage.window.fetch('/api/ring-judges?eventName=Regional%20Simulation');
  assert.equal(ringJudgesPage.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);
  const volunteersPage = await harness({ simulationWorkspaceId, shellView: 'volunteers' });
  for (const endpoint of ['/api/events/list', '/api/events/config?eventName=Regional%20Simulation',
    '/api/volunteers?eventName=Regional%20Simulation']) {
    await volunteersPage.window.fetch(endpoint);
    assert.equal(volunteersPage.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);
  }
  const liveCompetitorsPage = await harness({ simulationWorkspaceId, shellView: 'event-setup' });
  await liveCompetitorsPage.window.fetch('/api/competitors?eventName=Regional%20Simulation');
  assert.equal(liveCompetitorsPage.calls.at(-1).headers.get('x-simulation-workspace'), null);
});

test('Judge Management selects the shared database environment and only scopes simulation workspaces', async () => {
  const simulationWorkspaceId = '123e4567-e89b-12d3-a456-426614174000';
  const sharedSimulation = await harness({ shellView: 'judge-management', judgeEnvironment: 'simulation' });
  await sharedSimulation.window.fetch('/api/judge-management');
  assert.equal(sharedSimulation.calls.at(-1).headers.get('x-judge-environment'), 'simulation');
  assert.equal(sharedSimulation.calls.at(-1).headers.get('x-simulation-workspace'), null);
  assert.equal(sharedSimulation.window.BrowserSession.hasRole('administrator'), false);

  const workspaceSimulation = await harness({ shellView: 'judge-management', simulationWorkspaceId });
  await workspaceSimulation.window.fetch('/api/judge-management');
  assert.equal(workspaceSimulation.calls.at(-1).headers.get('x-judge-environment'), 'simulation');
  assert.equal(workspaceSimulation.calls.at(-1).headers.get('x-simulation-workspace'), simulationWorkspaceId);

  const workspaceLive = await harness({
    shellView: 'judge-management', simulationWorkspaceId, judgeEnvironment: 'live'
  });
  await workspaceLive.window.fetch('/api/judge-management');
  assert.equal(workspaceLive.calls.at(-1).headers.get('x-judge-environment'), null);
  assert.equal(workspaceLive.calls.at(-1).headers.get('x-simulation-workspace'), null);

  const inHousePage = await harness({ shellView: 'judge-management', judgeEnvironment: 'in-house' });
  await inHousePage.window.fetch('/api/judge-management');
  assert.equal(inHousePage.calls.at(-1).headers.get('x-judge-environment'), 'in-house');
  assert.equal(inHousePage.calls.at(-1).headers.get('x-simulation-workspace'), null);
});

test('sign-in without a known page owner opens role home instead of resuming the old page', async () => {
  const h = await harness({ initialSession: false });
  assert.equal(h.nodes.get('browserLoginDialog').open, true);
  await h.signIn();
  assert.equal(h.location.replaced, '/tournament-management/?view=ring-assignment');
});

test('browser session shows identity, hides forbidden navigation and adds session CSRF to JSON changes', async () => {
  const h = await harness();
  assert.match(h.nodes.get('browserIdentity').textContent, /operator.*Tournament Operator/);
  assert.equal(h.roleNode.hidden, true);
  assert.equal(h.window.BrowserSession.canView('head-table'), true);
  const result = await h.window.fetch('/api/rings/ring-a-1/reset', { method: 'POST' });
  assert.equal(result.status, 200);
  const change = h.calls.at(-1);
  assert.equal(change.headers.get('x-csrf-token'), 'session-csrf');
  assert.equal(change.headers.get('content-type'), 'application/json');
  assert.equal(change.body, '{}');
});

test('printing and event CSV settings views are administrator-only', () => {
  for (const view of ['printing', 'csv-settings']) {
    assert.equal(allowedViews(['administrator']).includes(view), true);
    for (const role of ['event-coordinator', 'judging-coordinator', 'tournament-operator', 'viewer']) {
      assert.equal(allowedViews([role]).includes(view), false);
    }
  }
  assert.deepEqual(apiRoles('GET', '/api/events/csv-settings'), ['administrator']);
  assert.deepEqual(apiRoles('PUT', '/api/events/csv-settings'), ['administrator']);
});

test('Volunteer Types access is limited to Administrators and Event Coordinators', () => {
  for (const role of ['administrator', 'event-coordinator', 'judging-coordinator', 'tournament-operator', 'viewer']) {
    assert.equal(allowedViews([role]).includes('volunteer-types'),
      ['administrator', 'event-coordinator'].includes(role));
  }
  for (const method of ['GET', 'POST', 'PUT']) {
    assert.deepEqual(apiRoles(method, '/api/volunteer-types'), ['administrator', 'event-coordinator']);
  }
});

test('unattended monitor scopes session and data reads without generating editable-session activity', async () => {
  const h = await harness({ audience: true });
  assert.equal(h.calls[0].headers.get('x-tournament-audience'), 'true');
  await h.window.fetch('/api/rings/monitor');
  assert.equal(h.calls.at(-1).headers.get('x-tournament-audience'), 'true');
  h.advance();
  await h.handlers.pointerdown({ isTrusted: true });
  assert.equal(h.calls.some((call) => call.endpoint === '/api/account/activity'), false);
  await h.intervals[0]();
  assert.equal(h.calls.at(-1).endpoint, '/api/account/session');
  assert.equal(h.calls.at(-1).headers.get('x-tournament-audience'), 'true');
  await h.nodes.get('browserSignOut').handlers.click();
  assert.equal(h.calls.at(-1).endpoint, '/api/account/logout');
  assert.equal(h.calls.at(-1).headers.get('x-tournament-audience'), 'true');
});

test('expired save preserves drafts, clears passwords, opens reauthentication and never automatically replays the mutation', async () => {
  const h = await harness();
  h.expire();
  const result = await h.window.fetch('/api/rings/ring-a-1/queue', { method: 'POST', body: '{"groups":[1]}' });
  await h.flush();
  assert.equal(result.status, 401);
  assert.equal(h.nodes.get('draft').value, 'unsaved competitor changes');
  assert.equal(h.nodes.get('passwordDraft').value, '');
  assert.equal(h.nodes.get('browserLoginDialog').open, true);
  assert.equal(h.nodes.get('browserLoginUser').readOnly, true);
  await h.signIn();
  assert.equal(h.nodes.get('browserLoginDialog').open, false);
  assert.equal(h.location.replaced, undefined);
  assert.equal(h.nodes.get('draft').value, 'unsaved competitor changes');
  assert.equal(h.calls.filter((call) => call.endpoint === '/api/rings/ring-a-1/queue').length, 1);
  assert.match(h.nodes.get('browserSessionNotice').textContent, /never replayed automatically/);
  assert.equal(h.nodes.get('browserLoginPassword').value, '');
});

test('expired read resumes only after successful sign-in; failed login is visible and keeps draft', async () => {
  const h = await harness();
  h.expire();
  const waiting = h.window.fetch('/api/groups');
  await h.flush();
  assert.equal(h.nodes.get('browserLoginDialog').open, true);
  await h.signIn();
  assert.equal((await waiting).status, 200);
  assert.equal(h.calls.filter((call) => call.endpoint === '/api/groups').length, 2);
  h.expire();
  await h.intervals[0]();
  await h.flush();
  h.rejectLogin();
  await h.signIn();
  assert.equal(h.nodes.get('browserLoginDialog').open, true);
  assert.match(h.nodes.get('browserLoginMessage').textContent, /Invalid user ID/);
  assert.equal(h.nodes.get('draft').value, 'unsaved competitor changes');
  assert.equal(h.nodes.get('browserLoginPassword').value, '');
});

test('old running server code produces an explicit restart instruction rather than a misleading password failure', async () => {
  const h = await harness();
  h.expire();
  await h.window.fetch('/api/rings/ring-a-1/queue', { method: 'POST' });
  await h.flush();
  h.useLegacySession();
  await h.signIn();
  assert.equal(h.nodes.get('browserLoginDialog').open, true);
  assert.match(h.nodes.get('browserLoginMessage').textContent, /server is still running older code/);
  assert.match(h.nodes.get('browserLoginMessage').textContent, /password may already have been accepted/);
  assert.equal(h.nodes.get('draft').value, 'unsaved competitor changes');
});

test('background session polling does not extend idle time, only trusted user activity does', async () => {
  const h = await harness();
  await h.intervals[0]();
  assert.equal(h.calls.some((call) => call.endpoint === '/api/account/activity'), false);
  h.advance();
  await h.handlers.pointerdown({ isTrusted: false });
  assert.equal(h.calls.some((call) => call.endpoint === '/api/account/activity'), false);
  await h.handlers.pointerdown({ isTrusted: true });
  await h.handlers.keydown({ isTrusted: true });
  assert.equal(h.calls.filter((call) => call.endpoint === '/api/account/activity').length, 1);
});

test('a different account in another tab cannot resume the original user draft', async () => {
  const h = await harness();
  h.switchAccount('another-user');
  const checking = h.intervals[0]();
  await h.flush();
  assert.equal(h.nodes.get('browserLoginDialog').open, true);
  assert.equal(h.nodes.get('browserLoginUser').value, 'operator');
  assert.match(h.nodes.get('browserLoginMessage').textContent, /original user/);
  await h.signIn();
  assert.match(h.nodes.get('browserLoginMessage').textContent, /original account/);
  assert.equal(h.nodes.get('browserLoginDialog').open, true);
  h.switchAccount('operator');
  await h.signIn();
  await checking;
  assert.equal(h.nodes.get('draft').value, 'unsaved competitor changes');
});
