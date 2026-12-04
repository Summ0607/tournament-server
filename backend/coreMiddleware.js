function registerCoreMiddleware(app, {
  express,
  state,
  simulationWorkspaceRouter,
  createJudgeManagementRouter,
  createServerControl
}) {
  app.use((_req, res, next) => {
    if (state.shuttingDown) return res.status(503).json({ error: 'Server is shutting down. Reconnect shortly.' });
    next();
  });
  app.use((req, res, next) => {
    if (!state.accountWeb) return res.status(503).json({ error: 'Server account setup is not ready.' });
    return state.accountWeb(req, res, next);
  });
  app.use(express.json({ limit: '50mb' }));
  app.use('/api', simulationWorkspaceRouter);
  app.use('/api', createJudgeManagementRouter());
  app.use('/api/server-control', createServerControl());
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ errors: ['payload: malformed JSON'] });
    }
    return next(err);
  });
}

module.exports = { registerCoreMiddleware };
