(function (root) {
  'use strict';

  function create({ document, request }) {
    const node = (id) => document.getElementById(id);
    const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[character]));
    let records = [];

    function render() {
      const select = node('simulatedJudgeHistorySelect');
      const selectedId = select.value;
      const judges = new Map();
      for (const record of records) {
        if (!judges.has(record.associationId)) {
          judges.set(record.associationId, { name: record.judgeName, eventIds: new Set() });
        }
        judges.get(record.associationId).eventIds.add(record.eventId);
      }

      const options = [...judges].sort(([left], [right]) => left.localeCompare(right))
        .map(([associationId, judge]) => `<option value="${escapeHtml(associationId)}">${escapeHtml(judge.name)} (${escapeHtml(associationId)}) - ${judge.eventIds.size} events</option>`);
      select.innerHTML = `<option value="">${options.length ? 'Select a fabricated judge' : 'No completed simulation service yet'}</option>${options.join('')}`;
      select.value = judges.has(selectedId) ? selectedId : '';

      const service = records.filter((record) => record.associationId === select.value);
      node('simulatedJudgeHistoryRecords').innerHTML = service.length
        ? `<table aria-label="Simulated judge service history"><thead><tr><th>Event date</th><th>Event GUID</th><th>Type</th><th>Role</th><th>Phase</th><th>Verification</th></tr></thead><tbody>${service.map((record) =>
          `<tr><td>${escapeHtml(record.eventDate)}</td><td>${escapeHtml(record.eventId)}</td><td>${escapeHtml(record.eventScope)}</td><td>${escapeHtml(record.role)}</td><td>${escapeHtml(record.phase)}</td><td>Not verified</td></tr>`
        ).join('')}</tbody></table>`
        : 'Select a fabricated judge to view service across simulated tournaments.';
    }

    async function load() {
      const status = node('simulatedJudgeHistoryStatus');
      status.textContent = 'Loading simulated judge service history…';
      try {
        const data = await request('/api/simulator/judge-lifecycle');
        if (!Array.isArray(data.records)) throw new Error('Invalid simulated judge history returned by server.');
        records = data.records;
        render();
        status.textContent = records.length
          ? `${records.length} simulated service ${records.length === 1 ? 'record' : 'records'}.`
          : 'No completed simulated service records.';
      } catch (error) {
        records = [];
        render();
        status.textContent = `Unable to load simulated judge history: ${error.message}`;
      }
    }

    node('simulatedJudgeHistorySelect').addEventListener('change', render);
    node('refreshSimulatedJudgeHistory').addEventListener('click', load);
    return { load };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SimulatedJudgeHistory = api;
})(typeof window !== 'undefined' ? window : globalThis);
