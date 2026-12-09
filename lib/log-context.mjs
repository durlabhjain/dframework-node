import { AsyncLocalStorage } from 'node:async_hooks';

// Request-scoped log fields. Kept apart from logger.js so importing it starts no transports.
const storage = new AsyncLocalStorage();

/**
 * Runs `fn` with `fields` added to every log line the framework logger writes during it, including
 * async work it starts. Covers loggers that never see the request (module loggers, SQL adapter logs).
 * Empty, null and undefined values are skipped. Nested calls replace the outer fields for their duration.
 * @param {Object} fields e.g. `{ Username, Role }`
 * @param {Function} fn e.g. an Express `next`
 */
export const runWithLogContext = (fields, fn) => storage.run(
    Object.fromEntries(Object.entries(fields || {}).filter(([, value]) => value !== undefined && value !== null && value !== '')),
    fn
);

/** Fields of the current log context, or undefined outside one. */
export const getLogContext = () => storage.getStore();

/**
 * Pino `mixin` adding the current log context after an optional configured mixin.
 * Fields passed to the log call itself still win (Pino's default merge strategy).
 */
export const createLogContextMixin = (mixin) => (...args) => ({ ...mixin?.(...args), ...storage.getStore() });
