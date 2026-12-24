const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const sqlite3 = require('sqlite3');
const { test } = require('node:test');
const initializeDatabase = require('../db/init');
const importCSV = require('../db/import-csv');
const { createEventCsvSettingsRouter } = require('../backend/eventCsvSettings');
const { createEventManagementRouter } = require('../backend/eventManagementRoutes');
const { createVolunteerRouter } = require('../backend/volunteerRoutes');
const EventCsvSettingsWorkspace = require('../tournament-management/event-csv-settings');

function createElement() {
  return {
    handlers: {},
    innerHTML: '',
    disabled: false,
    textContent: '',
    addEventListener(name, handler) { this.handlers[name] = handler; },
    querySelectorAll() { return []; },
    setAttribute(name, value) { this[name] = value; }
  };
}

test('CSV settings workspace edits event aliases and saves them with the current revision', async () => {
  const elements = new Map([
    'csvSettingsEvent', 'csvSettingsNotice', 'csvRegistrationAliases', 'csvVolunteerAliases',
    'csvSettingsSave', 'csvSettingsReload', 'csvSettingsForm'
  ].map((id) => [id, createElement()]));
  const fieldDefinitions = {
    registration: [{ field: 'firstName', label: 'First name', builtInAliases: ['firstName', 'Given Name'] }],
    volunteers: [{ field: 'firstName', label: 'First name', builtInAliases: ['firstName', 'Given Name'] }]
  };
  let savedBody;
  const response = {
    revision: 'revision-1', registrationAliases: { firstName: ['Screen Name'] }, volunteerAliases: { firstName: [] },
    fieldDefinitions, configurationLocked: false
  };
  const workspace = EventCsvSettingsWorkspace.create({
    document: { getElementById: (id) => elements.get(id) },
    selectedEvent: () => 'Spring Event',
    confirm: () => true,
    request: async (_url, options) => {
      if (!options) return response;
      savedBody = JSON.parse(options.body);
      return { ...response, revision: 'revision-2', registrationAliases: savedBody.registrationAliases };
    }
  });

  await workspace.load();
  assert.match(elements.get('csvRegistrationAliases').innerHTML, /Given Name/);
  assert.match(elements.get('csvRegistrationAliases').innerHTML, /value="firstName, Given Name, Screen Name"/);
  assert.equal(elements.get('csvSettingsSave').disabled, true);
  const input = {
    value: 'firstName, Given Name, Screen Name, Athlete Given Name, Competitor Given',
    getAttribute: (name) => ({
      'data-csv-alias-kind': 'registration',
      'data-csv-alias-field': 'firstName'
    })[name]
  };
  elements.get('csvRegistrationAliases').handlers.input({ target: input });
  assert.equal(workspace.dirty(), true);
  assert.equal(elements.get('csvSettingsSave').disabled, false);
  await elements.get('csvSettingsForm').handlers.submit({ preventDefault() {} });
  await new Promise(setImmediate);
  assert.ok(savedBody.registrationAliases.firstName.includes('Athlete Given Name'));
  assert.ok(savedBody.registrationAliases.firstName.includes('Competitor Given'));
  assert.equal(savedBody.revision, 'revision-1');
  assert.equal(workspace.dirty(), false);
});

test('event CSV aliases persist per event and apply to registration and volunteer imports', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-csv-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const eventName = 'Spring Event';
  const eventDir = path.join(root, eventName);
  const dbPath = path.join(eventDir, 'tournament.db');
  fs.mkdirSync(eventDir, { recursive: true });
  await initializeDatabase(dbPath);
  const legacyDb = new sqlite3.Database(dbPath);
  await new Promise((resolve, reject) => {
    legacyDb.run('ALTER TABLE competitors DROP COLUMN individualCompetitionOptIn', (error) => {
      legacyDb.close((closeError) => error || closeError ? reject(error || closeError) : resolve());
    });
  });
  const config = {
    name: eventName,
    date: '2027-01-09',
    scope: 'regional',
    teamSparringEnabled: true,
    teamHyungEnabled: false
  };
  fs.writeFileSync(path.join(eventDir, 'event-config.json'), JSON.stringify(config));

  let locked = false;
  let importOptions = null;
  const configurationStatus = () => ({
    configurationLocked: locked,
    configurationLockReason: locked ? 'Event settings are locked.' : ''
  });
  const eventService = {
    getEventPaths: (name) => {
      const dir = path.join(root, name);
      return { eventDir: dir, dbPath: path.join(dir, 'tournament.db') };
    }
  };
  const app = express();
  app.use(express.json());
  app.use('/api', createEventCsvSettingsRouter({ eventsRoot: root, configurationStatus }));
  app.use('/api', createVolunteerRouter({ eventsRoot: root, configurationStatus }));
  app.use(createEventManagementRouter({
    eventsRoot: root,
    activeEventFile: path.join(root, 'active-event.json'),
    tournamentDbPath: dbPath,
    readActiveEvent: () => '',
    eventService,
    initializeDatabase,
    readEventConfig: () => config,
    importCSV: async (csvPath, targetDbPath, options) => {
      importOptions = options;
      return importCSV(csvPath, targetDbPath, options);
    },
    currentGroupStore: () => ({ clearGroups() {} })
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (url, method = 'GET', body) => {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, body: await response.json() };
  };
  const settingsUrl = `/api/events/csv-settings?eventName=${encodeURIComponent(eventName)}`;
  const initial = await request(settingsUrl);
  assert.equal(initial.status, 200);
  assert.equal(initial.body.revision, null);
  assert.ok(initial.body.fieldDefinitions.registration.some((field) => field.builtInAliases.includes('Given Name')));

  const saved = await request(settingsUrl, 'PUT', {
    revision: null,
    registrationAliases: { firstName: ['Competitor Given Name'] },
    volunteerAliases: { firstName: ['Volunteer Given Name'] }
  });
  assert.equal(saved.status, 200);
  assert.ok(saved.body.revision);
  const persisted = JSON.parse(fs.readFileSync(path.join(eventDir, 'csv-settings.json'), 'utf8'));
  assert.ok(Array.isArray(persisted.registrationAliases));
  assert.equal(Object.hasOwn(persisted.registrationAliases, 'dob'), false);

  const invalid = await request(settingsUrl, 'PUT', {
    revision: saved.body.revision,
    registrationAliases: { firstName: ['Date of Birth'] },
    volunteerAliases: {}
  });
  assert.equal(invalid.status, 400);
  const stale = await request(settingsUrl, 'PUT', {
    revision: null, registrationAliases: {}, volunteerAliases: {}
  });
  assert.equal(stale.status, 409);

  const importResult = await request('/api/events/import-csv', 'POST', {
    eventName, csvName: 'registration.csv',
    csvText: [
      'Competitor Given Name,Last Name,DOB,Association Number,Individual Competition,Team Sparring?,Team Sparring Team Name,Team Hyung?',
      'Taylor,Tester,2000-01-09,TSD-001,No,Yes,Blue Tigers,No'
    ].join('\n')
  });
  assert.equal(importResult.status, 200);
  assert.deepEqual(importOptions.registrationAliases.firstName, ['Competitor Given Name']);
  assert.deepEqual(importOptions.teamEvents, { teamSparringEnabled: true, teamHyungEnabled: false });
  assert.equal(importResult.body.normalizedCompetitors[0].firstName, 'Taylor');
  assert.equal(importResult.body.normalizedCompetitors[0].individualCompetitionOptIn, 0);
  assert.equal(importResult.body.normalizedCompetitors[0].teamSparringOptIn, 1);
  assert.equal(importResult.body.normalizedCompetitors[0].teamSparringRequestedTeam, 'Blue Tigers');
  assert.equal(importResult.body.normalizedCompetitors[0].teamHyungOptIn, 0);
  const savedRoster = await require('../backend/competitorStore').createCompetitorStore(dbPath).loadCompetitors();
  assert.equal(savedRoster[0].individualCompetitionOptIn, 0);
  assert.equal(savedRoster[0].teamSparringOptIn, 1);
  assert.equal(savedRoster[0].teamSparringRequestedTeam, 'Blue Tigers');
  assert.equal(savedRoster[0].teamHyungOptIn, 0);
  const normalizeCompetitorRow = importCSV.normalizeCompetitorRow;
  const registration = {
    firstName: 'Taylor', lastName: 'Tester', dob: '2000-01-09',
    associationNumber: 'TSD-002', gender: 'Female', rank: 'G1'
  };
  assert.equal(normalizeCompetitorRow(registration, 1, config.date, importOptions.teamEvents).individualCompetitionOptIn, 1);
  assert.equal(normalizeCompetitorRow({
    ...registration, individualCompetitionOptIn: 'No'
  }, 1, config.date, importOptions.teamEvents).individualCompetitionOptIn, 0);
  assert.throws(() => normalizeCompetitorRow({
    ...registration, individualCompetitionOptIn: 'Maybe'
  }, 1, config.date, importOptions.teamEvents), /Individual competition must be Yes or No/);
  assert.throws(() => normalizeCompetitorRow({
    ...registration, teamHyungOptIn: 'Yes'
  }, 1, config.date, importOptions.teamEvents), /Team Hyung registration is disabled/);
  assert.throws(() => normalizeCompetitorRow({
    ...registration, teamSparringOptIn: 'Maybe'
  }, 1, config.date, importOptions.teamEvents), /must be Yes or No/);

  const volunteerDirectory = await request(`/api/volunteers?eventName=${encodeURIComponent(eventName)}`);
  const volunteerImport = await request(`/api/volunteers/import?eventName=${encodeURIComponent(eventName)}`, 'POST', {
    revision: volunteerDirectory.body.revision,
    csv: [
      'Volunteer Given Name,Last Name,DOB,Assoc ID,School,Rank,Certification,Primary Volunteer Type,Secondary Volunteer Type',
      'Jordan,Example,1990-01-09,VOL-001,Example Dojang,D1,,Setup,'
    ].join('\n')
  });
  assert.equal(volunteerImport.status, 200);
  assert.equal(volunteerImport.body.added, 1);
  assert.equal(volunteerImport.body.volunteers[0].firstName, 'Jordan');

  const otherEventDir = path.join(root, 'Other Event');
  fs.mkdirSync(otherEventDir, { recursive: true });
  fs.copyFileSync(dbPath, path.join(otherEventDir, 'tournament.db'));
  const isolated = await request(`/api/events/csv-settings?eventName=${encodeURIComponent('Other Event')}`);
  assert.equal(isolated.status, 200);
  assert.deepEqual(isolated.body.registrationAliases, {});

  locked = true;
  const blocked = await request(settingsUrl, 'PUT', {
    revision: saved.body.revision,
    registrationAliases: {}, volunteerAliases: {}
  });
  assert.equal(blocked.status, 409);
});
