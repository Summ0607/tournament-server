const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createEventService } = require('../backend/eventService');

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-service-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const eventsRoot = path.join(root, 'events');
  const activeEventFile = path.join(eventsRoot, 'active.json');
  const eventDir = path.join(eventsRoot, 'Event');
  fs.mkdirSync(path.join(eventDir, 'results'), { recursive: true });
  fs.writeFileSync(path.join(eventDir, 'tournament.db'), 'old database');
  fs.writeFileSync(path.join(eventDir, 'results', 'result.json'), '{}');
  fs.writeFileSync(path.join(eventDir, 'ring-assignments.json'), '{}');
  fs.writeFileSync(activeEventFile, JSON.stringify({ activeEvent: 'Event' }));

  const readActiveEvent = () => fs.existsSync(activeEventFile)
    ? JSON.parse(fs.readFileSync(activeEventFile, 'utf8')).activeEvent
    : '';

  const calls = [];
  const service = createEventService({
    eventsRoot,
    activeEventFile,
    readActiveEvent,
    readEventConfig: (eventName) => {
      calls.push(['readConfig', eventName]);
      return { ringConfigX: 2, ringConfigY: 3 };
    },
    ringStateService: {
      removeAssignmentsFile(eventName) {
        calls.push(['removeAssignments', eventName]);
        fs.unlinkSync(path.join(eventsRoot, eventName, 'ring-assignments.json'));
      },
      writeDefaultAssignments(eventName, config) {
        calls.push(['writeAssignments', eventName, config]);
        fs.writeFileSync(path.join(eventsRoot, eventName, 'ring-assignments.json'), JSON.stringify({ config }));
      }
    },
    currentGroupStore: (eventName) => ({
      clearGroups() {
        calls.push(['clearGroups', eventName]);
      }
    }),
    initializeDatabase: async (dbPath) => {
      calls.push(['initializeDatabase', dbPath]);
      fs.writeFileSync(dbPath, 'new database');
    }
  });

  return { root, eventsRoot, activeEventFile, eventDir, calls, service };
}

test('event service resolves canonical event paths', (t) => {
  const { eventsRoot, service } = createFixture(t);
  const eventDir = path.join(eventsRoot, 'Event');
  assert.deepEqual(service.getEventPaths('Event'), {
    eventDir,
    dbPath: path.join(eventDir, 'tournament.db'),
    resultsDir: path.join(eventDir, 'results')
  });
});

test('resetting the active event rebuilds it in preparation and deactivates it', async (t) => {
  const { activeEventFile, eventDir, calls, service } = createFixture(t);
  const result = await service.resetEvent('');

  assert.deepEqual(result, { ok: true, eventName: 'Event', activeEvent: '', deactivated: true });
  assert.equal(fs.readFileSync(path.join(eventDir, 'tournament.db'), 'utf8'), 'new database');
  assert.deepEqual(fs.readdirSync(path.join(eventDir, 'results')), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(eventDir, 'ring-assignments.json'), 'utf8')), {
    config: { letterCount: 2, numberCount: 3 }
  });
  assert.equal(fs.existsSync(activeEventFile), false);
  assert.deepEqual(calls.map(([operation]) => operation), [
    'removeAssignments', 'clearGroups', 'initializeDatabase', 'readConfig', 'writeAssignments'
  ]);
});

test('resetting an inactive event does not replace the active tournament', async (t) => {
  const { eventsRoot, activeEventFile, service } = createFixture(t);
  const otherEventDir = path.join(eventsRoot, 'Other');
  fs.mkdirSync(path.join(otherEventDir, 'results'), { recursive: true });
  fs.writeFileSync(path.join(otherEventDir, 'tournament.db'), 'other database');
  fs.writeFileSync(path.join(otherEventDir, 'ring-assignments.json'), '{}');

  const result = await service.resetEvent('Other');

  assert.deepEqual(result, { ok: true, eventName: 'Other', activeEvent: 'Event', deactivated: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(activeEventFile, 'utf8')), { activeEvent: 'Event' });
});

test('event reset reports missing and unspecified events explicitly', async (t) => {
  const { service } = createFixture(t);
  await assert.rejects(service.resetEvent('Missing Event'), (error) => {
    assert.equal(error.statusCode, 404);
    assert.match(error.message, /Event folder not found/);
    return true;
  });

  const noActiveEvent = createEventService({
    eventsRoot: 'unused-events',
    activeEventFile: 'unused-active.json',
    readActiveEvent: () => '',
    readEventConfig: () => ({}),
    ringStateService: { removeAssignmentsFile() {}, writeDefaultAssignments() {} },
    currentGroupStore: () => ({ clearGroups() {} }),
    initializeDatabase: async () => {}
  });
  await assert.rejects(noActiveEvent.resetEvent(''), /eventName is required or no active event is set/);
});
