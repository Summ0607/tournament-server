(function (root) {
  function create({ document, request, selectedEvent, confirm }) {
    const node = (id) => document.getElementById(id);
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
    const headerKey = (value) => String(value).replace(/^\uFEFF/, '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const mergeAliases = (builtIn, saved) => [...new Map([...builtIn, ...saved]
      .map((alias) => [headerKey(alias), alias])).values()];
    let data = null, scope = '', token = 0, busy = false, loading = false, baseline = '';
    let draft = { registrationAliases: {}, volunteerAliases: {} };

    function notice(message, error = false) {
      node('csvSettingsNotice').textContent = message;
      node('csvSettingsNotice').setAttribute('data-state', error ? 'error' : 'info');
    }

    function dirty() {
      return Boolean(data) && JSON.stringify(draft) !== baseline;
    }

    function locked() {
      return busy || loading || !data || data.configurationLocked || scope !== selectedEvent();
    }

    function renderFields(kind) {
      const property = kind === 'registration' ? 'registrationAliases' : 'volunteerAliases';
      const fields = data?.fieldDefinitions?.[kind] || [];
      node(kind === 'registration' ? 'csvRegistrationAliases' : 'csvVolunteerAliases').innerHTML = fields.map((item) => {
        const aliases = draft[property][item.field] || [];
        return `<label class="csv-alias-field">${esc(item.label)}<input type="text" maxlength="10000" data-csv-alias-kind="${kind}" data-csv-alias-field="${esc(item.field)}" value="${esc(aliases.join(', '))}"></label>`;
      }).join('');
    }

    function render() {
      node('csvSettingsEvent').textContent = scope ? `Selected event: ${scope}` : 'Select an event before editing CSV settings.';
      renderFields('registration');
      renderFields('volunteers');
      const isLocked = Boolean(data?.configurationLocked);
      node('csvSettingsSave').disabled = locked() || isLocked || !dirty();
      node('csvSettingsReload').disabled = busy || loading || !scope;
      node('csvRegistrationAliases').querySelectorAll('input').forEach((input) => { input.disabled = locked() || isLocked; });
      node('csvVolunteerAliases').querySelectorAll('input').forEach((input) => { input.disabled = locked() || isLocked; });
    }

    function normalizedDraft(settings) {
      const result = { registrationAliases: {}, volunteerAliases: {} };
      for (const [kind, property] of [['registration', 'registrationAliases'], ['volunteers', 'volunteerAliases']]) {
        for (const { field, builtInAliases } of settings.fieldDefinitions[kind]) {
          result[property][field] = mergeAliases(builtInAliases, settings[property][field] || []);
        }
      }
      return result;
    }

    function canLeave() {
      if (busy || loading) return false;
      return !dirty() || confirm('Discard unsaved CSV alias changes and leave this page?');
    }

    function leave() {
      token += 1;
      data = null;
      scope = '';
      baseline = '';
      render();
    }

    async function load() {
      if (busy || loading) return;
      const nextScope = selectedEvent();
      if (data && dirty() && !confirm('Discard unsaved CSV alias changes and reload?')) return;
      const current = ++token;
      scope = nextScope;
      data = null;
      baseline = '';
      render();
      if (!scope) {
        notice('Select an event before loading CSV settings.');
        return;
      }
      loading = true;
      render();
      notice('Loading event CSV settings...');
      try {
        const result = await request(`/api/events/csv-settings?eventName=${encodeURIComponent(scope)}`);
        if (current !== token || scope !== selectedEvent()) return;
        data = result;
        draft = normalizedDraft(result);
        baseline = JSON.stringify(draft);
        notice(result.configurationLocked
          ? result.configurationLockReason || 'Event settings are locked. Reset the run before editing.'
          : 'Built-in aliases are included. Separate header names with commas.');
      } catch (error) {
        if (current === token) notice(error.message, true);
      } finally {
        if (current === token) {
          loading = false;
          render();
        }
      }
    }

    async function save() {
      if (locked() || !dirty()) return;
      const current = token, event = scope;
      busy = true;
      render();
      notice('Saving CSV settings...');
      try {
        const result = await request(`/api/events/csv-settings?eventName=${encodeURIComponent(event)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision: data.revision, ...draft })
        });
        if (current !== token || event !== selectedEvent()) return;
        data = result;
        draft = normalizedDraft(result);
        baseline = JSON.stringify(draft);
        notice('CSV settings saved.');
      } catch (error) {
        if (current === token) notice(error.message, true);
      } finally {
        busy = false;
        if (current === token) render();
      }
    }

    for (const containerId of ['csvRegistrationAliases', 'csvVolunteerAliases']) {
      node(containerId).addEventListener('input', (event) => {
        const field = event.target.getAttribute('data-csv-alias-field');
        const kind = event.target.getAttribute('data-csv-alias-kind');
        if (!field || !['registration', 'volunteers'].includes(kind) || !data || locked()) return;
        const property = kind === 'registration' ? 'registrationAliases' : 'volunteerAliases';
        draft[property][field] = event.target.value.split(',').map((value) => value.trim()).filter(Boolean);
        node('csvSettingsSave').disabled = locked() || Boolean(data.configurationLocked) || !dirty();
      });
    }

    node('csvSettingsForm').addEventListener('submit', (event) => {
      event.preventDefault();
      save();
    });
    node('csvSettingsReload').addEventListener('click', () => {
      load();
    });

    return { load, leave, canLeave, dirty, busy: () => busy || loading };
  }

  root.EventCsvSettingsWorkspace = { create };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.EventCsvSettingsWorkspace;
})(typeof window !== 'undefined' ? window : globalThis);
