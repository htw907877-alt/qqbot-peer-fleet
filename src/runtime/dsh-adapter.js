// RuntimeAdapter abstraction (DSH-compatible adapter):
// Wraps the existing NodeApiClient into a unified RuntimeAdapter contract (engine='dsh'),
// keeping DSH mode behavior unchanged while enabling dual-track switching with Direct mode.

import { NodeApiClient } from '../dsh-client.js';

export const RUNTIME_ENGINES = Object.freeze(['dsh', 'direct']);

/**
 * Resolve configured runtime engine: 'direct' or 'dsh' (defaults to 'dsh' for compatibility).
 * @param {object} cfg
 * @returns {'dsh'|'direct'}
 */
export function resolveRuntimeEngine(cfg) {
  const raw = String(cfg?.runtime?.engine ?? '').trim().toLowerCase();
  return raw === 'direct' ? 'direct' : 'dsh';
}

/**
 * Create a DSH runtime adapter wrapping NodeApiClient with engine metadata and close hook.
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {number} [opts.timeoutMs]
 * @param {object} [opts.auth]
 */
export function createDshRuntimeAdapter({ baseUrl, timeoutMs, auth } = {}) {
  const client = new NodeApiClient(baseUrl, timeoutMs, auth);
  client.engine = 'dsh';
  client.isDirect = false;
  if (typeof client.close !== 'function') {
    client.close = async () => {};
  }
  return client;
}
