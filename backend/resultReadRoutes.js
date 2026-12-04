const express = require('express');

function createResultReadRouter({ resultPacketStore }) {
  const router = express.Router();

  router.get('/api/results', (req, res) => {
    try {
      return res.json(resultPacketStore.listSummaries());
    } catch (err) {
      console.error('Failed to list result records:', err);
      return res.status(500).json({ error: 'Failed to list result records' });
    }
  });

  router.get('/api/results/group/:groupId', (req, res) => {
    try {
      const records = resultPacketStore.findByGroupId(String(req.params.groupId || '').trim());
      if (!records.length) {
        return res.status(404).json({ error: `Result not found for group: ${req.params.groupId}` });
      }
      return res.json(records);
    } catch (err) {
      console.error('Failed to load group result history:', err);
      return res.status(500).json({ error: 'Failed to load group result history' });
    }
  });

  router.get('/api/results/:serverRecordId', (req, res) => {
    try {
      const record = resultPacketStore.get(String(req.params.serverRecordId || '').trim());
      if (!record) {
        return res.status(404).json({ error: `Result not found: ${req.params.serverRecordId}` });
      }
      return res.json(record);
    } catch (err) {
      console.error('Failed to load result record:', err);
      return res.status(500).json({ error: 'Failed to load result record' });
    }
  });

  return router;
}

module.exports = { createResultReadRouter };
