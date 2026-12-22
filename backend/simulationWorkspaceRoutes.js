const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const {
  generateSimulationSetup, SIMULATION_JUDGE_POOL_REFERENCE_DATE,
  DEFAULT_SIMULATION_JUDGE_COUNT, MAX_SIMULATION_JUDGE_COUNT,
  MAX_SIMULATION_COMPETITORS
} = require('./simulatorSetupGenerator');
const { buildPreparationFiles, writeCsvFiles } = require('./simulatorSetupCsvExport');
const { createSimulationApp, initializeSimulation } = require('./judgeSimulation');
const { applyExperiencePayload } = require('./judgeSimulationData');
const { writeJsonAtomicSync } = require('./atomicJsonFile');
const { validDate } = require('./tournamentAge');
const { loadGroupsFromDatabase } = require('./savedGroupDatabase');

const ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MAX_ACTIVE_WORKSPACES = 5;
const DEFAULT_SIMULATION_JUDGE_DATABASE = path.join(__dirname, '..', 'simulation-judge-management-data', 'judges.db');
const DEFAULT_IN_HOUSE_JUDGE_DATABASE = path.join(__dirname, '..', 'in-house-judge-management-data', 'judges.db');

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return server;
}

function isWorkspaceApiPath(pathname) {
  return /^\/(?:simulator|simulation|judge-management|judge-management-import|judge-management-settings|volunteers|ring-judges|judge-assignments|competitors|groups|divisions|tournament-results)(?:\/|$)/.test(pathname) ||
    pathname === '/events/list' || pathname === '/events/active' || pathname === '/events/config';
}

function createSimulationWorkspaceRouter({
  root,
  judgeDatabaseFile = DEFAULT_SIMULATION_JUDGE_DATABASE,
  inHouseJudgeDatabaseFile = DEFAULT_IN_HOUSE_JUDGE_DATABASE,
  inHouseFeatureStore
}) {
  const router = express.Router();
  const workspaceRoot = path.resolve(root);
  const sharedJudgeFile = path.resolve(judgeDatabaseFile);
  const inHouseJudgeFile = path.resolve(inHouseJudgeDatabaseFile);
  const apps = new Map();
  router.use(express.json({ limit: '5mb' }));
  fs.mkdirSync(workspaceRoot, { recursive: true });

  function tournamentRunDirectories(directory) {
    const runsRoot = path.join(directory, 'judge-simulation', 'simulator-runs');
    if (!fs.existsSync(runsRoot)) return [];
    return fs.readdirSync(runsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(runsRoot, entry.name))
      .filter((runDirectory) => fs.existsSync(path.join(runDirectory, 'manifest.json')));
  }

  function hasTournamentRuns(directory) {
    return tournamentRunDirectories(directory).length > 0;
  }

  function canDeleteWorkspace(item) {
    if (apps.has(item.id)) return false;
    return !hasActiveTournamentRuns(item.directory);
  }

  function hasActiveTournamentRuns(directory) {
    return tournamentRunDirectories(directory).some((runDirectory) => {
      const status = JSON.parse(fs.readFileSync(path.join(runDirectory, 'manifest.json'), 'utf8')).status;
      return ['running', 'paused', 'day-break'].includes(status);
    });
  }

  function hasAnyActiveTournamentRuns() {
    return fs.readdirSync(workspaceRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && ID_PATTERN.test(entry.name))
      .some((entry) => hasActiveTournamentRuns(path.join(workspaceRoot, entry.name)));
  }

  function discardLegacyJudgeDatabases() {
    const suffixes = ['', '-wal', '-shm', '-journal'];
    for (const entry of fs.readdirSync(workspaceRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !ID_PATTERN.test(entry.name)) continue;
      const legacyFile = path.join(workspaceRoot, entry.name, 'judge-simulation', 'judges.db');
      for (const suffix of suffixes) {
        const file = `${legacyFile}${suffix}`;
        if (fs.existsSync(file)) fs.rmSync(file);
      }
    }
  }

  function ensureNoOpenWorkspaces(action) {
    if (apps.size) {
      throw Object.assign(new Error(`Close all simulation workspaces before ${action}.`), { statusCode: 409 });
    }
    if (hasAnyActiveTournamentRuns()) {
      throw Object.assign(new Error(`Stop every simulated tournament before ${action}.`), { statusCode: 409 });
    }
  }

  function workspace(id) {
    if (!ID_PATTERN.test(String(id || ''))) throw Object.assign(new Error('Simulation workspace not found.'), { statusCode: 404 });
    const directory = path.join(workspaceRoot, id);
    const manifestFile = path.join(directory, 'workspace.json');
    if (!fs.existsSync(manifestFile)) throw Object.assign(new Error('Simulation workspace not found.'), { statusCode: 404 });
    return { id, directory, manifest: JSON.parse(fs.readFileSync(manifestFile, 'utf8')) };
  }

  function list() {
    return fs.readdirSync(workspaceRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && ID_PATTERN.test(entry.name))
      .flatMap((entry) => {
        let item;
        try {
          item = workspace(entry.name);
        } catch (error) {
          if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
          throw error;
        }
        return [{ ...item.manifest, running: apps.has(item.id),
          hasTournamentRuns: hasTournamentRuns(item.directory),
          canDelete: canDeleteWorkspace(item) }];
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  function workspaceUrl(id) {
    return `/tournament-management/?view=simulator&simulationWorkspaceId=${encodeURIComponent(id)}`;
  }

  function ensureApp(item) {
    if (apps.has(item.id)) return apps.get(item.id);
    if (!fs.existsSync(sharedJudgeFile)) {
      throw Object.assign(new Error('Set up the shared Simulation Judge DB in Judge Management before opening this simulation workspace.'), { statusCode: 409 });
    }
    if (apps.size >= MAX_ACTIVE_WORKSPACES) {
      throw Object.assign(new Error(`Close or stop one of the ${MAX_ACTIVE_WORKSPACES} active simulation workspaces before opening another.`), { statusCode: 409 });
    }
    const app = createSimulationApp(path.join(item.directory, 'judge-simulation'), {
      embedded: true, judgeFile: sharedJudgeFile
    });
    apps.set(item.id, app);
    return app;
  }

  router.use((req, res, next) => {
    const id = req.get('x-simulation-workspace');
    if (!id || !isWorkspaceApiPath(req.path)) return next();
    try {
      const app = ensureApp(workspace(id));
      const originalUrl = req.url;
      req.url = `/api${originalUrl}`;
      app.handle(req, res, (error) => {
        req.url = originalUrl;
        if (error) next(error);
      });
    } catch (error) {
      if (!error.statusCode) console.error('Unable to route simulation workspace request:', error);
      res.status(error.statusCode || 500).json({
        error: error.statusCode ? error.message : 'Unable to route simulation workspace request.'
      });
    }
  });

  async function request(base, endpoint, body) {
    const response = await fetch(`${base}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Simulation setup failed (${response.status}).`);
    return result;
  }

  router.get('/simulation-workspaces', async (_req, res) => {
    try {
      const workspaces = await Promise.all(list().map(async (item) => {
        const eventDatabase = path.join(workspaceRoot, item.id, 'judge-simulation',
          'events', item.name, 'tournament.db');
        const groups = await loadGroupsFromDatabase(eventDatabase);
        return { ...item, divisionCount: groups.length };
      }));
      res.json({ workspaces });
    }
    catch (error) {
      console.error('Unable to list simulation workspaces:', error);
      res.status(500).json({ error: 'Unable to list simulation workspaces. Check the server log.' });
    }
  });

  router.post('/simulation-workspaces/:id/open', async (req, res) => {
    try {
      const item = workspace(req.params.id);
      ensureApp(item);
      res.json({ url: workspaceUrl(item.id) });
    } catch (error) {
      if (!error.statusCode) console.error('Unable to open simulation workspace:', error);
      res.status(error.statusCode || 500).json({
        error: error.statusCode ? error.message : 'Unable to open the simulation workspace. Check the server log.'
      });
    }
  });

  router.post('/simulation-workspaces/:id/stop', async (req, res) => {
    try {
      const item = workspace(req.params.id);
      const app = apps.get(item.id);
      const wasRunning = Boolean(app);
      if (hasActiveTournamentRuns(item.directory) || app?.locals.hasActiveSimulatorRuns?.()) {
        throw Object.assign(new Error('Stop or complete the active tournament run in Tournament Simulator before closing this workspace.'), { statusCode: 409 });
      }
      if (app) await app.locals.shutdownSimulation?.();
      apps.delete(item.id);
      res.json({ stopped: wasRunning });
    } catch (error) {
      if (!error.statusCode) console.error('Unable to stop simulation workspace:', error);
      res.status(error.statusCode || 500).json({
        error: error.statusCode ? error.message : 'Unable to stop the simulation workspace. Check the server log.'
      });
    }
  });

      router.get('/judge-management-environment', (_req, res) => {
        try {
          const status = {
            simulationConfigured: fs.existsSync(sharedJudgeFile),
            inHouseConfigured: fs.existsSync(inHouseJudgeFile)
          };
          const roles = res.locals.accountSession?.account?.roles || [];
          const setupOnly = roles.includes('event-coordinator') &&
            !roles.some((role) => ['administrator', 'judging-coordinator'].includes(role));
          if (setupOnly) {
            return res.json({
              inHouseConfigured: status.inHouseConfigured,
              ...(inHouseFeatureStore ? {
                inHouseFeature: (({ enabled, approvalRequired, revision }) =>
                  ({ enabled, approvalRequired, revision }))(inHouseFeatureStore.get())
              } : {})
            });
          }
          if (inHouseFeatureStore) status.inHouseFeature = inHouseFeatureStore.get();
          return res.json(status);
        } catch (error) {
          console.error('Unable to read Judge Management environment status:', error);
          return res.status(error.statusCode || 500).json({
            error: error.statusCode ? error.message : 'Unable to read Judge Management environment status.'
          });
        }
      });

      router.post('/judge-management-environment/simulation', async (req, res) => {
        let stagingFile = '';
        let stagingDirectory = '';
        let server;
        let simulationApp;
        try {
          ensureNoOpenWorkspaces('setting up the Simulation Judge DB');
          if (fs.existsSync(sharedJudgeFile)) {
            throw Object.assign(new Error('The Simulation Judge DB already exists. Delete it before setting up a replacement.'), { statusCode: 409 });
          }
          const date = req.body?.date;
          try { validDate(date); } catch (error) { throw Object.assign(error, { statusCode: 400 }); }
          if (date < SIMULATION_JUDGE_POOL_REFERENCE_DATE) {
            throw Object.assign(new Error(`Simulation Judge DB date must be on or after ${SIMULATION_JUDGE_POOL_REFERENCE_DATE}.`), { statusCode: 400 });
          }
          const judgePoolCount = req.body?.judgeCount ?? DEFAULT_SIMULATION_JUDGE_COUNT;
          if (!Number.isSafeInteger(judgePoolCount) || judgePoolCount < 1 || judgePoolCount > MAX_SIMULATION_JUDGE_COUNT) {
            throw Object.assign(new Error(`Simulation Judge DB size must be an integer from 1 to ${MAX_SIMULATION_JUDGE_COUNT}.`), { statusCode: 400 });
          }

          const setup = generateSimulationSetup({
            eventDate: date,
            seed: 'simulation-shared-judge-pool-v1',
            competitorCount: 1,
            judgePoolCount
          });
          const { files } = buildPreparationFiles(setup);
          const id = crypto.randomUUID();
          fs.mkdirSync(path.dirname(sharedJudgeFile), { recursive: true });
          stagingFile = `${sharedJudgeFile}.${id}.tmp`;
          stagingDirectory = path.join(path.dirname(sharedJudgeFile), `.simulation-judge-setup-${id}`);
          await initializeSimulation(stagingDirectory, date, { empty: true, judgeFile: stagingFile });
          simulationApp = createSimulationApp(stagingDirectory, { judgeFile: stagingFile });
          server = await listen(simulationApp);
          const base = `http://127.0.0.1:${server.address().port}`;
          const currentRosterResponse = await fetch(`${base}/api/judge-management`);
          const currentRoster = await currentRosterResponse.json();
          if (!currentRosterResponse.ok || currentRoster.simulationMode !== true ||
              !Number.isSafeInteger(currentRoster.revision) || currentRoster.judges.length) {
            throw new Error(currentRoster.error || 'Unable to verify the empty Simulation Judge DB.');
          }
          const imported = await request(base, '/api/judge-management-import', {
            revision: currentRoster.revision, csv: files['judges.csv']
          });
          if (imported.added !== setup.judges.length || imported.updated !== 0) {
            throw new Error(`Judge import receipt mismatch: expected ${setup.judges.length} new judges.`);
          }
          const experience = await applyExperiencePayload(base, JSON.parse(files['experience-api.json']), {
            verifyImportedExperience: true
          });
          if (experience.added !== setup.priorExperience.length) {
            throw new Error(`Experience import receipt mismatch: expected ${setup.priorExperience.length} baseline records.`);
          }
          if (experience.verified !== setup.priorExperience.length) {
            throw new Error(`Experience verification receipt mismatch: expected ${setup.priorExperience.length} verified baseline records.`);
          }
          await simulationApp.locals.shutdownSimulation?.();
          await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
          server = null;
          for (const suffix of ['-wal', '-shm', '-journal']) {
            if (fs.existsSync(`${stagingFile}${suffix}`)) fs.rmSync(`${stagingFile}${suffix}`);
          }
          fs.renameSync(stagingFile, sharedJudgeFile);
          stagingFile = '';
          discardLegacyJudgeDatabases();
          res.status(201).json({
            simulationConfigured: true,
            judgeCount: imported.added,
            priorExperienceCount: experience.added,
            verifiedPriorExperienceCount: experience.verified,
            date
          });
        } catch (error) {
          if (server) {
            await simulationApp?.locals.shutdownSimulation?.();
            await new Promise((resolve) => server.close(resolve));
          }
          if (!error.statusCode) console.error('Unable to set up the shared Simulation Judge DB:', error);
          res.status(error.statusCode || 500).json({
            error: error.statusCode ? error.message : 'Unable to set up the Simulation Judge DB. Check the server log.'
          });
        } finally {
          if (stagingFile) {
            for (const suffix of ['', '-wal', '-shm', '-journal']) {
              if (fs.existsSync(`${stagingFile}${suffix}`)) fs.rmSync(`${stagingFile}${suffix}`);
            }
          }
          if (stagingDirectory && fs.existsSync(stagingDirectory)) {
            fs.rmSync(stagingDirectory, { recursive: true, force: true });
          }
        }
      });

      router.delete('/judge-management-environment/simulation', (req, res) => {
        try {
          ensureNoOpenWorkspaces('deleting the Simulation Judge DB');
          if (req.body?.confirmation !== 'DELETE SIMULATION JUDGE DATABASE') {
            throw Object.assign(new Error('Type DELETE SIMULATION JUDGE DATABASE to confirm.'), { statusCode: 400 });
          }
          if (!fs.existsSync(sharedJudgeFile)) {
            throw Object.assign(new Error('The Simulation Judge DB is not set up.'), { statusCode: 404 });
          }
          for (const suffix of ['', '-wal', '-shm', '-journal']) {
            const file = `${sharedJudgeFile}${suffix}`;
            if (fs.existsSync(file)) fs.rmSync(file);
          }
          res.json({ deleted: true });
        } catch (error) {
          if (!error.statusCode) console.error('Unable to delete the shared Simulation Judge DB:', error);
          res.status(error.statusCode || 500).json({
            error: error.statusCode ? error.message : 'Unable to delete the Simulation Judge DB. Check the server log.'
          });
        }
      });

  router.put('/simulation-workspaces/:id/settings', (req, res) => {
    let originalDirectory = '';
    let targetDirectory = '';
    let workspaceFile = '';
    let originalConfig;
    let originalManifest;
    let moved = false;
    let configWritten = false;
    let manifestWritten = false;
    try {
      const item = workspace(req.params.id);
      workspaceFile = path.join(item.directory, 'workspace.json');
      if (hasActiveTournamentRuns(item.directory)) {
        throw Object.assign(new Error('Stop or complete the active tournament run before editing workspace settings.'), { statusCode: 409 });
      }
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
          Object.keys(req.body).some((field) => !['name', 'scope', 'tournamentDays'].includes(field))) {
        throw Object.assign(new Error('Only event name, event type, and tournament days can be edited. Create a new workspace to change the date, competitor count, or ring allocation.'), { statusCode: 400 });
      }
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,79}$/.test(name) ||
          /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name)) {
        throw Object.assign(new Error('Use an event name of 1-80 letters, numbers, spaces, underscores or hyphens.'), { statusCode: 400 });
      }
      const scope = req.body?.scope;
      if (!['regional', 'national', 'world', 'in-house'].includes(scope)) {
        throw Object.assign(new Error('Select an event type.'), { statusCode: 400 });
      }
      const tournamentDays = req.body?.tournamentDays;
      if (![1, 2].includes(tournamentDays)) {
        throw Object.assign(new Error('Select one or two tournament days.'), { statusCode: 400 });
      }
      const eventsRoot = path.join(item.directory, 'judge-simulation', 'events');
      originalDirectory = path.join(eventsRoot, item.manifest.name);
      targetDirectory = path.join(eventsRoot, name);
      const configFile = path.join(originalDirectory, 'event-config.json');
      if (!fs.existsSync(configFile)) {
        throw Object.assign(new Error('The isolated event configuration was not found.'), { statusCode: 404 });
      }
      if (name !== item.manifest.name) {
        if (name.toLowerCase() === item.manifest.name.toLowerCase()) {
          throw Object.assign(new Error('Change more than capitalization when renaming an event.'), { statusCode: 400 });
        }
        if (fs.existsSync(targetDirectory)) {
          throw Object.assign(new Error('An isolated event with this name already exists.'), { statusCode: 409 });
        }
      }
      originalConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      originalManifest = item.manifest;
      const updatedConfig = {
        ...originalConfig,
        eventName: name,
        name,
        scope,
        sanctioned: scope !== 'in-house',
        tournamentDays,
        updatedAt: new Date().toISOString()
      };
      const updatedManifest = { ...originalManifest, name, scope, tournamentDays };
      if (name !== originalManifest.name) {
        fs.renameSync(originalDirectory, targetDirectory);
        moved = true;
      } else {
        targetDirectory = originalDirectory;
      }
      writeJsonAtomicSync(path.join(targetDirectory, 'event-config.json'), updatedConfig);
      configWritten = true;
      writeJsonAtomicSync(path.join(item.directory, 'workspace.json'), updatedManifest);
      manifestWritten = true;
      res.json({
        workspace: {
          ...updatedManifest,
          running: apps.has(item.id),
          hasTournamentRuns: hasTournamentRuns(item.directory),
          canDelete: canDeleteWorkspace(item)
        }
      });
    } catch (error) {
      try {
        if (manifestWritten && originalManifest) {
          writeJsonAtomicSync(workspaceFile, originalManifest);
        }
        if (moved) fs.renameSync(targetDirectory, originalDirectory);
        if (configWritten && originalConfig) {
          writeJsonAtomicSync(path.join(originalDirectory, 'event-config.json'), originalConfig);
        }
      } catch (rollbackError) {
        console.error('Unable to roll back simulation workspace settings:', rollbackError);
      }
      if (!error.statusCode) console.error('Unable to update simulation workspace settings:', error);
      res.status(error.statusCode || 500).json({
        error: error.statusCode ? error.message : 'Unable to update simulation workspace settings. Check the server log.'
      });
    }
  });

  router.delete('/simulation-workspaces/:id', (req, res) => {
    try {
      const item = workspace(req.params.id);
      if (apps.has(item.id)) {
        throw Object.assign(new Error('Close the simulation workspace before deleting it.'), { statusCode: 409 });
      }
      if (!canDeleteWorkspace(item)) {
        throw Object.assign(new Error('Stop every simulated tournament before deleting the simulation workspace.'), { statusCode: 409 });
      }
      fs.rmSync(item.directory, { recursive: true, force: false });
      apps.delete(item.id);
      res.json({ deleted: true });
    } catch (error) {
      if (!error.statusCode) console.error('Unable to delete simulation workspace:', error);
      res.status(error.statusCode || 500).json({
        error: error.statusCode ? error.message : 'Unable to delete the simulation workspace. Check the server log.'
      });
    }
  });

  router.post('/simulation-workspaces', async (req, res) => {
    let directory = '';
    let server;
    let simulationApp;
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,79}$/.test(name) ||
          /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name)) {
        throw Object.assign(new Error('Use an event name of 1-80 letters, numbers, spaces, underscores or hyphens.'), { statusCode: 400 });
      }
      const location = typeof req.body?.location === 'string' ? req.body.location.trim() : '';
      if (location.length > 120) {
        throw Object.assign(new Error('Location must be 120 characters or fewer.'), { statusCode: 400 });
      }
      const eventDate = req.body?.eventDate;
      if (typeof eventDate !== 'string' || eventDate < SIMULATION_JUDGE_POOL_REFERENCE_DATE) {
        throw Object.assign(new Error(`Simulation event date must be on or after ${SIMULATION_JUDGE_POOL_REFERENCE_DATE}.`), { statusCode: 400 });
      }
      try { validDate(eventDate); } catch (error) { throw Object.assign(error, { statusCode: 400 }); }
      const competitorCount = req.body?.competitorCount;
      if (!Number.isSafeInteger(competitorCount) || competitorCount < 1 || competitorCount > MAX_SIMULATION_COMPETITORS) {
        throw Object.assign(new Error(`Competitor count must be between 1 and ${MAX_SIMULATION_COMPETITORS}.`), { statusCode: 400 });
      }
      if (!['regional', 'national', 'world', 'in-house'].includes(req.body?.scope)) {
        throw Object.assign(new Error('Select an event scope.'), { statusCode: 400 });
      }
      if (![1, 2].includes(req.body?.tournamentDays)) {
        throw Object.assign(new Error('Select one or two tournament days.'), { statusCode: 400 });
      }
      if (!fs.existsSync(sharedJudgeFile)) {
        throw Object.assign(new Error('Set up the shared Simulation Judge DB in Judge Management before creating a simulation event.'), { statusCode: 409 });
      }

      const id = crypto.randomUUID();
      directory = path.join(workspaceRoot, id);
      fs.mkdirSync(directory);
      const simulationDirectory = path.join(directory, 'judge-simulation');
      await initializeSimulation(simulationDirectory, eventDate, {
        empty: true, judgeFile: sharedJudgeFile, initializeDatabase: false
      });
      simulationApp = createSimulationApp(simulationDirectory, { judgeFile: sharedJudgeFile });
      server = await listen(simulationApp);
      server.shutdownSimulation = simulationApp.locals.shutdownSimulation;
      server.hasActiveSimulatorRuns = simulationApp.locals.hasActiveSimulatorRuns;
      const base = `http://127.0.0.1:${server.address().port}`;
      const currentRosterResponse = await fetch(`${base}/api/judge-management`);
      const currentRoster = await currentRosterResponse.json();
      if (!currentRosterResponse.ok || !Number.isSafeInteger(currentRoster.revision)) {
        throw new Error(currentRoster.error || 'Unable to read the isolated Judge Management revision.');
      }
      if (currentRoster.simulationMode !== true || !currentRoster.judges.length) {
        throw new Error(currentRoster.error || 'The shared Simulation Judge DB does not contain a judge pool.');
      }
      const setup = generateSimulationSetup({
        eventDate, seed: `simulation-${id}`, competitorCount,
        judgePoolCount: currentRoster.judges.length
      });
      setup.profile.eventName = name;
      setup.profile.scope = req.body.scope;
      setup.profile.tournamentDays = req.body.tournamentDays;
      const { files } = buildPreparationFiles(setup);
      writeCsvFiles(files, path.join(directory, 'package'));
      const event = await request(base, '/api/simulation/events', {
        name, location, date: eventDate, scope: req.body.scope, tournamentDays: req.body.tournamentDays,
        ringCount: setup.profile.ringCount
      });
      const participants = await request(base,
        `/api/simulation/events/import-setup?eventName=${encodeURIComponent(name)}`, setup);
      if (participants.addedCompetitors !== competitorCount ||
          participants.addedVolunteers !== setup.volunteers.length) {
        throw new Error('Generated event roster receipt does not match the setup.');
      }
      await simulationApp.locals.shutdownSimulation?.();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server = null;

      const manifest = {
        id,
        name,
        location,
        judgeDatabaseEnvironment: 'simulation',
        eventDate,
        competitorCount,
        divisionCount: 0,
        judgeCount: currentRoster.judges.length,
        volunteerCount: setup.volunteers.length,
        judgeRequirementCount: setup.profile.judgeRequirementCount,
        judgeTargetCount: setup.profile.judgeTargetCount,
        judgeCoverageShortfall: setup.profile.judgeCoverageShortfall,
        competitorJudgeCount: setup.profile.competitorJudgeCount,
        judgingVolunteerCount: setup.profile.judgingVolunteerCount,
        supportVolunteerCount: setup.profile.otherVolunteerCount,
        supportRoleCounts: {
          setup: setup.profile.setupVolunteerCount,
          teardown: setup.profile.teardownVolunteerCount,
          setupTeardownOverlap: setup.profile.setupTeardownOverlapCount,
          setupTeardownUnique: setup.profile.setupTeardownUniqueCount,
          security: setup.profile.securityVolunteerCount,
          operations: setup.profile.operationsVolunteerCount,
          awards: setup.profile.awardsVolunteerCount,
          medical: setup.profile.medicalVolunteerCount
        },
        priorExperienceCount: currentRoster.experience.filter((record) => record.source === 'SIMULATION').length,
        ringRows: setup.profile.ringRows,
        ringColumns: setup.profile.ringColumns,
        ringCount: setup.profile.ringCount,
        scope: req.body.scope,
        tournamentDays: req.body.tournamentDays,
        createdAt: new Date().toISOString()
      };
      writeJsonAtomicSync(path.join(directory, 'workspace.json'), manifest);
      apps.set(id, createSimulationApp(simulationDirectory, {
        embedded: true, judgeFile: sharedJudgeFile
      }));
      res.status(201).json({ workspace: { ...manifest, running: true,
        hasTournamentRuns: false, canDelete: false },
        url: workspaceUrl(id), event: event.event });
    } catch (error) {
      if (server) {
        await simulationApp?.locals.shutdownSimulation?.();
        await new Promise((resolve) => server.close(resolve));
      }
      if (directory) apps.delete(path.basename(directory));
      if (directory && fs.existsSync(directory)) fs.rmSync(directory, { recursive: true, force: true });
      if (!error.statusCode) console.error('Unable to create isolated simulation workspace:', error);
      res.status(error.statusCode || 500).json({
        error: error.statusCode ? error.message : 'Unable to create the isolated simulation workspace. Check the server log.'
      });
    }
  });

  router.closeSimulationApps = async () => {
    const active = [...apps.values()];
    apps.clear();
    await Promise.all(active.map((app) => app.locals.shutdownSimulation?.()));
  };
  router.closeSimulationServers = router.closeSimulationApps;
  return router;
}

module.exports = { createSimulationWorkspaceRouter };
