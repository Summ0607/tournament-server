(function (root) {
  function create({ document, request, confirm, getSelectedEvent, onImported }) {
    const node = (id) => document.getElementById(id);
    let busy = false;

    function notice(message, state = '') {
      node('tournamentJudgeRosterImportNotice').textContent = message;
      node('tournamentJudgeRosterImportNotice').dataset.state = state;
    }

    async function importRoster() {
      if (busy) return;
      const event = getSelectedEvent();
      const file = node('tournamentJudgeRosterCsv').files?.[0];
      if (!event || !['regional', 'national', 'world'].includes(String(event.scope || '').toLowerCase())) {
        notice('Select a saved official tournament before importing its trusted roster.', 'error');
        return;
      }
      if (!file) {
        notice('Choose the authorized source CSV before importing.', 'error');
        return;
      }
      if (file.size > 2 * 1024 * 1024) {
        notice('The selected CSV exceeds the 2 MB limit.', 'error');
        return;
      }
      if (!confirm(`Import this trusted roster into the shared official Live Judge DB? This updates the directory used by all official tournaments. Continue for ${event.name}?`)) return;
      busy = true;
      node('tournamentJudgeRosterImportButton').disabled = true;
      notice('Importing and validating the trusted roster…');
      try {
        const csv = await file.text();
        const result = await request(
          `/api/judge-management-event-import?eventName=${encodeURIComponent(event.name)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ eventName: event.name, csv })
          }
        );
        node('tournamentJudgeRosterCsv').value = '';
        notice(`Trusted roster imported: ${result.added} added, ${result.updated} updated. Review candidate placement and obtain ring-assignment approval separately.`, 'success');
        await onImported(event.name);
      } catch (error) {
        notice(error.message, 'error');
      } finally {
        busy = false;
        node('tournamentJudgeRosterImportButton').disabled = false;
      }
    }

    node('tournamentJudgeRosterImportButton').addEventListener('click', importRoster);
    return { isBusy: () => busy };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { create };
  else root.EventJudgeRosterImport = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
