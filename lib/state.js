'use strict';

/** Shared mutable runtime state for the extension host. */
const state = {
  extensionContext: null,
  statusBarItem: null,
  currentModelId: null,
  managed: null,
  starting: null,
  last: undefined,
  gatewayKey: null,
  popup: null,
  contextLookup: null,
  online: undefined,
  recovery: null,
  lastOffer: 0,
  history: [],
};

module.exports = state;
