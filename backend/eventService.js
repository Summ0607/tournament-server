const fs = require('node:fs');
const path = require('node:path');

function createEventService({
  eventsRoot,
  activeEventFile,
  readActiveEvent,
  readEventConfig,
  ringStateService,
  currentGroupStore,
  initializeDatabase
}) {
  if (!eventsRoot || !activeEventFile) {
    throw new TypeError('eventsRoot and activeEventFile are required');
  }
  const requiredFunctions = {
    readActiveEvent,
    readEventConfig,
    currentGroupStore,
    initializeDatabase
  };
  for (const [name, dependency] of Object.entries(requiredFunctions)) {
    if (typeof dependency !== 'function') {
      throw new TypeError(`${name} must be a function`);
    }
  }
  if (typeof ringStateService?.removeAssignmentsFile !== 'function'
    || typeof ringStateService?.writeDefaultAssignments !== 'function') {
    throw new TypeError('ringStateService must provide assignment reset operations');
  }

  function getEventPaths(eventName) {
    const eventDir = path.join(eventsRoot, eventName);
    return {
      eventDir,
      dbPath: path.join(eventDir, 'tournament.db'),
      resultsDir: path.join(eventDir, 'results')
    };
  }

  async function resetEvent(eventName) {
    const normalizedName = String(eventName || '').trim() || readActiveEvent();
    if (!normalizedName) {
      throw new Error('eventName is required or no active event is set');
    }

    const { eventDir, dbPath, resultsDir } = getEventPaths(normalizedName);
    if (!fs.existsSync(eventDir)) {
      const error = new Error(`Event folder not found: ${normalizedName}`);
      error.statusCode = 404;
      throw error;
    }

    const activeEvent = String(readActiveEvent() || '').trim();
    const deactivated = activeEvent.toLowerCase() === normalizedName.toLowerCase();

    if (fs.existsSync(dbPath)) {
      fs.unlinkSync(dbPath);
    }

    if (fs.existsSync(resultsDir)) {
      fs.rmSync(resultsDir, { recursive: true, force: true });
    }

    ringStateService.removeAssignmentsFile(normalizedName);
    currentGroupStore(normalizedName).clearGroups();
    fs.mkdirSync(resultsDir, { recursive: true });
    await initializeDatabase(dbPath);

    const eventConfig = readEventConfig(normalizedName);
    ringStateService.writeDefaultAssignments(normalizedName, {
      letterCount: eventConfig.ringConfigX,
      numberCount: eventConfig.ringConfigY
    });
    if (deactivated && fs.existsSync(activeEventFile)) {
      fs.unlinkSync(activeEventFile);
    }

    return {
      ok: true,
      eventName: normalizedName,
      activeEvent: deactivated ? '' : String(readActiveEvent() || '').trim(),
      deactivated
    };
  }

  return { getEventPaths, resetEvent };
}

module.exports = { createEventService };
