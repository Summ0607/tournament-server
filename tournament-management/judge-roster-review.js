(function (root) {
  const headers = [
    'Event Name', 'Candidate Revision', 'Assignment Revision', 'Association ID', 'Name', 'Rank',
    'Certification', 'Source', 'Eligible Roles', 'Qualification Warnings', 'P1 Priority',
    'P1 Availability', 'P2 Priority', 'P2 Availability', 'Coordinator Notes'
  ];

  function csvCell(value, preserveText = false) {
    let text = String(value ?? '');
    if (preserveText || /^[\t\r\n ]*[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  }

  function reviewCsv(data) {
    const rows = [headers];
    for (const judge of data.judges) {
      const available = (phase) => data.phases[phase].available.includes(judge.id) ? 'Available' : 'Unconfirmed';
      rows.push([
        data.eventName, data.sourceRevision, data.revision || '', judge.associationId, judge.name,
        judge.rank, judge.certification, judge.sources.join('; '),
        Object.entries(judge.roles).filter(([, eligible]) => eligible).map(([role]) => role).join('; '),
        judge.qualificationIssue || '', judge.reviewPriorities?.P1 ?? '', available('P1'),
        judge.reviewPriorities?.P2 ?? '', available('P2'), judge.coordinatorNotes || ''
      ]);
    }
    return `\uFEFF${rows.map((row, rowIndex) =>
      row.map((value, index) => csvCell(value, rowIndex > 0 && index === 3)).join(',')).join('\r\n')}\r\n`;
  }

  function downloadCsv(filename, contents) {
    const url = URL.createObjectURL(new Blob([contents], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  }

  function create({ document, request, selectedEvent, confirm, download = downloadCsv }) {
    const node = (id) => document.getElementById(id);
    let busy = false;

    function notice(message, error = false) {
      node('rjReviewNotice').textContent = message;
      node('rjReviewNotice').setAttribute('data-state', error ? 'error' : 'info');
    }

    function controls() {
      node('rjExportReview').disabled = busy;
      node('rjReviewFile').disabled = busy;
      node('rjImportReview').disabled = busy || !node('rjReviewFile').files?.[0];
    }

    function withBusy(action) {
      return async () => {
        if (busy) return;
        const eventName = selectedEvent();
        if (!eventName) {
          notice('Select a saved event before reviewing its judge candidates.', true);
          return;
        }
        busy = true;
        controls();
        try { await action(eventName); }
        catch (error) { notice(error.message, true); }
        finally { busy = false; controls(); }
      };
    }

    async function exportCandidates(eventName) {
      notice('Preparing the event candidate list...');
      const data = await request(`/api/judge-assignments?eventName=${encodeURIComponent(eventName)}`);
      if (eventName !== selectedEvent()) return;
      if (data.eventName !== eventName || !data.sourceRevision) {
        throw new Error('The selected event changed. Reload Ring Judges and export again.');
      }
      const slug = eventName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'event';
      download(`judge-review-${slug}.csv`, reviewCsv(data));
      notice(`Exported ${data.judges.length} assignment candidates for ${eventName}.`);
    }

    async function importFeedback(eventName) {
      const file = node('rjReviewFile').files?.[0];
      if (!file) {
        notice('Choose the returned review CSV before importing.', true);
        return;
      }
      if (file.size > 2 * 1024 * 1024) {
        notice('The selected CSV exceeds the 2 MB limit.', true);
        return;
      }
      const csv = await file.text();
      notice('Validating coordinator feedback against the current event...');
      const url = `/api/judge-assignments/review-import/preview?eventName=${encodeURIComponent(eventName)}`;
      const preview = await request(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ csv })
      });
      if (eventName !== selectedEvent()) return;
      if (preview.conflicts.length) {
        const details = preview.conflicts.map((item) => item.associationId
          ? `${item.associationId}: ${item.fields.join(', ')}`
          : `${item.phase} rank ${item.rank}: ${item.associationIds.join(', ')}`).join('; ');
        notice(`Resolve review conflicts before importing: ${details}`, true);
        return;
      }
      if (!preview.matched) {
        const unmatched = preview.unmatched.slice(0, 10).join(', ');
        notice(`No candidate rows matched this event. ${preview.unmatched.length} unmatched ID(s) were not imported${unmatched ? `: ${unmatched}` : ''}.`, true);
        return;
      }
      const unmatched = preview.unmatched.length
        ? `\n${preview.unmatched.length} unmatched ID(s) will be skipped: ${preview.unmatched.slice(0, 10).join(', ')}${preview.unmatched.length > 10 ? ', …' : ''}.`
        : '';
      const removals = preview.removedAssignments + preview.removedArbitrators;
      const removalNotice = removals
        ? `\n${preview.removedAssignments} ring assignment(s) and ${preview.removedArbitrators} arbitrator reservation(s) will be removed because those judges are no longer marked available.`
        : '';
      if (!confirm(
        `Import coordinator feedback for ${eventName}?\n` +
        `${preview.matched} matched of ${preview.candidates} candidate(s); rows not included remain unchanged.\n` +
        `${preview.priorityChanges} priority change(s); ` +
        `${preview.availabilityChanges} availability change(s); ${preview.notesChanges} note change(s).` +
        unmatched + removalNotice
      )) return;
      if (eventName !== selectedEvent()) return;
      const applyUrl = `/api/judge-assignments/review-import/apply?eventName=${encodeURIComponent(eventName)}`;
      const result = await request(applyUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csv, confirmAssignmentRemovals: true })
      });
      if (eventName !== selectedEvent()) return;
      node('rjReviewFile').value = '';
      if (!result.imported) {
        notice('The review contains no changes; event data was not modified.');
        return;
      }
      const approval = result.removedAssignments || result.removedArbitrators
        ? ' The assignment plan is now pending Judging Coordinator approval.'
        : '';
      notice(`Imported feedback for ${result.matched} judge(s); ${result.unmatched.length} unmatched ID(s) skipped.${approval}`);
    }

    node('rjExportReview').addEventListener('click', withBusy(exportCandidates));
    node('rjImportReview').addEventListener('click', withBusy(importFeedback));
    node('rjReviewFile').addEventListener('change', controls);
    controls();
    return { isBusy: () => busy };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { create, reviewCsv };
  else root.JudgeRosterReviewWorkspace = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
