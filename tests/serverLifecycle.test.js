const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createServerLifecycle } = require('../backend/serverLifecycle');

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
