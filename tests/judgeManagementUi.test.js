const { test } = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('../tournament-management/judge-management');
const { defaults } = require('../backend/judgeManagementRoutes');
const { certificationLevels, judgeRankOptions } = require('../db/judgeCertification');

test('Simulation judge-pool setup restores the list and deletion stays in Simulation mode', async (t) => {
  const previousGlobals = {
    BrowserSession: global.BrowserSession, location: global.location, history: global.history
  };
  global.BrowserSession = { hasRole: (role) => role === 'administrator' };
  global.location = { href: 'https://tournament.test/tournament-management?view=judge-management&judgeEnvironment=simulation' };
  global.history = {
    replaceState(_state, _title, url) {
      global.location.href = new URL(url, global.location.href).href;
    }
  };
  t.after(() => {
    for (const [name, value] of Object.entries(previousGlobals)) {
      if (value === undefined) delete global[name];
      else global[name] = value;
    }
  });

  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', innerHTML: '', textContent: '', handlers: {}, disabled: false,
      addEventListener(name, fn) { this.handlers[name] = fn; },
      setAttribute() {}, querySelectorAll() { return []; }
    });
    return nodes.get(id);
  };
  const state = {
    asOf: '2026-11-25', revision: 0, aliases: defaults, ranks: judgeRankOptions(),
    certificationLevels: certificationLevels(), judges: [], tests: [], experience: [], eligibility: [],
    simulationMode: true, manualJudgeEntryAllowed: true, databaseLabel: 'Simulation'
  };
  let configured = false;
  for (const panel of ['jmJudges', 'jmTesting', 'jmEligibility', 'jmExperience', 'jmCsvSettings', 'jmAdd', 'jmImport']) {
    node(panel).hidden = panel !== 'jmJudges';
  }
  const workspace = create({
    document: { getElementById: node }, confirm: () => true,
    prompt: () => 'DELETE SIMULATION JUDGE DATABASE', showPanel() {},
    request: async (url, options) => {
      calls.push({ url, options });
      if (url === '/api/judge-management-environment') return { simulationConfigured: configured };
      if (url === '/api/judge-management-environment/simulation') {
        configured = options.method !== 'DELETE';
        return { judgeCount: 180, priorExperienceCount: 54 };
      }
      return state;
    }
  });
  node('jmSimulationDate').value = '2026-11-25';
  await workspace.load();
  assert.equal(node('jmSimulationDateLabel').hidden, false);
  assert.equal(node('jmSimulationJudgeCountLabel').hidden, false);
  assert.equal(node('jmSimulationSetup').hidden, false);
  assert.equal(node('jmSimulationDelete').hidden, true);
  assert.equal(node('jmSimulationJudgeCount').value, '180');
  node('jmSimulationJudgeCount').value = '240';
  await node('jmSimulationSetup').handlers.click();

  const setup = calls.find((call) => call.url === '/api/judge-management-environment/simulation');
  assert.equal(setup.options.method, 'POST');
  assert.equal(setup.options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(setup.options.body), { date: '2026-11-25', judgeCount: 240 });
  assert.equal(node('jmJudges').hidden, false, 'setup restores the selected Judge Management panel');
  assert.equal(node('jmSimulationDateLabel').hidden, true, 'setup fields hide after the pool is configured');
  assert.equal(node('jmSimulationJudgeCountLabel').hidden, true);
  assert.equal(node('jmSimulationDelete').hidden, false);

  await node('jmSimulationDelete').handlers.click();
  const deletion = calls.find((call) => call.options?.method === 'DELETE');
  assert.ok(deletion);
  assert.equal(deletion.options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(deletion.options.body), { confirmation: 'DELETE SIMULATION JUDGE DATABASE' });
  assert.equal(node('jmEnvironment').value, 'simulation');
  assert.match(global.location.href, /judgeEnvironment=simulation/);
  assert.equal(node('jmSimulationSetup').hidden, false, 'deletion leaves the Simulation setup controls available');

  node('jmEnvironment').value = 'live';
  await node('jmEnvironment').handlers.change();
  assert.equal(node('jmEnvironment').value, 'live');
  assert.match(global.location.href, /judgeEnvironment=live/);
  assert.equal(node('jmSimulationDateLabel').hidden, true, 'Simulation controls stay hidden for Tournament');
  assert.equal(node('jmSimulationJudgeCountLabel').hidden, true);
  assert.equal(node('jmSimulationSetup').hidden, true);
  assert.equal(node('jmSimulationDelete').hidden, true);
  assert.equal(node('jmJudges').hidden, false, 'switching back to Live restores the selected panel');
});

test('only an Administrator can enable In-House functionality and the setting remains review-gated', async (t) => {
  const previousGlobals = {
    BrowserSession: global.BrowserSession, location: global.location, history: global.history
  };
  global.BrowserSession = { hasRole: (role) => role === 'administrator' };
  global.location = { href: 'https://tournament.test/tournament-management?view=judge-management&judgeEnvironment=live' };
  global.history = {
    replaceState(_state, _title, url) {
      global.location.href = new URL(url, global.location.href).href;
    }
  };
  t.after(() => {
    for (const [name, value] of Object.entries(previousGlobals)) {
      if (value === undefined) delete global[name];
      else global[name] = value;
    }
  });

  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', innerHTML: '', textContent: '', handlers: {}, hidden: false, disabled: false,
      addEventListener(name, fn) { this.handlers[name] = fn; },
      setAttribute() {}, querySelectorAll() { return []; }
    });
    return nodes.get(id);
  };
  for (const panel of ['jmJudges', 'jmTesting', 'jmEligibility', 'jmExperience', 'jmCsvSettings', 'jmAdd', 'jmImport']) {
    node(panel).hidden = panel !== 'jmJudges';
  }
  const state = {
    asOf: '2026-12-07', revision: 1, aliases: defaults, ranks: judgeRankOptions(),
    certificationLevels: certificationLevels(), judges: [], tests: [], experience: [], eligibility: [],
    simulationMode: false, judgeEnvironment: 'live', manualJudgeEntryAllowed: false,
    databaseLabel: 'Live Judge Management'
  };
  let featureStatus = { enabled: false, approvalRequired: true, revision: 0 };
  const workspace = create({
    document: { getElementById: node }, confirm: () => true, showPanel() {},
    request: async (url, options) => {
      calls.push({ url, options });
      if (url === '/api/judge-management-environment') {
        return { simulationConfigured: false, inHouseConfigured: true, inHouseFeature: featureStatus };
      }
      if (url === '/api/in-house-judge-feature') {
        featureStatus = { enabled: true, approvalRequired: true, revision: 1 };
        return featureStatus;
      }
      return state;
    }
  });
  await workspace.load();
  assert.equal(node('jmInHouseFeatureControls').hidden, false);
  assert.equal(node('jmInHouseFeatureToggle').textContent, 'Enable In-House');

  await node('jmInHouseFeatureToggle').handlers.click();
  const update = calls.find((call) => call.url === '/api/in-house-judge-feature');
  assert.equal(update.options.method, 'PUT');
  assert.deepEqual(JSON.parse(update.options.body), { enabled: true, revision: 0 });
  assert.equal(node('jmInHouseFeatureStatus').textContent,
    'In-House enabled - approval required');
  assert.match(node('jmNotice').textContent, /Approve the current roster/);

  global.location.href = 'https://tournament.test/tournament-management?view=judge-management&judgeEnvironment=in-house';
  state.judgeEnvironment = 'in-house';
  state.manualJudgeEntryAllowed = true;
  state.inHouseApproval = { status: 'empty', approved: false };
  await workspace.load();
  assert.equal(node('jmInHouseFeatureStatus').textContent, 'In-House enabled');
  assert.equal(node('jmInHouseApprovalStatus').textContent, 'Roster empty - import judges before approval');

  state.judges = [{
    id: 1, associationId: 'EC-1', firstName: 'Event', lastName: 'Judge',
    school: 'Studio', rank: 'D1', certification: 'UNCERTIFIED', expiration: '', status: 'Active'
  }];
  state.inHouseApproval = { status: 'approval-required', approved: false };
  await workspace.load();
  assert.equal(node('jmInHouseFeatureStatus').textContent,
    'In-House enabled - approval required');
});

test('In-House roster approval is managed once from Judge Management', async (t) => {
  const previousGlobals = {
    BrowserSession: global.BrowserSession, location: global.location, history: global.history
  };
  global.BrowserSession = { hasRole: (role) => role === 'judging-coordinator' };
  global.location = { href: 'https://tournament.test/tournament-management?view=judge-management&judgeEnvironment=in-house' };
  global.history = {
    replaceState(_state, _title, url) {
      global.location.href = new URL(url, global.location.href).href;
    }
  };
  t.after(() => {
    for (const [name, value] of Object.entries(previousGlobals)) {
      if (value === undefined) delete global[name];
      else global[name] = value;
    }
  });

  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', innerHTML: '', textContent: '', handlers: {}, hidden: false, disabled: false,
      addEventListener(name, fn) { this.handlers[name] = fn; },
      setAttribute() {}, querySelectorAll() { return []; }
    });
    return nodes.get(id);
  };
  for (const panel of ['jmJudges', 'jmTesting', 'jmEligibility', 'jmExperience', 'jmCsvSettings', 'jmAdd', 'jmImport']) {
    node(panel).hidden = panel !== 'jmJudges';
  }
  const judge = {
    id: 1, associationId: 'STUDIO-1', firstName: 'Studio', lastName: 'Judge',
    school: 'Studio', rank: 'D1', certification: 'UNCERTIFIED', expiration: '', status: 'Active'
  };
  let approved = false;
  const state = {
    asOf: '2026-12-07', revision: 4, aliases: defaults, ranks: judgeRankOptions(),
    certificationLevels: certificationLevels(), judges: [judge], tests: [],
    experience: [{ id: 1, judgeId: 1, eventName: 'Practice', eventDate: '2026-12-01',
      location: 'Studio', role: 'CORNER_JUDGE', eventScope: 'IN_HOUSE', logVerified: 0 }],
    eligibility: [],
    simulationMode: false, judgeEnvironment: 'in-house', manualJudgeEntryAllowed: true,
    inHouseApproval: { approved: false, message: 'Approve the shared roster before using it.' }
  };
  const workspace = create({
    document: { getElementById: node }, confirm: () => true, showPanel() {},
    request: async (url, options) => {
      calls.push({ url, options });
      if (url === '/api/judge-management-environment') {
        return { simulationConfigured: false, inHouseConfigured: true };
      }
      if (url === '/api/judge-management/approval') {
        approved = true;
        return { approved: true };
      }
      return approved
        ? { ...state, inHouseApproval: { approved: true, approvedBy: 'studio-coordinator', message: 'Approved by studio-coordinator.' } }
        : state;
    }
  });
  await workspace.load();
  assert.equal(node('jmInHouseFeatureControls').hidden, true);
  assert.equal(node('jmInHouseApproval').hidden, false);
  assert.equal(node('navJudgeExperience').hidden, true);
  assert.equal(node('jmExperience').hidden, true);
  assert.equal(node('jmDataSource').hidden, true);
  assert.equal(node('jmInHouseApprovalStatus').textContent, 'Approval required');
  assert.equal(node('jmApproveInHouseDb').disabled, false);

  await node('jmApproveInHouseDb').handlers.click();
  const approvalRequest = calls.find((call) => call.url === '/api/judge-management/approval');
  assert.equal(approvalRequest.options.method, 'POST');
  assert.deepEqual(JSON.parse(approvalRequest.options.body), { revision: 4 });
  assert.equal(node('jmInHouseApprovalStatus').textContent, 'Approved by studio-coordinator');
  assert.equal(node('jmApproveInHouseDb').disabled, true);

  node('jmBody').handlers.click({ target: { closest: () => ({ getAttribute: () => '1' }) } });
  assert.equal(node('jmJudgeExperienceEditor').hidden, true);
  await node('jmForm').handlers.submit({ preventDefault() {} });
  const savedJudge = calls.find((call) => call.url === '/api/judge-management/1');
  assert.ok(savedJudge);
  assert.equal(Object.hasOwn(JSON.parse(savedJudge.options.body), 'experience'), false);
});

test('Event Coordinators see only the In-House roster setup and import controls', async () => {
  const previousSession = global.BrowserSession;
  global.BrowserSession = { hasRole: (role) => role === 'event-coordinator' };
  try {
    const nodes = new Map(), calls = [];
    const node = (id) => {
      if (!nodes.has(id)) nodes.set(id, {
        value: '', innerHTML: '', textContent: '', handlers: {}, files: [], disabled: false,
        hidden: false, attributes: {}, addEventListener(name, fn) { this.handlers[name] = fn; },
        setAttribute(name, value) { this.attributes[name] = value; }, querySelectorAll() { return []; }
      });
      return nodes.get(id);
    };
    const judge = {
      id: 1, associationId: 'EC-1', firstName: 'Event', lastName: 'Judge',
      school: 'Studio', rank: 'D1', certification: 'UNCERTIFIED', expiration: '', status: 'Active'
    };
    const state = {
      asOf: '2026-12-07', revision: 3, aliases: defaults, ranks: judgeRankOptions(),
      certificationLevels: certificationLevels(), judges: [judge], tests: [{ judgeId: 1 }],
      experience: [{ judgeId: 1 }], eligibility: [{ judgeId: 1 }],
      certificationHistory: [{ judgeId: 1 }], manualJudgeEntryAllowed: true,
      judgeEnvironment: 'in-house', inHouseApproval: { status: 'empty', approved: false }
    };
    const workspace = create({
      document: { getElementById: node }, confirm: () => true,
      request: async (url, options) => {
        calls.push({ url, options });
        return url === '/api/judge-management-environment'
          ? { inHouseConfigured: true, inHouseFeature: { enabled: true, approvalRequired: true, revision: 2 } }
          : state;
      }
    });
    await workspace.load();
    assert.equal(node('jmEnvironmentControls').hidden, false);
    assert.equal(node('jmEnvironment').hidden, true);
    assert.equal(node('jmEnvironment').value, 'in-house');
    assert.equal(node('jmEventCoordinatorEnvironment').hidden, false);
    assert.equal(node('jmImportJudges').hidden, false);
    assert.equal(node('jmAddJudge').hidden, true);
    assert.equal(node('jmDelete').hidden, true);
    assert.equal(node('jmDatabaseMaintenance').hidden, true);
    assert.equal(node('jmResetDatabase').hidden, true);
    assert.equal(node('jmApproveInHouseDb').hidden, true);
    assert.equal(node('jmInHouseApprovalStatus').textContent, 'Roster empty - import judges before approval');
    assert.match(node('jmBody').innerHTML, /Import-only/);
    assert.doesNotMatch(node('jmBody').innerHTML, /data-jm-edit=/);
  } finally {
    if (previousSession === undefined) delete global.BrowserSession;
    else global.BrowserSession = previousSession;
  }
});

test('Judge pool selector uses event-type labels and aligns its control row', () => {
  const fs = require('node:fs'), path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'tournament-management', 'index.html'), 'utf8');
  assert.match(html, /<label>Judge DB<select id="jmEnvironment"><option value="live">Tournament<\/option><option value="in-house">In-House<\/option><option value="simulation">Simulation<\/option><\/select><\/label>/);
  assert.match(html, /id="jmEnvironmentControls" class="jm-toolbar jm-environment-toolbar"/);
  assert.match(html, /#judgeManagementView \.jm-environment-toolbar \{ align-items: flex-start; margin-bottom: 8px; \}/);
  assert.doesNotMatch(html, /id="jmEnvironmentStatus"/);
  assert.match(html, /#judgeManagementView \.jm-environment-toolbar\[hidden\],[\s\S]*?#judgeManagementView \.jm-environment-toolbar > \[hidden\] \{ display: none; \}/);
});

test('completed-service attestation uses the shared inline checkbox layout', () => {
  const fs = require('node:fs'), path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'tournament-management', 'index.html'), 'utf8');
  assert.match(html, /<label class="jm-check"><input id="jmServiceCompleted" type="checkbox" required> I confirm/);
  assert.match(html, /#judgeManagementView label\.jm-check \{[^}]*flex-direction: row;[^}]*align-items: center;/);
  assert.match(html, /id="jmServicePacketsReload">Load service packets/);
  assert.match(html, /coordinators must verify it separately/);
});

test('Live Judge Management leaves trusted roster import to Event Setup', async () => {
  const fs = require('node:fs'), path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'tournament-management', 'index.html'), 'utf8');
  const importSection = html.match(/<section id="jmImport" hidden>([\s\S]*?)<\/section>/)?.[1] || '';
  const importPanel = importSection.match(/<div class="jm-panel">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(importPanel, /id="jmImportCancel" class="db-secondary-action">Back to Judges/);
  assert.match(html, /id="jmImportJudges" class="db-import-primary"/);
  assert.match(html, /id="jmImportRun" class="db-import-primary">Import CSV/);
  assert.match(html, /#judgeManagementView #jmNotice\[data-state="success"\][^{]*\{[^}]*color:\s*#166116/);
  assert.match(html, /id="jmResetDatabase"[^>]*>Reset Judge Database/);
  assert.match(html, /id="jmDataSource"/);
  const judgeList = html.match(/<section id="jmJudges" hidden>([\s\S]*?)<\/section>/)?.[1] || '';
  assert.ok(judgeList.indexOf('id="jmDelete"') < judgeList.indexOf('<div class="table-wrap">'), 'selected actions are above the judge list');
  const maintenance = judgeList.match(/<details id="jmDatabaseMaintenance" class="jm-database-maintenance">[\s\S]*?<\/details>/)?.[0] || '';
  assert.match(maintenance, /<summary>Database maintenance<\/summary>[\s\S]*id="jmResetDatabase"/);
  assert.doesNotMatch(maintenance.match(/^<details[^>]*>/)?.[0] || '', /\bopen\b/,
    'database reset details are collapsed by default');
  assert.ok(judgeList.indexOf('id="jmDatabaseMaintenance"') > judgeList.indexOf('id="jmDataSource"') &&
    judgeList.indexOf('id="jmResetDatabase"') < judgeList.indexOf('id="jmClearFilters"'), 'database reset is visible above filters and the judge list');
  assert.match(html, /#judgeManagementView #jmJudges > \.jm-panel \{ padding: 8px 10px; margin-bottom: 8px; \}/);
  assert.match(html, /class="jm-in-house-status-row"/);
  assert.match(html, /#judgeManagementView \.jm-database-maintenance \{ width: fit-content; max-width: 100%;/);
  assert.match(html, /<th scope="col">School <details class="db-column-filter"[\s\S]*?id="jmFilterSchool"/);
  assert.match(html, /<th scope="col">Certification <details class="db-column-filter"[\s\S]*?id="jmFilterCertification"/);
  assert.match(html, /<th scope="col">Expiration <details class="db-column-filter"[\s\S]*?id="jmFilterExpiration"/);
  assert.match(html, /<th scope="col">Status <details class="db-column-filter"[\s\S]*?id="jmFilterStatus"/);
  assert.match(html, /data-help-source="In-House roster approval" data-help-for="judge-management"/);
  assert.match(html, /data-help-source="Database maintenance" data-help-for="judge-management"/);
  const judgeManagementJs = fs.readFileSync(path.join(__dirname, '..', 'tournament-management', 'judge-management.js'), 'utf8');
  assert.match(judgeManagementJs, /Type CLEAR ALL JUDGES to continue/);

  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', innerHTML: '', textContent: '', handlers: {}, files: [], disabled: false,
      attributes: {}, addEventListener(name, fn) { this.handlers[name] = fn; },
      setAttribute(name, value) { this.attributes[name] = value; }, querySelectorAll() { return []; }
    });
    return nodes.get(id);
  };
  const judge = { id: 1, associationId: 'NEW-1', firstName: 'New', lastName: 'Judge',
    school: 'School', rank: 'D1', certification: 'CORNER', status: 'Active' };
  const state = { revision: 1, aliases: defaults, ranks: judgeRankOptions(),
    databaseLabel: 'Live Judge Management (judge-management-data\\judges.db)',
    manualJudgeEntryAllowed: false,
    certificationLevels: certificationLevels(), judges: [], tests: [], experience: [], eligibility: [] };
  const updated = { ...state, revision: 2, judges: [judge], added: 1, updated: 0 };
  const cleared = { ...state, revision: 3 };
  const workspace = create({ document: { getElementById: node }, confirm: () => true,
    prompt: () => null,
    request: async (url, options) => {
      calls.push({ url, options });
      return url === '/api/judge-management' ? state : url === '/api/judge-management/reset' ? cleared : updated;
    } });
  await workspace.load();
  assert.equal(node('jmAddJudge').hidden, true, 'manual judge creation is unavailable for the Live DB');
  assert.equal(node('jmImportJudges').hidden, true, 'Live roster import is available from the selected Event Setup instead');
  assert.equal(calls.some((call) => call.url === '/api/judge-management-import'), false);
  assert.equal(node('jmDataSource').textContent, 'Import target: Tournament judge pool.');
  assert.equal(node('jmDelete').hidden, true);
  assert.equal(node('jmDatabaseMaintenance').hidden, true);
  assert.equal(node('jmResetDatabase').hidden, true);
  assert.equal(calls.some((call) => call.url === '/api/judge-management/delete'), false);
  assert.equal(calls.some((call) => call.url === '/api/judge-management/reset'), false);
});

test('tablet service intake imports packets only as pending experience', async () => {
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', innerHTML: '', textContent: '', handlers: {}, disabled: false,
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {},
      querySelectorAll() { return []; }
    });
    return nodes.get(id);
  };
  const state = { asOf: '2026-01-15', revision: 7, aliases: defaults, ranks: judgeRankOptions(),
    certificationLevels: certificationLevels(), judges: [], tests: [], experience: [], eligibility: [] };
  const record = {
    submissionId: '123e4567-e89b-12d3-a456-426614174000', eventName: 'Event A',
    ringId: 'ring-a-1', phase: 'P1', importedAt: '', event: { date: '2026-01-15', scope: 'REGIONAL' },
    packet: { divisions: [{ seats: { center: [{ associationId: 'ID1' }] }, history: [] }] }
  };
  const workspace = create({
    document: { getElementById: node },
    confirm: () => true, showPanel() {},
    request: async (url, options) => {
      calls.push({ url, options });
      if (url === '/api/judge-management/service-packets') return { packets: [record] };
      return { ...state, added: 1, duplicates: 0 };
    }
  });
  await workspace.load();
  await node('jmServicePacketsReload').handlers.click();
  assert.match(node('jmServicePacketsBody').innerHTML, /Ring ring-a-1 — P1/);
  const importButton = {
    disabled: false,
    getAttribute: () => record.submissionId,
    closest: () => ({ querySelectorAll: () => [] })
  };
  await node('jmServicePacketsBody').handlers.click({
    target: { closest: (selector) => selector.includes('replacement-reviews-save') ? null : importButton }
  });
  const request = calls.find((call) => call.url.includes('/import'));
  assert.ok(request);
  assert.equal(request.options.method, 'POST');
  assert.equal(JSON.parse(request.options.body).confirmImport, true);
  assert.equal(JSON.parse(request.options.body).eventName, 'Event A');
  assert.doesNotMatch(request.options.body, /logVerified|verified/);

});

test('flagged tablet replacements require saved affected-party decisions before import', async () => {
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', innerHTML: '', textContent: '', handlers: {}, disabled: false,
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {},
      querySelectorAll() { return []; }
    });
    return nodes.get(id);
  };
  const state = { asOf: '2026-01-15', revision: 7, aliases: defaults, ranks: judgeRankOptions(),
    certificationLevels: certificationLevels(), judges: [], tests: [], experience: [], eligibility: [] };
  const record = {
    submissionId: '123e4567-e89b-12d3-a456-426614174000', eventName: 'Event A',
    ringId: 'ring-a-1', phase: 'P1', importedAt: '', event: { date: '2026-01-15', scope: 'REGIONAL' },
    packet: { divisions: [{ groupAnchor: '20', seats: {}, history: [] }] },
    replacementReviews: [{
      replacementId: 'a'.repeat(64), groupAnchor: '20', role: 'center',
      incomingAssociationId: 'ID2', outgoingAssociationId: 'ID1',
      assignmentRevision: 'revision-1', replacementPinVerified: true
    }]
  };
  const decision = { value: 'APPROVED', getAttribute: () => record.replacementReviews[0].replacementId };
  const confirmation = { checked: true };
  const card = {
    querySelectorAll: (selector) => selector === '[data-jm-replacement-decision]' ? [decision] : [],
    querySelector: () => confirmation
  };
  const saveButton = {
    getAttribute: () => record.submissionId,
    closest: () => card
  };
  const importButton = {
    getAttribute: () => record.submissionId,
    closest: () => card
  };
  const workspace = create({
    document: { getElementById: node },
    confirm: () => true, showPanel() {},
    request: async (url, options) => {
      calls.push({ url, options });
      if (url === '/api/judge-management/service-packets') return { packets: [record] };
      if (url.endsWith('/replacement-reviews')) {
        const request = JSON.parse(options.body);
        record.replacementReviews[0] = {
          ...record.replacementReviews[0], ...request.reviews[0], reviewedAt: '2026-01-15T12:00:00.000Z'
        };
        state.revision++;
        return state;
      }
      if (url.endsWith('/import')) return { ...state, added: 1, duplicates: 0 };
      return state;
    }
  });
  await workspace.load();
  await node('jmServicePacketsReload').handlers.click();
  assert.match(node('jmServicePacketsBody').innerHTML, /reviewing the replacement with the affected parties/);
  await node('jmServicePacketsBody').handlers.click({
    target: { closest: (selector) => selector.includes('replacement-reviews-save') ? null : importButton }
  });
  assert.match(node('jmServicePacketsNotice').textContent, /save each decision/);
  assert.equal(calls.some((call) => call.url.endsWith('/import')), false);

  await node('jmServicePacketsBody').handlers.click({
    target: { closest: (selector) => selector.includes('replacement-reviews-save') ? saveButton : null }
  });
  const reviewRequest = calls.find((call) => call.url.endsWith('/replacement-reviews'));
  assert.equal(reviewRequest.options.method, 'PUT');
  assert.equal(JSON.parse(reviewRequest.options.body).reviews[0].decision, 'APPROVED');
  assert.equal(JSON.parse(reviewRequest.options.body).reviews[0].reviewedWithAffectedParties, true);

  await node('jmServicePacketsBody').handlers.click({
    target: { closest: (selector) => selector.includes('service-packet-import') ? importButton : null }
  });
  assert.ok(calls.some((call) => call.url.endsWith('/import')));
});

test('judge workspace saves, protects unsaved edits, filters, escapes and surfaces errors', async () => {
  const nodes = new Map(), calls = [], panels = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', files: [], handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute(name, value) { this[name] = value; } });
    return nodes.get(id);
  };
  let accept = false, fail = false;
  const state = { revision: 1, aliases: defaults, ranks: judgeRankOptions(), certificationLevels: certificationLevels(),
    judges: [{ id: 1, associationId: 'ID1', firstName: 'John', lastName: '<Smith>', school: 'School',
      rank: 'D1', certification: 'CORNER', expiration: null, status: 'Active', notes: '' }] };
  const workspace = create({ document: { getElementById: node }, confirm: () => accept,
    showPanel: (...args) => panels.push(args), request: async (url, options) => {
      calls.push({ url, options });
      if (fail) throw new Error('Save failed');
      return state;
    } });
  await workspace.load();
  assert.match(node('jmBody').innerHTML, /&lt;Smith&gt;/);
  node('jmSearch').value = 'nobody'; node('jmSearch').handlers.input();
  assert.match(node('jmBody').innerHTML, /No matching judges/);
  node('jmClearFilters').handlers.click();
  assert.match(node('jmBody').innerHTML, /&lt;Smith&gt;/);
  assert.equal(node('jmClearFilters').disabled, true);
  workspace.begin('judge-management');
  node('jm-associationId').value = 'ID2';
  node('jm-firstName').value = 'John';
  node('jm-lastName').value = 'Smith';
  assert.equal(workspace.dirty(), true);
  assert.equal(workspace.canLeave(), false);
  fail = true;
  await node('jmForm').handlers.submit({ preventDefault() {} });
  assert.match(node('jmError').textContent, /Save failed/);
  assert.equal(workspace.dirty(), true);
  fail = false;
  await node('jmForm').handlers.submit({ preventDefault() {} });
  assert.equal(calls.at(-1).url, '/api/judge-management');
  assert.equal(JSON.parse(calls.at(-1).options.body).revision, 1);
  assert.equal(workspace.dirty(), false);
  assert.deepEqual(panels.at(-1), ['judge-management']);
  node('jmAlias-school').value = 'different';
  assert.equal(workspace.canLeave(), false);
  accept = true;
  assert.equal(workspace.canLeave(), true);
  assert.equal(workspace.dirty(), false);
});

test('lifecycle table filters retain independent counts, visible rank and explicit award/verification actions', async () => {
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {} });
    return nodes.get(id);
  };
  const state = { asOf: '2026-01-15', revision: 1, aliases: defaults, ranks: judgeRankOptions(),
    certificationLevels: certificationLevels(),
    judges: [1, 2].map((id) => ({ id, associationId: `MEMBER${id}`, firstName: 'Test', lastName: id === 1 ? '<Ready>' : 'Pending',
      school: 'School', rank: id === 1 ? 'D1' : 'CDB', certification: 'SK_TK', status: 'Active' })),
    tests: [{ judgeId: 1, targetLevel: 'CORNER', writtenScore: 80 }, { judgeId: 2, targetLevel: 'SK_TK', writtenScore: 79 }],
    experience: [1, 2].map((id) => ({ id, judgeId: id, eventName: 'Regional', role: 'SK_TK', eventScope: 'REGIONAL', logVerified: id === 1 })),
    eligibility: [1, 2].map((id) => ({ judgeId: id, targetLevel: 'CORNER', eligible: true, writtenPassed: id === 1, practicalPassed: true })) };
  const workspace = create({ document: { getElementById: node }, confirm: () => true, showPanel() {},
    request: async (url, options) => { calls.push({ url, options }); return state; } });
  await workspace.load();
  assert.match(node('jmBody').innerHTML, /Cho Dan/);
  assert.match(node('jmCount').textContent, /2 of 2 judges/);
  node('jmEligibilityBody').handlers.change({ target: { getAttribute: () => '1', value: '2026-01-01' } });
  node('jmEligibilityReady').value = 'ready'; node('jmEligibilityReady').handlers.change();
  assert.match(node('jmEligibilityBody').innerHTML, /&lt;Ready&gt;/);
  assert.doesNotMatch(node('jmEligibilityBody').innerHTML, /MEMBER2/);
  assert.equal(node('jmEligibilityCount').textContent, '1 of 2 judges');
  node('jmEligibilityReady').value = 'not-ready'; node('jmEligibilityReady').handlers.change();
  assert.match(node('jmEligibilityBody').innerHTML, /MEMBER2/);
  node('jmEligibilitySearch').value = 'missing'; node('jmEligibilitySearch').handlers.input();
  assert.match(node('jmEligibilityBody').innerHTML, /colspan="10">No matching/);
  node('jmEligibilityClear').handlers.click();
  assert.equal(node('jmEligibilityCount').textContent, '2 of 2 judges');
  assert.match(node('jmEligibilityBody').innerHTML, /data-jm-grant-date="1" value="2026-01-01"/, 'filters retain the chosen award date');
  node('jmTestingSearch').value = 'MEMBER1'; node('jmTestingSearch').handlers.input();
  assert.equal(node('jmTestingCount').textContent, '1 of 2 test records');
  assert.doesNotMatch(node('jmTestingBody').innerHTML, /MEMBER2/);
  node('jmExperienceVerified').value = 'pending'; node('jmExperienceVerified').handlers.change();
  node('jmExperienceSearch').value = 'sk/tk'; node('jmExperienceSearch').handlers.input();
  assert.equal(node('jmExperienceCount').textContent, '1 of 2 service records');
  assert.match(node('jmExperienceBody').innerHTML, /MEMBER2/);
  node('jmExperienceClear').handlers.click();
  node('jmTestingClear').handlers.click();
  assert.equal(node('jmExperienceCount').textContent, '2 of 2 service records');
  assert.equal(node('jmTestingCount').textContent, '2 of 2 test records');
  assert.equal(workspace.dirty(), false);
  assert.equal(calls.length, 2, 'initial environment and directory reads are not writes');
  assert.equal(calls[0].options, undefined);
  await workspace.load();
  assert.match(node('jmEligibilityBody').innerHTML, /data-jm-grant-date="1" value="2026-01-15"/, 'explicit reload restores the evaluation date');
});

test('judge expiration filters and award defaults follow the server evaluation date', async () => {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {} });
    return nodes.get(id);
  };
  const state = { asOf: '2040-01-15', revision: 1, aliases: defaults, ranks: judgeRankOptions(),
    certificationLevels: certificationLevels(),
    judges: [{ id: 1, associationId: 'SIM-1', firstName: 'Test', lastName: 'Judge',
      school: '', status: 'Active', certification: 'SK_TK', expiration: '2040-02-01' }],
    eligibility: [{ judgeId: 1, targetLevel: 'CORNER', eligible: false }] };
  const workspace = create({ document: { getElementById: node }, confirm: () => true,
    showPanel() {}, request: async () => state });
  await workspace.load();
  assert.match(node('jmEligibilityBody').innerHTML, /value="2040-01-15"/);
  node('jmFilterExpiration').value = '30';
  node('jmFilterExpiration').handlers.change();
  assert.match(node('jmBody').innerHTML, /SIM-1/);
  state.asOf = '2039-01-15';
  await workspace.load();
  assert.match(node('jmBody').innerHTML, /No matching judges/);
});

test('API experience remains read-only in edits and coordinator verification uses the shared endpoint', async () => {
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {} });
    return nodes.get(id);
  };
  const judge = { id: 1, associationId: 'SIM-R-041', firstName: 'Test', lastName: 'Judge',
    certification: 'CORNER', school: '', status: 'Active' };
  const state = { asOf: '2026-01-15', revision: 3, judges: [judge], aliases: defaults,
    ranks: judgeRankOptions(), certificationLevels: certificationLevels(),
    experience: [{ id: 12, judgeId: 1, eventName: 'Regional', eventDate: '2026-01-01', location: '',
      role: 'CORNER_JUDGE', eventScope: 'REGIONAL', phase: 'P2', sourceId: 'service-1', logVerified: 0 }] };
  const workspace = create({ document: { getElementById: node }, confirm: () => true, showPanel() {},
    request: async (url, options) => { calls.push({ url, options }); return state; } });
  await workspace.load();
  assert.match(node('jmExperienceBody').innerHTML, /Regional \(P2\)/);
  workspace.begin('judge-management', judge);
  assert.match(node('jmExperienceRecords').innerHTML, /<fieldset disabled>/);
  await node('jmExperienceBody').handlers.click({ target: { closest(selector) {
    return selector === '[data-jm-verify]' ? { getAttribute: () => '12' } : null;
  } } });
  assert.equal(calls.at(-1).url, '/api/judge-management/experience-verify');
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), {
    associationId: 'SIM-R-041', ids: [12], verified: true, revision: 3
  });
});

test('pending experience exposes audited rejection and rejected entries cannot be verified', async () => {
  const nodes = new Map(), calls = [], prompts = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {} });
    return nodes.get(id);
  };
  const judge = { id: 1, associationId: 'ID1', firstName: 'Test', lastName: 'Judge',
    certification: 'CORNER', school: '', status: 'Active' };
  const service = { id: 12, judgeId: 1, eventId: 'event-1', eventName: 'Regional',
    eventDate: '2026-01-01', location: '', role: 'CORNER_JUDGE', eventScope: 'REGIONAL',
    source: 'TOURNAMENT', sourceId: 'service-1', logVerified: 0 };
  const state = { asOf: '2026-01-15', revision: 3, aliases: defaults, ranks: judgeRankOptions(),
    certificationLevels: certificationLevels(), judges: [judge], experience: [service], tests: [], eligibility: [] };
  const rejectedState = { ...state, revision: 4, experience: [{
    ...service, rejectedAt: '2026-01-15T12:00:00.000Z', rejectionReason: 'Wrong upload path.'
  }] };
  const workspace = create({ document: { getElementById: node }, confirm: () => true,
    prompt: (message) => { prompts.push(message); return 'Wrong upload path.'; }, showPanel() {},
    request: async (url, options) => {
      calls.push({ url, options });
      return url.endsWith('/reject') ? rejectedState : state;
    } });
  await workspace.load();
  assert.match(node('jmExperienceBody').innerHTML, /data-jm-experience-reject="12"/);
  await node('jmExperienceBody').handlers.click({ target: { closest(selector) {
    return selector === '[data-jm-experience-reject]' ? {
      disabled: false, getAttribute: () => '12'
    } : null;
  } } });
  assert.match(prompts[0], /Why is this pending experience/);
  assert.equal(calls.at(-1).url, '/api/judge-management/experience/12/reject');
  assert.equal(calls.at(-1).options.method, 'POST');
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), { reason: 'Wrong upload path.', revision: 3 });
  assert.match(node('jmExperienceBody').innerHTML, /Rejected/);
  assert.match(node('jmExperienceBody').innerHTML, /Wrong upload path/);
  assert.doesNotMatch(node('jmExperienceBody').innerHTML, /data-jm-experience-reject="12"/);
  assert.doesNotMatch(node('jmExperienceBody').innerHTML, /data-jm-verify="12"/);
});

test('simulation reset selects pending, verified and rejected entries for one event', async () => {
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', checked: false, innerHTML: '', textContent: '', handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {} });
    return nodes.get(id);
  };
  const state = { asOf: '2026-01-15', revision: 7, simulationMode: true, aliases: defaults,
    ranks: judgeRankOptions(), certificationLevels: certificationLevels(),
    judges: [
      { id: 1, associationId: 'SIM-1', firstName: 'A', lastName: 'Judge', certification: 'CORNER', status: 'Active' },
      { id: 2, associationId: 'SIM-2', firstName: 'B', lastName: 'Judge', certification: 'CORNER', status: 'Active' }
    ],
    experience: [
      { id: 21, judgeId: 1, eventId: 'sim-event-1', eventName: 'Simulated Event', eventDate: '2026-01-01',
        location: '', role: 'CORNER_JUDGE', eventScope: 'REGIONAL', source: 'SIMULATION', logVerified: 1 },
      { id: 22, judgeId: 2, eventId: 'sim-event-1', eventName: 'Simulated Event', eventDate: '2026-01-01',
        location: '', role: 'CORNER_JUDGE', eventScope: 'REGIONAL', source: 'TOURNAMENT', logVerified: 0 },
      { id: 23, judgeId: 1, eventId: 'sim-event-1', eventName: 'Simulated Event', eventDate: '2026-01-01',
        location: '', role: 'CORNER_JUDGE', eventScope: 'REGIONAL', source: 'TOURNAMENT', logVerified: 0,
        rejectedAt: '2026-01-02T00:00:00Z', rejectionReason: 'Rejected in test.' }
    ], tests: [], eligibility: [] };
  const resetState = { ...state, revision: 8, experience: [], removed: 3 };
  const workspace = create({ document: { getElementById: node }, confirm: () => true, showPanel() {},
    request: async (url, options) => {
      calls.push({ url, options });
      return url.endsWith('/simulation-reset') ? resetState : state;
    } });
  await workspace.load();
  assert.equal(node('jmExperienceResetSimulation').hidden, false);
  assert.match(node('jmExperienceBody').innerHTML, /data-jm-simulation-reset="21"/);
  for (const id of [21, 22, 23]) {
    const checkbox = { checked: true, getAttribute: (name) =>
      ({ 'data-jm-simulation-reset': String(id) })[name] };
    await node('jmExperienceBody').handlers.change({ target: {
      ...checkbox, closest: (selector) => selector === '[data-jm-simulation-reset]' ? checkbox : null
    } });
  }
  assert.match(node('jmExperienceResetSelection').textContent, /3 entries selected/);
  await node('jmExperienceResetSimulation').handlers.click();
  assert.equal(calls.at(-1).url, '/api/judge-management/experience/simulation-reset');
  assert.equal(calls.at(-1).options.method, 'DELETE');
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), {
    confirmedReset: true, eventId: 'sim-event-1', experienceIds: [21, 22, 23], revision: 7
  });
  assert.match(node('jmNotice').textContent, /Reset 3 simulated service entries/);
});

test('coordinator service form guards drafts, attestation, failures, inline role reductions, verification and withdrawal', async () => {
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', checked: false, handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {} });
    return nodes.get(id);
  };
  const service = { id: 21, judgeId: 1, eventId: 'event-1', eventName: '<Regional>',
    eventDate: '2026-01-10', eventScope: 'REGIONAL', phase: 'P1', role: 'CORNER_JUDGE',
    location: 'Venue', source: 'MANUAL', sourceId: 'manual:1', logVerified: 0 };
  const state = { asOf: '2026-01-15', revision: 4, aliases: defaults, ranks: judgeRankOptions(),
    certificationLevels: certificationLevels(), judges: [{ id: 1, associationId: 'ID1', firstName: 'Test',
      lastName: '<Judge>', certification: 'CORNER', school: '', status: 'Active' }], experience: [service] };
  let accept = false, fail = false, release;
  const workspace = create({ document: { getElementById: node }, confirm: () => accept, showPanel() {},
    request: async (url, options) => {
      calls.push({ url, options });
      if (fail) throw new Error('Stale revision: reload before saving');
      if (release === true) await new Promise((resolve) => { release = resolve; });
      return state;
    } });
  await workspace.load();
  assert.match(node('jmExperienceBody').innerHTML, /Coordinator-recorded actual service/);
  assert.match(node('jmExperienceBody').innerHTML, /&lt;Regional&gt;/);
  assert.match(node('jmExperienceBody').innerHTML, /<select data-jm-credit-role="21"/);
  assert.doesNotMatch(node('jmExperienceBody').innerHTML, /<option value="CENTER_JUDGE"/);
  assert.match(node('jmService-associationId').innerHTML, /&lt;Judge&gt;/);
  node('jmServiceAdd').handlers.click();
  for (const [field, value] of Object.entries({ associationId: 'ID1', eventId: 'event-1', eventName: '<Regional>',
    eventDate: '2026-01-10', eventScope: 'REGIONAL', location: 'Venue', phase: 'P2', role: 'CORNER_JUDGE' })) {
    node(`jmService-${field}`).value = value;
  }
  assert.equal(workspace.dirty(), true);
  assert.equal(workspace.canLeave(), false);
  const submit = () => node('jmServiceForm').handlers.submit({ preventDefault() {} });
  await submit();
  assert.match(node('jmServiceError').textContent, /Confirm actual completed service/);
  assert.equal(calls.length, 2);
  node('jmServiceCompleted').checked = true;
  await submit();
  assert.equal(calls.length, 2);
  accept = true; fail = true;
  await submit();
  assert.match(node('jmNotice').textContent, /Stale revision/);
  assert.equal(workspace.dirty(), true);
  assert.equal(node('jmService-phase').value, 'P2');
  fail = false; release = true;
  const pending = submit();
  assert.equal(workspace.busy(), true);
  assert.equal(node('jmServiceFields').disabled, true);
  assert.equal(workspace.canLeave(), false);
  await submit();
  assert.equal(calls.length, 4);
  release(); await pending;
  const body = JSON.parse(calls.at(-1).options.body);
  assert.equal(calls.at(-1).url, '/api/judge-management/experience');
  assert.equal(body.records[0].source, 'MANUAL');
  assert.equal(body.records[0].phase, 'P2');
  assert.equal(body.confirmedCompleted, true);
  assert.equal(body.revision, 4);
  assert.equal(workspace.dirty(), false);
  assert.equal(node('jmServiceForm').hidden, true);
  const action = (attribute) => ({ target: { closest: (selector) =>
    selector === `[${attribute}]` ? { getAttribute: () => '21' } : null } });
  await node('jmExperienceBody').handlers.change({ target: { closest: (selector) =>
    selector === '[data-jm-credit-role]' ? { getAttribute: () => '21', value: 'SK_TK' } : null } });
  assert.equal(calls.at(-1).url, '/api/judge-management/experience/21');
  assert.equal(calls.at(-1).options.method, 'PUT');
  const adjustment = JSON.parse(calls.at(-1).options.body);
  assert.deepEqual(adjustment.record, { role: 'SK_TK' });
  assert.equal(adjustment.confirmedRoleAdjustment, true);
  assert.equal(adjustment.associationId, undefined);
  service.role = 'SK_TK';
  await node('jmExperienceBody').handlers.click(action('data-jm-service-delete'));
  assert.equal(calls.at(-1).options.method, 'DELETE');
  assert.equal(JSON.parse(calls.at(-1).options.body).confirmedWithdrawal, true);
  service.logVerified = 1;
  await workspace.load();
  assert.match(node('jmExperienceBody').innerHTML, /data-jm-credit-role="21"[^>]*disabled/);
  assert.match(node('jmExperienceBody').innerHTML, /data-jm-service-delete="21" disabled/);
  assert.match(node('jmExperienceBody').innerHTML, /data-jm-verify="21"[^>]*>Unverify/);
  await node('jmExperienceBody').handlers.click(action('data-jm-verify'));
  assert.equal(calls.at(-1).url, '/api/judge-management/experience-verify');
  assert.equal(JSON.parse(calls.at(-1).options.body).verified, false);
  node('jmServiceAdd').handlers.click();
  node('jmServiceEvent').value = 'event-1';
  node('jmServiceEvent').handlers.change();
  assert.equal(node('jmService-eventId').value, 'event-1');
  assert.equal(node('jmService-eventName').disabled, true);
  assert.equal(workspace.canLeave(), true);
  assert.equal(workspace.dirty(), false);
});

test('assignment seed opens guarded actual-service draft with no implicit role, attestation, verification or write', async () => {
  const nodes = new Map(), calls = [], panels = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', checked: false, handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {} });
    return nodes.get(id);
  };
  const state = { asOf: '2040-01-15', revision: 4, aliases: defaults, ranks: judgeRankOptions(),
    certificationLevels: certificationLevels(), judges: [{ id: 1, associationId: 'ID1', firstName: 'Test',
      lastName: 'Judge', certification: 'SK_TK', school: '', status: 'Active' }], experience: [] };
  let accept = false, fail = false;
  const workspace = create({ document: { getElementById: node }, confirm: () => accept,
    showPanel: (panel) => panels.push(panel), request: async (url, options) => {
      calls.push({ url, options });
      if (fail) throw new Error('Directory unavailable');
      return state;
    } });
  const seed = { associationId: 'ID1', eventId: 'simulation-event:Review', eventName: 'Review',
    eventDate: '2040-01-15', eventScope: 'REGIONAL', phase: 'P2', role: '', location: 'Venue', context: 'P2, Ring A1, planned SK/TK' };
  await assert.rejects(workspace.beginService(seed, 3), /Judge data or service changed/);
  assert.equal(node('jmServiceForm').hidden, true);
  assert.equal(await workspace.beginService(seed, 4), true);
  assert.equal(panels.at(-1), 'judge-experience');
  assert.equal(node('jmService-role').value, '');
  assert.equal(node('jmService-phase').value, 'P2');
  assert.equal(node('jmService-eventId').disabled, true);
  assert.equal(node('jmServiceCompleted').checked, false);
  assert.match(node('jmServiceContext').textContent, /Ring A1.*not proof of service/);
  assert.equal(workspace.dirty(), true);
  assert.equal(workspace.canLeave(), false);
  assert.ok(calls.every((call) => call.options === undefined));
  await node('jmServiceForm').handlers.submit({ preventDefault() {} });
  assert.match(node('jmServiceError').textContent, /Confirm actual completed service/);
  node('jmService-role').value = 'SK_TK';
  node('jmServiceCompleted').checked = true;
  accept = true;
  await node('jmServiceForm').handlers.submit({ preventDefault() {} });
  const body = JSON.parse(calls.at(-1).options.body);
  assert.equal(body.confirmedCompleted, true);
  assert.equal(body.records[0].role, 'SK_TK');
  assert.equal(body.records[0].source, 'MANUAL');
  assert.equal(body.records[0].eventId, seed.eventId);
  assert.equal(body.records[0].phase, 'P2');
  assert.equal(body.records[0].logVerified, undefined);
  assert.equal(workspace.dirty(), false);
  node('jmServiceAdd').handlers.click();
  assert.equal(node('jmServiceContext').hidden, true, 'ordinary manual entry has no stale plan context');
  assert.equal(node('jmService-eventId').disabled, false);
  fail = true;
  await assert.rejects(workspace.beginService(seed, 4), /Unable to reload Judge Management/);
});

test('testing retains failed attempts and retakes while eligibility requires an explicit confirmed award', async () => {
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {},
      querySelector() { return { value: '2026-01-15' }; } });
    return nodes.get(id);
  };
  const judge = { id: 1, associationId: 'SIM-STEP4', firstName: 'Test', lastName: 'Judge',
    certification: 'CORNER', rank: 'D2', status: 'Active' };
  const state = { asOf: '2026-01-15', revision: 1, aliases: defaults, ranks: judgeRankOptions(),
    certificationLevels: certificationLevels(), judges: [judge], experience: [],
    tests: [
      { judgeId: 1, targetLevel: 'REGIONAL', writtenDate: '2026-01-12', writtenScore: 79,
        practicalDate: '2026-01-12', practicalPassed: 0 },
      { judgeId: 1, targetLevel: 'REGIONAL', writtenDate: '2026-01-13', writtenScore: 80,
        practicalDate: null, practicalPassed: null },
      { judgeId: 1, targetLevel: 'REGIONAL', writtenDate: null, writtenScore: null,
        practicalDate: '2026-01-15', practicalPassed: 1 }
    ],
    eligibility: [{ judgeId: 1, targetLevel: 'REGIONAL', experienceCount: 2, requiredExperience: 2,
      eligible: true, writtenPassed: true, practicalRequired: true, practicalPassed: false, status: 'Eligible to test' }] };
  let accept = false, finish;
  const workspace = create({ document: { getElementById: node }, confirm: () => accept, showPanel() {},
    request: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/award')) await new Promise((resolve) => { finish = resolve; });
      return state;
    } });
  await workspace.load();
  assert.match(node('jmTestingBody').innerHTML, /79%.*Fail/);
  assert.match(node('jmTestingBody').innerHTML, /80%/);
  assert.match(node('jmTestingBody').innerHTML, /2026-01-15.*Pass/);
  assert.match(node('jmEligibilityBody').innerHTML, /data-jm-award="1" disabled/);
  workspace.begin('judge-testing', judge);
  await node('jmForm').handlers.submit({ preventDefault() {} });
  const savedTests = JSON.parse(calls.at(-1).options.body).tests;
  assert.equal(savedTests.length, 3);
  assert.equal(savedTests[0].writtenScore, 79);
  assert.equal(savedTests[0].practicalPassed, false);
  assert.equal(savedTests[1].writtenScore, 80);
  assert.equal(savedTests[2].practicalPassed, true);
  state.eligibility[0].practicalPassed = true;
  await workspace.load();
  assert.match(node('jmEligibilityBody').innerHTML, /Ready for coordinator award/);
  assert.match(node('jmEligibilityBody').innerHTML, /max="2026-01-15"/);
  assert.equal(calls.some((call) => call.url.endsWith('/award')), false);
  const event = { target: { closest() {
    return { disabled: false, getAttribute: () => '1' };
  } } };
  node('jmEligibilityBody').handlers.click(event);
  assert.equal(calls.some((call) => call.url.endsWith('/award')), false, 'cancel prevents award');
  accept = true;
  const pending = node('jmEligibilityBody').handlers.click(event);
  assert.equal(workspace.busy(), true);
  node('jmEligibilityBody').handlers.click(event);
  assert.equal(calls.filter((call) => call.url.endsWith('/award')).length, 1);
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), { revision: 1, grantedAt: '2026-01-15' });
  finish(); await pending;
  assert.equal(workspace.busy(), false);
});

test('simulation approval batches pending records for one selected event only', async () => {
  const nodes = new Map(), calls = [], confirmations = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {} });
    return nodes.get(id);
  };
  const stateFor = (revision, experience) => ({
    asOf: '2026-01-15', revision, aliases: defaults, ranks: judgeRankOptions(),
    certificationLevels: certificationLevels(), simulationMode: true, manualJudgeEntryAllowed: true,
    judges: [{ id: 1, associationId: 'SIM-1', firstName: 'Test', lastName: 'Judge',
      school: '', rank: 'D1', certification: 'CORNER', status: 'Active' }],
    tests: [], eligibility: [], experience
  });
  let state = stateFor(3, [
    { id: 11, judgeId: 1, eventId: 'run-a', eventName: 'Run A', eventDate: '2026-01-10',
      role: 'CORNER_JUDGE', eventScope: 'REGIONAL', source: 'SIMULATION', logVerified: 0 },
    { id: 12, judgeId: 1, eventId: 'run-a', eventName: 'Run A', eventDate: '2026-01-10',
      role: 'SK_TK', eventScope: 'REGIONAL', source: 'SIMULATION', logVerified: 0 },
    { id: 13, judgeId: 1, eventId: 'run-a', eventName: 'Run A', eventDate: '2026-01-10',
      role: 'SK_TK', eventScope: 'REGIONAL', source: 'SIMULATION', logVerified: 0,
      rejectedAt: '2026-01-11T00:00:00Z' },
    { id: 14, judgeId: 1, eventId: 'run-b', eventName: 'Run B', eventDate: '2026-01-12',
      role: 'CORNER_JUDGE', eventScope: 'REGIONAL', source: 'SIMULATION', logVerified: 0 }
  ]);
  const workspace = create({
    document: { getElementById: node }, confirm: (message) => { confirmations.push(message); return true; },
    showPanel() {},
    request: async (url, options) => {
      calls.push({ url, options });
      if (url === '/api/judge-management-environment') return { simulationConfigured: true };
      if (url === '/api/judge-management/experience/verify-simulation') {
        const request = JSON.parse(options.body);
        const approved = state.experience.filter((record) =>
          record.eventId === request.eventId && record.source === 'SIMULATION' &&
          !record.logVerified && !record.rejectedAt);
        state = stateFor(state.revision + 1, state.experience.map((record) =>
          approved.includes(record) ? { ...record, logVerified: 1 } : record));
        return { ...state, approved: approved.length };
      }
      return state;
    }
  });
  await workspace.load();
  assert.equal(node('jmExperienceSimulationEventLabel').hidden, false);
  node('jmExperienceSimulationEvent').value = 'run-a';
  node('jmExperienceSimulationEvent').handlers.change();
  assert.equal(node('jmExperienceApproveSimulation').textContent, 'Approve 2 pending records');
  await node('jmExperienceApproveSimulation').handlers.click();
  const approval = calls.find((call) => call.url.endsWith('/verify-simulation'));
  assert.equal(approval.options.method, 'POST');
  assert.deepEqual(JSON.parse(approval.options.body), {
    confirmedApproval: true, eventId: 'run-a', revision: 3
  });
  assert.match(confirmations[0], /2 pending simulated service records for Run A/);
  assert.match(node('jmNotice').textContent, /Approved 2 simulated service records/);
  assert.equal(state.experience.find((record) => record.id === 11).logVerified, 1);
  assert.equal(state.experience.find((record) => record.id === 13).logVerified, 0,
    'rejected records are excluded from bulk approval');
  assert.equal(state.experience.find((record) => record.id === 14).logVerified, 0,
    'other events remain pending');
});
