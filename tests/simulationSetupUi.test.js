const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

class Element {
  constructor(tagName = 'div') {
    this.tagName = tagName.toLowerCase();
    this.children = [];
    this.handlers = {};
    this.dataset = {};
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
  }
  append(...nodes) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  prepend(node) {
    node.parent = this;
    this.children.unshift(node);
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  addEventListener(name, handler) { this.handlers[name] = handler; }
  querySelector(selector) { return this.children.find((node) => node.tagName === selector) || null; }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((node) => node !== this);
  }
  reportValidity() { return true; }
  setAttribute(name, value) { this[name] = value; }
  getAttribute(name) { return this[name]; }
}

test('tournament and simulation creation forms share aligned field and control styles', () => {
  const fs = require('node:fs'), path = require('node:path');
  const tournamentHtml = fs.readFileSync(path.join(__dirname, '..', 'tournament-management', 'index.html'), 'utf8');
  const simulationHtml = fs.readFileSync(path.join(__dirname, '..', 'simulation-setup', 'index.html'), 'utf8');
  const cssRule = (source, selector) => {
    const escaped = selector.trim().split(/\s+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    const block = source.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1];
    assert.ok(block, `Missing CSS rule for ${selector}`);
    return block;
  };
  const value = (block, property) =>
    block.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`))?.[1].trim();
  const compare = (leftSource, leftSelector, rightSource, rightSelector, properties) => {
    const left = cssRule(leftSource, leftSelector);
    const right = cssRule(rightSource, rightSelector);
    for (const property of properties) {
      assert.equal(value(left, property), value(right, property), `${property} differs between creation forms`);
    }
  };

  compare(tournamentHtml, '#metadataPanel .field-stack label', simulationHtml,
    'html.embedded-administration label', ['color', 'font-size', 'font-weight', 'line-height']);
  compare(tournamentHtml, '#metadataPanel .tournament-form-section h3', simulationHtml,
    '.form-section h3', ['font-family', 'font-size', 'font-weight', 'line-height']);
  compare(tournamentHtml, '#metadataPanel .field-stack input, #metadataPanel .field-stack select',
    simulationHtml, 'html.embedded-administration input, html.embedded-administration select',
    ['height', 'min-height', 'padding', 'border', 'border-radius', 'color', 'font-size', 'font-weight']);
  compare(tournamentHtml, '#metadataPanel .tournament-details-grid, #metadataPanel .tournament-ring-grid',
    simulationHtml, 'html.embedded-administration .form-grid',
    ['grid-template-columns', 'gap', 'align-items']);
  compare(tournamentHtml, '#metadataPanel .metadata-form-actions button', simulationHtml,
    '.form-actions button', ['min-height', 'padding', 'border', 'border-radius', 'font-size', 'font-weight']);
  compare(tournamentHtml, '#metadataPanel .metadata-form-actions button.primary', simulationHtml,
    '.form-actions button[type="submit"]', ['background', 'color', 'font-weight']);
  assert.match(tournamentHtml, /#metadataPanel \.field-stack \{[^}]*align-content: start; align-self: start;/);
  assert.match(simulationHtml, /label \{ display: grid; align-content: start; align-self: start;/);
  assert.match(simulationHtml, /id="createHeading"[^>]*>Create Simulation<\/h2>/);
  assert.match(simulationHtml, /aria-labelledby="eventDetailsHeading">[\s\S]*?<h3 id="eventDetailsHeading">Event details<\/h3>/);
  assert.match(simulationHtml, /aria-labelledby="simulationSetupHeading">[\s\S]*?<h3 id="simulationSetupHeading">Simulation setup<\/h3>/);
  assert.match(simulationHtml, /id="createButton" type="submit" disabled>Create Simulation<\/button>/);
  assert.match(simulationHtml, /html\.embedded-administration \.metric \{ padding: 6px; \}/);
  assert.match(simulationHtml, /html\.embedded-administration \.metric strong \{ margin-top: 2px;/);
  assert.match(simulationHtml, /html\.embedded-administration \.metric small \{ margin-top: 2px;/);
  assert.match(simulationHtml, /html\.embedded-administration \.ring-proposal \{ gap: 3px 8px; padding: 6px 8px;/);
  assert.match(tournamentHtml, /@media \(max-width: 680px\)[\s\S]*?#metadataPanel \.tournament-details-grid, #metadataPanel \.tournament-ring-grid \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(simulationHtml, /@media \(max-width: 680px\)[\s\S]*?\.form-grid, \.preview \{ grid-template-columns: minmax\(0, 1fr\); \}/);
});

test('Simulation Setup previews ring capacity and creates same-origin workspace links', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'simulation-setup', 'index.html'), 'utf8');
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => [match[1], new Element()]));
  assert.match(html, /html\.embedded-administration label \{[^}]*font-weight: 400;[^}]*text-transform: none;/);
  assert.match(html, /html\.embedded-administration select \{[^}]*font-weight: 400;/);
  assert.match(html, /title="Layouts are selected from/);
  assert.match(html, /id="eventLocation" name="location"/);
  assert.match(html, /id="proposedRingConfig"/);
  assert.match(html, /ring configuration is not editable/);
  assert.match(html, /html\.embedded-administration \.form-grid \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.doesNotMatch(html, /<label>Ring columns|<label>Ring rows/);
  assert.doesNotMatch(html, /<p class="muted">(?:Layouts:|Saved workspaces remain available)/);
  const eventNameInput = html.match(/<input\b[^>]*id="eventName"[^>]*>/)[0];
  assert.doesNotMatch(eventNameInput, /\bvalue=/);
  assert.match(html, /id="createButton"[^>]*disabled/);
  const requests = [];
  const messages = [];
  let confirmed = false;
  let confirmationMessage = '';
  let savedWorkspace = null;
  const context = vm.createContext({
    document: {
      getElementById: (id) => nodes.get(id),
      createElement: (tag) => new Element(tag)
    },
    confirm: (message) => { confirmed = true; confirmationMessage = message; return true; },
    URL,
    URLSearchParams,
    location: { origin: 'https://tournament.example', search: '?embedded=1' },
    window: { parent: { postMessage: (data, origin) => messages.push({ data, origin }) } },
    fetch: async (url, options = {}) => {
      requests.push({ url, options });
      const creating = options.method === 'POST';
      if (options.method === 'DELETE') {
        return { ok: true, json: async () => ({ deleted: true }) };
      }
      if (options.method === 'PUT') {
        savedWorkspace = { ...savedWorkspace, ...JSON.parse(options.body) };
        return { ok: true, json: async () => ({ workspace: savedWorkspace }) };
      }
      return {
        ok: true,
        json: async () => {
          if (creating) {
            savedWorkspace = { id: '123e4567-e89b-12d3-a456-426614174000', name: 'Regional Simulation', eventDate: '2040-01-15',
              competitorCount: 130, ringRows: 2, ringColumns: 2, ringCount: 4, judgeCount: 180, volunteerCount: 42,
              judgeTargetCount: 34, judgingVolunteerCount: 24, supportVolunteerCount: 18,
              scope: 'regional', tournamentDays: 1, running: true };
            return { workspace: savedWorkspace,
              url: `/tournament-management/?view=simulator&simulationWorkspaceId=${savedWorkspace.id}` };
          }
          return { workspaces: savedWorkspace ? [savedWorkspace] : [{
            id: 'old-sim', name: 'Old Simulation', eventDate: '2040-01-14',
            competitorCount: 130, ringRows: 2, ringColumns: 2, ringCount: 4, judgeCount: 180, volunteerCount: 42,
            judgeTargetCount: 34, judgingVolunteerCount: 24, supportVolunteerCount: 18,
            scope: 'regional', tournamentDays: 1, running: false,
            hasTournamentRuns: true, canDelete: true
          }] };
        }
      };
    }
  });
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], context);
  await new Promise(setImmediate);

  assert.equal(nodes.get('createButton').disabled, true);
  assert.equal(nodes.get('backButton').hidden, false);
  nodes.get('eventName').value = 'Regional Simulation';
  nodes.get('eventName').handlers.input();
  nodes.get('eventLocation').value = 'YMCA';
  nodes.get('eventDate').value = '2040-01-15';
  nodes.get('eventDate').handlers.input();
  nodes.get('scope').value = 'regional';
  nodes.get('scope').handlers.change();
  nodes.get('competitorCount').value = '130';
  nodes.get('competitorCount').handlers.input();
  assert.equal(nodes.get('createButton').disabled, false);
  nodes.get('eventDate').value = '';
  nodes.get('eventDate').handlers.input();
  assert.equal(nodes.get('createButton').disabled, true);
  nodes.get('eventDate').value = '2040-01-15';
  nodes.get('eventDate').handlers.input();
  assert.equal(nodes.get('createButton').disabled, false);
  assert.equal(nodes.get('ringPreview').textContent, '4');
  assert.equal(nodes.get('ringLayoutPreview').textContent, '2 x 2 layout');
  assert.equal(nodes.get('proposedRingConfig').textContent, '2 columns × 2 rows = 4 rings');
  assert.equal(nodes.get('judgeTargetPreview').textContent, '34');
  assert.equal(nodes.get('judgeCoverageBreakdown').textContent, '24 event volunteers + 10 competitors');
  assert.equal(nodes.get('supportPreview').textContent, '16-19');
  assert.equal(nodes.get('volunteerPreview').textContent, '40-43');
  nodes.get('competitorPreset').value = '240';
  nodes.get('competitorPreset').handlers.change();
  assert.equal(nodes.get('competitorCount').value, '240');
  nodes.get('competitorCount').value = '130';
  nodes.get('competitorCount').handlers.input();

  const submit = nodes.get('setupForm').handlers.submit;
  await submit({ preventDefault() {} });
  const createRequest = requests.find((request) => request.options.method === 'POST');
  assert.equal(createRequest.url, '/api/simulation-workspaces');
  const payload = JSON.parse(createRequest.options.body);
  assert.equal(payload.competitorCount, 130);
  assert.equal(payload.name, 'Regional Simulation');
  assert.equal(payload.location, 'YMCA');
  assert.equal(payload.eventDate, '2040-01-15');
  assert.equal(payload.scope, 'regional');
  assert.equal(nodes.get('notice').dataset.state, 'success');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].data.type, 'simulation-workspace-created');
  assert.equal(messages[0].data.workspaceId, savedWorkspace.id);
  assert.equal(messages[0].origin, 'https://tournament.example');
  const actions = nodes.get('workspaceList').children[0].children[1];
  const link = (label) => actions.children.find((child) => child.textContent === label);
  const openLink = link('Open judge setup');
  const judgeSetupUrl = new URL(openLink.href);
  assert.equal(judgeSetupUrl.origin, 'https://tournament.example');
  assert.equal(judgeSetupUrl.pathname, '/tournament-management/');
  assert.equal(judgeSetupUrl.searchParams.get('view'), 'judge-management');
  assert.equal(judgeSetupUrl.searchParams.get('simulationWorkspaceId'), savedWorkspace.id);
  assert.equal(openLink.target, '_blank');
  const judgeAssignmentsLink = link('Open judge assignments');
  const judgeAssignmentsUrl = new URL(judgeAssignmentsLink.href);
  assert.equal(judgeAssignmentsUrl.origin, 'https://tournament.example');
  assert.equal(judgeAssignmentsUrl.pathname, '/tournament-management/');
  assert.equal(judgeAssignmentsUrl.searchParams.get('view'), 'judge-assignments');
  assert.equal(judgeAssignmentsUrl.searchParams.get('simulationWorkspaceId'), savedWorkspace.id);
  assert.equal(judgeAssignmentsLink.textContent, 'Open judge assignments');
  assert.equal(judgeAssignmentsLink.target, '_blank');
  for (const [label, view] of [
    ['Open Tournament (Divisions)', 'groups'], ['Open Ring Judges', 'ring-judges'], ['Open results', 'results']
  ]) {
    const standardScreenLink = link(label);
    const standardScreenUrl = new URL(standardScreenLink.href);
    assert.equal(standardScreenUrl.origin, 'https://tournament.example');
    assert.equal(standardScreenUrl.searchParams.get('view'), view);
    assert.equal(standardScreenUrl.searchParams.get('simulationWorkspaceId'), savedWorkspace.id);
    assert.equal(standardScreenUrl.searchParams.get('simulationEventName'), savedWorkspace.name);
    assert.equal(standardScreenLink.target, '_blank');
  }
  for (const [label, view] of [['Open competitors', 'competitors'], ['Open volunteers', 'volunteers']]) {
    const rosterLink = link(label);
    const rosterUrl = new URL(rosterLink.href);
    assert.equal(rosterUrl.origin, 'https://tournament.example');
    assert.equal(rosterUrl.pathname, '/tournament-management/');
    assert.equal(rosterUrl.searchParams.get('view'), view);
    assert.equal(rosterUrl.searchParams.get('simulationWorkspaceId'), savedWorkspace.id);
    assert.equal(rosterUrl.searchParams.get('simulationEventName'), savedWorkspace.name);
    assert.equal(rosterLink.target, '_blank');
  }
  const simulatorLink = link('Open tournament simulator');
  assert.equal(simulatorLink.href,
    `https://tournament.example/tournament-management/?view=simulator&simulationWorkspaceId=${savedWorkspace.id}`);
  assert.equal(simulatorLink.textContent, 'Open tournament simulator');
  assert.equal(link('Close workspace').textContent, 'Close workspace');
  assert.match(nodes.get('workspaceList').children[0].children[0].children[1].textContent,
    /24 judging \+ 18 support/);

  const rows = nodes.get('workspaceList').children;
  const oldRow = rows.find((row) => row.children[0].children[0].textContent === 'Old Simulation');
  const manageButton = oldRow.children[0].children.find((child) => child.textContent === 'Manage');
  const oldActions = oldRow.children[1];
  assert.equal(oldActions.hidden, true);
  await manageButton.handlers.click();
  assert.equal(oldActions.hidden, false);
  assert.equal(oldRow.dataset.selected, 'true');
  const deleteButton = oldRow.children[1].children.find((child) => child.textContent === 'Delete');
  assert.equal(deleteButton.disabled, false);
  await deleteButton.handlers.click();
  assert.equal(confirmed, true);
  assert.match(confirmationMessage, /shared Simulation Judge DB will be retained/);
  assert.equal(requests.at(-1).url, '/api/simulation-workspaces/old-sim');
  assert.equal(requests.at(-1).options.method, 'DELETE');
  assert.equal(nodes.get('workspaceList').children.includes(oldRow), false);
  assert.equal(messages.at(-1).data.type, 'simulation-workspace-deleted');
  assert.equal(messages.at(-1).data.workspaceId, 'old-sim');

  const createdRow = nodes.get('workspaceList').children[0];
  const settings = createdRow.children[0].children[2];
  const settingsForm = settings.children[1];
  settingsForm.children[0].children[0].value = 'National Simulation';
  settingsForm.children[1].children[0].value = 'national';
  settingsForm.children[2].children[0].value = '2';
  await settingsForm.handlers.submit({ preventDefault() {} });
  const updateRequest = requests.find((request) => request.options.method === 'PUT');
  assert.equal(updateRequest.url, `/api/simulation-workspaces/${savedWorkspace.id}/settings`);
  assert.deepEqual(JSON.parse(updateRequest.options.body), {
    name: 'National Simulation', scope: 'national', tournamentDays: 2
  });
  assert.equal(savedWorkspace.name, 'National Simulation');
  assert.equal(nodes.get('notice').dataset.state, 'success');
  nodes.get('backButton').handlers.click();
  assert.equal(messages.at(-1).data.type, 'simulation-setup-cancel');
});

test('embedded manager shows only the selected simulation with compact management controls', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'simulation-setup', 'index.html'), 'utf8');
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => [match[1], new Element()]));
  const workspaces = [
    { id: 'selected-sim', name: 'Selected Simulation', running: true, canDelete: false },
    { id: 'other-sim', name: 'Other Simulation', running: false, canDelete: true }
  ];
  const context = vm.createContext({
    document: {
      getElementById: (id) => nodes.get(id),
      createElement: (tag) => new Element(tag)
    },
    confirm: () => true,
    URL,
    URLSearchParams,
    location: {
      origin: 'https://tournament.example',
      search: '?embedded=1&mode=manager&selectedWorkspaceId=selected-sim'
    },
    window: { parent: { postMessage() {} } },
    fetch: async () => ({ ok: true, json: async () => ({ workspaces }) })
  });
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], context);
  await new Promise(setImmediate);

  const rows = nodes.get('workspaceList').children;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].dataset.workspaceId, 'selected-sim');
  assert.equal(rows[0].children[0].children[0].textContent, 'Selected Simulation');
  assert.equal(rows[0].children[0].children[1].tagName, 'details');
  assert.equal(rows[0].children[0].children[1].children[0].textContent, 'Edit');
  assert.equal(rows[0].children[1].hidden, false);
  assert.deepEqual(rows[0].children[1].children.map((button) => button.textContent),
    ['Close workspace', 'Delete']);
  assert.equal(rows[0].children[1].children[1].disabled, true);
  assert.match(html, /\.workspace-actions button,[\s\S]*?min-height: 30px/);
});
