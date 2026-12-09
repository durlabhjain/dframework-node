// Masks secret values (passwords, tokens, keys) before they reach any log destination.
// A key is sensitive when its name contains one of the configured words, case-insensitively,
// so `NewPassword`, `PasswordHash` and `AccessToken` are all covered by the defaults.

export const MASK = '***';

export const DEFAULT_SENSITIVE_KEYS = ['password', 'pwd', 'token', 'secret', 'apikey', 'api_key', 'authorization', 'cookie'];

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const buildPattern = (keys) => new RegExp([...new Set(keys.map(key => String(key).trim().toLowerCase()).filter(Boolean))].map(escapeRegExp).join('|'), 'i');

let sensitivePattern = buildPattern(DEFAULT_SENSITIVE_KEYS);

/** Adds app-specific words (logging.otherConfig.sensitiveKeys) to the defaults. */
export const setSensitiveKeys = (keys = []) => {
    sensitivePattern = buildPattern([...DEFAULT_SENSITIVE_KEYS, ...[keys].flat()]);
};

export const isSensitiveKey = (name) => typeof name === 'string' && name.length > 0 && sensitivePattern.test(name);

/** Copy of a request query/params/body with sensitive keys masked at any depth. */
export const maskSensitiveValues = (value, seen = new WeakSet()) => {
    if (!value || typeof value !== 'object' || Buffer.isBuffer(value) || value instanceof Date) {
        return value;
    }
    if (seen.has(value)) {
        return '[Circular]';
    }
    seen.add(value);
    if (Array.isArray(value)) {
        return value.map(item => maskSensitiveValues(item, seen));
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, isSensitiveKey(key) ? MASK : maskSensitiveValues(item, seen)]));
};

/** Masks sensitive values in a raw `a=1&password=x` query string, keeping everything else as sent. */
export const maskQueryString = (queryString) => {
    if (typeof queryString !== 'string' || !queryString) {
        return queryString;
    }
    return queryString.split('&').map((pair) => {
        const separator = pair.indexOf('=');
        if (separator < 0) {
            return pair;
        }
        let key = pair.slice(0, separator);
        try {
            key = decodeURIComponent(key.replace(/\+/g, ' '));
        } catch {
            // Keep the raw key when it is not valid URI encoding.
        }
        return isSensitiveKey(key) ? `${pair.slice(0, separator)}=${MASK}` : pair;
    }).join('&');
};
