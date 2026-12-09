import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pino from 'pino';
import Sql, { createQueryLogger, formatSqlQueryForLog, mssql } from '../lib/sql.js';
import createHttpLogger from '../lib/middleware/http-logger.mjs';
import { MASK, isSensitiveKey, maskSensitiveValues, maskQueryString, setSensitiveKeys } from '../lib/log-masking.mjs';

test('sensitive keys match by substring, case-insensitively', () => {
    for (const key of ['Password', 'PasswordHash', 'NewPassword', 'pwd', 'AccessToken', 'ClientSecret', 'ApiKey', 'api_key', 'Authorization', 'Cookie']) {
        assert.ok(isSensitiveKey(key), key);
    }
    for (const key of ['Username', 'ClientId', 'Name', '', undefined]) {
        assert.ok(!isSensitiveKey(key), String(key));
    }
});

test('app-specific keys extend the defaults', () => {
    try {
        setSensitiveKeys(['pin']);
        assert.ok(isSensitiveKey('DevicePin'));
        assert.ok(isSensitiveKey('Password'));
    } finally {
        setSensitiveKeys();
    }
    assert.ok(!isSensitiveKey('DevicePin'));
});

test('objects and query strings are masked at any depth, other values kept', () => {
    const body = { Username: 'bob', Password: 'x', nested: [{ token: 't', ok: 1 }] };
    assert.deepEqual(maskSensitiveValues(body), { Username: 'bob', Password: MASK, nested: [{ token: MASK, ok: 1 }] });
    assert.equal(body.Password, 'x', 'input is not changed');
    assert.equal(maskQueryString('a=1&new%20password=p&Token=t&flag'), `a=1&new%20password=${MASK}&Token=${MASK}&flag`);
});

test('MSSQL formattedQuery masks sensitive DECLARE values and TVP columns', () => {
    const request = new mssql.Request();
    request.input('Username', mssql.VarChar(50), 'bob');
    request.input('PasswordHash', mssql.VarChar(100), 'secret-hash');
    const tvp = new mssql.Table('dbo.UserList');
    tvp.columns.add('Name', mssql.VarChar(50));
    tvp.columns.add('ApiKey', mssql.VarChar(50));
    tvp.rows.add('a', 'key-1');
    request.input('Users', tvp);

    const formatted = formatSqlQueryForLog({ query: 'EXEC Security_Login', parameters: request.parameters });
    assert.match(formatted, /DECLARE @Username VARCHAR\(50\) = 'bob'/);
    assert.match(formatted, /DECLARE @PasswordHash VARCHAR\(100\) = '\*\*\*'/);
    assert.match(formatted, /\('a', '\*\*\*'\)/);
    assert.ok(!formatted.includes('secret-hash') && !formatted.includes('key-1'));
});

test('mysql slow-query logs mask sensitive parameters', async () => {
    const calls = [];
    const queryLogger = createQueryLogger({ queryLogThreshold: 1, timeoutLogLevel: 'warn', logger: { warn: (...args) => calls.push(args) }, dialect: 'mysql' });
    await queryLogger({ query: 'SELECT 1', start: 0, end: 10, parameters: { user: 'bob', password: 'p' } });
    assert.deepEqual(calls[0][0].parameters, { user: 'bob', password: MASK });
});

test('failed MSSQL queries never log a sensitive value', async () => {
    const calls = [];
    const request = new mssql.Request();
    request.input('PasswordHash', mssql.VarChar(100), 'secret-hash');
    request._logger = { error: (...args) => calls.push(args) };
    request.query = async () => { throw new Error('boom'); };
    await new Sql().runQuery({ request, type: 'query', query: 'SELECT 1' });
    assert.ok(!JSON.stringify(calls[0][0].formattedQuery).includes('secret-hash'));
});

test('HTTP request logs mask query, raw query string and body', async () => {
    const lines = [];
    const logger = pino({ level: 'info' }, { write: line => lines.push(JSON.parse(line)) });
    const middleware = createHttpLogger({ logger });
    const server = http.createServer((req, res) => {
        req.query = { ClientId: '5', token: 't' };
        req.body = { Username: 'bob', Password: 'p' };
        middleware(req, res, () => res.end('ok'));
    });
    await new Promise(resolve => server.listen(0, resolve));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/a?ClientId=5&token=t`);
        await res.arrayBuffer();
        await new Promise(resolve => setTimeout(resolve, 50));
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
    const { req } = lines.find(line => line.req);
    assert.deepEqual(req.query, { ClientId: '5', token: MASK });
    assert.equal(req.queryString, `ClientId=5&token=${MASK}`);
    assert.deepEqual(req.body, { Username: 'bob', Password: MASK });
});
