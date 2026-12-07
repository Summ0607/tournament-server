const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getJudgeDatabasePresence, getJudgeDatabaseRevision } = require('../db/judgeManagement');
const { APPROVAL_FILE } = require('./inHouseJudgeDbApproval');

function createEventManagementRouter({
  eventsRoot,
  activeEventFile,
  tournamentDbPath,
  defaultJudgeDatabase,
  judgeDatabaseFileForEvent,
  readActiveEvent,
  eventService,
  initializeDatabase,
  readAssignmentState,
  getTournamentReadinessSnapshot,
  readEventConfig,
  primeGroupCacheFromDatabase,
  writeJsonAtomicSync,
  importCSV,
  currentGroupStore,
  normalizeEventRingConfig,
  normalizeTournamentDays,
  normalizeTournamentScope,
  writeEventConfig,
  configurationStatus,
  resetRun
}) {
  const router = express.Router();
  function eventJudgeFile(eventName) {
    if (!judgeDatabaseFileForEvent) return defaultJudgeDatabase;
    if (typeof eventName !== 'string' || !eventName || eventName.length > 200 ||
        /[<>:"/\\|?*\x00-\x1F]/.test(eventName) || ['.', '..'].includes(eventName)) {
      throw Object.assign(new Error('A valid eventName is required.'), { statusCode: 400 });
    }
    return judgeDatabaseFileForEvent(eventName, readEventConfig(eventName));
  }

  router.post('/api/events/judge-database-approval', async (req, res) => {
    try {
      const eventName = String(req.body?.eventName || '').trim();
      if (!eventName || eventName.length > 200 ||
          /[<>:"/\\|?*\x00-\x1F]/.test(eventName) || ['.', '..'].includes(eventName)) {
        return res.status(400).json({ error: 'A valid eventName is required.' });
      }
      const account = res.locals.accountSession?.account;
      const roles = account?.roles || [];
      if (!roles.some((role) => ['administrator', 'judging-coordinator'].includes(role))) {
        return res.status(403).json({ error: 'Only Administrators and Judging Coordinators may approve the In-House Judge DB list.' });
      }
      const eventDir = path.join(eventsRoot, eventName);
      if (!fs.existsSync(path.join(eventDir, 'tournament.db'))) {
        return res.status(404).json({ error: 'Tournament database not found.' });
      }
      const config = readEventConfig(eventName);
      if (config.scope !== 'in-house') {
        return res.status(400).json({ error: 'The In-House Judge DB can only be approved for an In-House event.' });
      }
      if (configurationStatus(eventName).configurationLocked) {
        return res.status(409).json({ error: 'The event is already in operational use. Reset the run before approving a judge roster.' });
      }
      const judgeFile = judgeDatabaseFileForEvent
        ? judgeDatabaseFileForEvent(eventName, config) : defaultJudgeDatabase;
      const database = await getJudgeDatabasePresence(judgeFile);
      if (!database.exists || !database.count) {
        return res.status(409).json({ error: 'Populate the In-House Judge DB before approving its roster for this event.' });
      }
      const approvedAt = new Date().toISOString();
      const approval = {
        version: 1,
        eventName,
        judgeDatabaseRevision: await getJudgeDatabaseRevision(judgeFile),
        approvedBy: String(account.userId || account.username || '').trim(),
        approvedAt
      };
      if (!approval.approvedBy) {
        return res.status(403).json({ error: 'The authenticated account has no auditable user ID.' });
      }
      writeJsonAtomicSync(path.join(eventDir, APPROVAL_FILE), approval);
      return res.json({ approved: true, ...approval });
    } catch (error) {
      console.error('Unable to approve the In-House Judge DB list:', error);
      return res.status(error.statusCode || 500).json({
        error: error.statusCode ? error.message : 'Unable to approve the In-House Judge DB list. Check the server log.'
      });
    }
  });

  router.get('/api/events/readiness', async (req, res) => {
    try {
      const eventName = String((req.query || {}).eventName || '').trim();
      const snapshot = await getTournamentReadinessSnapshot({
        eventsRoot, eventName,
        judgeFile: eventJudgeFile(eventName),
        readEventConfig
      });
      return res.json({ ok: true, eventName, ...snapshot });
    } catch (err) {
      console.error('Failed to read tournament readiness:', err);
      return res.status(err.statusCode || 500).json({
        error: err.statusCode ? err.message : 'Failed to read tournament readiness'
      });
    }
  });

  router.post('/api/events/activate', async (req, res) => {
    const body = req.body || {};
    const eventName = String(body.eventName || '').trim();
    if (!eventName) {
      return res.status(400).json({ error: 'eventName is required' });
    }

    if (!fs.existsSync(eventsRoot)) {
      fs.mkdirSync(eventsRoot, { recursive: true });
    }

    const { eventDir, dbPath } = eventService.getEventPaths(eventName);
    if (!fs.existsSync(eventDir)) {
      return res.status(404).json({ error: `Event folder not found: ${eventName}` });
    }

    try {
      readAssignmentState(eventName);
      const snapshot = await getTournamentReadinessSnapshot({
        eventsRoot, eventName,
        judgeFile: eventJudgeFile(eventName),
        readEventConfig
      });
      const readiness = snapshot.readiness;
      const missing = readiness.filter((check) => !check.ready);
      if (!snapshot.judgeDatabaseAssessment.activationAllowed) {
        const databaseCheck = {
          key: 'judge-database',
          label: snapshot.judgeDatabaseAssessment.message,
          ready: false
        };
        missing.push(databaseCheck);
        readiness.push(databaseCheck);
      }
      if (missing.length) {
        const requirements = missing.map((check) => check.label.toLowerCase());
        return res.status(409).json({
          error: `Tournament is not ready for activation: ${requirements.join('; ')}.`,
          readiness
        });
      }
      await primeGroupCacheFromDatabase(eventName);
      writeJsonAtomicSync(activeEventFile, { activeEvent: eventName });
      return res.json({ ok: true, activeEvent: eventName, dbPath });
    } catch (err) {
      console.error('Failed to activate event:', err);
      return res.status(500).json({ error: 'Failed to activate event' });
    }
  });

  router.post('/api/events/import-csv', async (req, res) => {
    let tempCsvPath = '';
    try {
      const body = req.body || {};
      const csvFilePath = String(body.csvPath || '').trim();
      const csvText = typeof body.csvText === 'string' ? body.csvText : '';
      const csvName = path.basename(String(body.csvName || 'uploaded.csv').trim() || 'uploaded.csv').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
      const eventName = String(body.eventName || readActiveEvent() || '').trim();
      let importPath = csvFilePath;

      if (!csvFilePath && !csvText) {
        return res.status(400).json({ error: 'csvPath is required' });
      }

      if (csvText) {
        tempCsvPath = path.join(os.tmpdir(), `tournament-import-${Date.now()}-${csvName}`);
        fs.writeFileSync(tempCsvPath, csvText, 'utf8');
        importPath = tempCsvPath;
      }

      if (!fs.existsSync(importPath)) {
        if (tempCsvPath && fs.existsSync(tempCsvPath)) {
          fs.unlinkSync(tempCsvPath);
        }
        return res.status(404).json({ error: `CSV not found: ${csvFilePath}` });
      }

      const targetEventName = eventName || readActiveEvent();
      const targetDbPath = targetEventName
        ? eventService.getEventPaths(targetEventName).dbPath
        : tournamentDbPath;

      if (targetEventName && !fs.existsSync(path.dirname(targetDbPath))) {
        return res.status(404).json({ error: `Event folder not found: ${targetEventName}` });
      }

      if (!fs.existsSync(targetDbPath)) {
        await initializeDatabase(targetDbPath);
      }
      const tournamentDate = targetEventName ? readEventConfig(targetEventName).date : body.tournamentDate;
      const result = await importCSV(importPath, targetDbPath, { clearExisting: true, tournamentDate });
      currentGroupStore(targetEventName).clearGroups();
      return res.json({ ok: true, eventName: targetEventName || 'default', dbPath: targetDbPath, ...result });
    } catch (err) {
      console.error('Failed to import CSV for active event:', err);
      return res.status(err.statusCode || 500).json({ error: err.message || 'Failed to import CSV' });
    } finally {
      if (tempCsvPath && fs.existsSync(tempCsvPath)) {
        try {
          fs.unlinkSync(tempCsvPath);
        } catch (cleanupErr) {
          console.error('Failed to clean up temporary CSV:', cleanupErr);
        }
      }
    }
  });

  router.get(['/api/events/list', '/api/live-events/list'], (req, res) => {
    try {
      if (!fs.existsSync(eventsRoot)) {
        fs.mkdirSync(eventsRoot, { recursive: true });
        return res.json({ events: [] });
      }

      const items = fs.readdirSync(eventsRoot, { withFileTypes: true });
      const events = items
        .filter(dirent => dirent.isDirectory())
        .map(dirent => dirent.name)
        .sort((a, b) => a.localeCompare(b));

      return res.json({ events });
    } catch (err) {
      console.error('Failed to list events:', err);
      return res.status(500).json({ error: 'Failed to list events' });
    }
  });

  router.post('/api/events/create', (req, res) => {
    const body = req.body || {};
    const eventName = String(body.eventName || '').trim();
    const eventConfig = {
      scope: body.scope,
      name: String(body.name || body.eventName || '').trim(),
      location: String(body.location || '').trim(),
      date: String(body.date || '').trim(),
      tournamentDays: body.tournamentDays,
      ringConfigX: body.ringConfigX,
      ringConfigY: body.ringConfigY
    };

    if (!eventName) {
      return res.status(400).json({ error: 'eventName is required' });
    }

    const { eventDir, dbPath, resultsDir } = eventService.getEventPaths(eventName);

    try {
      if (fs.existsSync(eventDir)) {
        return res.status(409).json({ error: `Event already exists: ${eventName}` });
      }

      Object.assign(eventConfig, normalizeEventRingConfig(eventConfig));
      eventConfig.tournamentDays = normalizeTournamentDays(eventConfig.tournamentDays);
      eventConfig.scope = normalizeTournamentScope(eventConfig.scope);
      fs.mkdirSync(eventDir, { recursive: true });
      fs.mkdirSync(resultsDir, { recursive: true });
      currentGroupStore(eventName).clearGroups();
      writeEventConfig(eventName, {
        ...eventConfig,
        name: eventConfig.name || eventName
      });

      initializeDatabase(dbPath)
        .then(() => {
          readAssignmentState(eventName);
          return res.json({
            ok: true,
            eventName,
            dbPath,
            eventConfig: readEventConfig(eventName)
          });
        })
        .catch((err) => {
          console.error('Failed to create event database:', err);
          return res.status(500).json({ error: 'Failed to initialize event database' });
        });

      return;
    } catch (err) {
      console.error('Failed to create event:', err);
      return res.status(err.statusCode || 500).json({ error: err.statusCode === 400 ? err.message : 'Failed to create event' });
    }
  });

  router.get('/api/events/config', (req, res) => {
    try {
      const eventName = String((req.query || {}).eventName || '').trim();
      if (!eventName) {
        return res.status(400).json({ error: 'eventName is required' });
      }

      const { eventDir, dbPath } = eventService.getEventPaths(eventName);
      if (!fs.existsSync(eventDir)) {
        return res.status(404).json({ error: `Event folder not found: ${eventName}` });
      }

      return res.json({
        ok: true,
        eventConfig: readEventConfig(eventName),
        ...configurationStatus(eventName),
        dbExists: fs.existsSync(dbPath)
      });
    } catch (err) {
      console.error('Failed to read event config:', err);
      return res.status(500).json({ error: 'Failed to read event config' });
    }
  });

  router.post('/api/events/modify', (req, res) => {
    const body = req.body || {};
    const eventName = String(body.eventName || '').trim();

    if (!eventName) {
      return res.status(400).json({ error: 'eventName is required' });
    }

    const { eventDir } = eventService.getEventPaths(eventName);
    if (!fs.existsSync(eventDir)) {
      return res.status(404).json({ error: `Event folder not found: ${eventName}` });
    }

    try {
      const currentConfig = readEventConfig(eventName);
      const updatedConfig = writeEventConfig(eventName, {
        scope: Object.hasOwn(body, 'scope') ? normalizeTournamentScope(body.scope) : currentConfig.scope,
        name: String(body.name ?? currentConfig.name ?? eventName).trim() || eventName,
        location: String(body.location ?? currentConfig.location ?? '').trim(),
        date: String(body.date ?? currentConfig.date ?? '').trim(),
        tournamentDays: body.tournamentDays ?? currentConfig.tournamentDays,
        ringConfigX: body.ringConfigX ?? currentConfig.ringConfigX,
        ringConfigY: body.ringConfigY ?? currentConfig.ringConfigY,
        createdAt: currentConfig.createdAt || ''
      });
      return res.json({ ok: true, eventName, eventConfig: updatedConfig });
    } catch (err) {
      console.error('Failed to modify event:', err);
      return res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Failed to modify event' });
    }
  });

  router.post('/api/events/delete', (req, res) => {
    const body = req.body || {};
    const eventName = String(body.eventName || '').trim();

    if (!eventName) {
      return res.status(400).json({ error: 'eventName is required' });
    }

    const { eventDir } = eventService.getEventPaths(eventName);

    try {
      if (!fs.existsSync(eventDir)) {
        return res.status(404).json({ error: `Event folder not found: ${eventName}` });
      }

      fs.rmSync(eventDir, { recursive: true, force: true });

      if (readActiveEvent().toLowerCase() === eventName.toLowerCase()) {
        if (fs.existsSync(activeEventFile)) {
          fs.unlinkSync(activeEventFile);
        }
        currentGroupStore().clearGroups();
      }

      return res.json({ ok: true, eventName });
    } catch (err) {
      console.error('Failed to delete event:', err);
      return res.status(500).json({ error: 'Failed to delete event' });
    }
  });

  router.post('/api/events/reset', async (req, res) => {
    const body = req.body || {};
    try {
      const result = await eventService.resetEvent(body.eventName);
      return res.json(result);
    } catch (err) {
      const statusCode = err.statusCode || 500;
      console.error('Failed to reset event:', err);
      return res.status(statusCode).json({ error: err.message || 'Failed to reset event' });
    }
  });

  router.post('/api/events/reset-run', (req, res) => {
    const eventName = String(req.body?.eventName || '').trim();
    if (!eventName || req.body?.confirm !== true) {
      return res.status(400).json({ error: 'eventName and confirm: true are required. Stop tablet activity before resetting a run.' });
    }
    if (!fs.existsSync(eventService.getEventPaths(eventName).eventDir)) {
      return res.status(404).json({ error: `Event folder not found: ${eventName}` });
    }
    try {
      return res.json({ ok: true, eventName, ...resetRun(eventName) });
    } catch (error) {
      console.error('Failed to reset event run:', error);
      return res.status(500).json({ error: 'Failed to reset event run. Check the server log before retrying.' });
    }
  });

  return router;
}

module.exports = { createEventManagementRouter };
