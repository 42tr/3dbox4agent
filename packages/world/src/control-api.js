'use strict';

/**
 * Layer 2: semantic control and capability boundary.
 *
 * The world runtime owns truth and performs the authoritative validation. This
 * layer only validates the transport envelope and exposes semantic operations
 * for UI clients, SDKs and Agent runtimes.
 */
const Contracts = require('@42tr/3dbox4agent-control/contracts');

function createControlApi({runtime} = {}) {
  if (!runtime || typeof runtime.observe !== 'function') throw new TypeError('control API requires a world runtime');
  const api = {
    submitAction(world, agentId, input) {
      const envelope = Contracts.validateActionEnvelope(input);
      return envelope.ok ? runtime.submitAction(world, agentId, input) : envelope;
    },
  };
  // Keep the transport surface explicit, even when a runtime has extra methods.
  for (const name of ['observe', 'cancelAction', 'sendMessage', 'submitEvidence', 'submitSampleReport', 'assign']) {
    api[name] = (...args) => runtime[name](...args);
  }
  for (const name of [
    'submitEquipmentCommand', 'withCoordinator', 'proposeSurvey', 'revokeTask',
    'submitExternalDecision', 'setDispatchMode', 'fault', 'injectFault', 'injectLowEnergy',
    'previewSceneGeometry', 'editSceneGeometry', 'injectRoadblock', 'injectTerrainEffect',
    'interruptCommunication',
  ]) {
    api[name] = (...args) => runtime.call(name, ...args);
  }
  return Object.freeze(api);
}

module.exports = {...Contracts, createControlApi};
