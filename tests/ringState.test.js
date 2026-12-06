const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { writeJsonAtomicSync } = require('../backend/atomicJsonFile');
const {
  createEmptyRingState,
  createRingStateService
} = require('../modules/ring-status/status.service');

function createService() {
  return createRingStateService({
    rootAssignmentsFile: path.join(os.tmpdir(), 'ring-state-test', 'ring-assignments.json'),
    eventsRoot: path.join(os.tmpdir(), 'ring-state-test', 'events'),
    readActiveEvent: () => '',
    readAssignmentState: () => ({}),
    hasOperationalUse: () => false,
    writeJsonAtomicSync() {},
    loadGroup: () => null
  });
}

test('ring phase transitions preserve history and reset ring state', () => {
  const service = createService();
  const ringState = createEmptyRingState('A1');
  ringState.groupDivisionNumber = '22';
  ringState.currentGroupId = '22';

  service.setRingPhase(ringState, 'check-in');
  assert.equal(ringState.phase, 'setup');
  assert.equal(ringState.phaseHistory.length, 1);
  assert.equal(ringState.phaseHistory[0].name, 'setup');
  assert.ok(Number.isFinite(Date.parse(ringState.phaseHistory[0].startTime)));

  service.setRingPhase(ringState, 'weapons');
  assert.equal(ringState.phase, 'weapons');
  assert.equal(ringState.phaseHistory.length, 2);
  assert.equal(ringState.phaseHistory[0].name, 'setup');
  assert.ok(Number.isFinite(Date.parse(ringState.phaseHistory[0].endTime)));
  assert.equal(ringState.phaseHistory[1].name, 'weapons');

  service.resetRingToScratch(ringState);
  assert.equal(ringState.groupDivisionNumber, '');
  assert.equal(ringState.currentGroupId, '');
  assert.equal(ringState.phase, 'idle');
  assert.deepEqual(ringState.phaseHistory, []);
});

test('active-event assignments are read and persisted under the injected event root', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ring-state-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const eventsRoot = path.join(root, 'events');
  const reads = [];
  const service = createRingStateService({
    rootAssignmentsFile: path.join(root, 'ring-assignments.json'),
    eventsRoot,
    readActiveEvent: () => 'Spring Tournament',
    readAssignmentState: (eventName) => {
      reads.push(eventName);
      return { config: { letterCount: 1, numberCount: 1 }, rings: {} };
    },
    hasOperationalUse: () => false,
    writeJsonAtomicSync,
    loadGroup: () => null
  });

  const state = service.readAssignmentsState();
  const persisted = JSON.parse(fs.readFileSync(
    path.join(eventsRoot, 'Spring Tournament', 'ring-assignments.json'),
    'utf8'
  ));
  assert.deepEqual(reads, ['Spring Tournament']);
  assert.equal(state.rings['ring-a-1'].ringLabel, 'A1');
  assert.deepEqual(persisted.config, { letterCount: 1, numberCount: 1 });
});
