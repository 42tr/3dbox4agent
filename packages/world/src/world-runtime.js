'use strict';

/**
 * Layer 1: the headless world runtime port.
 *
 * This adapter deliberately contains no HTTP, DOM, Three.js or policy code.
 * JavaScript/WASM and Rust-backed worlds implement the same small surface so
 * the control and Agent layers do not need to know which backend is active.
 */
class WorldRuntime {
  constructor({engine, createWorld, disposeWorld} = {}) {
    if (!engine || typeof engine !== 'object') throw new TypeError('world runtime requires an engine');
    const required = ['snapshot', 'observe', 'step', 'submitAction', 'cancelAction', 'sendMessage', 'assign'];
    for (const name of required) {
      if (typeof engine[name] !== 'function') throw new TypeError(`world runtime engine is missing ${name}`);
      this[name] = (...args) => engine[name](...args);
    }
    this.engine = engine;
    this._createWorld = createWorld || engine.create;
    this._disposeWorld = disposeWorld || engine.disposeWorld;
    if (typeof this._createWorld !== 'function') throw new TypeError('world runtime requires create');
    if (typeof this._disposeWorld !== 'function') throw new TypeError('world runtime requires dispose');
    for (const name of ['create', 'call', 'dispose']) this[name] = this[name].bind(this);
    this.submitEvidence = this.call.bind(this, 'submitEvidence');
    this.submitSampleReport = this.call.bind(this, 'submitSampleReport');
    Object.freeze(this);
  }

  create(seed, policy, scene, options = {}, factory = this._createWorld) {
    if (typeof factory !== 'function') throw new TypeError('world runtime factory is invalid');
    return factory.call(this.engine, seed, policy, scene, options);
  }

  call(capability, world, ...args) {
    const operation = this.engine[capability];
    return typeof operation === 'function' ? operation.call(this.engine, world, ...args) : {ok: false, reason: 'capability_unavailable'};
  }
  dispose(world) { return this._disposeWorld.call(this.engine, world); }
}

function fromEngine(engine, options = {}) {
  return new WorldRuntime({engine, ...options});
}

module.exports = {WorldRuntime, fromEngine};
