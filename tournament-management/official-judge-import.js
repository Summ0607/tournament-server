(function (root) {
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

  function create({ document, request, confirm }) {
    const node = (id) => document.getElementById(id);
    let draft = null, preview = [], busy = false;
    const canManage = () => Boolean(root.BrowserSession?.hasRole?.('administrator') ||
      root.BrowserSession?.hasRole?.('judging-coordinator'));

    function notice(message = '', state = '') {
      node('officialImportNotice').textContent = message;
      node('officialImportNotice').dataset.state = state;
    }

    function render() {
      node('officialImportStatus').textContent = !draft
        ? 'No official judge import is staged. Upload a complete trusted-source CSV to create a draft.'
        : draft.stale
          ? `This draft is based on Live Judge DB revision ${draft.baselineRevision}, which has changed. Upload the trusted source CSV again before publishing.`
          : `Draft revision ${draft.revision}, based on Live Judge DB revision ${draft.baselineRevision}; uploaded by ${draft.updatedBy}.`;
      node('officialImportPublish').hidden = !draft || !canManage();
      node('officialImportPublish').disabled = busy || !draft || draft.stale;
      node('officialImportStage').disabled = busy;
      node('officialImportCount').textContent = draft
        ? `${preview.length} row(s) staged${preview.length > 50 ? '; showing the first 50' : ''}.`
        : '';
      node('officialImportBody').innerHTML = preview.slice(0, 50).map((judge) =>
        `<tr><td>${judge.exists ? 'Update' : 'Add'}</td><td>${esc(judge.associationId)}</td>` +
        `<td>${esc(judge.lastName)}</td><td>${esc(judge.firstName)}</td><td>${esc(judge.school)}</td>` +
        `<td>${esc(judge.rank)}</td><td>${esc(judge.certification)}</td><td>${esc(judge.expiration)}</td>` +
        `<td>${esc(judge.status)}</td></tr>`
      ).join('') || '<tr><td colspan="9">No official import staged.</td></tr>';
    }

    async function load() {
      busy = true;
      render();
      try {
        const result = await request('/api/live-judge-import-draft');
        draft = result.draft;
        preview = result.preview || [];
        notice('');
      } catch (error) {
        notice(error.message, 'error');
      } finally {
        busy = false;
        render();
      }
    }

    node('officialImportStage').addEventListener('click', async () => {
      if (busy) return;
      const file = node('officialImportCsv').files?.[0];
      if (!file) return notice('Choose the trusted-source CSV before staging it.', 'error');
      if (file.size > 2 * 1024 * 1024) return notice('The selected CSV exceeds the 2 MB limit.', 'error');
      let csv;
      try { csv = await file.text(); }
      catch (error) { return notice(`Unable to read CSV: ${error.message}`, 'error'); }
      busy = true;
      render();
      try {
        const result = await request('/api/live-judge-import-draft', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision: draft?.revision || 0, csv })
        });
        draft = result.draft;
        preview = result.preview || [];
        node('officialImportCsv').value = '';
        notice('Trusted-source CSV staged. The Live Judge DB is unchanged until a manager publishes it.', 'success');
      } catch (error) {
        notice(error.message, 'error');
      } finally {
        busy = false;
        render();
      }
    });

    node('officialImportPublish').addEventListener('click', async () => {
      if (!draft || draft.stale || !canManage() || busy) return;
      if (!confirm(`Publish ${preview.length} trusted-source row(s) to the Live Judge DB? Individual records cannot be edited manually.`)) return;
      busy = true;
      render();
      try {
        const result = await request('/api/live-judge-import-draft/publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision: draft.revision })
        });
        draft = null;
        preview = [];
        notice(`Official Judge DB import published: ${result.added} added, ${result.updated} updated.`, 'success');
      } catch (error) {
        notice(error.message, 'error');
      } finally {
        busy = false;
        render();
      }
    });

    return { load };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { create };
  else root.OfficialJudgeImportWorkspace = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
