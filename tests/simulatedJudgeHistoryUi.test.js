const assert = require('node:assert/strict');
const { test } = require('node:test');
const { create } = require('../tournament-management/simulated-judge-history');

function element() {
  return {
    value: '', innerHTML: '', textContent: '', handlers: {},
    addEventListener(name, handler) { this.handlers[name] = handler; }
  };
}

function setup(request) {
  const nodes = new Map();
  const document = { getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  } };
  const history = create({ document, request });
  return { nodes, history };
}

test('simulated judge history groups service by judge and escapes displayed records', async () => {
  const records = [
    { associationId: 'SIM-001', judgeName: 'Sample Judge', eventId: 'event-1',
      eventDate: '2027-01-01', eventScope: 'REGIONAL', role: 'CENTER_JUDGE', phase: 'P1' },
    { associationId: 'SIM-001', judgeName: 'Sample Judge', eventId: '<event-2>',
      eventDate: '2028-01-01', eventScope: 'WORLD', role: 'ARBITRATOR', phase: 'P2' }
  ];
  const { nodes, history } = setup(async (url) => {
    assert.equal(url, '/api/simulator/judge-lifecycle');
    return { records };
  });

  await history.load();
  assert.match(nodes.get('simulatedJudgeHistorySelect').innerHTML, /2 events/);
  nodes.get('simulatedJudgeHistorySelect').value = 'SIM-001';
  nodes.get('simulatedJudgeHistorySelect').handlers.change();
  assert.match(nodes.get('simulatedJudgeHistoryRecords').innerHTML, /&lt;event-2&gt;/);
  assert.match(nodes.get('simulatedJudgeHistoryRecords').innerHTML, /Not verified/);
  assert.equal(nodes.get('simulatedJudgeHistoryStatus').textContent, '2 simulated service records.');
});

test('simulated judge history presents request failures to the administrator', async () => {
  const { nodes, history } = setup(async () => { throw new Error('Service unavailable'); });

  await history.load();
  assert.match(nodes.get('simulatedJudgeHistoryStatus').textContent, /Unable to load.*Service unavailable/);
  assert.match(nodes.get('simulatedJudgeHistoryRecords').innerHTML, /Select a fabricated judge/);
});
