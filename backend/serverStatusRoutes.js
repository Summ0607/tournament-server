const express = require('express');
const fs = require('node:fs');
const path = require('node:path');

function createServerStatusRouter({ eventsRoot, readActiveEvent }) {
  const router = express.Router();

  router.get('/api/health', (req, res) => {
    res.json({ ok: true, message: 'Group server is running' });
  });

  router.get('/api/events/active', (req, res) => {
    try {
      const activeEvent = readActiveEvent();
      const dbPath = activeEvent ? path.join(eventsRoot, activeEvent, 'tournament.db') : '';
      return res.json({
        activeEvent,
        dbExists: !!(activeEvent && fs.existsSync(dbPath))
      });
    } catch (err) {
      console.error('Failed to read active event:', err);
      return res.status(500).json({
        error: 'Failed to read active event'
      });
    }
  });

  return router;
}

module.exports = { createServerStatusRouter };
