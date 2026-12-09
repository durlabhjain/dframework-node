import { AsyncLocalStorage } from 'node:async_hooks';

// Request-scoped log fields. Kept apart from logger.js so importing it starts no transports.
const storage = new AsyncLocalStorage();

/**
 * Runs `fn` with `fields` added to every log line the framework logger writes during it, including
 * async work it starts. Covers loggers that never see the request (module loggers, SQL adapter logs).
 * @param {Object} fields e.g. `{ Username, Role }`; undefined values are left off the line
 * @param {Function} fn e.g. an Express `next`
 */
export const runWithLogContext = (fields, fn) => storage.run(fields, fn);

/** Pino `mixin` adding the current log context after an optional configured mixin. Log call fields still win. */
export const createLogContextMixin = (mixin) => (...args) => ({ ...mixin?.(...args), ...storage.getStore() });
