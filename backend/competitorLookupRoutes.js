const express = require('express');
const sqlite3 = require('sqlite3').verbose();

function createCompetitorLookupRouter({ createCompetitorStore, resolveEventDbPath }) {
  const router = express.Router();

  router.get('/api/competitors', async (req, res) => {
    try {
      const requestedEventName = String((req.query || {}).eventName || '').trim();
      const activeDbPath = resolveEventDbPath(requestedEventName, { strict: !!requestedEventName });
      const activeCompetitorStore = createCompetitorStore(activeDbPath);
      const competitors = await activeCompetitorStore.loadCompetitors();
      res.json(competitors);
    } catch (err) {
      console.error('Error loading competitors:', err);
      res.status(500).json({ error: 'Failed to load competitors' });
    }
  });

  router.get('/api/competitors/table', (req, res) => {
    const requestedEventName = String((req.query || {}).eventName || '').trim();
    const activeDbPath = resolveEventDbPath(requestedEventName, { strict: !!requestedEventName });
    const activeDb = new sqlite3.Database(activeDbPath, sqlite3.OPEN_READONLY, (openErr) => {
      if (openErr) {
        console.error(openErr);
        return res.status(500).json({ error: 'Database error' });
      }
    });

    activeDb.all('SELECT * FROM competitors', [], (err, rows) => {
      activeDb.close();

      if (err) {
        console.error(err);
        return res.status(500).json({ error: 'Database error' });
      }

      const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
      return res.json({ headers, rows });
    });
  });

  router.get('/search', (req, res) => {
    const firstName = String(req.query.firstName || req.query.name || '').trim();
    const lastName = String(req.query.lastName || '').trim();
    const associationNumber = String(req.query.associationNumber || '').trim();
    const groupDivisionNumber = String(req.query.groupDivisionNumber || '').trim();
    const rank = String(req.query.rank || '').trim();
    const requestedEventName = String(req.query.eventName || '').trim();
    const activeDbPath = resolveEventDbPath(requestedEventName, { strict: !!requestedEventName });
    const activeDb = new sqlite3.Database(activeDbPath, sqlite3.OPEN_READONLY, (openErr) => {
      if (openErr) {
        console.error(openErr);
        return res.status(500).json({ error: 'Database search failed.' });
      }
    });

    const clauses = [];
    const params = [];

    if (firstName) {
      clauses.push('firstName LIKE ?');
      params.push(`${firstName}%`);
    }
    if (lastName) {
      clauses.push('lastName LIKE ?');
      params.push(`${lastName}%`);
    }
    if (associationNumber) {
      clauses.push('associationNumber = ?');
      params.push(associationNumber);
    }
    if (groupDivisionNumber) {
      const parsedGroupDivision = Number.parseInt(groupDivisionNumber, 10);
      if (Number.isFinite(parsedGroupDivision)) {
        clauses.push('groupDivisionNumber = ?');
        params.push(parsedGroupDivision);
      }
    }
    if (rank) {
      clauses.push('rank = ?');
      params.push(rank);
    }

    const sql = clauses.length
      ? `SELECT * FROM competitors WHERE ${clauses.join(' AND ')} ORDER BY lastName ASC, firstName ASC, id ASC`
      : 'SELECT * FROM competitors ORDER BY lastName ASC, firstName ASC, id ASC LIMIT 0';

    activeDb.all(sql, params, (err, rows) => {
      activeDb.close();

      if (err) {
        console.error('Search error:', err);
        return res.status(500).json({ error: 'Database search failed.' });
      }
      return res.json(rows);
    });
  });

  return router;
}

module.exports = { createCompetitorLookupRouter };
