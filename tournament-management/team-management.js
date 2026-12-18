(function (root) {
  const rules = typeof module !== 'undefined' && module.exports ? require('../assets/team-rules') : root.TeamRules;
  const ageOf = typeof module !== 'undefined' && module.exports ? require('../assets/division-rules').ageOf : root.DivisionRules.ageOf;
  const TEAM_SIZE = 3;

  function create({ document, request, selectedEvent, confirm, changed = () => {} }) {
    const node = (id) => document.getElementById(id);
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const fullName = (member) => member ? `${member.firstName || ''} ${member.lastName || ''}`.trim() || `Competitor ${member.id}` : 'Unavailable';
    const disciplineLabel = (value) => value === 'TH' ? 'Team Hyung' : 'Team Sparring';
    const disciplineField = (value) => value === 'TH' ? 'teamHyung' : 'teamSparring';
    const isOptedIn = (member, discipline) => Number(member[discipline === 'TS' ? 'teamSparringOptIn' : 'teamHyungOptIn']) === 1;
    const hasSpecialNeeds = (member) => ['1', 'true', 'y', 'yes']
      .includes(String(member.specialNeeds ?? '').trim().toLowerCase());
    let data = null, eventName = '', token = 0, busy = false, writing = false, editing = false, id, page = 0, baseline = '', view = '';
    const selected = new Set();
    let lineup = [];
    let lineupCustomized = false;

    function contract(discipline) {
      return data?.teamCompetitionContract?.[disciplineField(discipline)] || { enabled: false };
    }

    function enabledDisciplines() {
      return ['TS', 'TH'].filter((discipline) => contract(discipline).enabled);
    }

    function draft() {
      return JSON.stringify({
        name: node('tmName').value,
        discipline: node('tmDiscipline').value,
        ids: [...selected].sort((a, b) => a - b),
        lineupIds: [...lineup]
      });
    }

    function dirty() {
      return Boolean(editing && draft() !== baseline);
    }

    function message(text, error = false) {
      node('tmNotice').textContent = text;
      node('tmNotice').setAttribute('data-state', error ? 'error' : 'info');
      node('tmSettingsNotice').textContent = text;
      node('tmSettingsNotice').setAttribute('data-state', error ? 'error' : 'info');
    }

    function readonly() {
      return busy || writing || !data || eventName !== selectedEvent() || data.configurationLocked;
    }

    function baseEligibilityReason(member, discipline) {
      if (!contract(discipline).enabled) return `${disciplineLabel(discipline)} is not enabled for this event.`;
      if (!isOptedIn(member, discipline)) return 'Not registered for this team discipline.';
      if (hasSpecialNeeds(member)) return 'Special Needs competitors are currently excluded from team events.';
      if (!Number.isFinite(rules.rankStrength(member.rank)) || !rules.teamRankDivision(member.rank)) {
        return 'Only Gup and Black Belt ranks are eligible; TTLD is excluded.';
      }
      if (!Number.isInteger(ageOf(member)) || ageOf(member) < 0 || ageOf(member) > 120) return 'Competitor age is invalid.';
      const division = rules.teamRankDivision(member.rank);
      const maxAge = contract('TS').ageLimit?.maximumAgeInclusiveByDivision?.[division];
      if (discipline === 'TS' && data.eventConfig?.scope === 'in-house' &&
          maxAge != null && ageOf(member) > maxAge) {
        return `Over the In-House ${division} maximum age of ${maxAge}.`;
      }
      if (discipline === 'TS' && rules.teamRankDivision(member.rank) === 'Gup' &&
          !['Male', 'Female'].includes(String(member.gender))) return 'Gup Team Sparring requires a known gender.';
      return '';
    }

    function eligibilityReason(member, discipline) {
      const baseReason = baseEligibilityReason(member, discipline);
      if (baseReason || selected.has(member.id) || !selected.size) return baseReason;
      const selectedMembers = [...selected].map((memberId) => data.roster.find((row) => row.id === memberId)).filter(Boolean);
      const selectedDivisions = new Set(selectedMembers.map((row) => rules.teamRankDivision(row.rank)));
      const division = rules.teamRankDivision(member.rank);
      if (selectedDivisions.size && !selectedDivisions.has(division)) return 'Teams cannot mix Gup and Black Belt members.';
      if (discipline === 'TS' && division === 'Gup') {
        const selectedGenders = new Set(selectedMembers.map((row) => row.gender));
        if (selectedGenders.size && !selectedGenders.has(member.gender)) return 'Gup Team Sparring teams must be single-gender.';
      }
      return '';
    }

    function selectedMembers() {
      return lineup.map((memberId) => data.roster.find((member) => member.id === memberId)).filter(Boolean);
    }

    function validSelection() {
      if (selected.size !== TEAM_SIZE || lineup.length !== TEAM_SIZE || lineup.some((memberId) => !selected.has(memberId))) return false;
      const discipline = node('tmDiscipline').value;
      const members = selectedMembers();
      if (members.length !== TEAM_SIZE || members.some((member) => baseEligibilityReason(member, discipline))) return false;
      if (data.teams.some((team) => team.id !== id && team.discipline === discipline &&
          members.some((member) => team.memberIds.includes(member.id)))) return false;
      if (new Set(members.map((member) => rules.teamRankDivision(member.rank))).size !== 1) return false;
      return discipline !== 'TS' || rules.teamRankDivision(members[0].rank) !== 'Gup' ||
        new Set(members.map((member) => member.gender)).size === 1;
    }

    function contractSummary() {
      if (!data) return '<p>Select a tournament to load its team competition rules.</p>';
      const sparring = contract('TS'), hyung = contract('TH');
      const ageLimits = sparring.ageLimit?.maximumAgeInclusiveByDivision;
      const age = ageLimits
        ? `Maximum age on the event date: Gup ${ageLimits.Gup == null ? 'none' : esc(ageLimits.Gup)}, Black Belt ${ageLimits['Black Belt'] == null ? 'none' : esc(ageLimits['Black Belt'])}.`
        : 'No Team Sparring age limit.';
      return `<section><h3>Team Sparring</h3><p>${sparring.enabled ? 'Enabled' : 'Disabled'} · 3 members · Gup and Black Belt divisions · Gup teams single-gender; Black Belt teams may be mixed · ${age}</p><p>Three 90-second bouts, paired by lineup position; standard sparring scoring; team points advance through a bracket. A tie is decided by one first-point final bout.</p></section>
        <section><h3>Team Hyung</h3><p>${hyung.enabled ? 'Enabled' : 'Disabled'} · 3 members · Gup and Black Belt divisions · any age or gender mixture.</p><p>One performance per team. The lowest-ranked member's rank determines the required Hyung. Five judges give one overall score; highest and lowest scores are dropped. Placements: 1st, 2nd, and co-3rd.</p></section>
        <p>TTLD and Special Needs competitors are currently excluded. Team members cannot mix Gup and Black Belt ranks.</p>`;
    }

    function controls() {
      const locked = readonly();
      const enabled = enabledDisciplines();
      node('tmAdd').disabled = Boolean(locked || !enabled.length);
      node('tmSave').disabled = Boolean(locked || !validSelection());
      node('tmName').disabled = Boolean(locked);
      node('tmDiscipline').disabled = Boolean(locked || enabled.length < 2);
      node('tmCancel').disabled = busy || writing;
      node('tmRefresh').disabled = busy || writing || dirty();
      node('tmLock').textContent = data && data.configurationLocked
        ? `${data.configurationLockReason || 'Event configuration is locked.'} Stop tablet activity, then reset the run from Tournament to edit teams.`
        : '';
      node('tmSettingsLock').textContent = node('tmLock').textContent;
    }

    function renderLineup() {
      const discipline = node('tmDiscipline').value;
      node('tmLineup').innerHTML = lineup.map((memberId, index) => {
        const member = data.roster.find((row) => row.id === memberId);
        return `<li><span>${index + 1}. ${esc(fullName(member))} — ${esc(member?.rank || 'Unknown')}</span>
          <button type="button" data-lineup-move="up" data-member-id="${memberId}" ${index === 0 || readonly() ? 'disabled' : ''}>Move up</button>
          <button type="button" data-lineup-move="down" data-member-id="${memberId}" ${index === lineup.length - 1 || readonly() ? 'disabled' : ''}>Move down</button></li>`;
      }).join('');
      node('tmSelected').textContent = `Selected ${selected.size} / ${TEAM_SIZE} for ${disciplineLabel(discipline)}. Default lineup order is by rank; use Move up/down to adjust.`;
      const members = selectedMembers();
      const captain = members.length === TEAM_SIZE
        ? [...members].map((member) => ({ ...member, age: ageOf(member) })).sort(rules.compareCaptains)[0]
        : null;
      node('tmCaptain').textContent = captain
        ? `Automatic captain: ${fullName(captain)} (#${captain.id})`
        : 'Automatic captain: select three competitors with known ranks and valid ages.';
    }

    function renderRoster() {
      if (!data) return;
      const discipline = node('tmDiscipline').value;
      const query = node('tmSearch').value.trim().toLowerCase();
      const rows = data.roster.filter((member) => [fullName(member), member.id, member.gender, member.rank, member.studio, member.age]
        .join(' ').toLowerCase().includes(query));
      page = Math.max(0, Math.min(page, Math.ceil(rows.length / 25) - 1));
      node('tmRosterBody').innerHTML = rows.slice(page * 25, (page + 1) * 25).map((member) => {
        const assigned = data.teams.some((team) => team.id !== id && team.discipline === discipline && team.memberIds.includes(member.id));
        const reason = eligibilityReason(member, discipline);
        const requestedTeam = member[discipline === 'TS' ? 'teamSparringRequestedTeam' : 'teamHyungRequestedTeam'];
        const notes = [assigned ? 'Already assigned' : '', requestedTeam ? `Requested: ${requestedTeam}` : '', reason].filter(Boolean).join(' · ');
        return `<tr><td><input type="checkbox" data-member="${member.id}" aria-label="Select ${esc(fullName(member))}" ${selected.has(member.id) ? 'checked' : ''} ${readonly() || assigned && !selected.has(member.id) || reason && !selected.has(member.id) ? 'disabled' : ''}></td><td>${esc(fullName(member))}${notes ? ` <small>(${esc(notes)})</small>` : ''}</td><td>${member.id}</td><td>${esc(ageOf(member) ?? 'Unknown')}</td><td>${esc(member.gender)}</td><td>${esc(member.rank || 'Unknown')}</td><td>${esc(member.studio)}</td></tr>`;
      }).join('') || '<tr><td colspan="7">No matching registered competitors.</td></tr>';
      node('tmPage').textContent = `Page ${page + 1} of ${Math.max(1, Math.ceil(rows.length / 25))} · ${rows.length} competitors`;
      node('tmPrev').disabled = page === 0;
      node('tmNext').disabled = (page + 1) * 25 >= rows.length;
      renderLineup();
      controls();
    }

    function render() {
      node('tmList').hidden = editing;
      node('tmForm').hidden = !editing;
      node('tmTeamsBody').innerHTML = data ? data.teams.map((team) => `<tr><td><button type="button" data-edit="${team.id}">${esc(team.name)}</button>${team.error ? `<p role="alert">${esc(team.error)}</p>` : ''}</td><td>${disciplineLabel(team.discipline)}</td><td>${esc(team.gender)}</td><td>${esc(fullName(team.captain))}</td><td>${team.members.map((member) => esc(fullName(member))).join(', ')}</td><td>${esc(team.division)}</td></tr>`).join('') || '<tr><td colspan="6">No teams yet. Add a team to begin.</td></tr>'
        : '<tr><td colspan="6">Select a tournament to manage its teams.</td></tr>';
      node('tmContractSummary').innerHTML = contractSummary();
      node('tmSettingsNotice').textContent = '';
      controls();
      if (editing) renderRoster();
    }

    async function load(nextView = view) {
      view = nextView;
      const requestToken = ++token;
      eventName = selectedEvent();
      const scope = eventName;
      data = null; editing = false; selected.clear(); lineup = []; lineupCustomized = false; busy = false; baseline = ''; render();
      if (!scope) { message('Select a tournament above. Team data never falls back to the active tournament.'); return; }
      busy = true; render(); message('Loading teams and registered competitors…');
      try {
        const result = await request(`/api/teams?eventName=${encodeURIComponent(scope)}`);
        if (requestToken !== token || scope !== selectedEvent()) return;
        data = result;
        message('Team rosters and their rules are scoped to this event. Team brackets, scoring and tablet workflows are future work.');
      } catch (error) {
        if (requestToken === token && scope === selectedEvent()) message(error.message, true);
      } finally {
        if (requestToken === token) { busy = false; render(); }
      }
    }

    function open(team) {
      if (!data || busy) return;
      id = team && team.id;
      editing = true; selected.clear();
      lineup = team ? [...(team.lineupIds || team.memberIds)] : [];
      lineup.forEach((memberId) => selected.add(memberId));
      lineupCustomized = Boolean(team);
      node('tmName').value = team ? team.name : '';
      const enabled = enabledDisciplines();
      node('tmDiscipline').value = team ? team.discipline : enabled[0] || 'TS';
      node('tmSearch').value = ''; page = 0;
      node('tmFormTitle').textContent = team ? 'Edit Team' : 'Add Team';
      node('tmDanger').hidden = !team;
      baseline = draft(); render(); node('tmName').focus();
    }

    async function write(url, method, body) {
      if (readonly()) return;
      const scope = eventName, requestToken = token;
      busy = true; writing = true; render(); message('Saving…');
      try {
        await request(`${url}?eventName=${encodeURIComponent(scope)}`, {
          method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {})
        });
        if (requestToken !== token || scope !== selectedEvent()) return;
        editing = false; baseline = '';
        await load(view); changed();
      } catch (error) {
        if (requestToken === token && scope === selectedEvent()) {
          message(error.message, true);
          if (/locked|operational use/i.test(error.message)) data.configurationLocked = true;
        }
      } finally {
        writing = false;
        if (requestToken === token) { busy = false; render(); }
      }
    }

    node('tmAdd').addEventListener('click', () => { if (!readonly() && enabledDisciplines().length) open(); });
    node('tmTeamsBody').addEventListener('click', (event) => {
      const target = event.target.closest('[data-edit]');
      if (target && data) open(data.teams.find((team) => team.id === Number(target.getAttribute('data-edit'))));
    });
    node('tmRosterBody').addEventListener('change', (event) => {
      const memberId = Number(event.target.getAttribute('data-member'));
      const member = data?.roster.find((row) => row.id === memberId);
      if (readonly() || !member || !selected.has(memberId) && eligibilityReason(member, node('tmDiscipline').value)) return;
      if (event.target.checked) {
        selected.add(memberId);
        if (!lineup.includes(memberId)) lineup.push(memberId);
        if (!lineupCustomized) {
          lineup = [...selected].map((id) => data.roster.find((row) => row.id === id))
            .sort((a, b) => rules.compareCaptains({ ...a, age: ageOf(a) }, { ...b, age: ageOf(b) }))
            .map((row) => row.id);
        }
      } else {
        selected.delete(memberId);
        lineup = lineup.filter((id) => id !== memberId);
      }
      renderRoster(); changed();
    });
    node('tmLineup').addEventListener('click', (event) => {
      const target = event.target;
      const direction = target.getAttribute('data-lineup-move');
      const memberId = Number(target.getAttribute('data-member-id'));
      const from = lineup.indexOf(memberId);
      const to = from + (direction === 'up' ? -1 : direction === 'down' ? 1 : 0);
      if (readonly() || !direction || from < 0 || to < 0 || to >= lineup.length) return;
      [lineup[from], lineup[to]] = [lineup[to], lineup[from]];
      lineupCustomized = true;
      renderRoster(); changed();
    });
    ['tmName', 'tmDiscipline'].forEach((key) => node(key).addEventListener('input', () => { renderRoster(); changed(); }));
    node('tmSearch').addEventListener('input', () => { page = 0; renderRoster(); });
    node('tmPrev').addEventListener('click', () => { page--; renderRoster(); });
    node('tmNext').addEventListener('click', () => { page++; renderRoster(); });
    node('tmCancel').addEventListener('click', () => {
      if (busy || draft() !== baseline && !confirm('Discard unsaved team changes?')) return;
      editing = false; baseline = ''; render(); changed();
    });
    node('tmForm').addEventListener('submit', (event) => {
      event.preventDefault();
      if (node('tmSave').disabled) return;
      return write(id ? `/api/teams/${id}` : '/api/teams', id ? 'PUT' : 'POST',
        { name: node('tmName').value, discipline: node('tmDiscipline').value,
          memberIds: [...selected], lineupIds: [...lineup] });
    });
    node('tmDelete').addEventListener('click', () => {
      if (!readonly() && id && confirm(`Delete team "${node('tmName').value}"? Members remain registered.`)) {
        return write(`/api/teams/${id}`, 'DELETE');
      }
    });
    node('tmRefresh').addEventListener('click', () => { if (!busy && !dirty()) return load(); });
    return {
      load, dirty, busy: () => writing,
      discard: () => { ++token; editing = false; data = null; selected.clear(); lineup = []; render(); },
      leave: () => { ++token; if (!writing) busy = false; }
    };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { create };
  else root.TeamWorkspace = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
