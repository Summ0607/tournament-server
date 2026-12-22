const { test } = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('../tournament-management/judge-assignments');
test('phase planner confirms competitor agreement, preserves other phase, saves revisions, escapes names and guards drafts', async () => {
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', value: '', handlers: {},
      setAttribute(name, value) { this[name] = value; }, addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  const empty = (discipline) => ({ discipline, rings: [], available: [], arbitrators: [], assignments: {} });
  let state = { revision: null, sourceRevision: 's1', configurationLocked: false,
    approvalRequired: false, rings: ['A1'],
    judgeRanks: [{ code: 'D1', label: 'Cho Dan' }, { code: 'G5', label: '5th Gup' }],
    phases: { P1: empty('black-belt'), P2: empty('gup') },
    judges: [
      { id: 'TEST', name: '<Test>', associationId: 'TEST', potential: true, sources: ['competitor'], rank: 'D1',
        certification: 'CORNER', roles: { corner: true, sktk: true, center: false, arbitrator: false } },
      { id: 'GUP', name: 'Gup Volunteer', associationId: 'GUP', potential: false, sources: ['volunteer', 'competitor'],
        rank: 'G5', certification: 'SK_TK', reviewPriorities: { P1: '<img src=x onerror=alert(1)>' },
        roles: { corner: false, sktk: true, center: false, arbitrator: false } }
    ] };
  let agree = false, fail = false, eventName = 'Event', delayed;
  const workspace = create({ document: { getElementById: node }, selectedEvent: () => eventName, confirm: () => agree,
    request: async (url, options) => {
      calls.push({ url, options });
      if (delayed) await delayed;
      if (fail) throw new Error('Source changed');
      if (options?.method === 'PUT') state = { ...state, revision: 'saved', phases: JSON.parse(options.body).phases };
      return structuredClone(state);
    } });
  await workspace.load();
  assert.match(node('jaAvailabilityPanel').innerHTML, /&lt;Test&gt;/);
  assert.match(node('jaAvailabilityPanel').innerHTML, /Coordinator priority &lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(node('jaAvailabilityPanel').innerHTML, /<img src=x onerror=alert/);
  assert.match(node('jaAvailabilityPanel').innerHTML, /<span class="ja-rank">Cho Dan<\/span>/);
  assert.doesNotMatch(node('jaAvailabilityPanel').innerHTML, /<span class="ja-rank">D1<\/span>/);
  assert.match(node('jaAvailabilityPanel').innerHTML, /Confirm Gup Volunteer \(GUP\)[^>]*data-ja-available="GUP"[^>]*>/);
  node('jaPhase').value = '<img src=x onerror=alert(1)>';
  node('jaPhase').handlers.change();
  assert.equal(node('jaPhase').value, 'P1');
  assert.match(node('jaArbitratorPlanning').innerHTML, /Reservations apply only to P1/);
  assert.doesNotMatch(node('jaArbitratorPlanning').innerHTML, /<img src=x onerror=alert/);
  assert.doesNotMatch(node('jaAvailabilityPanel').innerHTML.match(/<input id="jaAvailable-\d+" aria-label="Confirm Gup Volunteer \(GUP\)"[^>]*>/)?.[0] || '', /disabled/,
    'Gup competitors may be considered for the non-competing Black Belt phase');
  node('jaPhase').value = 'P2'; node('jaPhase').handlers.change();
  assert.match(node('jaAvailabilityPanel').innerHTML.match(/<input id="jaAvailable-\d+" aria-label="Confirm Gup Volunteer \(GUP\)"[^>]*>/)?.[0] || '', /disabled/,
    'Gup competitors cannot be marked available in the Gup phase');
  const change = (attributes, checked = true) => node('jaContent').handlers.change({
    target: { checked, value: '', getAttribute(name) { return attributes[name]; } }
  });
  change({ 'data-ja-available': 'TEST' });
  assert.equal(workspace.dirty(), false);
  agree = true; change({ 'data-ja-available': 'TEST' });
  assert.equal(workspace.dirty(), true);
  agree = false; assert.equal(workspace.canLeave(), false);
  fail = true; await node('jaSave').handlers.click();
  assert.match(node('jaNotice').textContent, /Source changed/);
  assert.equal(workspace.dirty(), true);
  fail = false; await node('jaSave').handlers.click();
  const body = JSON.parse(calls.at(-1).options.body);
  assert.equal(body.sourceRevision, 's1');
  assert.deepEqual(body.phases.P1.available, []);
  assert.deepEqual(body.phases.P2.available, ['TEST']);
  assert.equal(workspace.dirty(), false);
  change({ 'data-ja-ring': 'A1' });
  agree = true; assert.equal(workspace.canLeave(), true);
  assert.equal(workspace.dirty(), false);
  let resolve;
  delayed = new Promise((done) => { resolve = done; });
  const loading = workspace.load();
  eventName = 'Other'; workspace.leave(); resolve(); await loading;
  assert.match(node('jaAvailabilityPanel').innerHTML, /No judge list is loaded/);
});

test('empty assignment page explains which tournament selector loads each panel', async () => {
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', value: '', handlers: {},
      setAttribute() {}, addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  const workspace = create({ document: { getElementById: node }, selectedEvent: () => '',
    request: async (...args) => { calls.push(args); } });
  await workspace.load();
  assert.equal(calls.length, 0);
  assert.match(node('jaNotice').textContent, /Tournament for this page.*selector above.*judges and rings/);
  assert.match(node('jaAvailabilityPanel').innerHTML, /No judge list is loaded/);
  assert.match(node('jaRingPlanning').innerHTML, /No tournament rings are loaded/);
});

test('P2 candidate ordering mirrors service opportunity and certification priorities', async () => {
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', handlers: {},
      setAttribute() {}, addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  const judge = (id, certification) => ({
    id, name: id, associationId: id, rank: 'D1', certification, priority: 6,
    sources: ['volunteer'], potential: false,
    roles: { center: ['REGIONAL', 'INTERNATIONAL'].includes(certification),
      corner: certification === 'CORNER', sktk: certification === 'SK_TK', arbitrator: false }
  });
  const served = judge('served-regional', 'REGIONAL');
  const unselectedInternational = judge('unselected-international', 'INTERNATIONAL');
  const unselectedRegional = judge('unselected-regional', 'REGIONAL');
  const judges = [served, unselectedInternational, unselectedRegional,
    judge('corner-1', 'CORNER'), judge('corner-2', 'CORNER'), judge('sktk', 'SK_TK')];
  const empty = (discipline, assignments = {}) => ({
    discipline, rings: ['A1'], available: judges.map((official) => official.id),
    arbitrators: [], assignments
  });
  const state = {
    revision: 'r1', sourceRevision: 's1', configurationLocked: false, rings: ['A1'], judges,
    judgeRanks: [],
    phases: {
      P1: empty('black-belt', { A1: { center: [served.id], corner: [], sktk: [] } }),
      P2: empty('gup')
    }
  };
  const workspace = create({
    document: { getElementById: node }, selectedEvent: () => 'Event', confirm: () => true,
    request: async (url, options) => {
      calls.push({ url, options });
      return options?.method === 'POST'
        ? { operatingRings: 1, assignments: { A1: { center: [unselectedRegional.id], corner: [], sktk: [] } } }
        : structuredClone(state);
    }
  });
  await workspace.load();
  node('jaPhase').value = 'P2';
  node('jaPhase').handlers.change();
  const html = node('jaAvailabilityPanel').innerHTML;
  assert.ok(html.indexOf('data-ja-candidate="unselected-regional"') <
    html.indexOf('data-ja-candidate="unselected-international"'));
  assert.ok(html.indexOf('data-ja-candidate="unselected-international"') <
    html.indexOf('data-ja-candidate="served-regional"'));
  assert.match(node('jaBuildHint').textContent, /not used at their highest role in P1.*lower certifications/);
  await node('jaAuto').handlers.click();
  assert.equal(calls.at(-1).url, '/api/judge-assignments/auto?eventName=Event');
  assert.equal(JSON.parse(calls.at(-1).options.body).phaseName, 'P2');
});

test('assignment rings use drag targets without per-role dropdowns', async () => {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', handlers: {},
      setAttribute() {}, addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  const judge = (id, rank) => ({ id, name: id, associationId: id, rank, certification: 'CORNER',
    priority: 6, sources: ['volunteer'], potential: false,
    roles: { center: true, corner: true, sktk: true, arbitrator: false } });
  const state = {
    revision: 'r1', sourceRevision: 's1', configurationLocked: false, approvalRequired: false,
    rings: ['A1', 'A2'], judgeRanks: [
      { code: 'D1', label: 'Cho Dan' }, { code: 'D2', label: 'E Dan' }, { code: 'D3', label: 'Sam Dan' }
    ],
    phases: {
      P1: { discipline: 'black-belt', rings: ['A1'], available: ['D1', 'D2', 'D3'],
        arbitrators: [], assignments: {} },
      P2: { discipline: 'gup', rings: ['A2'], available: ['D1', 'D2', 'D3'], arbitrators: [], assignments: {} }
    },
    judges: [judge('D1', 'D1'), judge('D2', 'D2'), judge('D3', 'D3')]
  };
  const workspace = create({ document: { getElementById: node }, selectedEvent: () => 'Event',
    request: async () => structuredClone(state) });
  await workspace.load();
  const p1Markup = node('jaRingPlanning').innerHTML;
  assert.doesNotMatch(p1Markup, /<select\b/);
  for (const role of ['center', 'corner', 'sktk']) {
    assert.match(p1Markup, new RegExp(`data-ja-role-target data-ring="A1" data-role="${role}"`));
  }

  node('jaPhase').value = 'P2';
  node('jaPhase').handlers.change();
  const p2Markup = node('jaRingPlanning').innerHTML;
  assert.doesNotMatch(p2Markup, /<select\b/);
  assert.match(p2Markup, /data-ja-role-target data-ring="A2" data-role="center"/);
  assert.match(p2Markup, /data-ja-role-target data-ring="A2" data-role="corner"/);
  assert.match(p2Markup, /data-ja-role-target data-ring="A2" data-role="sktk"/);
  assert.match(p2Markup, /SK\/TK 0 \(minimum 1; target 2\)/);
});

test('availability supports Shift-click ranges and filtered bulk actions', async () => {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', handlers: {},
      setAttribute() {}, addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  const empty = (discipline) => ({ discipline, rings: [], available: [], arbitrators: [], assignments: {} });
  let state = {
    revision: null, sourceRevision: 's1', configurationLocked: false, rings: ['A1'],
    phases: { P1: empty('black-belt'), P2: empty('gup') },
    judges: ['A', 'B', 'C'].map((id) => ({ id, name: `Judge ${id}`, associationId: id,
      priority: 6, potential: id !== 'A', sources: ['volunteer'], certification: 'REGIONAL',
      roles: { center: true, corner: true, sktk: true, arbitrator: true } }))
  };
  const confirmations = [];
  const workspace = create({ document: { getElementById: node }, selectedEvent: () => 'Event',
    confirm: (message) => { confirmations.push(message); return true; },
    request: async (_url, options) => {
      if (options?.method === 'PUT') state = { ...state, revision: 'saved', phases: JSON.parse(options.body).phases };
      return structuredClone(state);
    } });
  await workspace.load();
  const availableTarget = (id) => ({
    checked: true,
    getAttribute: (name) => name === 'data-ja-available' ? id : null,
    hasAttribute: (name) => name === 'data-ja-available'
  });
  const clickAvailable = (id, shiftKey = false) => node('jaContent').handlers.click({
    target: availableTarget(id), shiftKey
  });
  const changeAvailable = (id, checked = true) => node('jaContent').handlers.change({
    target: { checked, value: '', getAttribute: (name) => name === 'data-ja-available' ? id : null }
  });
  clickAvailable('A');
  changeAvailable('A');
  clickAvailable('C', true);
  changeAvailable('C');
  assert.match(confirmations[0], /all 2 selected potential judges have agreed/);
  for (const id of ['A', 'B', 'C']) {
    assert.match(node('jaAvailabilityPanel').innerHTML, new RegExp(`data-ja-available="${id}" checked`));
  }

  node('jaSearch').value = 'Judge B';
  node('jaSearch').handlers.input();
  const clickAction = (attribute) => node('jaContent').handlers.click({ target: {
    hasAttribute: (name) => name === attribute,
    getAttribute: () => null
  } });
  clickAction('data-ja-clear-visible');
  node('jaSearch').value = '';
  node('jaSearch').handlers.input();
  assert.match(node('jaAvailabilityPanel').innerHTML, /data-ja-available="A" checked/);
  assert.doesNotMatch(node('jaAvailabilityPanel').innerHTML.match(/data-ja-available="B"[^>]*>/)?.[0] || '', /checked/);
  clickAction('data-ja-mark-visible');
  assert.match(node('jaAvailabilityPanel').innerHTML.match(/data-ja-available="B"[^>]*>/)?.[0] || '', /checked/);
  await node('jaSave').handlers.click();
  assert.deepEqual(state.phases.P1.available, ['A', 'C', 'B']);
});

test('planner saves the coordinator-created event PIN without reading it back', async () => {
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', value: '', handlers: {},
      setAttribute(name, value) { this[name] = value; }, addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  const empty = (discipline) => ({ discipline, rings: [], available: [], arbitrators: [], assignments: {} });
  let state = {
    revision: null, sourceRevision: 'source-1', configurationLocked: false,
    rings: ['A1'], replacementPinConfigured: false,
    phases: { P1: empty('black-belt'), P2: empty('gup') }, judges: []
  };
  const workspace = create({
    document: { getElementById: node }, selectedEvent: () => 'Event A', confirm: () => true,
    request: async (_url, options) => {
      calls.push({ options });
      if (options?.method === 'PUT') {
        const body = JSON.parse(options.body);
        state = { ...state, revision: 'revision-1', replacementPinConfigured: Boolean(body.replacementPin) };
      }
      return structuredClone(state);
    }
  });
  await workspace.load();
  node('jaReplacementPin').value = 'A7!Q';
  node('jaReplacementPin').handlers.input();
  assert.equal(workspace.dirty(), true);
  await node('jaSave').handlers.click();

  const save = calls.find(({ options }) => options?.method === 'PUT');
  assert.equal(JSON.parse(save.options.body).replacementPin, 'A7!Q');
  assert.equal(node('jaReplacementPin').value, '');
  assert.match(node('jaReplacementPinState').textContent, /Configured/);
  assert.equal(JSON.stringify(state).includes('A7!Q'), false);
});

test('planner keeps both assignment panels populated and preserves judge-list scroll across changes', async () => {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', handlers: {}, open: undefined, scrollTop: 0,
      setAttribute() {}, addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  Object.defineProperty(node('jaAvailabilityPanel'), 'innerHTML', {
    get() { return this._html || ''; },
    set(html) {
      this._html = html;
      node('jaAvailabilityList').scrollTop = 0;
    }
  });
  const empty = (discipline) => ({ discipline, rings: [], available: [], arbitrators: [], assignments: {} });
  let state = { revision: null, sourceRevision: 's1', configurationLocked: false, rings: ['A1', 'A2'],
    phases: { P1: empty('black-belt'), P2: empty('gup') },
    judges: ['ONE', 'TWO'].map((id) => ({ id, name: id, potential: false, sources: ['volunteer'],
      roles: { corner: true, sktk: true }, certification: 'CORNER' })) };
  const workspace = create({ document: { getElementById: node }, selectedEvent: () => 'Event', confirm: () => true,
    request: async (_url, options) => {
      if (options?.method === 'PUT') state = { ...state, revision: 'saved', phases: JSON.parse(options.body).phases };
      return structuredClone(state);
    } });
  await workspace.load();
  assert.match(node('jaAvailabilityPanel').innerHTML, /jaAvailable-0/);
  assert.match(node('jaRingPlanning').innerHTML, /data-ja-ring="A1"/);
  node('jaAvailabilityList').scrollTop = 235;
  const change = (attribute, value) => node('jaContent').handlers.change({
    target: { checked: true, getAttribute: (name) => name === attribute ? value : null }
  });
  for (const ring of ['A1', 'A2']) {
    change('data-ja-ring', ring);
    assert.match(node('jaRingPlanning').innerHTML, /ja-card/);
  }
  for (const member of ['ONE', 'TWO']) {
    change('data-ja-available', member);
    assert.equal(node('jaAvailabilityList').scrollTop, 235);
  }
  node('jaPhase').value = 'P2'; node('jaPhase').handlers.change();
  assert.match(node('jaAvailabilityPanel').innerHTML, /Available judges for P2/);
  node('jaArbitrators').open = true;
  await node('jaSave').handlers.click();
  assert.match(node('jaArbitratorPlanning').innerHTML, /id="jaArbitrators" open/);
  assert.equal(node('jaAvailabilityList').scrollTop, 235);
  assert.deepEqual(state.phases.P1.rings, ['A1', 'A2']);
  assert.deepEqual(state.phases.P1.available, ['ONE', 'TWO']);
  assert.deepEqual(state.phases.P2.available, []);
});

test('main shell wires selected-event preparation, not live-only routing, with departure guards', () => {
  const fs = require('node:fs'), path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'tournament-management', 'index.html'), 'utf8');
  assert.match(html, /judge-assignments\.js/);
  const planContext = html.match(/<div class="ja-plan-context">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.ok(planContext.indexOf('id="jaPhase"') < planContext.indexOf('id="jaDiscipline"'));
  assert.match(html, /id="jaAvailablePanel" class="ja-panel"/);
  assert.match(html, /id="jaAssignmentPanel" class="ja-panel"/);
  assert.match(html, /id="jaReplacementSettings" class="ja-pin-panel"/);
  assert.match(html, /Build ring assignments/);
  assert.match(html, /Filter this list by name, ID, rank or certification/);
  assert.match(html, /data-help-source="Building and saving assignments"/);
  assert.doesNotMatch(html, /Saves P1 and P2 drafts/);
  assert.doesNotMatch(html, /Select a tournament to begin assignment planning/);
  assert.match(html, /judgeAssignmentsWorkspace\.canLeave/);
  assert.match(html, /judgeAssignmentsWorkspace\.dirty/);
  assert.doesNotMatch(html.match(/const dayOfViews = .*;/)[0], /judge-assignments/);
  assert.doesNotMatch(html.match(/<button[^>]*data-nav-id="judge-assignments"[^>]*>/)[0], /data-nav-planned/);
  const simulator = fs.readFileSync(path.join(__dirname, '..', 'tournament-management', 'judge-simulation.js'), 'utf8');
  const shell = fs.readFileSync(path.join(__dirname, '..', 'tournament-management', 'judge-simulation.html'), 'utf8');
  assert.match(simulator, /controllers = \[workspace, volunteers, ringJudges, assignments, serviceReview\]/);
  assert.match(simulator, /workspace\.beginService\(draft, revision\)/);
  assert.match(shell, /data-panel="service-review"/);
  assert.match(shell, /judge-service-review\.js/);
  assert.doesNotMatch(html, /judge-service-review\.js/, 'assignment review remains opt-in in the isolated simulator');
});

test('planner search is display-only, counts confirmed availability, supports persistent multiple reserves and explicit draft saves', async () => {
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', handlers: {},
      setAttribute(name, value) { this[name] = value; }, addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  const phase = () => ({ discipline: 'gup', rings: [], available: ['ONE', 'TWO'], arbitrators: [], assignments: {} });
  let state = { revision: 'v1', sourceRevision: 's1', configurationLocked: false, rings: ['A1', 'A2'],
    phases: { P1: phase(), P2: phase() }, judges: ['ONE', 'TWO'].map((id) => ({
      id, associationId: id, name: `<${id}>`, sources: ['volunteer'], rank: 'D5', certification: 'REGIONAL',
      roles: { corner: true, sktk: true, center: true, arbitrator: true }
    })) };
  const workspace = create({ document: { getElementById: node }, selectedEvent: () => 'Event', confirm: () => true,
    request: async (url, options) => {
      calls.push({ url, options });
      if (options) state = { ...state, revision: 'v2', phases: JSON.parse(options.body).phases };
      return structuredClone(state);
    } });
  await workspace.load();
  assert.equal(node('jaSave').disabled, true);
  node('jaSearch').value = 'ONE'; node('jaSearch').handlers.input();
  assert.match(node('jaCandidateCount').textContent, /1 of 2 judges shown; 2 marked available/);
  assert.equal(workspace.dirty(), false);
  assert.match(node('jaArbitratorPlanning').innerHTML, /&lt;ONE&gt; \(ONE; REGIONAL\)/, 'reserves show name and Association ID');
  const reserve = (id, checked = true) => node('jaContent').handlers.change({ target: {
    checked, getAttribute: (name) => name === 'data-ja-arbitrator' ? id : null
  } });
  node('jaArbitrators').open = true;
  node('jaArbitratorList').scrollTop = 90;
  reserve('ONE'); reserve('ONE'); reserve('TWO');
  assert.equal(node('jaSave')['data-unsaved'], 'true');
  assert.equal(node('jaSave').disabled, false);
  assert.match(node('jaSaveState').textContent, /Unsaved changes/);
  assert.match(node('jaArbitratorPlanning').innerHTML, /id="jaArbitrators" open/);
  assert.equal(node('jaArbitratorList').scrollTop, 90);
  await node('jaSave').handlers.click();
  assert.deepEqual(state.phases.P1.arbitrators, ['ONE', 'TWO'], 'no duplicate reservations');
  assert.deepEqual(state.phases.P2.arbitrators, []);
  assert.equal(node('jaSave')['data-unsaved'], 'false');
  assert.match(node('jaSaveState').textContent, /^Saved$/);
  reserve('ONE', false);
  node('jaClearSearch').handlers.click();
  assert.match(node('jaCandidateCount').textContent, /2 of 2 judges/);
  const click = (attribute) => node('jaContent').handlers.click({ target: {
    hasAttribute: (name) => name === attribute, getAttribute: () => null
  } });
  click('data-ja-all-rings');
  await node('jaSave').handlers.click();
  assert.deepEqual(state.phases.P1.rings, ['A1', 'A2']);
  assert.deepEqual(state.phases.P1.arbitrators, ['TWO']);
  click('data-ja-clear-rings');
  await node('jaSave').handlers.click();
  assert.deepEqual(state.phases.P1.rings, []);
  assert.deepEqual(state.phases.P1.available, ['ONE', 'TWO']);
  assert.equal(calls.filter((call) => call.options).length, 3, 'only explicit saves write');
});

test('planner groups phase and discipline and shows the judge list by default', async () => {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', value: '', handlers: {}, open: undefined,
      setAttribute() {}, addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  const phase = (discipline) => ({ discipline, rings: [], available: ['BB'], arbitrators: [], assignments: {} });
  let state = { revision: 'r1', sourceRevision: 's1', configurationLocked: false, rings: ['A1'],
    judgeRanks: [{ code: 'D1', label: 'Cho Dan' }],
    phases: { P1: phase('gup'), P2: phase('black-belt') }, judges: [{
      id: 'BB', name: 'Black Belt Judge', associationId: 'BB', rank: 'D1',
      sources: ['competitor'], potential: false, certification: 'CORNER',
      roles: { corner: true, sktk: true, center: false, arbitrator: false }
    }] };
  const workspace = create({ document: { getElementById: node }, selectedEvent: () => 'Event', confirm: () => true,
    request: async (_url, options) => {
      if (options?.method === 'PUT') state = { ...state, revision: 'r2', phases: JSON.parse(options.body).phases };
      return structuredClone(state);
    } });
  await workspace.load();
  assert.equal(node('jaPhase').value, 'P1');
  assert.equal(node('jaDiscipline').value, 'gup');
  assert.equal(node('jaNotice').textContent, '');
  assert.equal(node('jaAuto').disabled, true);
  assert.match(node('jaBuildHint').textContent, /Select at least one ring/);
  assert.match(node('jaAvailabilityPanel').innerHTML, /Black Belt Judge/);
  assert.match(node('jaAvailabilityPanel').innerHTML, /<span class="ja-rank">Cho Dan<\/span>/);
  assert.doesNotMatch(node('jaAvailabilityPanel').innerHTML, /<span class="ja-rank">D1<\/span>/);
  assert.doesNotMatch(node('jaAvailabilityPanel').innerHTML, /Check the judges to include/);
  assert.match(node('jaRingPlanning').innerHTML, /Select rings above to assign judges/);
  const click = (attribute) => node('jaContent').handlers.click({ target: {
    hasAttribute: (name) => name === attribute, getAttribute: () => null
  } });
  click('data-ja-all-rings');
  for (const role of ['Center', 'Corners', 'SK/TK']) {
    assert.match(node('jaRingPlanning').innerHTML, new RegExp(`<legend>${role}`));
  }
  node('jaDiscipline').value = 'black-belt';
  await node('jaDiscipline').handlers.change();
  assert.match(node('jaNotice').textContent, /Review judge availability and rebuild/);
  await node('jaSave').handlers.click();
  assert.deepEqual(state.phases.P1.available, []);
  assert.deepEqual(state.phases.P1.assignments, {});
  assert.deepEqual(state.phases.P1.arbitrators, []);
  assert.equal(node('jaDiscipline').value, 'black-belt');
  assert.match(node('jaNotice').textContent, /Assignments submitted for Judging Coordinator approval/);
  state = { ...state, phases: { ...state.phases, P1: { ...state.phases.P1, assignments: {
    A1: { center: ['BB'], corner: ['BB', 'BB', 'BB', 'BB'], sktk: ['BB', 'BB'] }
  } } } };
  await workspace.load();
  assert.match(node('jaRingPlanning').innerHTML, /<legend>Center 1\/1<\/legend>/);
  assert.doesNotMatch(node('jaRingPlanning').innerHTML, /Role filled|minimum\)/);
});

test('assignment actions sit in the assignment panel with compact ring controls', () => {
  const fs = require('node:fs'), path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'tournament-management', 'index.html'), 'utf8');
  const assignmentPanel = html.match(/<section id="jaAssignmentPanel"[\s\S]*?<\/section>/)?.[0] || '';
  for (const id of ['jaAuto', 'jaSave', 'jaReload']) assert.ok(assignmentPanel.includes(`id="${id}"`));
  assert.ok(assignmentPanel.indexOf('id="jaArbitratorPlanning"') <
    assignmentPanel.indexOf('class="ja-assignment-toolbar"'));
  assert.ok(assignmentPanel.indexOf('class="ja-assignment-toolbar"') <
    assignmentPanel.indexOf('id="jaRingPlanning"'));
  const planContext = html.match(/<div class="ja-plan-context">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.doesNotMatch(planContext, /id="jaAuto"|id="jaSave"|id="jaReload"/);
  const styles = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1]).join('\n');
  assert.match(styles, /\.ja-grid \{[^}]*gap: 4px;/);
  assert.match(styles, /\.ja-grid \{[^}]*repeat\(auto-fill, minmax\(min\(100%, 220px\), 1fr\)\)/);
  assert.match(styles, /\.ja-card \{[^}]*padding: 4px;/);
  assert.match(styles, /\.ja-role \{[^}]*font-size: 11px;/);
  assert.match(styles, /\.ja-roster-table td \{[^}]*font-size: 11px;/);
  assert.match(styles, /button\[data-ja-unarb\].*?min-height: 22px !important;.*?padding: 0 4px !important;/);
  assert.match(styles, /\.ja-arbitrator-reserves \{[^}]*display: flex;/);
  assert.match(styles, /\.ja-arbitrator-reserve \{[^}]*font-size: \.82rem;/);
  assert.match(styles, /button\[data-ja-unarb\] \{[^}]*min-height: 18px !important;[^}]*background: #b42318; color: #fff;[^}]*font-size: 10px;/);
  assert.match(styles, /#judgeAssignmentsView \.ja-panel \{[^}]*border: 1px solid #748196;[^}]*background: #f6f8fb;/);
  assert.match(styles, /#judgeAssignmentsView \.ja-card \{[^}]*border: 1px solid #6f7c8e;[^}]*background: #e9eef4;/);
  assert.match(styles, /#judgeAssignmentsView \.ja-roster-table th \{[^}]*background: #e2e8f0;[^}]*border-bottom: 2px solid #748196;/);
  assert.match(html, /class="ja-drag-instructions">Drag between assigned judges to swap; drag between a ring role and the available list to move judges\./);
});

test('planner swaps assigned judges and moves eligible available candidates into open roles', async () => {
  const nodes = new Map(), saved = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', handlers: {}, hidden: true,
      setAttribute(name, value) { this[name] = value; }, removeAttribute(name) { delete this[name]; },
      addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  const judge = (id, roles, rank = 'D3', extra = {}) => ({ id, name: id, associationId: id, rank,
    p1SamDanCompetitor: false, sources: ['volunteer'], potential: false,
    certification: 'REGIONAL', roles, ...extra });
  const available = ['A', 'B', 'FREE', 'UNQUALIFIED', 'E-DAN'];
  let state = { revision: 'v1', sourceRevision: 's1', configurationLocked: false, rings: ['R1'],
    judgeRanks: [{ code: 'D3', label: 'Sam Dan' }],
    phases: { P1: { discipline: 'black-belt', rings: ['R1'], available, arbitrators: [],
      assignments: { R1: { center: [], corner: ['A', 'B'], sktk: [] } } },
      P2: { discipline: 'black-belt', rings: [], available: [], arbitrators: [], assignments: {} } },
    judges: [
      ...['A', 'B', 'FREE'].map((id) => judge(id, { corner: true, center: false, sktk: false })),
      judge('UNQUALIFIED', { corner: false, center: false, sktk: true }),
      judge('E-DAN', { corner: true, center: false, sktk: false }, 'D2',
        { sources: ['competitor'], individualCompetitionOptIn: 0 })
    ] };
  const workspace = create({ document: { getElementById: node }, selectedEvent: () => 'Event', confirm: () => true,
    request: async (_url, options) => {
      if (options?.method === 'PUT') {
        const body = JSON.parse(options.body);
        saved.push(body.phases.P1.assignments.R1.corner);
        state = { ...state, revision: 'v2', phases: body.phases };
      }
      return structuredClone(state);
    } });
  await workspace.load();
  assert.match(node('jaAvailabilityPanel').innerHTML, /<span class="ja-rank">Sam Dan<\/span>/);
  assert.match(node('jaRingPlanning').innerHTML, /<span>A \(A\)<\/span><span class="ja-rank">Sam Dan<\/span>/);
  assert.doesNotMatch(node('jaRingPlanning').innerHTML, /Name:|Dan #:|Rank:/);
  const element = (attributes) => ({
    getAttribute(name) { return attributes[name] ?? null; },
    closest(selector) {
      if (selector.includes('[data-ja-assignment]') && Object.hasOwn(attributes, 'data-ja-assignment')) return this;
      if (selector.includes('[data-ja-role-target]') && Object.hasOwn(attributes, 'data-ja-role-target')) return this;
      if (selector.includes('[data-ja-candidate]') && Object.hasOwn(attributes, 'data-ja-candidate')) return this;
      if (selector.includes('[data-ja-available-pool]') && Object.hasOwn(attributes, 'data-ja-available-pool')) return this;
      return null;
    },
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
    classList: { add() {}, remove() {} },
    contains() { return false; }
  });
  const assignment = (id, index, position = 'corner') => element({
    'data-ja-assignment': id, 'data-ring': 'R1', 'data-role': position, 'data-index': String(index)
  });
  const role = (ring, position) => element({
    'data-ja-role-target': '', 'data-ring': ring, 'data-role': position
  });
  const candidate = (id) => element({ 'data-ja-candidate': id });
  const availablePool = element({ 'data-ja-available-pool': '' });
  const candidateInPool = (id) => {
    const row = candidate(id), closest = row.closest.bind(row);
    row.closest = (selector) => selector.includes('[data-ja-available-pool]')
      ? availablePool : closest(selector);
    return row;
  };
  const fire = (name, target) => {
    const event = { target, prevented: false, preventDefault() { this.prevented = true; } };
    node('jaContent').handlers[name](event);
    return event;
  };
  const start = (target) => fire('dragstart', target);
  start(assignment('A', 0));
  assert.match(node('jaDragHint').textContent, /swap positions/);
  assert.equal(fire('dragover', assignment('B', 1)).prevented, true);
  fire('drop', assignment('B', 1));
  assert.equal(node('jaDragHint').hidden, true);

  start(assignment('A', 1));
  assert.equal(fire('dragover', candidateInPool('A')).prevented, true,
    'dropping onto the assigned judge’s own roster row returns them to the pool');
  fire('drop', candidateInPool('A'));

  start(candidate('FREE'));
  assert.equal(fire('dragover', role('R1', 'corner')).prevented, true);
  fire('drop', role('R1', 'corner'));
  start(candidate('E-DAN'));
  assert.equal(fire('dragover', role('R1', 'corner')).prevented, true,
    'a team-only E Dan can corner when no individual Sam Dan competes in P1');
  fire('drop', role('R1', 'corner'));
  start(candidate('UNQUALIFIED'));
  assert.equal(fire('dragover', role('R1', 'corner')).prevented, false);
  fire('drop', role('R1', 'corner'));
  await node('jaSave').handlers.click();

  assert.deepEqual(saved, [['B', 'FREE', 'E-DAN']]);
  assert.deepEqual(state.phases.P1.assignments.R1.corner, ['B', 'FREE', 'E-DAN']);
  assert.deepEqual(state.phases.P1.available, available, 'assignments do not clear phase availability');
});

test('lifecycle tables share bounded sticky whole headers without overlapping Ring Judges filter rows', () => {
  const fs = require('node:fs'), path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'tournament-management', 'index.html'), 'utf8');
  const styles = html.match(/<style id="judgeWorkspaceStyles">([\s\S]*?)<\/style>/)[1];
  for (const id of ['judgeManagementView', 'volunteersView', 'ringJudgesView', 'judgeAssignmentsView']) {
    assert.ok(styles.includes(`#${id} .table-wrap thead`));
    assert.ok(styles.includes(`#${id} .table-wrap th`));
  }
  assert.match(styles, /thead \{ position: sticky; top: 0;/);
  assert.match(styles, /th \{ position: static;/);
  assert.match(styles, /@media print.*max-height: none; overflow: visible;/);
});

const { buildReview, create: createServiceReview } = require('../tournament-management/judge-service-review');
function reviewFixture() {
  const config = { eventName: 'Review', name: '<Regional>', date: '2040-01-15', scope: 'regional', location: 'Venue' };
  const plan = { revision: 'plan-1', sourceRevision: 'source-1', phases: {
    P1: { rings: ['A1'], arbitrators: ['MEMBER1'], assignments: { A1: { center: ['MEMBER2'], corner: ['MISSING'], sktk: ['MEMBER3'] } } },
    P2: { rings: ['A1'], arbitrators: [], assignments: { A1: { center: [], corner: ['MEMBER2'], sktk: ['MEMBER3'] } } }
  } };
  const directory = { asOf: '2040-01-15', revision: 3, judges: [1, 2, 3].map((id) =>
    ({ id, associationId: `MEMBER${id}`, firstName: 'Test', lastName: '<Judge>' })), experience: [] };
  return { config, plan, directory };
}
test('service review filters retain original action indexes and independent planned/actual counts', async () => {
  const fixture = reviewFixture(), nodes = new Map(), opened = [], calls = [];
  fixture.directory.experience = [{ judgeId: 3, eventId: 'simulation-event:Review', eventName: fixture.config.name,
    eventDate: fixture.config.date, eventScope: 'REGIONAL', phase: 'P2', role: 'TIMEKEEPER', logVerified: false }];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', handlers: {}, setAttribute() {},
      addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  const workspace = createServiceReview({ document: { getElementById: node }, selectedEvent: () => 'Review',
    beginService: async (seed) => opened.push(seed), viewExperience() {},
    request: async (url, options) => {
      calls.push({ url, options });
      return structuredClone(url === '/api/simulation/events' ? { events: [fixture.config] }
        : url === '/api/judge-management' ? fixture.directory : fixture.plan);
    } });
  await workspace.load();
  node('srSearch').value = 'MEMBER3'; node('srSearch').handlers.input();
  node('srPhase').value = 'P2'; node('srPhase').handlers.change();
  assert.equal(node('srCount').textContent, '1 of 6 planned positions; 1 of 1 actual service records shown');
  assert.match(node('srBody').innerHTML, /data-service-review="5"/);
  assert.doesNotMatch(node('srBody').innerHTML, /data-service-review="0"/);
  await node('srBody').handlers.click({ target: { closest() {
    return { disabled: false, getAttribute: () => '5' };
  } } });
  assert.equal(opened[0].associationId, 'MEMBER3');
  assert.equal(opened[0].phase, 'P2');
  assert.equal(opened[0].role, 'SK_TK');
  node('srSearch').value = 'not-found'; node('srSearch').handlers.input();
  assert.match(node('srBody').innerHTML, /No matching planned service/);
  assert.match(node('srActual').innerHTML, /No matching actual service/);
  node('srClear').handlers.click();
  assert.equal(node('srCount').textContent, '6 of 6 planned positions; 1 of 1 actual service records shown');
  assert.ok(calls.every((call) => call.options === undefined), 'filtering and reviewing do not write service');
});
test('service review maps saved plans without credit, preserves event identities and distinguishes recorded actuals', () => {
  const { config, plan, directory } = reviewFixture();
  const before = structuredClone({ plan, directory });
  let review = buildReview(config, plan, directory);
  assert.equal(review.rows.length, 6);
  assert.equal(review.actual.length, 0);
  assert.equal(review.event.eventId, 'simulation-event:Review');
  assert.equal(review.rows[0].seed.role, 'ARBITRATOR');
  assert.equal(review.rows[1].seed.role, 'CENTER_JUDGE');
  assert.equal(review.rows[2].missing, true);
  assert.equal(review.rows[3].seed.role, 'SK_TK');
  assert.equal(review.rows[4].seed.role, 'CORNER_JUDGE');
  assert.equal(review.rows[5].seed.phase, 'P2');
  assert.deepEqual({ plan, directory }, before, 'building a review never mutates plans or experience');
  const record = { id: 8, eventId: 'previous-manual-id', eventName: '<Regional>', eventDate: config.date,
    eventScope: 'REGIONAL', phase: 'P1', role: 'TIMEKEEPER', judgeId: 3, logVerified: 0 };
  directory.experience = [record];
  review = buildReview(config, plan, directory);
  assert.equal(review.event.eventId, record.eventId);
  assert.deepEqual(review.rows[3].matching, [record]);
  assert.equal(review.rows[5].matching.length, 0, 'matching is phase specific');
  directory.experience.push({ ...record, id: 9, judgeId: 1, role: 'CENTER_JUDGE', logVerified: 1 });
  review = buildReview(config, plan, directory);
  assert.equal(review.actual.length, 2, 'replacement service appears even though it differs from plan');
  assert.equal(review.rows[1].matching.length, 0, 'planned judge does not gain replacement credit');
  assert.equal(buildReview({ ...config, date: '2040-01-16' }, plan, directory).future, true);
  assert.equal(buildReview({ ...config, scope: 'in-house' }, plan, { ...directory, experience: [] }).event.eventScope, 'IN_HOUSE');
  for (const experience of [[{ ...record, eventId: null }], [record, { ...record, eventId: 'conflict' }],
    [{ ...record, eventScope: 'WORLD' }], [{ ...record, eventId: 'simulation-event:Review', eventName: 'Other event' }]]) {
    assert.throws(() => buildReview(config, plan, { ...directory, experience }), /conflict|unlinked/);
  }
});

test('service review is read-only, guards stale plans and failures, escapes values and defers completion to manual form', async () => {
  const fixture = reviewFixture(), nodes = new Map(), calls = [], opened = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', handlers: {},
      setAttribute(name, value) { this[name] = value; }, addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  let selected = 'Review', fail = false, release, experienceOpened = false;
  const workspace = createServiceReview({ document: { getElementById: node }, selectedEvent: () => selected,
    beginService: async (...args) => { opened.push(args); }, viewExperience: () => { experienceOpened = true; },
    request: async (url, options) => {
      calls.push({ url, options });
      if (release === true) await new Promise((resolve) => { release = resolve; });
      if (fail) throw new Error('Review request failed');
      return structuredClone(url === '/api/simulation/events' ? { events: [fixture.config] }
        : url === '/api/judge-management' ? fixture.directory : fixture.plan);
    } });
  await workspace.load();
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.options === undefined), 'loading uses GET only');
  assert.equal(workspace.dirty(), false);
  assert.match(node('srBody').innerHTML, /&lt;Judge&gt;/);
  assert.match(node('srNotice').textContent, /Read-only plans earn no credit/);
  const click = (index) => node('srBody').handlers.click({ target: { closest() {
    return { disabled: false, getAttribute: () => String(index) };
  } } });
  await click(2);
  assert.equal(opened.length, 0, 'missing directory member cannot seed service');
  await click(3);
  assert.equal(opened.length, 1);
  assert.equal(opened[0][0].role, 'SK_TK');
  assert.equal(opened[0][0].phase, 'P1');
  assert.equal(opened[0][1], 3);
  fixture.plan.revision = 'changed';
  await click(1);
  assert.equal(opened.length, 1);
  assert.match(node('srNotice').textContent, /Assignments.*changed/);
  await workspace.load();
  fixture.plan.sourceRevision = 'new-qualifications';
  await click(1);
  assert.equal(opened.length, 1);
  await workspace.load();
  release = true;
  const pending = click(1);
  assert.equal(workspace.busy(), true);
  assert.equal(workspace.canLeave(), false);
  await click(1);
  release(); release = false; await pending;
  assert.equal(opened.length, 2);
  fail = true;
  await click(1);
  assert.match(node('srNotice').textContent, /Review request failed/);
  await workspace.load();
  assert.equal(node('srBody').innerHTML, '');
  fail = false; fixture.config.date = '2041-01-15';
  await workspace.load();
  assert.match(node('srNotice').textContent, /Future event/);
  await click(1);
  assert.equal(opened.length, 2);
  node('srExperience').handlers.click();
  assert.equal(experienceOpened, true);
  selected = '';
  await workspace.load();
  assert.match(node('srNotice').textContent, /Select an isolated event/);
});

test('assignment UI submits proposals, and allows Administrators and Judging Coordinators to approve plans', async () => {
  const nodes = new Map(), writes = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', handlers: {},
      setAttribute(name, value) { this[name] = value; }, addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  const empty = (discipline) => ({ discipline, rings: ['A1'], available: [], arbitrators: [], assignments: {} });
  let state = {
    revision: 'r1', sourceRevision: 's1', configurationLocked: false, approvalRequired: true,
    approvalStatus: 'pending', submittedBy: null, submittedAt: null, rings: ['A1'], judgeRanks: [],
    phases: { P1: empty('black-belt'), P2: empty('gup') }, judges: []
  };
  let role = 'event-coordinator';
  const workspace = create({ document: { getElementById: node }, selectedEvent: () => 'Event',
    confirm: () => true, canApprove: () => ['administrator', 'judging-coordinator'].includes(role),
    request: async (_url, options) => {
      if (options?.method === 'PUT') {
        const body = JSON.parse(options.body);
        writes.push(body);
        state = { ...state, revision: `r${writes.length + 1}`, phases: body.phases,
          approvalStatus: body.approvalAction === 'approve' ? 'approved' : 'pending',
          submittedBy: body.approvalAction === 'submit' ? 'event-coordinator' : state.submittedBy,
          submittedAt: body.approvalAction === 'submit' ? '2026-01-15T10:00:00.000Z' : state.submittedAt,
          approvedBy: body.approvalAction === 'approve' ? role : null,
          approvedAt: body.approvalAction === 'approve' ? '2026-01-15T11:00:00.000Z' : null };
      }
      return structuredClone(state);
    } });
  await workspace.load();
  node('jaDiscipline').value = 'gup';
  node('jaDiscipline').handlers.change();
  await node('jaSave').handlers.click();
  assert.equal(writes[0].approvalAction, 'submit');
  assert.equal(node('jaNotice').textContent, 'Assignments submitted for Judging Coordinator approval.');
  assert.match(node('jaApprovalState').textContent, /Pending approval.*event-coordinator/);

  await workspace.load();
  assert.equal(node('jaSave').disabled, true, 'a clean pending plan is read-only to the proposer');
  role = 'administrator';
  await workspace.load();
  node('jaDiscipline').value = 'black-belt';
  node('jaDiscipline').handlers.change();
  await node('jaSave').handlers.click();
  assert.equal(writes[1].approvalAction, 'approve');
  assert.equal(state.approvalStatus, 'approved');
  assert.equal(node('jaNotice').textContent, 'Assignments saved and approved for P1 and P2.');

  role = 'event-coordinator';
  await workspace.load();
  assert.equal(node('jaSave').disabled, true);
  assert.equal(node('jaAuto').disabled, true);
  assert.match(node('jaRingPlanning').innerHTML, /data-ja-ring="A1"[^>]*disabled/);
  assert.match(node('jaApprovalState').textContent, /Approved by administrator/);
  await node('jaSave').handlers.click();
  assert.equal(writes.length, 2, 'read-only controls do not issue a save even if their handler is invoked');

  role = 'judging-coordinator';
  await workspace.load();
  node('jaDiscipline').value = 'gup';
  node('jaDiscipline').handlers.change();
  assert.equal(node('jaSave').disabled, false, 'Judging Coordinators retain access to approved plans');
  await node('jaSave').handlers.click();
  assert.equal(writes[2].approvalAction, 'approve');
  assert.equal(state.approvedBy, 'judging-coordinator');
});

test('dragging between a ring and the available pool moves judges and rejects full rings', async () => {
  const nodes = new Map(), writes = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', handlers: {},
      setAttribute() {}, addEventListener(name, fn) { this.handlers[name] = fn; } });
    return nodes.get(id);
  };
  const judge = (id, roles) => ({ id, name: id, associationId: id, rank: 'D3',
    certification: 'REGIONAL', sources: ['volunteer'], potential: false, roles });
  let state = {
    revision: 'r1', sourceRevision: 's1', configurationLocked: false, approvalRequired: false,
    rings: ['R1'], judgeRanks: [{ code: 'D3', label: 'Sam Dan' }],
    phases: {
      P1: { discipline: 'black-belt', rings: [], available: [], arbitrators: [], assignments: {} },
      P2: { discipline: 'gup', rings: ['R1'], available: ['CENTER', 'C1', 'C2', 'C3', 'C4', 'C5', 'EXTRA', 'INVALID'],
        arbitrators: [], assignments: { R1: { center: ['CENTER'], corner: ['C1', 'C2'], sktk: ['INVALID'] } } }
    },
    judges: [judge('CENTER', { center: true, corner: false, sktk: false }),
      ...['C1', 'C2', 'C3', 'C4', 'C5', 'EXTRA'].map((id) => judge(id, { center: false, corner: true, sktk: true })),
      judge('INVALID', { center: false, corner: false, sktk: true })]
  };
  const validGup = (assignment) => assignment.center.length === 1 &&
    [2, 4].includes(assignment.corner.length) && [1, 2].includes(assignment.sktk.length);
  const workspace = create({ document: { getElementById: node }, selectedEvent: () => 'Event',
    confirm: () => true,
    request: async (_url, options) => {
      if (options?.method === 'PUT') {
        const body = JSON.parse(options.body);
        const assignment = body.phases.P2.assignments.R1;
        if (Object.values(assignment).some((ids) => ids.length) && !validGup(assignment)) {
          throw new Error('Each staffed Gup ring must have one Center, either two or four Corners, and one or two SK/TKs.');
        }
        writes.push(body.phases.P2);
        state = { ...state, revision: 'r2', phases: body.phases };
      }
      return structuredClone(state);
    } });
  await workspace.load();
  node('jaPhase').value = 'P2';
  node('jaPhase').handlers.change();
  assert.doesNotMatch(node('jaRingPlanning').innerHTML, /Return to available pool/);
  const element = (attributes) => ({
    getAttribute(name) { return attributes[name] ?? null; },
    closest(selector) {
      if (selector.includes('[data-ja-assignment]') && Object.hasOwn(attributes, 'data-ja-assignment')) return this;
      if (selector.includes('[data-ja-role-target]') && Object.hasOwn(attributes, 'data-ja-role-target')) return this;
      if (selector.includes('[data-ja-candidate]') && Object.hasOwn(attributes, 'data-ja-candidate')) return this;
      if (selector.includes('[data-ja-available-pool]') && Object.hasOwn(attributes, 'data-ja-available-pool')) return this;
      return null;
    },
    setAttribute() {}, removeAttribute() {}, classList: { add() {}, remove() {} }, contains() { return false; }
  });
  const assignment = (id, index, position = 'corner') => element({
    'data-ja-assignment': id, 'data-ring': 'R1', 'data-role': position, 'data-index': String(index)
  });
  const role = (position) => element({ 'data-ja-role-target': '', 'data-ring': 'R1', 'data-role': position });
  const candidate = (id) => element({ 'data-ja-candidate': id });
  const pool = () => element({ 'data-ja-available-pool': '' });
  const fire = (name, target) => {
    const event = { target, prevented: false, preventDefault() { this.prevented = true; } };
    node('jaContent').handlers[name](event);
    return event;
  };
  const start = (target) => fire('dragstart', target);
  start(assignment('INVALID', 0, 'sktk'));
  assert.equal(fire('dragover', pool()).prevented, true, 'invalid legacy assignments can still be returned to the pool');
  fire('drop', pool());
  start(assignment('C1', 0));
  assert.equal(fire('dragover', pool()).prevented, true);
  fire('drop', pool());
  start(candidate('C3'));
  assert.equal(fire('dragover', role('corner')).prevented, true);
  fire('drop', role('corner'));
  start(candidate('EXTRA'));
  assert.equal(fire('dragover', role('sktk')).prevented, true);
  fire('drop', role('sktk'));
  await node('jaSave').handlers.click();

  start(candidate('C4'));
  fire('drop', role('corner'));
  await node('jaSave').handlers.click();
  assert.match(node('jaNotice').textContent, /Each staffed Gup ring/);

  start(candidate('C5'));
  fire('drop', role('corner'));
  await node('jaSave').handlers.click();

  start(candidate('C1'));
  assert.equal(fire('dragover', role('corner')).prevented, false, 'a fifth Corner cannot be added to a full ring');
  assert.deepEqual(writes.map((write) => write.assignments.R1.corner), [['C2', 'C3'], ['C2', 'C3', 'C4', 'C5']]);
  assert.deepEqual(writes.map((write) => write.assignments.R1.sktk), [['EXTRA'], ['EXTRA']]);
  assert.deepEqual(writes[0].available, ['CENTER', 'C1', 'C2', 'C3', 'C4', 'C5', 'EXTRA', 'INVALID']);
  assert.deepEqual(state.phases.P2.assignments.R1.corner, ['C2', 'C3', 'C4', 'C5']);
  assert.deepEqual(state.phases.P2.available, ['CENTER', 'C1', 'C2', 'C3', 'C4', 'C5', 'EXTRA', 'INVALID']);
});
