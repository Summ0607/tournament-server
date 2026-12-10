const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { initializeJudgeDatabase } = require('../db/judgeManagement');
const { createJudgeManagementRouter } = require('./judgeManagementRoutes');
const { validDate } = require('./tournamentAge');
const { writeJsonAtomicSync } = require('./atomicJsonFile');
const { createSimulationEventRouter } = require('./judgeSimulationEvents');
const { createEventConfigStore } = require('./eventConfig');
const { createCompetitorStore } = require('./competitorStore');
const { createGroupStore } = require('./groupStore');
const { buildGroups, buildGroupsWithReview } = require('./groupBuilder');
const { createDivisionRouter } = require('./divisionRoutes');
const { createTournamentResultRouter } = require('./tournamentResultRoutes');
const { createVolunteerRouter } = require('./volunteerRoutes');
const { createRingJudgeRouter } = require('./ringJudgeRoutes');
const { createJudgeAssignmentRouter } = require('./judgeAssignmentRoutes');
const { createSimulatorRunStore } = require('./simulatorRunStore');
const { createSimulatorRunClientFactory } = require('./simulatorRunAdapter');
const { createSimulatorRunRouter } = require('./simulatorRunRoutes');
const { loadGroupsFromDatabase } = require('./savedGroupDatabase');
const { normalizeEventName } = require('./simulatorRunStore');
const { applySimulationExperience, removeSimulationExperience } = require('./simulationExperienceStore');

const FORMAT = 'judge-lifecycle-simulation-v1';
const assets = path.join(__dirname, '..', 'tournament-management');

function readSimulation(directory) {
  const state = JSON.parse(fs.readFileSync(path.join(directory, 'simulation.json'), 'utf8'));
  if (state.format !== FORMAT) throw new Error('Not a Judge Lifecycle Simulation directory.');
  validDate(state.date);
  return state;
}

function fixtures(today) {
  function offset(days) {
    const date = new Date(`${today}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  }
  const experience = (name, role, eventScope = 'REGIONAL', logVerified = true, days = -30) => ({
    eventName: `SIMULATED ${name}`, eventDate: offset(days), location: 'Fabricated regional venue',
    role, eventScope, logVerified
  });
  const tests = (targetLevel, writtenScore = 80, practicalPassed = true) => [{
    targetLevel, writtenDate: offset(-5), writtenScore, practicalDate: offset(-5), practicalPassed
  }];
  const regional = experience('Regional One', 'CORNER_JUDGE');
  return [
    { name: 'New Candidate', certification: 'UNKNOWN', rank: 'D1' },
    { name: 'Young Candidate', certification: 'UNCERTIFIED', rank: 'G5', birth: offset(-15 * 365) },
    { name: 'New Scorekeeper', certification: 'SK_TK', rank: 'D1' },
    { name: 'Corner Ready', certification: 'SK_TK', rank: 'D1',
      experience: [experience('Regional One', 'SK_TK')], tests: tests('CORNER') },
    { name: 'Corner Developing', certification: 'CORNER', rank: 'D2',
      experience: [regional], tests: tests('REGIONAL', 79, false) },
    { name: 'Regional Ready', certification: 'CORNER', rank: 'D2',
      experience: [regional, experience('Regional Two', 'CORNER_JUDGE', 'REGIONAL', true, -60)], tests: tests('REGIONAL') },
    { name: 'International Ready', certification: 'REGIONAL', rank: 'D3',
      experience: [experience('Regional One', 'CENTER_JUDGE'), experience('World', 'CORNER_JUDGE', 'WORLD')],
      tests: tests('INTERNATIONAL') },
    { name: 'International Current', certification: 'INTERNATIONAL', rank: 'D4' },
    { name: 'Regional Expired', certification: 'REGIONAL', rank: 'D3', expiration: offset(-1) },
    { name: 'Verification Pending', certification: 'SK_TK', rank: 'D1',
      experience: [experience('Regional One', 'SK_TK', 'REGIONAL', false)] },
    { name: 'InHouse Experience', certification: 'CORNER', rank: 'D2',
      experience: [experience('In House', 'CORNER_JUDGE', 'IN_HOUSE')] }
  ].map((item, index) => {
    const [firstName, lastName] = item.name.split(' ');
    return {
      judge: { associationId: `SIM-${String(index + 1).padStart(3, '0')}`, firstName, lastName,
        school: `Simulation School ${index % 3 + 1}`, rank: item.rank, certification: item.certification,
        dateOfBirth: item.birth || offset(-30 * 365),
        expiration: ['UNKNOWN', 'UNCERTIFIED'].includes(item.certification) ? '' : item.expiration || offset(365),
        status: 'Active', notes: `FABRICATED: ${item.name}. Not an actual association member.` },
      tests: item.tests || [], experience: item.experience || []
    };
  });
}

function createSimulationApp(directory, { embedded = false, judgeFile = path.join(directory, 'judges.db') } = {}) {
  readSimulation(directory);
  const app = express();
  const judgeDatabaseFile = path.resolve(judgeFile);
  const eventsRoot = path.join(directory, 'events');
  fs.mkdirSync(eventsRoot, { recursive: true });
  const simulatorRunStore = createSimulatorRunStore({
    runsRoot: path.join(directory, 'simulator-runs')
  });
  const createRunClient = createSimulatorRunClientFactory({ simulatorRunStore });
  async function applyRunJudgeExperience(runId, experience) {
    const runWorkspace = simulatorRunStore.getRunWorkspace(runId);
    if (!runWorkspace) throw new Error(`Simulator run not found: ${runId}`);
    const markerFile = path.join(runWorkspace.runDirectory, 'judge-experience-applied.json');
    if (fs.existsSync(markerFile)) return;
    const grouped = new Map();
    for (const record of experience.records) {
      if (!grouped.has(record.associationId)) {
        grouped.set(record.associationId, { associationId: record.associationId, records: [] });
      }
      grouped.get(record.associationId).records.push({
        eventId: record.eventId,
        eventName: record.eventName,
        eventDate: record.eventDate,
        location: record.location,
        role: record.role,
        eventScope: record.eventScope,
        phase: record.phase,
        source: 'SIMULATION',
        sourceId: record.sourceId,
        logVerified: false
      });
    }
    const receipt = await applySimulationExperience(
      judgeDatabaseFile, readSimulation(directory), [...grouped.values()]);
    writeJsonAtomicSync(markerFile, { runId, eventId: experience.eventId, ...receipt });
  }
  async function removeRunJudgeExperience(runId, experience) {
    const runWorkspace = simulatorRunStore.getRunWorkspace(runId);
    if (!runWorkspace) return;
    await removeSimulationExperience(judgeDatabaseFile, experience.eventId);
    const markerFile = path.join(runWorkspace.runDirectory, 'judge-experience-applied.json');
    if (fs.existsSync(markerFile)) fs.rmSync(markerFile);
  }
  const simulatorRouter = createSimulatorRunRouter({
    eventsRoot,
    simulatorRunStore,
    loadGroupsFromDatabase,
    createRunClient,
    onJudgeExperienceCreated: applyRunJudgeExperience,
    onJudgeExperienceRemoved: removeRunJudgeExperience
  });
  const eventConfig = createEventConfigStore(eventsRoot);
  const competitorStores = new Map();
  const eventGroupStores = new Map();
  function eventDatabaseFile(eventName) {
    const name = normalizeEventName(eventName);
    const file = path.join(eventsRoot, name, 'tournament.db');
    if (!fs.existsSync(file)) {
      throw Object.assign(new Error('Tournament database not found.'), { statusCode: 404 });
    }
    return { name, file };
  }
  function groupStoreForEvent(eventName) {
    const { name } = eventDatabaseFile(eventName);
    if (!eventGroupStores.has(name)) eventGroupStores.set(name, createGroupStore());
    return eventGroupStores.get(name);
  }
  const groupStore = {
    saveGroups: (groups, eventName) => groupStoreForEvent(eventName).saveGroups(groups),
    loadGroups: (eventName) => groupStoreForEvent(eventName).loadGroups(),
    loadGroup: (groupId, eventName) => groupStoreForEvent(eventName).loadGroup(groupId),
    groupExists: (groupId, eventName) => groupStoreForEvent(eventName).groupExists(groupId),
    clearGroups: (eventName) => groupStoreForEvent(eventName).clearGroups()
  };
  async function loadEventGroups(eventName) {
    const { name, file } = eventDatabaseFile(eventName);
    const groups = await loadGroupsFromDatabase(file);
    groupStoreForEvent(name).saveGroups(groups);
    return groups;
  }
  let activeRequests = 0;
  app.use((req, res, next) => {
    const expectedHost = `127.0.0.1:${req.socket.localPort}`;
    if (!embedded && (req.headers.host !== expectedHost ||
        req.headers.origin && req.headers.origin !== `http://${expectedHost}`)) {
      return res.status(403).json({ error: 'Simulation requests must originate from this local simulation server.' });
    }
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use(express.json({ limit: '3mb' }));
  app.get('/api/simulation', (_req, res) => res.json(readSimulation(directory)));
  app.put('/api/simulation', (req, res) => {
    try {
      const state = readSimulation(directory);
      if (activeRequests || req.body?.previousDate !== state.date) {
        return res.status(409).json({ error: 'Judge data or the simulation date is changing. Reload and retry.' });
      }
      try { validDate(req.body?.date); }
      catch (error) { return res.status(400).json({ error: error.message }); }
      if (req.body.date < state.date) return res.status(400).json({ error: 'Advance the date only; use a new simulation to start earlier.' });
      const next = { ...state, date: req.body.date };
      writeJsonAtomicSync(path.join(directory, 'simulation.json'), next);
      res.json(next);
    } catch (error) {
      console.error('Unable to update simulation date:', error);
      res.status(500).json({ error: 'Unable to update the simulation date. Check the server log.' });
    }
  });
  app.use('/api', (_req, res, next) => {
    activeRequests++;
    let finished = false;
    const finish = () => { if (!finished) { finished = true; activeRequests--; } };
    res.once('finish', finish); res.once('close', finish);
    next();
  }, createJudgeManagementRouter({ file: judgeDatabaseFile,
    currentDate: () => readSimulation(directory).date, allowSimulation: true,
    databaseLabel: `Simulation Judge Management (${path.relative(process.cwd(), judgeDatabaseFile)})` }));
  app.use('/api', createSimulationEventRouter({ directory, judgeFile: judgeDatabaseFile }));
  const { configurationStatus } = createEventConfigStore(eventsRoot);
  app.use('/api', createDivisionRouter({
    competitorStore: (eventName) => {
      const { name, file } = eventDatabaseFile(eventName);
      if (!competitorStores.has(name)) competitorStores.set(name, createCompetitorStore(file));
      return competitorStores.get(name);
    },
    groupStore,
    loadSavedGroups: loadEventGroups,
    buildGroups,
    buildGroupsWithReview
  }));
  app.use('/api', createTournamentResultRouter({
    eventsRoot, runsRoot: path.join(directory, 'simulator-runs'), includeSimulationRuns: true
  }));
  app.use('/api', createVolunteerRouter({ eventsRoot, configurationStatus }));
  app.use('/api', createRingJudgeRouter({ eventsRoot, configurationStatus, judgeFile: judgeDatabaseFile }));
  app.use('/api', createJudgeAssignmentRouter({
    eventsRoot, judgeFile: judgeDatabaseFile, requireApproval: false,
    judgeDatabaseEnvironment: 'simulation'
  }));
  app.use('/api', simulatorRouter);
  app.locals.hasActiveSimulatorRuns = simulatorRouter.hasActiveRuns;
  app.get('/api/events/list', (_req, res) => {
    try {
      const events = fs.readdirSync(eventsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(eventsRoot, entry.name, 'tournament.db')))
        .map((entry) => eventConfig.readEventConfig(entry.name))
        .sort((left, right) => left.date.localeCompare(right.date) || left.name.localeCompare(right.name))
        .map((event) => event.name);
      res.json({ events });
    } catch (error) {
      console.error('Unable to list isolated simulation events:', error);
      res.status(500).json({ error: 'Unable to list isolated simulation events.' });
    }
  });
  app.get('/api/events/active', (_req, res) => {
    try {
      const events = fs.readdirSync(eventsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(eventsRoot, entry.name, 'tournament.db')))
        .map((entry) => eventConfig.readEventConfig(entry.name))
        .sort((left, right) => left.date.localeCompare(right.date) || left.name.localeCompare(right.name));
      const activeEvent = events.at(-1)?.name || null;
      res.json({
        activeEvent,
        dbExists: Boolean(activeEvent && fs.existsSync(path.join(eventsRoot, activeEvent, 'tournament.db')))
      });
    } catch (error) {
      console.error('Unable to load isolated active event:', error);
      res.status(500).json({ error: 'Unable to load the isolated active event.' });
    }
  });
  app.get(['/simulator', '/simulator/'], (_req, res) =>
    res.sendFile(path.join(__dirname, '..', 'simulator', 'index.html')));
  app.use('/assets', express.static(path.join(__dirname, '..', 'assets')));
  app.get('/', (_req, res) => res.sendFile(path.join(assets, 'judge-simulation.html')));
  app.locals.shutdownSimulation = () => simulatorRouter.shutdown();
  app.locals.simulatorRunStore = simulatorRunStore;
  app.get('/management-template', (_req, res) => res.sendFile(path.join(assets, 'index.html')));
  for (const name of ['judge-management.js', 'judge-simulation.js', 'volunteers.js', 'ring-judges.js', 'judge-assignments.js', 'judge-service-review.js']) {
    app.get(`/${name}`, (_req, res) => res.sendFile(path.join(assets, name)));
  }
  app.use((_req, res) => res.status(404).json({ error: 'Only isolated Judge Management and event preparation are available here.' }));
  return app;
}

async function listen(app, port) {
  const server = app.listen(port, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return server;
}

async function initializeSimulation(directory, date, {
  empty = false,
  judgeFile = path.join(directory, 'judges.db'),
  initializeDatabase = true
} = {}) {
  validDate(date);
  fs.mkdirSync(directory);
  if (initializeDatabase) await initializeJudgeDatabase(judgeFile);
  else if (!fs.existsSync(judgeFile)) throw new Error('The shared Simulation Judge DB must be set up before creating a simulation event.');
  writeJsonAtomicSync(path.join(directory, 'simulation.json'), { format: FORMAT, date, initialDate: date });
  if (empty) return;
  const server = await listen(createSimulationApp(directory), 0);
  try {
    let revision = 0;
    for (const record of fixtures(date)) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/judge-management`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision, ...record })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(`Unable to seed ${record.judge.associationId}: ${result.error}`);
      revision = result.revision;
    }
  } finally { await new Promise((resolve) => server.close(resolve)); }
}

if (require.main === module) {
  console.error('Standalone judge simulation is unavailable. Manage the shared Simulation Judge DB through Judge Management.');
  process.exitCode = 1;
}
module.exports = { createSimulationApp, initializeSimulation, readSimulation };
