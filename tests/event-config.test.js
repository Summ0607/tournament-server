const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const {
  createEventConfigStore,
  normalizeEventRingConfig,
  normalizeTeamEventConfig,
  normalizeTournamentScope,
  isSanctionedTournamentScope,
  hasOperationalUse
} = require('../backend/eventConfig');
const DivisionRules = require('../assets/division-rules');
const { normalizeTournamentDays, scheduleState, isDayBlocked } = require('../backend/tournamentSchedule');

test('activation primes the named cache before atomically publishing and preserves the active pointer on failure', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'backend', 'eventManagementRoutes.js'), 'utf8');
  const endpoint = source.match(/router\.post\('\/api\/events\/activate',[\s\S]*?\n {2}\}\);/)[0];
  for (const failure of ['', 'database', 'pointer']) {
    let handler;
    let active = 'Previous Event';
    const liveGroups = [{ groupDivisionNumber: 1 }];
    const cache = new Map([[active, liveGroups]]);
    const calls = [];
    let release;
    const priming = new Promise((resolve) => { release = resolve; });
    vm.runInNewContext(endpoint, {
      router: { post: (_route, callback) => { handler = callback; } },
      fs: { existsSync: () => true },
      path,
      eventsRoot: 'mock-events',
      activeEventFile: 'mock-active',
      defaultJudgeDatabase: 'mock-judges',
      judgeDatabaseFileForEvent: undefined,
      inHouseFeatureStore: undefined,
      eventJudgeFile: () => 'mock-judges',
      eventService: { getEventPaths: (name) => ({ eventDir: path.join('mock-events', name) }) },
      readAssignmentState: (name) => calls.push(['assignments', name]),
      readEventConfig: () => ({ date: '2027-01-09' }),
      getTournamentReadinessSnapshot: async () => ({
        readiness: [{ key: 'ready', label: 'ready', ready: true }],
        judgeDatabaseAssessment: { state: 'green', activationAllowed: true }
      }),
      primeGroupCacheFromDatabase: async (name) => {
        calls.push(['prime', name]);
        await priming;
        if (failure === 'database') throw new Error('Database unavailable');
        cache.set(name, [{ groupDivisionNumber: 2 }]);
      },
      writeJsonAtomicSync: (file, value) => {
        calls.push(['atomic', file, value.activeEvent]);
        if (failure === 'pointer') throw new Error('Pointer unavailable');
        active = value.activeEvent;
      },
      console: { error() {} }
    });
    let status = 200;
    let result;
    const response = { status(code) { status = code; return this; }, json(data) { result = data; return this; } };
    const activating = handler({ body: { eventName: 'Next Event' } }, response);
    await new Promise(setImmediate);
    assert.equal(active, 'Previous Event');
    assert.deepEqual(calls, [['assignments', 'Next Event'], ['prime', 'Next Event']]);
    release();
    await activating;
    assert.equal(status, failure ? 500 : 200);
    assert.equal(active, failure ? 'Previous Event' : 'Next Event');
    assert.equal(cache.get('Previous Event'), liveGroups);
    assert.equal(calls.some(([operation]) => operation === 'atomic'), failure !== 'database');
    assert.equal(Boolean(result.ok), !failure);
  }
});

test('red Judge DB size blocks activation while yellow size allows proceeding', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'backend', 'eventManagementRoutes.js'), 'utf8');
  const endpoint = source.match(/router\.post\('\/api\/events\/activate',[\s\S]*?\n {2}\}\);/)[0];
  for (const state of ['red', 'yellow']) {
    let handler;
    let active = 'Previous Event';
    const calls = [];
    vm.runInNewContext(endpoint, {
      router: { post: (_route, callback) => { handler = callback; } },
      fs: { existsSync: () => true },
      path,
      eventsRoot: 'mock-events',
      activeEventFile: 'mock-active',
      defaultJudgeDatabase: 'mock-judges',
      judgeDatabaseFileForEvent: undefined,
      inHouseFeatureStore: undefined,
      eventJudgeFile: () => 'mock-judges',
      eventService: { getEventPaths: (name) => ({ eventDir: path.join('mock-events', name) }) },
      readAssignmentState: (name) => calls.push(['assignments', name]),
      readEventConfig: () => ({ date: '2027-01-09' }),
      getTournamentReadinessSnapshot: async () => ({
        readiness: [{ key: 'ready', label: 'ready', ready: true }],
        judgeDatabaseAssessment: {
          state,
          activationAllowed: state === 'yellow',
          message: `Judge DB assessment is ${state}.`
        }
      }),
      primeGroupCacheFromDatabase: async (name) => calls.push(['prime', name]),
      writeJsonAtomicSync: (_file, value) => { active = value.activeEvent; },
      console: { error() {} }
    });
    let status = 200;
    let result;
    const response = { status(code) { status = code; return this; }, json(data) { result = data; return this; } };
    await handler({ body: { eventName: 'Next Event' } }, response);
    assert.equal(status, state === 'red' ? 409 : 200);
    assert.equal(active, state === 'red' ? 'Previous Event' : 'Next Event');
    assert.equal(calls.some(([operation]) => operation === 'prime'), state === 'yellow');
    assert.equal(Boolean(result.ok), state === 'yellow');
  }
});

test('readiness endpoint returns the named tournament checklist and Judge DB status', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'backend', 'eventManagementRoutes.js'), 'utf8');
  const endpoint = source.match(/router\.get\('\/api\/events\/readiness',[\s\S]*?\n {2}\}\);/)[0];
  let handler;
  const snapshot = {
    readiness: [{ key: 'competitors', ready: false }],
    judgeDatabase: { exists: false, available: false, message: 'No Live Judge DB was found in the Event Management System.' }
  };
  vm.runInNewContext(endpoint, {
    router: { get: (_route, callback) => { handler = callback; } },
    eventsRoot: 'mock-events',
    defaultJudgeDatabase: 'mock-judges',
    judgeDatabaseFileForEvent: undefined,
    inHouseFeatureStore: undefined,
    eventJudgeFile: () => 'mock-judges',
    getTournamentReadinessSnapshot: async (options) => {
      assert.equal(options.eventName, 'Example Tournament');
      assert.equal(options.judgeFile, 'mock-judges');
      return snapshot;
    },
    readEventConfig: () => ({}),
    console: { error() {} }
  });
  let status = 200;
  let result;
  const response = {
    status(code) { status = code; return this; },
    json(data) { result = data; return this; }
  };
  await handler({ query: { eventName: 'Example Tournament' } }, response);
  assert.equal(status, 200);
  assert.equal(result.eventName, 'Example Tournament');
  assert.equal(result.judgeDatabase.exists, false);
  assert.equal(result.judgeDatabase.available, false);
  assert.equal(result.readiness[0].key, 'competitors');
});

test('reset-run deactivates only the matching active event after the run reset succeeds', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'backend', 'eventManagementRoutes.js'), 'utf8');
  const endpoint = source.match(/router\.post\('\/api\/events\/reset-run',[\s\S]*?\n {2}\}\);/)[0];

  for (const scenario of [
    { eventName: 'Event', activeEvent: 'event', shouldDeactivate: true, failReset: false, status: 200 },
    { eventName: 'Other', activeEvent: 'Event', shouldDeactivate: false, failReset: false, status: 200 },
    { eventName: 'Event', activeEvent: 'Event', shouldDeactivate: false, failReset: true, status: 500 }
  ]) {
    let handler, activeEvent = scenario.activeEvent, status = 200, result;
    const calls = [];
    vm.runInNewContext(endpoint, {
      router: { post: (_route, ...handlers) => { handler = handlers.at(-1); } },
      limitRunResets: () => {},
      fs: {
        existsSync: (file) => file === 'event-directory' || file === 'active-event',
        unlinkSync: (file) => { calls.push(['unlink', file]); activeEvent = ''; }
      },
      eventService: { getEventPaths: () => ({ eventDir: 'event-directory' }) },
      activeEventFile: 'active-event',
      readActiveEvent: () => activeEvent,
      resetRun: (eventName) => {
        calls.push(['reset', eventName]);
        if (scenario.failReset) throw new Error('archive failed');
        return { archive: 'run-archives/test' };
      },
      console: { error() {} }
    });
    const response = {
      status(code) { status = code; return this; },
      json(data) { result = data; return this; }
    };
    await handler({ body: { eventName: scenario.eventName, confirm: true } }, response);

    assert.equal(status, scenario.status);
    assert.equal(activeEvent, scenario.shouldDeactivate ? '' : scenario.activeEvent);
    assert.equal(calls.some(([operation]) => operation === 'unlink'), scenario.shouldDeactivate);
    if (scenario.status === 200) {
      assert.equal(result.deactivated, scenario.shouldDeactivate);
      assert.equal(result.activeEvent, scenario.shouldDeactivate ? '' : scenario.activeEvent);
      assert.deepEqual(calls.map(([operation]) => operation), scenario.shouldDeactivate ? ['reset', 'unlink'] : ['reset']);
    }
  }
});

test('running order ignores gender, prioritizes BB oldest then TT/SD then Gup youngest, and uses numeric ties', () => {
  const group = (id, rank, ageBracket, gender, extra = {}) => ({
    groupDivisionNumber: id, ageBracket, competitors: [{ rank, gender }], ...extra
  });
  const groups = [
    group(1, 'G1', '36+', 'Male'), group(2, 'D1', '14-17', 'Male'),
    group(12, 'D3', '36+', 'Female'), group(3, 'D1', '36+', 'Male'),
    group(4, 'G10', '6-9', 'Female'), group(5, 'TTLD', '4-5', 'Male'),
    group(6, 'D1', 'Under 13', 'Female', { specialNeeds: true }),
    group(7, 'G1', '10-13', 'Male')
  ];
  assert.deepEqual(groups.sort(DivisionRules.compareRunningOrder).map((item) => item.groupDivisionNumber),
    [3, 12, 2, 6, 5, 4, 7, 1]);
  assert.equal(DivisionRules.scheduleCategory(groups.find((item) => item.groupDivisionNumber === 6)), 'SD');
  assert.deepEqual(DivisionRules.runningOrderAge({ ageBracket: 'Mixed', competitors: [{ age: 14 }, { age: 18 }] }),
    { min: 14, max: 18, mixed: true });
  assert.deepEqual(DivisionRules.runningOrderAge({ ageBracket: '36+' }), { min: 36, max: 99, mixed: false });
  assert.deepEqual(DivisionRules.runningOrderAge({ competitors: [] }), { min: null, max: null, mixed: false });
});

test('two-day event config persists, defaults old events to one day and rejects invalid formats', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-days-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Event'));
  const store = createEventConfigStore(root);
  assert.equal(store.readEventConfig('Event').tournamentDays, 1);
  assert.equal(store.readEventConfig('Event').sanctioned, null);
  const config = store.writeEventConfig('Event', { scope: 'regional', tournamentDays: 2 });
  assert.equal(store.readEventConfig('Event').tournamentDays, 2);
  for (const invalid of [0, 3, 1.5, 'two', true, [], {}]) {
    assert.throws(() => store.writeEventConfig('Event', { ...config, tournamentDays: invalid }), /tournamentDays/);
  }
  assert.equal(normalizeTournamentDays('2'), 2);
  const groups = [{ groupDivisionNumber: 1, rankCategory: 'Black Belt' },
    { groupDivisionNumber: 2, competitors: [{ rank: 'TTLD' }] }];
  const assignments = { rings: { a: { completedGroupDivisionNumbers: [] } } };
  assert.equal(scheduleState(groups, assignments, 2).day1Complete, false);
  assignments.rings.a.completedGroupDivisionNumbers.push('1');
  const schedule = scheduleState(groups, assignments, 2);
  assert.equal(schedule.day1Complete, true);
  assert.equal(isDayBlocked(groups[1], schedule), true);
  assignments.day2StartedAt = new Date().toISOString();
  assert.equal(isDayBlocked(groups[1], scheduleState(groups, assignments, 2)), false);
  assert.equal(scheduleState([], { rings: {} }, 2).day1Complete, true);
  assert.equal(scheduleState(groups, { rings: {}, sourceCompletedGroupDivisionNumbers: ['1'] }, 2).day1Complete, true);
});

test('event dimensions persist as numbers and survive modification and reload', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tournament-event-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const eventName = 'Test Event';
  fs.mkdirSync(path.join(root, eventName));
  const file = path.join(root, eventName, 'event-config.json');
  const store = createEventConfigStore(root);
  const created = store.writeEventConfig(eventName, {
    location: 'Test Venue',
    scope: 'national',
    date: '2027-01-16',
    ringConfigX: 2,
    ringConfigY: 3
  });
  assert.equal(created.ringConfigX, 2);
  assert.equal(created.ringConfigY, 3);
  assert.equal(Object.hasOwn(created, 'ringConfig'), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), created);
  assert.deepEqual(store.readEventConfig(eventName), created);

  const modified = store.writeEventConfig(eventName, {
    ...created,
    ringConfigX: '4',
    ringConfigY: '5'
  });
  assert.equal(modified.createdAt, created.createdAt);
  assert.equal(modified.location, created.location);
  assert.equal(modified.date, created.date);
  assert.equal(modified.ringConfigX, 4);
  assert.equal(modified.ringConfigY, 5);
  assert.deepEqual(createEventConfigStore(root).readEventConfig(eventName), modified);
  const beforeInvalidSave = fs.readFileSync(file, 'utf8');
  assert.throws(() => store.writeEventConfig(eventName, { ...modified, ringConfigX: 1.5 }), /whole number/);
  assert.equal(fs.readFileSync(file, 'utf8'), beforeInvalidSave);

  for (const ringConfig of ['2 x 3', '2 \u00d7 3']) {
    fs.writeFileSync(file, JSON.stringify({ ...created, ringConfigX: undefined, ringConfigY: undefined, ringConfig }));
    const legacy = store.readEventConfig(eventName);
    assert.equal(legacy.ringConfigX, 2);
    assert.equal(legacy.ringConfigY, 3);
    assert.equal(Object.hasOwn(legacy, 'ringConfig'), false);
    store.writeEventConfig(eventName, legacy);
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file, 'utf8')), 'ringConfig'), false);
  }

  fs.writeFileSync(file, JSON.stringify({ scope: 'national', ringConfigX: 0, ringConfigY: 0, ringConfig: '2 x 3' }));
  assert.equal(store.readEventConfig(eventName).ringConfigX, 0);
  assert.equal(store.readEventConfig(eventName).ringConfigY, 0);
  fs.writeFileSync(file, '{ invalid JSON');
  assert.throws(() => store.readEventConfig(eventName), SyntaxError);
});

test('dimensions default to zero and reject invalid input instead of truncating', () => {
  assert.deepEqual(normalizeEventRingConfig({}), { ringConfigX: 0, ringConfigY: 0 });
  assert.deepEqual(normalizeEventRingConfig({ ringConfigX: '', ringConfigY: 0 }), { ringConfigX: 0, ringConfigY: 0 });
  for (const field of ['ringConfigX', 'ringConfigY']) {
    for (const value of [-1, 1.5, '1.5', '2 rings', true, [], {}, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => normalizeEventRingConfig({ [field]: value }), (error) => {
        assert.equal(error.statusCode, 400);
        assert.match(error.message, new RegExp(field));
        return true;
      });
    }
  }
  assert.throws(() => normalizeEventRingConfig({ ringConfigX: 27 }), /ringConfigX/);
  assert.throws(() => normalizeEventRingConfig({ ringConfigY: 51 }), /ringConfigY/);
});

test('team event settings default off, persist and reject invalid values', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-team-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Event'));
  const store = createEventConfigStore(root);
  const defaults = store.readEventConfig('Event');
  assert.equal(defaults.teamSparringEnabled, false);
  assert.equal(defaults.teamSparringDivisionScope, 'black-belt');
  assert.equal(defaults.teamHyungEnabled, false);
  assert.equal(defaults.teamSparringMaxAge, 18);
  assert.equal(defaults.teamSparringBlackBeltMaxAge, 18);
  assert.equal(defaults.teamSparringGupMaxAge, 18);
  assert.equal(defaults.individualBlackBeltMaxAge, null);
  assert.equal(defaults.individualGupMaxAge, null);

  const created = store.writeEventConfig('Event', {
    scope: 'in-house',
    teamSparringEnabled: true,
    teamSparringDivisionScope: 'gup',
    teamHyungEnabled: true,
    teamSparringMaxAge: 18
  });
  assert.deepEqual(normalizeTeamEventConfig(created), {
    teamSparringEnabled: true,
    teamSparringDivisionScope: 'gup',
    teamHyungEnabled: true,
    teamSparringMaxAge: 18,
    teamSparringBlackBeltMaxAge: 18,
    teamSparringGupMaxAge: 18,
    individualBlackBeltMaxAge: null,
    individualGupMaxAge: null
  });
  assert.deepEqual(store.readEventConfig('Event'), created);

  const beforeInvalidSave = fs.readFileSync(path.join(root, 'Event', 'event-config.json'), 'utf8');
  for (const invalid of [
    { ...created, teamSparringEnabled: 'true' },
    { ...created, teamSparringDivisionScope: 'all' },
    { ...created, teamHyungEnabled: 1 },
    { ...created, teamSparringMaxAge: -1 },
    { ...created, teamSparringMaxAge: 18.5 },
    { ...created, teamSparringMaxAge: 121 },
    { ...created, teamSparringMaxAge: true },
    { ...created, teamSparringMaxAge: '1.5' },
    { ...created, teamSparringBlackBeltMaxAge: 121 },
    { ...created, teamSparringGupMaxAge: 18.5 },
    { ...created, individualBlackBeltMaxAge: -1 },
    { ...created, individualGupMaxAge: '1.5' }
  ]) {
    assert.throws(() => store.writeEventConfig('Event', invalid));
    assert.equal(fs.readFileSync(path.join(root, 'Event', 'event-config.json'), 'utf8'), beforeInvalidSave);
  }
  assert.equal(normalizeTeamEventConfig({ teamSparringMaxAge: '0' }).teamSparringMaxAge, 0);
  assert.equal(normalizeTeamEventConfig({}).teamSparringDivisionScope, 'black-belt');
  assert.deepEqual(
    [normalizeTeamEventConfig({ teamSparringMaxAge: 17 }).teamSparringBlackBeltMaxAge,
      normalizeTeamEventConfig({ teamSparringMaxAge: 17 }).teamSparringGupMaxAge],
    [17, 17]
  );
  assert.equal(normalizeTeamEventConfig({ individualGupMaxAge: '' }).individualGupMaxAge, null);
});

test('event type is required and determines sanctioned policy', (t) => {
  const root = fs.mkdtempSync(path.join(__dirname, 'scope-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Event'));
  const store = createEventConfigStore(root);
  assert.equal(store.readEventConfig('Event').scope, '');
  assert.equal(store.readEventConfig('Event').sanctioned, null);
  for (const scope of ['regional', 'national', 'world', 'in-house']) {
    const config = store.writeEventConfig('Event', { scope });
    assert.equal(store.readEventConfig('Event').scope, scope);
    assert.equal(config.scope, scope);
    assert.equal(config.sanctioned, scope !== 'in-house');
    assert.equal(store.readEventConfig('Event').sanctioned, scope !== 'in-house');
    assert.equal(config.judgeDatabaseEnvironment, scope === 'in-house' ? 'in-house' : 'live');
    assert.equal(isSanctionedTournamentScope(scope), scope !== 'in-house');
  }
  fs.mkdirSync(path.join(root, 'Simulation'));
  const simulationStore = createEventConfigStore(root, { judgeDatabaseEnvironment: 'simulation' });
  const simulationEvent = simulationStore.writeEventConfig('Simulation', { scope: 'regional' });
  assert.equal(simulationEvent.judgeDatabaseEnvironment, 'simulation');
  assert.equal(simulationStore.readEventConfig('Simulation').judgeDatabaseEnvironment, 'simulation');
  const inHouseSimulation = simulationStore.writeEventConfig('Simulation', { scope: 'in-house' });
  assert.equal(inHouseSimulation.judgeDatabaseEnvironment, 'simulation');
  for (const scope of ['', undefined, null, 'Regional', 'international', ' ', 1, true, {}, []]) {
    assert.throws(() => normalizeTournamentScope(scope), (error) => error.statusCode === 400);
    assert.throws(() => store.writeEventConfig('Event', { scope }), /scope/);
  }
  const configFile = path.join(root, 'Event', 'event-config.json');
  fs.writeFileSync(configFile, JSON.stringify({ scope: '' }));
  assert.throws(() => store.readEventConfig('Event'), /scope must be/);
  fs.rmSync(configFile);
  store.writeEventConfig('Event', { scope: 'in-house' });
  const saved = store.readEventConfig('Event');
  fs.writeFileSync(path.join(root, 'Event', 'ring-assignments.json'), JSON.stringify({
    config: { letterCount: 0, numberCount: 0 }, configLockedAt: '2026-01-01', rings: {}
  }));
  assert.throws(() => store.writeEventConfig('Event', { ...saved, scope: 'world' }), /locked/);
  const reset = store.resetRun('Event');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'Event', reset.archive, 'event-config.json'))).scope, 'in-house');
  assert.equal(store.writeEventConfig('Event', { ...saved, scope: 'world' }).scope, 'world');
});

function eventFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-lifecycle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const eventDir = path.join(root, 'Event');
  fs.mkdirSync(eventDir);
  const store = createEventConfigStore(root);
  const config = store.writeEventConfig('Event', { scope: 'regional', ringConfigX: 4, ringConfigY: 4, tournamentDays: 2, location: 'Venue' });
  const assignmentsFile = path.join(eventDir, 'ring-assignments.json');
  const writeState = (state) => fs.writeFileSync(assignmentsFile, JSON.stringify(state));
  return { root, eventDir, store, config, assignmentsFile, writeState };
}

test('creation, saving and reloading derive operational dimensions without an apply step', (t) => {
  const { root, store, config, writeState } = eventFixture(t);
  assert.deepEqual(store.readAssignmentState('Event').config, { letterCount: 4, numberCount: 4 });
  writeState({ config: { letterCount: 1, numberCount: 2 }, rings: {} });
  assert.deepEqual(store.readAssignmentState('Event').config, { letterCount: 4, numberCount: 4 });
  store.writeEventConfig('Event', { ...config, ringConfigX: 2, ringConfigY: 3, tournamentDays: 1 });
  assert.deepEqual(createEventConfigStore(root).readAssignmentState('Event').config, { letterCount: 2, numberCount: 3 });
  assert.equal(store.configurationStatus('Event').configurationLocked, false);
  assert.equal(store.configurationStatus('Event').layoutMismatch, false);
  store.writeEventConfig('Event', { ...config, ringConfigX: 0, ringConfigY: 0 });
  assert.deepEqual(store.readAssignmentState('Event').config, { letterCount: 0, numberCount: 0 });
});

test('unchanged layout preserves unused ring entries and invalid saves change neither file', (t) => {
  const { store, config, assignmentsFile, eventDir, writeState } = eventFixture(t);
  const state = { config: { letterCount: 4, numberCount: 4 }, rings: { 'ring-a-1': { ringLabel: 'A1', phase: 'idle' } } };
  writeState(state);
  store.writeEventConfig('Event', { ...config, location: 'New venue' });
  assert.deepEqual(JSON.parse(fs.readFileSync(assignmentsFile)), state);
  const previous = fs.readFileSync(path.join(eventDir, 'event-config.json'), 'utf8');
  assert.throws(() => store.writeEventConfig('Event', { ...config, ringConfigX: 27 }), /ringConfigX/);
  assert.equal(fs.readFileSync(path.join(eventDir, 'event-config.json'), 'utf8'), previous);
  assert.deepEqual(JSON.parse(fs.readFileSync(assignmentsFile)), state);
});

test('every operational-use signal locks all settings and survives clearing individual rings and reload', (t) => {
  const { root, store, config, writeState } = eventFixture(t);
  const ringSignals = [
    { tabletLabel: 'Tablet' }, { groupDivisionNumber: '1' }, { currentGroupId: '1' },
    { currentGroupDivisionNumber: '1' }, { queuedGroupDivisionNumbers: ['1'] }, { queuedGroupIds: ['1'] },
    { completedGroupDivisionNumbers: ['1'] }, { completedGroupIds: ['1'] }, { phase: 'paused' },
    { checkInCount: 1 }, { checkInTotal: 1 }, { phaseProgress: 10 }, { phaseTotalCount: 1 },
    { phaseHistory: [{}] }, { assignmentStartedAt: '2026-01-01' }
  ];
  for (const signal of [
    { eventStartedAt: '2026-01-01' }, { day2StartedAt: '2026-01-02' },
    ...ringSignals.map((ring) => ({ rings: { 'ring-a-1': ring } }))
  ]) {
    writeState({ config: { letterCount: 4, numberCount: 4 }, rings: {}, ...signal });
    assert.equal(store.configurationStatus('Event').configurationLocked, true, JSON.stringify(signal));
    const locked = store.readAssignmentState('Event');
    assert.ok(locked.configLockedAt);
    for (const change of [{ location: 'Changed' }, { date: '2027-01-01' }, { name: 'Changed' },
      { tournamentDays: 1 }, { ringConfigX: 2 }, {}]) {
      assert.throws(() => store.writeEventConfig('Event', { ...config, ...change }), (error) =>
        error.statusCode === 409 && /Reset the run/.test(error.message));
    }
    writeState({ ...locked, eventStartedAt: '', day2StartedAt: '', rings: {} });
    assert.equal(createEventConfigStore(root).configurationStatus('Event').configurationLocked, true);
  }
  assert.equal(hasOperationalUse({ rings: { a: { phase: 'idle', lastHeartbeatAt: 'old', tabletLabel: '' } } }), false);
});

test('used layout mismatches and results-only events lock without overwriting existing ring state', (t) => {
  const { eventDir, store, writeState } = eventFixture(t);
  const state = { config: { letterCount: 1, numberCount: 2 },
    rings: { 'ring-a-1': { completedGroupDivisionNumbers: ['99'], tabletLabel: 'Offline tablet' } } };
  writeState(state);
  assert.deepEqual(store.configurationStatus('Event'), {
    configurationLocked: true,
    ageDateLocked: false,
    configurationLockReason: require('../backend/eventConfig').CONFIG_LOCK_MESSAGE,
    layoutMismatch: true
  });
  assert.deepEqual(store.readAssignmentState('Event').rings, state.rings);
  assert.deepEqual(store.readAssignmentState('Event').config, state.config);
  writeState({ config: state.config, rings: {} });
  fs.mkdirSync(path.join(eventDir, 'results'));
  fs.writeFileSync(path.join(eventDir, 'results', 'result.json'), '{}');
  assert.equal(store.configurationStatus('Event').configurationLocked, true);
});

test('reset run archives results and state, preserves preparation data and settings, then permits editing', (t) => {
  const { eventDir, store, config, writeState } = eventFixture(t);
  const database = path.join(eventDir, 'tournament.db');
  fs.writeFileSync(database, 'roster and prepared divisions');
  const resultsDir = path.join(eventDir, 'results');
  fs.mkdirSync(path.join(resultsDir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(resultsDir, 'nested', 'packet.json'), '{"winner":"Test"}');
  const rings = { 'ring-a-1': { groupDivisionNumber: '1', queuedGroupDivisionNumbers: ['2'], completedGroupDivisionNumbers: ['3'], tabletLabel: 'Tablet' } };
  writeState({ config: { letterCount: 1, numberCount: 2 }, rings, eventStartedAt: '2026-01-01', day2StartedAt: '2026-01-02' });
  const { archive } = store.resetRun('Event');
  assert.equal(fs.readFileSync(path.join(eventDir, archive, 'results', 'nested', 'packet.json'), 'utf8'), '{"winner":"Test"}');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(eventDir, archive, 'ring-assignments.json'))).rings, rings);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(eventDir, archive, 'event-config.json'))), config);
  assert.equal(fs.readFileSync(database, 'utf8'), 'roster and prepared divisions');
  assert.deepEqual(store.readEventConfig('Event'), config);
  assert.deepEqual(fs.readdirSync(resultsDir), []);
  assert.deepEqual(store.readAssignmentState('Event'), {
    config: { letterCount: 4, numberCount: 4 }, configLockedAt: '', eventStartedAt: '', day2StartedAt: '', rings: {}
  });
  assert.equal(store.configurationStatus('Event').configurationLocked, false);
  store.writeEventConfig('Event', { ...config, ringConfigX: 3, tournamentDays: 1 });
  assert.deepEqual(store.readAssignmentState('Event').config, { letterCount: 3, numberCount: 4 });
  assert.notEqual(store.resetRun('Event').archive, archive);
});

test('failed synchronization rolls back event settings and failed reset restores results', (t) => {
  const { eventDir, store, config, assignmentsFile, writeState } = eventFixture(t);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === assignmentsFile) {
      const error = new Error('Simulated assignment write failure');
      error.code = 'EIO';
      throw error;
    }
    return rename(source, destination);
  });
  assert.throws(() => store.writeEventConfig('Event', { ...config, ringConfigX: 2 }), /Simulated/);
  assert.deepEqual(store.readEventConfig('Event'), config);
  assert.deepEqual(store.readAssignmentState('Event').config, { letterCount: 4, numberCount: 4 });

  const state = { config: { letterCount: 4, numberCount: 4 }, configLockedAt: '2026-01-01', rings: {} };
  writeState(state);
  fs.mkdirSync(path.join(eventDir, 'results'));
  fs.writeFileSync(path.join(eventDir, 'results', 'packet.json'), '{"winner":"Test"}');
  assert.throws(() => store.resetRun('Event'), /Simulated/);
  assert.equal(fs.readFileSync(path.join(eventDir, 'results', 'packet.json'), 'utf8'), '{"winner":"Test"}');
  assert.deepEqual(store.readAssignmentState('Event'), state);
});

test('ring config API preserves identical running layouts and rejects independent or locked changes', async (t) => {
  const express = require('express');
  const { createRingRouter } = require('../backend/ringRoutes');
  const state = { config: { letterCount: 2, numberCount: 3 }, configLockedAt: '2026-01-01',
    eventStartedAt: '2026-01-01', rings: { a: { tabletLabel: 'Tablet', groupDivisionNumber: '10' } } };
  const before = JSON.stringify(state);
  let eventName = 'Event';
  let writes = 0;
  const app = express();
  app.use(express.json());
  app.use('/api', createRingRouter({
    readAssignmentsState: () => state,
    writeAssignmentsState: () => { writes += 1; },
    applyHeartbeatPolicy: () => false,
    readActiveEvent: () => eventName,
    setRingConfig: () => assert.fail('Must never regenerate event rings')
  }));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/rings/config`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const same = await post({ letterCount: 2, numberCount: 3 });
  assert.equal(same.status, 200);
  assert.match((await same.json()).message, /preserved/);
  assert.equal(JSON.stringify(state), before);
  for (const invalid of [{}, { letterCount: true, numberCount: 3 }, { letterCount: 27, numberCount: 3 },
    { letterCount: 2.5, numberCount: 3 }, { letterCount: 2, numberCount: 51 }]) {
    const response = await post(invalid);
    assert.equal(response.status, 400);
    await response.json();
  }
  const changed = await post({ letterCount: 4, numberCount: 4 });
  assert.equal(changed.status, 409);
  assert.match((await changed.json()).error, /locked/);
  assert.equal(JSON.stringify(state), before);
  Object.assign(state, { configLockedAt: '', eventStartedAt: '', rings: {} });
  const unused = await post({ letterCount: 4, numberCount: 4 });
  assert.equal(unused.status, 409);
  assert.match((await unused.json()).error, /Event Setup/);
  eventName = '';
  Object.assign(state, { configLockedAt: '2026-01-01' });
  const root = await post({ letterCount: 4, numberCount: 4 });
  assert.equal(root.status, 409);
  assert.equal(writes, 0);
});

test('ring status normalization retains lifecycle locks and clears run timestamps on assignment reset', () => {
  const { ensureStateStructure, resetAssignments } = require('../modules/ring-status/status.service');
  const state = ensureStateStructure({
    config: { letterCount: 1, numberCount: 1 }, eventStartedAt: '2026-01-01',
    day2StartedAt: '2026-01-02', rings: { 'ring-a-1': { tabletLabel: 'Tablet' } }
  }, hasOperationalUse);
  assert.ok(state.configLockedAt);
  resetAssignments(state);
  assert.equal(hasOperationalUse(state), true);
  assert.equal(ensureStateStructure(state, hasOperationalUse).configLockedAt, state.configLockedAt);
  assert.equal(ensureStateStructure(state, hasOperationalUse).day2StartedAt, '');
  assert.deepEqual(ensureStateStructure({ config: { letterCount: 0, numberCount: 0 } }, hasOperationalUse).rings, {});
});

test('event APIs synchronize an active event, lock every field, and archive/reset without losing saved divisions', async (t) => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const initializeDatabase = require('../db/init');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-api-'));
  fs.mkdirSync(path.join(root, 'db'));
  await initializeDatabase(path.join(root, 'db', 'tournament.db'));
  const judgeFile = path.join(root, 'judge-management-data', 'judges.db');
  await require('../db/judgeManagement').initializeJudgeDatabase(judgeFile);
  const filename = path.join(__dirname, '..', 'group-server.js');
  const { configFile, config } = require('./helpers/httpsFixture').createHttpsFixture(root);
  const tlsConfig = require('../backend/httpsConfig').loadHttpsConfig(configFile);
  const accounts = await require('../backend/accountSessions').createAccountSessions({ file: config.accountDatabase });
  await accounts.createAccount({ userId: 'admin', password: 'A long isolated test password1!', roles: ['administrator', 'judging-coordinator'], actor: 'test' });
  // Run the real routes against an isolated event root without starting fixed-port listeners.
  const source = fs.readFileSync(filename, 'utf8').replace(/\nstartServer\(\)\.catch\((?:async )?\(error\) => \{[\s\S]*?\n\}\);/, '') +
    '\nreturn { app, db, simulatorRouter, authorize: (store, config) => { serverRuntimeState.accountWeb = createAccountWeb({store, config, surface: "pre"}); } };';
  const loadServer = vm.compileFunction(source, ['require', '__dirname', 'console', 'process'], { filename });
  const serverRequire = createRequire(filename);
  const isolatedRequire = (request) => request === './db/judgeManagement'
    ? { ...serverRequire(request), DEFAULT_JUDGE_DATABASE: judgeFile }
    : serverRequire(request);
  const { app, db, simulatorRouter, authorize } = loadServer(isolatedRequire, root,
    { log() {}, warn() {}, error() {} }, { env: { TOURNAMENT_HTTPS_CONFIG: configFile }, argv: [], on() {} });
  authorize(accounts, tlsConfig);
  const https = require('node:https');
  const server = await new Promise((resolve) => {
    const listening = https.createServer(tlsConfig.options, app).listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await simulatorRouter.shutdown();
    await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
    await accounts.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  let cookie = '', csrfToken = '';
  const requestPath = (route, body, method) => new Promise((resolve, reject) => {
    const req = https.request({ hostname: '127.0.0.1', port: server.address().port, path: route,
      servername: config.hostname, ca: fs.readFileSync(config.caFile), method: method || (body === undefined ? 'GET' : 'POST'),
      headers: { Host: 'tourn-svr.home.arpa:3443', Origin: 'https://tourn-svr.home.arpa:3443',
        Cookie: cookie, 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' }
    }, (res) => {
      let raw = '';
      res.on('data', (data) => { raw += data; });
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(raw), headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const request = (route, body, method) => requestPath(`/api${route}`, body, method);
  const login = await request('/account/login', { userId: 'admin', password: 'A long isolated test password1!' });
  assert.equal(login.status, 200);
  cookie = login.headers['set-cookie'][0].split(';')[0];
  csrfToken = login.data.csrfToken;
  assert.deepEqual((await request('/health')).data, { ok: true, message: 'Group server is running' });
  const metadata = {
    eventName: 'Event',
    date: '2027-01-09',
    ringConfigX: 1,
    ringConfigY: 2,
    tournamentDays: 2,
    location: 'Venue',
    scope: 'national',
    teamSparringEnabled: true,
    teamSparringDivisionScope: 'gup',
    teamHyungEnabled: true,
    teamSparringMaxAge: 17,
    teamSparringBlackBeltMaxAge: 16,
    teamSparringGupMaxAge: 17,
    individualBlackBeltMaxAge: 20,
    individualGupMaxAge: 15
  };
  assert.equal((await request('/events/create', { ...metadata, eventName: 'Missing Type', scope: '' })).status, 400);
  assert.equal(fs.existsSync(path.join(root, 'events', 'Missing Type')), false);
  assert.equal((await request('/events/create', { ...metadata, eventName: 'Invalid', scope: 'Regional' })).status, 400);
  assert.equal(fs.existsSync(path.join(root, 'events', 'Invalid')), false);
  assert.equal((await request('/events/create', metadata)).status, 200);
  const savedConfig = (await request('/events/config?eventName=Event')).data.eventConfig;
  assert.equal(savedConfig.scope, 'national');
  assert.equal(savedConfig.date, '2027-01-09');
  assert.equal(savedConfig.sanctioned, true);
  assert.equal(savedConfig.teamSparringEnabled, true);
  assert.equal(savedConfig.teamSparringDivisionScope, 'gup');
  assert.equal(savedConfig.teamHyungEnabled, true);
  assert.equal(savedConfig.teamSparringMaxAge, 17);
  assert.equal(savedConfig.teamSparringBlackBeltMaxAge, 16);
  assert.equal(savedConfig.teamSparringGupMaxAge, 17);
  assert.equal(savedConfig.individualBlackBeltMaxAge, 20);
  assert.equal(savedConfig.individualGupMaxAge, 15);
  assert.deepEqual((await request('/events/list')).data.events, ['Event']);
  const readinessSnapshot = await request('/events/readiness?eventName=Event');
  assert.equal(readinessSnapshot.status, 200);
  assert.equal(readinessSnapshot.data.judgeDatabase.exists, true);
  assert.equal(readinessSnapshot.data.judgeDatabase.available, true);
  assert.equal(readinessSnapshot.data.readiness.length, 8);
  assert.deepEqual(
    readinessSnapshot.data.readiness.slice(2, 4).map(({ key }) => key),
    ['team-sparring', 'team-hyung']
  );
  assert.equal((await request('/events/modify', { ...metadata, scope: 'bad' })).status, 400);
  const partialUpdate = await request('/events/modify', { eventName: 'Event' });
  assert.equal(partialUpdate.data.eventConfig.scope, 'national');
  assert.equal(partialUpdate.data.eventConfig.date, '2027-01-09');
  assert.equal(partialUpdate.data.eventConfig.teamSparringEnabled, true);
  assert.equal(partialUpdate.data.eventConfig.teamSparringDivisionScope, 'gup');
  assert.equal(partialUpdate.data.eventConfig.teamHyungEnabled, true);
  assert.equal(partialUpdate.data.eventConfig.teamSparringMaxAge, 17);
  assert.equal(partialUpdate.data.eventConfig.teamSparringBlackBeltMaxAge, 16);
  assert.equal(partialUpdate.data.eventConfig.teamSparringGupMaxAge, 17);
  const updatedDivisionScope = await request('/events/modify', {
    eventName: 'Event',
    teamSparringDivisionScope: 'both'
  });
  assert.equal(updatedDivisionScope.data.eventConfig.teamSparringDivisionScope, 'both');
  const clearedLimit = await request('/events/modify', {
    eventName: 'Event',
    teamSparringGupMaxAge: null,
    individualBlackBeltMaxAge: null
  });
  assert.equal(clearedLimit.data.eventConfig.teamSparringGupMaxAge, null);
  assert.equal(clearedLimit.data.eventConfig.individualBlackBeltMaxAge, null);
  assert.equal(clearedLimit.data.eventConfig.teamSparringBlackBeltMaxAge, 16);
  assert.equal(clearedLimit.data.eventConfig.individualGupMaxAge, 15);
  const eventDir = path.join(root, 'events', 'Event');
  const assignmentsFile = path.join(eventDir, 'ring-assignments.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(assignmentsFile)).config, { letterCount: 1, numberCount: 2 });
  const sqlite3 = require('sqlite3');
  const eventDb = new sqlite3.Database(path.join(eventDir, 'tournament.db'));
  await new Promise((resolve, reject) => eventDb.run(
    `INSERT INTO competitors (firstName, lastName, rank, age, ageAsOf, groupDivisionNumber, groupDivisionId, groupDivisionName)
     VALUES ('Test', 'Competitor', 'D1', 30, '2027-01-09', 1, 'group-1', 'Division 1'),
       ('Other', 'Competitor', 'G1', 16, '2027-01-09', 2, 'group-2', 'Division 2')`,
    (error) => error ? reject(error) : resolve()
  ));
  await new Promise((resolve, reject) => eventDb.run(
    `INSERT INTO volunteers
      (id, first_name, last_name, association_id, school, rank, certification, primary_type, age, age_as_of)
      VALUES ('vol-1', 'Test', 'Judge', 'JUDGE-1', 'School', 'D3', 'UNKNOWN', 'judging', 30, '2027-01-09')`,
    (error) => error ? reject(error) : resolve()
  ));
  for (let index = 2; index <= 6; index += 1) {
    const rank = index === 6 ? 'G1' : 'D3';
    await new Promise((resolve, reject) => eventDb.run(
      `INSERT INTO volunteers
        (id, first_name, last_name, association_id, school, rank, certification, primary_type, age, age_as_of)
        VALUES (?, ?, 'Official', ?, 'School', ?, 'UNKNOWN', 'judging', 30, '2027-01-09')`,
      [`vol-${index}`, `Judge${index}`, `JUDGE-${index}`, rank],
      (error) => error ? reject(error) : resolve()
    ));
  }
  await new Promise((resolve, reject) => eventDb.close((error) => error ? reject(error) : resolve()));
  const competitors = await request('/competitors?eventName=Event');
  assert.equal(competitors.status, 200);
  assert.deepEqual(competitors.data.map(({ firstName }) => firstName).sort(), ['Other', 'Test']);
  const competitorTable = await request('/competitors/table?eventName=Event');
  assert.equal(competitorTable.status, 200);
  assert.ok(competitorTable.data.headers.includes('firstName'));
  assert.equal(competitorTable.data.rows.length, 2);
  const search = await requestPath('/search?firstName=Test&eventName=Event');
  assert.equal(search.status, 200);
  assert.deepEqual(search.data.map(({ firstName }) => firstName), ['Test']);
  const blockedActivation = await request('/events/activate', { eventName: 'Event' });
  assert.equal(blockedActivation.status, 409);
  assert.ok(blockedActivation.data.readiness.some((check) => !check.ready));
  assert.equal((await request('/events/active')).data.activeEvent, '');
  assert.equal((await request('/events/modify', {
    eventName: 'Event',
    teamSparringEnabled: false,
    teamHyungEnabled: false
  })).status, 200);
  const judgeDb = new (require('sqlite3').Database)(judgeFile);
  const judgeRows = Array.from({ length: 15 }, (_, index) => {
    const number = index + 1;
    const certification = number === 1 ? 'REGIONAL'
      : number <= 5 ? 'CORNER'
        : number === 6 ? 'SK_TK' : 'REGIONAL';
    return [
      `JUDGE-${number}`, number === 1 ? 'Test' : `Judge${number}`,
      number === 1 ? 'Judge' : 'Official', 'School',
      number === 6 ? 'G1' : 'D3', certification, '2027-12-31'
    ];
  });
  await new Promise((resolve, reject) => judgeDb.run(
    `INSERT INTO judges
      (association_id, first_name, last_name, school, rank, certification, certification_expiration)
     VALUES ${judgeRows.map(() => '(?,?,?,?,?,?,?)').join(',')}`,
    judgeRows.flat(),
    (error) => error ? reject(error) : resolve()
  ));
  await new Promise((resolve, reject) => judgeDb.close((error) => error ? reject(error) : resolve()));
  const assignmentDraft = await request('/judge-assignments?eventName=Event');
  assert.equal(assignmentDraft.status, 200);
  const candidateId = (associationId) =>
    assignmentDraft.data.judges.find((candidate) => candidate.associationId === associationId)?.id;
  const centerId = candidateId('JUDGE-1');
  const cornerIds = [2, 3, 4, 5].map((number) => candidateId(`JUDGE-${number}`));
  const sktkId = candidateId('JUDGE-6');
  assert.ok(centerId && cornerIds.every(Boolean) && sktkId);
  const available = [centerId, ...cornerIds, sktkId];
  const completePhase = (phase, phaseName) => ({
    ...phase,
    rings: ['A1'],
    available,
    assignments: {
      A1: {
        center: [centerId],
        corner: phaseName === 'P1' ? cornerIds : cornerIds.slice(0, 2),
        sktk: [sktkId]
      }
    }
  });
  const submitted = await request('/judge-assignments?eventName=Event', {
    revision: assignmentDraft.data.revision, sourceRevision: assignmentDraft.data.sourceRevision,
    approvalAction: 'submit',
    phases: {
      P1: completePhase(assignmentDraft.data.phases.P1, 'P1'),
      P2: completePhase(assignmentDraft.data.phases.P2, 'P2')
    }
  }, 'PUT');
  assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
  const approved = await request('/judge-assignments?eventName=Event', {
    revision: submitted.data.revision, sourceRevision: submitted.data.sourceRevision,
    approvalAction: 'approve', phases: submitted.data.phases
  }, 'PUT');
  assert.equal(approved.status, 200);
  const activation = await request('/events/activate', { eventName: 'Event' });
  assert.equal(activation.status, 200, JSON.stringify(activation.data));
  const modified = { ...metadata, ringConfigX: 2, ringConfigY: 3 };
  assert.equal((await request('/events/modify', modified)).status, 200);
  let board = await request('/rings?eventName=Event');
  assert.equal(board.status, 200);
  assert.equal(board.data.rings.length, 6);
  const ringA1 = board.data.rings.find((ring) => ring.ringLabel === 'A1');
  assert.deepEqual(ringA1.queuedGroupDivisionNumbers, []);
  assert.equal((await request('/events/config?eventName=Event')).data.configurationLocked, false);
  const heartbeat = await request('/rings/ring-a-2/heartbeat', { tabletLabel: 'Test Tablet' });
  assert.equal(heartbeat.status, 200, JSON.stringify(heartbeat.data));
  const queueResult = await request('/rings/ring-a-2/queue?eventName=Event', { groupDivisionNumber: 1 });
  assert.equal(queueResult.status, 200, JSON.stringify(queueResult.data));
  const settings = await request('/events/config?eventName=Event');
  assert.equal(settings.data.configurationLocked, true);
  for (const change of [{ location: 'New venue' }, { tournamentDays: 1 }, { scope: 'world' }, { ringConfigX: 4 }, {}]) {
    const rejected = await request('/events/modify', { ...modified, ...change });
    assert.equal(rejected.status, 409);
    assert.match(rejected.data.error, /locked/);
  }
  const stateBeforeNoop = fs.readFileSync(assignmentsFile, 'utf8');
  assert.equal((await request('/rings/config?eventName=Event', { letterCount: 2, numberCount: 3 })).status, 200);
  assert.equal(fs.readFileSync(assignmentsFile, 'utf8'), stateBeforeNoop);
  assert.equal((await request('/rings/config?eventName=Event', { letterCount: 3, numberCount: 3 })).status, 409);
  assert.equal((await request('/reset', {})).status, 200);
  assert.equal((await request('/events/modify', modified)).status, 409);
  const resultsDir = path.join(eventDir, 'results');
  const resultRecord = {
    serverRecordId: 'record-1',
    submissionId: 'submission-1',
    groupId: 'group-1',
    groupDivisionNumber: 1,
    groupName: 'Division 1',
    ringId: 'ring-a-1',
    ringLabel: 'A1',
    completedAt: '2027-01-09T12:00:00.000Z',
    receivedAt: '2027-01-09T12:01:00.000Z',
    status: 'ACCEPTED',
    completionSnapshot: { phaseHistory: [] },
    packetBlock: {}
  };
  fs.writeFileSync(path.join(resultsDir, 'contract-result.json'), JSON.stringify(resultRecord));
  const resultList = await request('/results');
  assert.equal(resultList.status, 200);
  assert.equal(resultList.data.length, 1);
  assert.equal(resultList.data[0].serverRecordId, 'record-1');
  const groupResults = await request('/results/group/group-1');
  assert.equal(groupResults.status, 200);
  assert.equal(groupResults.data[0].serverRecordId, 'record-1');
  const result = await request('/results/record-1');
  assert.equal(result.status, 200);
  assert.equal(result.data.submissionId, 'submission-1');
  assert.equal((await request('/results/missing')).status, 404);
  assert.equal((await request('/results/group/missing')).status, 404);

  fs.writeFileSync(path.join(resultsDir, 'result.json'), '{"winner":"Test"}');
  const databaseBefore = fs.readFileSync(path.join(eventDir, 'tournament.db'));
  assert.equal((await request('/events/reset-run', { eventName: 'Event' })).status, 400);
  const reset = await request('/events/reset-run', { eventName: 'Event', confirm: true });
  assert.equal(reset.status, 200);
  assert.equal(reset.data.deactivated, true);
  assert.equal(reset.data.activeEvent, '');
  assert.equal(fs.readFileSync(path.join(eventDir, reset.data.archive, 'results', 'result.json'), 'utf8'), '{"winner":"Test"}');
  assert.equal(fs.existsSync(path.join(eventDir, reset.data.archive, 'results', 'contract-result.json')), true);
  assert.deepEqual(fs.readFileSync(path.join(eventDir, 'tournament.db')), databaseBefore);
  assert.equal((await request('/events/active')).data.activeEvent, '');
  assert.equal((await request('/groups?eventName=Event')).data.groups.length, 2);
  assert.equal((await request('/events/config?eventName=Event')).data.configurationLocked, false);
  assert.equal((await request('/events/modify', { ...modified, ringConfigX: 3, tournamentDays: 1 })).status, 200);
  const updatedConfig = await request('/events/config?eventName=Event');
  assert.equal(updatedConfig.data.eventConfig.ringConfigX, 3);
  assert.equal(updatedConfig.data.eventConfig.tournamentDays, 1);

  const imported = await request('/events/import-csv', {
    eventName: 'Event',
    csvName: 'fixture.csv',
    csvText: 'firstName,lastName,dob,associationNumber,gender,rank\nImported,Competitor,1990-01-01,CSV-1,Female,D1'
  });
  assert.equal(imported.status, 200);
  assert.equal(imported.data.imported, true);
  assert.equal(imported.data.normalizedCompetitors.length, 1);
  assert.equal(imported.data.normalizedCompetitors[0].associationNumber, 'CSV-1');
  assert.equal(fs.existsSync(imported.data.csvFilePath), false);
  assert.deepEqual((await request('/competitors?eventName=Event')).data.map(({ firstName }) => firstName), ['Imported']);

  const resetEvent = await request('/events/reset', { eventName: 'Event' });
  assert.equal(resetEvent.status, 200);
  assert.deepEqual(resetEvent.data, { ok: true, eventName: 'Event', activeEvent: '', deactivated: false });
  assert.equal((await request('/events/active')).data.activeEvent, '');
  assert.equal((await request('/events/config?eventName=Event')).data.dbExists, true);
  assert.deepEqual((await request('/competitors?eventName=Event')).data, []);

  const deletedEvent = await request('/events/delete', { eventName: 'Event' });
  assert.equal(deletedEvent.status, 200);
  assert.equal(fs.existsSync(eventDir), false);
  assert.equal((await request('/events/active')).data.activeEvent, '');
  assert.deepEqual((await request('/events/list')).data.events, []);
});
