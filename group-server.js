const express = require('express');
const fs = require('fs');
const path = require('path');
const https = require('node:https');
const { loadHttpsConfig, HTTPS_PORTS, httpsOrigins } = require('./backend/httpsConfig');
const httpsConfig = loadHttpsConfig(process.env.TOURNAMENT_HTTPS_CONFIG);
const sqlite3 = require('sqlite3').verbose();

require('./db/init');

const importCSV = require('./db/import-csv');
const { buildGroups, buildGroupsWithReview } = require('./backend/groupBuilder');
const { createCompetitorStore } = require('./backend/competitorStore');
const { createEventGroupStoreRegistry } = require('./backend/eventGroupStoreRegistry');
const { createDivisionRouter } = require('./backend/divisionRoutes');
const { createTeamRouter } = require('./backend/teamRoutes');
const { createVisualDefinitionRouter } = require('./backend/visualDefinitionRoutes');
const { createSchoolRouter } = require('./backend/schoolRoutes');
const { createRankRouter } = require('./backend/rankRoutes');
const { createCompetitionSettingRouter } = require('./backend/competitionSettingRoutes');
const { createTournamentResultRouter } = require('./backend/tournamentResultRoutes');
const { createRingJudgeRouter } = require('./backend/ringJudgeRoutes');
const { createJudgeAssignmentRouter } = require('./backend/judgeAssignmentRoutes');
const { createVolunteerRouter } = require('./backend/volunteerRoutes');
const { createRingRouter } = require('./backend/ringRoutes');
const { createDivisionPackageRouter } = require('./backend/divisionPackage');
const { createRingStateService } = require('./modules/ring-status/status.service');
const { createResultPacketStore } = require('./backend/resultPacket');
const { createSimulatorRunStore } = require('./backend/simulatorRunStore');
const { createSimulatorRunRouter } = require('./backend/simulatorRunRoutes');
const { createSimulatorRunClientFactory } = require('./backend/simulatorRunAdapter');
const { loadGroupsFromDatabase } = require('./backend/savedGroupDatabase');
const { createSimulationWorkspaceRouter } = require('./backend/simulationWorkspaceRoutes');
const { resolveSurfaceName } = require('./backend/surfacePorts');
const { createPageRouter } = require('./backend/pages');
const { createServerControl } = require('./backend/serverControl');
const { createServerLifecycle } = require('./backend/serverLifecycle');
const { registerCoreMiddleware } = require('./backend/coreMiddleware');
const { createServerStatusRouter } = require('./backend/serverStatusRoutes');
const { createResultReadRouter } = require('./backend/resultReadRoutes');
const { createCompetitorLookupRouter } = require('./backend/competitorLookupRoutes');
const { createEventManagementRouter } = require('./backend/eventManagementRoutes');
const {
  createEventConfigStore,
  normalizeEventRingConfig,
  normalizeTournamentScope,
  hasOperationalUse
} = require('./backend/eventConfig');
const {
  getTournamentReadinessSnapshot
} = require('./backend/eventPreparation');
const { writeJsonAtomicSync } = require('./backend/atomicJsonFile');
const { normalizeTournamentDays } = require('./backend/tournamentSchedule');
const { createAccountSessions } = require('./backend/accountSessions');
const { createAccountWeb } = require('./backend/accountWeb');
const { createTabletStore } = require('./backend/tabletAuthorization');
const { createAppReleaseRouter } = require('./backend/appRelease');
const { initializeJudgeDatabase } = require('./db/judgeManagement');
const { DEFAULT_JUDGE_DATABASE } = require('./db/judgeManagement');
const { createJudgeManagementRouter } = require('./backend/judgeManagementRoutes');
const { createJudgeServicePacketStore } = require('./backend/judgeServicePacket');

const app = express();
const serverRuntimeState = {
  httpsServer: null,
  accountStore: null,
  accountWeb: null,
  tabletStore: null,
  shuttingDown: false
};
let serviceGroupState = { restartAvailable: false, restarting: false,
  message: 'Waiting for the three-service launcher. Start using launch-surfaces.ps1.' };
const ACTIVE_SURFACE = resolveSurfaceName(process.env.TOURNAMENT_SURFACE);
const SURFACE_ENTRY_PATH = ACTIVE_SURFACE === 'adminProgress'
  ? '/administration-progress/'
  : (ACTIVE_SURFACE === 'monitoring' ? '/event-progress/' : '/tournament-management/');

// ─────────────────────────────────────────────
// BASE CONSTANTS
// ─────────────────────────────────────────────
const ROOT_DIR = __dirname;
const judgeServicePacketStore = createJudgeServicePacketStore({
  root: path.join(ROOT_DIR, 'judge-management-data', 'service-packets')
});
const simulationWorkspaceRouter = createSimulationWorkspaceRouter({
  root: path.join(ROOT_DIR, 'simulation-workspaces'),
  judgeDatabaseFile: path.join(ROOT_DIR, 'simulation-judge-management-data', 'judges.db')
});
const CONTROL_BOARD_DIR = path.join(ROOT_DIR, 'head-table');
const DISCONNECT_AFTER_MS = 90 * 1000;
const RESULTS_DIR = path.join(ROOT_DIR, 'Results');
const RING_ASSIGNMENTS_FILE = path.join(ROOT_DIR, 'ring-assignments.json');
const DEFAULT_TOURNAMENT_DB_PATH = path.join(ROOT_DIR, 'db', 'tournament.db');
const TOURNAMENT_DB_PATH = DEFAULT_TOURNAMENT_DB_PATH;
const EVENTS_ROOT = path.join(ROOT_DIR, 'events');
const ACTIVE_EVENT_FILE = path.join(EVENTS_ROOT, 'active.json');
const { readEventConfig, writeEventConfig, readAssignmentState, configurationStatus, resetRun } = createEventConfigStore(EVENTS_ROOT);
const simulatorRunStore = createSimulatorRunStore({
  runsRoot: path.join(ROOT_DIR, 'simulator-runs')
});
const createSimulatorRunClient = createSimulatorRunClientFactory({ simulatorRunStore });

function resolveEventDbPath(eventName = readActiveEvent(), options = {}) {
  const normalizedEventName = String(eventName || '').trim();
  if (!normalizedEventName) {
    return TOURNAMENT_DB_PATH;
  }

  const eventDbPath = path.join(EVENTS_ROOT, normalizedEventName, 'tournament.db');
  if (options.strict) {
    return eventDbPath;
  }
  return fs.existsSync(eventDbPath) ? eventDbPath : TOURNAMENT_DB_PATH;
}

const resultPacketStore = createResultPacketStore({
  getResultsDirectory: () => {
    const activeEvent = readActiveEvent();
    return activeEvent
      ? path.join(EVENTS_ROOT, activeEvent, 'results')
      : RESULTS_DIR;
  }
});

// ─────────────────────────────────────────────
// STORES (IN-MEMORY BY EVENT)
// ─────────────────────────────────────────────
const competitorStore = createCompetitorStore(TOURNAMENT_DB_PATH);
const { currentGroupStore, groupStore } = createEventGroupStoreRegistry({ readActiveEvent });
const ringStateService = createRingStateService({
  rootAssignmentsFile: RING_ASSIGNMENTS_FILE,
  eventsRoot: EVENTS_ROOT,
  readActiveEvent,
  readAssignmentState,
  hasOperationalUse,
  writeJsonAtomicSync,
  loadGroup: groupStore.loadGroup
});

async function primeGroupCacheFromDatabase(eventName = readActiveEvent()) {
  const activeDbPath = resolveEventDbPath(eventName, { strict: !!eventName });
  const groups = await loadGroupsFromDatabase(activeDbPath);
  return currentGroupStore(eventName).saveGroups(groups);
}

const db = new sqlite3.Database(TOURNAMENT_DB_PATH);

registerCoreMiddleware(app, {
  express,
  state: serverRuntimeState,
  simulationWorkspaceRouter,
  createJudgeManagementRouter: () => createJudgeManagementRouter({
    file: DEFAULT_JUDGE_DATABASE,
    fileForRequest: (req) => req.get('x-judge-environment') === 'simulation'
      ? path.join(ROOT_DIR, 'simulation-judge-management-data', 'judges.db')
      : DEFAULT_JUDGE_DATABASE,
    allowSimulationForRequest: (req) => req.get('x-judge-environment') === 'simulation',
    allowManualJudgeEntryForRequest: (req) => req.get('x-judge-environment') === 'simulation',
    databaseLabel: 'Live Judge Management (judge-management-data\\judges.db)',
    databaseLabelForRequest: (req) => req.get('x-judge-environment') === 'simulation'
      ? 'Simulation Judge Management (simulation-judge-management-data\\judges.db)'
      : 'Live Judge Management (judge-management-data\\judges.db)',
    servicePacketStore: judgeServicePacketStore,
    readActiveEvent,
    readEventConfig
  }),
  createServerControl: () => createServerControl({
    allowedHosts: httpsConfig ? httpsOrigins(httpsConfig, ACTIVE_SURFACE).map((origin) => new URL(origin).host) : [],
    enabled: process.env.TOURNAMENT_MANAGED_SERVER === '1' && typeof process.send === 'function',
    getGroupState: process.env.TOURNAMENT_SERVICE_GROUP ? () => serviceGroupState : undefined,
    requestRestart: () => {
      if (process.env.TOURNAMENT_SERVICE_GROUP) process.send({ type: 'restart-services' }, (error) => {
        if (error) console.error('Unable to request service-group restart:', error);
      });
      else shutdownServer(true);
    }
  })
});

function readActiveEvent() {
  try {
    if (!fs.existsSync(ACTIVE_EVENT_FILE)) {
      return '';
    }
    const raw = JSON.parse(fs.readFileSync(ACTIVE_EVENT_FILE, 'utf8'));
    return String(raw && raw.activeEvent ? raw.activeEvent : '').trim();
  } catch (err) {
    return '';
  }
}

function getEventPaths(eventName) {
  const eventDir = path.join(EVENTS_ROOT, eventName);
  return {
    eventDir,
    dbPath: path.join(eventDir, 'tournament.db'),
    resultsDir: path.join(eventDir, 'results')
  };
}

function ensureResultsDir() {
  if (!fs.existsSync(RESULTS_DIR)) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
  }
}

function sanitizeFilePart(value) {
  return String(value || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 120);
}

function saveUploadedDivisionPacket(ringId, packet) {
  if (!packet || typeof packet !== 'object') return;
  ensureResultsDir();
  const divisionId = sanitizeFilePart(packet.divisionId || packet.groupId || ringId || 'division-unknown');
  const filePath = path.join(RESULTS_DIR, `${divisionId}.json`);
  writeJsonAtomicSync(filePath, packet);
}

app.use(createAppReleaseRouter());
app.use('/app-releases', (_req, res) => res.status(404).json({ error: 'Use the app update endpoints.' }));
app.use(createPageRouter(ROOT_DIR, CONTROL_BOARD_DIR, ACTIVE_SURFACE));
app.use(createServerStatusRouter({ eventsRoot: EVENTS_ROOT, readActiveEvent }));

const simulatorRouter = createSimulatorRunRouter({
  eventsRoot: EVENTS_ROOT,
  simulatorRunStore,
  loadGroupsFromDatabase,
  createRunClient: createSimulatorRunClient
});
app.use('/api', simulatorRouter);
app.use(createResultReadRouter({ resultPacketStore }));
app.use(createCompetitorLookupRouter({ createCompetitorStore, resolveEventDbPath }));

app.use('/api', createTeamRouter({ eventsRoot: EVENTS_ROOT, configurationStatus }));
app.use('/api', createVisualDefinitionRouter(path.join(ROOT_DIR, 'visual-definitions.json')));
app.use('/api', createSchoolRouter(path.join(ROOT_DIR, 'schools.json')));
app.use('/api', createRankRouter(path.join(ROOT_DIR, 'ranks.json')));
app.use('/api', createCompetitionSettingRouter({ eventsRoot: EVENTS_ROOT, configurationStatus }));
app.use('/api', createTournamentResultRouter({ eventsRoot: EVENTS_ROOT, runsRoot: path.join(ROOT_DIR, 'simulator-runs') }));
app.use('/api', createRingJudgeRouter({ eventsRoot: EVENTS_ROOT, configurationStatus, judgeFile: DEFAULT_JUDGE_DATABASE }));
app.use('/api', createJudgeAssignmentRouter({ eventsRoot: EVENTS_ROOT, readActiveEvent, judgeFile: DEFAULT_JUDGE_DATABASE }));
app.use('/api', createVolunteerRouter({ eventsRoot: EVENTS_ROOT, configurationStatus }));
app.use('/api', createDivisionRouter({
  competitorStore: (eventName) => createCompetitorStore(resolveEventDbPath(eventName, { strict: !!String(eventName || '').trim() })),
  groupStore,
  loadSavedGroups: primeGroupCacheFromDatabase,
  buildGroups,
  buildGroupsWithReview
}));

app.use('/api', createDivisionPackageRouter({
  readAssignmentsState: ringStateService.readAssignmentsState,
  getRingState: ringStateService.getRingState,
  listAllowedRingLabels: ringStateService.listAllowedRingLabels,
  loadGroup: groupStore.loadGroup,
  loadSavedGroups: primeGroupCacheFromDatabase,
  readActiveEvent
}));

app.use(createEventManagementRouter({
  eventsRoot: EVENTS_ROOT,
  activeEventFile: ACTIVE_EVENT_FILE,
  tournamentDbPath: TOURNAMENT_DB_PATH,
  defaultJudgeDatabase: DEFAULT_JUDGE_DATABASE,
  readActiveEvent,
  getEventPaths,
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
  resetEvent,
  resetRun
}));

async function resetEvent(eventName) {
  const normalizedName = String(eventName || '').trim() || readActiveEvent();
  if (!normalizedName) {
    throw new Error('eventName is required or no active event is set');
  }

  const { eventDir, dbPath, resultsDir } = getEventPaths(normalizedName);
  if (!fs.existsSync(eventDir)) {
    const err = new Error(`Event folder not found: ${normalizedName}`);
    err.statusCode = 404;
    throw err;
  }

  if (fs.existsSync(dbPath)) {
    fs.unlinkSync(dbPath);
  }

  if (fs.existsSync(resultsDir)) {
    fs.rmSync(resultsDir, { recursive: true, force: true });
  }

  ringStateService.removeAssignmentsFile(normalizedName);

  currentGroupStore(normalizedName).clearGroups();

  fs.mkdirSync(resultsDir, { recursive: true });

  const initializeDatabase = require('./db/init');
  await initializeDatabase(dbPath);

  const eventConfig = readEventConfig(normalizedName);
  ringStateService.writeDefaultAssignments(normalizedName, {
    letterCount: eventConfig.ringConfigX,
    numberCount: eventConfig.ringConfigY
  });
  fs.writeFileSync(ACTIVE_EVENT_FILE, JSON.stringify({ activeEvent: normalizedName }, null, 2));

  return { ok: true, eventName: normalizedName, activeEvent: normalizedName };
}

app.use('/api', createRingRouter({
  readAssignmentsState: ringStateService.readAssignmentsState,
  writeAssignmentsState: ringStateService.writeAssignmentsState,
  applyHeartbeatPolicy: ringStateService.applyHeartbeatPolicy,
  setRingConfig: ringStateService.setRingConfig,
  getRingState: ringStateService.getRingState,
  listAllowedRingLabels: ringStateService.listAllowedRingLabels,
  buildRingResponse: ringStateService.buildRingResponse,
  touchHeartbeat: ringStateService.touchHeartbeat,
  setRingPhase: ringStateService.setRingPhase,
  resetRingToScratch: ringStateService.resetRingToScratch,
  resetAssignments: ringStateService.resetAssignments,
  groupExists: groupStore.groupExists,
  findGroupUsageAcrossRings: ringStateService.findGroupUsageAcrossRings,
  loadGroup: groupStore.loadGroup,
  loadGroups: groupStore.loadGroups,
  loadSavedGroups: primeGroupCacheFromDatabase,
  serverBaseUrlForRequest: ringStateService.serverBaseUrlForRequest,
  DISCONNECT_AFTER_MS,
  saveUploadedDivisionPacket,
  resultPacketStore,
  servicePacketStore: judgeServicePacketStore,
  readActiveEvent,
  readEventConfig
}));

const serverLifecycle = createServerLifecycle({
  app,
  https,
  httpsConfig,
  httpsPorts: HTTPS_PORTS,
  httpsOrigins,
  activeSurface: ACTIVE_SURFACE,
  surfaceEntryPath: SURFACE_ENTRY_PATH,
  initializeJudgeDatabase,
  createAccountSessions,
  createTabletStore,
  createAccountWeb,
  getTabletContext: () => {
    const event = readActiveEvent();
    return { event, rings: event ? ringStateService.readAssignmentsState(event).rings : {} };
  },
  primeGroupCacheFromDatabase,
  simulatorRouter,
  simulationWorkspaceRouter,
  db,
  process,
  logger: console,
  state: serverRuntimeState
});

function startServer() {
  return serverLifecycle.startServer();
}

function shutdownServer(restart = false) {
  return serverLifecycle.shutdownServer(restart);
}

process.on('SIGINT', () => { shutdownServer(); });
process.on('SIGTERM', () => { shutdownServer(); });
process.on('message', (message) => {
  if (message && message.type === 'shutdown') shutdownServer();
  if (message && message.type === 'restart') shutdownServer(true);
  if (message && message.type === 'services-state') serviceGroupState = message.state;
});

startServer().catch(async (error) => {
  console.error('Unable to start tournament server; no HTTP-only fallback will be used:', error);
  process.exitCode = 1;
  if (serverRuntimeState.tabletStore) await serverRuntimeState.tabletStore.close();
  if (serverRuntimeState.accountStore) await serverRuntimeState.accountStore.close();
  await simulatorRouter.shutdown();
  await new Promise((resolve) => db.close(resolve));
});

if (process.argv.includes('--import')) {
  setTimeout(() => {
    const name = readActiveEvent();
    if (!name) { console.error('CSV import requires an active tournament with a configured date.'); return; }
    importCSV(path.join(ROOT_DIR, 'competitors.csv'), path.join(EVENTS_ROOT, name, 'tournament.db'), { tournamentDate: readEventConfig(name).date })
      .catch((error) => console.error('CSV import failed:', error.message));
  }, 500);
}
