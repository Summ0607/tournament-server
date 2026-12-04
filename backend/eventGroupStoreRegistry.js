const { createGroupStore } = require('./groupStore');

function createEventGroupStoreRegistry({ readActiveEvent }) {
  const storesByEvent = new Map();

  function currentGroupStore(eventName = readActiveEvent()) {
    const cacheKey = String(eventName || '').trim().toLowerCase() || '__default__';
    if (!storesByEvent.has(cacheKey)) {
      storesByEvent.set(cacheKey, createGroupStore());
    }
    return storesByEvent.get(cacheKey);
  }

  const groupStore = {
    saveGroups(groups, eventName) {
      return currentGroupStore(eventName).saveGroups(groups);
    },
    loadGroups(eventName) {
      return currentGroupStore(eventName).loadGroups();
    },
    loadGroup(groupId, eventName) {
      return currentGroupStore(eventName).loadGroup(groupId);
    },
    groupExists(groupId, eventName) {
      return currentGroupStore(eventName).groupExists(groupId);
    },
    clearGroups(eventName) {
      return currentGroupStore(eventName).clearGroups();
    }
  };

  return { currentGroupStore, groupStore };
}

module.exports = { createEventGroupStoreRegistry };
