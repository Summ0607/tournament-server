(function (root) {
  function create({ document, request, selectedEvent, confirm, canApprove = () => false }) {
    const node = (id) => document.getElementById(id);
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
    const roles = ['center', 'corner', 'sktk'];
    const labels = { center: 'Center', corner: 'Corner', sktk: 'SK/TK' };
    const certificationPriority = { SK_TK: 3, CORNER: 2, REGIONAL: 1, INTERNATIONAL: 0 };
    const highestRole = { SK_TK: 'sktk', CORNER: 'corner', REGIONAL: 'center', INTERNATIONAL: 'center' };
    let data = null, eventName = '', phase = 'P1', baseline = '', busy = false, token = 0;
    let availabilityAnchor = '', availabilityClick = null, visibleAvailabilityIds = [];
    let dragSource = null, dragElement = null, dragOverElement = null;
    const dirty = () => Boolean(data && (
      JSON.stringify(data.phases) !== baseline || Boolean(node('jaReplacementPin')?.value)
    ));
    const current = () => data && eventName === selectedEvent();
    const approvalRequired = () => data?.approvalRequired !== false;
    const approved = () => approvalRequired() && data?.approvalStatus === 'approved' && !data.approvalStale;
    const editable = () => Boolean(current() && !busy && !data.configurationLocked &&
      (!approved() || canApprove()));
    const approvalTime = (value) => value ? new Date(value).toLocaleString() : '';
    const notice = (message, error = false) => {
      node('jaNotice').textContent = message; node('jaNotice').setAttribute('data-state', error ? 'error' : 'info');
    };
    function canLeave() {
      if (busy) { notice('Wait for the current assignment operation to finish.', true); return false; }
      if (!dirty()) return true;
      if (!confirm('Discard unsaved judge assignments?')) return false;
      node('jaReplacementPin').value = '';
      data = null; eventName = ''; token++;
      return true;
    }
    const competitionDiscipline = (judge) => {
      if (!judge.sources.includes('competitor')) return '';
      if (judge.individualCompetitionOptIn === 0 || judge.individualCompetitionOptIn === false ||
          judge.individualCompetitionOptIn === '0') return '';
      const rank = String(judge.rank || '').trim().toUpperCase();
      if (/^D[1-8]$/.test(rank)) return 'black-belt';
      if (/^(?:G(?:10|[1-9])|CDB)$/.test(rank)) return 'gup';
      return '';
    };
    const competingInPhase = (judge, draft) => competitionDiscipline(judge) === draft.discipline;
    const eligible = (judge, role, draft) => {
      const rank = /^D([1-8])$/.exec(String(judge.rank || '').trim().toUpperCase());
      const minimumDan = role === 'corner' && draft.discipline === 'black-belt' &&
        judge.p1SamDanCompetitor === false ? 2 : 3;
      const rankAllowed = phase !== 'P1' || !['center', 'corner'].includes(role) ||
        Boolean(rank && Number(rank[1]) >= minimumDan);
      return rankAllowed && judge.roles[role] && !competingInPhase(judge, draft);
    };
    const findAssignmentPosition = (id, draft) => {
      for (const ring of draft.rings) {
        for (const role of roles) {
          const index = draft.assignments[ring]?.[role]?.indexOf(id) ?? -1;
          if (index >= 0) return { id, ring, role, index };
        }
      }
      return null;
    };
    const assignmentIsValid = (id, role, draft, judges) => {
      const judge = judges.get(id);
      return Boolean(judge && draft.available.includes(id) && !draft.arbitrators.includes(id) &&
        eligible(judge, role, draft));
    };
    function clearDrag() {
      dragElement?.removeAttribute('aria-grabbed');
      dragOverElement?.classList?.remove('ja-drop-target');
      dragSource = null;
      dragElement = null;
      dragOverElement = null;
      node('jaDragHint').textContent = '';
      node('jaDragHint').hidden = true;
    }
    const resolveDragTarget = (element, draft, source = null) => {
      const assignment = element?.closest?.('[data-ja-assignment]');
      if (assignment) {
        return {
          kind: 'assignment',
          id: assignment.getAttribute('data-ja-assignment'),
          position: {
            id: assignment.getAttribute('data-ja-assignment'),
            ring: assignment.getAttribute('data-ring'),
            role: assignment.getAttribute('data-role'),
            index: Number(assignment.getAttribute('data-index'))
          },
          element: assignment
        };
      }
      const roleTarget = element?.closest?.('[data-ja-role-target]');
      if (roleTarget) {
        const ring = roleTarget.getAttribute('data-ring'), role = roleTarget.getAttribute('data-role');
        return { kind: 'role', position: { ring, role, index: draft.assignments[ring]?.[role]?.length || 0 }, element: roleTarget };
      }
      const candidate = element?.closest?.('[data-ja-candidate]');
      if (candidate) {
        const availablePool = candidate.closest?.('[data-ja-available-pool]');
        if (source?.position && availablePool) return { kind: 'pool', element: availablePool };
        const id = candidate.getAttribute('data-ja-candidate'), position = findAssignmentPosition(id, draft);
        return { kind: position ? 'assignment' : 'pool', id, position, element: candidate };
      }
      const pool = element?.closest?.('[data-ja-available-pool]');
      return pool ? { kind: 'pool', element: pool } : null;
    };
    const canDropOn = (source, target, draft, judges) => {
      if (!source || !target || source.id && source.id === target.id) return false;
      if (!source.position && (!draft.available.includes(source.id) || draft.arbitrators.includes(source.id))) return false;
      if (target.kind === 'pool') {
        return Boolean(source.position &&
          (!target.id || draft.available.includes(target.id) && !draft.arbitrators.includes(target.id)));
      }
      if (target.kind === 'role') {
        const destination = target.position, sourceJudge = judges.get(source.id);
        const assignment = draft.assignments[destination.ring] || { center: [], corner: [], sktk: [] };
        const limit = { center: 1, corner: 4, sktk: 2 }[destination.role];
        return Boolean(!source.position && draft.rings.includes(destination.ring) && limit &&
          assignment[destination.role].length < limit &&
          assignmentIsValid(source.id, destination.role, draft, judges) && sourceJudge);
      }
      if (target.kind !== 'assignment' || !source.position) return false;
      const destination = target.position;
      const sourceJudge = judges.get(source.id);
      if (!sourceJudge || !eligible(sourceJudge, destination.role, draft)) return false;
      const targetJudge = judges.get(target.id);
      if (!targetJudge || !draft.available.includes(target.id) || draft.arbitrators.includes(target.id)) return false;
      return assignmentIsValid(source.id, source.position.role, draft, judges) &&
        assignmentIsValid(target.id, destination.role, draft, judges) &&
        eligible(targetJudge, source.position.role, draft);
    };
    function moveAssignment(source, target, draft) {
      const removeFromPosition = (position) => {
        const values = draft.assignments[position.ring][position.role];
        values.splice(position.index, 1);
      };
      const insertAtPosition = (position, id) => {
        draft.assignments[position.ring][position.role].splice(position.index, 0, id);
      };
      if (target.kind === 'pool') {
        removeFromPosition(source.position);
        return;
      }
      if (target.kind === 'role') {
        draft.assignments[target.position.ring] ||= { center: [], corner: [], sktk: [] };
        insertAtPosition(target.position, source.id);
        return;
      }
      if (source.position && target.position) {
        const from = source.position, to = target.position;
        const fromValues = draft.assignments[from.ring][from.role];
        const toValues = draft.assignments[to.ring][to.role];
        fromValues[from.index] = target.id;
        toValues[to.index] = source.id;
      }
    }
    function render() {
      clearDrag();
      const availabilityScroll = node('jaAvailabilityList')?.scrollTop || 0;
      const arbitratorsOpen = Boolean(node('jaArbitrators')?.open);
      const arbitratorsScroll = node('jaArbitratorList')?.scrollTop || 0;
      const focused = document.activeElement?.id;
      const mayApprove = Boolean(canApprove());
      const pendingApproval = approvalRequired() && data?.approvalStatus !== 'approved';
      const canApproveSaved = mayApprove && pendingApproval && Boolean(data?.revision);
      node('jaSave').disabled = busy || !current() || !(dirty() || canApproveSaved) || data.configurationLocked ||
        approved() && !mayApprove;
      node('jaSave').setAttribute('data-unsaved', String(Boolean(current() && dirty())));
      node('jaSave').textContent = !approvalRequired() ? 'Save assignments'
        : approved() ? 'Save approved changes'
          : mayApprove ? data?.revision && !dirty() ? 'Approve assignments' : 'Save & approve'
            : data?.revision ? 'Update proposal' : 'Submit for approval';
      node('jaSaveState').textContent = !current() ? '' : busy ? 'Working...' : dirty()
        ? 'Unsaved changes' : data.revision ? 'Saved' : 'No saved assignments';
      node('jaApprovalState').textContent = !current() || !approvalRequired() ? '' : approved()
        ? `Approved by ${data.approvedBy || 'Judging Coordinator'}${approvalTime(data.approvedAt) ? ` on ${approvalTime(data.approvedAt)}` : ''}.`
        : data.approvalStale ? 'Approval is no longer current because judge or event data changed.'
          : data.approvalStatus === 'pending'
            ? `Pending approval${data.submittedBy ? ` — submitted by ${data.submittedBy}` : ''}${approvalTime(data.submittedAt) ? ` on ${approvalTime(data.submittedAt)}` : ''}.`
            : 'Not submitted for approval.';
      node('jaAuto').disabled = !editable();
      node('jaAuto').setAttribute('data-action', 'primary');
      node('jaReload').disabled = busy || !current();
      node('jaPhase').disabled = busy || !current();
      node('jaDiscipline').disabled = !editable();
      node('jaPhase').value = phase;
      node('jaReplacementPin').disabled = !editable();
      node('jaReplacementPinState').textContent = !current() ? '' : data.replacementPinConfigured
        ? 'Configured; blank keeps the current PIN.'
        : 'Not configured.';
      if (!current()) {
        visibleAvailabilityIds = [];
        node('jaDiscipline').value = 'black-belt';
        node('jaSearch').disabled = true;
        node('jaClearSearch').disabled = true;
        node('jaBuildHint').textContent = '';
        node('jaCandidateCount').textContent = '';
        node('jaStaffingStatus').textContent = '';
        node('jaApprovalState').textContent = '';
        node('jaAvailabilityPanel').innerHTML = '<p class="ja-empty">No judge list is loaded.</p>';
        node('jaArbitratorPlanning').innerHTML = '<p class="ja-empty">No judge list is loaded.</p>';
        node('jaRingPlanning').innerHTML = '<p class="ja-empty">No tournament rings are loaded.</p>';
        return;
      }
      const draft = data.phases[phase], byId = new Map(data.judges.map((judge) => [judge.id, judge]));
      const p1Roles = new Map();
      for (const assignment of Object.values(data.phases.P1.assignments || {})) {
        for (const role of roles) {
          for (const id of assignment[role] || []) {
            if (!p1Roles.has(id)) p1Roles.set(id, new Set());
            p1Roles.get(id).add(role);
          }
        }
      }
      const opportunity = (judge) => {
        if (phase !== 'P2') return 0;
        const previousRoles = p1Roles.get(judge.id) || new Set();
        return !previousRoles.size ? 2 : highestRole[judge.certification] &&
          previousRoles.has(highestRole[judge.certification]) ? 0 : 1;
      };
      const comparePriority = (a, b) => {
        const order = opportunity(b) - opportunity(a) ||
          (certificationPriority[b.certification] || 0) - (certificationPriority[a.certification] || 0);
        if (order) return order;
        const aReview = a.reviewPriorities?.[phase], bReview = b.reviewPriorities?.[phase];
        if (aReview !== null && aReview !== undefined || bReview !== null && bReview !== undefined) {
          if (aReview === null || aReview === undefined) return 1;
          if (bReview === null || bReview === undefined) return -1;
          if (aReview !== bReview) return aReview - bReview;
        }
        return (b.priority ?? 6) - (a.priority ?? 6) || a.name.localeCompare(b.name);
      };
      const used = new Set([...draft.arbitrators, ...Object.values(draft.assignments).flatMap((ring) =>
        roles.flatMap((role) => ring[role]))]);
      node('jaDiscipline').value = draft.discipline;
      node('jaSearch').disabled = busy;
      node('jaClearSearch').disabled = busy;
      const query = (node('jaSearch').value || '').trim().toLowerCase();
      const rankLabel = (code) => (data.judgeRanks || []).find((rank) => rank.code === code)?.label || code || 'Unspecified';
      const visible = data.judges.filter((judge) =>
        `${judge.name} ${judge.associationId} ${judge.rank} ${rankLabel(judge.rank)} ${judge.certification}`.toLowerCase().includes(query))
        .sort(comparePriority);
      visibleAvailabilityIds = visible.map((judge) => judge.id);
      node('jaCandidateCount').textContent = `${visible.length} of ${data.judges.length} judges shown; ${draft.available.length} marked available for ${phase}`;
      const locked = !editable();
      const disabled = locked ? 'disabled' : '';
      node('jaAuto').disabled = locked || !draft.rings.length || !draft.available.length;
      node('jaBuildHint').textContent = !draft.rings.length ? 'Select at least one ring to build assignments.'
        : !draft.available.length ? `Mark at least one judge available for ${phase} to build assignments.`
          : phase === 'P1' && draft.discipline === 'black-belt'
            ? 'Auto-assignment staffs as many rings as possible with one qualified SK/TK, then adds a second where available.'
          : phase === 'P2' ? 'P2 auto-assignment prioritizes judges not used at their highest role in P1, then favors lower certifications.' : '';
      const person = (id) => byId.has(id) ? `${byId.get(id).name} (${byId.get(id).associationId})` : `Missing member: ${id}`;
      const assignedPerson = (id) => {
        const judge = byId.get(id);
        if (!judge) return `<span>Missing member: ${esc(id)}</span>`;
        return `<span>${esc(judge.name)} (${esc(judge.associationId)})</span><span class="ja-rank">${esc(rankLabel(judge.rank))}</span>`;
      };
      const gup = draft.discipline === 'gup';
      const minCorner = gup ? 2 : 4;
      const operating = draft.rings.filter((ring) => {
        const assigned = draft.assignments[ring];
        const validStaffing = gup
          ? assigned?.center.length === 1 && [2, 4].includes(assigned.corner.length) && [1, 2].includes(assigned.sktk.length)
          : assigned?.center.length === 1 && assigned.corner.length === minCorner && assigned.sktk.length >= 1;
        return validStaffing &&
          roles.every((role) => assigned[role].every((id) => draft.available.includes(id) && byId.has(id) && eligible(byId.get(id), role, draft)));
      }).length;
      const preferredStaffing = draft.rings.filter((ring) => {
        const assigned = draft.assignments[ring];
        return assigned?.center.length === 1 && (gup ? [2, 4].includes(assigned.corner.length) : assigned.corner.length === 4) &&
          assigned.sktk.length >= 2 &&
          roles.every((role) => assigned[role].every((id) => draft.available.includes(id) && byId.has(id) && eligible(byId.get(id), role, draft)));
      }).length;
      node('jaAvailabilityPanel').innerHTML = `${draft.available.filter((id) => !byId.has(id)).map((id) =>
        `<label><input type="checkbox" checked data-ja-available="${esc(id)}" ${disabled}> Missing candidate ${esc(id)}; uncheck to remove stale availability.</label>`).join('')}
      <div class="ja-availability-actions">
        <button type="button" data-ja-mark-visible ${disabled}>Mark all shown available</button>
        <button type="button" data-ja-clear-visible ${disabled}>Clear shown availability</button>
        <span>Bulk actions apply to the filtered list. Drag a judge to a ring role to assign them, or drag an assigned judge here to return them.</span>
      </div>
      <div id="jaAvailabilityList" class="table-wrap" data-ja-available-pool><table class="ja-roster-table" aria-label="Available judges for ${phase}"><thead><tr><th>Available</th><th>Judge</th></tr></thead><tbody>${visible.map((judge, index) => {
          const phaseConflict = competingInPhase(judge, draft), checked = draft.available.includes(judge.id);
          const unavailable = phaseConflict && !checked;
          const competingPhase = competitionDiscipline(judge) === 'black-belt' ? 'Black Belt' : 'Gup';
        const canDrag = checked && !draft.arbitrators.includes(judge.id) && !locked;
        const dragTitle = used.has(judge.id) ? 'Drag to another assigned judge to swap positions.'
          : 'Drag to a ring role with space to assign this judge.';
        return `<tr data-ja-candidate="${esc(judge.id)}" draggable="${canDrag}"${canDrag ? ` title="${dragTitle}"` : ''}><td><input id="jaAvailable-${index}" aria-label="Confirm ${esc(judge.name)} (${esc(judge.associationId)})" type="checkbox" data-ja-available="${esc(judge.id)}" ${checked ? 'checked' : ''} ${disabled || unavailable ? 'disabled' : ''}></td>
          <td>${esc(judge.name)} <span class="ja-rank">${esc(rankLabel(judge.rank))}</span>${judge.reviewPriorities?.[phase] ? `<br><span class="ja-rank">Coordinator priority ${esc(judge.reviewPriorities[phase])}</span>` : ''}${judge.coordinatorNotes ? `<br><span class="ja-rank">${esc(judge.coordinatorNotes)}</span>` : ''}${phaseConflict ? `<br><span class="ja-unavailable">Unavailable: competes in ${competingPhase}</span>` : ''}</td></tr>`;
        }).join('') || '<tr><td colspan="2">No matching judges. Clear the filter to see the full list.</td></tr>'}</tbody></table></div>`;
      node('jaStaffingStatus').textContent = draft.rings.length
          ? `${operating}/${draft.rings.length} rings meet minimum staffing; ${preferredStaffing}/${draft.rings.length} meet the 2 SK/TK target.${data.configurationLocked ? ' Locked after operational use.' : ''}`
        : 'No rings selected.';
      const ringChecks = [...new Set([...data.rings, ...draft.rings])].map((ring, index) =>
        `<label><input id="jaRing-${index}" type="checkbox" data-ja-ring="${esc(ring)}" ${draft.rings.includes(ring) ? 'checked' : ''} ${disabled}> ${esc(ring)}</label>`).join('');
      const ringCards = draft.rings.map((ringId) => {
        const ring = draft.assignments[ringId] || { center: [], corner: [], sktk: [] };
        const minimums = { center: 1, corner: gup ? '2 or 4' : 4, sktk: 1 };
        const limits = { center: 1, corner: 4, sktk: 2 };
        return `<article class="ja-card"><h3>Ring ${esc(ringId)}</h3>${roles.map((role) =>
          `<fieldset class="ja-role"><legend>${role === 'corner' ? 'Corners' : labels[role]} ${role === 'sktk'
            ? `${ring[role].length} (minimum ${minimums[role]}; target 2)` : `${ring[role].length}/${minimums[role]}`}</legend>
            ${ring[role].map((id, index) => {
              const valid = assignmentIsValid(id, role, draft, byId);
              const canDrag = !locked;
              return `<p class="ja-assigned-official ja-assignment-person" data-ja-assignment="${esc(id)}" data-ring="${esc(ringId)}" data-role="${role}" data-index="${index}" draggable="${canDrag}"${canDrag ? ' title="Drag to another assigned judge to swap positions, or to the available list to unassign."' : ''}>
                ${assignedPerson(id)}${valid ? '' : ' <strong>Invalid</strong>'}</p>`;
            }).join('')}
            ${ring[role].length < limits[role] ? `<p class="ja-drop-zone" data-ja-role-target data-ring="${esc(ringId)}" data-role="${role}">Drop an available judge here to add to ${labels[role]}.</p>` : ''}
          </fieldset>`).join('')}</article>`;
      }).join('');
      node('jaArbitratorPlanning').innerHTML = `<section class="ja-arbitrator-section"><h4>Arbitrator reserves (${draft.arbitrators.length})</h4>
        <div class="ja-arbitrator-reserves">${draft.arbitrators.map((id) =>
          `<p class="ja-arbitrator-reserve">${esc(person(id))} <button type="button" data-ja-unarb="${esc(id)}" aria-label="Remove ${esc(person(id))} from arbitrator reserves" ${disabled}>Remove</button></p>`).join('')}</div>
        <details id="jaArbitrators"${arbitratorsOpen ? ' open' : ''}><summary>Add or remove arbitrator reservations</summary>
        <p>Select multiple qualified, confirmed-available officials below. Reservations apply only to ${esc(phase)} and exclude ring positions.</p>
        <div id="jaArbitratorList" class="table-wrap">${visible.filter((judge) => draft.arbitrators.includes(judge.id) ||
          draft.available.includes(judge.id) && !used.has(judge.id) && eligible(judge, 'arbitrator', draft)).map((judge, index) =>
          `<label><input id="jaArbitrator-${index}" type="checkbox" data-ja-arbitrator="${esc(judge.id)}" ${draft.arbitrators.includes(judge.id) ? 'checked' : ''} ${disabled}> ${esc(judge.name)} (${esc(judge.associationId)}; ${esc(judge.certification)})</label>`).join('') ||
          '<p>No eligible available officials. Confirm availability or remove ring assignments to reserve someone.</p>'}</div></details></section>`;
      node('jaRingPlanning').innerHTML = `<div class="ja-ring-selection">
        <h4>Select tournament rings</h4>
        <button type="button" data-ja-all-rings ${disabled}>Select all rings</button>
        <button type="button" data-ja-clear-rings ${disabled}>Clear rings</button>
        <div class="ja-ring-list">${ringChecks || '<span class="ja-empty">No rings available for this tournament.</span>'}</div>
      </div>
      ${draft.rings.length ? `<div class="ja-grid">${ringCards}</div>` :
        '<p class="ja-empty">Select rings above to assign judges.</p>'}`;
      if (node('jaAvailabilityList')) node('jaAvailabilityList').scrollTop = availabilityScroll;
      if (node('jaArbitratorList')) node('jaArbitratorList').scrollTop = arbitratorsScroll;
      if (focused?.startsWith('ja')) node(focused)?.focus?.({ preventScroll: true });
    }
    async function load() {
      const target = selectedEvent(), run = ++token;
      availabilityAnchor = '';
      availabilityClick = null;
      if (target !== eventName) node('jaSearch').value = '';
      node('jaReplacementPin').value = '';
      data = null; eventName = ''; render();
      if (!target) {
        notice('Choose a tournament in the “Tournament for this page” selector above to load its judges and rings.');
        return;
      }
      notice('Loading judge profiles and event candidates...');
      try {
        const result = await request(`/api/judge-assignments?eventName=${encodeURIComponent(target)}`);
        if (run !== token || selectedEvent() !== target) return;
        data = result; eventName = target; baseline = JSON.stringify(data.phases);
        notice(''); render();
      } catch (error) { if (run === token) notice(error.message, true); }
    }
    node('jaContent').addEventListener('dragstart', (event) => {
      if (!editable()) return;
      const draft = data.phases[phase], source = resolveDragTarget(event.target, draft);
      if (!source) return;
      if (!source.position && (!draft.available.includes(source.id) || draft.arbitrators.includes(source.id))) {
        event.preventDefault();
        return;
      }
      dragSource = source;
      dragElement = source.element;
      dragElement.setAttribute('aria-grabbed', 'true');
      const hint = node('jaDragHint');
      hint.textContent = 'Drop on another assigned judge to swap positions, on a ring role with space to assign, or on the available list to unassign.';
      hint.hidden = false;
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', source.id);
      }
    });
    node('jaContent').addEventListener('dragover', (event) => {
      if (!current() || !dragSource) return;
      const draft = data.phases[phase], target = resolveDragTarget(event.target, draft, dragSource);
      if (!canDropOn(dragSource, target, draft, new Map(data.judges.map((judge) => [judge.id, judge])))) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      if (dragOverElement !== target.element) {
        dragOverElement?.classList?.remove('ja-drop-target');
        dragOverElement = target.element;
        dragOverElement.classList?.add('ja-drop-target');
      }
    });
    node('jaContent').addEventListener('dragleave', (event) => {
      if (!current() || !dragSource) return;
      const target = resolveDragTarget(event.target, data?.phases[phase], dragSource);
      if (target?.element !== dragOverElement || target.element.contains?.(event.relatedTarget)) return;
      dragOverElement.classList?.remove('ja-drop-target');
      dragOverElement = null;
    });
    node('jaContent').addEventListener('drop', (event) => {
      if (!editable() || !dragSource) return;
      const draft = data.phases[phase], target = resolveDragTarget(event.target, draft, dragSource);
      if (!canDropOn(dragSource, target, draft, new Map(data.judges.map((judge) => [judge.id, judge])))) return;
      event.preventDefault();
      moveAssignment(dragSource, target, draft);
      notice('Unsaved phase changes.');
      clearDrag();
      render();
    });
    node('jaContent').addEventListener('dragend', clearDrag);
    node('jaPhase').addEventListener('change', () => {
      phase = node('jaPhase').value === 'P2' ? 'P2' : 'P1';
      node('jaPhase').value = phase;
      availabilityAnchor = '';
      availabilityClick = null;
      render();
    });
    node('jaDiscipline').addEventListener('change', () => {
      if (!editable()) return;
      const draft = data.phases[phase], nextDiscipline = node('jaDiscipline').value;
      if (draft.discipline === nextDiscipline) return;
      if (!confirm(`Change ${phase} to ${nextDiscipline === 'black-belt' ? 'Black Belt' : 'Gup'}? Existing ring assignments and arbitrator reservations will be cleared, as will availability for competitors in that discipline.`)) {
        render();
        return;
      }
      draft.discipline = nextDiscipline;
      draft.assignments = {};
      draft.arbitrators = [];
      draft.available = draft.available.filter((id) => {
        const judge = data.judges.find((item) => item.id === id);
        return judge && competitionDiscipline(judge) !== nextDiscipline;
      });
      notice(`Updated the ${phase} discipline. Review judge availability and rebuild assignments.`);
      render();
    });
    node('jaReplacementPin').addEventListener('input', render);
    node('jaSearch').addEventListener('input', render);
    node('jaClearSearch').addEventListener('click', () => { node('jaSearch').value = ''; render(); });
    node('jaReload').addEventListener('click', () => { if (canLeave()) return load(); });
    function confirmPotentialSelection(judges) {
      const potential = judges.filter((judge) => judge.potential);
      if (!potential.length) return true;
      if (potential.length === 1) return confirm(`Confirm ${potential[0].name} has agreed to serve in ${phase}?`);
      return confirm(`Confirm all ${potential.length} selected potential judges have agreed to serve in ${phase}?`);
    }
    function updateAvailability(draft, judges, checked) {
      if (checked) {
        const additions = judges.filter((judge) => !competingInPhase(judge, draft) && !draft.available.includes(judge.id));
        if (!confirmPotentialSelection(additions)) return false;
        for (const judge of additions) draft.available.push(judge.id);
      } else {
        const ids = new Set(judges.map((judge) => judge.id));
        draft.available = draft.available.filter((id) => !ids.has(id));
        draft.arbitrators = draft.arbitrators.filter((id) => !ids.has(id));
        for (const ring of Object.values(draft.assignments)) {
          for (const role of roles) ring[role] = ring[role].filter((id) => !ids.has(id));
        }
      }
      return true;
    }
    node('jaContent').addEventListener('change', (event) => {
      if (!editable()) return;
      const target = event.target, draft = data.phases[phase], get = (name) => target.getAttribute(name);
      if (get('data-ja-ring')) {
        const ring = get('data-ja-ring');
        if (target.checked) draft.rings.push(ring);
        else { draft.rings = draft.rings.filter((id) => id !== ring); delete draft.assignments[ring]; }
      } else if (get('data-ja-available')) {
        const id = get('data-ja-available');
        const click = availabilityClick?.id === id ? availabilityClick : null;
        availabilityClick = null;
        const anchorIndex = visibleAvailabilityIds.indexOf(availabilityAnchor);
        const clickedIndex = visibleAvailabilityIds.indexOf(id);
        const selectedIds = click?.shiftKey && anchorIndex >= 0 && clickedIndex >= 0
          ? visibleAvailabilityIds.slice(Math.min(anchorIndex, clickedIndex), Math.max(anchorIndex, clickedIndex) + 1)
          : [id];
        const judges = selectedIds.map((selectedId) => data.judges.find((item) => item.id === selectedId)).filter(Boolean);
        if (!updateAvailability(draft, judges, Boolean(target.checked))) { render(); return; }
        availabilityAnchor = id;
      } else if (get('data-ja-arbitrator')) {
        const id = get('data-ja-arbitrator');
        if (target.checked) {
          if (!draft.arbitrators.includes(id)) draft.arbitrators.push(id);
        }
        else draft.arbitrators = draft.arbitrators.filter((item) => item !== id);
      }
      notice('Unsaved phase changes. Removing availability also removes that official from this phase assignments.'); render();
    });
    node('jaContent').addEventListener('click', (event) => {
      if (!editable()) return;
      const target = event.target, draft = data.phases[phase];
      const availabilityId = target.getAttribute?.('data-ja-available');
      if (availabilityId) {
        availabilityClick = { id: availabilityId, shiftKey: Boolean(event.shiftKey) };
        return;
      }
      if (target.hasAttribute?.('data-ja-mark-visible')) {
        availabilityClick = null;
        const judges = visibleAvailabilityIds.map((id) => data.judges.find((judge) => judge.id === id)).filter(Boolean);
        if (!updateAvailability(draft, judges, true)) return;
        notice(`Marked ${draft.available.length} judges available for ${phase}. Unsaved phase changes.`);
        render();
        return;
      }
      if (target.hasAttribute?.('data-ja-clear-visible')) {
        availabilityClick = null;
        const ids = new Set(visibleAvailabilityIds);
        const count = draft.available.filter((id) => ids.has(id)).length;
        if (!count || !confirm(`Clear availability for ${count} shown judges in ${phase}? This also removes their assignments and arbitrator reservations.`)) return;
        const judges = visibleAvailabilityIds.map((id) => data.judges.find((judge) => judge.id === id)).filter(Boolean);
        updateAvailability(draft, judges, false);
        notice(`Cleared availability for ${count} shown judges in ${phase}. Unsaved phase changes.`);
        render();
        return;
      }
      if (target.hasAttribute?.('data-ja-all-rings')) {
        draft.rings = [...data.rings];
        for (const ring of Object.keys(draft.assignments)) if (!draft.rings.includes(ring)) delete draft.assignments[ring];
        notice('Unsaved ring selection.'); render(); return;
      }
      if (target.hasAttribute?.('data-ja-clear-rings')) {
        if (!confirm('Clear selected rings and their assignments for this phase?')) return;
        draft.rings = []; draft.assignments = {}; notice('Unsaved ring selection.'); render(); return;
      }
      const arb = target.getAttribute('data-ja-unarb');
      if (arb) draft.arbitrators = draft.arbitrators.filter((item) => item !== arb);
      else return;
      notice('Unsaved phase changes.'); render();
    });
    async function write(auto) {
      if (!editable()) return;
      if (auto && !confirm(`Replace ring assignments for ${phase}? Availability and arbitrators will be preserved.`)) return;
      busy = true; render();
      try {
        const replacementPin = node('jaReplacementPin').value;
        const approvalAction = approvalRequired() ? canApprove() ? 'approve' : 'submit' : undefined;
        const result = await request(`/api/judge-assignments${auto ? '/auto' : ''}?eventName=${encodeURIComponent(eventName)}`,
          { method: auto ? 'POST' : 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ revision: data.revision, sourceRevision: data.sourceRevision,
              ...(auto ? { phaseName: phase, phase: data.phases[phase] } : {
                phases: data.phases,
                ...(approvalAction ? { approvalAction } : {}),
                ...(replacementPin ? { replacementPin } : {})
              }) }) });
        if (auto) {
          data.phases[phase].assignments = result.assignments;
          notice(`Built assignments for ${result.operatingRings} of ${data.phases[phase].rings.length} rings. Review the ring assignments, then save.`);
        } else {
          data = result; baseline = JSON.stringify(data.phases);
          node('jaReplacementPin').value = '';
          notice(data.approvalRequired === false ? 'Assignments saved for P1 and P2.'
            : data.approvalStatus === 'approved' ? 'Assignments saved and approved for P1 and P2.'
              : 'Assignments submitted for Judging Coordinator approval.');
        }
      } catch (error) { notice(error.message, true); }
      finally { busy = false; render(); }
    }
    node('jaSave').addEventListener('click', () => write(false));
    node('jaAuto').addEventListener('click', () => write(true));
    return { load, dirty, busy: () => busy, canLeave, leave: () => {
      token++;
      availabilityAnchor = '';
      availabilityClick = null;
    } };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { create };
  else root.JudgeAssignmentsWorkspace = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
