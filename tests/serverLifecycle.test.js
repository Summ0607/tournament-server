const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createServerLifecycle } = require('../backend/serverLifecycle');

function createStartupHarness(failurePoint) {
  const calls = new Map();
  const record = (name) => calls.set(name, (calls.get(name) || 0) + 1);
  const accountStore = {
    close: async () => {
      record('accountStore.close');
      if (failurePoint === 'startup-and-cleanup') throw new Error('account store cleanup failed');
    }
  };
  const tabletStore = { close: async () => record('tabletStore.close') };
  const httpsServer = new EventEmitter();
  httpsServer.listening = false;
  httpsServer.listen = (_port, callback) => {
    record('httpsServer.listen');
    httpsServer.listening = true;
    callback();
  };
  httpsServer.close = (callback) => {
    record('httpsServer.close');
    httpsServer.listening = false;
    callback();
  };
  httpsServer.closeIdleConnections = () => record('httpsServer.closeIdleConnections');
  const state = {
    httpsServer: null,
    accountStore: null,
    tabletStore: null,
    accountWeb: null,
    shuttingDown: false
  };
  const lifecycle = createServerLifecycle({
    app: {},
    https: { createServer: () => httpsServer },
    httpsConfig: { options: {}, accountDatabase: 'accounts.db', certificateExpiresAt: 'never' },
    httpsPorts: { pre: 0 },
    httpsOrigins: () => ['https://tournament.test'],
    activeSurface: 'pre',
    surfaceEntryPath: '/',
    initializeJudgeDatabase: async () => record('initializeJudgeDatabase'),
    createAccountSessions: async () => {
      record('createAccountSessions');
      return accountStore;
    },
    createTabletStore: async () => {
      record('createTabletStore');
      if (failurePoint === 'tablet-store' || failurePoint === 'startup-and-cleanup') {
        throw new Error('tablet store initialization failed');
      }
      return tabletStore;
    },
    createAccountWeb: () => ({ accountWeb: true }),
    getTabletContext: () => ({}),
    primeGroupCacheFromDatabase: async () => record('primeGroupCacheFromDatabase'),
    simulatorRouter: { shutdown: async () => record('simulatorRouter.shutdown') },
    simulationWorkspaceRouter: {
      closeSimulationApps: async () => record('simulationWorkspaceRouter.closeSimulationApps')
    },
    db: { close: (callback) => { record('db.close'); callback(); } },
    process: {
      connected: true,
      send: () => {
        record('process.send');
        if (failurePoint === 'ready-notification') throw new Error('server-ready notification failed');
      },
      exit: () => record('process.exit')
    },
    logger: { log() {}, error() {} },
    state
  });
  return { calls, lifecycle, state };
}

test('shutdown closes each shared resource exactly once and is idempotent', async () => {
  const calls = new Map();
  const record = (name) => calls.set(name, (calls.get(name) || 0) + 1);
  const httpsServer = {
    listening: true,
    close(callback) {
      record('httpsServer.close');
      this.listening = false;
      callback();
    },
    closeIdleConnections() {
      record('httpsServer.closeIdleConnections');
    }
  };
  const state = {
    httpsServer,
    accountStore: { close: async () => record('accountStore.close') },
    tabletStore: { close: async () => record('tabletStore.close') },
    shuttingDown: false
  };
  const lifecycle = createServerLifecycle({
    app: {},
    https: {},
    httpsConfig: {},
    httpsPorts: {},
    httpsOrigins: () => [],
    activeSurface: 'pre',
    surfaceEntryPath: '/',
    initializeJudgeDatabase: async () => {},
    createAccountSessions: async () => {},
    createTabletStore: async () => {},
    createAccountWeb: () => {},
    getTabletContext: () => ({}),
    primeGroupCacheFromDatabase: async () => {},
    simulatorRouter: { shutdown: async () => record('simulatorRouter.shutdown') },
    simulationWorkspaceRouter: { closeSimulationApps: async () => record('simulationWorkspaceRouter.closeSimulationApps') },
    db: { close: (callback) => { record('db.close'); callback(); } },
    process: { connected: false, exit: () => record('process.exit') },
    logger: { log() {}, error() {} },
    state
  });

  await lifecycle.shutdownServer();
  await lifecycle.shutdownServer();

  assert.equal(state.shuttingDown, true);
  assert.deepEqual(Object.fromEntries(calls), {
    'httpsServer.close': 1,
    'httpsServer.closeIdleConnections': 1,
    'simulatorRouter.shutdown': 1,
    'simulationWorkspaceRouter.closeSimulationApps': 1,
    'db.close': 1,
    'tabletStore.close': 1,
    'accountStore.close': 1,
    'process.exit': 1
  });
});

test('startup rollback closes only resources created before tablet-store failure', async () => {
  const { calls, lifecycle, state } = createStartupHarness('tablet-store');

  await assert.rejects(lifecycle.startServer(), /tablet store initialization failed/);
  await lifecycle.shutdownServer();

  assert.equal(state.shuttingDown, true);
  assert.equal(calls.get('accountStore.close'), 1);
  assert.equal(calls.has('tabletStore.close'), false);
  assert.equal(calls.get('simulatorRouter.shutdown'), 1);
  assert.equal(calls.get('simulationWorkspaceRouter.closeSimulationApps'), 1);
  assert.equal(calls.get('db.close'), 1);
  assert.equal(calls.has('httpsServer.listen'), false);
});

test('startup failure includes cleanup failure as cause and retains both errors', async () => {
  const { lifecycle } = createStartupHarness('startup-and-cleanup');

  await assert.rejects(lifecycle.startServer(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, 'Server startup failed and cleanup was incomplete');
    assert.equal(error.errors.length, 2);
    assert.match(error.errors[0].message, /tablet store initialization failed/);
    assert.match(error.errors[1].errors[0].message, /account store cleanup failed/);
    assert.equal(error.cause, error.errors[1]);
    return true;
  });
});

test('startup rollback closes a listening server and shared resources exactly once', async () => {
  const { calls, lifecycle, state } = createStartupHarness('ready-notification');

  await assert.rejects(lifecycle.startServer(), /server-ready notification failed/);
  await lifecycle.shutdownServer();

  assert.equal(state.shuttingDown, true);
  for (const resource of [
    'httpsServer.close',
    'httpsServer.closeIdleConnections',
    'simulatorRouter.shutdown',
    'simulationWorkspaceRouter.closeSimulationApps',
    'db.close',
    'tabletStore.close',
    'accountStore.close'
  ]) {
    assert.equal(calls.get(resource), 1, resource);
  }
});

test('group-server keeps one startup entry point and delegates rejection cleanup to the lifecycle', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'group-server.js'), 'utf8');
  const startupCalls = source.match(/^startServer\(\)\.catch\(/gm) || [];
  assert.equal(startupCalls.length, 1);
  const rejectionHandler = source.match(/startServer\(\)\.catch\(\(error\) => \{([\s\S]*?)\n\}\);/);
  assert.ok(rejectionHandler);
  assert.match(rejectionHandler[1], /process\.exitCode = 1/);
  assert.doesNotMatch(rejectionHandler[1], /\.(?:close|shutdown)\(/);
});
