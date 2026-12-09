# Purpose

This library is to facilate using Spraxa's DFramework related applications via NodeJS

## Documentation

- [Shared configuration, Vault and OTLP logging](docs/RUNTIME_CONFIGURATION.md)

Contributor and coding-agent guidance starts in [AGENTS.md](AGENTS.md).
See [Contributing](docs/CONTRIBUTING.md) for instruction synchronization and the
workflow foundation. Validate the projects touched by a change; this library
does not require a compile step or downstream application builds.

Use Yarn 4.18.1, pinned in `package.json`, with the committed `yarn.lock`.
Install with `yarn install --immutable`. For an intentional
dependency update, use `yarn install` with `.yarnrc.yml` keeping dependency scripts disabled and commit the manifest and
lock together. Keep one installer's lockfile; runtime peers are also installed as
development dependencies for local tests, and consumers maintain their own locks.
The dependency workflow checks a frozen install, offline dependency behavior and
exports without starting shared services.

`semver` is a required runtime peer: the public adapters entrypoint eagerly
imports GotAdapter, which uses it for HTTP/2 defaults. Consumers must provide
the declared semver range even when they do not use the Got integration. Its
development copy only supplies the provider for repository tests. Run
`yarn test:consumer` to pack the library and check adapters in an isolated,
offline consumer fixture containing only declared required peer providers.
Archive extraction uses the JavaScript `tar` development dependency, with an
empty executable search path to verify that no system `tar` utility is needed.
This dependency supports the test fixture and is not a runtime consumer dependency.

- [API Reference](docs/API_REFERENCE.md) - Complete reference for business objects, filtering, and multi-select columns
- [Usage Patterns](docs/USAGE_PATTERNS.md) - Comprehensive guide with common usage patterns and examples
- [Database Configuration](docs/DATABASE_CONFIGURATION.md) - Connection pooling, best practices, and configuration examples
- [Case-Insensitive Search](docs/CASE_INSENSITIVE_SEARCH.md) - Configure UPPER, ILIKE, ILIKE-fn (StarRocks), and custom modes for WHERE and ORDER BY
- [Batch Operations](docs/BATCH_OPERATIONS.md) - Efficient batch INSERT, UPDATE, DELETE operations with examples
- [ElasticSearch Queries](docs/ELASTICSEARCH_QUERIES.md) - SQL and Search API queries with pagination and memory optimization
- [New Exports](docs/NEW_EXPORTS.md) - Documentation on newly available exports
- [SQL Logging](docs/SQL_LOGGING.md) - Request-specific logging for SQL operations
- [Logger Migration](docs/LOGGER_MIGRATION.md) - Migration guide for the modernized logging system
- [Examples](docs/examples/) - Working examples demonstrating framework features
- [TODO](TODO.md) - Comprehensive list of improvements and future enhancements

# Available Exports

The library exports several utility classes and modules that can be used in your applications:

## Core Exports
- `Framework` - Main framework class for Portal APIs
- `Sql` - MSSQL database wrapper with common functionality
- `MySql` - MySQL database wrapper with common functionality
- `SqlHelper` - SQL utility functions for field validation and queries
- `ListParameters` - Helper for constructing list request parameters
- `reports` / `toExcel` - Report generation utilities (Excel, CSV, JSON, text)
- `generateReport` - Express middleware for report generation
- `enums` - Shared enums and constants

## Business Layer
- `BusinessBase` - Base class for business objects
- `ElasticBusinessBase` - ElasticSearch-enabled business base
- `BusinessBaseRouter` - Router for business objects
- `Auth` - Authentication utilities
- `lookup` - Lookup utilities
- `sqlErrorMapper` - SQL error mapping

## Infrastructure
- `Azure` - Azure services integration
- `Elastic` - ElasticSearch client
- `logger` - Pino logger
- `util` - Utility functions
- `httpAuth` - HTTP authentication (Basic, Bearer)
- `adapters` - HTTP client adapters
- `appConfig` - Application configuration
- `responseTransformer` - Express response transformer middleware
- `mssql` - Direct access to mssql library types
- `mysql` - Direct access to mysql2 library types

See [NEW_EXPORTS.md](docs/NEW_EXPORTS.md) for detailed documentation on the newly available exports.

# Usage

## Getting started
```
import Framework from 'dframework-node';

const framework = new Framework({
    logger
});
```

## Using Portal APIs

### Login for future use
```
const loggedIn = await framework.login({
    username: process.env.APP_USER,
    password: process.env.APP_PASSWORD,
});

if (!loggedIn) {
    logger.error('Login failed');
}
```

### Define application controllers

// create 2 controllers User and Item
framework.createControllers('User', 'Item');

### Getting list from a controller
```
const result = await framework.controllers.User.list({
    controller: 'User',
    listParameters: new portal.ListParameters({
        comboTypes: ['Role']
    })
});
```
### Loading a record
```
const result = await framework.controllers.User.get({
    id: 1
});
```
or
```
const result = await framework.controllers.User.get(1);
```
### Saving a record
```
const result = await framework.controllers.User.save({
    id: 1
    firstName: 'John',
    lastName: 'Doe'
});
```

## Using Raw SQL

### Initialize
```
const sqlConfig = {
    user: env.SQL_USER || env.USER,
    password: env.SQL_PASSWORD || env.PASSWORD,
    server: env.SQL_SERVER || env.SERVER,
    database: env.SQL_DATABASE || env.DATABASE,
    options: {
        trustServerCertificate: true,
    }
};

await DFramework.setSql(sqlConfig);
```

### Querying

#### Running query stored in a file

```
const fileName = 'queries/activeClients.sql';
const activeUsers = await framework.sql.query(fileName);
```

where fileName is the name of a file containing actual SQL query.

#### Running raw query

```
import { mssql } from 'dframework-node';
const request = framework.sql.createRequest();
request.input('IsActive', mssql.VarChar, 'Y');
const { recordset: activeUsers } = await framework.sql.query(`
    SELECT * FROM dbo.Users WHERE IsActive = @IsActive
`);
```

#### IN Operator Optimization

The framework provides three configurable strategies for IN operations to optimize query performance:

```javascript
import { enums } from 'dframework-node';

const { inOperatorStrategies } = enums;

// Configure the default IN operator strategy during initialization
await framework.setSql({
    /* database config */
    inOperatorStrategy: inOperatorStrategies.INNER_JOIN // Options: INNER_JOIN (default), EXISTS, IN
});

// The strategy affects how IN operations are executed:
// 1. INNER_JOIN: Uses INNER JOIN (fastest in most cases)
// 2. EXISTS: Uses EXISTS subquery (good for NOT IN scenarios)
// 3. IN: Traditional IN operator (backward compatible)

// Override strategy for specific queries
const users = await framework.sql.execute({
    query: 'SELECT * FROM Users',
    where: {
        UserId: {
            value: [1, 2, 3, 4, 5],
            operator: 'in',
            inOperatorStrategy: inOperatorStrategies.EXISTS // Override default
        }
    }
});
```

For detailed examples and performance comparisons, see [Pattern 4a in USAGE_PATTERNS.md](docs/USAGE_PATTERNS.md).

#### Column Type Transformations (columnTypes)

The framework supports automatic compression and serialization of SQL parameters via `columnTypes`. Use the `type` property when passing parameters to automatically transform values before binding them:

```javascript
import { enums } from '@durlabh/dframework';

const { columnTypes } = enums;

// Store a gzip-compressed string (target column: Memo_Binary, parameter: @Memo)
await framework.sql.execute({
    query: `INSERT INTO Documents (Name, Memo_Binary, Config) VALUES (@Name, @Memo, @Config)`,
    parameters: {
        Name: 'My Document',
        Memo:   { value: 'Hello World',                           type: columnTypes.gzip },     // compresses to Buffer
        Config: { value: { theme: 'dark', fontSize: 14 },         type: columnTypes.json }      // serializes to JSON string
    }
});

// Read back and decompress/deserialize using normalizeColumns
const { success, data } = await framework.sql.execute({
    query: 'SELECT DocumentId, Name, Memo_Binary, Config FROM Documents'
});
if (success) {
    framework.sql.normalizeColumns(data.recordset, {
        Memo:   columnTypes.gzip,  // decompresses Memo_Binary → Memo (string)
        Config: columnTypes.json   // parses Config string → object
    });
}
```

| Type | Description | Stored as |
|------|-------------|-----------|
| `columnTypes.json` | Serializes object/array to JSON string | `VARCHAR`/`NVARCHAR` |
| `columnTypes.gzip` | Compresses string to gzip Buffer | `VARBINARY` |
| `columnTypes.gzipJson` | Serializes to JSON then compresses | `VARBINARY` |

For gzip/gzipJson types, the DB column name automatically gets a `_Binary` suffix (configurable via `sql.binaryColumnSuffix`), while the SQL parameter name stays unchanged.

For full examples including stored procedures and `normalizeColumns`, see [Pattern 4b in USAGE_PATTERNS.md](docs/USAGE_PATTERNS.md).

### Join

The framework supports SQL joins through the business object's selectStatement property:

```javascript
class UserBusiness extends BusinessBase {
    tableName = 'Users';
    keyField = 'UserId';
    
    // Define a custom select statement with joins
    selectStatement = `
        SELECT 
            u.*, 
            r.RoleName,
            d.DepartmentName
        FROM Users u
        LEFT JOIN Roles r ON u.RoleId = r.RoleId
        LEFT JOIN Departments d ON u.DepartmentId = d.DepartmentId
    `;
}
```

For dynamic joins based on parameters, override the `getSelectStatement` method:

```javascript
class UserBusiness extends BusinessBase {
    tableName = 'Users';
    keyField = 'UserId';
    
    getSelectStatement(alias = 'Main') {
        let query = super.getSelectStatement(alias);
        
        // Add joins based on requirements
        if (this.includeRoles) {
            query += ` LEFT JOIN Roles r ON ${alias}.RoleId = r.RoleId`;
        }
        
        if (this.includeDepartments) {
            query += ` LEFT JOIN Departments d ON ${alias}.DepartmentId = d.DepartmentId`;
        }
        
        return query;
    }
}

// Usage
const userBusiness = new UserBusiness();
userBusiness.includeRoles = true;
userBusiness.includeDepartments = true;
const users = await userBusiness.list({ start: 0, limit: 50 });
```

**Important Notes:**
- Ensure column names don't conflict when using joins
- Use table aliases to avoid ambiguity
- The framework automatically handles WHERE clauses and filters



## Using ElasticSearch

### Initialize

1. Create a file demo.esenv in environments folder with host information:
{
    "host": "http://0.0.0.0:9000",
    "name": "Demo"
}

2. Initialize code
```
const elasticConfig = {
    environment: env.ELASTIC_ENVIRONMENT || 'Demo'
};

await framework.setElastic(elasticConfig);
```

### Querying

The `elastic.aggregate()` method performs aggregation queries on ElasticSearch indices.

```javascript
const elasticResults = await framework.elastic.aggregate({
    query: 'myQuery',                        // Query name or query object
    customize: this.customizeElasticQuery,   // Optional function to customize elastic query
    mappings: {                              // Define how to map aggregation results
        "Items": {
            root: "items",                   // Root path in the aggregation result
            map: {
                "Transactions": "doc_count"  // Map result fields to output fields
            }
        }
    }
});
```

**Parameters:**

- **query** (String|Object): Either a query name that will be loaded from a file, or a complete ElasticSearch query object
- **customize** (Function, optional): A callback function to modify the query before execution. Receives the query object and should return the modified query
- **mappings** (Object, optional): Defines how to transform the aggregation results into a structured format
  - **root** (String): The path to navigate in the aggregation buckets (e.g., "items.buckets")
  - **map** (Object): Key-value pairs mapping result field names to output field names

**Example with Custom Query:**

```javascript
// Custom aggregation query
const results = await framework.elastic.aggregate({
    query: {
        index: 'sales',
        body: {
            aggs: {
                by_category: {
                    terms: { field: 'category.keyword' },
                    aggs: {
                        total_sales: { sum: { field: 'amount' } }
                    }
                }
            }
        }
    },
    mappings: {
        "Categories": {
            root: "by_category.buckets",
            map: {
                "CategoryName": "key",
                "TotalSales": "total_sales.value"
            }
        }
    }
});
```

**Example with Customize Function:**

```javascript
class SalesReport {
    customizeElasticQuery(query) {
        // Add date range filter
        query.body.query = {
            range: {
                date: {
                    gte: this.startDate,
                    lte: this.endDate
                }
            }
        };
        return query;
    }
    
    async generateReport() {
        const results = await framework.elastic.aggregate({
            query: 'salesByRegion',
            customize: this.customizeElasticQuery.bind(this),
            mappings: {
                "Regions": {
                    root: "regions.buckets",
                    map: {
                        "Region": "key",
                        "Sales": "total.value"
                    }
                }
            }
        });
        return results;
    }
}
```

**Using SQL Queries with ElasticSearch:**

The framework also supports SQL-style queries via `elastic.sqlQuery()`:

```javascript
const results = await framework.elastic.sqlQuery({
    indexName: 'products',
    select: ['name', 'category'],
    aggregates: ['Avg(price) AS avg_price', 'Count(*) AS total'],
    groupBy: ['category'],
    where: [
        { field: 'status', value: 'active', operator: '=' },
        { field: 'stock', value: 0, operator: '>' }
    ],
    limit: 100,
    offset: 0,
    sort: [['avg_price', 'DESC']]
});
```

**SQL Query Parameters:**

- **indexName** (String): ElasticSearch index name
- **select** (Array): Fields to select
- **aggregates** (Array): Aggregation expressions (e.g., "Avg(price) AS avg_price")
- **groupBy** (Array): Fields to group by
- **where** (Array): Filter conditions (each object has field, value, operator)
- **limit** (Number, optional): Maximum number of results
- **offset** (Number, optional): Number of results to skip (for pagination)
- **sort** (Array, optional): Sort criteria as [field, direction] pairs
- **returnAll** (Boolean, default: true): If false, use callback to process results incrementally
- **callback** (Function, optional): Function to process each batch of results
- **translateSqlRows** (Boolean, default: true): Convert rows to key-value format

### Logging

The framework uses [Pino](https://getpino.io/) v10+ for high-performance, asynchronous logging with automatic file rotation via [pino-roll](https://github.com/mcollina/pino-roll).

#### Key Features
- **Async Logging**: Non-blocking log writes for better performance under heavy load
- **Automatic File Rotation**: Time-based (daily/hourly) and size-based rotation
- **Multiple Log Streams**: Separate files for different log levels (main, error, slow, client-error)
- **Custom Log Levels**: Define application-specific log levels
- **HTTP Transport**: Send logs to remote endpoints
- **Graceful Shutdown**: Automatic log flushing on process exit
- **Symlinks**: Always-current log file symlinks (e.g., `current.log`)

#### Configuration
1. Create `config.json` in the project root (can be overridden with `config.local.json`)
2. Configure logging options as needed:

```json
{
    "logging": {
        "otherConfig": {
            "stdout": true,
            "logLevel": "info",
            "logFolder": "./logs",
            "mixin": null,
            "httpConfig": {
                "url": "https://observe.stream4tech.app",
                "organization": "<org-token>",
                "streamName": "<stream>",
                "auth": {
                    "username": "<OBSERVE_USER>",
                    "password": "<OBSERVE_PASSWORD>"
                },
                "batchSize": 1,
                "app": "playbook-backend",
                "environment": "prod",
                "appVersion": "1.0.11",
                "headers": {}
            },
            "postLevel": "error"
        },
        "prettyPrint": {
            "translateTime": "SYS:yyyy-mm-dd h:MM:ss",
            "ignore": "",
            "colorize": true,
            "singleLine": false,
            "levelFirst": false
        },
        "file": {
            "frequency": "daily",
            "size": "10m",
            "extension": ".json",
            "limit": { "count": 10 }
        },
        "customLevels": {
            "slow": 35,
            "clienterror": 45
        }
    }
}
```

#### Configuration Options

**otherConfig:**
- `stdout` (boolean): Enable/disable console output (default: true)
- `logLevel` (string): Minimum log level ('trace', 'debug', 'info', 'warn', 'error', 'fatal')
- `logFolder` (string): Directory for log files (default: './logs')
- `mixin` (function): Function to add custom properties to all log entries. Fields from `runWithLogContext` (below) are added after it
- `httpConfig` (object): HTTP endpoint configuration for remote logging
- `postLevel` (string): Minimum level for HTTP transport (default: 'error')
- `ignoreFields` (string[]): field paths dropped from every destination, in Pino redaction syntax (`a.b`, `a.*`, `a[0]`), e.g. `["formattedQuery", "err.originalError.stack"]`
- `sensitiveKeys` (string[]): extra words added to the built-in list (`password`, `pwd`, `token`, `secret`, `apikey`, `api_key`, `authorization`, `cookie`). Any SQL parameter, TVP column, request query/params/body key or raw query-string key whose name contains one of them (case-insensitive) is logged as `***`. Helpers are exported from `@durlabh/dframework/logging`.

**httpConfig (remote logging):**

Setting `httpConfig` ships logs to [OpenObserve](https://openobserve.ai/) through the single-purpose `lib/pino-openobserve.mjs` transport using Node's built-in `fetch`:
- `url` (string, required): the OpenObserve server base URL, e.g. `https://observe.stream4tech.app`
- `organization`, `streamName` (string, required): the org token and target stream. The transport posts NDJSON to `<url>/api/<organization>/<streamName>/_multi`
- `auth` (object, required): `{ username, password }` for Basic auth
- `batchSize` (number): records per request; defaults to `1` (send immediately)
- `timeThreshold` (number): max ms from the first waiting record until a partial batch is sent, subject to an in-flight request finishing; defaults to 5 minutes
- `timeoutMs` (number): request deadline, including response-body consumption; defaults to 10 seconds. A failed/timed-out batch is reported to stderr and is not retried; later batches continue
- `maxQueueSize` (number): maximum waiting records, excluding the one in-flight batch; defaults to 1000 and must be at least `batchSize`. Overflow drops incoming remote records and reports the count to stderr; independent file logging continues
- `headers` (object): additional HTTP headers; Basic auth and Content-Type are set by the transport
- `app`, `environment`, `appVersion` (string): static tags stamped onto every record (sent as `application_name`, `environment`, `app_version`)
- `customLevels` (object): level name → numeric value map for severity labeling (e.g. `{ "slow": 35, "clienterror": 45 }`); defaults to the top-level `customLevels` config when the dframework `logger` is used
- `silentSuccess`, `silentError` (boolean): `silentSuccess` defaults to `true` here so successful batches are not logged to the console

The transport rejects missing/blank destination or credentials, non-HTTP(S) URLs, and invalid numeric limits at construction. Numeric limits must be positive integers no greater than 2147483647.

Shutdown sends a partial batch immediately and drains queued/in-flight delivery for up to 5 seconds. At that deadline the active request is aborted and remaining queued records are dropped with a stderr diagnostic, so a stalled collector cannot keep the worker alive indefinitely. Remote delivery is best effort; files remain the fallback.

This configuration is incompatible with the old `provider`/`bodyType` options, full ingest URLs, and top-level `username`/`password`. Migrate deployment configuration when upgrading the framework; existing ExceptionHandler destinations must move to OpenObserve rather than being silently disabled.

**OpenObserve record fields:**
- `severity`: the level name, capitalized (`Info`, `Error`, or a custom level such as `Slow`); defaults to `Error` when the line carries no level
- `application_name`, `environment`, `app_version`: the static `app`/`environment`/`appVersion` tags
- `utc_date`: log timestamp in UTC, formatted `YYYY-MM-DD hh:mm:ss A` for OpenObserve's display (e.g. `2026-08-04 12:00:00 AM`)
- `stack_trace`: the error's stack (or message) plus a top-level `query` field when present (e.g. a SQL query logged alongside the error) — request params/body are **not** merged in here
- `query_string`, `form`, `body`: the HTTP request's query string (`req.query`), route params (`req.params`), and body (`req.body`), kept as separate fields; `body` is JSON-stringified
- `machine_name`, `system_path`, `remote_host`, `raw_url`, `absolute_url`, `url_referrer`, `browser`, `user`: host and request context
- Any other field on the log line (e.g. pino-http `customProps` such as `Role`, or `responseTime`) is passed through with its key in lower case (`role`, `responsetime`); `pid` and `res` are skipped, and the fields above win on a name clash. Secret values are already masked (see `sensitiveKeys`); drop whole fields with `ignoreFields`.
- Empty, `null` and `undefined` values are dropped before sending, so they are not indexed as noise

**Request log context:**

pino-http `customProps` only reach `req.log`. To put request fields such as the user and role on every line the framework `logger` writes while handling a request (module loggers, SQL adapter logs, the request completion line), run the rest of the request inside `runWithLogContext` after authentication:

```javascript
import { runWithLogContext } from '@durlabh/dframework/log-context';

app.use((req, res, next) => runWithLogContext({
    Username: req.user?.tags?.Username,
    Role: Object.keys(req.user?.roles || {}).join(', '),
}, next));
```

Empty values are skipped, fields passed to a log call win, and lines logged outside a request are unchanged. They reach both the OTLP and `httpConfig` destinations as ordinary fields. Don't also bind the same names with `customProps`, or the line carries the key twice.

**prettyPrint:**
- `translateTime` (string): Time format for console output
- `colorize` (boolean): Enable colored output (default: true for stdout)
- `ignore` (string): Comma-separated list of keys to omit from logs
- `singleLine` (boolean): Format logs as single lines
- `levelFirst` (boolean): Show level before timestamp

**file:**
- `frequency` (string): Rotation frequency - 'daily', 'hourly', or milliseconds (default: 'daily')
- `size` (string): Maximum file size before rotation - e.g., '1m', '100k', '1g' (default: '10m')
- `extension` (string): Log file extension (default: '.json')
- `limit` (object): File retention policy - `{ count: 10 }` keeps 10 old files (default: 10)

**customLevels:**
Define custom log levels with numeric values (higher = more severe). The framework includes:
- `slow`: For slow query logging
- `clienterror`: For client-side errors

#### Log File Naming

Log files are automatically named with dates and rotation counters:
- `log.2026-01-20.1.json` - Main application log
- `error.2026-01-20.1.json` - Error-level logs
- `slow.2026-01-20.1.json` - Slow query logs (if custom level defined)
- `client-error.2026-01-20.1.json` - Client error logs (if custom level defined)
- `current.log` - Symlink to the current active log file

#### Usage Example

```javascript
import { logger } from '@durlabh/dframework';

// Basic logging
logger.info('Application started');
logger.debug('Debug information');
logger.warn('Warning message');
logger.error('Error occurred');
logger.trace('Trace details');

// Custom levels (if defined in config)
logger.slow('Slow query detected', { query: 'SELECT...', duration: 5000 });
logger.clienterror('Client error', { error: 'Invalid input' });

// Child loggers with context
const requestLogger = logger.child({ reqId: 'abc-123' });
requestLogger.info('Processing request');

// Structured logging
logger.info({ user: 'john', action: 'login' }, 'User logged in');
```

#### Performance Considerations

The logger uses worker threads for all file operations, keeping the main event loop responsive under heavy load. Logs are automatically flushed on:
- Process signals (SIGINT, SIGTERM)
- Before process exit
- Periodic intervals (managed by pino)

For maximum performance in production:
1. Set `logLevel` to 'info' or higher
2. Use JSON format (`extension: '.json'`) for efficient parsing
3. Enable file rotation to manage disk space
4. Consider using remote log aggregation via `httpConfig`

#### Migration from v1.0.62 and Earlier

If upgrading from a version using `file-stream-rotator`:
- The new implementation uses `pino-roll` for better performance and reliability
- Configuration option `max_logs` is replaced by `limit: { count: N }`
- Default date format is now 'yyyy-MM-dd' for consistency across all log files
- `verbose` option is removed; the former `date_format` option has been superseded by `dateFormat` (the legacy `date_format` name may still be accepted for backward compatibility but is deprecated)
- All other options remain backward compatible

## Business object columns

### `multiSelectColumns` Documentation

The `multiSelectColumns` object is used to define configurations for columns that support multi-select functionality in on the UI side. 
It brings the multiple values as CSV string. 
``**references - business-base.mjs ``

#### Structure

```json
{
  "Alias": {}  // Uses all defaults
}
```

This is equivalent to:
```json
{
  "Alias": {
    "table": "ManufacturerAlias",  // Defaults to ParentTable + Key
    "column": "Alias",            // Defaults to Key
    "type": "string"             // Defaults to "string"
  }
}
```

You can override any of these defaults by specifying them in the configuration:
```json
{
  "Alias": {
    "table": "CustomTable",     // Override default table name
    "column": "CustomColumn",   // Override default column name
    "type": "number"           // Override default type
  }
}
```

## Server-Side Row Grouping

`BusinessBase.list()` supports grouping leaf rows under a single field, with the group summary (child count, and any aggregates) computed by the database instead of by loading every row into the client. This is the backend half of the contract [`@durlabh/dframework-ui`'s Grid `isServerGrouping`](https://github.com/durlabhjain/dframework-ui#server-side-row-grouping) consumes - use it when a grid's row count is too large for client-side grouping to be practical.

### Enabling it

Pass `rowGroupField` (and optionally `rowGroupAggregations`) to `list()` - typically forwarded straight from the request:

```js
const result = await someBusinessObject.list({
    start: 0,
    limit: 50,
    rowGroupField: 'MarketName',
    rowGroupAggregations: { Revenue: 'sum', ShareOfShelf: 'avg' }
});
```

- `rowGroupField` - a single output column of the list query to group by. This is single-field, one-level grouping only.
- `rowGroupAggregations` - `{ field: 'sum' | 'avg' | 'min' | 'max' | 'count' }`, one entry per aggregate to compute over each group's full (filtered) row set.

### What comes back

`result.records` is the normal page of leaf rows, with one **group-summary row** spliced in directly ahead of the first leaf row of each group value present on that page:

```json
{
  "records": [
    { "MarketName": "Test KPI", "childrenCount": 2, "Revenue": 1560 },
    { "AssetId": 101, "MarketName": "Test KPI", "Revenue": 820 },
    { "AssetId": 102, "MarketName": "Test KPI", "Revenue": 740 },
    { "MarketName": "North Region", "childrenCount": 1, "Revenue": 300 },
    { "AssetId": 103, "MarketName": "North Region", "Revenue": 300 }
  ],
  "recordCount": 3
}
```

- A summary row carries `rowGroupField`'s own value, `childrenCount` (the group's **total** leaf count across every page, not just this page - and the signal consumers use to recognize a summary row), and one field per `rowGroupAggregations` entry.
- `recordCount` stays a count of leaf rows only, for pagination - it does not include summary rows.
- A group with no leaf rows on the current page is dropped entirely, since pagination is defined in terms of leaf rows.
- If `rowGroupField` isn't a real output column of the list query (or the grouped query otherwise fails), the failure is logged and `list()` degrades to plain ungrouped `records` rather than failing the whole call.

### How it's scoped

The group-summary query is **not** built by re-deriving client/permission/filter scoping from scratch - it wraps `list()`'s own fully-filtered query (every `WHERE` condition already applied: client scoping, `createWhere()`'s conditions, and the request's own filter items) as a derived table and runs `GROUP BY` over it, on the same `request` the leaf query used. This guarantees the summary is scoped identically to the leaf rows it summarizes, with no risk of re-declaring or re-binding a request parameter.

### Using it outside `list()`

A `BusinessBase` subclass that fully overrides `list()` (rather than extending the base implementation) can still reuse this logic directly via `applyServerRowGrouping`, exported at `@durlabh/dframework/business/row-grouping`:

```js
import { applyServerRowGrouping } from '@durlabh/dframework/business/row-grouping';

records = await applyServerRowGrouping({
    sql,               // this.getDatabaseAdapter()
    request,           // the leaf query's own request object - reused, not recreated
    query,             // the leaf query's fully-filtered, not-yet-paged SELECT text
    records,           // the leaf rows for this page
    rowGroupField,
    rowGroupAggregations,
    logger: this.logger
});
```
