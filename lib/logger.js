import fse from 'fs-extra';
import pino from 'pino';
import config from './appConfig.mjs';
import { once } from 'node:events';
import { prepareLoggingConfig, createOtelTarget, createRedactOptions, normalizeFileConfig } from './logging.mjs';
import { setSensitiveKeys } from './log-masking.mjs';
import { createLogContextMixin } from './log-context.mjs';

const remoteLoggingReady = await prepareLoggingConfig({ config, onWarning: message => console.error(`[logging] ${message}`) });

const { logging: loggingConfigOverrides = {} } = config || {};

const { prettyPrint: prettyConfig = {}, file: fileConfig = {}, otherConfig = {}, customLevels = {} } = loggingConfigOverrides;

setSensitiveKeys(otherConfig.sensitiveKeys);

const hasCustomLevels = Object.keys(customLevels).length > 0;

const loggingConfig = {
    postLevel: "error",
    stdout: true,
    logLevel: 'info',
    logFolder: './logs',
    mixin: null,
    ...otherConfig
};

const prettyPrintConfig = {
    translateTime: 'SYS:yyyy-mm-dd h:MM:ss',
    ignore: '',
    colorize: true,
    singleLine: false,
    levelFirst: false,
    ...prettyConfig
};

const fileStreamConfig = {
    frequency: 'daily',
    limit: { count: 10 }, // keep 10 log files (equivalent to max_logs: '10d')
    size: '10m',
    extension: '.json',
    dateFormat: 'yyyy-MM-dd',
    ...normalizeFileConfig(fileConfig)
};

const { logFolder } = loggingConfig;
fse.ensureDirSync(logFolder);
const logLevel = loggingConfig.logLevel || loggingConfig.level || 'info';

// Helper function to create a pino-roll transport config
const createFileTransport = (level, fileName) => ({
    level,
    target: 'pino-roll',
    options: {
        file: `${logFolder}/${fileName}${fileStreamConfig.extension}`,
        frequency: fileStreamConfig.frequency.toLowerCase(),
        size: fileStreamConfig.size,
        mkdir: true,
        limit: fileStreamConfig.limit,
        symlink: true,
        dateFormat: fileStreamConfig.dateFormat,
    }
});

// Build transports array
const transports = [];

// Stdout transport with pretty printing (if enabled)
if (loggingConfig.stdout !== false) {
    transports.push({
        level: logLevel,
        target: 'pino-pretty',
        options: {
            destination: 1, // stdout
            customLevels: hasCustomLevels ? customLevels : undefined,
            ...prettyPrintConfig
        }
    });
}

// File transports using pino-roll for log rotation
if (logLevel !== 'error') {
    transports.push(createFileTransport(logLevel, 'log'));
}

// Error log file
transports.push(createFileTransport('error', 'error'));

// Slow query log file (custom level)
if (customLevels.slow !== undefined) {
    transports.push(createFileTransport('slow', 'slow'));
}

// Client error log file (custom level)
if (customLevels.clienterror !== undefined) {
    transports.push(createFileTransport('clienterror', 'client-error'));
}

// Remote logging transport (if configured); OpenObserve is the only destination
const otelTarget = remoteLoggingReady ? createOtelTarget({ config: otherConfig.otelConfig, level: logLevel, serviceName: otherConfig.serviceName || 'dframework' }) : null;
if (otelTarget) transports.push(otelTarget);

if (remoteLoggingReady && otherConfig.httpConfig && !otelTarget) {
    transports.push({
        level: loggingConfig.postLevel || "error",
        target: './pino-openobserve.mjs',
        options: {
            customLevels: hasCustomLevels ? customLevels : undefined,
            ...otherConfig.httpConfig
        }
    });
}

const mergedLevels = hasCustomLevels ? { ...pino.levels.values, ...customLevels } : pino.levels.values;

// Create logger with async transports for better performance
const logger = pino({
    level: logLevel, // this MUST be set at the lowest level of the destination
    customLevels: hasCustomLevels ? customLevels : undefined,
    // Request-scoped fields from runWithLogContext (log-context.mjs), after any configured mixin.
    mixin: createLogContextMixin(loggingConfig.mixin || undefined),
    redact: createRedactOptions(loggingConfig.ignoreFields),
    timestamp: otelTarget ? pino.stdTimeFunctions.epochTime : pino.stdTimeFunctions.isoTime,
}, pino.transport({
    targets: transports,
    levels: mergedLevels,
    // No dedupe: it would route each record only to the highest-level matching
    // transport, so errors reached error.json alone and never stdout or OTLP.
    // Use worker threads for transports to keep main thread responsive
    worker: { autoEnd: true }
}));


const flushLogger = async () => {
    if (logger[pino.symbols.streamSym].closed) return;
    if (typeof logger.flush === 'function') {
        await new Promise((resolve) => {
            try {
                const result = logger.flush(() => resolve());
                // Support promise-returning flush implementations
                if (result && typeof result.then === 'function') {
                    result.then(() => resolve()).catch(() => resolve());
                }
            } catch {
                // On error, proceed with shutdown anyway
                resolve();
            }
        });
    } else {
        // Fallback: small delay to allow async transports to process the last logs
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
};

let closing;
export const closeLogger = () => closing ??= (async () => {
    const stream = logger[pino.symbols.streamSym];
    if (stream.closed) return;
    if (!stream.ready) await once(stream, 'ready');
    stream.ref();
    const closed = once(stream, 'close');
    stream.end();
    await closed;
})();

const flushAndExit = async (signal) => {
    logger.info(`Received ${signal}, flushing logs and exiting...`);
    try {
        await closeLogger();
    } finally {
        process.exit(0);
    }
};

// Handle common exit signals
process.once('SIGINT', () => {
    void flushAndExit('SIGINT');
});
process.once('SIGTERM', () => {
    void flushAndExit('SIGTERM');
});
process.once('beforeExit', () => {
    void flushLogger();
});

export default logger;
