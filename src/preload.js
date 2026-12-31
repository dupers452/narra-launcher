'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('narra', {
  bootstrap: () => invoke('app:bootstrap'),
  restart: () => invoke('app:restart'),
  updates: {
    status: () => invoke('updates:status'),
    check: () => invoke('updates:check'),
    apply: () => invoke('updates:apply'),
  },
  account: {
    status: () => invoke('narra:status'),
    login: (payload) => invoke('narra:login', payload),
    logout: () => invoke('narra:logout'),
    website: (page = 'register') => invoke('narra:website', page),
  },

  versions: {
    manifest: (force = false) => invoke('versions:manifest', force),
    install: (id) => invoke('versions:install', id),
    cancel: (id) => invoke('versions:cancel', id),
    remove: (id) => invoke('versions:remove', id),
    select: (id) => invoke('versions:select', id),
  },

  launch: {
    game: (versionId, options = {}) => invoke('launch:game', { versionId, repair: options.repair === true }),
  },

  modded: {
    loaders: (loader, gameVersion) => invoke('modded:loaders', { loader, gameVersion }),
    install: (payload) => invoke('modded:install', payload || null),
  },

  mods: {
    search: (payload) => invoke('mods:search', payload || {}),
    list: () => invoke('mods:list'),
    install: (payload) => invoke('mods:install', payload || {}),
    remove: (projectId) => invoke('mods:remove', projectId),
    openFolder: () => invoke('mods:open-folder'),
  },

  auth: {
    loginEly: (payload) => invoke('auth:login-ely', payload),
    login: (clientId) => invoke('auth:login', clientId ? { clientId } : null),
    loginOffline: (name) => invoke('auth:login-offline', { name }),
    cancel: () => invoke('auth:cancel'),
    logout: () => invoke('auth:logout'),
  },

  ely: {
    skin: () => invoke('ely:skin'),
    open: (destination) => invoke('ely:open', destination),
  },

  settings: {
    update: (patch) => invoke('settings:update', patch),
    chooseFolder: () => invoke('settings:choose-folder'),
    chooseJava: () => invoke('settings:choose-java'),
    resetJava: () => invoke('settings:reset-java'),
    openFolder: () => invoke('settings:open-folder'),
  },

  onEvent: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('narra:event', listener);
    return () => ipcRenderer.removeListener('narra:event', listener);
  },
});
