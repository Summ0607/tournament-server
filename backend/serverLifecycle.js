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
  async function startServer() {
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

    try {
      state.httpsServer = https.createServer(httpsConfig.options, app);
      await listen(state.httpsServer, httpsPorts[activeSurface]);
      logger.log(`HTTPS entry: ${httpsOrigins(httpsConfig, activeSurface)[0]}${surfaceEntryPath}`);
      logger.log(`Server certificate expires: ${httpsConfig.certificateExpiresAt}`);
      logger.log('HTTPS-only: legacy HTTP listeners are disabled. Tablets require daily QR authorization.');
      if (process.connected) process.send({ type: 'server-ready' });
    } catch (error) {
      await Promise.all([state.httpsServer].filter((server) => server?.listening)
        .map((server) => new Promise((resolve) => server.close(resolve))));
      throw error;
    }
  }

  async function shutdownServer(restart = false) {
    if (state.shuttingDown) return;
    state.shuttingDown = true;
    logger.log(restart ? 'Restart requested: draining requests and saving simulator state...' : 'Shutting down tournament server...');
    try {
      const drained = Promise.all([state.httpsServer].filter((server) => server?.listening)
        .map((server) => new Promise((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
          server.closeIdleConnections();
        })));
      await Promise.all([drained, simulatorRouter.shutdown(), simulationWorkspaceRouter.closeSimulationApps()]);
      await simulatorRouter.shutdown();
      await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
      if (state.tabletStore) await state.tabletStore.close();
      if (state.accountStore) await state.accountStore.close();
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
