(function (root) {
  const EDITABLE_FIELDS = ['associationId', 'firstName', 'lastName', 'school', 'rank', 'status', 'notes'];
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

  function create({ document, request, confirm }) {
    const node = (id) => document.getElementById(id);
    let feature = null, draft = null, busy = false, editingId = null;
    const hasRole = (role) => Boolean(root.BrowserSession?.hasRole?.(role));
    const canEdit = () => hasRole('event-coordinator');
    const canPublish = () => hasRole('administrator') || hasRole('judging-coordinator');

    function notice(message = '', state = '') {
      node('ihDraftNotice').textContent = message;
      node('ihDraftNotice').dataset.state = state;
    }

    function render() {
      const enabled = feature?.enabled === true;
      node('ihDraftStatus').textContent = !feature
        ? 'Loading In-House feature status...'
        : !enabled
          ? 'In-House functionality is disabled by an Administrator. Draft changes are unavailable.'
          : !draft
            ? 'No draft is active. Starting a draft copies the current shared roster without changing it.'
            : `Draft revision ${draft.revision}, based on shared roster revision ${draft.baselineRevision}; ${draft.judges.length} judge(s).`;
      node('ihDraftStart').hidden = !enabled || Boolean(draft) || !canEdit();
      node('ihDraftCsv').parentElement.hidden = !enabled || !draft || !canEdit();
      node('ihDraftImport').hidden = !enabled || !draft || !canEdit();
      node('ihDraftAdd').hidden = !enabled || !draft || !canEdit();
      node('ihDraftDiscard').hidden = !enabled || !draft || !canEdit();
      node('ihDraftPublish').hidden = !enabled || !draft || !canPublish();
      for (const id of ['ihDraftStart', 'ihDraftImport', 'ihDraftAdd', 'ihDraftDiscard', 'ihDraftPublish']) {
        node(id).disabled = busy;
      }
      const rows = draft?.judges || [];
      node('ihDraftCount').textContent = draft ? `${rows.length} judge(s) in this draft.` : '';
      node('ihDraftBody').innerHTML = rows.map((judge) =>
        `<tr><td>${canEdit() ? `<button type="button" data-ih-draft-edit="${esc(judge.draftId)}" ${busy ? 'disabled' : ''}>Edit</button>` : 'Review'}</td>` +
        `<td>${esc(judge.associationId)}</td><td>${esc(judge.lastName)}</td><td>${esc(judge.firstName)}</td>` +
        `<td>${esc(judge.school)}</td><td>${esc(judge.rank)}</td><td>${esc(judge.status)}</td><td>${esc(judge.notes)}</td></tr>`
      ).join('') || '<tr><td colspan="8">No draft started.</td></tr>';
      if (node('ihDraftForm').hidden) return;
      node('ihDraftSave').disabled = busy;
      node('ihDraftCancel').disabled = busy;
    }

    function begin(judge = null) {
      editingId = judge?.draftId || null;
      for (const field of EDITABLE_FIELDS) {
        node(`ihDraft-${field}`).value = judge?.[field] || '';
      }
      node('ihDraftFormTitle').textContent = judge ? 'Edit Draft Judge' : 'Add Judge to Draft';
      node('ihDraftFormError').textContent = '';
      node('ihDraftForm').hidden = false;
      node('ihDraftSave').disabled = busy;
      node('ihDraft-associationId').focus();
    }

    function cancel() {
      editingId = null;
      node('ihDraftForm').reset();
      node('ihDraftForm').hidden = true;
      node('ihDraftFormError').textContent = '';
    }

    async function write(url, method, body, successMessage) {
      busy = true;
      render();
      try {
        const result = await request(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        if (result.draft !== undefined) draft = result.draft;
        if (successMessage) notice(successMessage, 'success');
        return result;
      } catch (error) {
        notice(error.message, 'error');
        return null;
      } finally {
        busy = false;
        render();
      }
    }

    async function load() {
      busy = true;
      render();
      try {
        feature = await request('/api/in-house-judge-feature');
        if (!feature.enabled) {
          draft = null;
          notice('');
          return;
        }
        const result = await request('/api/in-house-judge-draft');
        draft = result.draft;
        notice('');
      } catch (error) {
        notice(error.message, 'error');
      } finally {
        busy = false;
        render();
      }
    }

    node('ihDraftStart').addEventListener('click', async () => {
      if (!feature?.enabled || !canEdit() || busy) return;
      const result = await write('/api/in-house-judge-draft/start', 'POST', {},
        'Draft created from the current shared roster. The approved roster is unchanged.');
      if (result) {
        await load();
        notice('Draft created from the current shared roster. The approved roster is unchanged.', 'success');
      }
    });

    node('ihDraftImport').addEventListener('click', async () => {
      if (!draft || !canEdit() || busy) return;
      const file = node('ihDraftCsv').files?.[0];
      if (!file) return notice('Choose a CSV file before importing.', 'error');
      if (file.size > 2 * 1024 * 1024) return notice('The selected CSV exceeds the 2 MB limit.', 'error');
      let csv;
      try { csv = await file.text(); }
      catch (error) { return notice(`Unable to read CSV: ${error.message}`, 'error'); }
      const result = await write('/api/in-house-judge-draft/import', 'POST', {
        revision: draft.revision, csv
      }, '');
      if (result) {
        node('ihDraftCsv').value = '';
        notice(`Draft import complete: ${result.added} added, ${result.updated} updated. Certification values were ignored.`, 'success');
      }
    });

    node('ihDraftAdd').addEventListener('click', () => {
      if (!draft || !canEdit() || busy) return;
      begin();
    });

    node('ihDraftBody').addEventListener('click', (event) => {
      const button = event.target.closest('[data-ih-draft-edit]');
      if (!button || !draft || !canEdit() || busy) return;
      const judge = draft.judges.find((item) => item.draftId === button.getAttribute('data-ih-draft-edit'));
      if (judge) begin(judge);
    });

    node('ihDraftForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!draft || !canEdit() || busy) return;
      const judge = Object.fromEntries(EDITABLE_FIELDS.map((field) =>
        [field, node(`ihDraft-${field}`).value]));
      const url = editingId
        ? `/api/in-house-judge-draft/judges/${encodeURIComponent(editingId)}`
        : '/api/in-house-judge-draft/judges';
      const result = await write(url, editingId ? 'PUT' : 'POST',
        { revision: draft.revision, judge }, 'Draft judge saved.');
      if (result) {
        cancel();
        await load();
        notice('Draft judge saved.', 'success');
      } else {
        node('ihDraftFormError').textContent = node('ihDraftNotice').textContent;
      }
    });

    node('ihDraftCancel').addEventListener('click', cancel);
    node('ihDraftDiscard').addEventListener('click', async () => {
      if (!draft || !canEdit() || busy) return;
      if (!confirm('Discard this In-House Judge DB draft? The shared roster will remain unchanged.')) return;
      const result = await write('/api/in-house-judge-draft', 'DELETE',
        { revision: draft.revision }, 'Draft discarded; the shared roster is unchanged.');
      if (result) {
        draft = null;
        render();
      }
    });
    node('ihDraftPublish').addEventListener('click', async () => {
      if (!draft || !canPublish() || busy) return;
      if (!confirm('Publish these In-House roster changes to the shared Judge DB? The roster will require approval again before production use.')) return;
      const result = await write('/api/in-house-judge-draft/publish', 'POST',
        { revision: draft.revision }, '');
      if (result) {
        await load();
        notice(`Draft published: ${result.added} added, ${result.updated} updated. Approve the shared roster before using it in production.`, 'success');
      }
    });

    return { load };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { create };
  else root.InHouseJudgeDraftWorkspace = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
