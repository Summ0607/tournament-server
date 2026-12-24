const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3');
const express = require('express');
const { createTeamStore, deriveTeam, TEAM_SIZE } = require('../backend/teamStore');
const { createTeamRouter } = require('../backend/teamRoutes');
const { createEventConfigStore } = require('../backend/eventConfig');
const { buildTeamCompetitionContract } = require('../backend/teamCompetitionContract');
const { create } = require('../tournament-management/team-management');
const importCSV = require('../db/import-csv');

const EVENT_DATE = '2027-01-09';
const eventConfig = {
  scope: 'regional',
  date: EVENT_DATE,
  teamSparringEnabled: true,
  teamSparringDivisionScope: 'both',
  teamHyungEnabled: true,
  teamSparringMaxAge: 18
};
const members = [
  { id: 1, firstName: 'One', lastName: 'A', rank: 'G1', gender: 'Male', age: 20 },
  { id: 2, firstName: 'Two', lastName: 'B', rank: 'D1', gender: 'Male', age: 18 },
  { id: 3, firstName: 'Three', lastName: 'C', rank: 'D1', gender: 'Male', age: 30 },
  { id: 4, firstName: 'Four', lastName: 'D', rank: 'D1', gender: 'Male', age: 30 },
  { id: 5, firstName: 'Five', lastName: 'E', rank: 'CDB', gender: 'Female', age: 50 },
  { id: 6, firstName: 'Six', lastName: 'F', rank: '', gender: 'Male', age: 25 },
  { id: 7, firstName: 'Seven', lastName: 'G', rank: 'G2', gender: 'Male', age: 24 },
  { id: 8, firstName: 'Eight', lastName: 'H', rank: 'G1', gender: 'Female', age: 17 },
  { id: 9, firstName: 'Nine', lastName: 'I', rank: 'TTLD', gender: 'Male', age: 8 },
  { id: 10, firstName: 'Ten', lastName: 'J', rank: 'D2', gender: 'Female', age: 19, specialNeeds: 1 },
  { id: 11, firstName: 'Eleven', lastName: 'K', rank: 'G3', gender: 'Male', age: 25 },
  { id: 12, firstName: 'Twelve', lastName: 'L', rank: 'D2', gender: 'Male', age: 18 },
  { id: 13, firstName: 'Thirteen', lastName: 'M', rank: 'D3', gender: 'Male', age: 17 }
].map((member) => ({
  ...member,
  ageAsOf: EVENT_DATE,
  studio: 'A',
  dob: '1990-01-01',
  teamSparringOptIn: 1,
  teamHyungOptIn: 1
}));

function query(db, sql, params = []) {
  return new Promise((resolve, reject) => db.run(sql, params, (error) => error ? reject(error) : resolve()));
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(__dirname, 'team-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ['A', 'B']) {
    fs.mkdirSync(path.join(root, name));
    const db = new sqlite3.Database(path.join(root, name, 'tournament.db'));
    await query(db, `CREATE TABLE competitors(
      id INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, rank TEXT, gender TEXT, age INTEGER,
      ageAsOf TEXT, studio TEXT, dob TEXT, specialNeeds INTEGER, teamSparringOptIn INTEGER,
      teamHyungOptIn INTEGER, teamSparringRequestedTeam TEXT, teamHyungRequestedTeam TEXT
    )`);
    for (const member of members) {
      await query(db, 'INSERT INTO competitors VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [
        member.id, member.firstName, member.lastName, member.rank, member.gender, member.age,
        member.ageAsOf, member.studio, member.dob, member.specialNeeds || 0,
        member.teamSparringOptIn, member.teamHyungOptIn, '', ''
      ]);
    }
    await new Promise((resolve) => db.close(resolve));
  }
  const dbPath = (name = 'A') => path.join(root, name, 'tournament.db');
  return { root, dbPath, store: createTeamStore(dbPath(), { eventConfig }) };
}

const input = (ids = [2, 3, 4], discipline = 'TS') => ({ name: 'Team', discipline, memberIds: ids });

test('team rules enforce three opted-in eligible members and choose captain by rank, age, then ID', () => {
  assert.equal(TEAM_SIZE, 3);
  const team = deriveTeam({ discipline: 'TS' }, [members[1], members[2], members[3]], eventConfig);
  assert.equal(team.captain.id, 3);
  assert.equal(team.division, 'Black Belt');
  assert.throws(() => deriveTeam({}, [members[0], members[1], members[2]], eventConfig), /cannot mix Gup and Black Belt/);
  assert.throws(() => deriveTeam({}, [members[5], members[1], members[2]], eventConfig), /unknown rank/);
  assert.throws(() => deriveTeam({}, [members[8], members[0], members[6]], eventConfig), /not eligible/);
  assert.throws(() => deriveTeam({}, [members[9], members[1], members[2]], eventConfig), /not currently eligible/);
});

test('team storage preserves editable lineup order, uniqueness by discipline, and event isolation', async (t) => {
  const { dbPath, store } = await fixture(t);
  const first = await store.save({ ...input(), lineupIds: [2, 4, 3] });
  assert.equal(first.captain.id, 3);
  assert.equal(first.division, 'Black Belt');
  assert.deepEqual(first.lineupIds, [2, 4, 3]);
  const contract = (await store.load()).teamCompetitionContract;
  assert.deepEqual(contract, buildTeamCompetitionContract(eventConfig));
  assert.equal(Object.hasOwn(contract.teamSparring.match, 'tieBreak'), false);
  await assert.rejects(store.save(input()), { statusCode: 409 });
  const gupTeam = await store.save(input([1, 7, 11]));
  const hyung = await store.save(input([2, 3, 4], 'TH'));
  assert.equal(hyung.discipline, 'TH');
  await assert.rejects(store.save({ ...input([1, 7, 11]), name: 'Updated' }, first.id), { statusCode: 409 });
  assert.equal((await store.load()).teams.find((team) => team.id === first.id).name, 'Team');
  assert.equal((await createTeamStore(dbPath('B'), { eventConfig }).load()).teams.length, 0);
  await store.delete(first.id);
  assert.equal((await store.load()).teams.length, 2);
  await store.delete(hyung.id);
  await store.delete(gupTeam.id);
  assert.equal((await store.load()).roster.length, members.length);
  await assert.rejects(store.delete(999), { statusCode: 404 });
  assert.ok(fs.existsSync(dbPath()));
});

test('automatic team previews group requested teams, rank-order valid groups, and flag unresolved groups', async (t) => {
  const { dbPath, store } = await fixture(t);
  const db = new sqlite3.Database(dbPath());
  try {
    await query(db, `UPDATE competitors SET teamSparringRequestedTeam = CASE id
      WHEN 2 THEN 'Black Tigers' WHEN 3 THEN 'Black Tigers' WHEN 4 THEN 'Black Tigers'
      WHEN 1 THEN 'Gup Mix' WHEN 7 THEN 'Gup Mix' WHEN 8 THEN 'Gup Mix' ELSE '' END`);
    await query(db, `UPDATE competitors SET teamHyungRequestedTeam = CASE id
      WHEN 1 THEN 'Hyung Team' WHEN 5 THEN 'Hyung Team' WHEN 7 THEN 'Hyung Team' ELSE '' END`);
  } finally { await new Promise((resolve) => db.close(resolve)); }

  const sparring = await store.buildPlan('TS');
  assert.equal(sparring.groups.length, 1);
  assert.equal(sparring.groups[0].name, 'Black Tigers');
  assert.deepEqual(sparring.groups[0].lineupIds, [3, 4, 2]);
  assert.match(sparring.issues.find((issue) => issue.name === 'Gup Mix').message, /single-gender/);
  assert.ok(sparring.issues.some((issue) => issue.name === 'No requested team name'));
  assert.equal((await store.load()).teams.length, 0, 'previewing must not persist teams');

  const hyung = await store.buildPlan('TH');
  assert.deepEqual(hyung.groups.map((group) => group.name), ['Hyung Team']);
  const saved = await store.save({
    name: sparring.groups[0].name,
    discipline: 'TS',
    memberIds: sparring.groups[0].memberIds,
    lineupIds: sparring.groups[0].lineupIds
  });
  const refreshed = await store.buildPlan('TS');
  assert.deepEqual(refreshed.alreadySaved, [{ name: 'Black Tigers', teamId: saved.id }]);
  assert.equal(refreshed.groups.length, 0);
});

test('team activation readiness requires every opted-in competitor in a valid saved team', async (t) => {
  const { dbPath } = await fixture(t);
  const db = new sqlite3.Database(dbPath());
  try {
    await query(db, 'UPDATE competitors SET teamSparringOptIn=0, teamHyungOptIn=0');
    await query(db, 'UPDATE competitors SET teamSparringOptIn=1, teamSparringRequestedTeam=? WHERE id IN (2,3,4)', ['Black Tigers']);
  } finally { await new Promise((resolve) => db.close(resolve)); }
  const scopedStore = createTeamStore(dbPath(), {
    eventConfig: { ...eventConfig, teamHyungEnabled: false }
  });
  let checks = await scopedStore.activationReadiness();
  assert.equal(checks.length, 1);
  assert.equal(checks[0].key, 'team-sparring');
  assert.equal(checks[0].ready, false);
  assert.match(checks[0].message, /not in a valid saved Team Sparring team/);

  await scopedStore.save(input([2, 3, 4]));
  checks = await scopedStore.activationReadiness();
  assert.equal(checks[0].ready, true);
  assert.equal(checks[0].message, '');
});

test('Team Sparring applies opt-in, Gup gender and In-House age rules; Hyung allows mixed age and gender', async (t) => {
  const { store, dbPath } = await fixture(t);
  const sparring = await store.save(input([1, 7, 11]));
  assert.equal(sparring.division, 'Gup');
  assert.equal(sparring.gender, 'Male');
  await assert.rejects(store.save(input([1, 5, 7])), /single-gender/);
  const hyung = await store.save(input([1, 5, 7], 'TH'));
  assert.equal(hyung.gender, 'Mixed');
  assert.equal(hyung.division, 'Gup');
  await assert.rejects(store.save(input([2, 3, 10])), /not currently eligible/);
  await assert.rejects(store.save(input([2, 3, 9])), /not eligible/);

  const db = new sqlite3.Database(dbPath());
  try {
    await query(db, 'UPDATE competitors SET teamSparringOptIn=0 WHERE id=2');
  } finally { await new Promise((resolve) => db.close(resolve)); }
  await assert.rejects(store.save(input([2, 3, 4])), /opted in/);
});

test('In-House Team Sparring uses an inclusive configured age limit and event-date ages', async (t) => {
  const { dbPath } = await fixture(t);
  const defaultStore = createTeamStore(dbPath(), {
    eventConfig: { ...eventConfig, scope: 'in-house', teamSparringMaxAge: 18 }
  });
  const atMaximumAge = await defaultStore.save(input([2, 12, 13]));
  assert.equal(atMaximumAge.members.find((member) => member.id === 2).age, 18);
  const strictStore = createTeamStore(dbPath(), {
    eventConfig: { ...eventConfig, scope: 'in-house', teamSparringMaxAge: 17 }
  });
  await assert.rejects(strictStore.save(input([2, 12, 13])), /maximum age of 17/);
  await defaultStore.delete(atMaximumAge.id);
  const db = new sqlite3.Database(dbPath());
  try {
    await query(db, 'UPDATE competitors SET ageAsOf=? WHERE id=2', ['2026-01-01']);
  } finally { await new Promise((resolve) => db.close(resolve)); }
  await assert.rejects(strictStore.save(input([2, 3, 4])), /event date/);
});

test('In-House Team Sparring applies separate inclusive Black Belt and Gup age limits', async (t) => {
  const { dbPath } = await fixture(t);
  const store = createTeamStore(dbPath(), {
    eventConfig: {
      ...eventConfig,
      scope: 'in-house',
      teamSparringBlackBeltMaxAge: 17,
      teamSparringGupMaxAge: 25
    }
  });
  const gup = await store.save(input([1, 7, 11]));
  assert.equal(gup.members.every((member) => member.age <= 25), true);
  await assert.rejects(store.save(input([2, 12, 13])), /Black Belt maximum age of 17/);
  assert.deepEqual(buildTeamCompetitionContract({
    scope: 'in-house',
    teamSparringBlackBeltMaxAge: 17,
    teamSparringGupMaxAge: 25
  }).teamSparring.ageLimit.maximumAgeInclusiveByDivision, {
    Gup: 25,
    'Black Belt': 17
  });
});

test('Team Sparring saves are limited to the configured rank divisions', async (t) => {
  const { dbPath } = await fixture(t);
  const blackBeltOnly = createTeamStore(dbPath(), {
    eventConfig: { ...eventConfig, teamSparringDivisionScope: 'black-belt' }
  });
  assert.deepEqual((await blackBeltOnly.load()).teamCompetitionContract.teamSparring.rankDivisions, ['Black Belt']);
  await blackBeltOnly.save(input([2, 3, 4]));
  await assert.rejects(blackBeltOnly.save(input([1, 7, 11])), /not active for the Gup division/);

  const gupOnly = createTeamStore(dbPath(), {
    eventConfig: { ...eventConfig, teamSparringDivisionScope: 'gup' }
  });
  assert.deepEqual((await gupOnly.load()).teamCompetitionContract.teamSparring.rankDivisions, ['Gup']);
  await gupOnly.save(input([1, 7, 11]));
  await assert.rejects(gupOnly.save(input([2, 12, 13])), /not active for the Black Belt division/);
});

test('legacy team membership receives a rank-and-age default lineup on load', async (t) => {
  const { dbPath, store } = await fixture(t);
  const team = await store.save(input([2, 3, 4]));
  const db = new sqlite3.Database(dbPath());
  try {
    await query(db, 'DROP TABLE team_members');
    await query(db, `CREATE TABLE team_members(
      teamId INTEGER NOT NULL, discipline TEXT NOT NULL, competitorId INTEGER NOT NULL,
      PRIMARY KEY(teamId, competitorId), UNIQUE(discipline, competitorId),
      FOREIGN KEY(teamId, discipline) REFERENCES teams(id, discipline) ON DELETE CASCADE,
      FOREIGN KEY(competitorId) REFERENCES competitors(id) ON DELETE RESTRICT
    )`);
    for (const id of [2, 4, 3]) await query(db, 'INSERT INTO team_members VALUES (?,?,?)', [team.id, 'TS', id]);
  } finally { await new Promise((resolve) => db.close(resolve)); }
  const migrated = await store.load();
  assert.deepEqual(migrated.teams[0].lineupIds, [3, 4, 2]);
});

test('concurrent membership claims serialize and a write lock rolls back updates', async (t) => {
  const { dbPath, store } = await fixture(t);
  const attempts = await Promise.allSettled([store.save(input()), store.save(input())]);
  assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find((result) => result.status === 'rejected').reason.statusCode, 409);
  const original = (await store.load()).teams[0];
  let checks = 0;
  const lockedStore = createTeamStore(dbPath(), {
    eventConfig,
    assertWritable: () => {
      if (++checks === 2) throw Object.assign(new Error('Configuration locked before commit'), { statusCode: 409 });
    }
  });
  await assert.rejects(lockedStore.save({ ...input(), name: 'Must not persist' }, original.id), { statusCode: 409 });
  assert.equal((await store.load()).teams[0].name, original.name);
});

test('roster replacement is rejected while teams exist and stale members are reported', async (t) => {
  const { root, dbPath, store } = await fixture(t);
  const team = await store.save(input());
  const csv = path.join(root, 'roster.csv');
  fs.writeFileSync(csv, 'First Name,Last Name,DOB,Association Number\nReplacement,Person,2000-01-01,TSD-002\n');
  await assert.rejects(importCSV(csv, dbPath(), {
    clearExisting: true,
    tournamentDate: EVENT_DATE,
    teamEvents: { teamSparringEnabled: true, teamHyungEnabled: true }
  }), { statusCode: 409 });
  const db = new sqlite3.Database(dbPath());
  try {
    await query(db, `CREATE TRIGGER protect_team_roster BEFORE DELETE ON competitors
      WHEN EXISTS (SELECT 1 FROM team_members WHERE competitorId=OLD.id)
      BEGIN SELECT RAISE(ABORT, 'Teams exist'); END`);
    await assert.rejects(query(db, 'DELETE FROM competitors WHERE id=3'), /Teams exist/);
    await query(db, 'DROP TRIGGER protect_team_roster');
    await query(db, 'DELETE FROM competitors WHERE id=2');
  } finally { await new Promise((resolve) => db.close(resolve)); }
  const stale = (await store.load()).teams.find((row) => row.id === team.id);
  assert.match(stale.error, /Stale competitor IDs: 2/);
  assert.equal(stale.memberIds.length, 3);
});

test('team API requires explicit event scope and returns event configuration and competition contract', async (t) => {
  const { root, store } = await fixture(t);
  const config = createEventConfigStore(root);
  config.writeEventConfig('A', {
    scope: 'in-house', date: EVENT_DATE, teamSparringEnabled: true,
    teamSparringDivisionScope: 'both', teamHyungEnabled: true
  });
  const team = await store.save(input());
  const app = express();
  app.use(express.json());
  app.use('/api', createTeamRouter({
    eventsRoot: root,
    configurationStatus: config.configurationStatus,
    readEventConfig: config.readEventConfig
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/teams`;
  for (const suffix of ['', '?eventName=..', '?eventName=..%2FA', '?eventName=A&eventName=B']) {
    assert.equal((await fetch(base + suffix)).status, 400);
  }
  assert.equal((await fetch(base + '?eventName=Missing')).status, 404);
  const response = await (await fetch(base + '?eventName=A')).json();
  assert.equal(response.eventConfig.scope, 'in-house');
  assert.equal(response.teamCompetitionContract.teamSparring.enabled, true);
  assert.deepEqual(response.teamCompetitionContract.teamSparring.ageLimit.maximumAgeInclusiveByDivision, {
    Gup: 18,
    'Black Belt': 18
  });
  const previewResponse = await fetch(base + '/build?eventName=A', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ discipline: 'TS' })
  });
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.discipline, 'TS');
  assert.equal(preview.groups.length, 0);
  assert.ok(preview.issues.some((issue) => issue.name === 'No requested team name'));
  assert.equal((await store.load()).teams.length, 1, 'preview API must not create teams');
  assert.equal((await fetch(base + '/settings?eventName=A', { method: 'PUT' })).status, 400);
  fs.writeFileSync(path.join(root, 'A', 'ring-assignments.json'), JSON.stringify({ rings: {}, eventStartedAt: 'started' }));
  assert.equal((await (await fetch(base + '?eventName=A')).json()).configurationLocked, true);
  for (const [suffix, method, body] of [
    ['', 'POST', input()],
    [`/${team.id}`, 'PUT', input()],
    [`/${team.id}`, 'DELETE']
  ]) {
    const result = await fetch(base + suffix + '?eventName=A', {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body)
    });
    assert.equal(result.status, 409);
    assert.match((await result.json()).error, /locked/);
  }
  config.resetRun('A');
  assert.equal((await store.load()).teams.length, 1);
});

function frontend({ requestOverride, locked = false, config = eventConfig } = {}) {
  const nodes = new Map();
  const get = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', hidden: false, disabled: false, textContent: '', innerHTML: '', handlers: {},
      addEventListener(name, callback) { this.handlers[name] = callback; },
      setAttribute() {},
      focus() {}
    });
    return nodes.get(id);
  };
  let scope = 'A';
  const requests = [];
  const data = {
    roster: members,
    teams: [],
    eventConfig: config,
    teamCompetitionContract: buildTeamCompetitionContract(config),
    configurationLocked: locked
  };
  const workspace = create({
    document: { getElementById: get },
    selectedEvent: () => scope,
    confirm: () => true,
    request: async (url, options) => {
      requests.push({ url, options });
      if (requestOverride) return requestOverride(url, options, data);
      if (options?.method === 'POST' || options?.method === 'PUT') {
        const body = JSON.parse(options.body);
        const saved = {
          ...body,
          id: 1,
          memberIds: body.lineupIds,
          lineupIds: body.lineupIds,
          members: body.lineupIds.map((id) => members.find((member) => member.id === id)),
          captain: members[2],
          gender: 'Male',
          division: 'Black Belt'
        };
        data.teams = [saved];
      }
      if (options?.method === 'DELETE') data.teams = [];
      return data;
    }
  });
  const select = (id) => get('tmRosterBody').handlers.change({
    target: { checked: true, getAttribute: () => String(id) }
  });
  return { workspace, get, select, requests, data, scope: (value) => { scope = value; } };
}

test('team manager creates teams with ranked default lineup and drag reordering', async () => {
  const page = frontend();
  await page.workspace.load('team-management');
  assert.equal(page.get('tmNotice').hidden, true);
  assert.equal(page.get('tmNotice').textContent, '');
  assert.match(page.get('tmContractSummary').innerHTML, /Saved lineup order defines the corresponding Team Sparring positions/);
  assert.doesNotMatch(page.get('tmContractSummary').innerHTML, /first-point/);
  page.get('tmAdd').handlers.click();
  page.get('tmName').value = 'Manual';
  [2, 3, 4].forEach(page.select);
  assert.match(page.get('tmLineup').innerHTML, /1\. Three C.*2\. Four D.*3\. Two B/s);
  assert.match(page.get('tmCaptain').textContent, /Three C/);
  assert.doesNotMatch(page.get('tmLineup').innerHTML, /Move up|Move down/);
  assert.equal(page.get('tmRosterPicker').hidden, true);
  const dragStart = {
    target: { closest: () => ({ getAttribute: () => '3' }) },
    dataTransfer: { setData() {}, effectAllowed: '' },
    preventDefault() {}
  };
  page.get('tmLineup').handlers.dragstart(dragStart);
  page.get('tmLineup').handlers.drop({
    target: { closest: () => ({ getAttribute: () => '4' }) },
    preventDefault() {}
  });
  assert.match(page.get('tmLineup').innerHTML, /1\. Four D.*2\. Three C.*3\. Two B/s);
  await page.get('tmForm').handlers.submit({ preventDefault() {} });
  const post = page.requests.find((row) => row.options?.method === 'POST');
  assert.deepEqual(JSON.parse(post.options.body).memberIds, [2, 3, 4]);
  assert.deepEqual(JSON.parse(post.options.body).lineupIds, [4, 3, 2]);
  assert.equal(post.url, '/api/teams?eventName=A');
  assert.equal(page.workspace.dirty(), false);
  page.get('tmTeamsBody').handlers.click({
    target: { closest: () => ({ getAttribute: () => '1' }) }
  });
  assert.equal(page.get('tmName').value, 'Manual');
  await page.get('tmDelete').handlers.click();
  assert.equal(page.data.teams.length, 0);
});

test('team manager opens an eligible replacement picker only when requested', async () => {
  const page = frontend();
  await page.workspace.load('team-management');
  page.get('tmAdd').handlers.click();
  page.get('tmName').value = 'Manual';
  [2, 3, 4].forEach(page.select);
  assert.equal(page.get('tmRosterPicker').hidden, true);

  page.get('tmLineup').handlers.click({
    target: { closest: () => ({ getAttribute: (name) => name === 'data-replace-member' ? '3' : null }) }
  });
  assert.equal(page.get('tmRosterPicker').hidden, false);
  assert.match(page.get('tmRosterMode').textContent, /replace Three C/);
  assert.match(page.get('tmRosterBody').innerHTML, /data-member="13"/);
  assert.doesNotMatch(page.get('tmRosterBody').innerHTML, /data-member="1"/);
  page.get('tmLineup').handlers.click({
    target: { closest: () => ({ getAttribute: (name) => name === 'data-replace-member' ? '3' : null }) }
  });
  assert.equal(page.get('tmRosterPicker').hidden, true);
  page.get('tmLineup').handlers.click({
    target: { closest: () => ({ getAttribute: (name) => name === 'data-replace-member' ? '3' : null }) }
  });

  page.get('tmRosterBody').handlers.change({
    target: { checked: true, getAttribute: () => '13' }
  });
  assert.equal(page.get('tmRosterPicker').hidden, true);
  assert.match(page.get('tmLineup').innerHTML, /1\. Thirteen M.*2\. Four D.*3\. Two B/s);
  assert.equal(page.get('tmSave').disabled, false);
});

test('team manager previews requested groups, supports drag reordering, and saves after review', async () => {
  const preview = {
    discipline: 'TS',
    groups: [{
      name: 'Black Tigers', discipline: 'TS', memberIds: [2, 3, 4],
      lineupIds: [3, 4, 2], members: [members[2], members[3], members[1]]
    }, {
      name: 'Silver Eagles', discipline: 'TS', memberIds: [7, 11, 12],
      lineupIds: [7, 11, 12], members: [members[6], members[10], members[11]]
    }],
    issues: [],
    alreadySaved: []
  };
  let savedBody;
  const page = frontend({
    requestOverride: async (url, options, data) => {
      if (url.startsWith('/api/teams/build')) return preview;
      if (options?.method === 'POST') {
        savedBody = JSON.parse(options.body);
        data.teams = [{
          ...savedBody, id: 1, memberIds: savedBody.memberIds, lineupIds: savedBody.lineupIds,
          members: savedBody.lineupIds.map((id) => members.find((member) => member.id === id)),
          captain: members[2], gender: 'Male', division: 'Black Belt'
        }];
      }
      return data;
    }
  });
  await page.workspace.load('team-management');
  await page.get('tmBuildTS').handlers.click();
  assert.match(page.get('tmBuildReport').innerHTML, /Black Tigers/);
  assert.equal(page.data.teams.length, 0);
  page.get('tmBuildReport').handlers.click({
    target: { closest: () => ({ getAttribute: () => '0' }) }
  });
  assert.equal(page.get('tmName').value, 'Black Tigers');
  assert.match(page.get('tmLineup').innerHTML, /1\. Three C.*2\. Four D.*3\. Two B/s);

  const dragStart = {
    target: { closest: () => ({ getAttribute: () => '3' }) },
    dataTransfer: { setData() {}, effectAllowed: '' },
    preventDefault() {}
  };
  page.get('tmLineup').handlers.dragstart(dragStart);
  page.get('tmLineup').handlers.drop({
    target: { closest: () => ({ getAttribute: () => '2' }) },
    preventDefault() {}
  });
  assert.match(page.get('tmLineup').innerHTML, /1\. Four D.*2\. Two B.*3\. Three C/s);
  await page.get('tmForm').handlers.submit({ preventDefault() {} });
  assert.deepEqual(savedBody.memberIds, [3, 4, 2]);
  assert.deepEqual(savedBody.lineupIds, [4, 2, 3]);
  assert.equal(page.get('tmBuildReport').innerHTML.includes('Black Tigers'), false);
  assert.match(page.get('tmBuildReport').innerHTML, /Silver Eagles/);
  assert.match(page.get('tmBuildReport').innerHTML, /data-review-build="0"/);
  assert.doesNotMatch(page.get('tmBuildReport').innerHTML, /data-review-build="0" disabled/);
});

test('team manager blocks ineligible members, retains selections through filters and paginates', async () => {
  const page = frontend();
  page.data.roster = Array.from({ length: 70 }, (_, index) => ({
    ...members[0],
    id: index + 1,
    firstName: `Person ${index + 1}`
  }));
  page.data.teams = [{
    id: 9, name: 'Other discipline', discipline: 'TH', memberIds: [1, 2, 3],
    members: page.data.roster.slice(0, 3), captain: page.data.roster[0], gender: 'Male', division: 'Gup'
  }];
  await page.workspace.load();
  page.get('tmAdd').handlers.click();
  [1, 2, 3].forEach(page.select);
  assert.equal(page.get('tmSave').disabled, false);
  page.get('tmDiscipline').value = 'TH';
  page.get('tmDiscipline').handlers.input();
  assert.equal(page.get('tmSave').disabled, true);
  assert.match(page.get('tmRosterBody').innerHTML, /Already assigned/);
  page.get('tmRosterBody').handlers.change({
    target: { checked: false, getAttribute: () => '3' }
  });
  assert.match(page.get('tmSelected').textContent, /Selected 2/);
  page.get('tmNext').handlers.click();
  assert.match(page.get('tmPage').textContent, /Page 2 of 3/);
  assert.doesNotMatch(page.get('tmRosterBody').innerHTML, /data-member="1"/);
  assert.match(page.get('tmLineup').innerHTML, /Person 1/);
  page.get('tmSearch').value = 'Person 70';
  page.get('tmSearch').handlers.input();
  assert.match(page.get('tmPage').textContent, /Page 1 of 1/);
  assert.match(page.get('tmRosterBody').innerHTML, /data-member="70"/);
});

test('team manager blocks divisions excluded by the event Team Sparring scope', async () => {
  const page = frontend({ config: { ...eventConfig, teamSparringDivisionScope: 'black-belt' } });
  await page.workspace.load('team-management');
  page.get('tmAdd').handlers.click();
  page.get('tmName').value = 'Gup team';
  [1, 7, 11].forEach(page.select);
  assert.equal(page.get('tmSave').disabled, true);
  assert.match(page.get('tmRosterBody').innerHTML, /Team Sparring is not active for the Gup division/);
});

test('team manager loading errors and configuration locks do not report success', async () => {
  const locked = frontend({ locked: true });
  await locked.workspace.load();
  assert.equal(locked.get('tmAdd').disabled, true);
  assert.match(locked.get('tmLock').textContent, /reset the run/);
  const failing = frontend({
    requestOverride: async (_url, options, data) => {
      if (options) throw new Error('Team save failed');
      return data;
    }
  });
  await failing.workspace.load();
  failing.get('tmAdd').handlers.click();
  failing.get('tmName').value = 'Manual';
  [2, 3, 4].forEach(failing.select);
  await failing.get('tmForm').handlers.submit({ preventDefault() {} });
  assert.match(failing.get('tmNotice').textContent, /Team save failed/);
  assert.equal(failing.workspace.dirty(), true);
  let release;
  const late = frontend({ requestOverride: () => new Promise((resolve) => { release = resolve; }) });
  const loading = late.workspace.load();
  late.scope('');
  await late.workspace.load();
  release({ ...late.data, teams: [{ id: 9, name: 'Wrong scope' }] });
  await loading;
  assert.doesNotMatch(late.get('tmTeamsBody').innerHTML, /Wrong scope/);
  assert.equal(late.get('tmAdd').disabled, true);
  const error = frontend({ requestOverride: async () => { throw new Error('Roster unavailable'); } });
  await error.workspace.load();
  assert.match(error.get('tmNotice').textContent, /Roster unavailable/);
  assert.equal(error.get('tmAdd').disabled, true);
});
