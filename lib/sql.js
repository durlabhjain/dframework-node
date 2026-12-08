import mssql from 'mssql';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import fs from 'fs-extra';
import zlib from 'zlib';
import logger from './logger.js';
import util from './util.js';
import config from './appConfig.mjs';
import enums from './enums.mjs';
import { inferSqlType, inferBatchSqlType } from './sql-type-inference.js';
const { maxQueryTime = 500 } = config || {};
const { inOperatorStrategies, dateTimeFields, columnTypes } = enums;
dayjs.extend(utc);

const isNullNotNullOperators = ['IS NOT NULL', 'IS NULL'];
const whereClauseRegex = /\bWHERE\b/i;

// For engines that only fold ASCII in UPPER()/LOWER() over a column (StarRocks):
// folding the value further than the engine folds the column loses multi-byte rows.
const asciiUpperCase = (value) => value.replace(/[a-z]/g, (char) => char.toUpperCase());

const hasNonAsciiRegex = /[^\x00-\x7F]/;

const regexMetaCharsRegex = /[\\^$.|?*+()[\]{}]/g;

const escapeRegexLiteral = (value) => value.replace(regexMetaCharsRegex, '\\$&');

// Translates a LIKE pattern into an equivalent regular expression, keeping LIKE
// wildcard semantics: % matches any run of characters, _ exactly one.
const likePatternToRegex = (pattern) => escapeRegexLiteral(pattern)
    .replace(/%/g, '.*')
    .replace(/_/g, '.');

const appendAndBoundaryRegex = /\b(?:ORDER\s+BY|GROUP\s+BY|HAVING|OFFSET|FETCH)\b/i;

const mssqlSqlTypeMap = {
    BigInt: 'BIGINT',
    Binary: 'BINARY',
    Bit: 'BIT',
    Char: 'CHAR',
    Date: 'DATE',
    DateTime: 'DATETIME',
    DateTime2: 'DATETIME2',
    DateTimeOffset: 'DATETIMEOFFSET',
    Decimal: 'DECIMAL',
    Float: 'FLOAT',
    Image: 'IMAGE',
    Int: 'INT',
    Money: 'MONEY',
    NChar: 'NCHAR',
    NText: 'NTEXT',
    Numeric: 'NUMERIC',
    NVarChar: 'NVARCHAR',
    Real: 'REAL',
    SmallDateTime: 'SMALLDATETIME',
    SmallInt: 'SMALLINT',
    SmallMoney: 'SMALLMONEY',
    Text: 'TEXT',
    Time: 'TIME',
    TinyInt: 'TINYINT',
    UniqueIdentifier: 'UNIQUEIDENTIFIER',
    VarBinary: 'VARBINARY',
    VarChar: 'VARCHAR',
    Xml: 'XML'
};

const maxLengthSqlTypes = new Set(['VARCHAR', 'NVARCHAR', 'VARBINARY']);
const inferredLengthSqlTypes = new Set(['CHAR', 'NCHAR', 'BINARY']);
const unicodeSqlTypes = new Set(['NVARCHAR', 'NCHAR', 'NTEXT']);

// Reverse of mssqlSqlTypeMap: SQL Server type keyword (as reported by
// INFORMATION_SCHEMA.COLUMNS) -> mssql type constructor. Used by the
// schema-driven type resolution to turn discovered column metadata back
// into an mssql type for request.input().
const sqlKeywordToMssqlCtor = Object.fromEntries(
    Object.entries(mssqlSqlTypeMap).map(([ctorName, keyword]) => [keyword, mssql[ctorName]])
);

const integerStringPattern = /^-?\d+$/;

/**
 * Normalizes the `values` passed to the array/TVP default-type inference
 * path: splits CSV strings the same way `in()`/`between()` do, and coerces
 * numeric-looking string elements to numbers so a CSV of numbers infers the
 * same batch type it would if the caller had passed real numbers.
 */
const normalizeForBatchInference = (value) => {
    const list = typeof value === 'string' ? value.split(',') : (Array.isArray(value) ? value : [value]);
    return list.map((item) => {
        if (typeof item !== 'string') {
            return item;
        }
        const trimmed = item.trim();
        if (trimmed.length === 0) {
            return item;
        }
        if (integerStringPattern.test(trimmed)) {
            // Integer strings go through BigInt() rather than Number() - beyond
            // Number.MAX_SAFE_INTEGER, Number() silently rounds the value (e.g. a
            // large numeric ID), which could skew the inferred batch type.
            const asBigInt = BigInt(trimmed);
            return (asBigInt >= Number.MIN_SAFE_INTEGER && asBigInt <= Number.MAX_SAFE_INTEGER) ? Number(asBigInt) : asBigInt;
        }
        const asNumber = Number(trimmed);
        return Number.isNaN(asNumber) ? item : asNumber;
    });
};

const stringifySqlValue = (value, unicode = false) => {
    if (value === null || value === undefined) {
        return 'NULL';
    }
    if (typeof value === 'string') {
        return `${unicode ? 'N' : ''}'${value.replace(/'/g, "''")}'`;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? String(value) : 'NULL';
    }
    if (typeof value === 'bigint') {
        return value.toString();
    }
    if (typeof value === 'boolean') {
        return value ? '1' : '0';
    }
    if (value instanceof Date) {
        return `'${dayjs(value).utc().format('YYYY-MM-DD HH:mm:ss.SSS')}'`;
    }
    if (Buffer.isBuffer(value)) {
        return `0x${value.toString('hex')}`;
    }
    const prefix = unicode ? 'N' : '';
    try {
        const serialized = JSON.stringify(value);
        if (serialized === undefined) {
            return `${prefix}'[Unserializable]'`;
        }
        return `${prefix}'${serialized.replace(/'/g, "''")}'`;
    } catch (err) {
        const safeMessage = err?.message ? String(err.message).replace(/'/g, "''") : 'Unable to serialize value';
        return `${prefix}'[Unserializable: ${safeMessage}]'`;
    }
};

const getSqlTypeFromParameter = (parameter) => {
    const type = parameter?.type?.type || parameter?.type;
    const typeName = type?.name;
    const sqlType = mssqlSqlTypeMap[typeName] || typeName?.toUpperCase() || 'NVARCHAR(MAX)';
    if (maxLengthSqlTypes.has(sqlType)) {
        // The mssql package uses mssql.MAX as the sentinel for MAX-length variable types.
        if (parameter?.length === mssql.MAX) {
            return `${sqlType}(MAX)`;
        }
        if (Number.isFinite(parameter?.length)) {
            return `${sqlType}(${parameter.length})`;
        }
        // Default to MAX when length is omitted so the logged SQL stays executable without truncation.
        return `${sqlType}(MAX)`;
    }
    if (inferredLengthSqlTypes.has(sqlType)) {
        if (Number.isFinite(parameter?.length)) {
            return `${sqlType}(${parameter.length})`;
        }
        if (typeof parameter?.value === 'string') {
            return `${sqlType}(${Math.max(parameter.value.length, 1)})`;
        }
        if (Buffer.isBuffer(parameter?.value)) {
            return `${sqlType}(${Math.max(parameter.value.length, 1)})`;
        }
        return `${sqlType}(1)`;
    }
    if (sqlType === 'DECIMAL' || sqlType === 'NUMERIC') {
        if (Number.isFinite(parameter?.precision) && Number.isFinite(parameter?.scale)) {
            return `${sqlType}(${parameter.precision},${parameter.scale})`;
        }
        if (Number.isFinite(parameter?.precision)) {
            return `${sqlType}(${parameter.precision})`;
        }
    }
    if ((sqlType === 'DATETIME2' || sqlType === 'TIME' || sqlType === 'DATETIMEOFFSET') && Number.isFinite(parameter?.scale)) {
        return `${sqlType}(${parameter.scale})`;
    }
    return sqlType;
};

const toParameterDescriptor = (name, parameter) => {
    if (parameter && typeof parameter === 'object' && ('value' in parameter || 'type' in parameter)) {
        return { name: parameter.name || name, ...parameter };
    }
    return { name, value: parameter };
};

const getTvpPath = (table) => {
    if (table?.path) {
        return table.path;
    }
    if (table?.schema && table?.name) {
        return `[${table.schema}].[${table.name}]`;
    }
    if (table?.name) {
        return `[${table.name}]`;
    }
    return '[dbo].[UnknownTableType]';
};

const formatTvpParameter = (descriptor) => {
    const tvp = descriptor.value;
    const columnNames = (tvp.columns || []).map((column) => column.name);
    const rows = tvp.rows || [];
    const lines = [`DECLARE @${descriptor.name} ${getTvpPath(tvp)}`];
    if (columnNames.length === 0 || rows.length === 0) {
        return lines;
    }
    const columnsClause = columnNames.map((name) => `[${name}]`).join(', ');
    const columnIsUnicode = (tvp.columns || []).map((column) => {
        const typeName = column?.type?.type?.name || column?.type?.name;
        return typeName === 'NVarChar' || typeName === 'NChar' || typeName === 'NText';
    });
    const rowBatchSize = 100;
    for (let index = 0; index < rows.length; index += rowBatchSize) {
        const batchRows = rows.slice(index, index + rowBatchSize);
        const valuesClause = batchRows.map((row) => {
            const values = columnNames.map((_, colIndex) => stringifySqlValue(row[colIndex], columnIsUnicode[colIndex]));
            return `(${values.join(', ')})`;
        }).join(',\n');
        lines.push(`INSERT INTO @${descriptor.name} (${columnsClause}) VALUES\n${valuesClause};`);
    }
    return lines;
};

const formatSqlQueryForLog = ({ query, parameters } = {}) => {
    try {
        const params = parameters || {};
        const descriptors = Object.entries(params).map(([name, parameter]) => toParameterDescriptor(name, parameter));
        const tvpDescriptors = descriptors.filter((descriptor) => descriptor.value instanceof mssql.Table);
        const scalarDeclareLines = descriptors.filter((descriptor) => !(descriptor.value instanceof mssql.Table)).map((descriptor) => {
            const sqlType = getSqlTypeFromParameter(descriptor);
            const isUnicode = unicodeSqlTypes.has(sqlType.split('(')[0]);
            const sqlValue = stringifySqlValue(descriptor.value, isUnicode);
            return `DECLARE @${descriptor.name} ${sqlType} = ${sqlValue}`;
        });
        const tvpLines = tvpDescriptors.flatMap((descriptor) => formatTvpParameter(descriptor));
        const declareLines = [...tvpLines, ...scalarDeclareLines];
        if (declareLines.length === 0) {
            return query || '';
        }
        return `${declareLines.join('\n')}\n\n${query || ''}`;
    } catch {
        return query || '';
    }
};

const formatQueryForLog = ({ query, parameters, dialect = 'mssql' } = {}) => {
    return dialect === 'mssql' ? formatSqlQueryForLog({ query, parameters }) : (query || '');
};

const buildExecuteStatementForLog = ({ query, parameters } = {}) => {
    if (typeof query !== 'string' || !query.trim()) {
        return query || '';
    }
    if (/^\s*EXEC(?:UTE)?\b/i.test(query)) {
        return query;
    }
    if (!parameters || typeof parameters !== 'object') {
        return `EXEC ${query}`;
    }
    const bindings = Object.entries(parameters).map(([name, parameter]) => {
        const descriptor = toParameterDescriptor(name, parameter);
        const parameterName = descriptor.name || name;
        return `@${parameterName} = @${parameterName}`;
    });
    return bindings.length > 0 ? `EXEC ${query} ${bindings.join(', ')}` : `EXEC ${query}`;
};

const summarizeTvpParameter = (table) => ({
    type: getTvpPath(table),
    columns: (table?.columns || []).map((column) => column.name),
    rowCount: table?.rows?.length || 0
});

const normalizeValueForJsonLog = (value) => {
    if (typeof value === 'bigint') {
        return value.toString();
    }
    if (value instanceof Date) {
        return value.toISOString();
    }
    if (Buffer.isBuffer(value)) {
        return `0x${value.toString('hex')}`;
    }
    if (value === null || value === undefined || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }
    const seen = new WeakSet();
    try {
        const serialized = JSON.stringify(value, (_, currentValue) => {
            if (typeof currentValue === 'bigint') {
                return currentValue.toString();
            }
            if (typeof currentValue === 'function' || typeof currentValue === 'symbol') {
                return '[Unserializable]';
            }
            if (currentValue && typeof currentValue === 'object') {
                if (seen.has(currentValue)) {
                    return '[Circular]';
                }
                seen.add(currentValue);
            }
            return currentValue;
        });
        if (serialized === undefined) {
            return '[Unserializable]';
        }
        return JSON.parse(serialized);
    } catch {
        return '[Unserializable]';
    }
};

const summarizeParametersForLog = (parameters) => {
    if (!parameters || typeof parameters !== 'object') {
        return parameters;
    }
    return Object.fromEntries(Object.entries(parameters).map(([name, parameter]) => {
        const descriptor = toParameterDescriptor(name, parameter);
        const parameterName = descriptor.name || name;
        if (descriptor.value instanceof mssql.Table) {
            return [parameterName, summarizeTvpParameter(descriptor.value)];
        }
        if (parameter && typeof parameter === 'object' && ('value' in parameter || 'type' in parameter)) {
            return [parameterName, { ...parameter, name: parameterName, value: normalizeValueForJsonLog(descriptor.value) }];
        }
        return [parameterName, normalizeValueForJsonLog(descriptor.value)];
    }));
};

const getRequestDialect = (request) => {
    if (request?._sqlDialect) {
        return request._sqlDialect;
    }
    // Fallback for older/custom request objects that do not set _sqlDialect:
    // MySQL requests in this codebase carry plain `params`, while MSSQL requests carry `parameters`.
    return Object.prototype.hasOwnProperty.call(request || {}, 'params') ? 'mysql' : 'mssql';
};

// Shared across module copies and invisible to JSON/pino serialization.
const errorLogged = Symbol.for('dframework.errorLogged');

/** Marks an error the SQL adapters already logged with its query and parameters. */
const markErrorLogged = err => {
    if (err && typeof err === 'object') err[errorLogged] = true;
    return err;
};

/** True when a SQL adapter already logged this error, so a global error handler can skip it. */
const isErrorLogged = err => Boolean(err?.[errorLogged]);

const createQueryLogger = function ({ queryLogThreshold, timeoutLogLevel, logger, dialect = 'mssql' }) {
    return async function ({ query, start, end = Date.now(), parameters }) {
        const queryDurationInMs = (end - start);
        if (queryDurationInMs > queryLogThreshold) {
            try {
                const logFunction = logger?.[timeoutLogLevel];
                if (typeof logFunction !== 'function') {
                    return;
                }
                const formattedQuery = formatQueryForLog({ query, parameters, dialect });
                const parametersForLog = summarizeParametersForLog(parameters);
                logFunction.call(
                    logger,
                    { query, duration: `${queryDurationInMs}ms`, durationMs: queryDurationInMs, parameters: parametersForLog, formattedQuery, dialect },
                    `SQL query duration ${queryDurationInMs}ms`
                );
            } catch {
                // Never let logging failures affect query execution.
            }
        }
    };
};


// Map custom operators to SQL standard
const normalizeOperatorMap = {
    'is': 'IS NULL',
    'is not': 'IS NOT NULL',
    'is null': 'IS NULL',
    'isnull': 'IS NULL',
    'is not null': 'IS NOT NULL',
    'isnotnull': 'IS NOT NULL',
    'datetime': 'BETWEEN',  // Convert DATETIME to BETWEEN for date ranges
};


class Sql {

    logger = logger;

    dataTypes = {
        string: mssql.VarChar,
        date: mssql.DateTime2,
        integer: mssql.Int,
        boolean: mssql.Bit,
        withDecimals: [mssql.Decimal, mssql.Float, mssql.Money, mssql.SmallMoney],
        numeric: [mssql.TinyInt, mssql.SmallInt, mssql.Int, mssql.BigInt, mssql.Decimal, mssql.Float, mssql.Money, mssql.SmallMoney]
    };

    /**
     * Normalizes filter operators to SQL standard format.
     * Maps custom/frontend operators to standard SQL operators that DFramework understands.
     * Case-insensitive matching to handle variations in operator naming.
     *
     * @param {string} operator - The operator to normalize
     * @returns {string} - Normalized SQL operator
     */
    normalizeOperator(operator) {
        if (!operator) return '=';

        // Normalize to lowercase and trim for consistent mapping
        const normalized = operator.toLowerCase().trim();

        return normalizeOperatorMap[normalized] || operator;
    }

    /**
     * Builds a WHERE fragment for IS / IS NOT on a string column.
     *
     * "Is empty" has to match both NULL and '' to mean what users expect of a text column; other
     * column types only need the NULL check, so those return null and take the normal operator path.
     * Explicit IS NULL / IS NOT NULL operators also keep their normal NULL-only semantics.
     *
     * @param {Object} options
     * @param {string} options.fieldName - The (optionally qualified) column to test.
     * @param {string} options.operator - Filter operator, e.g. 'IS', 'IS NOT'.
     * @param {string} options.type - Column type; only 'string' produces a fragment.
     * @returns {{statement: string}|null} A where-fragment, or null when the normal path applies.
     */
    buildIsEmptyStatement({ fieldName, operator, type } = {}) {
        const normalizedType = (type ?? '').toString().toLowerCase();
        if (normalizedType !== 'string') {
            return null;
        }
        const normalizedOperator = (operator ?? '').toString().trim().toUpperCase();
        if (normalizedOperator === 'IS') {
            return { statement: `(${fieldName} IS NULL OR ${fieldName} = '')` };
        }
        if (normalizedOperator === 'IS NOT') {
            return { statement: `(${fieldName} IS NOT NULL AND ${fieldName} != '')` };
        }
        return null;
    }

    parameterPrefix = "@";
    forceCaseInsensitive = false;
    /**
     * Controls how case-insensitive WHERE clause conditions are built when
     * `forceCaseInsensitive` is true.
     *
     * - `'upper'` (default): wraps the field in `UPPER()` and uppercases the value.
     * - `'ilike'`: uses the `ILIKE` / `NOT ILIKE` infix operator (e.g. PostgreSQL).
     *   The value is left unchanged and the field is not wrapped.
     * - `'ilike-fn'`: uses the `ILIKE(field, value) = 1` / `= 0` function-call syntax
     *   (e.g. StarRocks). The value is left unchanged and the field is not wrapped.
     *   StarRocks only folds ASCII in this function and never matches a pattern
     *   holding multi-byte text, so prefer `'regexp-i'` there.
     * - `'regexp-i'`: for StarRocks. ASCII-only values keep the `UPPER()` +
     *   `LIKE`/`=` form; values holding multi-byte text switch to
     *   `field REGEXP {param}` with an `(?is)`-prefixed pattern, which is the
     *   only StarRocks construct that folds case for non-ASCII text.
     * - A custom function `({ fieldName, value, operator, type, sqlType }) => ({ fieldName, value, operator })`:
     *   full control over the transformation for any database dialect.
     *   Return `{ statementTemplate, value }` where `statementTemplate` is a SQL fragment
     *   containing `{param}` as a placeholder for the bound parameter name (e.g. `@Name`).
     */
    caseInsensitiveMode = 'upper';
    /**
     * Optional map of logical column names to shadow column names used in ORDER BY.
     * Shadow columns are pre-computed (e.g. lower-cased and indexed) variants of a
     * column that enable efficient case-insensitive sorting.
     *
     * Example: `{ FullName: 'FullName_Shadow' }` will rewrite
     * `ORDER BY FullName ASC` → `ORDER BY FullName_Shadow ASC`.
     */
    shadowColumns = null;
    /**
     * Controls whether ORDER BY sort fields are wrapped in a case-normalising function.
     *
     * - `false` (default): sort fields are used as-is — no wrapping is applied.
     * - `true` or `'upper'`: sort fields are wrapped with `UPPER()`.
     *   e.g. `ORDER BY Name ASC` → `ORDER BY UPPER(Name) ASC`.
     * - A custom function `(fieldName) => string`: returns the wrapped expression for any dialect.
     */
    caseInsensitiveOrderBy = false;
    insertedIdStatement = "SELECT SCOPE_IDENTITY() AS Id;";
    inOperatorStrategy = inOperatorStrategies.INNER_JOIN;
    binaryColumnSuffix = "_Binary";
    _tvpAliasCounter = 0;

    /**
     * Optional, developer-supplied column type overrides used by schema-driven
     * type resolution (see `resolveColumnSqlType`). Keyed by table name (e.g.
     * `"dbo.Users"` or `"Users"`), then column name, e.g.:
     * `{ "dbo.Users": { Age: { sqlType: mssql.TinyInt }, IsActive: { sqlType: mssql.Bit } } }`.
     * Checked before the auto-discovered/cached schema and before falling back
     * to value-based inference. No DB round trip is needed for entries here.
     */
    schemaTypes = null;
    /**
     * When true, `discoverColumnTypes`/`resolveColumnSqlType` will query
     * `INFORMATION_SCHEMA.COLUMNS` to auto-discover a table's real column
     * types the first time it's needed, caching the result in `_schemaCache`.
     * Off by default: discovery requires a DB round trip and `tableName`
     * context that not every call site provides.
     */
    schemaDrivenTypes = false;
    _schemaCache = new Map();

    async setConfig({ logger, timeoutLogLevel = "info", queryLogThreshold = 1000, forceCaseInsensitive, inOperatorStrategy = inOperatorStrategies.INNER_JOIN, caseInsensitiveMode, shadowColumns, caseInsensitiveOrderBy, schemaTypes, schemaDrivenTypes, ...config } = {}) {
        if (logger) {
            this.logger = logger;
        }
        this.queryLogThreshold = queryLogThreshold;
        this.timeoutLogLevel = timeoutLogLevel;
        this.forceCaseInsensitive = forceCaseInsensitive;
        this.inOperatorStrategy = inOperatorStrategy;
        if (caseInsensitiveMode !== undefined) {
            this.caseInsensitiveMode = caseInsensitiveMode;
        }
        if (shadowColumns !== undefined) {
            this.shadowColumns = shadowColumns;
        }
        if (caseInsensitiveOrderBy !== undefined) {
            this.caseInsensitiveOrderBy = caseInsensitiveOrderBy;
        }
        if (schemaTypes !== undefined) {
            this.schemaTypes = schemaTypes;
        }
        if (schemaDrivenTypes !== undefined) {
            this.schemaDrivenTypes = schemaDrivenTypes;
        }
        this.pool = await this.createPoolConnection(config);
    }

    /**
     * Normalizes a table name (`"dbo.Users"`, `"Users"`, `"[dbo].[Users]"`, and
     * fully/partially qualified `"MyDb.dbo.Users"` / `"Server.MyDb.dbo.Users"`)
     * to a `{ schema, name, key }` triple used to key the schema cache and query
     * INFORMATION_SCHEMA consistently regardless of how the caller wrote it.
     * The last segment is always the table name and the one before it (if any)
     * is the schema, matching SQL Server's [server].[database].[schema].[object]
     * naming - any leading server/database segments are discarded since
     * INFORMATION_SCHEMA.COLUMNS is queried against the current database.
     */
    _parseTableName(tableName) {
        const unquoted = tableName.replace(/[[\]]/g, '');
        const parts = unquoted.split('.');
        const name = parts.pop();
        const schema = parts.length > 0 ? parts.pop() : 'dbo';
        return { schema, name, key: `${schema}.${name}` };
    }

    /**
     * Queries INFORMATION_SCHEMA.COLUMNS for `tableName` and caches the
     * discovered column -> mssql sqlType map. Safe to call repeatedly; results
     * are cached per table for the lifetime of this Sql instance.
     * Callers can prewarm this (e.g. at startup) so hot-path calls to
     * `resolveColumnSqlType` get exact column types without ever awaiting a
     * DB round trip inline.
     */
    async discoverColumnTypes(tableName) {
        const { schema, name, key } = this._parseTableName(tableName);
        if (this._schemaCache.has(key)) {
            return this._schemaCache.get(key);
        }
        const request = this.createRequest();
        request.input('schema', mssql.VarChar(128), schema);
        request.input('tableName', mssql.VarChar(128), name);
        const result = await request.query(
            `SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE
             FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @tableName`
        );
        const columns = {};
        for (const row of result.recordset) {
            const keyword = row.DATA_TYPE.toUpperCase();
            const ctor = sqlKeywordToMssqlCtor[keyword];
            if (!ctor) {
                continue;
            }
            if (maxLengthSqlTypes.has(keyword) || inferredLengthSqlTypes.has(keyword)) {
                const length = row.CHARACTER_MAXIMUM_LENGTH === -1 ? mssql.MAX : row.CHARACTER_MAXIMUM_LENGTH;
                columns[row.COLUMN_NAME] = ctor(length);
            } else if (keyword === 'DECIMAL' || keyword === 'NUMERIC') {
                columns[row.COLUMN_NAME] = ctor(row.NUMERIC_PRECISION, row.NUMERIC_SCALE);
            } else {
                columns[row.COLUMN_NAME] = ctor;
            }
        }
        this._schemaCache.set(key, columns);
        return columns;
    }

    /**
     * Drops cached discovered column types so the next `resolveColumnSqlType`/
     * `discoverColumnTypes` call re-queries INFORMATION_SCHEMA. Omit
     * `tableName` to clear the entire cache (e.g. after a schema migration).
     */
    clearSchemaCache(tableName) {
        if (tableName) {
            this._schemaCache.delete(this._parseTableName(tableName).key);
        } else {
            this._schemaCache.clear();
        }
    }

    /**
     * Resolves the sqlType to bind for `columnName` on `tableName`, in
     * priority order: the static `schemaTypes` override map (no DB access) ->
     * the discovered/cached schema (cache read only - never blocks on a DB
     * round trip; call `discoverColumnTypes` ahead of time to warm it) ->
     * value-based inference (`inferDefaultSqlType`) as the always-available fallback.
     * This is the only path that can safely produce Bit/TinyInt/SmallInt or an
     * exact Decimal(p,s) derived from the real column, since those can't be
     * guessed reliably from a single JS value (see `inferDefaultSqlType`).
     */
    resolveColumnSqlType({ tableName, columnName, value }) {
        if (tableName) {
            const parsed = this._parseTableName(tableName);
            const staticOverride = this.schemaTypes?.[tableName]?.[columnName]
                || this.schemaTypes?.[parsed.key]?.[columnName]
                || this.schemaTypes?.[parsed.name]?.[columnName];
            if (staticOverride) {
                return staticOverride.sqlType || staticOverride;
            }
            if (this.schemaDrivenTypes) {
                const cached = this._schemaCache.get(parsed.key);
                if (cached && cached[columnName]) {
                    return cached[columnName];
                }
            }
        }
        return this.inferDefaultSqlType(value);
    }

    /**
     * Infers the sqlType to bind for a single value when the caller supplied
     * none. Dialect-specific: this default (mssql-flavored - Int/BigInt split,
     * ASCII-aware VarChar/NVarChar, bucketed Decimal precision/scale, see
     * `lib/sql-type-inference.js`) is correct for `mssql`. Subclasses for other
     * dialects (e.g. `Mysql`) override this, since drivers like `mysql2` don't
     * need - and shouldn't receive - mssql type constructors.
     */
    inferDefaultSqlType(value) {
        return inferSqlType(value);
    }

    /**
     * Batch/TVP variant of `inferDefaultSqlType`: infers one shared sqlType
     * for an array of values (e.g. an IN list or TVP column), scanning every
     * value rather than just the first. See `inferDefaultSqlType` for why this
     * is overridable per dialect.
     */
    inferDefaultBatchSqlType(values) {
        return inferBatchSqlType(values);
    }

    async createPoolConnection(config) {
        if (config) {
            return await new mssql.ConnectionPool(config).connect();
        }
        else {
            return null;
        }
    }

    allowTvp = true;

    buildParameterName(paramName) {
        return "@" + paramName;
    }

    /**
     * Finds the first match of a token pattern at depth 0 (outermost level),
     * accounting for nested parentheses, quoted text/identifiers, and SQL comments.
     * @param {string} text - The text to search in
     * @param {RegExp} tokenPattern - The regex pattern to match
     * @param {number} startIndex - The index to start searching from (default: 0)
     * @returns {number} The index of the first match at depth 0, or -1 if not found
     */
    findOutermostToken(text, tokenPattern, startIndex = 0) {
        let depth = 0;
        // Match quoted/comment text before parentheses or keywords so their contents
        // cannot change nesting depth or supply a false clause boundary.
        const sqlTokens = /'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:\]\]|[^\]])*\]|--[^\r\n]*|\/\*|\(|\)/;
        const combinedRegex = new RegExp(`${sqlTokens.source}|${tokenPattern.source}`, 'gi');
        let match;
        while ((match = combinedRegex.exec(text)) !== null) {
            const token = match[0];
            if (token === '/*') {
                // SQL Server permits nested block comments.
                const comments = /\/\*|\*\//g;
                comments.lastIndex = combinedRegex.lastIndex;
                let commentDepth = 1;
                let delimiter;
                while (commentDepth && (delimiter = comments.exec(text)) !== null) {
                    commentDepth += delimiter[0] === '/*' ? 1 : -1;
                }
                if (commentDepth) return -1;
                combinedRegex.lastIndex = comments.lastIndex;
            } else if (token === '(') depth++;
            else if (token === ')') depth--;
            else if (/^['"`\[]|^--/.test(token)) continue;
            else if (depth === 0 && match.index >= startIndex) return match.index;
        }
        return -1;
    }

    /**
     * Gets the next unique TVP alias to avoid table name conflicts
     * @returns {string} Unique alias like "_tvp1", "_tvp2", etc.
     */
    getNextTvpAlias() {
        return `_tvp${++this._tvpAliasCounter}`;
    }

    /**
     * Runs a SQL query and returns the result
     * @param {Object} config - Configuration object
     * @param {Object} config.request - SQL request object with parameters
     * @param {string} config.type - Query type: "query" or "execute"
     * @param {string} config.query - SQL query string
     * @returns {Promise<{success: boolean, data?: any, err?: Error}>} Result object
     * @important Always check the `success` flag before using the result data.
     * When success is false, the `err` property contains the error details.
     */
    async runQuery({ request, type = "query", query }) {
        try {
            if (util.useSqlParameterLength) {
                const { sqlParameterLength } = util;
                for (const parameter of Object.values(request.parameters)) {
                    switch (parameter.type) {
                        case mssql.VarChar:
                            if (isNaN(parameter.length)) {
                                parameter.length = parameter.value?.length <= sqlParameterLength.varchar ? sqlParameterLength.varchar : mssql.MAX;
                            }
                            break;
                        case mssql.NVarChar:
                            if (isNaN(parameter.length)) {
                                parameter.length = parameter.value?.length <= sqlParameterLength.nvarchar ? sqlParameterLength.nvarchar : mssql.MAX;
                            }
                            break;
                        case mssql.Decimal:
                            if (isNaN(parameter.scale)) {
                                parameter.scale = sqlParameterLength.decimal_scale;
                            }
                            if (isNaN(parameter.precision)) {
                                parameter.precision = sqlParameterLength.decimal_precision;
                            }
                            break;
                    }
                }
            }

            const startTime = Date.now();
            const result = await request[type](query);
            this.logSlowQuery({ startTime, query, type, request });
            return { success: true, data: result.recordset, ...result };
        } catch (err) {
            const loggerToUse = request._logger || this.logger;
            const errorLog = loggerToUse?.error;
            if (typeof errorLog === 'function') {
                try {
                    const rawParameters = request.parameters || request.params;
                    const dialect = getRequestDialect(request);
                    const queryForLog = dialect === 'mssql' && type === 'execute'
                        ? buildExecuteStatementForLog({ query, parameters: rawParameters })
                        : query;
                    const parameters = summarizeParametersForLog(rawParameters);
                    const formattedQuery = formatQueryForLog({ query: queryForLog, parameters: rawParameters, dialect });
                    errorLog.call(loggerToUse, { err, type, query, parameters, formattedQuery }, 'SQL query failed');
                    markErrorLogged(err);
                } catch {
                    try {
                        errorLog.call(loggerToUse, { err, type }, 'SQL query failed');
                        markErrorLogged(err);
                    } catch {
                        // Never let logging failures affect query execution.
                    }
                }
            }
            return { success: false, err, data: {} };
        }
    }

    logSlowQuery({ startTime, query, type, request }) {
        const executionTime = Date.now() - startTime;
        if (executionTime > maxQueryTime) { // 500 milliseconds
            const loggerToUse = request._logger || this.logger;
            try {
                if (typeof loggerToUse?.warn !== 'function') {
                    return;
                }
                const parameters = request.parameters || request.params;
                const dialect = getRequestDialect(request);
                const queryForLog = dialect === 'mssql' && type === 'execute'
                    ? buildExecuteStatementForLog({ query, parameters })
                    : query;
                const formattedQuery = formatQueryForLog({ query: queryForLog, parameters, dialect });
                const parametersForLog = summarizeParametersForLog(parameters);
                loggerToUse.warn(
                    { query, type, executionTime: `${executionTime}ms`, executionTimeMs: executionTime, parameters: parametersForLog, formattedQuery, dialect },
                    `Query execution exceeded ${maxQueryTime} milliseconds (${executionTime}ms) [${type}]`
                );
            } catch {
                // Never let logging failures affect query execution.
            }
        }
    }

    async getQuery(query) {
        if (query.endsWith(".sql")) {
            query = (await fs.readFile(query)).toString();
        }
        return query;
    }

    /**
     * Executes a SQL query from a file or inline query string
     * @param {string} query - Query file path (ending in .sql) or query string
     * @param {Object} options - Query parameters
     * @returns {Promise<{success: boolean, data?: any, err?: Error}>} Result object
     * @important Always check the `success` flag before using the result data.
     * When success is false, the `err` property contains the error details.
     * @example
     * const result = await sql.query('SELECT * FROM Users WHERE Id = @Id', { Id: 1 });
     * if (result.success) {
     *   console.log(result.data);
     * } else {
     *   console.error('Query failed:', result.err);
     * }
     */
    async query(query, options) {
        const result = await this.execute({ query, ...options });
        if (result.err) {
            throw result.err;
        }
        return result.data;
    }

    /**
     *
     * @param {Object} config
     * @param {Object} config.request - sql request
     * @param {String} config.fieldName - field name - defaults to paramName
     * @param {String} config.paramName - parameter name - used as prefix
     * @param {String} config.operator - operator - defaults to "=" ("=" or "!=" or "in" or "not in")
     * @param {String} config.sqlType - sql type - defaults to this.dataTypes.integer. Use something like this.dataTypes.string for string
     * @param {Array} config.values - array of values - if passed as a string, values are split based on ","
     * @param {('innerJoin'|'exists'|'in')} config.strategy - override the default inOperatorStrategy (use enums.inOperatorStrategies constants)
     * @returns
     */
    in({ request, fieldName, paramName, values, ignoreZero = false, sqlType = this.dataTypes.integer, operator = "=", useTvp = false, tvpType, tvpColumnName, useSequence = true, strategy }) {
        if (typeof values === 'string') {
            values = values.split(',');
        }
        fieldName = fieldName || paramName;
        const paramNames = [];
        const { buildParameterName, dataTypes, allowTvp } = this;
        const isNumeric = dataTypes.numeric.includes(sqlType);
        const hasDecimals = dataTypes.withDecimals.includes(util.normalizeSqlType(sqlType)); // checking with SQL type only, regardless we have the scale and precision
        let tvp, tvpColumnType = mssql.Int;
        
        // Use provided strategy or fall back to instance strategy
        const operatorStrategy = strategy || this.inOperatorStrategy;
        
        // Validate strategy using enum values
        const validStrategies = Object.values(inOperatorStrategies);
        if (!validStrategies.includes(operatorStrategy)) {
            throw new Error(`Invalid inOperatorStrategy: ${operatorStrategy}. Must be one of: ${validStrategies.join(', ')}`);
        }
        
        if (useTvp) {
            if (!allowTvp) {
                throw new Error("TVP not allowed");
            }
            if (!tvpType) {
                if (isNumeric && !hasDecimals) {
                    tvpType = "dbo.IntList";
                    tvpColumnName = "Value";
                    tvpColumnType = mssql.Int;
                } else if (hasDecimals) {
                    tvpType = "dbo.DecimalList";
                    tvpColumnName = "Value";
                    // Prefer the caller-provided decimal type (with its precision/scale) when available.
                    // Fall back to DECIMAL(18,2) to preserve existing behavior.
                    if (sqlType && (sqlType.precision || sqlType.scale || sqlType.type === mssql.Decimal)) {
                        tvpColumnType = sqlType;
                    } else {
                        tvpColumnType = mssql.Decimal(18, 2);
                    }
                } else if (!isNumeric) {
                    tvpType = "dbo.StringList";
                    tvpColumnName = "Value";
                    tvpColumnType = mssql.VarChar(500);
                    useSequence = false;
                } else {
                    throw new Error(`tvpType is required`);
                }
            }
            if (!tvpColumnName) {
                throw new Error(`tvpColumnName is required`);
            }
            tvp = new mssql.Table(tvpType);
            tvp.columns.add(tvpColumnName, tvpColumnType, { nullable: false });
            if (useSequence) {
                tvp.columns.add('Sequence', mssql.Int, { nullable: false });
            }
        }
        for (let i = 0; i < values.length; i++) {
            let value = values[i];
            if (isNumeric) {
                if (typeof value === 'string') {
                    value = value.trim();
                    if (value.length > 0) {
                        // BigInt values go through BigInt() rather than Number() - beyond
                        // Number.MAX_SAFE_INTEGER, Number() silently rounds the value
                        // (e.g. a large numeric ID), which would bind the wrong parameter.
                        if (sqlType === mssql.BigInt) {
                            try {
                                value = BigInt(value);
                            } catch {
                                throw new Error(`Invalid value ${value} for ${paramName}`);
                            }
                        } else {
                            const numericValue = Number(value);
                            if (Number.isNaN(numericValue)) {
                                throw new Error(`Invalid value ${value} for ${paramName}`);
                            }
                            value = numericValue;
                        }
                    } else {
                        continue;
                    }
                } else if (typeof value === 'bigint') {
                    // Only mssql.BigInt should receive a raw bigint; other numeric types coerce to Number when safe.
                    if (sqlType !== mssql.BigInt) {
                        if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
                            throw new Error(`Value ${value} for ${paramName} exceeds the safe range for ${util.normalizeSqlType(sqlType)}`);
                        }
                        value = Number(value);
                    }
                } else if (typeof value !== 'number') {
                    throw new Error(`Invalid value type: ${typeof value} `);
                }
                if (ignoreZero && (value === 0 || value === 0n)) {
                    continue;
                }
            }
            if (useTvp) {
                const row = useSequence ? [value, i] : [value];
                tvp.rows.add(...row);
            } else {
                const entryParamName = `${paramName}_${i}`;
                request.input(entryParamName, sqlType, value);
                paramNames.push(buildParameterName(entryParamName));
            }
        }

        if (operator === '=') {
            operator = "IN";
        } else if (operator === '!=') {
            operator = "NOT IN";
        }

        let statement;
        if (useTvp) {
            request.input(paramName, tvp);
            const tableAlias = this.getNextTvpAlias();
            const parameterName = buildParameterName(paramName);
            
            // Generate statement based on strategy
            if (operatorStrategy === inOperatorStrategies.INNER_JOIN && operator === 'IN') {
                statement = `INNER JOIN ${parameterName} AS ${tableAlias} ON ${fieldName} = ${tableAlias}.${tvpColumnName}`;
            } else if (operatorStrategy === inOperatorStrategies.EXISTS || (operatorStrategy === inOperatorStrategies.INNER_JOIN && operator === 'NOT IN')) {
                // For EXISTS strategy or INNER_JOIN with NOT IN, use EXISTS/NOT EXISTS
                const existsOperator = operator === 'IN' ? 'EXISTS' : 'NOT EXISTS';
                statement = `${existsOperator} (SELECT 1 FROM ${parameterName} AS ${tableAlias} WHERE ${fieldName} = ${tableAlias}.${tvpColumnName})`;
            } else {
                // Default to IN/NOT IN operator
                statement = `${fieldName} ${operator} (SELECT ${tvpColumnName} FROM ${parameterName})`;
            }
            
            return { paramNames: [paramName], values: [tvp], statement, alias: tableAlias };
        }

        // For non-TVP scenarios (individual parameters) - use derived tables for innerJoin and exists strategies
        if (operatorStrategy === inOperatorStrategies.INNER_JOIN && operator === 'IN') {
            const tableAlias = this.getNextTvpAlias();
            const valuesList = paramNames.map(p => `SELECT ${p} AS Value`).join(' UNION ALL ');
            statement = `INNER JOIN (${valuesList}) AS ${tableAlias} ON ${fieldName} = ${tableAlias}.Value`;
        } else if (operatorStrategy === inOperatorStrategies.EXISTS || (operatorStrategy === inOperatorStrategies.INNER_JOIN && operator === 'NOT IN')) {
            // For EXISTS strategy or INNER_JOIN with NOT IN, use EXISTS/NOT EXISTS with derived tables
            const tableAlias = this.getNextTvpAlias();
            const valuesList = paramNames.map(p => `SELECT ${p} AS Value`).join(' UNION ALL ');
            const existsOperator = operator === 'IN' ? 'EXISTS' : 'NOT EXISTS';
            statement = `${existsOperator} (SELECT 1 FROM (${valuesList}) AS ${tableAlias} WHERE ${fieldName} = ${tableAlias}.Value)`;
        } else {
            // Default to IN/NOT IN operator
            statement = `${fieldName} ${operator} (${paramNames.join(', ')})`;
        }
        
        return { paramNames, values, statement };
    }

    /**
     *
     * @param {Object} config
     * @param {Object} config.request - sql request
     * @param {String} config.fieldName - field name - defaults to paramName
     * @param {String} config.paramName - parameter name - used as prefix
     * @param {String} config.operator - operator - defaults to "=" ("=" or "!=" or "in" or "not in")
     * @param {String} config.sqlType - sql type - determines based on values if not specified
     * @param {Array} config.values - array of values - if passed as a string, values are split based on ","
     * @returns
     */
    between({ request, fieldName, paramName, values, ignoreZero = false, sqlType, operator = "between", useTvp = false, tvpType, tvpColumnName }) {
        const { buildParameterName } = this;
        if (typeof values === 'string') {
            values = values.split(',');
        }
        if (sqlType === undefined || sqlType === null) {
            // Between only ever binds two bounds of the same shape, so
            // single-value inference (rather than the batch scan used for
            // IN/TVP) is sufficient here.
            sqlType = this.inferDefaultSqlType(values[0]);
        }
        fieldName = fieldName || paramName;
        const paramNames = [];
        if (values.length !== 2) {
            throw new Error(`Between operator supports only 2 values, found ${values.length}`);
        }
        for (let i = 0; i < values.length; i++) {
            const value = values[i];
            const entryParamName = `${paramName}_${i}`;
            request.input(entryParamName, sqlType, value);
            paramNames.push(buildParameterName(entryParamName));
        }

        const statement = `${fieldName} ${operator} ${paramNames[0]} AND ${paramNames[1]}`;
        return { paramNames, values, statement }
    }

    /**
     * Creates Table Value Parameter
     * @param {*} config Configuration
     * @param {Array} config.values - array of values
     * @param {Object} config.request - sql request (optional)
     * @param {String} config.paramName - parameter name (optional)
     * @param {Object} config.columnTypes - column types
     * @param {String} config.tableType - table type (optional)
     * @returns {sql.Table} Table Value Parameter
     */
    createTVP({ values, request, paramName, columnTypes, tableType }) {
        const returnValue = tableType ? new mssql.Table(tableType) : new mssql.Table();
        if (!values?.length) {
            return returnValue;
        }
        const keys = Object.keys(values[0]);
        const isSupportedValue = (value) => value === null || value === undefined ||
            (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'bigint' || typeof value === 'string' ||
            typeof value === 'boolean' || value instanceof Date || Buffer.isBuffer(value);
        if (!columnTypes) {
            // Scan every row (not just the first) so a later row with a
            // fractional number, longer string, or non-ASCII content isn't
            // truncated by a type inferred from an earlier, narrower row.
            // Single pass over values building all column arrays together,
            // rather than a separate values.map()+find() pass per column,
            // which would scan the whole table once per column.
            const columnValues = {};
            for (const key of keys) {
                columnValues[key] = new Array(values.length);
            }
            for (let i = 0; i < values.length; i++) {
                const row = values[i];
                for (const key of keys) {
                    const value = row[key];
                    if (!isSupportedValue(value)) {
                        throw new Error(`Invalid type for ${key}: ${typeof value}`);
                    }
                    columnValues[key][i] = value;
                }
            }
            columnTypes = {};
            for (const key of keys) {
                columnTypes[key] = this.inferDefaultBatchSqlType(columnValues[key]);
            }
        }
        for (const columnName in columnTypes) {
            returnValue.columns.add(columnName, columnTypes[columnName]);
        }
        for (const value of values) {
            const rowValues = [];
            for (const columnName in columnTypes) {
                rowValues.push(value[columnName]);
            }
            returnValue.rows.add(...rowValues);
        }

        if (request && paramName) {
            request.input(paramName, returnValue);
        }

        return returnValue;
    }

    /**
     * Creates an IntList Table-Valued Parameter (TVP) and optionally binds it to a request
     * 
     * @function createIntListTVP
     * @param {Object} params - Configuration object
     * @param {number[]} params.values - Array of integer values to populate the TVP
     * @param {mssql.Request} [params.request] - Optional mssql Request object to bind the TVP to
     * @param {string} [params.paramName] - Optional parameter name for binding to the request (required if request is provided)
     * 
     * @returns {mssql.Table} The configured TVP table with columns [Value: int, Sequence: int]
     * 
     * @description
     * Creates a Table-Valued Parameter matching the SQL Server type 'dbo.IntList'.
     * Each value is assigned an auto-incrementing sequence number starting from 1.
     * If both request and paramName are provided, the TVP is automatically bound to the request as an input parameter.
     * 
     * @example
     * // Create TVP without binding
     * const tvp = createIntListTVP({ values: [10, 20, 30] });
     * 
     * @example
     * // Create and bind TVP to request
     * const request = DFramework.sql.createRequest();
     * createIntListTVP({ 
     *   values: [100, 200, 300], 
     *   request: request, 
     *   paramName: 'IntListParam' 
     * });
     * SELECT 1 FROM @IntListParam;
     * await DFramework.sql.runQuery({ request, type: "query", query });
     * 
     * @throws {Error} May throw if values array contains non-integer values
     * 
     * @sqltype Matches SQL Server type: CREATE TYPE [dbo].[IntList] AS TABLE([Value] [int] NOT NULL, [Sequence] [int] NOT NULL)
     */
    createIntListTVP({ values, request, paramName }) {
        const table = new mssql.Table('dbo.IntList');
        table.columns.add('Value', mssql.Int, { nullable: false });
        table.columns.add('Sequence', mssql.Int, { nullable: false });
        // Add rows with auto-incrementing sequence
        values.forEach((value, index) => {
            table.rows.add(value, index + 1);
        });
        if (request && paramName) {
            request.input(paramName, table);
        }
        return table;
    }

    /**
     * Creates a StringList Table-Valued Parameter (TVP) and optionally binds it to a request
     * 
     * @function createStringListTVP
     * @param {Object} params - Configuration object
     * @param {string[]} params.values - Array of string values to populate the TVP (max length 500 characters each)
     * @param {mssql.Request} [params.request] - Optional mssql Request object to bind the TVP to
     * @param {string} [params.paramName] - Optional parameter name for binding to the request (required if request is provided)
     * 
     * @returns {mssql.Table} The configured TVP table with column [Value: varchar(500)]
     * 
     * @description
     * Creates a Table-Valued Parameter matching the SQL Server type 'dbo.StringList'.
     * Each string value is added as a separate row in the TVP with a maximum length of 500 characters.
     * If both request and paramName are provided, the TVP is automatically bound to the request as an input parameter.
     * 
     * @example
     * // Create TVP without binding
     * const tvp = createStringListTVP({ values: ['Item 1', 'Item 2', 'Item 3'] });
     * 
     * @example
     * // Create and bind TVP to request
     * const request = DFramework.sql.createRequest();
     * createStringListTVP({ 
     *   values: ['Product A', 'Product B', 'Product C'], 
     *   request: request, 
     *   paramName: 'StringListParam' 
     * });
     * SELECT 1 FROM @StringListParam
     * await DFramework.sql.runQuery({ request, type: "query", query });
     * 
     * @throws {Error} May throw if values exceed 500 characters or contain invalid data types
     * 
     * @sqltype Matches SQL Server type: CREATE TYPE [dbo].[StringList] AS TABLE([Value] [varchar](500) NOT NULL)
     */
    createStringListTVP({ values, request, paramName }) {
        const table = new mssql.Table('dbo.StringList');
        table.columns.add('Value', mssql.VarChar(500), { nullable: false });
        table.rows.add(values);
        if (request && paramName) {
            request.input(paramName, table);
        }
        return table;
    }

    /**
     * Normalizes (decompresses/parses) specified columns in a result set.
     *
     * For compressed column types (`gzip`, `gzipJson`), the method first checks whether
     * a suffixed column name exists in the row (e.g. `"Memo_Binary"` when the logical
     * column is `"Memo"`). If it does, the suffixed column is decompressed/parsed, the
     * result is written to the logical column name, and the suffixed column is removed.
     * The suffix is controlled by the `binaryColumnSuffix` instance property (default `"_Binary"`).
     *
     * @param {Array<Object>} rows - Array of row objects from a SQL result set
     * @param {Object} columns - Map of column names to their types. Supported types from enums.columnTypes:
     *   - `gzip`: decompress gzipped binary/Buffer column to a string
     *   - `gzipJson`: decompress gzipped binary/Buffer column and parse as JSON
     *   - `json`: parse column value as JSON
     * @returns {Array<Object>} - The same rows array, with specified columns transformed in place
     * @example
     * const { columnTypes } = enums;
     * // Row contains { Memo_Binary: <Buffer>, Name: 'Alice' }
     * // After normalizeColumns: { Memo: 'hello', Name: 'Alice' }
     * sql.normalizeColumns(rows, {
     *   Memo: columnTypes.gzip,
     *   config: columnTypes.json
     * });
     */
    normalizeColumns(rows, columns) {
        if (!rows || !columns) {
            return rows;
        }
        const columnNames = Object.keys(columns);
        const { binaryColumnSuffix } = this;
        for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
            const row = rows[rowIdx];
            for (const col of columnNames) {
                const type = columns[col];
                const isBinaryType = type === columnTypes.gzip || type === columnTypes.gzipJson;
                // For binary types, prefer the suffixed column if it exists
                const sourceCol = isBinaryType && binaryColumnSuffix && (col + binaryColumnSuffix) in row
                    ? col + binaryColumnSuffix
                    : col;
                const value = row[sourceCol];
                if (value === null || value === undefined) {
                    continue;
                }
                if (isBinaryType) {
                    const buffer = Buffer.isBuffer(value) ? value : (value instanceof Uint8Array ? Buffer.from(value) : null);
                    if (buffer === null) {
                        const actualType = value?.constructor?.name || typeof value;
                        throw new TypeError(`Invalid value for column "${col}" (type: ${type}) at row ${rowIdx}: expected Buffer or Uint8Array, received ${actualType}`);
                    }
                    try {
                        const decompressed = zlib.gunzipSync(buffer).toString('utf8');
                        row[col] = type === columnTypes.gzipJson ? JSON.parse(decompressed) : decompressed;
                    } catch (err) {
                        throw new Error(`Failed to process column "${col}" (type: ${type}) at row ${rowIdx}: ${err.message}`, { cause: err });
                    }
                    // Remove the suffixed source column if it is different from the logical column
                    if (sourceCol !== col) {
                        delete row[sourceCol];
                    }
                } else if (type === columnTypes.json) {
                    try {
                        row[col] = typeof value === 'string' ? JSON.parse(value) : value;
                    } catch (err) {
                        throw new Error(`Failed to parse JSON column "${col}" at row ${rowIdx}: ${err.message}`, { cause: err });
                    }
                }
            }
        }
        return rows;
    }

    /**
     * Applies a case-insensitive transformation to a WHERE clause field and value,
     * delegating to the appropriate strategy based on `caseInsensitiveMode`.
     *
     * Called by `addParameters` when `forceCaseInsensitive` is `true` for non-date
     * string fields.
     *
     * @param {Object} params
     * @param {string} params.fieldName - SQL field name (may include table alias)
     * @param {*}      params.value     - Parameter value
     * @param {string} params.operator  - SQL comparison operator (e.g. '=', 'LIKE')
     * @param {string} [params.type]    - Semantic type (e.g. 'date', 'dateTime')
     * @param {*}      [params.sqlType] - SQL data type
     * @returns {{ fieldName: string, value: *, operator: string }
     *         |{ statementTemplate: string, value: * }}
     *   For most modes returns `{ fieldName, value, operator }`.
     *   For `'ilike-fn'` (and custom functions that choose to) returns
     *   `{ statementTemplate, value }` where `statementTemplate` is a SQL fragment
     *   with `{param}` as a placeholder for the bound parameter name (e.g. `@Name`).
     */
    applyCaseInsensitive({ fieldName, value, operator, type, sqlType }) {
        const { caseInsensitiveMode, dataTypes } = this;

        if (typeof caseInsensitiveMode === 'function') {
            return caseInsensitiveMode({ fieldName, value, operator, type, sqlType });
        }

        const isStringLike = typeof value === 'string' || sqlType === dataTypes.string ||
            (Array.isArray(value) && value.some(v => typeof v === 'string'));

        if (caseInsensitiveMode === 'regexp-i') {
            if (!isStringLike) {
                return { fieldName, value, operator };
            }
            const upperFieldName = `UPPER(${fieldName})`;
            if (Array.isArray(value)) {
                return {
                    fieldName: upperFieldName,
                    value: value.map(item => typeof item === 'string' ? asciiUpperCase(item) : item),
                    operator
                };
            }
            if (typeof value !== 'string') {
                return { fieldName, value, operator };
            }
            const upperOp = typeof operator === 'string' ? operator.toUpperCase() : operator;
            const isNegated = ['!=', '<>', 'NOT LIKE'].includes(upperOp);
            const isSupportedOp = isNegated || ['=', 'LIKE'].includes(upperOp);
            // ASCII values, and operators a regex cannot express (>, BETWEEN, ...),
            // stay on the UPPER() form; its ASCII-only folding is all they need.
            if (!isSupportedOp || !hasNonAsciiRegex.test(value)) {
                return { fieldName: upperFieldName, value: asciiUpperCase(value), operator };
            }
            const isLikeOp = upperOp === 'LIKE' || upperOp === 'NOT LIKE';
            const pattern = isLikeOp ? likePatternToRegex(value) : `^${escapeRegexLiteral(value)}$`;
            return {
                statementTemplate: `${fieldName} ${isNegated ? 'NOT REGEXP' : 'REGEXP'} {param}`,
                value: `(?is)${pattern}`
            };
        }

        if (caseInsensitiveMode === 'ilike-fn') {
            // StarRocks / dialects that use ILIKE as a function: ILIKE(field, value) = 1
            if (!isStringLike) {
                return { fieldName, value, operator };
            }
            const upperOp = typeof operator === 'string' ? operator.toUpperCase() : operator;
            const posOps = new Set(['=', 'LIKE']);
            const negOps = new Set(['!=', '<>', 'NOT LIKE']);
            if (posOps.has(upperOp)) {
                return { statementTemplate: `ILIKE(${fieldName}, {param}) = 1`, value };
            }
            if (negOps.has(upperOp)) {
                return { statementTemplate: `ILIKE(${fieldName}, {param}) = 0`, value };
            }
            // Operator not handled by ILIKE function — fall through unchanged
            return { fieldName, value, operator };
        }

        if (caseInsensitiveMode === 'ilike') {
            if (!isStringLike) {
                return { fieldName, value, operator };
            }
            const ilikeMap = {
                '=': 'ILIKE',
                '!=': 'NOT ILIKE',
                '<>': 'NOT ILIKE',
                'LIKE': 'ILIKE',
                'NOT LIKE': 'NOT ILIKE',
            };
            const upperOp = typeof operator === 'string' ? operator.toUpperCase() : operator;
            const newOperator = ilikeMap[upperOp] || operator;
            return { fieldName, value, operator: newOperator };
        }

        // Default: 'upper' mode — wrap field in UPPER() and uppercase string values.
        let newValue = value;
        let newFieldName = fieldName;

        if (typeof value === 'string' || sqlType === dataTypes.string) {
            if (typeof value === 'string') {
                newValue = value.toUpperCase();
            }
            newFieldName = `UPPER(${fieldName})`;
        }

        if (Array.isArray(value)) {
            newValue = value.map(val => typeof val === 'string' ? val.toUpperCase() : val);
            const hasString = newValue.some(val => typeof val === 'string');
            if (hasString) {
                newFieldName = `UPPER(${fieldName})`;
            }
        }

        return { fieldName: newFieldName, value: newValue, operator };
    }

    /**
     * Applies shadow column substitutions to an ORDER BY sort clause.
     *
     * Shadow columns are pre-computed (e.g. lower-cased and indexed) variants of a
     * column that allow efficient case-insensitive sorting without wrapping the column
     * in a function. Configure them via `shadowColumns` on the instance or in `setConfig`.
     *
     * @param {string} sortClause - Comma-separated sort clause (e.g. `"FullName ASC, CreatedOn DESC"`)
     * @returns {string} The sort clause with shadow column names substituted where configured.
     *
     * @example
     * // instance.shadowColumns = { FullName: 'FullName_Shadow' }
     * instance.applyShadowColumns('FullName ASC, CreatedOn DESC')
     * // → 'FullName_Shadow ASC, CreatedOn DESC'
     */
    applyShadowColumns(sortClause) {
        const { shadowColumns } = this;
        if (!shadowColumns || !sortClause) {
            return sortClause;
        }
        return sortClause.split(',').map(part => {
            const trimmed = part.trim();
            // Match the leading field name (with optional table/alias prefix) and capture the rest
            const match = trimmed.match(/^([\w.]+)(.*)/);
            if (match) {
                const fieldName = match[1];
                const rest = match[2];
                const shadowField = shadowColumns[fieldName];
                if (shadowField) {
                    return shadowField + rest;
                }
            }
            return trimmed;
        }).join(', ');
    }

    /**
     * Applies a case-normalising wrapper to a single ORDER BY field name, based on
     * `caseInsensitiveOrderBy`.
     *
     * - `false` (default): returns `fieldName` unchanged.
     * - `true` or `'upper'`: returns `UPPER(fieldName)`.
     * - A custom function `(fieldName) => string`: returns the function's result.
     *
     * Called per-field by the ORDER BY construction in `BusinessBase.list()`.
     *
     * @param {string} fieldName - A single, already-sanitised column name.
     * @returns {string} The (possibly wrapped) column expression.
     */
    applyOrderByCaseInsensitive(fieldName) {
        const { caseInsensitiveOrderBy } = this;
        if (!caseInsensitiveOrderBy) {
            return fieldName;
        }
        if (typeof caseInsensitiveOrderBy === 'function') {
            return caseInsensitiveOrderBy(fieldName);
        }
        // true or 'upper' — wrap with UPPER()
        return `UPPER(${fieldName})`;
    }

    /**
     *
     * Each entry in `parameters` can be a plain value or an options object with the
     * following properties:
     *
     * @param {Object} options
     * @param {String} options.query - SQL query string to which WHERE clauses are appended
     * @param {Object} options.request - mssql request object that parameters are bound to
     * @param {Object} options.parameters - Map of parameter names to values or descriptor objects.
     *   Supported descriptor properties:
     *   - value       {*}       The value to bind.
     *   - sqlType     {*}       Explicit mssql type (e.g. this.dataTypes.string). Overrides type inference.
     *   - ignoreNull  {boolean} When true (default), skip the parameter if value is null/undefined.
     *   - fieldName   {string}  Override the SQL column name used in the WHERE clause.
     *   - operator    {string}  Comparison operator for the WHERE clause (default "=").
     *   - statement   {string}  Raw SQL fragment appended verbatim to the WHERE clause.
     *   - type        {string}  Semantic type for automatic transformation:
     *       - "date" / "dateTime"   — infers DateTime2 sqlType; when sql.forceCaseInsensitive is
     *                                 enabled, also prevents UPPER() from being applied to date values
     *       - "json"                — serializes object/array to a JSON string before binding
     *       - "gzip"                — gzip-compresses the string value to a Buffer before binding;
     *                                 when forWhere=true the WHERE clause uses the column name suffixed
     *                                 with binaryColumnSuffix (e.g. Memo → Memo_Binary)
     *       - "gzipJson"            — serializes to JSON then gzip-compresses to a Buffer before binding;
     *                                 same binaryColumnSuffix behaviour as "gzip"
     *
     * Example:
     * {
     *   param1: value1,
     *   param2: { value: "test" },
     *   param3: [1, 2, 3],
     *   param4: { value: "test", sqlType: this.dataTypes.string },
     *   param5: { value: "test", sqlType: this.dataTypes.string, ignoreNull: false },
     *   "Table.Column": { value: "test", sqlType: this.dataTypes.string },
     *   param10: { fieldName: "Table.Column", value: "test", sqlType: this.dataTypes.string },
     *   param11: { value: "2024-01-15", type: "date" },
     *   param12: { value: { key: "val" }, type: "gzipJson" },
     *   param13: { fieldName: "Main.Name", operator: "NOT LIKE", value: "%foo%", includeNulls: true }
     * }
     *   `includeNulls: true` widens a condition to `(field IS NULL OR <condition>)`, so negated
     *   operators keep valueless rows instead of dropping them to SQL's three-valued logic.
     * @param {boolean} [options.forWhere=false] - When true, generates WHERE clause conditions from
     *   the parameters. When false (default), parameters are bound to the request without building
     *   a WHERE clause — use this for INSERT/UPDATE column values or stored-procedure arguments.
     * @param {'AND'|'OR'} [options.logicalOperator='AND'] - Logical operator used to join WHERE
     *   clause conditions. Must be 'AND' or 'OR' (case-insensitive). When 'OR' and multiple
     *   conditions exist, the group is wrapped in parentheses so it cannot weaken outer filters
     *   (e.g. `WHERE IsDeleted=0 AND (filter1 OR filter2)`). Throws on any other value or null.
     * @param {boolean} [options.appendAnd=false] - When true, assumes the query already contains
     *   a WHERE clause and joins the new conditions with AND instead of adding a new WHERE keyword.
     *   Use this to extend an existing query with additional filter conditions. When false (default),
     *   a new WHERE keyword is prepended to the conditions. Interacts with `forWhere`: `appendAnd`
     *   only affects the WHERE/AND prefix; `forWhere` must still be true for conditions to be built.
     *   Throws if no WHERE exists, and inserts the new conditions before ORDER BY / GROUP BY /
     *   HAVING / OFFSET / FETCH (and before a trailing semicolon) when those clauses are present.
     * @param {string} [options.tableName] - Table the parameters belong to. When set, untyped
     *   parameters are resolved via `resolveColumnSqlType` (static `schemaTypes` override, then the
     *   discovered/cached schema when `schemaDrivenTypes` is enabled) before falling back to
     *   value-based inference, instead of inference alone.
     * @returns {String} - updated sql query
     */
    addParameters({ query, request, parameters, forWhere = false, logicalOperator = 'AND', appendAnd = false, tableName }) {
        if (!parameters) {
            return query;
        }
        const { buildParameterName, dataTypes, forceCaseInsensitive } = this;
        const paramNames = Object.keys(parameters);
        const whereClauses = [];
        const joinClauses = [];
        for (let index = 0, len = paramNames.length; index < len; index++) {
            let paramName = paramNames[index];
            const props = parameters[paramName];
            if (props === undefined || (typeof props === 'number' && isNaN(props))) {
                continue;
            }
            let operator = "=";
            let value = props;
            let ignoreNull = true;
            let includeNulls = false;
            let fieldName = paramName;
            let sqlType, useTvp, tvpType, tvpColumnName, useSequence, strategy, type;
            if (props !== undefined && props !== null && typeof props === 'object') {
                if (props.statement) {
                    whereClauses.push(props.statement);
                    continue;
                }
                operator = props.operator || operator;
                value = props.value;
                ignoreNull = props.ignoreNull !== false;
                includeNulls = props.includeNulls === true;
                fieldName = props.fieldName || fieldName;
                sqlType = props.sqlType;
                useTvp = this.allowTvp && (props.useTvp !== false);
                tvpType = props.tvpType;
                tvpColumnName = props.tvpColumnName;
                useSequence = props.useSequence;
                strategy = props.inOperatorStrategy;
                type = props.type;
            }

            // A JOIN restricts all rows before WHERE is evaluated; it cannot represent
            // one alternative in an OR group. Keep membership inside that group.
            if (forWhere && logicalOperator?.toUpperCase?.() === 'OR' &&
                (strategy || this.inOperatorStrategy) === inOperatorStrategies.INNER_JOIN) {
                strategy = inOperatorStrategies.EXISTS;
            }

            if (!sqlType && type && dateTimeFields.includes(type)) {
                sqlType = dataTypes.date;
            }

            if (type && value !== null && value !== undefined) {
                if (type === columnTypes.json) {
                    value = (typeof value === 'object' && !Buffer.isBuffer(value)) ? JSON.stringify(value) : value;
                } else if (type === columnTypes.gzip) {
                    if (Buffer.isBuffer(value)) {
                        throw new TypeError('columnTypes.gzip only supports string-compatible values');
                    }
                    value = zlib.gzipSync(Buffer.from(String(value), 'utf8'));
                } else if (type === columnTypes.gzipJson) {
                    if (Buffer.isBuffer(value)) {
                        throw new TypeError('columnTypes.gzipJson only supports objects and JSON/string values');
                    }
                    const jsonStr = (typeof value === 'object' && !Buffer.isBuffer(value)) ? JSON.stringify(value) : String(value);
                    value = zlib.gzipSync(Buffer.from(jsonStr, 'utf8'));
                }
            }

            // For binary compression types, suffix the DB column name so it matches
            // the stored column (e.g. Memo_Binary). The parameter name is kept as-is
            // so callers using stored procedures or hand-written SQL can continue
            // binding placeholders such as @Memo.
            if (this.binaryColumnSuffix && (type === columnTypes.gzip || type === columnTypes.gzipJson)) {
                fieldName = fieldName + this.binaryColumnSuffix;
            }

            // Captured before forceCaseInsensitive can rewrite fieldName into UPPER(...) etc.
            const nullCheckFieldName = fieldName;

            // Schema lookups must key off the real column (fieldName), not paramName.
            // Only derive one when fieldName is a plain (optionally qualified/bracketed)
            // identifier - not an arbitrary SQL expression like "ISNULL(Age, 0)".
            let columnName = fieldName.replace(/[[\]]/g, '');
            if (columnName.indexOf('.') > -1) {
                const parts = columnName.split('.');
                columnName = parts[parts.length - 1];
            }
            if (!/^\w+$/.test(columnName)) {
                columnName = undefined;
            }

            if ((!isNullNotNullOperators.includes(operator)) && (value === undefined || (value === null && ignoreNull))) {
                continue;
            }

            if (forceCaseInsensitive && forWhere) {
                const isDateType = type && dateTimeFields.includes(type);
                if (!isDateType) {
                    const result = this.applyCaseInsensitive({ fieldName, value, operator, type, sqlType });
                    if (result.statementTemplate) {
                        // The mode returned a complete SQL fragment (e.g. 'ilike-fn').
                        // Resolve the {param} placeholder after dot-stripping below.
                        // Stash template and updated value; skip the normal statement builder.
                        if (paramName.indexOf('.') > -1) {
                            const parts = paramName.split('.');
                            paramName = parts[parts.length - 1];
                        }
                        const stmt = result.statementTemplate.replaceAll('{param}', buildParameterName(paramName));
                        if (sqlType !== undefined && sqlType !== null) {
                            request.input(paramName, sqlType, result.value);
                        } else {
                            request.input(paramName, this.resolveColumnSqlType({ tableName, columnName, value: result.value }), result.value);
                        }
                        if (forWhere) {
                            whereClauses.push(includeNulls ? `(${nullCheckFieldName} IS NULL OR ${stmt})` : stmt);
                        }
                        continue;
                    }
                    fieldName = result.fieldName;
                    value = result.value;
                    operator = result.operator;
                }
            }

            if (paramName.indexOf('.') > -1) {
                const parts = paramName.split('.');
                paramName = parts[parts.length - 1];
            }
            let statement = `${fieldName} ${operator}${!isNullNotNullOperators.includes(operator) ? ` ${buildParameterName(paramName)}` : ''}`;
            const isBetweenOperator = operator.toLowerCase() === 'between' || operator.toLowerCase() === 'not between';

            if (Array.isArray(value) || ["in", "not in"].includes(operator.toLowerCase())) {
                // Scan the whole array/CSV up front so the inferred type (Int vs
                // Decimal vs VarChar/NVarChar, and TinyInt/SmallInt narrowing for
                // batches) reflects every value, not a hardcoded Int default.
                const normalizedValues = sqlType ? value : normalizeForBatchInference(value);
                const inferredArraySqlType = sqlType || this.inferDefaultBatchSqlType(normalizedValues);
                const inResult = isBetweenOperator ? this.between({ request, fieldName, paramName, values: normalizedValues, operator, sqlType: inferredArraySqlType }) : this.in({ request, fieldName, paramName, values: normalizedValues, operator, sqlType: inferredArraySqlType, useTvp, tvpType, tvpColumnName, useSequence, strategy });
                if (inResult.paramNames.length === 0) {
                    continue;
                }
                statement = inResult.statement;
                if (query && !isBetweenOperator) {
                    // ability to replace @{FieldName} if we have embedded parameter in inner query
                    query = query.replaceAll(`${this.parameterPrefix}{${paramName}}`, inResult.paramNames.join(', '));
                }
                
                // Check if statement is an INNER JOIN
                if (forWhere) {
                    const trimmedStatement = statement.trimStart();
                    if (trimmedStatement.toUpperCase().startsWith('INNER JOIN')) 
                        {
                            joinClauses.push(statement);
                            continue; // Don't add to WHERE clause
                        }
                }
            } else if (!isNullNotNullOperators.includes(operator)) {
                if (sqlType !== undefined && sqlType !== null) {
                    request.input(paramName, sqlType, value);
                } else {
                    request.input(paramName, this.resolveColumnSqlType({ tableName, columnName, value }), value);
                }
            }

            if (forWhere) {
                whereClauses.push(includeNulls ? `(${nullCheckFieldName} IS NULL OR ${statement})` : statement);
            }
        }

        // Find the outermost WHERE (depth 0, not inside parentheses) so that
        // queries wrapping a subquery with its own WHERE/ORDER BY clauses don't
        // get column-filter conditions injected inside the inner subquery.
        const appendAndWhereIndex = appendAnd ? this.findOutermostToken(query, /\bWHERE\b/i) : -1;
        if (appendAnd && appendAndWhereIndex === -1) {
            throw new Error('appendAnd requires an existing WHERE clause in the query.');
        }

        // Add JOIN clauses before WHERE clause
        if (joinClauses.length > 0) {
            let joinsInserted = false;
            if (appendAnd) {
                // Query already has a WHERE; insert JOINs before it to produce valid SQL.
                query = query.slice(0, appendAndWhereIndex).trimEnd() + ' ' + joinClauses.join(' ') + ' ' + query.slice(appendAndWhereIndex);
                joinsInserted = true;
            }
            if (!joinsInserted) {
                query += " " + joinClauses.join(' ');
            }
        }

        if (whereClauses.length > 0) {
            //appendAnd is true when we are adding to an existing where clause, so we need to use AND to connect them. Otherwise, we start a new where clause.
            const prefix = appendAnd ? ' AND ' : ' WHERE ';
            if (!logicalOperator || typeof logicalOperator !== 'string') {
                throw new Error(`Invalid logicalOperator "${logicalOperator}": must be 'AND' or 'OR'.`);
            }
            const op = logicalOperator.toUpperCase();
            if (op !== 'AND' && op !== 'OR') {
                throw new Error(`Invalid logicalOperator "${logicalOperator}": must be 'AND' or 'OR'.`);
            }
            // Wrap OR groups in parens so they cannot weaken system conditions:
            //   WHERE IsDeleted=0 AND ClientId IN (…) AND (filter1 OR filter2)
            const clauseStr = (op === 'OR' && whereClauses.length > 1)
                ? `(${whereClauses.join(' OR ')})`
                : whereClauses.join(` ${op} `);
            if (appendAnd) {
                const trimmedQuery = query.replace(/;\s*$/, '');
                // Find the outermost boundary (ORDER BY, GROUP BY, etc.) after the WHERE
                const insertIndex = this.findOutermostToken(trimmedQuery, /\b(?:ORDER\s+BY|GROUP\s+BY|HAVING|OFFSET|FETCH)\b/i, appendAndWhereIndex);
                const finalIndex = insertIndex === -1 ? trimmedQuery.length : insertIndex;
                const suffix = query.slice(finalIndex);
                const separator = suffix && !/^[\s;]/.test(suffix) ? ' ' : '';
                query = query.slice(0, finalIndex).trimEnd() + prefix + clauseStr + separator + suffix;
            } else {
                query += prefix + clauseStr;
            }
        }
        return query;
    }

    /**
     * Executes a stored procedure or query with parameters
     * @param {Object} config - Configuration object
     * @param {string} config.query - Stored procedure name or query string
     * @param {Object} config.parameters - Procedure/query parameters
     * @param {Object} config.where - WHERE clause parameters (optional)
     * @param {string} config.orderBy - ORDER BY clause (optional)
     * @param {boolean} config.isStoredProcedure - Whether query is a stored procedure
     * @param {Object} config.request - Existing request object (optional)
     * @param {Object} config.logger - Logger instance for request context (optional)
     * @param {string} config.tableName - Table the parameters/where columns belong to (optional).
     *   Enables schema-driven type resolution in `addParameters` (see its `tableName` doc).
     * @returns {Promise<{success: boolean, data?: any, err?: Error}>} Result object
     * @important Always check the `success` flag before using the result data.
     * When success is false, the `err` property contains the error details.
     */
    async execute({ query, parameters, where, orderBy, isStoredProcedure, request, logger, tableName }) {
        query = await this.getQuery(query);
        isStoredProcedure = isStoredProcedure === true || !query.match(/SELECT |INSERT |UPDATE |DELETE |SET |DECLARE /i);
        request = request || this.createRequest(logger);
        query = this.addParameters({ query, request, parameters, forWhere: false, tableName });
        query = this.addParameters({ query, request, parameters: where, forWhere: true, tableName });

        if (orderBy) {
            query += " ORDER BY " + orderBy;
        }
        const type = isStoredProcedure ? "execute" : "query";
        return this.runQuery({ request, type, query });
    }

    createProxy = (originalFunction, queryLogger, { callType = 'query' } = {}) => {
        return new Proxy(originalFunction, {
            apply: async function (target, thisArg, args) {
                const queryStartTime = Date.now();
                const returnValue = await Reflect.apply(target, thisArg, args);
                try {
                    if (typeof queryLogger === 'function') {
                        const [query] = args;
                        const parameters = thisArg.parameters || thisArg.params;
                        const queryForLog = callType === 'execute' ? buildExecuteStatementForLog({ query, parameters }) : query;
                        queryLogger({ query: queryForLog, start: queryStartTime, end: Date.now(), parameters });
                    }
                } catch {}
                return returnValue;
            }
        });
    };

    createRequest(logger) {
        const loggerToUse = logger || this.logger;
        const queryLogger = createQueryLogger({ 
            queryLogThreshold: this.queryLogThreshold, 
            timeoutLogLevel: this.timeoutLogLevel, 
            logger: loggerToUse,
            dialect: 'mssql'
        });
        const request = this.pool.request();
        request.query = this.createProxy(request.query, queryLogger);
        request.execute = this.createProxy(request.execute, queryLogger, { callType: 'execute' });
        request._logger = loggerToUse;
        request._sqlDialect = 'mssql';

        return request;
    }

    async insertUpdate({ tableName, json, keyField, update = false, logger }) {
        const { buildParameterName, insertedIdStatement } = this;
        const request = this.createRequest(logger);
        const propNames = Object.keys(json);
        propNames.forEach(prop => { // add parameters to the statement
            const value = json[prop];
            request.input(prop, this.resolveColumnSqlType({ tableName, columnName: prop, value }), value);
        });
        let statement;
        if (update) {
            statement = `UPDATE ${tableName} SET ${propNames.filter(propName => propName !== keyField).map(prop => `${prop} = ${buildParameterName(prop)}`).join(', ')} WHERE ${keyField} = ${buildParameterName(keyField)} `;
        } else {
            statement = `INSERT INTO ${tableName} (${propNames.join(', ')}) VALUES(${propNames.map(prop => buildParameterName(prop)).join(', ')});${insertedIdStatement}`;
        }
        return this.runQuery({ request, type: "query", query: statement });
    }

    /**
     * @desc insert the record
     * @param {Object} - json - Json Object
     * @param {String} - tableName
     */
    async insert(json, tableName) {
        return this.insertUpdate({ tableName, json, update: false });
    }
    /**
     * @desc update the record
     * @param {Object} - json - Json Object
     * @param {String} - tableName
     */
    async update(json, tableName, keyField) {
        return this.insertUpdate({ tableName, json, keyField, update: true });
    }

    async join({ query, matchColumn, matchValue, rows, matchColumnTableName }) {
        const { buildParameterName, dataTypes, runQuery } = this;
        const ids = {};
        for (let rowIndex = 0, rowCount = rows.length; rowIndex < rowCount; rowIndex++) {
            const row = rows[rowIndex];
            const value = row[matchValue];
            if (typeof (value) === 'number') {
                let idInfo = ids[value];
                if (idInfo === undefined) {
                    idInfo = { key: value, rows: [] };
                    ids[value] = idInfo;
                }
                idInfo.rows = [...idInfo.rows, rowIndex];
            }
        }

        const request = this.createRequest();
        let paramIndex = -1;
        const paramNames = [];
        for (const id in ids) {
            const paramName = matchColumn + (++paramIndex);
            request.input(paramName, dataTypes.integer, ids[id].key);
            paramNames.push(buildParameterName(paramName));
        }
        if (paramIndex > -1) {
            request.arrayRowMode = true;
            const matchColumnToUse = matchColumnTableName ? `${matchColumnTableName}.${matchColumn}` : `${matchColumn}`
            query = await this.getQuery(query);
            const statement = query + ` WHERE ${matchColumnToUse} IN ( ${paramNames.join(',')} )`;
            const result = await runQuery({ request, type: "query", query: statement });
            const { columns } = result.data;
            const colCount = columns.length;
            const keyColumnIndex = columns.find(columnInfo => columnInfo.name === matchColumn).index;
            for (const row of result.data) {
                const key = row[keyColumnIndex];
                const rowIndexes = ids[key].rows;
                const valuesToAssign = {}
                for (let colIndex = 0; colIndex < colCount; colIndex++) {
                    if (colIndex !== keyColumnIndex) {
                        valuesToAssign[columns[colIndex].name] = row[colIndex];
                    }
                }
                for (const rowIndex of rowIndexes) {
                    Object.assign(rows[rowIndex], valuesToAssign);
                }
            }
        }
    }

    addPaging({ query, request, start, limit }) {
        query += ' OFFSET @z_start ROWS FETCH NEXT @z_limit ROWS ONLY';
        return this.addParameters({ query: query, request, parameters: { z_start: start, z_limit: limit }, forWhere: false });
    }
}

export default Sql;

export { mssql, createQueryLogger, formatSqlQueryForLog, markErrorLogged, isErrorLogged };
