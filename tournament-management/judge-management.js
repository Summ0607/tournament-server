(function (root) {
  function create({ document, request, confirm, prompt = root.prompt?.bind(root), showPanel }) {
    const node = (id) => document.getElementById(id);
    const fields = ['associationId', 'firstName', 'lastName', 'school', 'rank', 'certification', 'expiration', 'status', 'notes'];
    const levels = ['SK_TK', 'CORNER', 'REGIONAL', 'INTERNATIONAL'];
    const roles = ['JUDGE', 'CORNER_JUDGE', 'CENTER_JUDGE', 'SK_TK', 'ARBITRATOR'];
    const creditRoleTiers = [['JUDGE'], ['SK_TK'], ['CORNER_JUDGE'], ['CENTER_JUDGE']];
    const creditRoleOptions = (role) => {
      const tier = creditRoleTiers.findIndex((rolesInTier) => rolesInTier.includes(role));
      return tier < 0 ? [] : [role, ...creditRoleTiers.slice(0, tier).reverse().flat()];
    };
    const scopes = ['REGIONAL', 'NATIONAL', 'WORLD', 'IN_HOUSE'];
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const pretty = (value) => ['SKTK', 'SCOREKEEPER', 'TIMEKEEPER'].includes(
      String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
    ) ? 'SK/TK' : String(value || '').replaceAll('_', ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
    let data = null, featureStatus = null, environmentStatus = null, busy = false, token = 0,
      editing = false, editId = null, baseline = '', aliasesBaseline = '', origin = 'judge-management';
    const judgePanels = ['jmJudges', 'jmTesting', 'jmEligibility', 'jmExperience', 'jmCsvSettings', 'jmAdd', 'jmImport'];
    let hiddenPanelsBeforeSimulationSetup = null;
    let servicePackets = [];
    let testRecords = [], experienceRecords = [];
    const simulationResetSelection = new Map();
    const serviceFields = ['associationId', 'eventId', 'eventName', 'eventDate', 'eventScope', 'location', 'phase', 'role'];
    let serviceOpen = false, serviceBaseline = '';
    const serviceDraft = () => ({ ...Object.fromEntries(serviceFields.map((field) => [field, node(`jmService-${field}`).value])),
      confirmedCompleted: Boolean(node('jmServiceCompleted').checked) });
    const selected = new Set();
    let visibleJudges = [];
    const grantDates = new Map();
    const draft = () => Object.fromEntries(fields.map((f) => [f, node(`jm-${f}`).value]));
    const visibleAliases = () => Object.fromEntries(fields.map((f) => [f, node(`jmAlias-${f}`).value.split(',').map((v) => v.trim())]));
    const cleaned = (rows, required) => rows.filter((row) => required.some((field) => row[field] !== '' && row[field] !== null));
    const formDraft = () => ({ judge: draft(), tests: cleaned(testRecords, ['writtenDate', 'writtenScore', 'practicalDate', 'practicalPassed']),
      ...(data?.judgeEnvironment === 'in-house' ? {} : {
        experience: cleaned(experienceRecords, ['eventName', 'eventDate', 'location', 'role', 'eventScope', 'logVerified'])
      }) });
    const dirty = () => editing && JSON.stringify(formDraft()) !== baseline ||
      serviceOpen && JSON.stringify(serviceDraft()) !== serviceBaseline || data && JSON.stringify(visibleAliases()) !== aliasesBaseline;
    function notice(message, state = 'info') {
      node('jmNotice').textContent = message;
      node('jmNotice').setAttribute('data-state', state === true ? 'error' : state === false ? 'info' : state);
    }
    function updateInHouseFeatureStatus() {
      const enabled = featureStatus?.enabled !== false;
      const emptyRoster = data?.judgeEnvironment === 'in-house' && data.inHouseApproval?.status === 'empty';
      const approvalRequired = featureStatus?.approvalRequired && !emptyRoster;
      const status = node('jmInHouseFeatureStatus');
      status.textContent = !enabled
        ? 'In-House disabled'
        : approvalRequired ? 'In-House enabled - approval required' : 'In-House enabled';
      status.setAttribute('data-state', !enabled
        ? 'disabled' : approvalRequired ? 'approval-required' : 'enabled');
    }
    function options(id, entries, blank) {
      const current = node(id).value;
      node(id).innerHTML = (blank ? `<option value="">${esc(blank)}</option>` : '') +
        entries.map((entry) => `<option value="${esc(entry.value)}">${esc(entry.label)}</option>`).join('');
      node(id).value = current;
    }
    function label(code) {
      return data?.certificationLevels.find((item) => item.code === code)?.label || pretty(code);
    }
    const matches = (search, values) => values.join(' ').toLowerCase().includes((node(search).value || '').trim().toLowerCase());
    const identity = (judge) => [judge.firstName, judge.lastName, judge.associationId];
    const judgeFilterIds = ['jmFilterStatus', 'jmFilterCertification', 'jmFilterSchool', 'jmFilterExpiration'];
    function syncJudgeFilterControls() {
      for (const id of judgeFilterIds) {
        const filter = node(id);
        const details = filter.closest?.('details');
        if (!details) continue;
        const active = Boolean(filter.value);
        details.setAttribute('data-active', String(active));
        const summary = details.querySelector('summary');
        if (summary) {
          const label = details.getAttribute('data-filter-label') || 'column';
          summary.textContent = active ? 'Filtered' : 'Filter';
          summary.setAttribute('aria-label', `Filter by ${label.toLowerCase()}${active ? ', active' : ''}`);
        }
      }
      node('jmClearFilters').disabled = !node('jmSearch').value.trim() &&
        !judgeFilterIds.some((id) => node(id).value);
    }
    function render() {
      if (!data) return;
      syncJudgeFilterControls();
      const inHouse = data.judgeEnvironment === 'in-house';
      const setupOnly = isEventCoordinatorSetupOnly();
      node('navJudgeExperience').hidden = inHouse;
      if (inHouse) node('jmExperience').hidden = true;
      node('jmDataSource').textContent = inHouse ? '' : `Import target: ${
        data.simulationMode ? 'Simulation' : data.judgeEnvironment === 'in-house' ? 'In-House' : 'Tournament'
      } judge pool.`;
      node('jmDataSource').hidden = inHouse;
      const inHouseApproval = data.inHouseApproval;
      const inHouseEnabled = featureStatus?.enabled !== false;
      const approvalStale = inHouseApproval?.judgeDatabaseRevision != null &&
        inHouseApproval?.currentDatabaseRevision != null &&
        inHouseApproval.judgeDatabaseRevision !== inHouseApproval.currentDatabaseRevision;
      updateInHouseFeatureStatus();
      node('jmInHouseApproval').hidden = data.judgeEnvironment !== 'in-house';
      const approvalStatus = node('jmInHouseApprovalStatus');
      const approvalState = !inHouseEnabled ? 'disabled' : inHouseApproval?.status ||
        (inHouseApproval?.approved ? 'approved' : approvalStale ? 'stale' : 'approval-required');
      approvalStatus.textContent = approvalState === 'disabled'
        ? 'In-House disabled'
        : approvalState === 'empty'
          ? 'Roster empty - import judges before approval'
          : approvalState === 'approved'
            ? `Approved${inHouseApproval.approvedBy ? ` by ${inHouseApproval.approvedBy}` : ''}`
            : approvalState === 'stale' ? 'Approval stale' : 'Approval required';
      approvalStatus.setAttribute('data-state', approvalState);
      node('jmApproveInHouseDb').hidden = !canManageJudges();
      node('jmApproveInHouseDb').disabled = busy || !inHouseEnabled ||
        !data.judges.length || Boolean(inHouseApproval?.approved);
      node('jmApproveInHouseDb').textContent = inHouseApproval?.approved
        ? 'Roster approved' : 'Approve roster';
      node('jmAddJudge').hidden = data.manualJudgeEntryAllowed === false || setupOnly;
      node('jmImportJudges').hidden = data.manualJudgeEntryAllowed === false;
      node('jmResetDatabase').disabled = busy;
      const resetUnavailable = setupOnly || Boolean(data.simulationMode) || data.manualJudgeEntryAllowed === false;
      node('jmDatabaseMaintenance').hidden = resetUnavailable;
      node('jmResetDatabase').hidden = resetUnavailable;
      node('jmDelete').hidden = data.manualJudgeEntryAllowed === false || setupOnly;
      const text = node('jmSearch').value.trim().toLowerCase();
      const status = node('jmFilterStatus').value, school = node('jmFilterSchool').value;
      const certification = node('jmFilterCertification').value, days = node('jmFilterExpiration').value;
      const today = data.asOf ? new Date(`${data.asOf}T00:00:00`) : new Date(); today.setHours(0, 0, 0, 0);
      const end = new Date(today); if (days) end.setDate(end.getDate() + Number(days));
      const rows = data.judges.filter((j) => {
        const expiry = j.expiration ? new Date(`${j.expiration}T00:00:00`) : null;
        return (!text || `${j.firstName} ${j.lastName} ${j.associationId}`.toLowerCase().includes(text)) &&
          (!status || j.status === status) && (!school || j.school === school) &&
          (!certification || j.certification === certification) && (!days || expiry && expiry <= end);
      });
      visibleJudges = rows;
      node('jmBody').innerHTML = rows.map((j) => `<tr><td><input type="checkbox" data-jm-select="${j.id}" aria-label="Select ${esc(j.firstName)} ${esc(j.lastName)}" ${selected.has(j.id) ? 'checked' : ''}></td><td>${data.manualJudgeEntryAllowed === false || setupOnly ? 'Import-only' : `<button type="button" data-jm-edit="${j.id}">Edit</button>`}</td><td>${esc(j.associationId)}</td><td>${esc(j.lastName)}</td><td>${esc(j.firstName)}</td><td>${esc(j.school)}</td><td>${esc((data.ranks || []).find((rank) => rank.code === j.rank)?.label || j.rank || '')}</td><td>${esc(label(j.certification))}</td><td>${esc(j.expiration)}</td><td>${esc(j.status)}</td></tr>`).join('') || '<tr><td colspan="10">No matching judges.</td></tr>';
      node('jmCount').textContent = `${rows.length} of ${data.judges.length} judges`;
      const history = (data.certificationHistory || []).filter((entry) => Number(entry.judgeId) === Number(editId));
      node('jmCertificationAudit').hidden = data.judgeEnvironment !== 'in-house' || !editing;
      node('jmCertificationHistory').innerHTML = history.length
        ? `<table aria-label="Certification change history"><thead><tr><th>Changed</th><th>From</th><th>To</th><th>Changed by</th></tr></thead><tbody>${history.map((entry) =>
          `<tr><td>${esc(entry.changedAt)}</td><td>${esc(label(entry.previousCertification))}</td><td>${esc(label(entry.certification))}</td><td>${esc(entry.changedBy)}</td></tr>`
        ).join('')}</tbody></table>`
        : '<p class="jm-note">No certification changes recorded.</p>';
      const visibleSelected = rows.filter((judge) => selected.has(judge.id)).length;
      node('jmSelectAll').disabled = busy || !rows.length;
      node('jmSelectAll').checked = rows.length > 0 && visibleSelected === rows.length;
      node('jmSelectAll').indeterminate = visibleSelected > 0 && visibleSelected < rows.length;
      const judges = new Map(data.judges.map((judge) => [judge.id, judge]));
      const testing = (data.tests || []).filter((record) => {
        const judge = judges.get(record.judgeId);
        return judge && matches('jmTestingSearch', [...identity(judge), label(record.targetLevel)]);
      });
      node('jmTestingCount').textContent = `${testing.length} of ${(data.tests || []).length} test records`;
      node('jmTestingBody').innerHTML = testing.map((record) => {
        const judge = judges.get(record.judgeId);
        if (!judge) return '';
        const practical = record.practicalDate ? (record.practicalPassed === 1 ? 'Pass' : 'Fail') : '-';
        return `<tr><td>${esc(judge.associationId)}</td><td>${esc(judge.firstName)} ${esc(judge.lastName)}</td><td>${esc(label(record.targetLevel))}</td><td>${esc(record.writtenDate || '-')}</td><td>${record.writtenScore == null ? '-' : `${esc(record.writtenScore)}%`}</td><td>${esc(record.practicalDate || '-')}</td><td>${practical}</td></tr>`;
      }).join('') || '<tr><td colspan="7">No matching testing records.</td></tr>';
      const experience = (data.experience || []).filter((record) => {
        const judge = judges.get(record.judgeId), verification = node('jmExperienceVerified').value;
        return judge && matches('jmExperienceSearch', [...identity(judge), record.eventName, record.eventId, record.role, pretty(record.role), record.phase]) &&
          (!verification || (verification === 'verified' ? Boolean(record.logVerified)
            : verification === 'rejected' ? Boolean(record.rejectedAt) : !record.logVerified && !record.rejectedAt));
      });
      node('jmExperienceCount').textContent = `${experience.length} of ${(data.experience || []).length} service records`;
      const selectedSimulationEvent = node('jmExperienceSimulationEvent').value;
      const pendingSimulationEvents = new Map();
      for (const record of data.experience || []) {
        if (record.source !== 'SIMULATION' || record.logVerified || record.rejectedAt) continue;
        const event = pendingSimulationEvents.get(record.eventId) || {
          eventId: record.eventId, eventName: record.eventName, eventDate: record.eventDate, count: 0
        };
        event.count++;
        pendingSimulationEvents.set(record.eventId, event);
      }
      const simulationEvents = [...pendingSimulationEvents.values()]
        .sort((a, b) => b.eventDate.localeCompare(a.eventDate) || a.eventName.localeCompare(b.eventName));
      node('jmExperienceSimulationEventLabel').hidden = !data.simulationMode;
      node('jmExperienceSimulationEvent').innerHTML = '<option value="">Select a simulated event</option>' +
        simulationEvents.map((event) => `<option value="${esc(event.eventId)}">${esc(event.eventName)} (${esc(event.eventDate)}; ${event.count} pending)</option>`).join('');
      node('jmExperienceSimulationEvent').value = pendingSimulationEvents.has(selectedSimulationEvent)
        ? selectedSimulationEvent : '';
      const approvalCount = pendingSimulationEvents.get(node('jmExperienceSimulationEvent').value)?.count || 0;
      node('jmExperienceApproveSimulation').hidden = !data.simulationMode;
      node('jmExperienceApproveSimulation').disabled = busy || !data.simulationMode || !approvalCount;
      node('jmExperienceApproveSimulation').textContent = approvalCount
        ? `Approve ${approvalCount} pending record${approvalCount === 1 ? '' : 's'}`
        : 'Approve simulated service';
      node('jmExperienceResetHeading').hidden = !data.simulationMode;
      node('jmExperienceResetSimulation').hidden = !data.simulationMode;
      node('jmExperienceResetSimulation').disabled = busy || !data.simulationMode || !simulationResetSelection.size;
      const resetSelection = [...simulationResetSelection.values()];
      node('jmExperienceResetSelection').hidden = !data.simulationMode;
      node('jmExperienceResetSelection').textContent = resetSelection.length
        ? `${resetSelection.length} ${resetSelection.length === 1 ? 'entry' : 'entries'} selected for ${resetSelection[0].eventName}.`
        : '';
      node('jmExperienceBody').innerHTML = experience.map((record) => {
        const judge = judges.get(record.judgeId);
        if (!judge) return '';
        const manual = record.source === 'MANUAL' && record.sourceId;
        const roleOptions = creditRoleOptions(record.role);
        const roleCell = manual && roleOptions.length > 1
          ? `<select data-jm-credit-role="${record.id}" aria-label="Credited role for ${esc(judge.firstName)} ${esc(judge.lastName)}" ${busy || record.logVerified ? 'disabled' : ''}>${roleOptions.map((role) => `<option value="${role}" ${role === record.role ? 'selected' : ''}>${esc(pretty(role))}</option>`).join('')}</select>`
          : `${esc(pretty(record.role))}${record.role === 'ARBITRATOR' ? ' (no experience credit)' : ''}`;
        const status = record.rejectedAt
          ? `Rejected ${esc(record.rejectedAt)}<br><span title="${esc(record.rejectionReason)}">${esc(record.rejectionReason)}</span>`
          : record.logVerified ? 'Verified' : 'Pending';
        const verifyAction = record.rejectedAt ? ''
          : ` <button type="button" data-jm-verify="${record.id}" data-judge="${judge.id}" ${busy ? 'disabled' : ''}>${record.logVerified ? 'Unverify' : 'Verify'}</button>`;
        const rejectAction = !record.logVerified && !record.rejectedAt
          ? ` <button type="button" data-jm-experience-reject="${record.id}" ${busy ? 'disabled' : ''}>Reject</button>` : '';
        const withdrawAction = manual && !record.rejectedAt
          ? ` <button type="button" data-jm-service-delete="${record.id}" ${busy || record.logVerified ? 'disabled' : ''}>Withdraw</button>` : '';
        const simulationSelection = data.simulationMode
            ? `<td><input type="checkbox" data-jm-simulation-reset="${record.id}" data-event-id="${esc(record.eventId)}" data-event-name="${esc(record.eventName)}" data-judge-id="${judge.id}" aria-label="Select ${esc(judge.associationId)} for simulated event reset" ${simulationResetSelection.has(record.id) ? 'checked' : ''} ${busy ? 'disabled' : ''}></td>`
          : '';
        return `<tr>${simulationSelection}<td>${esc(judge.associationId)}</td><td>${esc(judge.firstName)} ${esc(judge.lastName)}</td><td>${esc(record.eventName)}${record.phase ? ` (${esc(record.phase)})` : ''}<br>${esc(record.eventId || '')}${manual ? '<br>Coordinator-recorded actual service' : ''}</td><td>${esc(record.eventDate)}</td><td>${esc(record.location)}</td><td>${roleCell}</td><td>${esc(pretty(record.eventScope))}</td><td>${status}${verifyAction}${rejectAction}${withdrawAction}</td></tr>`;
      }).join('') || `<tr><td colspan="${data.simulationMode ? 9 : 8}">No matching experience records.</td></tr>`;
      const eligibility = (data.eligibility || []).filter((item) => {
        const judge = judges.get(item.judgeId), readiness = node('jmEligibilityReady').value;
        const ready = Boolean(item.eligible && item.writtenPassed && item.practicalPassed);
        return judge && matches('jmEligibilitySearch', identity(judge)) &&
          (!readiness || (readiness === 'ready' ? ready : !ready));
      });
      node('jmEligibilityCount').textContent = `${eligibility.length} of ${(data.eligibility || []).length} judges`;
      node('jmEligibilityBody').innerHTML = eligibility.map((item) => {
        const judge = judges.get(item.judgeId);
        if (!judge) return '';
        const testsPassed = item.writtenPassed && item.practicalPassed;
        const exp = `${item.experienceCount || 0}${item.requiredExperience ? ` / ${item.requiredExperience}` : ''}`;
        const grantDate = data.asOf || new Date().toISOString().slice(0, 10);
        const selectedDate = grantDates.get(judge.id) ?? grantDate;
        return `<tr><td>${esc(judge.associationId)}</td><td>${esc(judge.firstName)} ${esc(judge.lastName)}</td><td>${esc(judge.rank)}</td><td>${esc(label(judge.certification))}</td><td>${esc(label(item.targetLevel))}</td><td>${esc(exp)}</td><td>${item.writtenPassed ? 'Written pass' : 'Written required'}; ${item.practicalRequired ? item.practicalPassed ? 'Practical pass' : 'Practical required' : 'No practical required'}</td><td>${esc(item.eligible && testsPassed ? 'Ready for coordinator award' : item.status)}${item.reason ? `<br>${esc(item.reason)}` : ''}${item.reviewRequired ? '<br>Coordinator review; certification will not be reset automatically.' : ''}${item.mayJudge === false ? '<br>Cannot judge until Dan rank.' : ''}</td><td><input type="date" data-jm-grant-date="${judge.id}" value="${esc(selectedDate)}" max="${grantDate}" aria-label="Certification grant date for ${esc(judge.firstName)} ${esc(judge.lastName)}"></td><td><button type="button" data-jm-award="${judge.id}" ${busy || !item.eligible || !testsPassed ? 'disabled' : ''}>Grant</button></td></tr>`;
      }).join('') || '<tr><td colspan="10">No matching judges to evaluate.</td></tr>';
      node('jmDelete').disabled = busy || !selected.size;
      node('jmServiceFields').disabled = busy;
      for (const id of ['jmServiceAdd', 'jmServiceSave', 'jmServiceCancel']) node(id).disabled = busy;
    }
    function recordOptions(values, selectedValue) {
      return `<option value="">-- Select --</option>${values.map((value) => `<option value="${value}" ${selectedValue === value ? 'selected' : ''}>${esc(pretty(value))}</option>`).join('')}`;
    }
    function renderRecordForms() {
      const inHouse = data?.judgeEnvironment === 'in-house';
      node('jmJudgeExperienceEditor').hidden = inHouse;
      node('jmExperienceRecords').innerHTML = experienceRecords.map((record, index) => `<div class="jm-card" data-exp-record="${index}">${record.sourceId ? '<p>API service record: read-only here. Verify from Experience.</p>' : ''}<fieldset ${record.sourceId ? 'disabled' : ''}><div class="jm-form-grid">
        <label>Event<input data-exp-field="eventName" maxlength="200" value="${esc(record.eventName)}"></label>
        <label>Date<input data-exp-field="eventDate" type="date" value="${esc(record.eventDate)}"></label>
        <label>Location<input data-exp-field="location" maxlength="200" value="${esc(record.location)}"></label>
        <label>Role<select data-exp-field="role">${recordOptions(roles, record.role)}</select></label>
        <label>Event Scope<select data-exp-field="eventScope">${recordOptions(scopes, record.eventScope)}</select></label>
        <label>Log Verified<select data-exp-field="logVerified"><option value="">-- Select --</option><option value="true" ${record.logVerified === true ? 'selected' : ''}>Yes</option><option value="false" ${record.logVerified === false ? 'selected' : ''}>No</option></select></label>
        </div><button type="button" data-remove-exp="${index}">Remove Record</button></fieldset></div>`).join('');
      node('jmTestRecords').innerHTML = testRecords.map((record, index) => `<div class="jm-card" data-test-record="${index}"><div class="jm-form-grid">
        <label>Certification Level<select data-test-field="targetLevel">${recordOptions(levels, record.targetLevel)}</select></label>
        <label>Written Test Date<input data-test-field="writtenDate" type="date" value="${esc(record.writtenDate)}"></label>
        <label>Written Score (%)<input data-test-field="writtenScore" type="number" min="0" max="100" step="1" value="${esc(record.writtenScore)}"></label>
        <label>Practical Test Date<input data-test-field="practicalDate" type="date" value="${esc(record.practicalDate)}"></label>
        <label>Practical Result<select data-test-field="practicalPassed"><option value="">-- Select --</option><option value="true" ${record.practicalPassed === true ? 'selected' : ''}>Pass</option><option value="false" ${record.practicalPassed === false ? 'selected' : ''}>Fail</option></select></label>
        </div><button type="button" data-remove-test="${index}">Remove Record</button></div>`).join('');
    }
    function setData(value) {
      grantDates.clear();
      data = value;
      selected.clear();
      simulationResetSelection.clear();
      options('jm-rank', data.ranks.map((r) => ({ value: r.code, label: r.label })), '-- Select --');
      options('jm-certification', data.certificationLevels.map((c) => ({ value: c.code, label: c.label })));
      options('jmFilterCertification', data.certificationLevels.map((c) => ({ value: c.code, label: c.label })), 'All');
      for (const [id, field] of [['jmFilterSchool', 'school'], ['jmFilterStatus', 'status']]) {
        options(id, [...new Set(data.judges.map((j) => j[field]).filter(Boolean))].sort().map((v) => ({ value: v, label: v })), 'All');
      }
      for (const field of fields) node(`jmAlias-${field}`).value = data.aliases[field].join(', ');
      options('jmService-associationId', data.judges.map((judge) => ({
        value: judge.associationId, label: `${judge.associationId}: ${judge.lastName}, ${judge.firstName}`
      })), 'Select judge');
      options('jmServiceEvent', [...new Map((data.experience || []).filter((record) => record.eventId).map((record) =>
        [record.eventId, { value: record.eventId, label: `${record.eventName} (${record.eventDate}) - ${record.eventId}` }])).values()], 'New event');
      aliasesBaseline = JSON.stringify(visibleAliases());
      render();
    }
    async function load() {
      const current = ++token;
      if (isEventCoordinatorSetupOnly() && root.location && root.history) {
        const url = new URL(root.location.href);
        url.searchParams.set('judgeEnvironment', 'in-house');
        url.searchParams.delete('simulationWorkspaceId');
        root.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      }
      notice('Loading judge directory...');
      try {
        const environmentStatus = await request('/api/judge-management-environment');
        if (current !== token) return;
        updateEnvironmentControls(environmentStatus);
        if (selectedEnvironment() === 'in-house' && !featureStatus.enabled) {
          data = null;
          hiddenPanelsBeforeSimulationSetup = new Set(judgePanels.filter((section) => !node(section).hidden));
          for (const section of judgePanels) node(section).hidden = true;
          notice('In-House functionality is disabled by an Administrator.', 'warn');
          return false;
        }
        if (selectedEnvironment() === 'simulation' && !environmentStatus.simulationConfigured) {
          data = null;
          hiddenPanelsBeforeSimulationSetup = new Set(judgePanels.filter((section) => !node(section).hidden));
          for (const section of judgePanels) node(section).hidden = true;
          notice('Set up the shared Simulation Judge DB to manage simulated judges.', 'warn');
          return false;
        }
        if (selectedEnvironment() === 'in-house' && !environmentStatus.inHouseConfigured) {
          data = null;
          hiddenPanelsBeforeSimulationSetup = new Set(judgePanels.filter((section) => !node(section).hidden));
          for (const section of judgePanels) node(section).hidden = true;
          notice('The shared In-House Judge DB is not available. Contact an Administrator.', 'error');
          return false;
        }
        const result = await request('/api/judge-management');
        if (current !== token) return;
        setData(result);
        if (hiddenPanelsBeforeSimulationSetup) {
          for (const section of judgePanels) {
            node(section).hidden = !hiddenPanelsBeforeSimulationSetup.has(section);
          }
          hiddenPanelsBeforeSimulationSetup = null;
        }
        if (result.judgeEnvironment === 'in-house') {
          node('navJudgeExperience').hidden = true;
          node('jmExperience').hidden = true;
        }
        notice(''); return true;
      } catch (error) { if (current === token) notice(error.message, 'error'); return false; }
    }
    node('jmEnvironment').addEventListener('change', () => {
      if (isEventCoordinatorSetupOnly()) {
        node('jmEnvironment').value = 'in-house';
        return;
      }
      if (!canLeave()) {
        node('jmEnvironment').value = selectedEnvironment();
        return;
      }
      setEnvironmentInUrl(node('jmEnvironment').value);
      return load();
    });
    node('jmInHouseFeatureToggle').addEventListener('click', async () => {
      if (!featureStatus || !isAdministrator() || busy) return;
      const enabled = !featureStatus.enabled;
      const question = enabled
        ? 'Enable In-House functionality? The shared roster must be reviewed and approved before it can be used.'
        : 'Disable In-House functionality? Existing data will be preserved, and re-enabling will require a fresh roster approval.';
      if (!confirm(question)) return;
      busy = true;
      updateEnvironmentControls(environmentStatus);
      try {
        const result = await request('/api/in-house-judge-feature', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled, revision: featureStatus.revision })
        });
        await load();
        notice(result.enabled
          ? 'In-House functionality is enabled. Approve the current roster before using it.'
          : 'In-House functionality is disabled. Existing data has been preserved.', 'success');
      } catch (error) {
        notice(error.message, 'error');
      } finally {
        busy = false;
        if (environmentStatus && featureStatus) updateEnvironmentControls(environmentStatus);
      }
    });
    node('jmApproveInHouseDb').addEventListener('click', async () => {
      if (!data || selectedEnvironment() !== 'in-house' || !canManageJudges() || busy) return;
      busy = true;
      render();
      try {
        await request('/api/judge-management/approval', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision: data.revision })
        });
        if (await load()) {
          notice('The shared In-House Judge DB roster is approved for all production In-House tournaments.', 'success');
        }
      } catch (error) {
        notice(error.message, 'error');
      } finally {
        busy = false;
        render();
      }
    });
    node('jmSimulationSetup').addEventListener('click', async () => {
      if (!isAdministrator() || busy) return;
      const date = node('jmSimulationDate').value;
      if (!date) { notice('Select the Simulation Judge DB date.', 'error'); return; }
      const judgeCount = Number(node('jmSimulationJudgeCount').value);
      if (!Number.isSafeInteger(judgeCount) || judgeCount < 1 || judgeCount > 250) {
        notice('Choose a Simulation Judge DB size from 1 to 250.', 'error'); return;
      }
      busy = true;
      node('jmSimulationSetup').disabled = true;
      try {
        const result = await request('/api/judge-management-environment/simulation', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ date, judgeCount })
        });
        notice(`Simulation Judge DB set up with ${result.judgeCount} judges and ${result.priorExperienceCount} baseline experience records.`, 'success');
        await load();
      } catch (error) {
        notice(error.message, 'error');
      } finally {
        busy = false;
        node('jmSimulationSetup').disabled = false;
      }
    });
    node('jmSimulationDelete').addEventListener('click', async () => {
      if (!isAdministrator() || busy || !confirm('Delete the entire shared Simulation Judge DB? All simulated judges and experience will be discarded. Simulation workspaces must be closed.')) return;
      const confirmation = prompt('Type DELETE SIMULATION JUDGE DATABASE to continue.');
      if (confirmation !== 'DELETE SIMULATION JUDGE DATABASE') return;
      busy = true;
      node('jmSimulationDelete').disabled = true;
      try {
        await request('/api/judge-management-environment/simulation', {
          method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation })
        });
        notice('The shared Simulation Judge DB was deleted.', 'success');
        await load();
      } catch (error) {
        notice(error.message, 'error');
      } finally {
        busy = false;
        node('jmSimulationDelete').disabled = false;
      }
    });
    function renderServicePackets() {
      node('jmServicePacketsBody').innerHTML = servicePackets.map((record) => {
        const packet = record.packet;
        const historyCount = (packet.divisions || []).reduce((count, division) => count + (division.history || []).length, 0);
        const roles = Object.entries((packet.divisions || []).flatMap((division) =>
          Object.entries(division.seats || {}).flatMap(([role, judges]) => judges.map((judge) => `${role}: ${judge.associationId}`)))
          .reduce((counts, value) => { counts[value] = (counts[value] || 0) + 1; return counts; }, {}));
        const replacementReviews = record.replacementReviews || [];
        const replacementControls = replacementReviews.map((review) => {
          const locked = Boolean(record.importedAt);
          const reviewedAt = review.reviewedAt
            ? `Reviewed ${esc(review.reviewedAt)} with affected parties.`
            : 'Review this replacement with the affected parties before deciding.';
          return `<fieldset class="jm-replacement-review" data-jm-replacement="${esc(review.replacementId)}">
            <legend>Replacement review · Division ${esc(review.groupAnchor)} · ${esc(review.role)}</legend>
            <p>Incoming judge ${esc(review.incomingAssociationId)} replaced ${esc(review.outgoingAssociationId)}.
              PIN ${review.replacementPinVerified ? 'verified' : 'not verified'} · assignment revision ${esc(review.assignmentRevision || 'unavailable')}</p>
            <label>Incoming judge service credit
              <select data-jm-replacement-decision="${esc(review.replacementId)}" ${locked ? 'disabled' : ''}>
                <option value="">Select decision</option>
                <option value="APPROVED" ${review.decision === 'APPROVED' ? 'selected' : ''}>Approve — valid judge; allow credit</option>
                <option value="REJECTED" ${review.decision === 'REJECTED' ? 'selected' : ''}>Reject — do not award this replacement credit</option>
              </select>
            </label>
            <label class="jm-check"><input type="checkbox" data-jm-replacement-confirm="${esc(review.replacementId)}"
              ${review.reviewedWithAffectedParties ? 'checked' : ''} ${locked ? 'disabled' : ''}>
              I reviewed this replacement with the affected parties</label>
            <p>${reviewedAt}</p>
          </fieldset>`;
        }).join('');
        return `<article class="jm-card" data-jm-service-packet="${esc(record.submissionId)}">
          <h4>${esc(record.eventName)} — Ring ${esc(record.ringId)} — ${esc(record.phase)}</h4>
          <p>${esc(record.event?.date)} · ${esc(pretty(record.event?.scope))} · ${packet.divisions.length} division(s) · ${historyCount} history change(s)</p>
          <p>${esc(roles.map(([role, count]) => `${pretty(role)} (${count})`).join(', ') || 'No seated judges')}</p>
          ${replacementReviews.length
            ? `<section aria-label="Flagged replacement reviews">
              <h5>Coordinator replacement reconciliation</h5>
              <p>Decide whether each incoming judge is eligible for credit only after reviewing the replacement with the affected parties. This does not verify certification.</p>
              ${replacementControls}
              ${record.importedAt ? '' : `<button type="button" data-jm-replacement-reviews-save="${esc(record.submissionId)}">Save replacement decisions</button>`}
            </section>`
            : ''}
          <p>${record.importedAt
            ? `Imported ${esc(record.importedAt)}; experience remains subject to coordinator verification.`
            : `<button type="button" data-jm-service-packet-import="${esc(record.submissionId)}">Import as pending experience</button>`}</p>
        </article>`;
      }).join('') || '<p>No tablet service packets loaded.</p>';
    }
    async function loadServicePackets() {
      if (data?.judgeEnvironment === 'in-house') {
        servicePackets = [];
        renderServicePackets();
        node('jmServicePacketsNotice').textContent =
          'In-House practice service is not retained as Judge DB experience.';
        return;
      }
      node('jmServicePacketsReload').disabled = true;
      node('jmServicePacketsNotice').textContent = 'Loading received tablet service packets...';
      try {
        const result = await request('/api/judge-management/service-packets');
        servicePackets = Array.isArray(result.packets) ? result.packets : [];
        renderServicePackets();
        node('jmServicePacketsNotice').textContent = `${servicePackets.length} service packet(s) received.`;
      } catch (error) {
        node('jmServicePacketsNotice').textContent = error.message;
      } finally {
        node('jmServicePacketsReload').disabled = false;
      }
    }
    function begin(source, judge = null) {
      if (busy || !data) return;
      if (serviceOpen && !canLeave()) return;
      origin = source; editId = judge?.id || null;
      for (const field of fields) node(`jm-${field}`).value = judge?.[field] ?? (field === 'certification' ? 'UNKNOWN' : field === 'status' ? 'Active' : '');
      testRecords = (data.tests || []).filter((record) => record.judgeId === judge?.id).map((record) => ({
        targetLevel: record.targetLevel, writtenDate: record.writtenDate || '', writtenScore: record.writtenScore ?? '',
        practicalDate: record.practicalDate || '', practicalPassed: record.practicalPassed == null ? '' : record.practicalPassed === 1
      }));
      experienceRecords = (data.experience || []).filter((record) => record.judgeId === judge?.id).map((record) => ({
        eventName: record.eventName, eventDate: record.eventDate, location: record.location, role: record.role,
        eventScope: record.eventScope, logVerified: Boolean(record.logVerified), sourceId: record.sourceId
      }));
      renderRecordForms();
      baseline = JSON.stringify(formDraft()); editing = true; node('jmError').textContent = '';
      showPanel('jmAdd', judge ? 'Edit Judge' : 'Add Judge');
    }
    function canLeave() {
      if (busy) { notice('Wait for the current Judge Management operation to finish.', 'error'); return false; }
      if (dirty() && !confirm('Discard unsaved Judge Management changes?')) return false;
      editing = false;
      serviceOpen = false; node('jmServiceForm').hidden = true;
      if (data) { for (const field of fields) node(`jmAlias-${field}`).value = data.aliases[field].join(', '); }
      return true;
    }
    const isAdministrator = () => Boolean(root.BrowserSession?.hasRole?.('administrator'));
    const canManageJudges = () => isAdministrator() || Boolean(root.BrowserSession?.hasRole?.('judging-coordinator'));
    const isEventCoordinatorSetupOnly = () => Boolean(root.BrowserSession?.hasRole?.('event-coordinator')) &&
      !canManageJudges();
    function selectedEnvironment() {
      if (isEventCoordinatorSetupOnly()) return 'in-house';
      const current = new URL(root.location?.href || 'http://localhost/tournament-management/');
      return current.searchParams.get('judgeEnvironment') ||
        (current.searchParams.has('simulationWorkspaceId') ? 'simulation' : 'live');
    }
    function setEnvironmentInUrl(environment) {
      if (!root.location || !root.history) return;
      const current = new URL(root.location.href);
      current.searchParams.set('judgeEnvironment', environment);
      root.history.replaceState(null, '', `${current.pathname}${current.search}${current.hash}`);
    }
    function updateEnvironmentControls(status) {
      const administrator = isAdministrator(), manager = canManageJudges();
      const setupOnly = isEventCoordinatorSetupOnly();
      const environment = selectedEnvironment();
      environmentStatus = status;
      featureStatus = status.inHouseFeature || { enabled: true, approvalRequired: false, revision: 0 };
      node('jmEnvironmentControls').hidden = !manager && !setupOnly;
      node('jmEnvironment').hidden = setupOnly;
      node('jmEventCoordinatorEnvironment').hidden = !setupOnly;
      node('jmEnvironment').value = environment;
      node('jmSimulationDateLabel').hidden = !administrator || environment !== 'simulation' || status.simulationConfigured;
      node('jmSimulationJudgeCountLabel').hidden = !administrator || environment !== 'simulation' || status.simulationConfigured;
      node('jmSimulationSetup').hidden = !administrator || environment !== 'simulation' || status.simulationConfigured;
      node('jmSimulationDelete').hidden = !administrator || environment !== 'simulation' || !status.simulationConfigured;
      node('jmSimulationDelete').disabled = busy;
      node('jmInHouseFeatureControls').hidden = !administrator;
      updateInHouseFeatureStatus();
      node('jmInHouseFeatureToggle').textContent = featureStatus.enabled
        ? 'Disable In-House' : 'Enable In-House';
      node('jmInHouseFeatureToggle').disabled = busy;
      if (!node('jmSimulationDate').value) node('jmSimulationDate').value = new Date().toISOString().slice(0, 10);
      if (!node('jmSimulationJudgeCount').value) node('jmSimulationJudgeCount').value = '180';
    }
    async function write(url, method, body, message, form = false) {
      if (!data || busy) return;
      busy = true;
      render();
      try {
        const result = await request(url, { method, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, revision: data.revision }) });
        setData(result);
        if (form) { editing = false; showPanel(origin); }
        const successMessage = typeof message === 'function' ? message(result) : message;
        if (successMessage) notice(successMessage, 'success');
        else notice('');
        return true;
      } catch (error) {
        if (form) node('jmError').textContent = error.message;
        else notice(error.message, 'error');
      } finally { busy = false; render(); }
    }
    function updateRecordRows(event, collection, selector, fieldAttribute) {
      const target = event.target;
      const card = target.closest(selector);
      if (!card) return;
      const index = Number(card.getAttribute(selector === '[data-exp-record]' ? 'data-exp-record' : 'data-test-record'));
      const field = target.getAttribute(fieldAttribute);
      if (!Number.isInteger(index) || !field) return;
      const rows = collection === 'experience' ? experienceRecords : testRecords;
      rows[index][field] = field === 'logVerified' || field === 'practicalPassed'
        ? target.value === '' ? '' : target.value === 'true'
        : target.value;
    }
    node('jmSearch').addEventListener('input', render);
    for (const id of judgeFilterIds) node(id).addEventListener('change', render);
    node('jmClearFilters').addEventListener('click', () => {
      node('jmSearch').value = '';
      for (const id of judgeFilterIds) {
        node(id).value = '';
        const details = node(id).closest?.('details');
        if (details) details.open = false;
      }
      render();
    });
    for (const section of ['Testing', 'Eligibility', 'Experience']) {
      node(`jm${section}Search`).addEventListener('input', render);
      node(`jm${section}Clear`).addEventListener('click', () => {
        node(`jm${section}Search`).value = '';
        if (section === 'Eligibility') node('jmEligibilityReady').value = '';
        if (section === 'Experience') node('jmExperienceVerified').value = '';
        render();
      });
    }
    for (const id of ['jmEligibilityReady', 'jmExperienceVerified']) node(id).addEventListener('change', render);
    node('jmBody').addEventListener('click', (event) => {
      const target = event.target.closest('[data-jm-edit]');
      if (target) begin('judge-management', data.judges.find((j) => j.id === Number(target.getAttribute('data-jm-edit'))));
    });
    node('jmBody').addEventListener('change', (event) => {
      const id = Number(event.target.getAttribute('data-jm-select'));
      if (!data?.judges.some((j) => j.id === id)) return;
      if (event.target.checked) selected.add(id); else selected.delete(id);
      render();
    });
    node('jmSelectAll').addEventListener('change', () => {
      if (busy || !data) return;
      visibleJudges.forEach((judge) => {
        if (node('jmSelectAll').checked) selected.add(judge.id); else selected.delete(judge.id);
      });
      render();
    });
    node('jmDelete').addEventListener('click', () => {
      if (selected.size && confirm(`Permanently delete ${selected.size} selected judge(s)?`)) return write('/api/judge-management/delete', 'POST', { ids: [...selected] }, 'Selected judges deleted.');
    });
    node('jmResetDatabase').addEventListener('click', () => {
      if (!data || busy || typeof prompt !== 'function') return;
      const answer = prompt(`This clears every judge, testing record, and service-history record from:\n${data.databaseLabel || 'the active Judge Management database'}\n\nCSV import settings and the database structure will remain. Type CLEAR ALL JUDGES to continue.`);
      if (answer !== 'CLEAR ALL JUDGES') return;
      return write('/api/judge-management/reset', 'POST', { confirmation: answer },
        '');
    });
    node('jmEligibilityBody').addEventListener('change', (event) => {
      const id = Number(event.target.getAttribute('data-jm-grant-date'));
      if (data?.judges.some((judge) => judge.id === id)) grantDates.set(id, event.target.value);
    });
    node('jmEligibilityBody').addEventListener('click', (event) => {
      const target = event.target.closest('[data-jm-award]');
      if (!target || target.disabled || busy) return;
      const judgeId = Number(target.getAttribute('data-jm-award'));
      const grantDate = node('jmEligibilityBody').querySelector(`[data-jm-grant-date="${judgeId}"]`).value;
      if (grantDate && confirm(`Grant ${label(data.eligibility.find((item) => item.judgeId === judgeId)?.targetLevel)} certification effective ${grantDate}?`)) {
        return write(`/api/judge-management/${judgeId}/award`, 'POST', { grantedAt: grantDate }, 'Certification granted.');
      }
    });
    node('jmExperienceBody').addEventListener('change', async (event) => {
      const simulationTarget = event.target.closest('[data-jm-simulation-reset]');
      if (simulationTarget) {
        if (!data?.simulationMode || busy) return;
        const id = Number(simulationTarget.getAttribute('data-jm-simulation-reset'));
        const record = data.experience.find((item) => item.id === id);
        if (!record) { render(); return; }
        if (simulationTarget.checked) {
          const selectedEvent = simulationResetSelection.values().next().value?.eventId;
          if (selectedEvent && selectedEvent !== record.eventId) {
            notice('Select entries from one simulated event at a time.', 'error');
            render();
            return;
          }
          simulationResetSelection.set(id, {
            eventId: record.eventId, eventName: record.eventName, judgeId: record.judgeId
          });
        } else simulationResetSelection.delete(id);
        render();
        return;
      }
      const target = event.target.closest('[data-jm-credit-role]');
      if (!target || busy) return;
      const record = data.experience.find((item) => item.id === Number(target.getAttribute('data-jm-credit-role')));
      const role = target.value;
      if (!record || record.logVerified || record.source !== 'MANUAL' || !record.sourceId ||
          !creditRoleOptions(record.role).includes(role) || role === record.role) {
        render();
        return;
      }
      if (!canLeave()) { render(); return; }
      const judge = data.judges.find((item) => item.id === record.judgeId);
      if (!confirm(`Lower the credited role for ${judge?.firstName || ''} ${judge?.lastName || ''} from ${pretty(record.role)} to ${pretty(role)}?`)) {
        render();
        return;
      }
      await write(`/api/judge-management/experience/${record.id}`, 'PUT',
        { confirmedRoleAdjustment: true, record: { role } },
        'Credited role lowered; the record remains pending verification.');
    });
    node('jmExperienceResetSimulation').addEventListener('click', () => {
      if (!data?.simulationMode || busy || !simulationResetSelection.size) return;
      const selectedEntries = [...simulationResetSelection.values()];
      const eventId = selectedEntries[0].eventId;
      if (selectedEntries.some((entry) => entry.eventId !== eventId)) {
        notice('Select entries from one simulated event at a time.', 'error');
        return;
      }
      const judgeIds = [...new Set(selectedEntries.map((entry) => entry.judgeId))];
      const entryLabel = selectedEntries.length === 1 ? 'entry' : 'entries';
      const selectedJudges = data.judges.filter((judge) => judgeIds.includes(judge.id))
        .map((judge) => `${judge.associationId} (${judge.firstName} ${judge.lastName})`);
      if (!confirm(`Reset ${selectedEntries.length} simulated service ${entryLabel} for ${selectedJudges.join(', ')} from ${selectedEntries[0].eventName}? This deletes only selected entries in the isolated simulator.`)) return;
      if (!canLeave()) return;
      return write('/api/judge-management/experience/simulation-reset', 'DELETE',
        { confirmedReset: true, eventId, experienceIds: [...simulationResetSelection.keys()] },
        (result) => `Reset ${result.removed} simulated service ${result.removed === 1 ? 'entry' : 'entries'}. You can now repeat the test.`);
    });
    node('jmExperienceSimulationEvent').addEventListener('change', render);
    node('jmExperienceApproveSimulation').addEventListener('click', () => {
      if (!data?.simulationMode || busy) return;
      const eventId = node('jmExperienceSimulationEvent').value;
      const event = (data.experience || []).find((record) => record.eventId === eventId && record.source === 'SIMULATION');
      const pendingCount = (data.experience || []).filter((record) =>
        record.eventId === eventId && record.source === 'SIMULATION' && !record.logVerified && !record.rejectedAt).length;
      if (!eventId || !event || !pendingCount) return;
      if (!canLeave()) return;
      if (!confirm(`Approve ${pendingCount} pending simulated service ${pendingCount === 1 ? 'record' : 'records'} for ${event.eventName}? Reject any exceptions individually first.`)) return;
      return write('/api/judge-management/experience/verify-simulation', 'POST',
        { confirmedApproval: true, eventId },
        (result) => `Approved ${result.approved} simulated service ${result.approved === 1 ? 'record' : 'records'}.`);
    });
    node('jmExperienceBody').addEventListener('click', (event) => {
      if (busy) return;
      const rejectButton = event.target.closest('[data-jm-experience-reject]');
      if (rejectButton) {
        if (rejectButton.disabled) return;
        const record = data.experience.find((item) => item.id === Number(rejectButton.getAttribute('data-jm-experience-reject')));
        const judge = data.judges.find((item) => item.id === record?.judgeId);
        if (!record || record.logVerified || record.rejectedAt) return;
        if (typeof prompt !== 'function') {
          notice('A rejection reason is required, but a reason prompt is unavailable.', 'error');
          return;
        }
        const reason = prompt(`Why is this pending experience for ${judge?.firstName || ''} ${judge?.lastName || ''} being rejected?`);
        if (reason === null) return;
        if (typeof reason !== 'string' || !reason.trim()) {
          notice('Provide a rejection reason.', 'error');
          return;
        }
        if (confirm(`Reject this pending service entry for ${judge?.firstName || ''} ${judge?.lastName || ''}? The entry will remain in the audit history and cannot be verified.`)) {
          if (!canLeave()) return;
          return write(`/api/judge-management/experience/${record.id}/reject`, 'POST',
            { reason: reason.trim() }, 'Service entry rejected and excluded from experience credit.');
        }
        return;
      }
      const withdrawal = event.target.closest('[data-jm-service-delete]');
      if (withdrawal) {
        if (withdrawal.disabled) return;
        if (!canLeave()) return;
        const id = Number(withdrawal.getAttribute('data-jm-service-delete'));
        if (confirm('Withdraw this actual-service record? This removes its experience credit; other service records are retained.')) {
          return write(`/api/judge-management/experience/${id}`, 'DELETE', { confirmedWithdrawal: true }, 'Service withdrawn; progression recalculated.');
        }
        return;
      }
      const target = event.target.closest('[data-jm-verify]');
      if (!target || target.disabled) return;
      if (!canLeave()) return;
      const record = data.experience.find((item) => item.id === Number(target.getAttribute('data-jm-verify')));
      const judge = data.judges.find((item) => item.id === record?.judgeId);
      if (judge && confirm(record.logVerified
        ? `Return this experience for ${judge.firstName} ${judge.lastName} to pending verification?`
        : `Verify this experience for ${judge.firstName} ${judge.lastName}?`)) {
        return write('/api/judge-management/experience-verify', 'POST',
          { associationId: judge.associationId, ids: [record.id], verified: !record.logVerified }, 'Experience verification updated.');
      }
    });
    node('jmServicePacketsReload').addEventListener('click', () => loadServicePackets());
    node('jmServicePacketsBody').addEventListener('click', async (event) => {
      const saveReviewsButton = event.target.closest('[data-jm-replacement-reviews-save]');
      if (saveReviewsButton) {
        if (busy || !data) return;
        const record = servicePackets.find((item) =>
          item.submissionId === saveReviewsButton.getAttribute('data-jm-replacement-reviews-save'));
        if (!record) return;
        const card = saveReviewsButton.closest('[data-jm-service-packet]');
        const selections = [...card.querySelectorAll('[data-jm-replacement-decision]')];
        const reviews = selections.map((select) => {
          const replacementId = select.getAttribute('data-jm-replacement-decision');
          const confirmation = card.querySelector(`[data-jm-replacement-confirm="${replacementId}"]`);
          return {
            replacementId,
            decision: select.value,
            reviewedWithAffectedParties: Boolean(confirmation?.checked)
          };
        });
        if (reviews.some((review) => !review.decision || !review.reviewedWithAffectedParties)) {
          node('jmServicePacketsNotice').textContent =
            'Choose an outcome and confirm the discussion with affected parties for every flagged replacement.';
          node('jmServicePacketsNotice').setAttribute('data-state', 'error');
          return;
        }
        const saved = await write(
          `/api/judge-management/service-packets/${encodeURIComponent(record.submissionId)}/replacement-reviews`,
          'PUT',
          { eventName: record.eventName, reviews },
          'Replacement decisions saved. Service credit remains pending import and certification review is separate.'
        );
        if (saved) await loadServicePackets();
        return;
      }
      const button = event.target.closest('[data-jm-service-packet-import]');
      if (!button || busy || !data) return;
      const record = servicePackets.find((item) => item.submissionId === button.getAttribute('data-jm-service-packet-import'));
      if (!record) return;
      const replacements = record.replacementReviews || [];
      if (replacements.some((review) =>
        !['APPROVED', 'REJECTED'].includes(review.decision) || review.reviewedWithAffectedParties !== true || !review.reviewedAt)) {
        node('jmServicePacketsNotice').textContent =
          'Review every flagged replacement with the affected parties and save each decision before importing.';
        node('jmServicePacketsNotice').setAttribute('data-state', 'error');
        return;
      }
      if (!confirm(`Import actual service for Ring ${record.ringId}, ${record.phase} as pending, unverified experience?`)) return;
      const imported = await write(`/api/judge-management/service-packets/${encodeURIComponent(record.submissionId)}/import`,
        'POST', { eventName: record.eventName, confirmImport: true },
        (result) => `${result.added || 0} pending experience record(s) added; ${result.duplicates || 0} duplicate(s) skipped. ` +
          `${result.approvedReplacements || 0} replacement(s) approved, ${result.rejectedReplacements || 0} rejected. ` +
          'Certification verification remains a separate coordinator action.');
      if (imported) await loadServicePackets();
    });
    function openService(planned = null) {
      if (!data || !canLeave()) return;
      for (const field of serviceFields) node(`jmService-${field}`).value = '';
      node('jmService-associationId').hidden = false;
      node('jmService-associationId').disabled = false;
      node('jmService-associationId').required = true;
      node('jmServiceEvent').value = '';
      node('jmServiceEvent').disabled = Boolean(planned);
      for (const field of ['eventId', 'eventName', 'eventDate', 'eventScope']) node(`jmService-${field}`).disabled = Boolean(planned);
      node('jmService-location').readOnly = false;
      node('jmService-phase').hidden = false;
      node('jmService-phase').disabled = Boolean(planned);
      node('jmService-phase').required = true;
      node('jmService-eventDate').max = data.asOf || '';
      node('jmServiceCompleted').checked = false;
      node('jmServiceCompleted').required = true;
      node('jmServiceError').textContent = '';
      node('jmServiceTitle').textContent = 'Record Completed Service';
      node('jmServiceSave').textContent = 'Submit Pending Experience';
      node('jmServiceRoleLabel').textContent = 'Actual role';
      node('jmServiceContext').textContent = '';
      node('jmServiceContext').hidden = true;
      node('jmServiceForm').hidden = false; serviceOpen = true;
      serviceBaseline = JSON.stringify(serviceDraft());
      if (planned) {
        for (const field of serviceFields) node(`jmService-${field}`).value = planned[field] || '';
        node('jmServiceEvent').value = planned.eventId;
        node('jmServiceTitle').textContent = 'Review Planned Assignment - Confirm Actual Service';
        node('jmServiceContext').textContent = `${planned.context}. This is a saved plan, not proof of service. ` +
          'Confirm the actual judge (or replacement), phase and role; leave absent officials unrecorded. ' +
          'For SK/TK, use the shared SK/TK role. Ring context is not stored in the experience record.';
        node('jmServiceContext').hidden = false;
      }
    }
    async function beginService(planned, expectedRevision) {
      if (busy || !canLeave()) return false;
      if (!await load()) throw new Error('Unable to reload Judge Management. Retry before recording service.');
      if (data.revision !== expectedRevision) throw new Error('Judge data or service changed. Reload assignment service review before recording.');
      if (!data.judges.some((judge) => judge.associationId === planned.associationId)) throw new Error('Planned judge no longer exists in Judge Management.');
      openService(planned);
      showPanel('judge-experience');
      return true;
    }
    node('jmServiceAdd').addEventListener('click', () => openService());
    node('jmServiceCancel').addEventListener('click', canLeave);
    node('jmServiceEvent').addEventListener('change', () => {
      if (busy) return;
      const record = data?.experience.find((item) => item.eventId === node('jmServiceEvent').value);
      for (const field of ['eventId', 'eventName', 'eventDate', 'eventScope']) {
        node(`jmService-${field}`).value = record?.[field] || '';
        node(`jmService-${field}`).disabled = Boolean(record);
      }
      node('jmService-location').value = record?.location || '';
    });
    node('jmServiceForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!data || busy || !serviceOpen) return;
      const draft = serviceDraft();
      if (!draft.confirmedCompleted) { node('jmServiceError').textContent = 'Confirm actual completed service before submitting.'; return; }
      if (!confirm('Submit this actual completed service as pending experience?')) return;
      node('jmServiceError').textContent = '';
      const saved = await write('/api/judge-management/experience', 'POST',
        { associationId: draft.associationId, confirmedCompleted: true,
          records: [{ ...draft, source: 'MANUAL' }] },
        (result) => result.duplicates ? 'Service already recorded; no duplicate credit added.' : 'Actual service recorded as pending experience. Verify after review.');
      if (saved) { serviceOpen = false; node('jmServiceForm').hidden = true; }
    });
    node('jmExperienceRecords').addEventListener('input', (event) => updateRecordRows(event, 'experience', '[data-exp-record]', 'data-exp-field'));
    node('jmExperienceRecords').addEventListener('change', (event) => updateRecordRows(event, 'experience', '[data-exp-record]', 'data-exp-field'));
    node('jmTestRecords').addEventListener('input', (event) => updateRecordRows(event, 'tests', '[data-test-record]', 'data-test-field'));
    node('jmTestRecords').addEventListener('change', (event) => updateRecordRows(event, 'tests', '[data-test-record]', 'data-test-field'));
    for (const [id, collection, attribute] of [['jmExperienceRecords', 'experience', 'data-remove-exp'], ['jmTestRecords', 'tests', 'data-remove-test']]) {
      node(id).addEventListener('click', (event) => {
        const target = event.target.closest(`[${attribute}]`);
        if (!target) return;
        const rows = collection === 'experience' ? experienceRecords : testRecords;
        rows.splice(Number(target.getAttribute(attribute)), 1); renderRecordForms();
      });
    }
    node('jmExperienceRecordAdd').addEventListener('click', () => { experienceRecords.push({ eventName: '', eventDate: '', location: '', role: '', eventScope: '', logVerified: '' }); renderRecordForms(); });
    node('jmTestRecordAdd').addEventListener('click', () => { testRecords.push({ targetLevel: '', writtenDate: '', writtenScore: '', practicalDate: '', practicalPassed: '' }); renderRecordForms(); });
    node('jmForm').addEventListener('submit', (event) => {
      event.preventDefault();
      return write(editId ? `/api/judge-management/${editId}` : '/api/judge-management', editId ? 'PUT' : 'POST',
        { judge: draft(), tests: formDraft().tests.map((record) => ({ ...record,
          practicalPassed: record.practicalPassed === '' ? '' : record.practicalPassed })),
        experience: formDraft().experience }, 'Judge saved.', true);
    });
    node('jmSaveAliases').addEventListener('click', () => write('/api/judge-management-settings', 'PUT', { aliases: visibleAliases() }, 'CSV settings saved.'));
    node('jmCsv').addEventListener('change', () => notice(''));
    node('jmImportRun').addEventListener('click', async () => {
      if (!data || busy) return;
      const file = node('jmCsv').files[0];
      if (!file) { notice('Choose a CSV file before importing.', 'error'); return; }
      if (file.size > 2 * 1024 * 1024) { notice('The selected CSV exceeds the 2 MB limit.', 'error'); return; }
      if (!confirm('Import this file? Matching Association IDs will be updated with nonblank CSV values.')) return;
      let text;
      busy = true;
      try { text = await file.text(); } catch (error) { notice(`Unable to read CSV: ${error.message}`, 'error'); return; }
      finally { busy = false; }
      const imported = await write('/api/judge-management-import', 'POST', { csv: text }, '');
      if (imported) {
        node('jmCsv').value = '';
        showPanel('jmJudges', 'Judges');
      }
      return imported;
    });
    return { load, begin, beginService, canLeave, dirty, busy: () => busy, leave: () => { ++token; }, cancel: () => { if (canLeave()) showPanel(origin); } };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { create };
  else root.JudgeManagementWorkspace = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
