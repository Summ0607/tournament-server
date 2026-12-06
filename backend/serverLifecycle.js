function createServerLifecycle({
  app,
  https,
  httpsConfig,
  httpsPorts,
  httpsOrigins,
  activeSurface,
  surfaceEntryPath,
  initializeJudgeDatabase,
  createAccountSessions,
  createTabletStore,
  createAccountWeb,
  getTabletContext,
  primeGroupCacheFromDatabase,
  simulatorRouter,
  simulationWorkspaceRouter,
  db,
  process,
  logger,
  state
}) {
  const closePromises = new WeakMap();
  let startupRollback;

  function closeOnce(resource, close) {
    if (!resource) return Promise.resolve();
    let promise = closePromises.get(resource);
    if (!promise) {
      promise = Promise.resolve().then(close);
      closePromises.set(resource, promise);
    }
    return promise;
  }

  function closeHttpsServer() {
    const server = state.httpsServer;
    if (!server) return Promise.resolve();
    return closeOnce(server, async () => {
      await new Promise((resolve, reject) => {
        try {
          server.close((error) => {
            if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
            else resolve();
          });
        } catch (error) {
          if (error.code === 'ERR_SERVER_NOT_RUNNING') resolve();
          else reject(error);
        }
        if (typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
      });
    });
  }

  function closeDatabase() {
    return closeOnce(db, () => new Promise((resolve, reject) => {
      db.close((error) => error ? reject(error) : resolve());
    }));
  }

  function closeStore(store) {
    if (!store) return Promise.resolve();
    return closeOnce(store, () => store.close());
  }

  function closeSimulatorRouter() {
    return closeOnce(simulatorRouter, () => simulatorRouter.shutdown());
  }

  function closeSimulationWorkspace() {
    return closeOnce(simulationWorkspaceRouter, () => simulationWorkspaceRouter.closeSimulationApps());
  }

  async function cleanupStartupFailure() {
    state.shuttingDown = true;
    const failures = [];
    const phases = [
      [closeHttpsServer, closeSimulatorRouter, closeSimulationWorkspace],
      [closeDatabase],
      [() => closeStore(state.tabletStore), () => closeStore(state.accountStore)]
    ];
    for (const phase of phases) {
      const results = await Promise.allSettled(phase.map((cleanup) => Promise.resolve().then(cleanup)));
      failures.push(...results
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason));
    }
    if (failures.length) {
      throw new AggregateError(failures, 'Failed to clean up after server startup failure');
    }
  }

  function rollbackStartup() {
    if (!startupRollback) {
      startupRollback = cleanupStartupFailure();
    }
    return startupRollback;
  }

  async function startServer() {
    try {
      await initializeJudgeDatabase();
      state.accountStore = await createAccountSessions({ file: httpsConfig.accountDatabase });
      state.tabletStore = await createTabletStore({ file: `${httpsConfig.accountDatabase}.devices` });
      state.accountWeb = createAccountWeb({
        store: state.accountStore,
        config: httpsConfig,
        surface: activeSurface,
        tabletStore: state.tabletStore,
        getTabletContext
      });
      try {
        await primeGroupCacheFromDatabase();
      } catch (error) {
        logger.error('Failed to prime group cache from database:', error);
      }

      function listen(server, port) {
        return new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, () => {
            server.removeListener('error', reject);
            server.on('error', (error) => {
              logger.error('Server listener failed:', error);
              shutdownServer();
            });
            resolve();
          });
        });
      }

      state.httpsServer = https.createServer(httpsConfig.options, app);
      await listen(state.httpsServer, httpsPorts[activeSurface]);
      logger.log(`HTTPS entry: ${httpsOrigins(httpsConfig, activeSurface)[0]}${surfaceEntryPath}`);
      logger.log(`Server certificate expires: ${httpsConfig.certificateExpiresAt}`);
      logger.log('HTTPS-only: legacy HTTP listeners are disabled. Tablets require daily QR authorization.');
      if (process.connected) process.send({ type: 'server-ready' });
    } catch (error) {
      try {
        await rollbackStartup();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Server startup failed and cleanup was incomplete', {
          cause: cleanupError
        });
      }
      throw error;
    }
  }

  async function shutdownServer(restart = false) {
    if (state.shuttingDown) return;
    state.shuttingDown = true;
    logger.log(restart ? 'Restart requested: draining requests and saving simulator state...' : 'Shutting down tournament server...');
    try {
      await Promise.all([closeHttpsServer(), closeSimulatorRouter(), closeSimulationWorkspace()]);
      await closeDatabase();
      await Promise.all([closeStore(state.tabletStore), closeStore(state.accountStore)]);
      if (restart && process.connected) {
        process.send({ type: 'restart-ready' }, (error) => {
          if (error) {
            logger.error('Unable to notify launcher of restart:', error);
            process.exit(1);
          }
          process.exit(0);
        });
      } else {
        process.exit(0);
      }
    } catch (error) {
      logger.error('Graceful shutdown failed; automatic restart cancelled:', error);
      process.exitCode = 1;
    }
  }

  return { startServer, shutdownServer };
}

module.exports = { createServerLifecycle };
